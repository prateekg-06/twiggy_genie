# Twiggy Genie

Live link: https://twiggy-genie-seven-pink.vercel.app

## Order status durations
Status is calculated from timestamps stored when an order is placed:
- `PLACED`: `placed_at` (`+0 min`)
- `ACCEPTED`: `placed_at + 1 min`
- `PREPARING`: `placed_at + 2 min`
- `OUT_FOR_DELIVERY`: `placed_at + max(2, slowest_item_prep_minutes)`
- `DELIVERED`: `out_for_delivery_at + travel_minutes` (straight-line distance at `3 min/km`, rounded up)

## MCP Inspector
Mint a token first (replace the URL with `https://twiggy-genie-seven-pink.vercel.app` for live):
```bash
curl -s -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"city":"Bengaluru","diet":"veg","allergens":["peanut"],"budget":500}'
```
Then launch MCP Inspector:
```bash
npx @modelcontextprotocol/inspector
```
- **Local:** Transport = `Streamable HTTP`, URL = `http://localhost:3000/mcp`
- **Live:** Transport = `Streamable HTTP`, URL = `https://twiggy-genie-seven-pink.vercel.app/mcp`
- Set Authentication header: `Authorization: Bearer <YOUR_TOKEN>` (do not commit or share the token).
- Click **Connect**, then **List Tools** (`search_restaurants`, `get_menu`).

## AI usage log
- 2026-12-23: Used Antigravity (Gemini Helium) to verify `DATABASE_URL` connectivity with `select 1` via a temporary `pg` install outside the repo (deleted afterward); returned `1`. No tables created.
- 2026-12-23: Used Antigravity (Gemini Helium) to add `pg`, write `db/migrations/001_initial_schema.sql` (11 tables including `rate_limits`, keys, checks, cart partial unique indexes, RLS enabled with 0 public policies), and apply it in one transaction against `DATABASE_URL`.
- 2026-12-23: Used Antigravity (Gemini Helium) to write `db/seed.mjs` (transactional batched upserts preserving all IDs/labels), add `npm run db:seed`, run it twice, and verify exact row counts (120 restaurants, 9 closed, 3000 dishes, veg 2032, nonveg 775, egg 193, jain_friendly 768, duplicate `Rava Upma` rows `D0003`/`D0004` under `R001`).
- 2026-12-23: Used Antigravity (Gemini Helium) to add Auth.js v5 (`next-auth@beta`) email/password JWT auth with `bcryptjs`, `zod`, `@types/pg`, and `@types/bcryptjs` (signup/login/logout, httpOnly cookies, no extra auth tables), update `.env.example`, pass `typecheck` and `next build`, and verify signup, duplicate email, wrong password, login, SSR session, and logout against a temporary local server using an ephemeral `AUTH_SECRET`.
- 2026-12-24: Used Antigravity (Gemini Helium) to add the session-scoped `/profile` page and `GET`/`PUT /api/profile` route with allergen synonym mapping (including `fish`, rejecting unknown words), both-or-neither lat/lng and optional budget validation (no new packages), catch and fix a Zod v4 optional-field issue found by test output, and verify save/reload, invalid inputs, 401 unauth, and cross-user isolation against local `next start` and Postgres.
- 2026-12-24: Used Antigravity (Gemini Helium) to add `POST /api/eval/token` (transactional eval user + profile + 14-day hashed token), shared `resolveBearerToken` helper, `POST /api/tokens/revoke`, and Postgres `rate_limits` rate limiting on eval token (60/hr/IP), signup (20/hr/IP), and login (30/15m/IP) with no new packages, and verify all cases end-to-end against local `next start` and Postgres.
- 2026-12-24: Used Antigravity (Gemini Helium) to add shared `searchRestaurants` logic and `GET /api/restaurants` (city, cuisine-only, veg-dish existence, `price_band` upper bound, min rating, closed-restaurant handling, empty reasons, never selecting/returning `description`, no new packages), add the Vercel live link to `README.md`, and verify all filters, combined filters, closed restaurants, and empty results against SQL counts.
- 2026-12-24: Used Antigravity (Gemini Helium) to add `src/lib/eta.ts` (Haversine straight-line distance at 3 min/km rounded up with `Math.ceil`, documented 6 city-centre fallbacks, saved-address preference) and integrate `max_eta`, `eta_minutes`, `location_source`, and `assumed_speed` into `searchRestaurants` and `GET /api/restaurants` (no new packages), and verify city fallback, hand-checked `R001` distance/ETA, saved coordinates, `max_eta`, empty reasons, and invalid inputs.
- 2026-12-24: Used Antigravity (Gemini Helium) to add shared dish safety rules (`src/lib/safety.ts`), shared menu logic (`src/lib/menu.ts`), and `GET /api/restaurants/[id]/menu` (per-dish ETA, strict profile diet/allergen enforcement, fish-by-name blocking, curd & doubtful-Jain warnings, zero descriptions, no new packages), and verify `R001` duplicates (`D0003`/`D0004`), all filters, non-loosening profile rules, bearer saved location, closed `R013`, 404, empty reason, and error codes.
- 2026-12-24: Used Antigravity (Gemini Helium) to extend `src/lib/safety.ts` with `evaluateOrderSafety`, `checkRestaurantOrderable`, `checkOpenHoursIst` (IST half-open `[open, close)` handling `18:00-02:00`, `ENFORCE_OPEN_HOURS` default true, injectable clock), structured `{code, message, retryable, next_step}` rejections, chat-allergy union helper, and `can_order`/`closed_reason` in search and menu plus `.env.example` (no new packages), and verify all rules and boundary times (`09:59`, `10:00`, `22:59`, `23:00`, `17:59`, `18:00`, `01:59`, `02:00` IST).
- 2026-12-24: Used Antigravity (Gemini Helium) to add `src/lib/request-auth.ts`, transactional cart service (`src/lib/cart.ts` with user-row locking, `evaluateOrderSafety`, item rechecking on view, version bumping, preview cancellation, save/switch/restore), `/api/cart` and `/api/cart/items` routes, and permanent `tests/` suite with `npm test` (`tests/run.mjs`, `tests/safety.test.mjs`, `tests/cart.test.mjs`, no new packages); verified `typecheck`, `next build`, `npm test`, and HTTP route auth guards.
- 2026-12-24: Used Antigravity (Gemini Helium) to add `previewOrder` and shared `validateConfirmation` (`src/lib/preview.ts`), `POST /api/orders/preview`, and permanent `tests/preview.test.mjs` (no new packages); verified `typecheck`, `next build`, `npm test` (3 suites passed: empty cart, valid 5-min preview with slowest-item ETA, expiry, cross-user isolation, price/cart/version changes, Rs 2000 vs 2001 ack boundary, unsafe item after profile change), and HTTP smoke check.
- 2026-12-24: Used Antigravity (Gemini Helium) to add transactional `placeOrder` and `computeOrderStatus` (`src/lib/orders.ts`), `POST /api/orders/place`, order status durations in `README.md`, and permanent `tests/place-order.test.mjs` (no new packages); caught and fixed Postgres `42P08` parameter typing (`$2::timestamptz`), then verified `typecheck`, `next build`, `npm test` (4 suites passed including simultaneous placements), and HTTP smoke check.
- 2026-12-24: Used Antigravity (Gemini Helium) to add `trackOrder` and row-locked transactional `cancelOrder` (`src/lib/orders.ts`), `GET /api/orders/[id]`, `POST /api/orders/[id]/cancel`, `cancel_until`/`can_cancel` fields, and permanent `tests/track-cancel.test.mjs` (no new packages); verified `typecheck`, `next build`, `npm test` (5 suites passed), and HTTP smoke check.
- 2026-12-24: Used Antigravity (Gemini Helium) to add the safety rule to `AGENTS.md`, install `@modelcontextprotocol/sdk` (`1.32.3`), add stateless Streamable HTTP MCP server at `/mcp` (`src/lib/mcp-server.ts`, `src/app/mcp/route.ts`) with only `search_restaurants` and `get_menu` enforcing profile city/diet/allergens in code and bearer-token auth via `resolveBearerToken`, add MCP Inspector steps to `README.md`, and add/pass permanent `tests/mcp.test.mjs` (`typecheck`, `next build`, `npm test`: 6 suites passed).
- 2026-12-24: Used Antigravity (Gemini Helium) to add the remaining 6 MCP tools (`add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`), batch dish loading in `search_restaurants` (`getFilteredDishesByRestaurants` in `src/lib/menu.ts`), create `ARCHITECTURE.md` (documenting that outside MCP clients cannot prove the user said yes), simplify schemas (removed `anyOf`/nullable unions and `exclusiveMinimum`), and expand/pass `tests/mcp.test.mjs` (no new packages; all 6 suites passed).
- 2026-12-24: Used Antigravity (Gemini Helium) to add the 40-intent eval harness (`eval/run.mjs`, `npm run eval`, fixed 13:00 IST clock, pluggable agent runner reporting unconfigured intents as `"not runnable"`), DB/tool-call judge (`eval/judge.mjs`, keeping refusal/alt/question IDs out of `src/`), saved `eval/results/latest.json`, and permanent `tests/eval-judge.test.mjs` (no new packages; `npm run eval` cleaned up 40/40 users and `npm test` passed 7/7 suites).
- 2026-12-24: Used Antigravity (Gemini Helium) to add Genie streaming chat (`/chat`, `POST /api/chat`) using Vercel AI SDK (`ai`, `@ai-sdk/google`, `@ai-sdk/react`) and `GEMINI_MODEL` (default `gemini-3.8-flash` from official docs), short-lived revocable server-side MCP tokens (`createShortLivedTokenForUser`), 3 read-only MCP tools (`search_restaurants`, `get_menu`, `view_cart`) wrapped by `GenieTurnGuard` (8 calls/turn, 1 retry if retryable, no repeated failed calls, 2 empty searches, stop summary), rate-limit error formatting, `.env.example` update, and permanent `tests/genie.test.mjs` (plus one real Gemini check: 15,051 input / 739 output / 15,790 total tokens, token revoked afterward).
