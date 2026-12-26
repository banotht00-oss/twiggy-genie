import logging
import os

import httpx

from backend.services import ServiceError

logger = logging.getLogger(__name__)
_TIMEOUT_SECONDS = 10.0

# --- Delivery Providers ---

# check whether email or SMS is configured
def configured_delivery_mode(channel: str) -> str | None:
    if channel == "email":
        return "email" if os.getenv("RESEND_API_KEY", "").strip() else None
    if all(
        os.getenv(name, "").strip()
        for name in (
            "TWILIO_ACCOUNT_SID",
            "TWILIO_AUTH_TOKEN",
            "TWILIO_FROM_NUMBER",
        )
    ):
        return "sms"
    return None


# fall back to demo reset delivery
def _demo_fallback(channel: str, code: str) -> str:
    logger.warning("Password reset demo code for %s: %s", channel, code)
    return "demo"


# send a reset code by email or SMS
def send_password_reset(channel: str, destination: str, code: str) -> str:
    if channel == "email":
        api_key = os.getenv("RESEND_API_KEY", "").strip()
        if not api_key:
            return _demo_fallback(channel, code)

        payload = {
            "from": os.getenv("RESEND_FROM_EMAIL", "onboarding@resend.dev"),
            "to": [destination],
            "subject": "Your Twiggy Genie password reset code",
            "text": f"Your password reset code is {code}. It expires in 15 minutes.",
        }
        try:
            response = httpx.post(
                "https://api.resend.com/emails",
                headers={"Authorization": f"Bearer {api_key}"},
                json=payload,
                timeout=_TIMEOUT_SECONDS,
            )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            if os.getenv("APP_ENV", "development").casefold() in {
                "development",
                "dev",
                "demo",
                "test",
            }:
                return _demo_fallback(channel, code)
            raise ServiceError(
                "Could not deliver the reset code. Please try again.",
                status_code=503,
            ) from exc
        return "email"

    account_sid = os.getenv("TWILIO_ACCOUNT_SID", "").strip()
    auth_token = os.getenv("TWILIO_AUTH_TOKEN", "").strip()
    from_number = os.getenv("TWILIO_FROM_NUMBER", "").strip()
    if not all((account_sid, auth_token, from_number)):
        return _demo_fallback(channel, code)

    payload = {
        "From": from_number,
        "To": destination,
        "Body": f"Your Twiggy Genie password reset code is {code}. It expires in 15 minutes.",
    }
    try:
        response = httpx.post(
            f"https://api.twilio.com/2010-04-01/Accounts/{account_sid}/Messages.json",
            auth=(account_sid, auth_token),
            data=payload,
            timeout=_TIMEOUT_SECONDS,
        )
        response.raise_for_status()
    except httpx.HTTPError as exc:
        if os.getenv("APP_ENV", "development").casefold() in {
            "development",
            "dev",
            "demo",
            "test",
        }:
            return _demo_fallback(channel, code)
        raise ServiceError(
            "Could not deliver the reset code. Please try again.",
            status_code=503,
        ) from exc
    return "sms"
# Password reset delivery through email, SMS, or demo fallback
