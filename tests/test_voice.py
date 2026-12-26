import base64
import json
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from backend import agent, config
from backend.database import SessionLocal
from backend.models import Dish, Restaurant


# create a disposable evaluation voice-test user
def _eval_token(client: TestClient) -> str:
    response = client.post(
        "/api/eval/token",
        json={"diet": "veg", "allergens": [], "city": "Bengaluru"},
    )
    assert response.status_code == 200
    return response.json()["token"]


# find a vegetarian dish safe for voice chat tests
def _safe_dish_id() -> str:
    with SessionLocal() as db:
        rows = db.execute(
            select(Dish, Restaurant)
            .join(Restaurant, Restaurant.id == Dish.restaurant_id)
            .where(Restaurant.is_open.is_(True), Dish.veg_type == "veg")
            .order_by(Dish.id)
        )
        for dish, _ in rows:
            if not dish.allergens:
                return dish.id
    pytest.fail("No open vegetarian dish without allergens is available")


# create a test order through the public API
def _create_order(client: TestClient, token: str) -> dict[str, Any]:
    headers = {"Authorization": f"Bearer {token}"}
    added = client.post(
        "/api/cart/items",
        headers=headers,
        json={"dish_id": _safe_dish_id(), "quantity": 1},
    )
    assert added.status_code == 200
    preview = client.post("/api/orders/preview", headers=headers)
    assert preview.status_code == 200
    placed = client.post(
        "/api/orders",
        headers=headers,
        json={"confirmation_id": preview.json()["confirmation_id"]},
    )
    assert placed.status_code == 200
    return placed.json()


# build a fake Gemini voice-chat tool call
def _tool_response(name: str, args: dict[str, Any]) -> SimpleNamespace:
    function_call = SimpleNamespace(name=name, args=args)
    part = SimpleNamespace(function_call=function_call, text=None)
    return SimpleNamespace(
        candidates=[
            SimpleNamespace(content=SimpleNamespace(role="model", parts=[part]))
        ],
        text=None,
    )


# build a fake Gemini voice-chat text response
def _text_response(text: str) -> SimpleNamespace:
    part = SimpleNamespace(function_call=None, text=text)
    return SimpleNamespace(
        candidates=[SimpleNamespace(content=SimpleNamespace(parts=[part]))],
        text=text,
    )


# fake Gemini model responses for voice chat tests
class _FakeModels:
    def __init__(self, responses: list[SimpleNamespace]):
        self.responses = list(responses)
        self.calls: list[dict[str, Any]] = []

    def generate_content(self, **kwargs: Any) -> SimpleNamespace:
        self.calls.append(kwargs)
        return self.responses.pop(0)


# install fake voice and chat responses for one test
def _mock_gemini(
    monkeypatch: pytest.MonkeyPatch,
    responses: list[SimpleNamespace],
) -> SimpleNamespace:
    client = SimpleNamespace(models=_FakeModels(responses))
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setattr(config, "GEMINI_API_KEY", "test-key")
    monkeypatch.setattr("backend.agent._create_gemini_client", lambda _: client)
    return client


# verify code-switched voice chat updates safely
def test_voice_chat_transcribes_code_switch_and_updates_cart(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    token = _eval_token(client)
    dish_id = _safe_dish_id()
    fake_client = _mock_gemini(
        monkeypatch,
        [
            _text_response(
                json.dumps(
                    {
                        "transcript": "Add this dish, please. Abhi order karo.",
                        "speech_lang": "hi-IN",
                        "language_name": "Hindi",
                    }
                )
            ),
            _tool_response("add_to_cart", {"dish_id": dish_id, "quantity": 1}),
            _text_response("मैंने इसे आपके कार्ट में जोड़ दिया है।"),
        ],
    )

    response = client.post(
        "/api/chat/voice",
        headers={"Authorization": f"Bearer {token}"},
        json={
            "audio_base64": base64.b64encode(b"fake audio").decode("ascii"),
            "mime_type": "audio/webm;codecs=opus",
        },
    )

    assert response.status_code == 200
    body = response.json()
    assert body["transcript"] == "Add this dish, please. Abhi order karo."
    assert body["speech_lang"] == "hi-IN"
    assert body["language_name"] == "Hindi"
    assert body["reply"] == "मैंने इसे आपके कार्ट में जोड़ दिया है।"
    assert body["cart"]["items"][0]["dish_id"] == dish_id
    assert "Hindi (hi-IN)" in fake_client.models.calls[1][
        "config"
    ].system_instruction


# verify transcript keeps its native script
def test_voice_chat_preserves_single_language_transcript_in_native_script(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    token = _eval_token(client)
    transcript = "ఈ రోజు నాకు భోజనం సూచించండి"
    fake_client = _mock_gemini(
        monkeypatch,
        [
            _text_response(
                json.dumps({"transcript": transcript, "speech_lang": "te-IN"})
            ),
            _text_response("మీకు భోజనాన్ని సూచిస్తాను."),
        ],
    )

    response = client.post(
        "/api/chat/voice",
        headers={"Authorization": f"Bearer {token}"},
        json={
            "audio_base64": base64.b64encode(b"fake audio").decode("ascii"),
            "mime_type": "audio/webm",
        },
    )

    assert response.status_code == 200
    assert response.json()["transcript"] == transcript
    assert response.json()["speech_lang"] == "te-IN"
    assert fake_client.models.calls[1]["contents"][-1].parts[0].text.endswith(transcript)


# verify replies stay in detected Kannada script
def test_voice_chat_rewrites_non_kannada_reply_to_native_kannada_script(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    token = _eval_token(client)
    fake_client = _mock_gemini(
        monkeypatch,
        [
            _text_response(
                json.dumps(
                    {
                        "transcript": "ಊಟ ತೋರಿಸಿ",
                        "speech_lang": "kn-IN",
                        "language_name": "Kannada",
                    },
                    ensure_ascii=False,
                )
            ),
            _text_response("Berikut adalah beberapa pilihan makanan."),
            _text_response("ಕೆಲವು ಊಟದ ಆಯ್ಕೆಗಳು ಇಲ್ಲಿವೆ."),
        ],
    )

    response = client.post(
        "/api/chat/voice",
        headers={"Authorization": f"Bearer {token}"},
        json={
            "audio_base64": base64.b64encode(b"fake audio").decode("ascii"),
            "mime_type": "audio/webm",
        },
    )

    assert response.status_code == 200
    assert response.json()["reply"] == "ಕೆಲವು ಊಟದ ಆಯ್ಕೆಗಳು ಇಲ್ಲಿವೆ."
    assert len(fake_client.models.calls) == 3
    assert "Kannada (kn-IN)" in fake_client.models.calls[2][
        "config"
    ].system_instruction


# verify dynamic BCP-47 tags remain supported
def test_voice_transcription_accepts_unlisted_bcp47_language(
    monkeypatch: pytest.MonkeyPatch,
):
    _mock_gemini(
        monkeypatch,
        [_text_response(json.dumps({"transcript": "Hola", "speech_lang": "es-es"}))],
    )

    transcription = agent.transcribe_multilingual_audio(b"fake audio", "audio/webm")

    assert transcription == {
        "transcript": "Hola",
        "speech_lang": "es-ES",
        "language_name": "Spanish",
    }


# verify resolved languages reuse status speech cache
def test_order_status_speech_cache_uses_resolved_language(
    monkeypatch: pytest.MonkeyPatch,
):
    agent._ORDER_STATUS_SPEECH_CACHE.clear()
    fake_client = _mock_gemini(
        monkeypatch,
        [
            _text_response(
                json.dumps(
                    {
                        "status_text": "The order is being prepared.",
                        "speech_lang": "en-IN",
                        "language_name": "English",
                    }
                )
            )
        ],
    )

    first = agent.generate_order_status_speech(
        "PREPARING",
        ["Please update my order."],
        "en-IN",
    )
    second = agent.generate_order_status_speech(
        "PREPARING",
        ["Please update my order."],
        "en-IN",
    )

    assert first == second
    assert len(fake_client.models.calls) == 1


@pytest.mark.parametrize(
    ("audio_base64", "expected_status"),
    [
        ("", 400),
        (
            base64.b64encode(b"x" * (10 * 1024 * 1024 + 1)).decode("ascii"),
            413,
        ),
    ],
)
# verify empty and oversized voice audio are rejected
def test_voice_chat_rejects_empty_or_oversized_audio(
    client: TestClient,
    audio_base64: str,
    expected_status: int,
):
    token = _eval_token(client)

    response = client.post(
        "/api/chat/voice",
        headers={"Authorization": f"Bearer {token}"},
        json={"audio_base64": audio_base64, "mime_type": "audio/webm"},
    )

    assert response.status_code == expected_status


# verify voice chat requires authentication
def test_voice_chat_requires_authentication(client: TestClient):
    response = client.post(
        "/api/chat/voice",
        json={"audio_base64": "YXVkaW8=", "mime_type": "audio/webm"},
    )

    assert response.status_code == 401


@pytest.mark.parametrize(
    ("speech_lang", "language_name", "status_text", "chat_sample"),
    [
        ("ml-IN", "Malayalam", "നിങ്ങളുടെ ഓർഡർ നൽകിയിട്ടുണ്ട്.", ["എന്റെ ഓർഡർ എവിടെയാണ്?"]),
        ("es-ES", "Spanish", "Tu pedido ha sido realizado.", ["¿Dónde está mi pedido?"]),
    ],
)
# verify status speech supports dynamic languages
def test_order_status_speech_supports_dynamic_languages(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    speech_lang: str,
    language_name: str,
    status_text: str,
    chat_sample: list[str],
):
    token = _eval_token(client)
    order = _create_order(client, token)
    _mock_gemini(
        monkeypatch,
        [
            _text_response(
                json.dumps(
                    {
                        "status_text": status_text,
                        "speech_lang": speech_lang,
                        "language_name": language_name,
                    },
                    ensure_ascii=False,
                )
            )
        ],
    )

    response = client.post(
        f"/api/orders/{order['id']}/status-speech",
        headers={"Authorization": f"Bearer {token}"},
        json={
            "chat_sample": chat_sample,
            "preferred_lang": speech_lang,
        },
    )

    assert response.status_code == 200
    body = response.json()
    assert body["order_id"] == order["id"]
    assert body["status"] == "PLACED"
    assert body["status_text"] == status_text
    assert body["speech_lang"] == speech_lang
    assert body["language_name"] == language_name


# verify status speech hides another user's order
def test_order_status_speech_hides_another_users_order(client: TestClient):
    owner_token = _eval_token(client)
    other_user_token = _eval_token(client)
    order = _create_order(client, owner_token)

    response = client.post(
        f"/api/orders/{order['id']}/status-speech",
        headers={"Authorization": f"Bearer {other_user_token}"},
        json={"preferred_lang": "en-IN"},
    )

    assert response.status_code == 404


# verify status speech requires authentication
def test_order_status_speech_requires_authentication(client: TestClient):
    response = client.post(
        "/api/orders/not-a-real-order/status-speech",
        json={"preferred_lang": "en-IN"},
    )

    assert response.status_code == 401
