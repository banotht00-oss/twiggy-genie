import json
import secrets
from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from backend.auth import CITY_DEFAULTS, hash_password
from backend.database import Base, SessionLocal, engine
from backend.models import Dish, Restaurant, User

DATA_DIR = Path(__file__).resolve().parent.parent / "data"

# --- Dataset Loading ---

# load and validate one fixed-size JSON dataset
def _load_dataset(filename: str, expected_ids: set[str]) -> list[dict[str, Any]]:
    path = DATA_DIR / filename
    with path.open(encoding="utf-8") as dataset_file:
        records = json.load(dataset_file)

    if not isinstance(records, list):
        raise ValueError(f"{path} must contain a JSON list")

    record_ids = [record.get("id") for record in records]
    if len(records) != len(expected_ids) or set(record_ids) != expected_ids:
        raise ValueError(
            f"{path} must contain exactly {len(expected_ids)} unique expected IDs"
        )

    return records


# upsert restaurant or dish records from JSON
def _upsert_records(
    session: Session,
    model: type[Restaurant] | type[Dish],
    records: list[dict[str, Any]],
) -> None:
    statement = insert(model).values(records)
    update_values = {
        column.name: getattr(statement.excluded, column.name)
        for column in model.__table__.columns
        if column.name != "id"
    }
    session.execute(
        statement.on_conflict_do_update(
            index_elements=["id"],
            set_=update_values,
        )
    )


# create the demo account once for local evaluation
def _seed_demo_user(session: Session) -> None:
    email = "demo@twiggy.in"
    if session.scalar(select(User.id).where(User.email == email)) is not None:
        return

    defaults = CITY_DEFAULTS["Bengaluru"]
    session.add(
        User(
            email=email,
            password_hash=hash_password("demo1234"),
            token=secrets.token_urlsafe(32),
            name="Demo User",
            address=defaults["address"],
            city="Bengaluru",
            lat=defaults["lat"],
            lng=defaults["lng"],
            diet="veg",
            allergens=["peanut"],
            budget=500,
        )
    )


# load bundled data and create the demo account
def seed() -> None:
    restaurants = _load_dataset(
        "restaurants.json",
        {f"R{number:03d}" for number in range(1, 121)},
    )
    dishes = _load_dataset(
        "dishes.json",
        {f"D{number:04d}" for number in range(1, 3001)},
    )

    Base.metadata.create_all(bind=engine)
    with SessionLocal.begin() as session:
        _upsert_records(session, Restaurant, restaurants)
        _upsert_records(session, Dish, dishes)
        _seed_demo_user(session)
        restaurant_count = session.scalar(select(func.count()).select_from(Restaurant))
        dish_count = session.scalar(select(func.count()).select_from(Dish))

    print(f"Restaurants in Postgres: {restaurant_count}")
    print(f"Dishes in Postgres: {dish_count}")


if __name__ == "__main__":
    seed()
# Seed database records from bundled restaurant and dish datasets
