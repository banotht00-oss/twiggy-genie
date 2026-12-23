from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from backend.auth import router as auth_router
from backend.database import Base, engine
from backend.mcp_server import current_auth_header, mcp, mcp_http_app
from backend.routes import router as api_router
from backend.services import ServiceError


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncGenerator[None, None]:
    Base.metadata.create_all(bind=engine)
    async with mcp.session_manager.run():
        yield


class MCPRequestMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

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
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth_router)
app.include_router(api_router)
app.mount("/mcp", mcp_http_app)


@app.exception_handler(ServiceError)
async def service_error_handler(request: Request, exc: ServiceError) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.message},
    )


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}
