-- Up Migration
-- Dashboard sessions. Only the SHA-256 of the cookie token is stored, so a database leak does not yield usable sessions.
CREATE TABLE sessions (
  token_hash bytea       PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  user_id    uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  org_id     uuid        NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);

-- Stable ordering and cursor pagination for GET /v1/apps.
ALTER TABLE applications ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();

-- Down Migration
ALTER TABLE applications DROP COLUMN created_at;
DROP TABLE sessions;
