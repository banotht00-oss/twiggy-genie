import base64
import json
import math
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from backend import config
from backend.database import SessionLocal
from backend.models import Dish, Restaurant


# create an evaluation token with profile values
def _token(client: TestClient, diet: str = "nonveg", allergens=None, budget: int = 500) -> str:
    response = client.post(
        "/api/eval/token",
        json={
            "diet": diet,
            "allergens": allergens or [],
            "city": "Bengaluru",
            "budget": budget,
        },
    )
    assert response.status_code == 200
    return response.json()["token"]


# build bearer headers for group-order tests
def _headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


# return a lightweight dish model for unit setup
def _dish(**filters) -> Dish:
    with SessionLocal() as db:
        restaurants = {
            row.id: row
            for row in db.scalars(select(Restaurant)).all()
        }
        for dish in db.scalars(select(Dish).order_by(Dish.id)).all():
            restaurant = restaurants[dish.restaurant_id]
            if not restaurant.is_open:
                continue
            if filters.get("restaurant_id") and dish.restaurant_id != filters["restaurant_id"]:
                continue
            if filters.get("veg_type") and dish.veg_type != filters["veg_type"]:
                continue
            if filters.get("allergen") and filters["allergen"].casefold() not in {
                value.casefold() for value in dish.allergens or []
            }:
                continue
            if filters.get("jain_friendly") is not None and dish.jain_friendly != filters["jain_friendly"]:
                continue
            return dish
    raise AssertionError("No matching open dish found")


# create a group session through the REST API
def _create(
    client: TestClient,
    token: str,
    dish_id: str | None = None,
    carry=False,
    restaurant_id: str | None = None,
):
    if dish_id is not None:
        cart_response = client.post(
            "/api/cart/items",
            headers=_headers(token),
            json={"dish_id": dish_id, "quantity": 1, "clear_existing": False},
        )
        assert cart_response.status_code == 200, cart_response.text
        with SessionLocal() as db:
            dish = db.get(Dish, dish_id)
            assert dish is not None
            restaurant_id = restaurant_id or dish.restaurant_id
    body = {
        "restaurant_id": restaurant_id,
        "carry_over_cart": carry,
    }
    created = client.post("/api/group-orders", headers=_headers(token), json=body)
    assert created.status_code == 200, created.text
    return created


# verify host setup and guest join create a session
def test_host_creation_profile_and_guest_join(client: TestClient):
    dish = _dish(veg_type="veg", jain_friendly=True)
    token = _token(client, diet="jain", allergens=["peanut"], budget=700)
    created = _create(client, token, dish.id, carry=True)
    assert created.status_code == 200
    code = created.json()["share_code"]
    participant = created.json()["session"]["participants"][0]
    assert participant["diet"] == "jain"
    assert participant["allergens"] == ["peanut"]
    assert participant["personal_budget"] == 700
    assert created.json()["session"]["per_person_limit"] is None
    assert participant["items"][0]["dish_id"] == dish.id

    joined = client.post(
        f"/api/group-orders/{code}/join",
        json={
            "display_name": "Guest One",
            "diet": "veg",
            "allergens": ["gluten"],
            "personal_budget": 300,
        },
    )
    assert joined.status_code == 200
    assert joined.json()["participant"]["display_name"] == "Guest One"
    assert joined.json()["guest_token"]
    snapshot = client.get(f"/api/group-orders/{code}")
    assert snapshot.status_code == 200
    assert "guest_token" not in snapshot.text


# allow a host without a meal budget to create an uncapped group order
def test_host_without_budget_can_create_group_order(client: TestClient):
    restaurant_id = f"X{uuid4().hex[:3].upper()}"
    with SessionLocal.begin() as db:
        db.add(
            Restaurant(
                id=restaurant_id,
                name="Budget Test Restaurant",
                city="Bengaluru",
                cuisine="Indian",
                description="",
                lat=12.9716,
                lng=77.5946,
                rating=4.5,
                open_hours="10:00-22:00",
                is_open=True,
                price_band=1,
            )
        )

    signup = client.post(
        "/api/auth/signup",
        json={
            "email": f"group-budget-{uuid4().hex}@example.com",
            "password": "TwiggyPass123",
            "name": "No Budget",
            "city": "Bengaluru",
            "diet": "veg",
        },
    )
    assert signup.status_code == 200
    assert signup.json()["user"]["budget"] is None

    created = _create(
        client,
        signup.json()["token"],
        restaurant_id=restaurant_id,
    )

    assert created.status_code == 200
    assert created.json()["session"]["participants"][0]["personal_budget"] is None


# verify participant safety rules stay isolated
def test_per_participant_safety_is_isolated(client: TestClient):
    with SessionLocal() as db:
        open_restaurants = db.scalars(
            select(Restaurant).where(Restaurant.is_open.is_(True)).order_by(Restaurant.id)
        ).all()
        dishes = db.scalars(select(Dish).order_by(Dish.id)).all()
        pair = next(
            (
                (
                    next(
                        dish for dish in dishes
                        if dish.restaurant_id == restaurant.id
                        and "peanut" in {value.casefold() for value in dish.allergens or []}
                    ),
                    next(
                        dish for dish in dishes
                        if dish.restaurant_id == restaurant.id
                        and dish.veg_type == "nonveg"
                    ),
                )
                for restaurant in open_restaurants
                if any(
                    dish.restaurant_id == restaurant.id
                    and "peanut" in {value.casefold() for value in dish.allergens or []}
                    for dish in dishes
                )
                and any(
                    dish.restaurant_id == restaurant.id and dish.veg_type == "nonveg"
                    for dish in dishes
                )
            ),
            None,
        )
    assert pair is not None, "No open restaurant has both a peanut and non-vegetarian dish"
    peanut_dish, nonveg_dish = pair
    host = _token(client, diet="nonveg", allergens=[], budget=5000)
    created = _create(client, host, restaurant_id=peanut_dish.restaurant_id)
    code = created.json()["share_code"]
    guest = client.post(
        f"/api/group-orders/{code}/join",
        json={"display_name": "Allergic Guest", "diet": "veg", "allergens": ["peanut"]},
    )
    guest_headers = {"X-Group-Token": guest.json()["guest_token"]}

    blocked = client.post(
        f"/api/group-orders/{code}/items",
        headers=guest_headers,
        json={"dish_id": peanut_dish.id, "quantity": 1},
    )
    assert blocked.status_code == 400
    assert "peanut" in blocked.json()["detail"].casefold()
    blocked_nonveg = client.post(
        f"/api/group-orders/{code}/items",
        headers=guest_headers,
        json={"dish_id": nonveg_dish.id, "quantity": 1},
    )
    assert blocked_nonveg.status_code == 400

    host_add = client.post(
        f"/api/group-orders/{code}/items",
        headers=_headers(host),
        json={"dish_id": peanut_dish.id, "quantity": 1},
    )
    assert host_add.status_code == 200


# verify menu safety labels match the viewer
def test_menu_safety_annotations_are_viewer_specific(client: TestClient):
    dish = _dish(allergen="peanut")
    host = _token(client, diet="nonveg", allergens=[], budget=5000)
    code = _create(client, host, restaurant_id=dish.restaurant_id).json()["share_code"]
    guest_join = client.post(
        f"/api/group-orders/{code}/join",
        json={"display_name": "Guest", "diet": "veg", "allergens": ["peanut"]},
    )
    guest_headers = {"X-Group-Token": guest_join.json()["guest_token"]}

    host_menu = client.get(f"/api/group-orders/{code}", headers=_headers(host)).json()["menu"]
    guest_menu = client.get(f"/api/group-orders/{code}", headers=guest_headers).json()["menu"]
    host_dish = next(row for row in host_menu if row["id"] == dish.id)
    guest_dish = next(row for row in guest_menu if row["id"] == dish.id)
    assert host_dish["safe_for_viewer"] is True
    assert guest_dish["safe_for_viewer"] is False
    assert guest_dish["blocked_reason"]


# verify personal budgets stay isolated
def test_personal_budgets_are_isolated_per_participant(client: TestClient):
    dish = _dish(veg_type="veg")
    host = _token(client, diet="veg", budget=dish.price)
    code = _create(
        client,
        host,
        restaurant_id=dish.restaurant_id,
    ).json()["share_code"]
    low_budget_guest = client.post(
        f"/api/group-orders/{code}/join",
        json={"display_name": "Guest", "diet": "veg", "allergens": [], "personal_budget": dish.price},
    )
    high_budget_guest = client.post(
        f"/api/group-orders/{code}/join",
        json={
            "display_name": "Higher Budget Guest",
            "diet": "veg",
            "allergens": [],
            "personal_budget": dish.price * 3,
        },
    )
    low_budget_headers = {"X-Group-Token": low_budget_guest.json()["guest_token"]}
    high_budget_headers = {"X-Group-Token": high_budget_guest.json()["guest_token"]}
    quantity = 2

    blocked_host = client.post(
        f"/api/group-orders/{code}/items",
        headers=_headers(host),
        json={"dish_id": dish.id, "quantity": quantity},
    )
    blocked_guest = client.post(
        f"/api/group-orders/{code}/items",
        headers=low_budget_headers,
        json={"dish_id": dish.id, "quantity": quantity},
    )
    allowed_guest = client.post(
        f"/api/group-orders/{code}/items",
        headers=high_budget_headers,
        json={"dish_id": dish.id, "quantity": quantity},
    )
    assert blocked_host.status_code == 400
    assert blocked_guest.status_code == 400
    assert "₹" in blocked_host.json()["detail"]
    assert allowed_guest.status_code == 200
    participant_totals = {
        participant["display_name"]: participant["subtotal"]
        for participant in allowed_guest.json()["participants"]
    }
    assert participant_totals["Guest"] == 0
    assert participant_totals["Higher Budget Guest"] == dish.price * quantity


# fake Gemini menu-search responses for voice tests
class _FakeGeminiModels:
    def __init__(self, responses: list[dict[str, str]]):
        self.responses = list(responses)
        self.calls: list[dict[str, Any]] = []

    def generate_content(self, **kwargs: Any) -> SimpleNamespace:
        self.calls.append(kwargs)
        return SimpleNamespace(text=json.dumps(self.responses.pop(0), ensure_ascii=False))


# install a fake Gemini menu voice-search model
def _mock_menu_search_gemini(
    monkeypatch: pytest.MonkeyPatch,
    responses: list[dict[str, str]],
) -> _FakeGeminiModels:
    models = _FakeGeminiModels(responses)
    client = SimpleNamespace(models=models)
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setattr(config, "GEMINI_API_KEY", "test-key")
    monkeypatch.setattr("backend.agent._create_gemini_client", lambda _: client)
    return models


# build a base64 group voice-search request
def _voice_search_payload(audio_bytes: bytes = b"fake audio") -> dict[str, str]:
    return {
        "audio_base64": base64.b64encode(audio_bytes).decode("ascii"),
        "mime_type": "audio/webm;codecs=opus",
    }


# verify host and guest can search by voice
def test_group_voice_search_accepts_host_and_guest(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    dish = _dish()
    host = _token(client, diet="nonveg", budget=5000)
    code = _create(client, host, restaurant_id=dish.restaurant_id).json()["share_code"]
    guest = client.post(
        f"/api/group-orders/{code}/join",
        json={"display_name": "Guest", "diet": "veg", "allergens": []},
    ).json()
    fake_models = _mock_menu_search_gemini(
        monkeypatch,
        [
            {
                "transcript": "मसाला डोसा दिखाओ",
                "search_query": "dosa",
                "speech_lang": "hi-IN",
            },
            {
                "transcript": "పీనట్ ఉన్న వంటకం",
                "search_query": "peanut",
                "speech_lang": "te-IN",
            },
        ],
    )

    host_result = client.post(
        f"/api/group-orders/{code}/voice-search",
        headers=_headers(host),
        json=_voice_search_payload(),
    )
    guest_result = client.post(
        f"/api/group-orders/{code}/voice-search",
        headers={"X-Group-Token": guest["guest_token"]},
        json=_voice_search_payload(),
    )

    assert host_result.status_code == 200
    assert host_result.json() == {
        "transcript": "मसाला डोसा दिखाओ",
        "search_query": "dosa",
        "speech_lang": "hi-IN",
    }
    assert guest_result.status_code == 200
    assert guest_result.json() == {
        "transcript": "పీనట్ ఉన్న వంటకం",
        "search_query": "peanut",
        "speech_lang": "te-IN",
    }
    assert len(fake_models.calls) == 2


# verify invalid group voice searches are rejected
def test_group_voice_search_rejects_unauthenticated_empty_and_oversized_audio(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    dish = _dish()
    host = _token(client, diet="veg")
    code = _create(client, host, restaurant_id=dish.restaurant_id).json()["share_code"]
    path = f"/api/group-orders/{code}/voice-search"

    unauthenticated = client.post(path, json=_voice_search_payload())
    empty = client.post(
        path,
        headers=_headers(host),
        json=_voice_search_payload(b""),
    )
    monkeypatch.setattr("backend.group_orders.MAX_GROUP_VOICE_AUDIO_BYTES", 3)
    oversized = client.post(
        path,
        headers=_headers(host),
        json=_voice_search_payload(b"four"),
    )

    assert unauthenticated.status_code == 401
    assert empty.status_code == 400
    assert oversized.status_code == 413


# verify preferences reject unsafe existing items
def test_preferences_reject_conflicts_and_allow_safe_updates(client: TestClient):
    veg_dish = _dish(veg_type="veg", jain_friendly=False)
    host = _token(client, diet="nonveg", budget=5000)
    code = _create(
        client,
        host,
        restaurant_id=veg_dish.restaurant_id,
    ).json()["share_code"]
    assert client.post(
        f"/api/group-orders/{code}/items",
        headers=_headers(host),
        json={"dish_id": veg_dish.id, "quantity": 1},
    ).status_code == 200
    rejected = client.patch(
        f"/api/group-orders/{code}/preferences",
        headers=_headers(host),
        json={"diet": "jain", "allergens": [], "personal_budget": 5000},
    )

    guest_join = client.post(
        f"/api/group-orders/{code}/join",
        json={"display_name": "Guest", "diet": "nonveg", "allergens": []},
    )
    guest_headers = {"X-Group-Token": guest_join.json()["guest_token"]}
    guest_safe = client.patch(
        f"/api/group-orders/{code}/preferences",
        headers=guest_headers,
        json={"diet": "veg", "allergens": [], "personal_budget": 500},
    )
    assert rejected.status_code == 400
    assert "conflict" in rejected.json()["detail"].casefold()
    assert guest_safe.status_code == 200


# verify guests cannot change another participant
def test_guest_cannot_modify_another_participant_or_host_controls(client: TestClient):
    dish = _dish(veg_type="veg")
    host = _token(client, diet="veg", budget=5000)
    code = _create(client, host, restaurant_id=dish.restaurant_id).json()["share_code"]
    host_add = client.post(
        f"/api/group-orders/{code}/items",
        headers=_headers(host),
        json={"dish_id": dish.id, "quantity": 1},
    )
    item_id = host_add.json()["participants"][0]["items"][0]["id"]
    guest_a = client.post(
        f"/api/group-orders/{code}/join",
        json={"display_name": "A", "diet": "veg", "allergens": []},
    ).json()
    guest_b = client.post(
        f"/api/group-orders/{code}/join",
        json={"display_name": "B", "diet": "veg", "allergens": []},
    ).json()
    headers_b = {"X-Group-Token": guest_b["guest_token"]}

    assert client.patch(
        f"/api/group-orders/{code}/items/{item_id}",
        headers=headers_b,
        json={"quantity": 2},
    ).status_code == 403
    assert client.delete(
        f"/api/group-orders/{code}/items/{item_id}",
        headers=headers_b,
    ).status_code == 403
    assert client.post(
        f"/api/group-orders/{code}/lock",
        headers=headers_b,
        json={"locked": True},
    ).status_code == 403
    assert client.post(
        f"/api/group-orders/{code}/preview",
        headers=headers_b,
    ).status_code == 403
    assert client.post(
        f"/api/group-orders/{code}/confirm",
        headers=headers_b,
        json={"confirmation_id": "fake"},
    ).status_code == 403


# verify previews protect stale and high-value checkout
def test_preview_confirm_fake_stale_and_high_value(client: TestClient):
    dish = _dish(veg_type="veg")
    host = _token(client, diet="veg", budget=10000)
    code = _create(client, host, restaurant_id=dish.restaurant_id).json()["share_code"]
    quantity = math.floor(2000 / dish.price) + 1
    assert client.post(
        f"/api/group-orders/{code}/items",
        headers=_headers(host),
        json={"dish_id": dish.id, "quantity": quantity},
    ).status_code == 200

    fake = client.post(
        f"/api/group-orders/{code}/confirm",
        headers=_headers(host),
        json={"confirmation_id": "fake"},
    )
    assert fake.status_code == 400
    preview = client.post(
        f"/api/group-orders/{code}/preview",
        headers=_headers(host),
    )
    assert preview.status_code == 200
    confirmation_id = preview.json()["confirmation_id"]
    assert client.post(
        f"/api/group-orders/{code}/items",
        headers=_headers(host),
        json={"dish_id": dish.id, "quantity": 1},
    ).status_code == 200
    stale = client.post(
        f"/api/group-orders/{code}/confirm",
        headers=_headers(host),
        json={"confirmation_id": confirmation_id},
    )
    assert stale.status_code == 400
    assert "changed" in stale.json()["detail"].casefold()

    preview2 = client.post(
        f"/api/group-orders/{code}/preview",
        headers=_headers(host),
    )
    rejected = client.post(
        f"/api/group-orders/{code}/confirm",
        headers=_headers(host),
        json={"confirmation_id": preview2.json()["confirmation_id"]},
    )
    assert rejected.status_code == 400
    placed = client.post(
        f"/api/group-orders/{code}/confirm",
        headers=_headers(host),
        json={
            "confirmation_id": preview2.json()["confirmation_id"],
            "confirm_high_value": True,
        },
    )
    assert placed.status_code == 200
    order_id = placed.json()["order"]["id"]
    assert client.get("/api/orders", headers=_headers(host)).status_code == 200
    assert any(row["id"] == order_id for row in client.get("/api/orders", headers=_headers(host)).json())
    snapshot = client.get(f"/api/group-orders/{code}", headers=_headers(host)).json()
    assert snapshot["status"] == "PLACED"
    assert snapshot["order"]["id"] == order_id


# verify confirmation clears cart and saves history
def test_confirm_clears_carried_cart_and_moves_group_to_history(client: TestClient):
    dish = _dish()
    host = _token(client, diet="nonveg", budget=10000)
    created = _create(client, host, dish.id, carry=True)
    code = created.json()["share_code"]

    preview = client.post(
        f"/api/group-orders/{code}/preview",
        headers=_headers(host),
    )
    assert preview.status_code == 200
    placed = client.post(
        f"/api/group-orders/{code}/confirm",
        headers=_headers(host),
        json={
            "confirmation_id": preview.json()["confirmation_id"],
            "confirm_high_value": True,
        },
    )
    assert placed.status_code == 200

    assert client.get("/api/cart", headers=_headers(host)).json()["items"] == []
    assert client.get("/api/group-orders/active", headers=_headers(host)).json()["session"] is None
    history = client.get("/api/group-orders/history", headers=_headers(host))
    assert history.status_code == 200
    assert len(history.json()) == 1
    entry = history.json()[0]
    assert entry["share_code"] == code
    assert entry["status"] == "PLACED"
    assert entry["final_order_id"] == placed.json()["order"]["id"]
    assert entry["participant_count"] == 1
    assert entry["splits"][0]["items"][0]["name"] == dish.name
    assert "guest_token" not in history.text


# verify cancellation moves a session to history
def test_cancelled_group_moves_from_active_to_history(client: TestClient):
    dish = _dish()
    host = _token(client, diet="nonveg", budget=10000)
    code = _create(client, host, restaurant_id=dish.restaurant_id).json()["share_code"]

    cancelled = client.post(
        f"/api/group-orders/{code}/cancel",
        headers=_headers(host),
    )

    assert cancelled.status_code == 200
    assert client.get("/api/group-orders/active", headers=_headers(host)).json()["session"] is None
    history = client.get("/api/group-orders/history", headers=_headers(host))
    assert history.status_code == 200
    assert history.json()[0]["status"] == "CANCELLED"
    assert history.json()[0]["cancel_reason"] == "Cancelled by host"


# verify history includes only host sessions
def test_group_order_history_is_scoped_to_host(client: TestClient):
    dish = _dish()
    host = _token(client, diet="nonveg", budget=10000)
    other_user = _token(client, diet="veg", budget=10000)
    code = _create(client, host, restaurant_id=dish.restaurant_id).json()["share_code"]
    assert client.post(
        f"/api/group-orders/{code}/cancel",
        headers=_headers(host),
        json={"reason": "Changed plans"},
    ).status_code == 200

    host_history = client.get("/api/group-orders/history", headers=_headers(host))
    other_history = client.get("/api/group-orders/history", headers=_headers(other_user))

    assert host_history.status_code == 200
    assert host_history.json()[0]["cancel_reason"] == "Changed plans"
    assert other_history.status_code == 200
    assert other_history.json() == []
