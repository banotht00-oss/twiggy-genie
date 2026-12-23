import json
import time
from collections.abc import Iterator

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session

from backend.auth import get_current_user
from backend import agent
from backend.database import get_db
from backend.models import User
from backend.services import (
    add_to_cart,
    cancel_order,
    clear_cart,
    get_menu,
    list_orders,
    place_order,
    preview_order,
    search_restaurants,
    track_order,
    view_cart,
)

router = APIRouter(prefix="/api")


class AddCartItemRequest(BaseModel):
    dish_id: str
    quantity: int = 1
    clear_existing: bool = False


class PlaceOrderRequest(BaseModel):
    confirmation_id: str
    confirm_high_value: bool = False


class ChatRequest(BaseModel):
    message: str


def _get_stream_user(
    authorization: str | None = Header(default=None),
    token: str | None = Query(default=None),
    db: Session = Depends(get_db),
) -> User:
    if authorization is not None:
        return get_current_user(authorization=authorization, db=db)
    return get_current_user(
        authorization=f"Bearer {token}" if token is not None else None,
        db=db,
    )


@router.get("/restaurants")
def restaurants(
    query: str | None = None,
    cuisine: str | None = None,
    city: str | None = None,
    max_price: int | None = None,
    min_rating: float | None = None,
    max_eta: int | None = None,
    spicy_min: int | None = None,
    veg_only: bool | None = None,
    include_closed: bool = False,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> list[dict[str, object]]:
    return search_restaurants(
        db,
        user,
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


@router.get("/restaurants/{restaurant_id}/menu")
def restaurant_menu(
    restaurant_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return get_menu(db, user, restaurant_id)


@router.get("/cart")
def cart(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return view_cart(db, user)


@router.post("/cart/items")
def add_cart_item(
    payload: AddCartItemRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return add_to_cart(
        db,
        user,
        payload.dish_id,
        quantity=payload.quantity,
        clear_existing=payload.clear_existing,
    )


@router.delete("/cart")
def delete_cart(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return clear_cart(db, user)


@router.post("/orders/preview")
def order_preview(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return preview_order(db, user)


@router.post("/orders")
def order(
    payload: PlaceOrderRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return place_order(
        db,
        user,
        payload.confirmation_id,
        confirm_high_value=payload.confirm_high_value,
    )


@router.get("/orders")
def orders(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> list[dict[str, object]]:
    return list_orders(db, user)


@router.get("/orders/{order_id}")
def order_status(
    order_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return track_order(db, user, order_id)


@router.post("/orders/{order_id}/cancel")
def cancel(
    order_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return cancel_order(db, user, order_id)


@router.post("/chat")
def chat(
    payload: ChatRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    if not payload.message.strip():
        raise HTTPException(status_code=400, detail="Message cannot be blank")
    return agent.run_genie_chat(db, user, payload.message)


@router.get("/chat/history")
def chat_history(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> list[dict[str, object]]:
    return agent.get_chat_history(db, user)


@router.delete("/chat/history")
def delete_chat_history(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, int]:
    return agent.clear_chat_history(db, user)


@router.get("/orders/{order_id}/stream")
def order_stream(
    order_id: str,
    user: User = Depends(_get_stream_user),
    db: Session = Depends(get_db),
) -> StreamingResponse:
    current_order = track_order(db, user, order_id)

    def event_stream() -> Iterator[str]:
        nonlocal current_order
        status = current_order["status"]
        yield "data: " + json.dumps(
            {
                "order_id": current_order["id"],
                "status": status,
                "updated_at": current_order["updated_at"].isoformat(),
            }
        ) + "\n\n"

        while status not in ("DELIVERED", "CANCELLED"):
            time.sleep(2)
            current_order = track_order(db, user, order_id)
            if current_order["status"] != status:
                status = current_order["status"]
                yield "data: " + json.dumps(
                    {
                        "order_id": current_order["id"],
                        "status": status,
                        "updated_at": current_order["updated_at"].isoformat(),
                    }
                ) + "\n\n"

    return StreamingResponse(event_stream(), media_type="text/event-stream")
