import secrets
from typing import Literal, TypedDict

import bcrypt
from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.database import get_db
from backend.models import User

Diet = Literal["veg", "jain", "eggetarian", "nonveg"]

class CityDefaults(TypedDict):
    lat: float
    lng: float
    address: str


CITY_DEFAULTS: dict[str, CityDefaults] = {
    "Bengaluru": {
        "lat": 12.9716,
        "lng": 77.5946,
        "address": "MG Road, Bengaluru, Karnataka 560001",
    },
    "Mumbai": {
        "lat": 19.0760,
        "lng": 72.8777,
        "address": "Fort, Mumbai, Maharashtra 400001",
    },
    "Delhi": {
        "lat": 28.6139,
        "lng": 77.2090,
        "address": "Connaught Place, New Delhi, Delhi 110001",
    },
    "Hyderabad": {
        "lat": 17.3850,
        "lng": 78.4867,
        "address": "HITEC City, Hyderabad, Telangana 500081",
    },
    "Pune": {
        "lat": 18.5204,
        "lng": 73.8567,
        "address": "Shivajinagar, Pune, Maharashtra 411005",
    },
    "Chennai": {
        "lat": 13.0827,
        "lng": 80.2707,
        "address": "T. Nagar, Chennai, Tamil Nadu 600017",
    },
}

router = APIRouter()


class SignupRequest(BaseModel):
    email: str
    password: str
    name: str
    city: str
    address: str | None = None
    diet: Diet
    allergens: list[str] = Field(default_factory=list)
    budget: int = 500


class LoginRequest(BaseModel):
    email: str
    password: str


class ProfileUpdateRequest(BaseModel):
    name: str | None = None
    address: str | None = None
    city: str | None = None
    diet: Diet | None = None
    allergens: list[str] | None = None
    budget: int | None = None


class EvalTokenRequest(BaseModel):
    diet: Diet
    allergens: list[str] = Field(default_factory=list)
    city: str
    budget: int = 500


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("ascii")


def verify_password(password: str, password_hash: str | None) -> bool:
    if password_hash is None:
        return False
    try:
        return bcrypt.checkpw(password.encode("utf-8"), password_hash.encode("ascii"))
    except (ValueError, TypeError):
        return False


def city_defaults(city: str) -> tuple[str, float, float, str]:
    normalized_city = city.strip().casefold()
    for canonical_city, defaults in CITY_DEFAULTS.items():
        if normalized_city == canonical_city.casefold():
            return (
                canonical_city,
                defaults["lat"],
                defaults["lng"],
                defaults["address"],
            )
    raise HTTPException(status_code=422, detail="Unsupported city")


def user_profile(user: User) -> dict[str, object]:
    return {
        "id": user.id,
        "email": user.email,
        "name": user.name,
        "address": user.address,
        "city": user.city,
        "lat": user.lat,
        "lng": user.lng,
        "diet": user.diet,
        "allergens": user.allergens,
        "budget": user.budget,
        "created_at": user.created_at,
    }


def get_current_user(
    authorization: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> User:
    unauthorized = HTTPException(
        status_code=401,
        detail="Missing or invalid bearer token",
        headers={"WWW-Authenticate": "Bearer"},
    )
    if authorization is None:
        raise unauthorized

    parts = authorization.split()
    if len(parts) != 2 or parts[0].lower() != "bearer":
        raise unauthorized

    user = db.scalar(select(User).where(User.token == parts[1]))
    if user is None:
        raise unauthorized
    return user


def _commit_new_user(db: Session, user: User) -> User:
    db.add(user)
    try:
        db.commit()
    except IntegrityError as error:
        db.rollback()
        if (
            user.email is not None
            and db.scalar(select(User.id).where(User.email == user.email)) is not None
        ):
            raise HTTPException(status_code=400, detail="Email already registered") from error
        raise
    db.refresh(user)
    return user


@router.post("/api/auth/signup")
def signup(payload: SignupRequest, db: Session = Depends(get_db)) -> dict[str, object]:
    email = payload.email.strip().lower()
    if db.scalar(select(User.id).where(User.email == email)) is not None:
        raise HTTPException(status_code=400, detail="Email already registered")

    city, lat, lng, default_address = city_defaults(payload.city)
    user = User(
        email=email,
        password_hash=hash_password(payload.password),
        token=secrets.token_urlsafe(32),
        name=payload.name,
        address=payload.address or default_address,
        city=city,
        lat=lat,
        lng=lng,
        diet=payload.diet,
        allergens=payload.allergens,
        budget=payload.budget,
    )
    user = _commit_new_user(db, user)
    return {"token": user.token, "user": user_profile(user)}


@router.post("/api/auth/login")
def login(payload: LoginRequest, db: Session = Depends(get_db)) -> dict[str, object]:
    email = payload.email.strip().lower()
    user = db.scalar(select(User).where(User.email == email))
    if user is None or not verify_password(payload.password, user.password_hash):
        raise HTTPException(
            status_code=401,
            detail="Invalid email or password",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return {"token": user.token, "user": user_profile(user)}


@router.get("/api/auth/me")
def get_me(user: User = Depends(get_current_user)) -> dict[str, object]:
    return user_profile(user)


@router.put("/api/auth/profile")
def update_profile(
    payload: ProfileUpdateRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    updates = payload.dict(exclude_unset=True)
    if any(value is None for value in updates.values()):
        raise HTTPException(status_code=422, detail="Profile values cannot be null")

    if "city" in updates:
        city, lat, lng, default_address = city_defaults(updates["city"])
        if city != user.city:
            user.city = city
            user.lat = lat
            user.lng = lng
            if "address" not in updates:
                user.address = default_address
        updates.pop("city")

    for field in ("name", "address", "diet", "allergens", "budget"):
        if field in updates:
            setattr(user, field, updates[field])

    db.commit()
    db.refresh(user)
    return user_profile(user)


@router.post("/api/eval/token")
def create_eval_token(
    payload: EvalTokenRequest,
    db: Session = Depends(get_db),
) -> dict[str, str]:
    city, lat, lng, address = city_defaults(payload.city)
    user = User(
        email=None,
        password_hash=None,
        token=secrets.token_urlsafe(32),
        name="Evaluation User",
        address=address,
        city=city,
        lat=lat,
        lng=lng,
        diet=payload.diet,
        allergens=payload.allergens,
        budget=payload.budget,
    )
    user = _commit_new_user(db, user)
    return {"token": user.token}
