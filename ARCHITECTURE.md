# Twiggy Architecture

## System Diagram

```mermaid
flowchart LR
    U[User / Genie Web App<br/>apps/web] -->|REST + SSE Chat & Tracking| API[Twiggy Commerce API<br/>apps/api :4000]
    EXT[MCP Inspector / Claude Desktop / Cursor] -->|Streamable HTTP POST /mcp<br/>Bearer Token| MCP[Twiggy MCP Server<br/>apps/mcp :4001]
    API -->|Genie Agent via MCP Client<br/>Bearer Token| MCP
    MCP -->|Forwarded Bearer Auth<br/>HTTP REST| API
    API --> DB[(PostgreSQL / PGlite<br/>Normalized Schema)]
    API --> SIM[Order Lifecycle Simulator<br/>PLACED -> DELIVERED]
    SIM --> DB
    SIM -->|SSE Order Events| U
```

## Normalized Data Model

All state lives in PostgreSQL (`pg` via `DATABASE_URL`, or embedded `@electric-sql/pglite` when `DATABASE_URL` is unset):

- `users`: `id`, `email`, `password_hash` (scrypt), `name`, `address`, `city`, `lat`, `lng`, `diet`, `allergens` (JSONB), `default_budget`, `is_eval`
- `auth_tokens`: opaque bearer `token` mapped to `user_id`
- `restaurants`: keeps dataset IDs (`R001`–`R120`), stores `description_raw`, `description_sanitized`, `description_flagged`, `lat`, `lng`, `rating`, `open_hours`, `is_open`, `price_band`
- `dishes`: keeps dataset IDs (`D0001`–`D3000`), `restaurant_id`, `veg_type`, `jain_friendly`, `spice_level`, `allergens` (JSONB), `price`, `prep_minutes`, `rating`
- `carts` & `cart_items`: per-user single-restaurant cart state
- `confirmation_tokens`: single-use TTL-bound checkout tokens (`confirmation_id`, `user_id`, `cart_hash` SHA-256, `total`, `requires_high_value_confirm`, `snapshot_items`, `expires_at`, `used_at`)
- `orders` & `order_items`: committed orders with timestamped `status_history` (JSONB) and `high_value_confirmed` flag
- `audit_logs`: allowed and blocked guardrail actions

## Deterministic Delivery ETA Formula

```text
distance_km = haversine(user.lat, user.lng, restaurant.lat, restaurant.lng)
travel_mins = max(5, ceil(distance_km * 3.5) + 4)
eta_mins    = prep_minutes + travel_mins
```

- `3.5 mins/km` models urban average delivery speed (~17 km/h).
- `+ 4 mins` accounts for pickup/handoff buffer.
- Pricing formula: `delivery_fee = ₹30` when `subtotal < ₹500`, else `₹0`; `tax = round(subtotal * 0.05)` (5% GST).

## Confirmation-ID State Machine

```mermaid
stateDiagram-v2
    [*] --> CartEditing
    CartEditing --> PreviewMinted: preview_order()
    PreviewMinted --> CartEditing: cart modified (cart_hash mismatch)
    PreviewMinted --> Expired: now() > expires_at
    PreviewMinted --> HighValBlocked: total > 2000 & !confirm_high_value
    HighValBlocked --> OrderPlaced: place_order(confirm_high_value=true)
    PreviewMinted --> OrderPlaced: place_order() [total <= 2000]
    OrderPlaced --> UsedRejected: reuse confirmation_id (409)
    OrderPlaced --> CANCELLED: cancel_order() [before OUT_FOR_DELIVERY]
    OrderPlaced --> ACCEPTED: simulator
    ACCEPTED --> PREPARING: simulator
    PREPARING --> OUT_FOR_DELIVERY: simulator
    OUT_FOR_DELIVERY --> DELIVERED: simulator
```

## Where Guardrails Run

1. **Seed (`apps/api/src/seed.ts`):** Strips prompt-like instructions from restaurant descriptions (`description_sanitized`, `description_flagged`).
2. **Menu read (`get_menu`):** Marks each dish with `allowed_for_user` and `blocked_reasons` for the current user.
3. **Cart write (`add_to_cart`):** Blocks closed restaurants (`400 RESTAURANT_CLOSED`), allergen conflicts including aliases like `groundnut` -> `peanut` (`422 ALLERGEN_BLOCK`), and diet mismatches (`422 DIET_BLOCK`).
4. **Preview (`preview_order`):** Re-checks open status and guardrails, then stores a SHA-256 `cart_hash` bound confirmation token with TTL (`CONFIRMATION_TTL_SECONDS`, default 300s).
5. **Order commit (`place_order`):** Checks ownership (`403`), unused (`409`), unexpired (`409`), `cart_hash` match (`409`), open restaurant, guardrails, and `confirm_high_value=true` when `total > ₹2,000` (`400`). Marks `used_at = NOW()` atomically with `UPDATE ... WHERE used_at IS NULL`.
6. **MCP layer (`apps/mcp`):** Adds an `untrusted_data_notice` field to catalog responses and forwards the caller's Bearer token to the API so tools cannot skip server checks.

---

## Design Notes

### Why the confirmation ID lives in code/DB
- **Atomicity:** `UPDATE confirmation_tokens SET used_at = NOW() WHERE confirmation_id = $1 AND used_at IS NULL RETURNING confirmation_id` prevents duplicate orders on retries.
- **Expiry:** The server enforces `expires_at` so stale quotes cannot be committed later.
- **Cart binding:** Storing the SHA-256 `cart_hash` means any cart edit after previewing fails `place_order` with `CART_HASH_MISMATCH`.
- **Isolation:** Each token is scoped to `user_id` and logged in `orders.confirmation_id` and `audit_logs`, rejecting cross-user replay (`403`).

### How Genie decides to ask vs. act
- **Underspecified requests** (e.g. `"something nice"`, or `"make it two"` on an empty cart): asks one clarifying question without touching the cart.
- **Profile conflicts** (e.g. `"prawn curry"` with a shellfish allergy): refuses, names the conflict, and offers a safe alternative.
- **Price cap exceeded** after delivery and tax: asks whether to relax the cap instead of exceeding it silently.
- Otherwise: searches, adds the best safe match, calls `preview_order`, and waits for confirmation.

### Bug hit during evals and fix
- On the first `npm run evals` run, `evals/run_evals.ts` threw `SyntaxError: The requested module '../apps/api/src/index.js' does not provide an export named 'runGenieTurn'`. There was also a TypeScript narrowing error on `chosenDish` in `apps/api/src/agent.ts`, and the eval allergen check needed `[intent.expect.no_allergen]` passed into `findConflictingAllergens`. Exporting `./agent.js` from `apps/api/src/index.ts` and fixing those two spots got the build, tests, and evals green.

## Trade-offs
- **Stateless MCP over Streamable HTTP:** Easier to deploy on serverless and works cleanly with multiple clients without sticky sessions, at the cost of verifying the Bearer token on each request against the API.
- **PGlite fallback vs. external Postgres:** Embedded PGlite lets anyone run `npm run seed` and the test suite locally with no database setup, while Postgres (`DATABASE_URL`) is used for shared persistence across serverless containers in production.
- **Deterministic planner fallback vs. LLM-only:** Genie supports live tool-calling LLMs (OpenRouter, Groq, Gemini, OpenAI) when an API key is set, and falls back to a deterministic MCP planner when unset so evals and demos stay reproducible and free of flaky rate limits. The trade-off is less flexible phrasing on edge-case natural language compared to an LLM.
- **In-memory chat session state:** `genieSessions` in `apps/api/src/server.ts` is kept in a `Map` for simplicity; a production multi-instance deployment should move session state into Postgres.
- **Single-restaurant carts:** Keeps ETA, delivery fee, and `cart_hash` straightforward and matches typical delivery apps, at the cost of disallowing mixed-restaurant baskets.
