-- Migration: 002_preview_confirmations.sql
-- Adds server-side multi-step confirmation tracking to previews so Genie's
-- pending order confirmations survive across stateless Vercel invocations.
-- No new tables are needed (previews already has RLS enabled with no public policies).

ALTER TABLE previews
  ADD COLUMN confirm_stage TEXT NOT NULL DEFAULT 'awaiting_confirm'
    CHECK (confirm_stage IN ('awaiting_confirm', 'awaiting_high_value_ack', 'confirmed')),
  ADD COLUMN first_confirmed_at TIMESTAMPTZ,
  ADD COLUMN created_by_msg_hash TEXT
    CHECK (created_by_msg_hash IS NULL OR length(created_by_msg_hash) = 64),
  ADD COLUMN first_confirmed_by_msg_hash TEXT
    CHECK (first_confirmed_by_msg_hash IS NULL OR length(first_confirmed_by_msg_hash) = 64),
  ADD COLUMN high_value_ack_by_msg_hash TEXT
    CHECK (high_value_ack_by_msg_hash IS NULL OR length(high_value_ack_by_msg_hash) = 64);

-- Backfill existing rows where high_value_ack_at is already set (from prior REST/MCP orders).
UPDATE previews
SET first_confirmed_at = high_value_ack_at,
    confirm_stage = 'confirmed'
WHERE high_value_ack_at IS NOT NULL
  AND first_confirmed_at IS NULL;

ALTER TABLE previews
  ADD CONSTRAINT chk_previews_confirm_stage_state
    CHECK (
      (confirm_stage = 'awaiting_confirm' AND first_confirmed_at IS NULL AND high_value_ack_at IS NULL)
      OR (confirm_stage = 'awaiting_high_value_ack' AND requires_high_value_ack = TRUE AND first_confirmed_at IS NOT NULL AND high_value_ack_at IS NULL)
      OR (confirm_stage = 'confirmed' AND first_confirmed_at IS NOT NULL AND (requires_high_value_ack = FALSE OR high_value_ack_at IS NOT NULL))
    ),
  ADD CONSTRAINT chk_previews_distinct_confirm_msgs
    CHECK (
      (first_confirmed_by_msg_hash IS NULL OR created_by_msg_hash IS NULL OR first_confirmed_by_msg_hash <> created_by_msg_hash)
      AND (high_value_ack_by_msg_hash IS NULL OR first_confirmed_by_msg_hash IS NULL OR high_value_ack_by_msg_hash <> first_confirmed_by_msg_hash)
      AND (high_value_ack_by_msg_hash IS NULL OR created_by_msg_hash IS NULL OR high_value_ack_by_msg_hash <> created_by_msg_hash)
    );
