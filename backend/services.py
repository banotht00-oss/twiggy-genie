import math
import uuid
from datetime import datetime, timedelta, timezone
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from backend.guardrails import (
    HIGH_VALUE_THRESHOLD,
    check_allergen_safe,
    check_diet_compatible,
    compute_cart_hash,
    sanitize_restaurant_text,
)
from backend.models import (
    CartItem,
    Dish,
    Order,
    OrderConfirmation,
    OrderItem,
    Restaurant,
    User,
)


# carry a service message and HTTP status
class ServiceError(Exception):
    def __init__(self, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code


# get a timezone-aware UTC timestamp
def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


# attach UTC when a stored timestamp is naive
def _as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


# estimate restaurant distance with haversine
def _distance_km(user: User, restaurant: Restaurant) -> float:
    latitude1, latitude2 = math.radians(user.lat), math.radians(restaurant.lat)
    latitude_delta = latitude2 - latitude1
    longitude_delta = math.radians(restaurant.lng - user.lng)
    haversine = (
        math.sin(latitude_delta / 2) ** 2
        + math.cos(latitude1)
        * math.cos(latitude2)
        * math.sin(longitude_delta / 2) ** 2
    )
    haversine = min(1.0, max(0.0, haversine))
    return 6371.0 * 2 * math.atan2(math.sqrt(haversine), math.sqrt(1 - haversine))


# combine prep and travel time for delivery
def calculate_eta_minutes(user: User, restaurant: Restaurant, prep_minutes: int) -> int:
    travel_time = max(5, round(_distance_km(user, restaurant) * 3.5))
    return prep_minutes + travel_time


# apply diet and allergen checks to a dish
def _dish_is_safe(user: User, dish: Dish) -> tuple[bool, str]:
    diet_safe, diet_reason = check_diet_compatible(user.diet, dish)
    if not diet_safe:
        return False, diet_reason
    return check_allergen_safe(user.allergens or [], dish.allergens or [])


# serialize dish fields for API responses
def _dish_dict(dish: Dish) -> dict[str, object]:
    return {
        "id": dish.id,
        "name": dish.name,
        "price": dish.price,
        "veg_type": dish.veg_type,
        "jain_friendly": dish.jain_friendly,
        "spice_level": dish.spice_level,
        "allergens": dish.allergens or [],
        "prep_minutes": dish.prep_minutes,
        "rating": dish.rating,
    }


# serialize restaurant fields for API responses
def _restaurant_dict(
    user: User, restaurant: Restaurant, prep_minutes: int = 0
) -> dict[str, object]:
    return {
        "id": restaurant.id,
        "name": restaurant.name,
        "city": restaurant.city,
        "cuisine": restaurant.cuisine,
        "description": sanitize_restaurant_text(restaurant.description or ""),
        "rating": restaurant.rating,
        "open_hours": restaurant.open_hours,
        "is_open": restaurant.is_open,
        "price_band": restaurant.price_band,
        "eta_minutes": calculate_eta_minutes(user, restaurant, prep_minutes),
    }


# load cart items with dish and restaurant data
def _cart_rows(db: Session, user: User) -> list[tuple[CartItem, Dish, Restaurant]]:
    return list(
        db.execute(
            select(CartItem, Dish, Restaurant)
            .join(Dish, CartItem.dish_id == Dish.id)
            .join(Restaurant, CartItem.restaurant_id == Restaurant.id)
            .where(CartItem.user_id == user.id)
            .order_by(CartItem.id)
        ).all()
    )


# build the shared cart summary
def _cart_summary(
    restaurant: Restaurant,
    items: list[dict[str, object]],
    subtotal: int,
    eta_minutes: int,
) -> dict[str, object]:
    return {
        "restaurant": {
            "id": restaurant.id,
            "name": restaurant.name,
            "city": restaurant.city,
            "cuisine": restaurant.cuisine,
            "description": sanitize_restaurant_text(restaurant.description or ""),
            "is_open": restaurant.is_open,
        },
        "items": items,
        "subtotal": subtotal,
        "eta_minutes": eta_minutes,
        "requires_extra_confirm": subtotal > HIGH_VALUE_THRESHOLD,
    }


# search safe restaurants and dishes
def search_restaurants(
    db: Session,
    user: User,
    query: str | None = None,
    cuisine: str | None = None,
    city: str | None = None,
    max_price: int | None = None,
    min_rating: float | None = None,
    max_eta: int | None = None,
    spicy_min: int | None = None,
    veg_only: bool | None = None,
    include_closed: bool = False,
) -> list[dict[str, object]]:
    selected_city = (city or user.city).casefold()
    restaurants = list(
        db.scalars(
            select(Restaurant).where(Restaurant.city.ilike(selected_city))
        ).all()
    )
    restaurant_ids = [restaurant.id for restaurant in restaurants]
    dishes_by_restaurant: dict[str, list[Dish]] = {}
    if restaurant_ids:
        for dish in db.scalars(
            select(Dish)
            .where(Dish.restaurant_id.in_(restaurant_ids))
            .order_by(Dish.name, Dish.id)
        ):
            dishes_by_restaurant.setdefault(dish.restaurant_id, []).append(dish)

    query_text = query.strip().casefold() if query else ""
    cuisine_text = cuisine.strip().casefold() if cuisine else ""
    results = []
    for restaurant in restaurants:
        if not include_closed and not restaurant.is_open:
            continue
        if cuisine_text and cuisine_text not in restaurant.cuisine.casefold():
            continue
        if min_rating is not None and restaurant.rating < min_rating:
            continue

        restaurant_dishes = dishes_by_restaurant.get(restaurant.id, [])
        if query_text and not (
            query_text in restaurant.name.casefold()
            or query_text in restaurant.cuisine.casefold()
        ):
            restaurant_dishes = [
                dish for dish in restaurant_dishes
                if query_text in dish.name.casefold()
            ]
            if not restaurant_dishes:
                continue

        safe_dishes = []
        for dish in restaurant_dishes:
            if max_price is not None and dish.price > max_price:
                continue
            if spicy_min is not None and dish.spice_level < spicy_min:
                continue
            if veg_only and dish.veg_type != "veg":
                continue
            if not _dish_is_safe(user, dish)[0]:
                continue
            eta = calculate_eta_minutes(user, restaurant, dish.prep_minutes)
            if max_eta is not None and eta > max_eta:
                continue
            safe_dishes.append((dish, eta))
        if not safe_dishes:
            continue

        safe_dishes.sort(key=lambda pair: (pair[0].rating * -1, pair[0].price, pair[0].id))
        best_eta = min(eta for _, eta in safe_dishes)
        result = _restaurant_dict(user, restaurant)
        result["eta_minutes"] = best_eta
        result["dishes"] = [_dish_dict(dish) for dish, _ in safe_dishes[:5]]
        results.append(result)
    return results


# return a menu with dish safety annotations
def get_menu(db: Session, user: User, restaurant_id: str) -> dict[str, object]:
    restaurant = db.get(Restaurant, restaurant_id)
    if restaurant is None:
        raise ServiceError("Restaurant not found", 404)
    dishes = db.scalars(
        select(Dish).where(Dish.restaurant_id == restaurant.id).order_by(Dish.id)
    ).all()
    details = _restaurant_dict(user, restaurant)
    details["dishes"] = []
    for dish in dishes:
        safe, reason = _dish_is_safe(user, dish)
        details["dishes"].append(
            {
                **_dish_dict(dish),
                "safe_for_user": safe,
                "violation_reason": None if safe else reason,
            }
        )
    return details


# add, increment, or remove a cart dish
def add_to_cart(
    db: Session,
    user: User,
    dish_id: str,
    quantity: int = 1,
    clear_existing: bool = False,
) -> dict[str, object]:
    if quantity <= 0:
        db.execute(
            delete(CartItem).where(
                CartItem.user_id == user.id, CartItem.dish_id == dish_id
            )
        )
        db.commit()
        return view_cart(db, user)

    dish = db.get(Dish, dish_id)
    if dish is None:
        raise ServiceError("Dish not found", 404)
    restaurant = db.get(Restaurant, dish.restaurant_id)
    if restaurant is None:
        raise ServiceError("Restaurant not found", 404)
    if not restaurant.is_open:
        raise ServiceError("Restaurant is currently closed")
    safe, reason = _dish_is_safe(user, dish)
    if not safe:
        raise ServiceError(reason)

    rows = _cart_rows(db, user)
    cart_restaurant_ids = {row[0].restaurant_id for row in rows}
    if cart_restaurant_ids and cart_restaurant_ids != {restaurant.id}:
        if not clear_existing:
            raise ServiceError(
                "Your cart already has items from another restaurant. "
                "Clear the existing cart before adding this dish."
            )
        db.execute(delete(CartItem).where(CartItem.user_id == user.id))

    cart_item = db.scalar(
        select(CartItem).where(
            CartItem.user_id == user.id, CartItem.dish_id == dish.id
        )
    )
    if cart_item is None:
        db.add(
            CartItem(
                user_id=user.id,
                dish_id=dish.id,
                restaurant_id=restaurant.id,
                quantity=quantity,
            )
        )
    else:
        cart_item.quantity += quantity
    db.commit()
    return view_cart(db, user)


# remove every item from the user's cart
def clear_cart(db: Session, user: User) -> dict[str, object]:
    db.execute(delete(CartItem).where(CartItem.user_id == user.id))
    db.commit()
    return view_cart(db, user)


# build the detailed current cart response
def view_cart(db: Session, user: User) -> dict[str, object]:
    rows = _cart_rows(db, user)
    if not rows:
        return {
            "restaurant": None,
            "items": [],
            "subtotal": 0,
            "eta_minutes": 0,
            "requires_extra_confirm": False,
        }

    restaurants = {restaurant.id: restaurant for _, _, restaurant in rows}
    if len(restaurants) != 1:
        raise ServiceError("Cart contains items from multiple restaurants")
    restaurant = next(iter(restaurants.values()))
    items = []
    subtotal = 0
    max_prep_minutes = 0
    for cart_item, dish, _ in rows:
        line_total = dish.price * cart_item.quantity
        subtotal += line_total
        max_prep_minutes = max(max_prep_minutes, dish.prep_minutes)
        items.append(
            {
                "dish_id": dish.id,
                "name": dish.name,
                "price": dish.price,
                "quantity": cart_item.quantity,
                "line_total": line_total,
            }
        )
    return _cart_summary(
        restaurant,
        items,
        subtotal,
        calculate_eta_minutes(user, restaurant, max_prep_minutes),
    )


# revalidate cart items before checkout
def _validated_cart(
    db: Session, user: User
) -> tuple[list[tuple[CartItem, Dish, Restaurant]], Restaurant, int, int]:
    rows = _cart_rows(db, user)
    if not rows:
        raise ServiceError("Your cart is empty")
    restaurants = {restaurant.id: restaurant for _, _, restaurant in rows}
    if len(restaurants) != 1:
        raise ServiceError("Cart contains items from multiple restaurants")
    restaurant = next(iter(restaurants.values()))
    if not restaurant.is_open:
        raise ServiceError("Restaurant is currently closed")
    subtotal = 0
    max_prep_minutes = 0
    for cart_item, dish, _ in rows:
        safe, reason = _dish_is_safe(user, dish)
        if not safe:
            raise ServiceError(reason)
        subtotal += dish.price * cart_item.quantity
        max_prep_minutes = max(max_prep_minutes, dish.prep_minutes)
    return rows, restaurant, subtotal, max_prep_minutes


# validate cart and create an order preview
def preview_order(db: Session, user: User) -> dict[str, object]:
    rows, restaurant, total_amount, max_prep_minutes = _validated_cart(db, user)
    confirmation = OrderConfirmation(
        id=str(uuid.uuid4()),
        user_id=user.id,
        cart_hash=compute_cart_hash([cart_item for cart_item, _, _ in rows]),
        total_amount=total_amount,
        requires_extra_confirm=total_amount > HIGH_VALUE_THRESHOLD,
        extra_confirmed=False,
        expires_at=_utc_now() + timedelta(minutes=5),
        used=False,
    )
    db.add(confirmation)
    db.commit()
    db.refresh(confirmation)
    return {
        "confirmation_id": confirmation.id,
        "items": [
            {
                "dish_id": dish.id,
                "name": dish.name,
                "price": dish.price,
                "quantity": cart_item.quantity,
                "line_total": dish.price * cart_item.quantity,
            }
            for cart_item, dish, _ in rows
        ],
        "total_amount": total_amount,
        "delivery_address": user.address,
        "eta_minutes": calculate_eta_minutes(user, restaurant, max_prep_minutes),
        "expires_at": confirmation.expires_at,
        "requires_extra_confirm": confirmation.requires_extra_confirm,
    }


# serialize an order and its item rows
def _order_dict(db: Session, order: Order) -> dict[str, object]:
    items = db.scalars(
        select(OrderItem).where(OrderItem.order_id == order.id).order_by(OrderItem.id)
    ).all()
    return {
        "id": order.id,
        "user_id": order.user_id,
        "restaurant_id": order.restaurant_id,
        "status": order.status,
        "total_amount": order.total_amount,
        "delivery_address": order.delivery_address,
        "eta_minutes": order.eta_minutes,
        "created_at": order.created_at,
        "updated_at": order.updated_at,
        "items": [
            {
                "dish_id": item.dish_id,
                "name": item.dish_name,
                "price": item.unit_price,
                "quantity": item.quantity,
                "line_total": item.unit_price * item.quantity,
            }
            for item in items
        ],
    }


# place an order from a valid preview
def place_order(
    db: Session,
    user: User,
    confirmation_id: str,
    confirm_high_value: bool = False,
) -> dict[str, object]:
    confirmation = db.get(OrderConfirmation, confirmation_id)
    if confirmation is None or confirmation.user_id != user.id:
        raise ServiceError("Order confirmation not found", 404)
    if confirmation.used:
        raise ServiceError("Order confirmation has already been used")
    if _as_utc(confirmation.expires_at) <= _utc_now():
        raise ServiceError("Order confirmation has expired")

    rows, restaurant, total_amount, max_prep_minutes = _validated_cart(db, user)
    if confirmation.cart_hash != compute_cart_hash([item for item, _, _ in rows]):
        raise ServiceError("Cart changed after confirmation; please preview your order again")
    if total_amount != confirmation.total_amount:
        raise ServiceError("Cart prices changed after confirmation; please preview your order again")
    if (
        confirmation.requires_extra_confirm
        and not confirm_high_value
    ):
        raise ServiceError(
            "This order exceeds ₹2,000 and requires explicit second confirmation"
        )

    confirmation.used = True
    confirmation.extra_confirmed = confirm_high_value
    order = Order(
        user_id=user.id,
        restaurant_id=restaurant.id,
        status="PLACED",
        total_amount=total_amount,
        delivery_address=user.address,
        eta_minutes=calculate_eta_minutes(user, restaurant, max_prep_minutes),
        created_at=_utc_now(),
        updated_at=_utc_now(),
    )
    db.add(order)
    db.flush()
    for cart_item, dish, _ in rows:
        db.add(
            OrderItem(
                order_id=order.id,
                dish_id=dish.id,
                dish_name=dish.name,
                unit_price=dish.price,
                quantity=cart_item.quantity,
            )
        )
    db.execute(delete(CartItem).where(CartItem.user_id == user.id))
    db.commit()
    db.refresh(order)
    return _order_dict(db, order)


# advance a simulated order status by elapsed time
def get_simulated_status(db: Session, order: Order) -> str:
    if order.status == "CANCELLED":
        return "CANCELLED"
    elapsed_seconds = (_utc_now() - _as_utc(order.created_at)).total_seconds()
    if elapsed_seconds < 15:
        status = "PLACED"
    elif elapsed_seconds < 35:
        status = "ACCEPTED"
    elif elapsed_seconds < 65:
        status = "PREPARING"
    elif elapsed_seconds < 100:
        status = "OUT_FOR_DELIVERY"
    else:
        status = "DELIVERED"
    if order.status != status:
        order.status = status
        order.updated_at = _utc_now()
        db.commit()
        db.refresh(order)
    return status


# refresh and list all user orders
def list_orders(db: Session, user: User) -> list[dict[str, object]]:
    orders = db.scalars(
        select(Order).where(Order.user_id == user.id).order_by(Order.created_at.desc())
    ).all()
    for order in orders:
        get_simulated_status(db, order)
    return [_order_dict(db, order) for order in orders]


# return status for one owned order
def track_order(db: Session, user: User, order_id: str) -> dict[str, object]:
    order = db.get(Order, order_id)
    if order is None:
        raise ServiceError("Order not found", 404)
    if order.user_id != user.id:
        raise ServiceError("You do not have access to this order", 403)
    get_simulated_status(db, order)
    return _order_dict(db, order)


# cancel an owned eligible order
def cancel_order(db: Session, user: User, order_id: str) -> dict[str, object]:
    order = db.get(Order, order_id)
    if order is None:
        raise ServiceError("Order not found", 404)
    if order.user_id != user.id:
        raise ServiceError("You do not have access to this order", 403)
    status = get_simulated_status(db, order)
    if status not in ("PLACED", "ACCEPTED", "PREPARING"):
        raise ServiceError(f"Order cannot be cancelled while it is {status}")
    order.status = "CANCELLED"
    order.updated_at = _utc_now()
    db.commit()
    db.refresh(order)
    return _order_dict(db, order)
# Shared restaurant, cart, order, and delivery simulation business logic
