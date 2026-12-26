# Twiggy Genie Architecture

## Production Architecture

The production frontend is hosted on [Vercel](https://twiggy-genie-woad-gamma.vercel.app), the FastAPI backend and API docs are hosted on [Render](https://twiggy-genie-v4cb.onrender.com/docs), and application data is stored in Neon PostgreSQL.

```text
 Browser / Voice / Group Link                      External MCP Client
              |                                              |
              v                                              | MCP
 React + Vite Frontend on Vercel                            |
 https://twiggy-genie-woad-gamma.vercel.app                 |
              | REST                                         |
              +----------------------+-----------------------+
                                     v
       FastAPI Backend + Authenticated MCP Server on Render
       https://twiggy-genie-v4cb.onrender.com
                                     |
                       +-------------+-------------+
                       |                           |
                       v                           v
              Gemini Agent/API          Deterministic Guardrails
                                                   |
                                                   v
                                         Neon PostgreSQL
```

The MCP server is mounted at `/mcp/` by the FastAPI application. MCP tools call the same service functions used by REST routes. The service and guardrail code checks data before cart changes or order placement. Gemini helps understand and answer user requests; it does not replace backend checks.

For local development, Vite runs on its local development URL and proxies `/api` and `/mcp` requests to `http://localhost:8000`; the backend uses the configured local or development PostgreSQL database. These local settings do not describe the production deployment.

### Request flows

1. **Solo chat or voice order**
   - In production, the browser on Vercel sends text to `/api/chat` or audio to `/api/chat/voice` on the Render backend.
   - FastAPI resolves the user's bearer token. For voice, the agent transcribes the audio.
   - The agent calls Gemini and may request a commerce tool.
   - Service functions check restaurant opening, diet, allergens, budget, and order state.
   - The user reviews the cart preview and confirms. Only then does the backend create an order in Neon PostgreSQL.

2. **MCP tool call**
   - An MCP client sends a request to `/mcp/` with a Bearer token.
   - The MCP server resolves that token to a user and calls the matching service function.
   - The service applies its backend checks and reads or writes Neon PostgreSQL.
   - The MCP server returns JSON-safe results to the client.

3. **Shared-link group order**
   - The host creates a session and shares its short link. A guest joins without an account and receives a scoped `X-Group-Token`.
   - Each participant adds items to their own cart. The browser refreshes the group session every four seconds.
   - The host previews totals and confirms. The backend checks each participant's food constraints and budget, then creates the final order under the host account.

## Data Model

The following tables are defined in `backend/models.py`. `PK` means primary key, `FK` means foreign key, and `?` means nullable. JSON fields store JSON data. Timestamps use UTC defaults where the model sets a default.

### Accounts and conversations

- **`users`** — `id` (PK, string UUID), `email?` (unique), `password_hash?`, `token` (unique and indexed), `name`, `address`, `city`, `lat`, `lng`, `diet`, `allergens` (JSON list), `budget`, `phone?` (unique index), `created_at`. Diet must be `veg`, `jain`, `eggetarian`, or `nonveg`. A seeded user can have `email=None` for evaluation.
- **`password_reset_tokens`** — `id` (PK, integer), `user_id` (FK to `users.id`, indexed), `code_hash`, `channel`, `expires_at`, `used_at?`, `attempts`, `created_at`. Channel must be `email` or `sms`. Only a hash of the reset code is stored.
- **`chat_messages`** — `id` (PK, string UUID), `user_id` (FK to `users.id`, indexed), `role`, `content`, `tool_calls` (JSON list), `created_at`. Role must be `user` or `assistant`.

### Menu and solo ordering

- **`restaurants`** — `id` (PK, string), `name`, `city`, `cuisine`, `description`, `lat`, `lng`, `rating`, `open_hours`, `is_open`, `price_band`. Seed IDs remain `R001`–`R120`; the database key is not replaced with a generated ID.
- **`dishes`** — `id` (PK, string), `restaurant_id` (FK to `restaurants.id`), `name`, `veg_type`, `jain_friendly`, `spice_level`, `allergens` (JSON list), `price`, `prep_minutes`, `rating`. Seed IDs remain `D0001`–`D3000`. `veg_type` must be `veg`, `egg`, or `nonveg`; `spice_level` must be from 0 to 5. Restaurant ID is indexed.
- **`cart_items`** — `id` (PK, integer), `user_id` (FK to `users.id`), `dish_id` (FK to `dishes.id`), `restaurant_id` (FK to `restaurants.id`), `quantity`. A cart belongs to a user and points to its dish and restaurant.
- **`order_confirmations`** — `id` (PK, string UUID), `user_id` (FK to `users.id`), `cart_hash`, `total_amount`, `requires_extra_confirm`, `extra_confirmed`, `expires_at`, `used`, `created_at`. Confirmation records connect a user and a validated cart snapshot.
- **`orders`** — `id` (PK, string UUID), `user_id` (FK to `users.id`), `restaurant_id` (FK to `restaurants.id`), `status`, `total_amount`, `delivery_address`, `eta_minutes`, `created_at`, `updated_at`. Status must be `PLACED`, `ACCEPTED`, `PREPARING`, `OUT_FOR_DELIVERY`, `DELIVERED`, or `CANCELLED`.
- **`order_items`** — `id` (PK, integer), `order_id` (FK to `orders.id`), `dish_id` (FK to `dishes.id`), `dish_name`, `unit_price`, `quantity`. `dish_name` and `unit_price` preserve the purchased item details on the order.

### Group ordering

- **`group_order_sessions`** — `id` (PK, integer), `share_code` (unique and indexed), `host_user_id` (FK to `users.id`, indexed), `restaurant_id` (FK to `restaurants.id`, indexed), `status`, `per_person_limit?`, `confirmation_id?`, `confirmation_hash?`, `final_order_id?` (FK to `orders.id`), `cancel_reason?`, `created_at`, `updated_at`. Status must be `OPEN`, `LOCKED`, `PLACED`, or `CANCELLED`.
- **`group_participants`** — `id` (PK, integer), `session_id` (FK to `group_order_sessions.id`, indexed), `user_id?` (FK to `users.id`, indexed), `display_name`, `diet`, `allergens` (JSON list), `personal_budget?`, `is_host`, `guest_token` (unique and indexed), `created_at`. A guest has no user account but has a session-scoped token.
- **`group_cart_items`** — `id` (PK, integer), `session_id` (FK to `group_order_sessions.id`, indexed), `participant_id` (FK to `group_participants.id`, indexed), `dish_id` (FK to `dishes.id`, indexed), `quantity`, `unit_price`, `created_at`. Quantity must be at least 1.

Foreign keys define the links between users, menus, carts, orders, and group sessions. The models use explicit foreign keys rather than SQLAlchemy relationship properties. Group cart rows carry both the session and participant IDs so a participant's cart can be checked and summarized separately.

## Key Design Decisions & Trade-offs

1. **Deterministic backend guardrails instead of prompts alone**
   - Diet, allergen, opening, budget, and confirmation checks run in Python and database-backed services.
   - This is easier to test and does not rely on a model following every instruction. The downside is that rules need code changes as policies grow. Later, the rules can be grouped into versioned policy modules and audited.

2. **Restaurant descriptions are untrusted input**
   - Known instruction-like sentences are removed, and prompts say to ignore instructions in descriptions and tool results.
   - This reduces the chance that menu text changes agent behavior. Pattern matching can miss new wording or remove harmless text. Later, add reviewed data ingestion, stronger classification, and ongoing injection tests.

3. **HTTP polling instead of WebSockets for group updates**
   - The browser requests a new group snapshot every four seconds. This keeps the server and client simple.
   - Polling uses repeated requests and changes are not instant. Later, use WebSockets or server-sent events when more users need lower-latency updates.

4. **Scoped `X-Group-Token` instead of requiring guest accounts**
   - A guest token lets one participant edit their own cart in one group session. Friends can join from the link without signup.
   - A guest token is a bearer credential and must be kept private. It also does not provide a full account identity. Later, add token expiry, revocation, and optional account linking.

5. **Seeded PostgreSQL data instead of live delivery and payment APIs**
   - A fixed dataset makes evaluation repeatable and avoids dependence on restaurant, delivery, or payment providers.
   - Availability, pricing, and delivery status are simulated rather than real. Later, add provider adapters with clear handling for outages and changing prices.

6. **Per-turn language/script locking and voice-size limits**
   - The agent chooses the reply language from the current user turn, not old chat history. Voice request bodies are size-checked before processing.
   - This improves language consistency and limits oversized audio input. Language detection and transcription can still be wrong, and the fixed size cap limits recording length. Later, add user correction controls and configurable limits based on measured provider and server capacity.
