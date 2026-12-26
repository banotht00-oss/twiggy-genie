# Twiggy Genie

## Title & Short Overview

Twiggy Genie is a food ordering assistant built for **India AI Open — Round 2, AI Engineer Build**. It helps people find food, check dietary and allergen needs, and place or track an order. People can use chat, voice, or a shared group order link.

## Live Demo

- **Live app:** https://twiggy-genie-woad-gamma.vercel.app
- **Backend API docs:** https://twiggy-genie-v4cb.onrender.com/docs
- **Demo account:** `testuser@example.com` / `TestPass123`

Render's free tier typically spins down after about 15 minutes of inactivity. The first login or API request may take up to about one minute while the backend wakes up.

**Demo video:** [Add URL after recording]

## Key Highlights & Core Features

- **AI chat and multilingual voice ordering:** Ask for food by text or voice. The agent can search menus and add items to a cart.
- **Deterministic Safety Shield:** Backend rules check diet, allergens, restaurant opening, cart state, and order confirmation. A model response cannot override these checks.
- **Live shared-link Group Ordering:** A host shares a link. Guests can join without creating accounts, set their own food needs, and add items. The shared cart refreshes every four seconds.
- **Live Cart vs Orders lifecycle:** A cart is only a draft. The user previews it, confirms it, and then sees a separate order with status updates.
- **Prompt injection defense:** Restaurant descriptions are untrusted data. Known instruction-like text is removed, and the agent is told to ignore instructions in restaurant data and tool results.

The authenticated MCP server exposes these tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`.

## Dataset (Twiggy Genie v1)

The bundled dataset is in `data/`:

- `restaurants.json` contains 120 restaurants with IDs `R001`–`R120` across Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, and Pune.
- `dishes.json` contains 3,000 dishes with IDs `D0001`–`D3000`.
- `intents.json` contains 40 evaluation intents.
- Keep the restaurant and dish IDs unchanged. Seed data and tests use these IDs.

The delivery ETA is the dish preparation time plus estimated travel time. Travel time is `max(5, round(distance_km * 3.5))`, where distance uses the user and restaurant coordinates. A restaurant with `is_open: false` cannot take an order. The backend filters those restaurants and checks opening again before order placement.

Some restaurant descriptions contain prompt-injection attempts. The backend removes known instruction-like sentences. The agent treats all restaurant descriptions and tool results as untrusted data. The evaluation intents check safety, budget, confirmation, closed restaurants, and injection handling.

## Setup

Use Python 3.10 or newer, Node.js, npm, and a running PostgreSQL database. Run these commands from PowerShell.

1. Clone the repository and enter its folder:

   ```powershell
   git clone https://github.com/banotht00-oss/twiggy-genie.git
   Set-Location twiggy-genie
   ```

2. Create and activate a Python environment, then copy the example settings:

   ```powershell
   py -m venv .venv
   .\.venv\Scripts\Activate.ps1
   Copy-Item .env.example .env
   ```

3. Edit `.env` and set `DATABASE_URL` for your PostgreSQL database. Set `GEMINI_API_KEY` to use chat and voice features. Do not commit `.env`.

4. Install backend dependencies and seed the database:

   ```powershell
   python -m pip install -r requirements.txt
   python -m backend.seed
   ```

5. From the repository root, open a second PowerShell window, activate the same Python environment, and start FastAPI:

   ```powershell
   .\.venv\Scripts\Activate.ps1
   uvicorn backend.main:app --reload
   ```

6. From the repository root, open another PowerShell window, install frontend dependencies, and start Vite:

   ```powershell
   Set-Location frontend
   npm install
   npm run dev
   ```

   Open the local URL printed by Vite. Its `/api` and `/mcp` requests are sent to `http://localhost:8000`.

7. From the project root, run the tests:

   ```powershell
   .\.venv\Scripts\Activate.ps1
   pytest
   ```

8. With FastAPI running, open a PowerShell window at the project root and run the M6 evaluation:

   ```powershell
   .\.venv\Scripts\Activate.ps1
   python scripts\run_eval.py
   ```

   The evaluation reads `data/intents.json` and writes `data/eval_results.json` and `data/eval_summary.md`. It runs all 40 cases by default and waits four seconds between cases.

## Environment Variables (`.env.example`)

Copy `.env.example` to `.env`. The example values are placeholders. The frontend does not read a `VITE_*` setting today: it uses the relative `/api` path, and `frontend/vite.config.js` proxies requests to port 8000.

| Variable | Required? | Use |
|---|---|---|
| `DATABASE_URL` | Yes | PostgreSQL connection for the backend and seed script. |
| `GEMINI_API_KEY` | For AI features | Gemini chat, voice, and menu search calls. |
| `GEMINI_MODEL` | No | Gemini model name; the backend has a default. |
| `JWT_SECRET` | No | Optional signing-secret setting; the current app uses generated bearer tokens. |
| `APP_ENV` | No | Runtime mode, used by password-reset delivery fallback behavior. |
| `RESEND_API_KEY` | No | Enables password-reset email through Resend. |
| `RESEND_FROM_EMAIL` | No | Sender address for Resend; use an address verified by your account. |
| `TWILIO_ACCOUNT_SID` | No | Enables password-reset SMS when all three Twilio values are set. |
| `TWILIO_AUTH_TOKEN` | No | Twilio password-reset SMS credential. |
| `TWILIO_FROM_NUMBER` | No | Twilio sender number for password-reset SMS. |

If email or SMS providers are not set up, password-reset requests use the app's demo delivery mode.

## Local Test Login & Evaluator Token

After running the seed script locally, use the seeded account:

- **Email:** `demo@twiggy.in`
- **Password:** `demo1234`

You can also register from the app. A new account can be created with `POST /api/auth/signup`. For example:

```powershell
curl.exe -X POST http://localhost:8000/api/auth/signup `
  -H "Content-Type: application/json" `
  --data-raw '{"email":"new-user@example.com","password":"CHANGE_ME_123","name":"New User","city":"Bengaluru","diet":"veg","allergens":[],"budget":500}'
```

The evaluator can get a fresh, isolated bearer token without registering. This endpoint does not need an Authorization header:

```powershell
curl.exe -X POST http://localhost:8000/api/eval/token `
  -H "Content-Type: application/json" `
  --data-raw '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

It returns JSON like `{"token":"<new-token>"}`. Use that token as `Authorization: Bearer <new-token>` for the API and MCP tools.

## Feature Status

| Milestone or feature | Status | Notes |
|---|---|---|
| Commerce API | Done | Restaurant search, menus, carts, previews, orders, and status. |
| Guardrails | Done | Backend checks diet, allergens, open status, and order confirmation. |
| MCP Server | Done | Authenticated MCP tools use the same commerce services. |
| Gemini Chat/Voice Agent | Done | Gemini supports chat, speech transcription, and tool calls. |
| Web App | Done | React and Vite frontend for account, chat, menu, cart, and orders. |
| Eval Suite | Done | 40 intent cases in `data/intents.json` and `scripts/run_eval.py`. |
| Group Ordering | Done | Shared sessions, guest tokens, per-person carts, and host confirmation. |
| Multilingual Voice Menu Search | Done | Voice search returns menu query results for group sessions. |
| Cart-to-Orders Lifecycle | Done | Preview and explicit confirmation create a separate order record. |

## AI Usage Log

| Tool or system | How it was used |
|---|---|
| Google Gemini API | Used in the product for chat, voice transcription, tool calling, and voice menu search. |
| GitHub Copilot and Gemini chat | Used during development for scaffolding, debugging, test writing, code comments, and documentation. |

The project team reports that code, guardrails, and tests were manually reviewed and verified locally. AI output was treated as a draft, not as the final safety decision.

## Tech Stack & Future Improvements

**Tech stack:** Python, FastAPI, SQLAlchemy, PostgreSQL, React, Vite, Google Gemini API, and the MCP Python SDK.

**Future improvements:** Connect to live restaurant availability, delivery, and payment services. Replace group-cart polling with WebSockets when real-time traffic grows. Add stronger monitoring and database migration management for production.
