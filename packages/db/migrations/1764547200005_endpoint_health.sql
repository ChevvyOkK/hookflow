-- Up Migration
-- Endpoint health for auto-disable: how many messages in a row ended as failed, counted inside a 24 h window
-- that starts at the first failure of the streak. Any success resets both columns.
ALTER TABLE endpoints
  ADD COLUMN consecutive_failures integer     NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  ADD COLUMN first_failure_at     timestamptz;

-- Down Migration
ALTER TABLE endpoints
  DROP COLUMN first_failure_at,
  DROP COLUMN consecutive_failures;
