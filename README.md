# Twiggy Genie

## AI usage log
- 2026-12-23: Used Antigravity (Gemini Helium) to verify `DATABASE_URL` connectivity with `select 1` via a temporary `pg` install outside the repo (deleted afterward); returned `1`. No tables created.
- 2026-12-23: Used Antigravity (Gemini Helium) to add `pg`, write `db/migrations/001_initial_schema.sql` (11 tables including `rate_limits`, keys, checks, cart partial unique indexes, RLS enabled with 0 public policies), and apply it in one transaction against `DATABASE_URL`.
