# Twiggy Genie Architecture

## Overview

```mermaid
flowchart LR
  Web["Next.js Web App (Auth.js JWT)"] --> API["Commerce API (/api/*)"]
  Ext["External MCP Client / Inspector"] -->|Bearer token| MCP["Stateless Streamable HTTP (/mcp)"]
  API --> Services["Shared Backend Services (src/lib/*)"]
  MCP --> Services
  Services --> Safety["Safety Gate (src/lib/safety.ts)"]
  Services --> DB[("Supabase Postgres via DATABASE_URL (RLS on, 0 public policies)")]
```

All safety checks, pricing, ETA calculations, cart locking, confirmation validation, and order status calculations live in shared backend modules under `src/lib/` so REST API routes, MCP tools, and the Genie web agent enforce identical rules.

## Data Model

11 PostgreSQL tables (Supabase Postgres, accessed only via `DATABASE_URL` with `pg` — no Supabase client library or Supabase Auth). Row Level Security is enabled on every table with zero public policies (default deny for `anon`/`authenticated`; backend connects as the table owner).

- `users`: email/password accounts (`bcrypt` cost 12) and synthetic eval users (`is_eval = true`).
- `profiles`: city (6 cities), optional address + lat/lng pair (both or neither), diet (`veg`, `jain`, `eggetarian`, `nonveg`), canonical allergens (including `fish`), optional `budget_rs`.
- `tokens`: random 32-byte `base64url` MCP bearer tokens stored solely as SHA-256 hashes, max 14-day expiry, revocable.
- `restaurants`: 120 rows (`R001`–`R120`), `price_band` 1–3, `open_hours` (IST), `is_open`. `description` is stored for dataset parity but never selected or returned to any model.
- `dishes`: 3,000 rows (`D0001`–`D3000`), dish names are **not** unique within a restaurant (non-unique index on `(restaurant_id, name)`), `spice_level` 0–5, listed `allergens` array, composite unique key `(id, restaurant_id)`.
- `carts`: multiple saved carts per user across restaurants, enforced by partial unique indexes `uq_carts_one_active_per_user` and `uq_carts_one_open_per_user_restaurant`, with `previous_cart_id` and `version`.
- `cart_items`: composite FKs guaranteeing each dish belongs to the cart's restaurant; `quantity > 0` (`0` deletes).
- `previews`: single-use 5-minute confirmation tied to `user_id`, `cart_id`, `cart_version`, and canonical SHA-256 `cart_hash`; `requires_high_value_ack = (total_rs > 2000)`.
- `orders`: frozen delivery address and totals, unique `preview_id`, `high_value_acknowledged` check above Rs 2000, status timestamps (`placed_at`, `accepted_at`, `preparing_at`, `out_for_delivery_at`, `delivered_at`, `cancelled_at`, `cancelled_from_status`).
- `order_items`: frozen dish attributes and price snapshot at order time.
- `rate_limits`: fixed-window atomic upsert counters keyed by `(key, window_start)` for eval tokens, signup, and login.

## Key Design Choices & Trade-offs

- **Auth.js JWT sessions**: no extra auth tables needed; `httpOnly`, `SameSite=Lax`, `Secure` cookies on HTTPS/Vercel.
- **ETA calculation**: straight-line Haversine distance at `3 min/km` (`20 km/h`), rounded up with `Math.ceil` so `max_eta` never underestimates. Restaurant search uses fastest dish `prep_minutes`; dish filtering uses the dish's own `prep_minutes`; order preview/placement uses the slowest item's `prep_minutes`. When a user has no saved coordinates (or searches a different city), documented city-centre coordinates are used.
- **Opening hours (IST)**: checked by default using half-open `[open, close)`, including overnight ranges like `18:00-02:00`. Only `ENFORCE_OPEN_HOURS=false` disables this check. Tests pass a fixed clock.
- **Order lifecycle & cancellation**: status is calculated from timestamps (`ACCEPTED` +1 min, `PREPARING` +2 min, `OUT_FOR_DELIVERY` after slowest prep, `DELIVERED` after travel time). Cancellation is allowed only in `PLACED` or `ACCEPTED` (before `preparing_at`) under a `FOR UPDATE OF o` row lock.
- **Pricing defaults**: `price_band` 1–3 (matching dataset and rules), `delivery_fee_rs` default `0`.
- **Per-user locking**: `add_to_cart`, `preview_order`, and `place_order` lock `users(id)` `FOR UPDATE` inside a transaction to prevent duplicate active carts, lost quantity updates, and double-ordering.
- **Batched MCP search**: `search_restaurants` fetches candidate restaurants in one query and all matching dishes across those restaurants in one `ANY($1::text[])` query (`getFilteredDishesByRestaurants`) instead of one menu query per restaurant.
- **MCP transport**: stateless `WebStandardStreamableHTTPServerTransport` at `/mcp` (`sessionIdGenerator: undefined`, `enableJsonResponse: true`) for serverless Vercel compatibility. Every request authenticates via `resolveBearerToken` (`401` otherwise).

## Limitations

- **Outside MCP clients cannot prove the user said yes**: `place_order` requires a valid single-use `confirmation_id` from `preview_order` (and `acknowledge_high_value=true` above Rs 2000), and tool descriptions tell the assistant to show the preview and obtain explicit user confirmation first. However, an external MCP client controls the tool invocation itself and can send `confirmation_id` and `acknowledge_high_value=true` without cryptographic proof of a human message. Inside the Genie web app, chat orchestration enforces requiring a new user message confirming the latest preview before calling `place_order`.
- **Listed allergens only**: dataset allergen tags are not a medical guarantee; `fish` is blocked by dish name pattern because the dataset has no `fish` allergen tag, and biryani/Rogan Josh curd warnings plus doubtful Jain label warnings (`Rava Upma`, `Sprouts Chaat`, `Paneer Butter Masala`) are surfaced as warnings rather than silent claims.
- **Rate limit rows**: `rate_limits` uses fixed windows in Postgres and grows over time until pruned.
- **Straight-line distance**: ETA ignores real road geometry, traffic, and weather.
