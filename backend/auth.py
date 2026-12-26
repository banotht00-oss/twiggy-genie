import base64
import binascii
import hashlib
import hmac
import logging
import re
import secrets
import time
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from threading import Lock
from typing import Literal, TypedDict

import bcrypt
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend import agent, notifications
from backend.database import get_db
from backend.models import PasswordResetToken, User

Diet = Literal["veg", "jain", "eggetarian", "nonveg"]
ResetChannel = Literal["email", "sms"]
PASSWORD_MIN_LENGTH = 8
MAX_VOICE_FILL_BYTES = 3 * 1024 * 1024
VOICE_FILL_REQUEST_LIMIT = 25
VOICE_FILL_WINDOW_SECONDS = 60
_voice_fill_requests: dict[str, deque[float]] = defaultdict(deque)
_voice_fill_lock = Lock()
logger = logging.getLogger(__name__)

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

# --- Request Models ---


class SignupRequest(BaseModel):
    email: str
    password: str = Field(min_length=PASSWORD_MIN_LENGTH)
    name: str
    city: str
    address: str | None = None
    phone: str | None = None
    diet: Diet
    allergens: list[str] = Field(default_factory=list)
    budget: int | None = None


class UserProfileResponse(BaseModel):
    id: str
    email: str | None = None
    phone: str | None = None
    name: str
    address: str
    city: str
    lat: float
    lng: float
    diet: Diet
    allergens: list[str] = Field(default_factory=list)
    budget: int | None = None
    created_at: datetime


class AuthResponse(BaseModel):
    token: str
    user: UserProfileResponse


class LoginRequest(BaseModel):
    email: str
    password: str


class ProfileUpdateRequest(BaseModel):
    name: str | None = None
    address: str | None = None
    phone: str | None = None
    city: str | None = None
    diet: Diet | None = None
    allergens: list[str] | None = None
    budget: int | None = None


class EvalTokenRequest(BaseModel):
    diet: Diet
    allergens: list[str] = Field(default_factory=list)
    city: str
    budget: int = 500


class VoiceFillRequest(BaseModel):
    audio_base64: str
    mime_type: str
    field_name: Literal[
        "name",
        "email",
        "phone",
        "address",
        "city",
        "diet",
        "allergens",
        "budget",
        "password",
        "reset_code",
    ]
    allowed_options: list[str] | None = None


class ForgotPasswordRequest(BaseModel):
    identifier: str
    channel: ResetChannel


class ResetPasswordRequest(BaseModel):
    identifier: str
    code: str
    new_password: str = Field(min_length=PASSWORD_MIN_LENGTH)


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("ascii")


def verify_password(password: str, password_hash: str | None) -> bool:
    if password_hash is None:
        return False
    try:
        return bcrypt.checkpw(password.encode("utf-8"), password_hash.encode("ascii"))
    except (ValueError, TypeError):
        return False


def normalize_phone(value: str | None) -> str | None:
    if value is None or not value.strip():
        return None
    raw_value = value.strip()
    digits = re.sub(r"\D", "", raw_value)
    if len(digits) == 11 and digits.startswith("0"):
        digits = digits[1:]
    if len(digits) == 10:
        return f"+91{digits}"
    if len(digits) == 12 and digits.startswith("91"):
        return f"+{digits}"
    raise HTTPException(
        status_code=422,
        detail="Phone must be a 10-digit Indian number or include the +91 country code",
    )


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


def user_profile(user: User) -> UserProfileResponse:
    return UserProfileResponse(
        id=user.id,
        email=user.email,
        phone=user.phone,
        name=user.name,
        address=user.address,
        city=user.city,
        lat=user.lat,
        lng=user.lng,
        diet=user.diet,
        allergens=user.allergens or [],
        budget=user.budget,
        created_at=user.created_at,
    )


# resolve a bearer token to a user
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


# save a new user and handle duplicates
def _commit_new_user(db: Session, user: User) -> User:
    email = user.email
    phone = user.phone
    db.add(user)
    try:
        db.commit()
    except IntegrityError as error:
        db.rollback()
        if (
            email is not None
            and db.scalar(select(User.id).where(User.email == email)) is not None
        ):
            raise HTTPException(status_code=400, detail="Email already registered") from error
        if (
            phone is not None
            and db.scalar(select(User.id).where(User.phone == phone)) is not None
        ):
            raise HTTPException(status_code=400, detail="Phone already registered") from error
        raise
    db.refresh(user)
    return user


# create an account and bearer token
@router.post("/api/auth/signup", response_model=AuthResponse)
def signup(payload: SignupRequest, db: Session = Depends(get_db)) -> AuthResponse:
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
        phone=normalize_phone(payload.phone),
    )
    user = _commit_new_user(db, user)
    return AuthResponse(token=user.token, user=user_profile(user))


# authenticate credentials and return a token
@router.post("/api/auth/login", response_model=AuthResponse)
def login(payload: LoginRequest, db: Session = Depends(get_db)) -> AuthResponse:
    email = payload.email.strip().lower()
    user = db.scalar(select(User).where(User.email == email))
    if user is None or not verify_password(payload.password, user.password_hash):
        raise HTTPException(
            status_code=401,
            detail="Invalid email or password",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return AuthResponse(token=user.token, user=user_profile(user))


# return the signed-in profile
@router.get("/api/auth/me", response_model=UserProfileResponse)
def get_me(user: User = Depends(get_current_user)) -> UserProfileResponse:
    return user_profile(user)


# update fields in the signed-in profile
@router.put("/api/auth/profile", response_model=UserProfileResponse)
def update_profile(
    payload: ProfileUpdateRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> UserProfileResponse:
    updates = payload.dict(exclude_unset=True)
    if any(value is None for field, value in updates.items() if field != "budget"):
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

    if "phone" in updates:
        updates["phone"] = normalize_phone(updates["phone"])

    for field in ("name", "address", "phone", "diet", "allergens", "budget"):
        if field in updates:
            setattr(user, field, updates[field])

    try:
        db.commit()
    except IntegrityError as error:
        db.rollback()
        if "phone" in updates and updates["phone"] is not None:
            if db.scalar(select(User.id).where(User.phone == updates["phone"])) is not None:
                raise HTTPException(
                    status_code=400,
                    detail="Phone already registered",
                ) from error
        raise
    db.refresh(user)
    return user_profile(user)


# create a disposable evaluation profile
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


# limit voice form fills per client
def _enforce_voice_fill_limit(ip_address: str) -> None:
    now = time.monotonic()
    with _voice_fill_lock:
        for address, timestamps in list(_voice_fill_requests.items()):
            while timestamps and now - timestamps[0] >= VOICE_FILL_WINDOW_SECONDS:
                timestamps.popleft()
            if not timestamps:
                del _voice_fill_requests[address]
        timestamps = _voice_fill_requests[ip_address]
        if len(timestamps) >= VOICE_FILL_REQUEST_LIMIT:
            raise HTTPException(
                status_code=429,
                detail="Too many voice-fill requests. Please try again in a minute.",
            )
        timestamps.append(now)


# transcribe one authentication form field
@router.post("/api/auth/voice-fill")
def voice_fill(
    payload: VoiceFillRequest,
    request: Request,
) -> dict[str, object]:
    ip_address = request.client.host if request.client else "unknown"
    _enforce_voice_fill_limit(ip_address)
    max_encoded_length = 4 * ((MAX_VOICE_FILL_BYTES + 2) // 3)
    if len(payload.audio_base64) > max_encoded_length:
        raise HTTPException(status_code=413, detail="Audio payload exceeds 3 MB.")
    try:
        audio_bytes = base64.b64decode(payload.audio_base64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid base64 audio.") from exc
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="Audio cannot be empty.")
    if len(audio_bytes) > MAX_VOICE_FILL_BYTES:
        raise HTTPException(status_code=413, detail="Audio payload exceeds 3 MB.")

    result = agent.extract_auth_field_from_audio(
        audio_bytes,
        payload.mime_type,
        payload.field_name,
        payload.allowed_options,
    )
    if not result["transcript"].strip():
        raise HTTPException(
            status_code=400,
            detail="Could not hear speech clearly. Please try again.",
        )
    return {
        "field_name": payload.field_name,
        "value": result["value"],
        "transcript": result["transcript"],
        "speech_lang": result.get("speech_lang") or "en-IN",
        "confirmation_speech": result.get("confirmation_speech")
        or (
            "Password entered"
            if payload.field_name == "password"
            else f"{payload.field_name.replace('_', ' ').title()} entered"
        ),
    }


# normalize a reset identifier phone
def _normalize_identifier_phone(identifier: str) -> str | None:
    try:
        return normalize_phone(identifier)
    except HTTPException:
        return None


# find a reset account by email or phone
def _find_user_by_identifier(db: Session, identifier: str) -> User | None:
    clean_identifier = identifier.strip()
    if "@" in clean_identifier:
        return db.scalar(
            select(User).where(func.lower(User.email) == clean_identifier.casefold())
        )
    phone = _normalize_identifier_phone(clean_identifier)
    if phone is None:
        return None
    return db.scalar(select(User).where(User.phone == phone))


# mask a reset destination for responses
def _mask_destination(channel: str, destination: str) -> str:
    if channel == "email":
        local, _, domain = destination.partition("@")
        domain_name, separator, suffix = domain.rpartition(".")
        masked_domain = (
            f"{domain_name[:1]}***{separator}{suffix}"
            if separator
            else f"{domain[:1]}***"
        )
        return f"{local[:1]}***@{masked_domain}"
    digits = re.sub(r"\D", "", destination)
    prefix = f"+{digits[:2]}" if destination.startswith("+91") else ""
    return f"{prefix}******{digits[-4:]}"


# get a timezone-aware UTC timestamp
def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


# request a password reset code
@router.post("/api/auth/forgot-password")
def forgot_password(
    payload: ForgotPasswordRequest,
    db: Session = Depends(get_db),
) -> dict[str, object]:
    user = _find_user_by_identifier(db, payload.identifier)
    provider_mode = notifications.configured_delivery_mode(payload.channel)
    response: dict[str, object] = {
        "message": "If an account matches, a password reset code has been sent.",
        "channel": payload.channel,
        "masked_destination": "",
        "delivery_mode": provider_mode or "demo",
    }
    if user is None:
        return response

    if payload.channel == "sms":
        if not user.phone:
            raise HTTPException(
                status_code=400,
                detail="No phone is registered. Use Email reset instead.",
            )
        destination = user.phone
    else:
        if not user.email:
            raise HTTPException(
                status_code=400,
                detail="No email is registered. Use SMS reset instead.",
            )
        destination = user.email

    now = _utc_now()
    previous_tokens = db.scalars(
        select(PasswordResetToken).where(
            PasswordResetToken.user_id == user.id,
            PasswordResetToken.used_at.is_(None),
        )
    ).all()
    for token in previous_tokens:
        token.used_at = now

    code = f"{secrets.randbelow(1_000_000):06d}"
    reset_token = PasswordResetToken(
        user_id=user.id,
        code_hash=hashlib.sha256(code.encode("ascii")).hexdigest(),
        channel=payload.channel,
        expires_at=now + timedelta(minutes=15),
    )
    db.add(reset_token)
    db.commit()

    delivery_mode = notifications.send_password_reset(
        payload.channel,
        destination,
        code,
    )
    response["delivery_mode"] = delivery_mode
    response["masked_destination"] = _mask_destination(
        payload.channel,
        destination,
    )
    response["message"] = (
        "A password reset code is ready. It expires in 15 minutes."
        if delivery_mode == "demo"
        else "If an account matches, a password reset code has been sent."
    )
    if delivery_mode == "demo":
        response["demo_code"] = code
    return response


# verify a reset code and change password
@router.post("/api/auth/reset-password")
def reset_password(
    payload: ResetPasswordRequest,
    db: Session = Depends(get_db),
) -> dict[str, str]:
    user = _find_user_by_identifier(db, payload.identifier)
    now = _utc_now()
    if user is None:
        raise HTTPException(status_code=400, detail="Invalid or expired reset code.")

    reset_token = db.scalar(
        select(PasswordResetToken)
        .where(
            PasswordResetToken.user_id == user.id,
            PasswordResetToken.used_at.is_(None),
            PasswordResetToken.expires_at > now,
            PasswordResetToken.attempts < 5,
        )
        .order_by(PasswordResetToken.created_at.desc())
        .limit(1)
    )
    if reset_token is None:
        raise HTTPException(status_code=400, detail="Invalid or expired reset code.")

    supplied_hash = hashlib.sha256(payload.code.encode("utf-8")).hexdigest()
    if not hmac.compare_digest(reset_token.code_hash, supplied_hash):
        reset_token.attempts += 1
        if reset_token.attempts >= 5:
            reset_token.used_at = now
        db.commit()
        raise HTTPException(status_code=400, detail="Invalid or expired reset code.")

    user.password_hash = hash_password(payload.new_password)
    reset_token.used_at = now
    db.commit()
    return {"message": "Password updated successfully."}
# Account registration, login, profile, voice, and password reset endpoints
