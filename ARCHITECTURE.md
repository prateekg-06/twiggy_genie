# Twiggy Genie Architecture

## Overview

```mermaid
flowchart LR
  User["User (Browser)"] --> Web["Next.js App Router (/login, /signup, /profile, /chat)"]
  Web -->|Auth.js JWT cookie| API["Commerce API (/api/*)"]
  Web -->|Streaming UIMessageStream| ChatAPI["POST /api/chat (Vercel AI SDK + Gemini)"]
  ChatAPI -->|Short-lived revocable token + InMemoryTransport| MCP["MCP Server (src/lib/mcp-server.ts)"]
  Ext["External MCP Client / Inspector"] -->|Bearer token over Streamable HTTP| MCPRoute["/mcp (Stateless WebStandardStreamableHTTPServerTransport)"]
  MCPRoute --> MCP
  API --> Services["Shared Backend Services (src/lib/*)"]
  MCP --> Services
  Services --> Safety["Safety & Chat-Safety Gate (src/lib/safety.ts, src/lib/chat-safety.ts)"]
  Services --> DB[("Supabase Postgres via DATABASE_URL (pg, RLS on, 0 public policies)")]
```

All safety checks, chat-stated allergy/diet persistence, pricing, ETA calculations, cart locking, confirmation validation, and order status calculations live in shared backend modules under `src/lib/` so REST API routes, `/mcp`, and the Genie web agent enforce identical rules.

## Runtime & Deployment

- **Framework:** Next.js 16.5.3 (App Router, Turbopack), TypeScript, React 19.
- **Database driver:** `pg` Pool (`src/lib/db.ts`, `max: 10`, `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 15000`, idle-client `error` listener) connecting solely via `DATABASE_URL` (session pooler locally, transaction pooler on Vercel). No Supabase client library and no Supabase Auth.
- **Region co-location:** `vercel.json` pins Vercel serverless functions to `dub1` (co-located with Supabase `aws-1-eu-west-1` pooler). `POST /api/chat` sets `maxDuration = 60` with an inner `25s` `AbortController` timeout.
- **Auth:** Auth.js v5 (`next-auth@5.0.0-beta.32`) credentials provider with `bcryptjs` password hashing and JWT sessions (`httpOnly`, `SameSite=Lax`, `Secure` on HTTPS/Vercel via `__Secure-authjs.session-token`). No extra auth tables.
- **MCP transport:**
  - External clients connect via stateless Streamable HTTP at `/mcp` (`sessionIdGenerator: undefined`, `enableJsonResponse: true`), authenticated on every request via `resolveBearerToken` (`401` if missing, invalid, expired, or revoked).
  - Inside `POST /api/chat`, Genie mints a 10-minute revocable server-side token (`createShortLivedTokenForUser`), validates it through `resolveBearerToken`, and invokes the exact same `createTwiggyMcpServer` over `InMemoryTransport` (`connectInProcessGenieMcpClient`) to eliminate loopback TLS hops and extra cold starts. The token is revoked in `finally` and never sent to the browser or model.
- **Genie model & fallback:** Uses Vercel AI SDK (`ai`, `@ai-sdk/google`, `@ai-sdk/react`) reading `GEMINI_MODEL` (default `gemini-3.5-flash-lite`) with one-shot `503`/overload fallback to `GEMINI_FALLBACK_MODEL` (default `gemini-3.1-flash-lite`) **only** when no mutating cart/order tool (`add_to_cart`, `preview_order`, `place_order`, `cancel_order`) has run in the turn and no non-empty text was emitted.

## Data Model (3 Migrations, 11 Tables)

Applied via `db/migrations/001_initial_schema.sql`, `002_preview_confirmations.sql`, and `003_chat_safety_constraints.sql`. Row Level Security is enabled on all 11 tables with zero public policies (default deny for `anon`/`authenticated`; the backend connects as the table owner via `DATABASE_URL`). `FORCE ROW LEVEL SECURITY` is intentionally not set.

| Table | Purpose & key constraints |
| --- | --- |
| `users` | Email/password accounts (`password_hash`) and synthetic eval accounts (`is_eval = TRUE`). Email normalized lowercase/trimmed. |
| `profiles` | One row per user: `city` (6 cities), optional `address` + paired `address_lat`/`address_lng` (both or neither), `diet` (`veg`, `jain`, `eggetarian`, `nonveg`), canonical `allergens` (incl. `fish`), optional `budget_rs > 0`. Migration `003` adds `chat_allergens`, `chat_diet`, and `unmapped_allergens` (add-only/tighten-only via chat/MCP; user-removable only on `/profile`). |
| `tokens` | Random MCP bearer tokens stored solely as SHA-256 `token_hash` (unique, `>= 32` chars), `expires_at <= created_at + 14 days`, `revoked_at`, `last_used_at`. |
| `restaurants` | 120 rows (`R001`–`R120`), `city`, `cuisine` (8 canonical values), `lat`/`lng`, `rating` 0–5, `open_hours` (`HH:MM-HH:MM` IST), `is_open`, `price_band` 1–3. `description` is stored for dataset parity but never selected or returned to any model or tool trace. |
| `dishes` | 3,000 rows (`D0001`–`D3000`), `restaurant_id`, non-unique `name` (index `(restaurant_id, name)`), `veg_type` (`veg`/`egg`/`nonveg`), `jain_friendly`, `spice_level` 0–5, listed `allergens` (no `fish` tag in dataset; matched by dish name in code), `price > 0`, `prep_minutes > 0`, `rating`. Composite unique key `(id, restaurant_id)`. |
| `carts` | One active cart per user (`uq_carts_one_active_per_user` partial unique index) and at most one open (`active`/`saved`) cart per `(user_id, restaurant_id)` (`uq_carts_one_open_per_user_restaurant`). Tracks `previous_cart_id` and monotonically increasing `version`. |
| `cart_items` | Composite FKs guarantee each dish belongs to the cart's restaurant; `quantity > 0` (`0` deletes row). |
| `previews` | Single-use 5-minute confirmation tied to `user_id`, `cart_id`, `cart_version`, and SHA-256 `cart_hash`; `requires_high_value_ack = (total_rs > 2000)`. Migration `002` adds `confirm_stage` (`awaiting_confirm`, `awaiting_high_value_ack`, `confirmed`), `first_confirmed_at`, `created_by_msg_hash`, `first_confirmed_by_msg_hash`, and `high_value_ack_by_msg_hash` with `CHECK` constraints requiring distinct messages for each stage. |
| `orders` | Frozen `delivery_address`, totals, unique `preview_id`, `high_value_acknowledged` check above Rs 2000, status timestamps (`placed_at`, `accepted_at`, `preparing_at`, `out_for_delivery_at`, `delivered_at`), `cancelled_at`/`cancelled_from_status` constrained to `< preparing_at`. |
| `order_items` | Frozen dish attributes and price snapshot at order time. |
| `rate_limits` | Fixed-window atomic upsert counters keyed by `(key, window_start)` for `POST /api/eval/token` (60/hr/IP), `POST /api/auth/signup` (20/hr/IP), and Login (30/15m/IP). |

## Confirmation Flow (Genie + Postgres)

```mermaid
sequenceDiagram
  participant U as User
  participant C as POST /api/chat
  participant G as GenieTurnGuard / genie-tools
  participant P as Postgres (previews)
  participant O as placeOrder (orders.ts)

  U->>C: "add <dish>" / "preview my order"
  C->>G: createGuardedGenieTools(currentUserText, currentMsgHash)
  G->>P: preview_order creates 5-min preview + stamps created_by_msg_hash
  G-->>U: Stops turn immediately; emits code-generated preview summary
  U->>C: New message: "yes" (bare "ok"/"okay" rejected)
  C->>P: processPendingConfirmationTurn checks Genie origin, expiry, cart version/hash, distinct msg hash
  alt total_rs <= 2000
    P-->>C: confirm_stage = confirmed (allowedPreviewIdForTurn)
    G->>O: place_order inside FOR UPDATE tx (marks used_at, creates order + items)
    O-->>U: Order ID + status + cancel_until
  else total_rs > 2000
    P-->>C: confirm_stage = awaiting_high_value_ack (first_confirmed_at set)
    C-->>U: Code-only reply asking for separate second "yes" (no LLM call)
    U->>C: New message: "yes"
    P-->>C: confirm_stage = confirmed + high_value_ack_by_msg_hash != first_confirmed_by_msg_hash
    G->>O: place_order with server-verified acknowledge_high_value=true
    O-->>U: Order ID + status + cancel_until
  end
```

- Previews created outside Genie (REST or external MCP) lack `created_by_msg_hash` and are rejected by chat `"yes"` with `PREVIEW_NOT_FROM_GENIE`.
- **Over-budget acknowledgement (no schema change):** `preview_order` computes and returns `requires_budget_ack` (`budget_rs !== null && total_rs > budget_rs`) and `budget_excess_rs` (`Math.max(0, total_rs - budget_rs)`). `place_order` (REST, MCP, and Genie) refuses over-budget orders with `BUDGET_ACK_REQUIRED` unless `acknowledge_over_budget=true` (no check when `budget_rs` is `null` or `total_rs <= budget_rs`). In Genie, `formatPreviewSummaryForUser` shows the exact excess amount before asking for `"yes"`, and `verifyGeniePlaceOrderAllowed` computes both `acknowledgeHighValue` and `acknowledgeOverBudget` server-side — keeping the `> Rs 2000` separate second confirmation intact when both apply.
- Any cart mutation cancels open previews for that cart.
- If the user says `"yes"` or `"no"` with no pending preview, `POST /api/chat` replies directly from code without calling Gemini.
- If `place_order` succeeds and the LLM subsequently errors, `pumpUiMessageStream` / the route error handler still outputs the order ID and status from code.

## Shared Guardrails in Code

- **Safety (`src/lib/safety.ts`, `src/lib/chat-safety.ts`):** Diet rules (`veg`, `jain`, `eggetarian`, `nonveg`), canonical listed allergens plus `fish` matched by dish name, `"nut"`/`"nuts"` mapped to both `peanut` and `tree_nut`, reaction phrasing (`"peanuts make me sick"`, `"peanuts give me a reaction"`) detected, benign phrases (`"no onions"`, `"no problem"`, `"no thanks"`) ignored, explicit unrecognised allergy words persisted in `unmapped_allergens` and blocking cart/order actions until removed by the user on `/profile`. Opening hours in IST (including overnight `18:00-02:00`, half-open `[open, close)`) are checked by default in code unless `ENFORCE_OPEN_HOURS=false`. The live demo sets `ENFORCE_OPEN_HOURS=false` so it can be tested at any time; orders outside listed hours are accepted there, while `is_open=false` restaurants are still refused. Curd warnings (`biryani`, `Rogan Josh`) and doubtful-Jain warnings (`Rava Upma`, `Sprouts Chaat`, `Paneer Butter Masala`).
- **Search & category normalization (`src/lib/restaurants.ts`, `src/lib/menu.ts`):** 8 canonical cuisines (`Biryani`, `Chinese`, `Desserts`, `Healthy`, `North Indian`, `Seafood`, `South Indian`, `Street Food`), singular/plural/typo aliases (`"dessert"`, `"desert"`, `"deserts"`, `"sweets"`, `"sea food"`), pure category-only words sent in `dish_name` mapped to canonical `cuisine` (excluding `"biryani"` which matches 350 dish rows), batched dish fetching (`ANY($1::text[])`), compact MCP search results (max 5 restaurants, 3 dishes each), and safe alternatives (`total: 0`, never silently substituting) when a named restaurant or dish is not found.
- **Genie turn guards (`src/lib/genie-guard.ts`, `src/lib/genie-tools.ts`):**
  - Turn caps: 8 tool calls, 1 retry (only if `retryable: true`), no repeated identical failed calls, stop after 2 empty searches.
  - `verifyGenieAddToCartAllowed`: blocks restaurant-only switches (`DISH_NOT_SPECIFIED`, stripping restaurant name before dish-token matching) and ambiguous close variants like plain vs `"(Regular)"` (`DISH_VARIANT_AMBIGUOUS`, listing price, spice level, prep time, and `dish_id` only for exact-name duplicates).
  - `pumpUiMessageStream`: buffers each text block (`text-start` → `text-end`) to strip non-duplicate `D\d{4}` dish IDs even when split across deltas, scrubs wrong `"clear/replace cart"` wording, appends exact `switched.message` / `restored.message` from tool results in code, and emits cutoff/incomplete/empty fallback notices on mid-stream errors, non-`stop`/`tool-calls` finish reasons, dangling partial sentences, or empty streams.
- **Visible UI panels (`src/components/GenieChat.tsx`, `src/lib/chat-ui-helpers.ts`):** Tool-call trace (`running`/`done`/`refused` + reason + server-emitted `data-tool-timing` duration, scrubbed of descriptions/tokens/keys), server-backed live cart panel (items, qty, price, total, warnings, saved carts, active chat restrictions), and latest-order status card with live `cancel_until` countdown and Cancel button active only while cancelling is allowed.

## Key Trade-offs

- **Auth.js JWT sessions:** avoids extra session tables; cookies are `httpOnly`, `SameSite=Lax`, `Secure` on HTTPS/Vercel. Trade-off: server-side instant logout revocation of JWT cookies before expiry is not implemented (MCP bearer tokens *are* stored hashed in Postgres and immediately revocable).
- **Per-user row locking (`FOR UPDATE` on `users(id)`):** eliminates duplicate active carts, lost quantity updates, and double-ordering across concurrent requests. Trade-off: serializes concurrent cart/order writes for the same user.
- **Straight-line ETA (`3 min/km`, `Math.ceil`):** fast, deterministic, never underestimates relative to straight-line distance. Fastest dish prep is used in restaurant search, dish's own prep in menu filtering, and slowest item prep in preview/order placement. Falls back to documented city-centre coordinates when a user has no saved coordinates.
- **Text-block buffering for ID stripping:** `pumpUiMessageStream` buffers each text block between `text-start` and `text-end` so split-delta IDs and wrong switch wording are caught reliably; slightly delays first visible text token per block (tool timings still stream live).
- **Fixed-window Postgres rate limits:** zero extra infrastructure (reuses Supabase Postgres). Trade-off: expired `rate_limits` rows accumulate until pruned.
- **Price & delivery defaults:** `price_band` is 1–3 matching the dataset; `delivery_fee_rs` defaults to `0`.

## Limits & Known Gaps

- **Outside MCP clients cannot prove human confirmation:** `place_order` requires a valid single-use `confirmation_id` from `preview_order` (plus `acknowledge_over_budget=true` when over profile budget and `acknowledge_high_value=true` above Rs 2000), and tool descriptions instruct assistants to get explicit user confirmation first. However, an external MCP client controls the tool invocation itself and can pass those flags without cryptographic proof of a human message. The Postgres multi-stage confirmation gate protects the Genie web chat specifically.
- **Dataset coverage gaps:** `biryani` dishes exist only in Chennai, Hyderabad, and Mumbai (not Delhi/Pune/Bengaluru); `Desserts` restaurants exist only in Bengaluru (5), Pune (4), and Delhi (4) (not Mumbai/Hyderabad); `Spice House 7` does not exist in `data/restaurants.json`.
- **Listed allergens only:** allergen filtering reflects dataset labels only (not a medical guarantee); `fish` is blocked by dish name because the dataset has no `fish` allergen tag.
- **No meal-type or "light" field:** requests like `"light lunch"` cannot be filtered directly; Genie asks or states its assumption.
- **No live courier/road routing:** status progression uses stored timestamps (`+1m`, `+2m`, slowest prep, travel at `3 min/km`) and ETA uses Haversine straight-line distance (ignoring roads, traffic, and weather).
- **No password reset, email verification, or admin UI:** auth supports email/password signup, login, and logout only.
- **Single-turn eval limitations:** `eval/run.mjs` tests single-turn intents; multi-turn confirmations, `> Rs 2000` double confirm, and cart-switching flows are verified by dedicated test suites under `tests/`.
- **Database pooler resets:** checked-out `pg` clients do not attach a per-client `error` listener (`pool.on("error")` covers idle clients only), so transient Supabase pooler `ECONNRESET` errors can occasionally interrupt long local scripts (mitigated in eval via `--resume`).
- **Live demo opening hours:** opening-hours checks are on by default in code, and the live demo sets `ENFORCE_OPEN_HOURS=false` so it can be tested at any time. Orders outside listed hours are accepted there, while `is_open=false` restaurants are still refused.
