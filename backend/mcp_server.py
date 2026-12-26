from contextvars import ContextVar
from datetime import date, datetime
from typing import Any, Callable

from sqlalchemy import select
from sqlalchemy.orm import Session

from backend import services
from backend.database import SessionLocal
from backend.models import User
from backend.services import ServiceError
from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError

mcp = MCPServer("Twiggy Genie")
current_auth_header: ContextVar[str | None] = ContextVar(
    "current_auth_header",
    default=None,
)

# --- MCP Authentication ---

# read bearer auth from MCP request context
def _authorization_header(ctx: Context | None) -> str | None:
    headers = None
    if ctx is not None:
        try:
            headers = ctx.headers
        except ValueError:
            headers = None
        if headers is None:
            try:
                request_context = ctx.request_context
            except ValueError:
                request_context = None
            headers = getattr(
                getattr(request_context, "request", None),
                "headers",
                None,
            )

    authorization = None
    if headers is not None:
        authorization = headers.get("authorization") or headers.get("Authorization")
    return authorization or current_auth_header.get()


# resolve MCP bearer auth to a database user
def _resolve_user(db: Session, ctx: Context | None) -> User:
    authorization = _authorization_header(ctx)
    parts = authorization.split() if authorization else []
    if len(parts) != 2 or parts[0].casefold() != "bearer":
        raise ToolError("Unauthorized: valid Bearer token required")

    user = db.scalar(select(User).where(User.token == parts[1]))
    if user is None:
        raise ToolError("Unauthorized: valid Bearer token required")
    return user


# convert tool values into JSON-safe structures
def _json_safe(value: Any) -> Any:
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, dict):
        return {key: _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(item) for item in value]
    return value


# run an authenticated service and close its session
# run an authenticated service and close its session
def _call_service(
    service: Callable[..., Any],
    ctx: Context | None,
    *args: Any,
    **kwargs: Any,
) -> Any:
    db = SessionLocal()
    try:
        user = _resolve_user(db, ctx)
        try:
            result = service(db, user, *args, **kwargs)
        except ServiceError as exc:
            raise ToolError(exc.message) from exc
        return _json_safe(result)
    finally:
        db.close()


# find safe restaurants and dishes
@mcp.tool()
def search_restaurants(
    query: str | None = None,
    cuisine: str | None = None,
    city: str | None = None,
    max_price: int | None = None,
    min_rating: float | None = None,
    max_eta: int | None = None,
    spicy_min: int | None = None,
    veg_only: bool | None = None,
    include_closed: bool = False,
    ctx: Context | None = None,
):
    return _call_service(
        services.search_restaurants,
        ctx,
        query=query,
        cuisine=cuisine,
        city=city,
        max_price=max_price,
        min_rating=min_rating,
        max_eta=max_eta,
        spicy_min=spicy_min,
        veg_only=veg_only,
        include_closed=include_closed,
    )


# show menu items with safety details
@mcp.tool()
def get_menu(restaurant_id: str, ctx: Context | None = None):
    return _call_service(services.get_menu, ctx, restaurant_id)


# add or replace a safe cart item
@mcp.tool()
def add_to_cart(
    dish_id: str,
    quantity: int = 1,
    clear_existing: bool = False,
    ctx: Context | None = None,
):
    return _call_service(
        services.add_to_cart,
        ctx,
        dish_id,
        quantity=quantity,
        clear_existing=clear_existing,
    )


# show the user's current cart
@mcp.tool()
def view_cart(ctx: Context | None = None):
    return _call_service(services.view_cart, ctx)


# validate the cart and start preview
@mcp.tool()
def preview_order(ctx: Context | None = None):
    return _call_service(services.preview_order, ctx)


# place an order from a valid preview
@mcp.tool()
def place_order(
    confirmation_id: str,
    confirm_high_value: bool = False,
    ctx: Context | None = None,
):
    return _call_service(
        services.place_order,
        ctx,
        confirmation_id,
        confirm_high_value=confirm_high_value,
    )


# return status for one owned order
@mcp.tool()
def track_order(order_id: str, ctx: Context | None = None):
    return _call_service(services.track_order, ctx, order_id)


# cancel an owned eligible order
@mcp.tool()
def cancel_order(order_id: str, ctx: Context | None = None):
    return _call_service(services.cancel_order, ctx, order_id)


mcp_http_app = mcp.streamable_http_app(
    streamable_http_path="/",
    stateless_http=True,
)
# MCP tools that expose authenticated food search and order operations
