from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.types import ASGIApp, Receive, Scope, Send

from backend.auth import router as auth_router
from backend.config import CORS_ORIGINS
from backend.database import (
    Base,
    engine,
    ensure_group_order_cancel_reason_column,
    ensure_user_phone_column,
)
from backend.group_orders import router as group_orders_router
from backend.mcp_server import current_auth_header, mcp, mcp_http_app
from backend.routes import router as api_router
from backend.services import ServiceError

FRONTEND_DIST = Path(__file__).resolve().parent.parent / "frontend" / "dist"

# --- Application Startup ---

# prepare database migrations and start MCP sessions
@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncGenerator[None, None]:
    ensure_user_phone_column()
    ensure_group_order_cancel_reason_column()
    Base.metadata.create_all(bind=engine)
    async with mcp.session_manager.run():
        yield


# pass bearer auth into MCP requests through context
class MCPRequestMiddleware:
    # store the downstream ASGI application
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    # forward MCP auth headers and normalize the path
    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        if scope["path"] == "/mcp":
            scope["path"] = "/mcp/"
            scope["raw_path"] = b"/mcp/"

        authorization = dict(scope.get("headers", [])).get(b"authorization")
        header_value = authorization.decode("latin-1") if authorization else None
        context_token = current_auth_header.set(header_value)
        try:
            await self.app(scope, receive, send)
        finally:
            current_auth_header.reset(context_token)


app = FastAPI(lifespan=lifespan)

app.add_middleware(MCPRequestMiddleware)

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth_router)
app.include_router(api_router)
app.include_router(group_orders_router)
app.mount("/mcp", mcp_http_app)


# convert shared service errors into JSON responses
@app.exception_handler(ServiceError)
async def service_error_handler(request: Request, exc: ServiceError) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.message},
    )


# report whether the application server is healthy
@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


if FRONTEND_DIST.is_dir():
    frontend_root = FRONTEND_DIST.resolve()
    assets_dir = FRONTEND_DIST / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=assets_dir), name="assets")

    # serve built assets or the single-page app fallback
    @app.get("/{full_path:path}")
    def serve_frontend(full_path: str) -> FileResponse:
        if full_path == "api" or full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="Not Found")
        if full_path == "mcp" or full_path.startswith("mcp/"):
            raise HTTPException(status_code=404, detail="Not Found")

        requested_file = (FRONTEND_DIST / full_path).resolve()
        try:
            requested_file.relative_to(frontend_root)
        except ValueError:
            pass
        else:
            if requested_file.is_file():
                return FileResponse(requested_file)

        return FileResponse(FRONTEND_DIST / "index.html")
# FastAPI application setup, middleware, routes, and frontend serving
