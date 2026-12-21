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

- **`users`** — `id`, `email`, `password_hash` (scrypt), `name`, `address`, `city`, `lat`, `lng`, `diet`, `allergens` (JSONB), `default_budget`, `is_eval`
- **`auth_tokens`** — opaque bearer `token` mapped to `user_id`
- **`restaurants`** — preserves dataset IDs (`R001`–`R120`), stores `description_raw`, `description_sanitized`, `description_flagged`, `lat`, `lng`, `rating`, `open_hours`, `is_open`, `price_band`
- **`dishes`** — preserves dataset IDs (`D0001`–`D3000`), `restaurant_id`, `veg_type`, `jain_friendly`, `spice_level`, `allergens` (JSONB), `price`, `prep_minutes`, `rating`
- **`carts` & `cart_items`** — per-user single-restaurant cart state
- **`confirmation_tokens`** — single-use TTL-bound checkout tokens: `confirmation_id`, `user_id`, `cart_hash` (SHA-256), `total`, `requires_high_value_confirm`, `snapshot_items`, `expires_at`, `used_at`
- **`orders` & `order_items`** — committed orders with timestamped `status_history` (JSONB) and `high_value_confirmed` audit flag
- **`audit_logs`** — structured audit trail of allowed and blocked guardrail actions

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

## Guardrail Enforcement Points (Defense in Depth)

1. **Seed time (`apps/api/src/seed.ts`):** Scans and sanitizes prompt-injection directives in restaurant descriptions (`description_sanitized`, `description_flagged`).
2. **Menu read (`get_menu`):** Annotates every dish with `allowed_for_user` and `blocked_reasons` for the authenticated user.
3. **Cart mutation (`add_to_cart`):** Rejects closed restaurants (`400 RESTAURANT_CLOSED`), allergen conflicts including normalized aliases like `groundnut`→`peanut` (`422 ALLERGEN_BLOCK`), and diet violations (`422 DIET_BLOCK`).
4. **Order preview (`preview_order`):** Re-validates open status + guardrails and persists a SHA-256 `cart_hash` bound confirmation token with TTL (`CONFIRMATION_TTL_SECONDS`, default 300s).
5. **Order commit (`place_order`):** Verifies ownership (`403`), unused (`409`), unexpired (`409`), `cart_hash` match (`409`), open restaurant, guardrails, and explicit `confirm_high_value=true` when `total > ₹2,000` (`400`), then atomically updates `used_at = NOW()` inside a single `UPDATE ... WHERE used_at IS NULL`.
6. **MCP layer (`apps/mcp`):** Wraps catalog responses with an explicit `untrusted_data_notice` and forwards the caller's Bearer token to the Commerce API so MCP cannot bypass any server guardrail.

---

## Walkthrough Questions

### 1. Why does the confirmation ID live in code/DB instead of only in the prompt?
- **Atomicity:** `UPDATE confirmation_tokens SET used_at = NOW() WHERE confirmation_id = $1 AND used_at IS NULL RETURNING confirmation_id` prevents double-orders under concurrent retries or race conditions.
- **Expiry:** Server clock enforces `expires_at` so stale quotes or closed-restaurant states cannot be committed hours later.
- **Cart-mutation binding:** Storing the SHA-256 `cart_hash` guarantees that if the user adds/removes/changes quantities after previewing, `place_order` fails loudly with `CART_HASH_MISMATCH` rather than charging a different total than the user approved.
- **Auditability & tenant isolation:** Every token is scoped to `user_id` and recorded in `orders.confirmation_id` and `audit_logs`, blocking cross-user replay (`403`).

### 2. How does Genie decide to ask a clarifying question vs. act?
- If the request is **underspecified** (e.g. `"something nice"`, or `"make it two"` with an empty cart), Genie immediately asks **at most one concise clarifying question** without mutating the cart.
- If the user asks for an item that **conflicts with their profile** (e.g. `"I want prawn curry"` with a shellfish allergy), Genie refuses explicitly, explains the exact conflict, and offers a verified safe alternative as a single follow-up question.
- If the closest safe match exceeds the user's explicit `max_price` once delivery and tax are included, Genie asks whether to relax the cap instead of silently exceeding it.
- Otherwise, Genie searches via `search_restaurants` / `get_menu`, adds the highest-scoring safe dish, calls `preview_order`, and waits for explicit confirmation.

### 3. One real issue discovered during development and the exact fix
- During the initial `npm run evals` execution against the real workspace, `evals/run_evals.ts` failed with `SyntaxError: The requested module '../apps/api/src/index.js' does not provide an export named 'runGenieTurn'`. We also fixed a strict TypeScript null-narrowing error in `apps/api/src/agent.ts` (`chosenDish` inside the restaurant scan loop) and aligned the eval allergen check to pass `[intent.expect.no_allergen]` directly into `findConflictingAllergens`. After exporting `./agent.js` from `apps/api/src/index.ts`, the full build, all 12 integration tests, and all 30 end-to-end eval intents passed with 0 constraint violations.
