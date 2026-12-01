-- Up Migration
CREATE TABLE endpoints (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id        uuid        NOT NULL REFERENCES applications (id) ON DELETE CASCADE,
  url           text        NOT NULL CHECK (url ~ '^https?://'),
  secret        bytea       NOT NULL,  -- will hold AES-256-GCM ciphertext (M6)
  event_filter  text[]      NOT NULL DEFAULT '{}',  -- empty array = all event types
  disabled_at   timestamptz,
  rate_limit    integer     CHECK (rate_limit IS NULL OR rate_limit > 0),  -- deliveries per second
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX endpoints_app_id_idx ON endpoints (app_id);

CREATE TABLE messages (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id          uuid        NOT NULL REFERENCES applications (id) ON DELETE CASCADE,
  event_type      text        NOT NULL,
  payload         jsonb       NOT NULL,
  idempotency_key text        CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 256),
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- NULL keys never collide, so the key is optional while duplicates of a given key are rejected
  UNIQUE (app_id, idempotency_key)
);
-- keyset pagination: GET /v1/apps/:app/messages?cursor=
CREATE INDEX messages_app_created_idx ON messages (app_id, created_at DESC, id DESC);

CREATE TABLE outbox (
  id           bigserial   PRIMARY KEY,
  message_id   uuid        NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
-- The relay only ever scans unpublished rows; the index stays tiny however large the table grows.
CREATE INDEX outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;
CREATE INDEX outbox_message_id_idx ON outbox (message_id);

CREATE TABLE deliveries (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id      uuid        NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  endpoint_id     uuid        NOT NULL REFERENCES endpoints (id) ON DELETE CASCADE,
  status          text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  attempt_count   integer     NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at timestamptz,
  UNIQUE (message_id, endpoint_id)
);
CREATE INDEX deliveries_endpoint_status_idx ON deliveries (endpoint_id, status);
CREATE INDEX deliveries_pending_next_idx ON deliveries (next_attempt_at) WHERE status = 'pending';

CREATE TABLE attempts (
  id              bigserial   PRIMARY KEY,
  delivery_id     uuid        NOT NULL REFERENCES deliveries (id) ON DELETE CASCADE,
  started_at      timestamptz NOT NULL DEFAULT now(),
  duration_ms     integer     CHECK (duration_ms IS NULL OR duration_ms >= 0),
  response_status integer     CHECK (response_status IS NULL OR response_status BETWEEN 100 AND 599),
  response_body   text        CHECK (response_body IS NULL OR length(response_body) <= 4096),  -- first 4 KB
  error           text
);
CREATE INDEX attempts_delivery_started_idx ON attempts (delivery_id, started_at);

-- Down Migration
DROP TABLE attempts;
DROP TABLE deliveries;
DROP TABLE outbox;
DROP TABLE messages;
DROP TABLE endpoints;
