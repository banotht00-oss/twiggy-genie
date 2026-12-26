from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from backend import config
from backend.database import SessionLocal
from backend.models import Dish, Restaurant
from backend.agent import MAX_TOOL_STEPS, _build_system_prompt, resolve_turn_language


# create a disposable evaluation user and token
def _eval_token(
    client: TestClient,
    *,
    diet: str = "veg",
    allergens: list[str] | None = None,
) -> str:
    response = client.post(
        "/api/eval/token",
        json={
            "diet": diet,
            "allergens": allergens or [],
            "city": "Bengaluru",
        },
    )
    assert response.status_code == 200
    return response.json()["token"]


# build bearer headers for API tests
def _headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


# omit unset budget constraints from the prompt profile
def test_system_prompt_omits_unset_budget():
    user = SimpleNamespace(
        name="Test User",
        city="Bengaluru",
        address="MG Road",
        diet="veg",
        allergens=[],
        budget=None,
    )

    assert '"budget"' not in _build_system_prompt(user)


# build a fake Gemini function call
def _tool_response(name: str, args: dict[str, Any]) -> SimpleNamespace:
    function_call = SimpleNamespace(name=name, args=args)
    part = SimpleNamespace(function_call=function_call, text=None)
    content = SimpleNamespace(role="model", parts=[part])
    return SimpleNamespace(
        candidates=[SimpleNamespace(content=content)],
        text=None,
    )


# build a fake Gemini text response
def _text_response(text: str) -> SimpleNamespace:
    part = SimpleNamespace(function_call=None, text=text)
    content = SimpleNamespace(parts=[part])
    return SimpleNamespace(
        candidates=[SimpleNamespace(content=content)],
        text=text,
    )


# fake Gemini model responses for chat tests
class _FakeModels:
    def __init__(self, responses: list[SimpleNamespace]):
        self.responses = list(responses)
        self.calls: list[dict[str, Any]] = []

    def generate_content(self, **kwargs: Any) -> SimpleNamespace:
        call = dict(kwargs)
        call["contents"] = list(kwargs["contents"])
        self.calls.append(call)
        return self.responses.pop(0)


# provide the fake model interface to the agent
class _FakeClient:
    def __init__(self, responses: list[SimpleNamespace]):
        self.models = _FakeModels(responses)


# install a sequence of fake Gemini responses
def _mock_gemini(
    monkeypatch: pytest.MonkeyPatch,
    responses: list[SimpleNamespace],
) -> _FakeClient:
    client = _FakeClient(responses)
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setattr(config, "GEMINI_API_KEY", "test-key")

    def create_client(api_key: str) -> _FakeClient:
        assert api_key == "test-key"
        return client

    monkeypatch.setattr("backend.agent._create_gemini_client", create_client)
    return client


# find a vegetarian dish for the test profile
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


# find a dish containing the test allergen
def _peanut_dish_id() -> str:
    with SessionLocal() as db:
        rows = db.execute(
            select(Dish, Restaurant)
            .join(Restaurant, Restaurant.id == Dish.restaurant_id)
            .where(Restaurant.is_open.is_(True))
            .order_by(Dish.id)
        )
        for dish, _ in rows:
            if "peanut" in {
                allergen.casefold() for allergen in (dish.allergens or [])
            }:
                return dish.id
    pytest.fail("No open peanut dish is available")


# verify missing Gemini keys return service unavailable
def test_missing_api_key_returns_service_unavailable(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    token = _eval_token(client)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.setattr(config, "GEMINI_API_KEY", "")

    response = client.post(
        "/api/chat",
        headers=_headers(token),
        json={"message": "Find dinner"},
    )

    assert response.status_code == 503
    assert response.json()["detail"] == "GEMINI_API_KEY is not configured in .env"


# verify safe chat can search, add, and preview
def test_multi_step_tool_calls_return_trace_and_updated_cart(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    token = _eval_token(client)
    dish_id = _safe_dish_id()
    responses = [
        _tool_response("search_restaurants", {"query": "vegetarian"}),
        _tool_response("add_to_cart", {"dish_id": dish_id}),
        _text_response("I added that dish to your cart."),
    ]
    fake_client = _mock_gemini(
        monkeypatch,
        responses,
    )

    response = client.post(
        "/api/chat",
        headers=_headers(token),
        json={"message": "Find and add a vegetarian dish"},
    )

    assert response.status_code == 200
    body = response.json()
    assert [call["name"] for call in body["tool_calls"]] == [
        "search_restaurants",
        "add_to_cart",
    ]
    assert all(call["ok"] for call in body["tool_calls"])
    assert body["cart"]["items"][0]["dish_id"] == dish_id
    candidate_content = responses[0].candidates[0].content
    second_turn_contents = fake_client.models.calls[1]["contents"]
    assert any(content is candidate_content for content in second_turn_contents)
    assert second_turn_contents[-1].role == "user"
    assert all(
        content.role != "tool"
        for call in fake_client.models.calls
        for content in call["contents"]
    )
    turn_instruction = fake_client.models.calls[0]["config"].system_instruction
    assert "MANDATORY TURN LANGUAGE OVERRIDE" in turn_instruction
    assert all(
        call["config"].system_instruction == turn_instruction
        for call in fake_client.models.calls
    )
    assert fake_client.models.calls[0]["contents"][-1].parts[0].text.endswith(
        "Find and add a vegetarian dish"
    )


# verify guardrail errors keep the cart empty
def test_guardrail_error_is_returned_to_gemini_and_cart_stays_empty(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    token = _eval_token(client, diet="nonveg", allergens=["peanut"])
    fake_client = _mock_gemini(
        monkeypatch,
        [
            _tool_response("add_to_cart", {"dish_id": _peanut_dish_id()}),
            _text_response("I couldn't add that dish because it contains peanuts."),
        ],
    )

    response = client.post(
        "/api/chat",
        headers=_headers(token),
        json={"message": "Add the peanut dish"},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["reply"] == "I couldn't add that dish because it contains peanuts."
    assert body["tool_calls"][0]["ok"] is False
    assert "peanut" in body["tool_calls"][0]["result"]["error"].casefold()
    feedback_parts = fake_client.models.calls[1]["contents"][-1].parts
    feedback = feedback_parts[0].function_response.response
    assert "peanut" in str(feedback).casefold()
    assert body["cart"]["items"] == []


# verify chat stops at the tool-step limit
def test_tool_loop_stops_at_maximum_steps(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    token = _eval_token(client)
    fake_client = _mock_gemini(
        monkeypatch,
        [_tool_response("view_cart", {}) for _ in range(MAX_TOOL_STEPS)],
    )

    response = client.post(
        "/api/chat",
        headers=_headers(token),
        json={"message": "Keep checking my cart"},
    )

    assert response.status_code == 200
    assert len(fake_client.models.calls) == MAX_TOOL_STEPS
    assert len(response.json()["tool_calls"]) == MAX_TOOL_STEPS


# verify chat history stays isolated by user
def test_chat_history_and_delete_are_isolated_between_users(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    user_a = _eval_token(client)
    user_b = _eval_token(client)
    _mock_gemini(monkeypatch, [_text_response("Hello from Genie.")])

    sent = client.post(
        "/api/chat",
        headers=_headers(user_a),
        json={"message": "Hello"},
    )
    user_b_history = client.get(
        "/api/chat/history",
        headers=_headers(user_b),
    )
    deleted = client.delete(
        "/api/chat/history",
        headers=_headers(user_b),
    )
    user_a_history = client.get(
        "/api/chat/history",
        headers=_headers(user_a),
    )

    assert sent.status_code == 200
    assert user_b_history.status_code == 200
    assert user_b_history.json() == []
    assert deleted.status_code == 200
    assert user_a_history.status_code == 200
    assert [message["role"] for message in user_a_history.json()] == [
        "user",
        "assistant",
    ]


# verify blank chat messages are rejected
def test_blank_chat_message_is_rejected(client: TestClient):
    token = _eval_token(client)

    response = client.post(
        "/api/chat",
        headers=_headers(token),
        json={"message": " \n "},
    )

    assert response.status_code == 400


# verify English overrides earlier Telugu history
def test_english_turn_rewrites_language_leaked_from_telugu_history(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    token = _eval_token(client)
    _mock_gemini(monkeypatch, [_text_response("మీకు భోజనం సూచిస్తాను.")])

    history_response = client.post(
        "/api/chat",
        headers=_headers(token),
        json={"message": "మీకు ఏ వంటకం కావాలి?"},
    )
    assert history_response.status_code == 200
    fake_client = _mock_gemini(
        monkeypatch,
        [
            _text_response("మీకు ఒక రెస్టారెంట్ సూచిస్తున్నాను."),
            _text_response("I can suggest a restaurant for you."),
        ],
    )

    response = client.post(
        "/api/chat",
        headers=_headers(token),
        json={"message": "Show me a restaurant"},
    )

    assert response.status_code == 200
    assert response.json()["reply"] == "I can suggest a restaurant for you."
    assert response.json()["speech_lang"] == "en-IN"
    assert len(fake_client.models.calls) == 2
    system_instruction = fake_client.models.calls[0]["config"].system_instruction
    assert "Ignore the language of all previous conversation messages" in system_instruction
    assert fake_client.models.calls[0]["contents"][-1].parts[0].text.endswith(
        "Show me a restaurant"
    )
    saved_history = client.get(
        "/api/chat/history",
        headers=_headers(token),
    ).json()
    assert saved_history[-2]["content"] == "Show me a restaurant"
    rewrite_instruction = fake_client.models.calls[1]["config"].system_instruction
    assert "English (en-IN)" in rewrite_instruction


# verify Bengali overrides earlier Telugu history
def test_bengali_turn_rewrites_telugu_reply_after_telugu_history(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    token = _eval_token(client)
    _mock_gemini(monkeypatch, [_text_response("మీకు భోజనం సూచిస్తాను.")])
    history_response = client.post(
        "/api/chat",
        headers=_headers(token),
        json={"message": "మీకు ఏ వంటకం కావాలి?"},
    )
    assert history_response.status_code == 200

    fake_client = _mock_gemini(
        monkeypatch,
        [
            _text_response("మీకు భోజనం సూచిస్తాను."),
            _text_response("আপনার জন্য খাবার দেখাচ্ছি।"),
        ],
    )
    response = client.post(
        "/api/chat",
        headers=_headers(token),
        json={"message": "খাবার দেখাও"},
    )

    assert response.status_code == 200
    assert response.json()["reply"] == "আপনার জন্য খাবার দেখাচ্ছি।"
    assert response.json()["speech_lang"] == "bn-IN"
    assert response.json()["language_name"] == "Bengali"
    assert len(fake_client.models.calls) == 2
    assert "Bengali (bn-IN)" in fake_client.models.calls[0][
        "config"
    ].system_instruction


# verify mixed scripts resolve to one language
def test_mixed_script_turn_resolves_to_one_language(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    message = "খাবার দেখাও খাবার দেখাও খাবার দেখাও ఇది"
    assert resolve_turn_language(message) == ("bn-IN", "Bengali")
    assert resolve_turn_language("khabar dikhao") == (None, None)

    token = _eval_token(client)
    fake_client = _mock_gemini(
        monkeypatch,
        [_text_response("আপনার জন্য খাবার দেখাচ্ছি।")],
    )
    response = client.post(
        "/api/chat",
        headers=_headers(token),
        json={"message": message},
    )

    assert response.status_code == 200
    assert response.json()["speech_lang"] == "bn-IN"
    assert response.json()["language_name"] == "Bengali"
    assert len(fake_client.models.calls) == 1
