import base64
import binascii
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
from backend.models import Order, User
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


class VoiceChatRequest(BaseModel):
    audio_base64: str
    mime_type: str


class OrderStatusSpeechRequest(BaseModel):
    chat_sample: list[str] | None = None
    preferred_lang: str | None = None


MAX_VOICE_AUDIO_BYTES = 10 * 1024 * 1024

# --- Stream Authentication ---

# accept bearer auth for order streams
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


# search safe restaurants and dishes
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


# show a restaurant menu for the user
@router.get("/restaurants/{restaurant_id}/menu")
def restaurant_menu(
    restaurant_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return get_menu(db, user, restaurant_id)


# return the user's current cart
@router.get("/cart")
def cart(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return view_cart(db, user)


# add or replace a cart item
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


# clear the user's cart
@router.delete("/cart")
def delete_cart(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return clear_cart(db, user)


# validate the cart and preview an order
@router.post("/orders/preview")
def order_preview(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return preview_order(db, user)


# place an order from a preview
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


# list the user's orders
@router.get("/orders")
def orders(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> list[dict[str, object]]:
    return list_orders(db, user)


# return status for one owned order
@router.get("/orders/{order_id}")
def order_status(
    order_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return track_order(db, user, order_id)


# generate spoken text for order status
@router.post("/orders/{order_id}/status-speech")
def order_status_speech(
    order_id: str,
    payload: OrderStatusSpeechRequest | None = None,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, str]:
    order_record = db.get(Order, order_id)
    if order_record is None or order_record.user_id != user.id:
        raise HTTPException(status_code=404, detail="Order not found")

    current_order = track_order(db, user, order_id)
    if payload is not None and payload.chat_sample is not None:
        chat_sample = payload.chat_sample[-3:]
    else:
        chat_sample = [
            message["content"]
            for message in agent.get_chat_history(db, user)
            if message["role"] == "user"
        ][-3:]
    speech = agent.generate_order_status_speech(
        str(current_order["status"]),
        chat_sample,
        payload.preferred_lang if payload is not None else None,
    )
    return {
        "order_id": order_id,
        "status": str(current_order["status"]),
        **speech,
    }


# cancel one eligible owned order
@router.post("/orders/{order_id}/cancel")
def cancel(
    order_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    return cancel_order(db, user, order_id)


# send a text turn to Genie
@router.post("/chat")
def chat(
    payload: ChatRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    if not payload.message.strip():
        raise HTTPException(status_code=400, detail="Message cannot be blank")
    return agent.run_genie_chat(db, user, payload.message)


# transcribe and send a voice turn
@router.post("/chat/voice")
def voice_chat(
    payload: VoiceChatRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    max_encoded_length = 4 * ((MAX_VOICE_AUDIO_BYTES + 2) // 3)
    if len(payload.audio_base64) > max_encoded_length:
        raise HTTPException(status_code=413, detail="Audio payload exceeds 10 MB.")
    try:
        audio_bytes = base64.b64decode(payload.audio_base64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid base64 audio.") from exc
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="Audio cannot be empty.")
    if len(audio_bytes) > MAX_VOICE_AUDIO_BYTES:
        raise HTTPException(status_code=413, detail="Audio payload exceeds 10 MB.")

    transcription = agent.transcribe_multilingual_audio(
        audio_bytes,
        payload.mime_type,
    )
    transcript = transcription["transcript"]
    if not transcript.strip():
        raise HTTPException(
            status_code=400,
            detail="Could not hear speech clearly. Please try again.",
        )
    result = agent.run_genie_chat(
        db,
        user,
        transcript,
        speech_lang=transcription.get("speech_lang"),
        language_name=transcription.get("language_name"),
    )
    return {
        **result,
        "transcript": transcript,
    }


# return saved chat history
@router.get("/chat/history")
def chat_history(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> list[dict[str, object]]:
    return agent.get_chat_history(db, user)


# delete saved chat history
@router.delete("/chat/history")
def delete_chat_history(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, int]:
    return agent.clear_chat_history(db, user)


# stream live status for one order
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
# REST routes for restaurants, carts, chat, orders, and streaming updates
