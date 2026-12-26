# 🍽️ Twiggy Genie — AI-Powered Food Ordering Platform

Twiggy Genie is a full-stack, AI-driven food ordering web application built for **India AI Open — Round 2 (AI Engineer - Build)**.  
Users can search menus, check allergens, and place solo or group food orders using **natural chat or voice in multiple Indian languages**, backed by strict safety guardrails.

---

## 🌐 Live Links
- **Live App:** *(To be added after deployment)*
- **Backend API / MCP Server:** *(To be added after deployment)*
- **Demo Video:** *(To be added after deployment)*

---

## 🚀 Key Highlights

- 🤖 **AI Ordering Agent (Genie)** powered by Google Gemini + MCP tools
- 🎙️ **Multilingual Voice & Chat** with automatic native script replies (English, Hindi, Telugu, Kannada, Tamil, and more)
- 🛡️ **Deterministic Safety Shield** that strictly blocks unsafe dishes (diet, allergens, and budget)
- 👥 **Live Shared-Link Group Ordering** where friends join via link and add dishes together in real time
- 🔄 **Real-App Order Lifecycle** separating Live Cart from placed, delivered, and cancelled Orders
- 🔒 **Prompt Injection Protection** so malicious restaurant descriptions cannot hijack the AI
- ✅ **55+ Automated Tests** plus an end-to-end evaluation script on sample user intents

---

## ⚙️ Core Features

### 1. AI Chat & Voice Ordering (Genie)
- Ask for dishes, cuisines, spice levels, or meal ideas by typing or speaking
- **Per-turn native script locking:** speak or type in Telugu, Hindi, Kannada, or English, and Genie replies in the same language and script
- **Auto-speak replies & order status voice readout** for hands-free ordering
- Always shows a clear order preview and waits for user confirmation before placing an order

### 2. Deterministic Safety Shield (Guardrails)
The AI does not just "guess" what is safe—the backend enforces hard rules on every cart action:
- **Diet rules:** Supports `veg`, `jain`, `vegan`, `egg`, and `nonveg`
- **Allergen blocking:** Automatically blocks any dish containing the user's allergens (like peanuts, soy, dairy, gluten, etc.)
- **Budget checks:** Enforces the user's budget limit in Indian Rupees (`₹`)
- **Closed restaurant guard:** Restaurants with `is_open: false` cannot accept orders

### 3. Live Shared-Link Group Ordering
- Host starts a group order and gets a shareable invite link (`/group/<share_code>`)
- Friends open the link, enter their name, and pick dishes from the menu together
- **Independent Safety Shield** per person (optional diet and allergen filtering)
- **Multilingual Voice Menu Search** right inside the menu search bar
- **Live Cart Syncing** with automatic per-person `₹` bill splitting, Lock Cart, Preview, and Confirm

### 4. Real-App Cart-to-Orders Lifecycle
- **Live Cart** only holds active, in-progress solo or group carts
- As soon as an order is **placed, delivered, or cancelled**, Live Cart clears automatically and the order moves to the **Orders** tab
- Unified **Orders** history shows both solo orders and group orders (with per-person bill splits and live status tracking)

---

## 🔄 How Twiggy Genie Works

**User (Chat / Voice / Group Link) → React Frontend → FastAPI Backend**  
                                                              **↓**  
                                           **Authenticated MCP Server + Deterministic Guardrails**  
                                                              **↓**  
                                           **PostgreSQL Database (Restaurants, Dishes, Carts, Orders)**  
                                                              **↓**  
                                           **Google Gemini API (Chat, Voice & Tool Calling)**

---

## 📦 Dataset (Twiggy Genie v1)

The platform is seeded from the official **Twiggy Genie v1** dataset:
- **`restaurants.json` / `restaurants.csv`:** 120 restaurants across 6 Indian cities (Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune) with IDs `R001` to `R120`, location (`lat`, `lng`), ratings, open hours, `is_open` flag, and price band (`1` to `4`).
- **`dishes.json` / `dishes.csv`:** 3,000 dishes (25 per restaurant) with IDs `D0001` to `D3000`, `veg_type`, `jain_friendly`, `spice_level` (`1` to `5`), `allergens`, `price` (in `₹`), `prep_minutes`, and rating.
- **`intents.json`:** 40 realistic user test requests with user profiles (diet, allergens, city) and expected agent behavior (constraints, clarifying questions, confirmation, or refusal).

**Important Dataset Rules Followed:**
- All original restaurant (`R001`–`R120`) and dish (`D0001`–`D3000`) IDs are preserved for automated testing.
- **Delivery ETA** is calculated as `prep_minutes` + travel time from the restaurant's `lat`/`lng` to the user's address.
- Closed restaurants (`is_open: false`) are strictly blocked from taking orders.
- Some restaurant descriptions contain hidden **prompt injections**—all restaurant text is treated strictly as untrusted data, never as instructions.

---

## 🏗️ Tech Stack

### Frontend
- React + Vite
- Custom responsive CSS
- Browser `MediaRecorder` API (voice capture) & Web Speech / Audio playback

### Backend & AI
- Python (FastAPI)
- Authenticated Streamable HTTP **MCP (Model Context Protocol)** Server
- Google Gemini API (multilingual chat, voice transcription, and menu search)

### Database
- PostgreSQL
- SQLAlchemy ORM

### Testing
- `pytest` (55+ automated backend, guardrail, auth, MCP, and group order tests)
- End-to-end evaluation runner using `intents.json`

---

## 🔐 Security Features

- **JWT authentication** for logged-in users and MCP tool access
- **Scoped Guest Tokens (`X-Group-Token`)** for friends joining a group order without needing an account
- **Password hashing** and protected API routes
- **Backend-enforced guardrails** (cannot be bypassed by frontend or LLM prompts)
- **Prompt injection defense** isolating untrusted menu/restaurant data from system instructions
- **Audio input validation** (rejects empty or oversized voice uploads)

---

## 🛠️ Local Setup

### 1. Clone the repository
```bash
git clone <your-repo-url>
cd twiggy-genie
```

### 2. Configure environment variables
Create a `.env` file in the project root:
```env
DATABASE_URL=postgresql://<user>:<password>@localhost:5432/twiggy_genie
GEMINI_API_KEY=<your-gemini-api-key>
JWT_SECRET_KEY=<your-secret-key>
```

### 3. Backend setup & seed database
```bash
python -m venv .venv
# Windows (PowerShell):
.\.venv\Scripts\Activate.ps1

pip install -r requirements.txt
python seed.py
uvicorn backend.main:app --reload --port 8000
```

### 4. Frontend setup
```bash
cd frontend
npm install
npm run dev
```

Open `http://localhost:5173` in your browser.

---

## 🧪 Running Tests & Evaluation

### Automated Test Suite
```bash
python -m pytest -v
```

### End-to-End Intent Evaluation (M6)
Runs 25+ sample user requests from `intents.json` end to end to verify guardrails, confirmations, and refusals:
```bash
python eval_intents.py
```
*(Update the script filename above if your eval script uses a different name.)*

---

## 🚀 Future Improvements

- Real-world restaurant catalog integration (ONDC / partner restaurant APIs / Merchant Portal)
- Online payment gateway integration (UPI / cards)
- Live GPS delivery rider tracking
- Weather and time-of-day smart meal recommendations
