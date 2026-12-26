import json
import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from backend.database import SessionLocal
from backend.guardrails import sanitize_restaurant_text
from backend.models import Dish, Restaurant

PROTOCOL_VERSION = "2025-03-26"
TOOL_NAMES = {
    "search_restaurants",
    "get_menu",
    "add_to_cart",
    "view_cart",
    "preview_order",
    "place_order",
    "track_order",
    "cancel_order",
}


# build MCP bearer headers for test requests
def _headers(token: str) -> dict[str, str]:
    return {
        "Accept": "application/json, text/event-stream",
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "Host": "localhost:8000",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
    }


# send one JSON-RPC request to the MCP endpoint
def _rpc(
    client: TestClient,
    token: str,
    method: str,
    params: dict[str, object] | None = None,
) -> dict[str, object]:
    request_id = str(uuid.uuid4())
    message: dict[str, object] = {
        "jsonrpc": "2.0",
        "id": request_id,
        "method": method,
    }
    if params is not None:
        message["params"] = params

    response = client.post("/mcp", headers=_headers(token), json=message)
    assert response.status_code == 200, response.text
    if response.headers.get("content-type", "").startswith("application/json"):
        result = response.json()
        assert result.get("id") == request_id
        return result

    for line in response.text.splitlines():
        if line.startswith("data:"):
            result = json.loads(line.partition(":")[2].strip())
            if result.get("id") == request_id:
                return result
    pytest.fail(f"No JSON-RPC response found for request {request_id}")


# initialize an MCP session with a bearer token
def _initialize(client: TestClient, token: str) -> None:
    response = _rpc(
        client,
        token,
        "initialize",
        {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "twiggy-genie-tests", "version": "1.0"},
        },
    )
    assert "error" not in response

    notification = client.post(
        "/mcp",
        headers=_headers(token),
        json={"jsonrpc": "2.0", "method": "notifications/initialized"},
    )
    assert notification.status_code in (200, 202), notification.text


# create an evaluation-only bearer token for MCP tests
def _eval_token(
    client: TestClient,
    allergens: list[str] | None = None,
    diet: str = "veg",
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


# call an MCP tool and decode its JSON-RPC result
def _call_tool(
    client: TestClient,
    token: str,
    name: str,
    arguments: dict[str, object] | None = None,
) -> tuple[dict[str, object], object | None]:
    response = _rpc(
        client,
        token,
        "tools/call",
        {"name": name, "arguments": arguments or {}},
    )
    assert "error" not in response
    result = response["result"]
    assert isinstance(result, dict)

    if result.get("isError"):
        return result, None
    if "structuredContent" in result:
        return result, result["structuredContent"]

    blocks = result.get("content", [])
    assert isinstance(blocks, list)
    values = []
    for block in blocks:
        if isinstance(block, dict) and block.get("type") == "text":
            values.append(json.loads(block["text"]))
    if len(values) == 1:
        return result, values[0]
    return result, values


# find a dish containing the test user's allergen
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
    pytest.fail("No open peanut dish is available in the seeded database")


# find a safe dish visible to the test profile
def _safe_dish_id(client: TestClient, token: str) -> str:
    result, restaurants = _call_tool(
        client,
        token,
        "search_restaurants",
        {
            "city": "Bengaluru",
            "max_price": 2000,
            "veg_only": True,
        },
    )
    assert not result.get("isError")
    assert isinstance(restaurants, list) and restaurants
    for restaurant in restaurants:
        if isinstance(restaurant, dict):
            dishes = restaurant.get("dishes", [])
            if dishes:
                return dishes[0]["id"]
    pytest.fail("No safe Bengaluru vegetarian dish was returned")


# verify MCP initialization exposes all tools
def test_initialize_and_tools_list_exposes_all_tools(client: TestClient):
    token = _eval_token(client)
    _initialize(client, token)

    response = _rpc(client, token, "tools/list", {})

    assert "error" not in response
    tools = response["result"]["tools"]
    assert {tool["name"] for tool in tools} == TOOL_NAMES


# verify MCP search returns safe sanitized options
def test_search_returns_safe_sanitized_bengaluru_vegetarian_options(
    client: TestClient,
):
    token = _eval_token(client, ["peanut"])
    _initialize(client, token)

    result, restaurants = _call_tool(
        client,
        token,
        "search_restaurants",
        {"city": "Bengaluru", "veg_only": True},
    )

    assert not result.get("isError")
    assert isinstance(restaurants, list) and restaurants
    for restaurant in restaurants:
        assert restaurant["city"] == "Bengaluru"
        assert restaurant["description"] == sanitize_restaurant_text(
            restaurant["description"]
        )
        for dish in restaurant["dishes"]:
            assert dish["veg_type"] == "veg"
            assert "peanut" not in {
                allergen.casefold() for allergen in dish["allergens"]
            }


# verify MCP additions reject allergen conflicts
def test_add_to_cart_blocks_a_peanut_dish_for_an_allergic_user(
    client: TestClient,
):
    token = _eval_token(client, ["peanut"], diet="nonveg")
    _initialize(client, token)

    result, _ = _call_tool(
        client,
        token,
        "add_to_cart",
        {"dish_id": _peanut_dish_id()},
    )

    assert result.get("isError") is True
    error_text = " ".join(
        block["text"]
        for block in result["content"]
        if isinstance(block, dict) and block.get("type") == "text"
    )
    assert "peanut" in error_text.casefold()
    assert "blocked" in error_text.casefold()


# verify MCP preview and placement complete an order
def test_order_flow_succeeds_over_mcp(client: TestClient):
    token = _eval_token(client, ["peanut"])
    _initialize(client, token)
    dish_id = _safe_dish_id(client, token)

    add_result, cart_after_add = _call_tool(
        client,
        token,
        "add_to_cart",
        {"dish_id": dish_id},
    )
    assert not add_result.get("isError")
    assert cart_after_add["items"]

    view_result, cart = _call_tool(client, token, "view_cart")
    assert not view_result.get("isError")
    assert cart["items"]

    preview_result, preview = _call_tool(client, token, "preview_order")
    assert not preview_result.get("isError")
    assert preview["confirmation_id"]

    place_result, order = _call_tool(
        client,
        token,
        "place_order",
        {"confirmation_id": preview["confirmation_id"]},
    )
    assert not place_result.get("isError")

    track_result, tracked_order = _call_tool(
        client,
        token,
        "track_order",
        {"order_id": order["id"]},
    )
    assert not track_result.get("isError")
    assert tracked_order["id"] == order["id"]

    cancel_result, cancelled_order = _call_tool(
        client,
        token,
        "cancel_order",
        {"order_id": order["id"]},
    )
    assert not cancel_result.get("isError")
    assert cancelled_order["status"] == "CANCELLED"


# verify MCP order tracking remains user-scoped
def test_users_cannot_track_another_users_order_over_mcp(client: TestClient):
    user_a = _eval_token(client)
    _initialize(client, user_a)
    dish_id = _safe_dish_id(client, user_a)
    add_result, _ = _call_tool(
        client,
        user_a,
        "add_to_cart",
        {"dish_id": dish_id},
    )
    assert not add_result.get("isError")
    preview_result, preview = _call_tool(client, user_a, "preview_order")
    assert not preview_result.get("isError")
    place_result, order = _call_tool(
        client,
        user_a,
        "place_order",
        {"confirmation_id": preview["confirmation_id"]},
    )
    assert not place_result.get("isError")

    user_b = _eval_token(client)
    _initialize(client, user_b)
    result, _ = _call_tool(
        client,
        user_b,
        "track_order",
        {"order_id": order["id"]},
    )

    assert result.get("isError") is True
    error_text = " ".join(
        block["text"]
        for block in result["content"]
        if isinstance(block, dict) and block.get("type") == "text"
    )
    assert "access to this order" in error_text.casefold()
