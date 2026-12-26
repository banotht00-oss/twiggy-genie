import base64
import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from backend import config
from backend.database import SessionLocal
from backend.models import PasswordResetToken, User


# install a fake Gemini client with one audio response
def _mock_gemini(
    monkeypatch: pytest.MonkeyPatch,
    result: dict[str, object],
) -> SimpleNamespace:
    class FakeModels:
        def generate_content(self, **_: Any) -> SimpleNamespace:
            return SimpleNamespace(text=json.dumps(result), candidates=[])

    client = SimpleNamespace(models=FakeModels())
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setattr(config, "GEMINI_API_KEY", "test-key")
    monkeypatch.setattr("backend.agent._create_gemini_client", lambda _: client)
    return client


# send a fake voice-fill payload through the auth endpoint
def _voice_fill(
    client: TestClient,
    *,
    field_name: str,
    allowed_options: list[str] | None = None,
):
    return client.post(
        "/api/auth/voice-fill",
        json={
            "audio_base64": base64.b64encode(b"fake audio").decode("ascii"),
            "mime_type": "audio/webm;codecs=opus",
            "field_name": field_name,
            "allowed_options": allowed_options,
        },
    )


@pytest.mark.parametrize(
    (
        "field_name",
        "value",
        "transcript",
        "allowed_options",
        "speech_lang",
        "confirmation_speech",
    ),
    [
        (
            "city",
            "Hyderabad",
            "హైదరాబాద్",
            ["Bengaluru", "Hyderabad", "Delhi"],
            "te-IN",
            "నమోదు చేయబడింది: Hyderabad",
        ),
        (
            "email",
            "tharun.kumar@gmail.com",
            "tharun dot kumar at gmail dot com",
            None,
            "en-IN",
            "Email entered: tharun dot kumar at gmail dot com",
        ),
        (
            "allergens",
            ["peanut", "dairy"],
            "వేరుశెనగ మరియు పాలు",
            ["peanut", "dairy", "soy"],
            "te-IN",
            "నమోదు చేయబడింది: peanut, dairy",
        ),
        (
            "budget",
            500,
            "ఐదు వందల రూపాయలు",
            None,
            "te-IN",
            "నమోదు చేయబడింది: 500 రూపాయలు",
        ),
    ],
)
# verify voice values normalize for form fields
def test_voice_fill_normalizes_multilingual_field_values(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    field_name: str,
    value: object,
    transcript: str,
    allowed_options: list[str] | None,
    speech_lang: str,
    confirmation_speech: str,
):
    _mock_gemini(
        monkeypatch,
        {"value": value, "transcript": transcript},
    )

    response = _voice_fill(
        client,
        field_name=field_name,
        allowed_options=allowed_options,
    )

    assert response.status_code == 200
    assert response.json() == {
        "field_name": field_name,
        "value": value,
        "transcript": transcript,
        "speech_lang": speech_lang,
        "confirmation_speech": confirmation_speech,
    }


# verify voice filling returns speech metadata
def test_voice_fill_returns_gemini_confirmation_and_locale(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    _mock_gemini(
        monkeypatch,
        {
            "value": "Hyderabad",
            "transcript": "హైదరాబాద్",
            "speech_lang": "te-IN",
            "confirmation_speech": "మీ నగరం హైదరాబాద్‌గా నమోదు చేయబడింది",
        },
    )

    response = _voice_fill(
        client,
        field_name="city",
        allowed_options=["Hyderabad"],
    )

    assert response.status_code == 200
    assert response.json()["speech_lang"] == "te-IN"
    assert response.json()["confirmation_speech"] == "మీ నగరం హైదరాబాద్‌గా నమోదు చేయబడింది"


# verify less-common language tags remain accepted
def test_voice_fill_accepts_unlisted_bcp47_language(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    _mock_gemini(
        monkeypatch,
        {
            "value": "Kochi",
            "transcript": "കൊച്ചി",
            "speech_lang": "ml-IN",
            "confirmation_speech": "കൊച്ചി എന്ന് രേഖപ്പെടുത്തി",
        },
    )

    response = _voice_fill(
        client,
        field_name="city",
        allowed_options=["Kochi"],
    )

    assert response.status_code == 200
    assert response.json()["speech_lang"] == "ml-IN"
    assert response.json()["confirmation_speech"] == "കൊച്ചി എന്ന് രേഖപ്പെടുത്തി"


# create a test user with normalized phone and password
def _create_user(
    client: TestClient,
    *,
    phone: str | None = None,
) -> tuple[str, str]:
    email = f"auth-extra-{uuid4().hex}@example.com"
    password = "TwiggyOld123"
    payload: dict[str, object] = {
        "email": email,
        "password": password,
        "name": "Test User",
        "city": "Bengaluru",
        "diet": "veg",
    }
    if phone is not None:
        payload["phone"] = phone
    response = client.post("/api/auth/signup", json=payload)
    assert response.status_code == 200
    return email, password


# accept an omitted budget at signup and an explicit null during profile updates
def test_signup_and_profile_accept_null_budget(client: TestClient):
    email = f"auth-budget-{uuid4().hex}@example.com"
    response = client.post(
        "/api/auth/signup",
        json={
            "email": email,
            "password": "TwiggyPass123",
            "name": "Budget Optional",
            "city": "Bengaluru",
            "diet": "veg",
        },
    )

    assert response.status_code == 200
    assert response.json()["user"]["budget"] is None

    token = response.json()["token"]
    updated = client.put(
        "/api/auth/profile",
        headers={"Authorization": f"Bearer {token}"},
        json={"budget": None},
    )

    assert updated.status_code == 200
    assert updated.json()["budget"] is None
    with SessionLocal() as db:
        user = db.scalar(select(User).where(User.email == email))
        assert user is not None
        assert user.budget is None


# generate a unique phone number for reset tests
def _unique_phone() -> str:
    return f"9{uuid4().int % 1_000_000_000:09d}"


# disable external providers for reset demo mode
def _use_demo_delivery(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in (
        "RESEND_API_KEY",
        "TWILIO_ACCOUNT_SID",
        "TWILIO_AUTH_TOKEN",
        "TWILIO_FROM_NUMBER",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("APP_ENV", "test")


# request a password reset for an account
def _request_reset(
    client: TestClient,
    identifier: str,
    channel: str = "email",
):
    return client.post(
        "/api/auth/forgot-password",
        json={"identifier": identifier, "channel": channel},
    )


# submit a reset code and replacement password
def _reset_password(
    client: TestClient,
    identifier: str,
    code: str,
    new_password: str = "TwiggyNew123",
):
    return client.post(
        "/api/auth/reset-password",
        json={
            "identifier": identifier,
            "code": code,
            "new_password": new_password,
        },
    )


# verify demo reset replaces the old password
def test_forgot_password_demo_code_resets_password_and_invalidates_old_password(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    _use_demo_delivery(monkeypatch)
    email, old_password = _create_user(client, phone=_unique_phone())
    requested = _request_reset(client, email.upper())

    assert requested.status_code == 200
    body = requested.json()
    assert body["delivery_mode"] == "demo"
    assert len(body["demo_code"]) == 6
    assert body["masked_destination"].startswith("a***@")

    reset = _reset_password(client, email, body["demo_code"])
    assert reset.status_code == 200
    assert client.post(
        "/api/auth/login",
        json={"email": email, "password": "TwiggyNew123"},
    ).status_code == 200
    assert client.post(
        "/api/auth/login",
        json={"email": email, "password": old_password},
    ).status_code == 401


# verify invalid and reused reset codes are rejected
def test_invalid_and_reused_reset_codes_are_rejected(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    _use_demo_delivery(monkeypatch)
    email, _ = _create_user(client)
    requested = _request_reset(client, email)
    code = requested.json()["demo_code"]
    wrong_code = f"{(int(code) + 1) % 1_000_000:06d}"

    invalid = _reset_password(client, email, wrong_code)
    assert invalid.status_code == 400
    assert _reset_password(client, email, code).status_code == 200
    assert _reset_password(client, email, code).status_code == 400


# verify SMS reset uses the normalized phone
def test_sms_reset_uses_registered_normalized_phone(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    _use_demo_delivery(monkeypatch)
    phone = _unique_phone()
    email, _ = _create_user(client, phone=phone)
    last_four = phone[-4:]

    requested = _request_reset(client, f"+91 {phone[:5]} {phone[5:]}", "sms")

    assert requested.status_code == 200
    body = requested.json()
    assert body["channel"] == "sms"
    assert body["masked_destination"] == f"+91******{last_four}"
    assert _reset_password(
        client,
        phone,
        body["demo_code"],
    ).status_code == 200
    assert client.post(
        "/api/auth/login",
        json={"email": email, "password": "TwiggyNew123"},
    ).status_code == 200


# verify five wrong codes lock the reset token
def test_reset_code_locks_after_five_incorrect_attempts(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    _use_demo_delivery(monkeypatch)
    email, _ = _create_user(client)
    code = _request_reset(client, email).json()["demo_code"]
    wrong_code = f"{(int(code) + 1) % 1_000_000:06d}"

    for _ in range(5):
        assert _reset_password(client, email, wrong_code).status_code == 400
    assert _reset_password(client, email, code).status_code == 400


# verify expired reset codes cannot change passwords
def test_expired_reset_code_is_rejected(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    _use_demo_delivery(monkeypatch)
    email, _ = _create_user(client)
    requested = _request_reset(client, email)
    with SessionLocal() as db:
        user = db.scalar(select(User).where(User.email == email))
        token = db.scalar(
            select(PasswordResetToken).where(PasswordResetToken.user_id == user.id)
        )
        token.expires_at = datetime.now(timezone.utc) - timedelta(minutes=1)
        db.commit()

    response = _reset_password(client, email, requested.json()["demo_code"])

    assert response.status_code == 400
