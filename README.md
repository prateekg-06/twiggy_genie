# Twiggy Genie

## AI usage log
- 2026-12-23: Used Antigravity (Gemini Helium) to verify `DATABASE_URL` connectivity with `select 1` via a temporary `pg` install outside the repo (deleted afterward); returned `1`. No tables created.
- 2026-12-23: Used Antigravity (Gemini Helium) to add `pg`, write `db/migrations/001_initial_schema.sql` (11 tables including `rate_limits`, keys, checks, cart partial unique indexes, RLS enabled with 0 public policies), and apply it in one transaction against `DATABASE_URL`.
- 2026-12-23: Used Antigravity (Gemini Helium) to write `db/seed.mjs` (transactional batched upserts preserving all IDs/labels), add `npm run db:seed`, run it twice, and verify exact row counts (120 restaurants, 9 closed, 3000 dishes, veg 2032, nonveg 775, egg 193, jain_friendly 768, duplicate `Rava Upma` rows `D0003`/`D0004` under `R001`).
- 2026-12-23: Used Antigravity (Gemini Helium) to add Auth.js v5 (`next-auth@beta`) email/password JWT auth with `bcryptjs`, `zod`, `@types/pg`, and `@types/bcryptjs` (signup/login/logout, httpOnly cookies, no extra auth tables), update `.env.example`, pass `typecheck` and `next build`, and verify signup, duplicate email, wrong password, login, SSR session, and logout against a temporary local server using an ephemeral `AUTH_SECRET`.
