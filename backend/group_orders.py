import base64
import binascii
import hashlib
import json
import secrets
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from backend import agent
from backend.auth import get_current_user
from backend.database import get_db
from backend.guardrails import check_allergen_safe, check_diet_compatible
from backend.models import (
    CartItem,
    Dish,
    GroupCartItem,
    GroupOrderSession,
    GroupParticipant,
    Order,
    OrderItem,
    Restaurant,
    User,
)
from backend.services import calculate_eta_minutes, get_simulated_status


router = APIRouter(prefix="/api/group-orders")

VALID_DIETS = {"veg", "jain", "eggetarian", "nonveg"}
MAX_GROUP_VOICE_AUDIO_BYTES = 10 * 1024 * 1024

# --- Request Models ---

class CreateGroupOrderRequest(BaseModel):
    restaurant_id: str | int | None = None
    carry_over_cart: bool = True


class GroupVoiceSearchRequest(BaseModel):
    audio_base64: str
    mime_type: str


class JoinGroupOrderRequest(BaseModel):
    display_name: str
    diet: str
    allergens: list[str] = []
    personal_budget: float | None = None


class PreferencesRequest(BaseModel):
    diet: str
    allergens: list[str]
    personal_budget: float | None = None


class AddGroupItemRequest(BaseModel):
    dish_id: str | int
    quantity: int = 1


class UpdateGroupItemRequest(BaseModel):
    quantity: int


class LockGroupOrderRequest(BaseModel):
    locked: bool


class ConfirmGroupOrderRequest(BaseModel):
    confirmation_id: str
    confirm_high_value: bool = False


class CancelGroupOrderRequest(BaseModel):
    reason: str | None = None

# --- Shared Session Helpers ---

# get a timezone-aware UTC timestamp
def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


# normalize diet names before saving
def _normalize_diet(diet: str) -> str:
    value = diet.strip().casefold()
    aliases = {
        "vegetarian": "veg",
        "vegan": "veg",
        "non_veg": "nonveg",
        "non-veg": "nonveg",
    }
    value = aliases.get(value, value)
    if value not in VALID_DIETS:
        raise HTTPException(status_code=422, detail="Unsupported diet preference")
    return value


# generate an unused group share code
def _new_share_code(db: Session) -> str:
    while True:
        code = secrets.token_urlsafe(6)
        if db.scalar(
            select(GroupOrderSession.id).where(
                GroupOrderSession.share_code == code
            )
        ) is None:
            return code


# resolve a host from bearer auth
def _get_host(
    authorization: str | None,
    db: Session,
) -> User:
    return get_current_user(authorization=authorization, db=db)


# require the session host for a mutation
def _host_from_session(
    session: GroupOrderSession,
    authorization: str | None,
    db: Session,
) -> User:
    if authorization is None:
        raise HTTPException(status_code=403, detail="Only the host can perform this action")
    user = _get_host(authorization, db)
    if user.id != session.host_user_id:
        raise HTTPException(status_code=403, detail="Only the host can perform this action")
    return user


# find one shared group session
def _find_session(db: Session, share_code: str) -> GroupOrderSession:
    session = db.scalar(
        select(GroupOrderSession).where(
            GroupOrderSession.share_code == share_code
        )
    )
    if session is None:
        raise HTTPException(status_code=404, detail="Group order not found")
    return session


# resolve host or guest caller identity
def _get_group_caller(
    db: Session,
    session: GroupOrderSession,
    authorization: str | None,
    group_token: str | None,
) -> tuple[User | None, GroupParticipant | None]:
    if group_token:
        participant = db.scalar(
            select(GroupParticipant).where(
                GroupParticipant.session_id == session.id,
                GroupParticipant.guest_token == group_token,
            )
        )
        if participant is None:
            raise HTTPException(status_code=401, detail="Invalid group guest token")
        return None, participant
    if authorization:
        user = _get_host(authorization, db)
        participant = db.scalar(
            select(GroupParticipant).where(
                GroupParticipant.session_id == session.id,
                GroupParticipant.is_host == True,
                GroupParticipant.user_id == user.id,
            )
        )
        if participant is None:
            raise HTTPException(status_code=403, detail="You are not a participant in this group order")
        return user, participant
    return None, None


# require an open session and valid caller
def _require_mutation_caller(
    db: Session,
    session: GroupOrderSession,
    authorization: str | None,
    group_token: str | None,
) -> tuple[User | None, GroupParticipant]:
    if session.status != "OPEN":
        raise HTTPException(status_code=400, detail="The group order is not open")
    user, participant = _get_group_caller(
        db, session, authorization, group_token
    )
    if participant is None:
        raise HTTPException(status_code=401, detail="Host JWT or guest token required")
    return user, participant


# invalidate a preview after a cart change
def _invalidate_confirmation(session: GroupOrderSession) -> None:
    session.confirmation_id = None
    session.confirmation_hash = None
    session.updated_at = _utc_now()


# calculate one participant's subtotal
def _participant_subtotal(
    db: Session,
    session: GroupOrderSession,
    participant: GroupParticipant,
) -> float:
    total = 0.0
    items = db.scalars(
        select(GroupCartItem).where(
            GroupCartItem.session_id == session.id,
            GroupCartItem.participant_id == participant.id,
        )
    ).all()
    for item in items:
        dish = db.get(Dish, item.dish_id)
        total += (dish.price if dish is not None else item.unit_price) * item.quantity
    return total


# block dishes outside participant preferences
def _enforce_diet_and_allergens(
    participant: GroupParticipant,
    dish: Dish,
) -> None:
    safe, reason = check_diet_compatible(participant.diet, dish)
    if not safe:
        raise HTTPException(status_code=400, detail=reason)
    safe, reason = check_allergen_safe(participant.allergens or [], dish.allergens or [])
    if not safe:
        raise HTTPException(status_code=400, detail=reason)


# enforce a participant's spending limit
def _enforce_budget(
    participant: GroupParticipant,
    projected_subtotal: float,
) -> None:
    if participant.personal_budget is not None and projected_subtotal > participant.personal_budget:
        raise HTTPException(
            status_code=400,
            detail=f"Participant subtotal exceeds the ₹{participant.personal_budget:g} personal budget",
        )


# hash the group cart for stale-check protection
def _group_cart_hash(db: Session, session: GroupOrderSession) -> str:
    pairs: list[list[object]] = []
    items = db.scalars(
        select(GroupCartItem)
        .where(GroupCartItem.session_id == session.id)
        .order_by(GroupCartItem.participant_id, GroupCartItem.dish_id)
    ).all()
    for item in items:
        dish = db.get(Dish, item.dish_id)
        price = dish.price if dish is not None else item.unit_price
        pairs.append([item.participant_id, item.dish_id, item.quantity, price])
    canonical = json.dumps(pairs, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


# build one participant's live cart snapshot
def _participant_snapshot(db: Session, session: GroupOrderSession, participant: GroupParticipant) -> dict[str, object]:
    items = db.scalars(
        select(GroupCartItem)
        .where(
            GroupCartItem.session_id == session.id,
            GroupCartItem.participant_id == participant.id,
        )
        .order_by(GroupCartItem.id)
    ).all()
    item_payload = []
    subtotal = 0.0
    for item in items:
        dish = db.get(Dish, item.dish_id)
        price = dish.price if dish is not None else item.unit_price
        line_total = price * item.quantity
        subtotal += line_total
        item_payload.append(
            {
                "id": item.id,
                "dish_id": item.dish_id,
                "name": dish.name if dish is not None else "Unknown dish",
                "quantity": item.quantity,
                "unit_price": price,
                "line_total": line_total,
            }
        )
    return {
        "id": participant.id,
        "display_name": participant.display_name,
        "diet": participant.diet,
        "allergens": participant.allergens or [],
        "personal_budget": participant.personal_budget,
        "is_host": participant.is_host,
        "items": item_payload,
        "subtotal": subtotal,
    }


# build the full live group session snapshot
def _session_snapshot(
    db: Session,
    session: GroupOrderSession,
    authorization: str | None = None,
    group_token: str | None = None,
) -> dict[str, object]:
    restaurant = db.get(Restaurant, session.restaurant_id)
    if restaurant is None:
        raise HTTPException(status_code=404, detail="Restaurant not found")
    participants = db.scalars(
        select(GroupParticipant)
        .where(GroupParticipant.session_id == session.id)
        .order_by(GroupParticipant.id)
    ).all()

    participant_payload = [
        _participant_snapshot(db, session, participant)
        for participant in participants
    ]
    grand_total = sum(float(p["subtotal"]) for p in participant_payload)

    user, viewer = _get_group_caller(db, session, authorization, group_token)
    if viewer is None:
        viewer_diet = "nonveg"
        viewer_allergens: list[str] = []
        viewer_payload: dict[str, object] = {
            "participant_id": None,
            "is_host": False,
            "can_edit": False,
        }
    else:
        viewer_diet = viewer.diet
        viewer_allergens = viewer.allergens or []
        viewer_payload = {
            "participant_id": viewer.id,
            "is_host": viewer.is_host,
            "can_edit": session.status == "OPEN",
        }

    dishes = db.scalars(
        select(Dish)
        .where(Dish.restaurant_id == restaurant.id)
        .order_by(Dish.id)
    ).all()
    menu = []
    for dish in dishes:
        safe, reason = check_diet_compatible(viewer_diet, dish)
        if safe:
            safe, reason = check_allergen_safe(viewer_allergens, dish.allergens or [])
        menu.append(
            {
                "id": dish.id,
                "name": dish.name,
                "price": dish.price,
                "veg_type": dish.veg_type,
                "jain_friendly": dish.jain_friendly,
                "spice_level": dish.spice_level,
                "allergens": dish.allergens or [],
                "prep_minutes": dish.prep_minutes,
                "rating": dish.rating,
                "safe_for_viewer": safe,
                "blocked_reason": None if safe else reason,
            }
        )

    payload: dict[str, object] = {
        "share_code": session.share_code,
        "status": session.status,
        "per_person_limit": session.per_person_limit,
        "restaurant": {
            "id": restaurant.id,
            "name": restaurant.name,
            "city": restaurant.city,
            "is_open": restaurant.is_open,
            "eta_mins": calculate_eta_minutes(
                user or db.get(User, session.host_user_id),
                restaurant,
                max((dish.prep_minutes for dish in dishes), default=0),
            ),
        },
        "participants": participant_payload,
        "grand_total": grand_total,
        "viewer": viewer_payload,
        "menu": menu,
    }
    if session.status == "PLACED" and session.final_order_id is not None:
        order = db.get(Order, session.final_order_id)
        if order is not None:
            host = db.get(User, session.host_user_id)
            get_simulated_status(db, order)
            payload["order"] = {
                "id": order.id,
                "status": order.status,
                "eta_mins": order.eta_minutes,
                "total": order.total_amount,
            }
    return payload


# start a group order and optional cart carry-over
@router.post("")
def create_group_order(
    payload: CreateGroupOrderRequest,
    authorization: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    host = _get_host(authorization, db)
    cart_rows = list(
        db.execute(
            select(CartItem, Dish, Restaurant)
            .join(Dish, CartItem.dish_id == Dish.id)
            .join(Restaurant, CartItem.restaurant_id == Restaurant.id)
            .where(CartItem.user_id == host.id)
            .order_by(CartItem.id)
        ).all()
    )

    restaurant_id = (
        str(payload.restaurant_id)
        if payload.restaurant_id is not None
        else None
    )
    if restaurant_id is None:
        restaurant_ids = {row[0].restaurant_id for row in cart_rows}
        if len(restaurant_ids) == 1:
            restaurant_id = next(iter(restaurant_ids))
        else:
            raise HTTPException(
                status_code=400,
                detail="restaurant_id is required because the host cart is empty or has multiple restaurants",
            )
    restaurant = db.get(Restaurant, restaurant_id)
    if restaurant is None:
        raise HTTPException(status_code=404, detail="Restaurant not found")
    if not restaurant.is_open:
        raise HTTPException(status_code=400, detail="Restaurant is currently closed")
    session = GroupOrderSession(
        share_code=_new_share_code(db),
        host_user_id=host.id,
        restaurant_id=restaurant.id,
        status="OPEN",
        per_person_limit=None,
    )
    db.add(session)
    db.flush()
    host_participant = GroupParticipant(
        session_id=session.id,
        user_id=host.id,
        display_name=host.name,
        diet=_normalize_diet(host.diet),
        allergens=list(host.allergens or []),
        personal_budget=(
            float(host.budget) if host.budget is not None else None
        ),
        is_host=True,
        guest_token=secrets.token_urlsafe(32),
    )
    db.add(host_participant)
    db.flush()

    if payload.carry_over_cart:
        for cart_item, dish, _ in cart_rows:
            if cart_item.restaurant_id != restaurant.id:
                continue
            _enforce_diet_and_allergens(host_participant, dish)
            existing = db.scalar(
                select(GroupCartItem).where(
                    GroupCartItem.session_id == session.id,
                    GroupCartItem.participant_id == host_participant.id,
                    GroupCartItem.dish_id == dish.id,
                )
            )
            quantity = cart_item.quantity
            if existing is not None:
                existing.quantity += quantity
            else:
                db.add(
                    GroupCartItem(
                        session_id=session.id,
                        participant_id=host_participant.id,
                        dish_id=dish.id,
                        quantity=quantity,
                        unit_price=dish.price,
                    )
                )
            db.flush()
            projected = _participant_subtotal(db, session, host_participant)
            _enforce_budget(host_participant, projected)

    db.commit()
    db.refresh(session)
    snapshot = _session_snapshot(db, session, authorization=authorization)
    return {
        "session": snapshot,
        "share_code": session.share_code,
        "share_path": f"/group/{session.share_code}",
    }


# find the host's active group session
@router.get("/active")
def active_group_order(
    authorization: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    host = _get_host(authorization, db)
    session = db.scalar(
        select(GroupOrderSession)
        .where(
            GroupOrderSession.host_user_id == host.id,
            GroupOrderSession.status.in_(["OPEN", "LOCKED"]),
        )
        .order_by(GroupOrderSession.updated_at.desc(), GroupOrderSession.id.desc())
        .limit(1)
    )
    if session is None:
        return {"session": None}
    return {"session": _session_snapshot(db, session, authorization=authorization)}


# list the host's completed group sessions
@router.get("/history")
def group_order_history(
    authorization: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> list[dict[str, object]]:
    host = _get_host(authorization, db)
    sessions = db.scalars(
        select(GroupOrderSession)
        .where(
            GroupOrderSession.host_user_id == host.id,
            GroupOrderSession.status.in_(["PLACED", "CANCELLED"]),
        )
        .order_by(GroupOrderSession.created_at.desc(), GroupOrderSession.id.desc())
    ).all()

    history = []
    for session in sessions:
        restaurant = db.get(Restaurant, session.restaurant_id)
        participants = db.scalars(
            select(GroupParticipant)
            .where(GroupParticipant.session_id == session.id)
            .order_by(GroupParticipant.id)
        ).all()
        splits = []
        for participant in participants:
            snapshot = _participant_snapshot(db, session, participant)
            splits.append(
                {
                    "display_name": participant.display_name,
                    "is_host": participant.is_host,
                    "subtotal": snapshot["subtotal"],
                    "items": snapshot["items"],
                }
            )
        entry: dict[str, object] = {
            "share_code": session.share_code,
            "status": session.status,
            "restaurant_name": restaurant.name if restaurant is not None else "Unknown restaurant",
            "restaurant_city": restaurant.city if restaurant is not None else "",
            "final_order_id": session.final_order_id,
            "grand_total": sum(float(split["subtotal"]) for split in splits),
            "created_at": session.created_at,
            "updated_at": session.updated_at,
            "participant_count": len(participants),
            "splits": splits,
        }
        if session.status == "CANCELLED":
            entry["cancel_reason"] = session.cancel_reason or "Cancelled by host"
        history.append(entry)
    return history


# return a live group session snapshot
@router.get("/{share_code}")
def get_group_order(
    share_code: str,
    authorization: str | None = Header(default=None),
    x_group_token: str | None = Header(default=None, alias="X-Group-Token"),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    session = _find_session(db, share_code)
    return _session_snapshot(
        db,
        session,
        authorization=authorization,
        group_token=x_group_token,
    )


# interpret voice search for the group menu
@router.post("/{share_code}/voice-search")
def group_voice_search(
    share_code: str,
    payload: GroupVoiceSearchRequest,
    authorization: str | None = Header(default=None),
    x_group_token: str | None = Header(default=None, alias="X-Group-Token"),
    db: Session = Depends(get_db),
) -> dict[str, str]:
    session = _find_session(db, share_code)
    _, participant = _get_group_caller(
        db, session, authorization, x_group_token
    )
    if participant is None:
        raise HTTPException(
            status_code=401,
            detail="Host JWT or group guest token required",
        )

    max_encoded_length = 4 * ((MAX_GROUP_VOICE_AUDIO_BYTES + 2) // 3)
    if len(payload.audio_base64) > max_encoded_length:
        raise HTTPException(status_code=413, detail="Audio payload exceeds 10 MB.")
    try:
        audio_bytes = base64.b64decode(payload.audio_base64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid base64 audio.") from exc
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="Audio cannot be empty.")
    if len(audio_bytes) > MAX_GROUP_VOICE_AUDIO_BYTES:
        raise HTTPException(status_code=413, detail="Audio payload exceeds 10 MB.")

    dishes = db.scalars(
        select(Dish)
        .where(Dish.restaurant_id == session.restaurant_id)
        .order_by(Dish.id)
    ).all()
    menu_context = [
        f"{dish.name}; allergens: {', '.join(dish.allergens or []) or 'none'}"
        for dish in dishes
    ]
    return agent.extract_menu_voice_search(
        audio_bytes,
        payload.mime_type,
        menu_context,
    )


# join an open group session as guest
@router.post("/{share_code}/join")
def join_group_order(
    share_code: str,
    payload: JoinGroupOrderRequest,
    db: Session = Depends(get_db),
) -> dict[str, object]:
    session = _find_session(db, share_code)
    if session.status != "OPEN":
        raise HTTPException(status_code=400, detail="The group order is not open")
    display_name = payload.display_name.strip()
    if not display_name:
        raise HTTPException(status_code=400, detail="display_name cannot be blank")
    diet = _normalize_diet(payload.diet)
    if payload.personal_budget is not None and payload.personal_budget < 0:
        raise HTTPException(status_code=400, detail="personal_budget cannot be negative")

    participant = GroupParticipant(
        session_id=session.id,
        user_id=None,
        display_name=display_name,
        diet=diet,
        allergens=[value.strip() for value in payload.allergens if value.strip()],
        personal_budget=payload.personal_budget,
        is_host=False,
        guest_token=secrets.token_urlsafe(32),
    )
    db.add(participant)
    db.commit()
    db.refresh(participant)
    participant_payload = _participant_snapshot(db, session, participant)
    return {
        "participant": participant_payload,
        "guest_token": participant.guest_token,
        "session": _session_snapshot(
            db,
            session,
            group_token=participant.guest_token,
        ),
    }


# update one participant's preferences
@router.patch("/{share_code}/preferences")
def update_group_preferences(
    share_code: str,
    payload: PreferencesRequest,
    authorization: str | None = Header(default=None),
    x_group_token: str | None = Header(default=None, alias="X-Group-Token"),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    session = _find_session(db, share_code)
    _, participant = _require_mutation_caller(
        db, session, authorization, x_group_token
    )
    diet = _normalize_diet(payload.diet)
    allergens = [value.strip() for value in payload.allergens if value.strip()]
    if payload.personal_budget is not None and payload.personal_budget < 0:
        raise HTTPException(status_code=400, detail="personal_budget cannot be negative")

    items = db.scalars(
        select(GroupCartItem).where(
            GroupCartItem.session_id == session.id,
            GroupCartItem.participant_id == participant.id,
        )
    ).all()
    conflicts: list[str] = []
    subtotal = 0.0
    for item in items:
        dish = db.get(Dish, item.dish_id)
        if dish is None:
            continue
        subtotal += dish.price * item.quantity
        diet_safe, diet_reason = check_diet_compatible(diet, dish)
        allergen_safe, allergen_reason = check_allergen_safe(
            allergens, dish.allergens or []
        )
        if not diet_safe or not allergen_safe:
            conflicts.append(dish.name)
    if conflicts:
        unique_conflicts = list(dict.fromkeys(conflicts))
        raise HTTPException(
            status_code=400,
            detail=f"Remove conflicting dishes before updating preferences: {', '.join(unique_conflicts)}",
        )
    if (
        payload.personal_budget is not None
        and subtotal > payload.personal_budget
    ):
        raise HTTPException(
            status_code=400,
            detail=f"Existing subtotal exceeds the ₹{payload.personal_budget:g} personal budget",
        )

    participant.diet = diet
    participant.allergens = allergens
    participant.personal_budget = payload.personal_budget
    _invalidate_confirmation(session)
    db.commit()
    return _session_snapshot(
        db,
        session,
        authorization=authorization,
        group_token=x_group_token,
    )


# add a dish to one participant's cart
@router.post("/{share_code}/items")
def add_group_item(
    share_code: str,
    payload: AddGroupItemRequest,
    authorization: str | None = Header(default=None),
    x_group_token: str | None = Header(default=None, alias="X-Group-Token"),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    session = _find_session(db, share_code)
    _, participant = _require_mutation_caller(
        db, session, authorization, x_group_token
    )
    if payload.quantity < 1:
        raise HTTPException(status_code=400, detail="quantity must be at least 1")

    restaurant = db.get(Restaurant, session.restaurant_id)
    if restaurant is None or not restaurant.is_open:
        raise HTTPException(status_code=400, detail="Restaurant is currently closed")
    dish = db.get(Dish, str(payload.dish_id))
    if dish is None:
        raise HTTPException(status_code=404, detail="Dish not found")
    if dish.restaurant_id != session.restaurant_id:
        raise HTTPException(
            status_code=400,
            detail="Dish does not belong to the session restaurant",
        )
    _enforce_diet_and_allergens(participant, dish)

    item = db.scalar(
        select(GroupCartItem).where(
            GroupCartItem.session_id == session.id,
            GroupCartItem.participant_id == participant.id,
            GroupCartItem.dish_id == dish.id,
        )
    )
    if item is None:
        item = GroupCartItem(
            session_id=session.id,
            participant_id=participant.id,
            dish_id=dish.id,
            quantity=payload.quantity,
            unit_price=dish.price,
        )
        db.add(item)
    else:
        item.quantity += payload.quantity
        item.unit_price = dish.price
    db.flush()

    projected = _participant_subtotal(db, session, participant)
    if (
        participant.personal_budget is not None
        and projected > participant.personal_budget
    ):
        db.rollback()
        _enforce_budget(participant, projected)

    _invalidate_confirmation(session)
    db.commit()
    return _session_snapshot(
        db,
        session,
        authorization=authorization,
        group_token=x_group_token,
    )


# change or remove a participant's cart item
@router.patch("/{share_code}/items/{item_id}")
def update_group_item(
    share_code: str,
    item_id: int,
    payload: UpdateGroupItemRequest,
    authorization: str | None = Header(default=None),
    x_group_token: str | None = Header(default=None, alias="X-Group-Token"),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    session = _find_session(db, share_code)
    user, participant = _require_mutation_caller(
        db, session, authorization, x_group_token
    )
    item = db.get(GroupCartItem, item_id)
    if item is None or item.session_id != session.id:
        raise HTTPException(status_code=404, detail="Group cart item not found")
    if participant.id != item.participant_id and not participant.is_host:
        raise HTTPException(status_code=403, detail="You can only modify your own items")

    if payload.quantity <= 0:
        db.delete(item)
    else:
        restaurant = db.get(Restaurant, session.restaurant_id)
        if restaurant is None or not restaurant.is_open:
            raise HTTPException(status_code=400, detail="Restaurant is currently closed")
        dish = db.get(Dish, item.dish_id)
        if dish is None:
            raise HTTPException(status_code=404, detail="Dish not found")
        owner = db.get(GroupParticipant, item.participant_id)
        if owner is None:
            raise HTTPException(status_code=404, detail="Participant not found")
        _enforce_diet_and_allergens(owner, dish)
        item.quantity = payload.quantity
        item.unit_price = dish.price
        db.flush()
        projected = _participant_subtotal(db, session, owner)
        _enforce_budget(owner, projected)

    _invalidate_confirmation(session)
    db.commit()
    return _session_snapshot(
        db,
        session,
        authorization=authorization,
        group_token=x_group_token,
    )


# delete one participant's group cart item
@router.delete("/{share_code}/items/{item_id}")
def delete_group_item(
    share_code: str,
    item_id: int,
    authorization: str | None = Header(default=None),
    x_group_token: str | None = Header(default=None, alias="X-Group-Token"),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    session = _find_session(db, share_code)
    _, participant = _require_mutation_caller(
        db, session, authorization, x_group_token
    )
    item = db.get(GroupCartItem, item_id)
    if item is None or item.session_id != session.id:
        raise HTTPException(status_code=404, detail="Group cart item not found")
    if participant.id != item.participant_id and not participant.is_host:
        raise HTTPException(status_code=403, detail="You can only modify your own items")
    db.delete(item)
    _invalidate_confirmation(session)
    db.commit()
    return _session_snapshot(
        db,
        session,
        authorization=authorization,
        group_token=x_group_token,
    )


# lock or reopen the shared group cart
@router.post("/{share_code}/lock")
def lock_group_order(
    share_code: str,
    payload: LockGroupOrderRequest,
    authorization: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    session = _find_session(db, share_code)
    _host_from_session(session, authorization, db)
    if session.status in ("PLACED", "CANCELLED"):
        raise HTTPException(status_code=400, detail="The group order cannot be locked")
    session.status = "LOCKED" if payload.locked else "OPEN"
    _invalidate_confirmation(session)
    db.commit()
    return _session_snapshot(db, session, authorization=authorization)


# cancel the group order as host
@router.post("/{share_code}/cancel")
def cancel_group_order(
    share_code: str,
    payload: CancelGroupOrderRequest | None = None,
    authorization: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    session = _find_session(db, share_code)
    _host_from_session(session, authorization, db)
    if session.status not in ("OPEN", "LOCKED"):
        raise HTTPException(status_code=400, detail="The group order cannot be cancelled")
    session.status = "CANCELLED"
    session.cancel_reason = (
        payload.reason.strip()
        if payload is not None and payload.reason and payload.reason.strip()
        else "Cancelled by host"
    )
    session.updated_at = _utc_now()
    _invalidate_confirmation(session)
    db.commit()
    return _session_snapshot(db, session, authorization=authorization)


# preview split totals for the group
@router.post("/{share_code}/preview")
def preview_group_order(
    share_code: str,
    authorization: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    session = _find_session(db, share_code)
    _host_from_session(session, authorization, db)
    if session.status not in ("OPEN", "LOCKED"):
        raise HTTPException(status_code=400, detail="The group order cannot be previewed")
    restaurant = db.get(Restaurant, session.restaurant_id)
    if restaurant is None or not restaurant.is_open:
        raise HTTPException(
            status_code=400,
            detail="Restaurant is currently closed. Reopen it before placing this group order.",
        )

    participants = db.scalars(
        select(GroupParticipant).where(
            GroupParticipant.session_id == session.id
        ).order_by(GroupParticipant.id)
    ).all()
    items_exist = db.scalar(
        select(GroupCartItem.id).where(
            GroupCartItem.session_id == session.id
        ).limit(1)
    )
    if items_exist is None:
        raise HTTPException(status_code=400, detail="The group cart is empty")

    splits: list[dict[str, object]] = []
    grand_total = 0.0
    for participant in participants:
        subtotal = _participant_subtotal(db, session, participant)
        if subtotal > 0:
            for item in db.scalars(
                select(GroupCartItem).where(
                    GroupCartItem.session_id == session.id,
                    GroupCartItem.participant_id == participant.id,
                )
            ).all():
                dish = db.get(Dish, item.dish_id)
                if dish is None:
                    raise HTTPException(status_code=404, detail="Dish not found")
                _enforce_diet_and_allergens(participant, dish)
        _enforce_budget(participant, subtotal)
        grand_total += subtotal
        splits.append(
            {
                "participant_id": participant.id,
                "display_name": participant.display_name,
                "subtotal": subtotal,
            }
        )

    confirmation_id = str(uuid.uuid4())
    confirmation_hash = _group_cart_hash(db, session)
    session.confirmation_id = confirmation_id
    session.confirmation_hash = confirmation_hash
    session.updated_at = _utc_now()
    db.commit()
    return {
        "confirmation_id": confirmation_id,
        "per_person_bill_splits": splits,
        "per_person_splits": splits,
        "splits": splits,
        "grand_total": grand_total,
        "requires_high_value_confirmation": grand_total > 2000,
    }


# confirm and place the shared order
@router.post("/{share_code}/confirm")
def confirm_group_order(
    share_code: str,
    payload: ConfirmGroupOrderRequest,
    authorization: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    session = _find_session(db, share_code)
    host = _host_from_session(session, authorization, db)
    if session.status not in ("OPEN", "LOCKED"):
        raise HTTPException(status_code=400, detail="The group order is not open for confirmation")
    restaurant = db.get(Restaurant, session.restaurant_id)
    if restaurant is None or not restaurant.is_open:
        raise HTTPException(
            status_code=400,
            detail="Restaurant is currently closed. Reopen it before placing this group order.",
        )
    if (
        session.confirmation_id is None
        or payload.confirmation_id != session.confirmation_id
    ):
        raise HTTPException(
            status_code=400,
            detail=(
                "Invalid or stale confirmation: group cart may have changed. "
                "Please preview again."
            ),
        )
    if session.confirmation_hash != _group_cart_hash(db, session):
        raise HTTPException(
            status_code=400,
            detail="Cart changed after confirmation; please preview again",
        )

    participants = db.scalars(
        select(GroupParticipant).where(
            GroupParticipant.session_id == session.id
        ).order_by(GroupParticipant.id)
    ).all()
    splits: list[dict[str, object]] = []
    grand_total = 0.0
    aggregate: dict[str, dict[str, object]] = {}
    max_prep_minutes = 0
    for participant in participants:
        subtotal = 0.0
        items = db.scalars(
            select(GroupCartItem).where(
                GroupCartItem.session_id == session.id,
                GroupCartItem.participant_id == participant.id,
            )
        ).all()
        for item in items:
            dish = db.get(Dish, item.dish_id)
            if dish is None:
                raise HTTPException(status_code=404, detail="Dish not found")
            _enforce_diet_and_allergens(participant, dish)
            line_total = dish.price * item.quantity
            subtotal += line_total
            max_prep_minutes = max(max_prep_minutes, dish.prep_minutes)
            if dish.id not in aggregate:
                aggregate[dish.id] = {
                    "dish": dish,
                    "quantity": 0,
                }
            aggregate[dish.id]["quantity"] = (
                int(aggregate[dish.id]["quantity"]) + item.quantity
            )
        _enforce_budget(participant, subtotal)
        grand_total += subtotal
        splits.append(
            {
                "participant_id": participant.id,
                "display_name": participant.display_name,
                "subtotal": subtotal,
            }
        )
    if grand_total <= 0:
        raise HTTPException(status_code=400, detail="The group cart is empty")
    if grand_total > 2000 and not payload.confirm_high_value:
        raise HTTPException(
            status_code=400,
            detail="This order exceeds ₹2,000 and requires explicit second confirmation",
        )

    order = Order(
        user_id=host.id,
        restaurant_id=restaurant.id,
        status="PLACED",
        total_amount=int(round(grand_total)),
        delivery_address=host.address,
        eta_minutes=calculate_eta_minutes(host, restaurant, max_prep_minutes),
        created_at=_utc_now(),
        updated_at=_utc_now(),
    )
    db.add(order)
    db.flush()
    for dish_id, aggregate_item in aggregate.items():
        dish = aggregate_item["dish"]
        assert isinstance(dish, Dish)
        db.add(
            OrderItem(
                order_id=order.id,
                dish_id=dish_id,
                dish_name=dish.name,
                unit_price=dish.price,
                quantity=int(aggregate_item["quantity"]),
            )
        )

    session.status = "PLACED"
    session.final_order_id = order.id
    session.cancel_reason = None
    session.confirmation_id = None
    session.confirmation_hash = None
    session.updated_at = _utc_now()
    db.execute(
        delete(CartItem).where(
            CartItem.user_id == host.id,
            CartItem.restaurant_id == session.restaurant_id,
        )
    )
    db.commit()
    db.refresh(order)
    get_simulated_status(db, order)

    order_payload = {
        "id": order.id,
        "status": order.status,
        "eta_mins": order.eta_minutes,
        "total": order.total_amount,
        "delivery_address": order.delivery_address,
    }
    return {
        "order": order_payload,
        "per_person_bill_splits": splits,
        "per_person_splits": splits,
        "splits": splits,
        "grand_total": grand_total,
    }

# Shared group-order sessions, participant carts, locking, and checkout
