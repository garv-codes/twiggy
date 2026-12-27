# Twiggy

Food ordering backend, MCP server, and Genie web chat agent.

Monorepo layout:
- `apps/api`: Express API with Postgres (falls back to embedded PGlite when `DATABASE_URL` is unset), seed script, auth, guardrails, order confirmation tokens, lifecycle simulator, SSE tracking, and `POST /api/eval/token`.
- `apps/mcp`: Stateless Streamable HTTP MCP server at `/mcp` with per-user Bearer auth and 8 tools (`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`).
- `apps/web`: React + Vite chat UI with collapsible MCP tool trace, live cart panel, high-value confirmation checkbox, and SSE order tracking.
- `packages/shared`: Zod schemas, allergen alias normalization, diet checks, ETA and pricing helpers, and description sanitizer.
- `evals/`, `tests/`: Integration tests and a 30-intent end-to-end eval script.

---

## Quick Start

### 1. Install Dependencies
```bash
npm install
```

### 2. Configure Environment (optional)
Copy `.env.example` to `.env`:
```bash
cp .env.example .env
```
- If `DATABASE_URL` is set, Twiggy connects to Postgres via `pg`.
- If `DATABASE_URL` is omitted, it uses embedded PGlite at `./data/pglite`.
- If an LLM key (`OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, or `OPENAI_API_KEY`) is set, Genie uses tool-calling LLM mode. Without one, it falls back to the deterministic planner in `apps/api/src/agent.ts`.

### 3. Seed the Dataset
The dataset (`restaurants.json`, `dishes.json`, `intents.json`) is stored in `data/raw/twiggy_genie_v1` (configurable via `TWIGGY_DATASET_DIR`):
```bash
npm run seed
```
Expected output:
```text
Seeded Twiggy DB (pglite): 120 restaurants, 3000 dishes, 8 prompt-injection descriptions sanitized/flagged.
```
Original dataset IDs (`R001`–`R120`, `D0001`–`D3000`) are preserved unchanged.

### 4. Build All Workspaces
```bash
npm run build
```

### 5. Run the Services (3 terminals)
```bash
npm run dev:api   # http://localhost:4000
npm run dev:mcp   # http://localhost:4001/mcp
npm run dev:web   # http://localhost:3000
```

---

## Eval Token Contract (`POST /api/eval/token`)

Mint a fresh isolated user profile and Bearer token that works on both the REST API and `/mcp`:

```bash
curl -s -X POST http://localhost:4000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{
    "diet": "veg",
    "allergens": ["peanut"],
    "city": "Bengaluru",
    "budget": 500
  }'
```

Response:
```json
{
  "token": "twg_eval_...",
  "user": {
    "user_id": "u_...",
    "city": "Bengaluru",
    "address": "Indiranagar, Bengaluru",
    "lat": 12.9716,
    "lng": 77.5946,
    "diet": "veg",
    "allergens": ["peanut"],
    "default_budget": 500,
    "is_eval": true
  }
}
```

Use that token as `Authorization: Bearer <token>` on `/mcp` and `/api/*`.

---

## Connecting MCP Clients

### MCP Inspector
```bash
npx @modelcontextprotocol/inspector
```
- **Transport:** Streamable HTTP
- **URL:** `http://localhost:4001/mcp`
- **Header:** `Authorization: Bearer <token>`

### Claude Desktop / Cursor (`mcp.json`)
```json
{
  "mcpServers": {
    "twiggy": {
      "url": "http://localhost:4001/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

### Exposed MCP Tools
| Tool | Purpose |
|------|---------|
| `search_restaurants` | Filter by `city`, `cuisine`, `query`, `veg`, `jain`, `max_price`, `min_rating`, `max_eta_mins`, `open_only` |
| `get_menu` | Menu for a restaurant ID (e.g. `R001`) with per-user `allowed_for_user` & `blocked_reasons` |
| `add_to_cart` | Add dish (`dish_id`, `quantity`); enforces closed-restaurant, allergen & diet guardrails |
| `view_cart` | Cart items, subtotal, delivery fee, tax, total, ETA, and high-value flag |
| `preview_order` | Mints single-use, TTL-bound `confirmation_id` tied to `(user_id, cart_hash)` |
| `place_order` | Requires valid, unused, unexpired `confirmation_id` matching cart hash (and `confirm_high_value=true` when total > ₹2,000) |
| `track_order` | Status & timestamped history (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`) |
| `cancel_order` | Cancels only if status is before `OUT_FOR_DELIVERY` (`PLACED`, `ACCEPTED`, `PREPARING`) |

---

## Tests & Evals

### Integration & MCP Tests
```bash
npm test
```
Runs `tests/twiggy.integration.test.ts` (12 tests) covering allergen aliases, diet rules, ETA math, description sanitization, eval token isolation, cross-tenant `403`, closed restaurants, expired/reused/mismatched `confirmation_id`, the `> ₹2,000` high-value gate, order lifecycle transitions, cancellation cutoff, and all 8 MCP tools over Streamable HTTP.

### End-to-End Evals (30 intents)
```bash
npm run evals
```

### Eval Results (`evals/latest_report.json`)
Last run: `2026-12-27T15:14:09.327Z` (`deterministic-mcp-planner` mode, 30 intents from `intents.json` run against API + `/mcp`):

| Metric | Value |
|--------|-------|
| Total intents evaluated | `30` |
| Passed | `30` |
| Failed | `0` |
| Task success rate | `100.0%` |
| Constraint violations (diet / allergen / budget / confirm / closed) | `0` |
| Avg MCP tool calls per intent | `5.23` |
| Mean latency | `62 ms` |
| p50 latency | `65 ms` |
| Estimated tokens / API cost | `0` / `$0.00` (deterministic mode; LLM mode tracks live usage) |

To evaluate with a live LLM, set `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, or `OPENAI_API_KEY` in `.env` and re-run `npm run evals`.

---

## Cancellation Rules
Orders can be cancelled **only** while in `PLACED`, `ACCEPTED`, or `PREPARING`. Once an order advances to `OUT_FOR_DELIVERY` or `DELIVERED`, cancellation returns `409 Conflict` (`CANCEL_NOT_ALLOWED`).

## Test Logins & Profiles
The web app automatically creates isolated test profiles via `POST /api/eval/token` (switchable from the top bar):
- **Veg · No Peanut · BLR** (`diet: "veg"`, `allergens: ["peanut"]`, `city: "Bengaluru"`, `budget: 500`)
- **Jain · No Gluten · BOM** (`diet: "jain"`, `allergens: ["gluten"]`, `city: "Mumbai"`, `budget: 600`)
- **Non-Veg · No Shellfish · MAA** (`diet: "nonveg"`, `allergens: ["shellfish"]`, `city: "Chennai"`, `budget: 800`)

You can also create your own account with `POST /api/auth/signup` and sign in with `POST /api/auth/login`.

## Feature Status
| Feature | Status |
|---|---|
| Auth & profile API (`signup`, `login`, `profile`, `eval/token`) | Done |
| Commerce API (filters, ETA, closed-restaurant block, cart, lifecycle) | Done |
| MCP Server (`/mcp`, 8 tools, Bearer auth, Streamable HTTP) | Done |
| Guardrails in code (allergen aliases, diet, injection filter, confirmation ID, `> ₹2,000` gate) | Done |
| Genie web chat (streaming SSE, tool-call trace, live cart, live order tracker) | Done |
| End-to-end eval script (30 intents) | Done (`deterministic-mcp-planner` mode) |
| Preference memory API (`GET /api/preferences`) | Done (backend only) |
| Signup / Login / Edit Profile UI forms | Not yet in web UI (API ready) |
| Bonus features (Voice, Hinglish, Group orders, Weather suggestions) | Not started |

## AI Usage Log
- Used AI coding assistance during development for scaffolding monorepo config, boilerplate schemas/tests, and cleanup/deployment config.
- Core guardrail design (SHA-256 `cart_hash` bound confirmation tokens, atomic single-use `UPDATE ... WHERE used_at IS NULL`, allergen alias normalization, diet checks, and injection sanitization), MCP tool contracts, and end-to-end test verification were reviewed and tested directly with `npm test` (12/12 passing) and `npm run evals` (30/30 in deterministic mode).

## Deployment Notes
- On Vercel, `vercel.json` builds all workspaces, serves `apps/web/dist` as the SPA, and mounts `/api/*`, `/mcp`, and `/health` via `api/index.mjs`.
- Set `DATABASE_URL` to a managed Postgres instance (e.g. Neon or Supabase) for persistent storage across serverless invocations. Without `DATABASE_URL`, the function falls back to PGlite in `/tmp/twiggy-pglite` (ephemeral per container).
- For separate hosting, deploy `apps/api` and `apps/mcp` independently with `TWIGGY_API_URL` pointing `apps/mcp` to `apps/api`, `TWIGGY_MCP_URL` pointing `apps/api` to `apps/mcp/mcp`, and `VITE_API_URL` pointing `apps/web` to `apps/api`.
