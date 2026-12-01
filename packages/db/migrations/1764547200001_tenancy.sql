-- Up Migration
CREATE TABLE organizations (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text        NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext      NOT NULL UNIQUE CHECK (length(email) BETWEEN 3 AND 320),
  password_hash text        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  org_id  uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role    text NOT NULL CHECK (role IN ('owner', 'admin', 'viewer')),
  PRIMARY KEY (org_id, user_id)
);
-- "which orgs does this user belong to" (the PK covers the opposite direction)
CREATE INDEX memberships_user_id_idx ON memberships (user_id);

CREATE TABLE api_keys (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid        NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  prefix       text        NOT NULL UNIQUE,  -- lookup handle shown to the user; the secret part is never stored
  key_hash     bytea       NOT NULL CHECK (octet_length(key_hash) = 32),  -- SHA-256
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX api_keys_org_id_idx ON api_keys (org_id);

CREATE TABLE applications (
  id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name   text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  uid    text NOT NULL CHECK (uid ~ '^[A-Za-z0-9_.-]{1,128}$'),  -- caller-chosen stable id
  UNIQUE (org_id, uid)
);

CREATE TABLE event_types (
  org_id uuid  NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name   text  NOT NULL CHECK (name ~ '^[a-z0-9_.-]{1,128}$'),
  schema jsonb NOT NULL DEFAULT '{}'::jsonb,  -- JSON Schema document
  PRIMARY KEY (org_id, name)
);

-- audit_log.org_id and actor_id are deliberately not foreign keys:
-- the trail must outlive the organization or user it describes.
CREATE TABLE audit_log (
  id       bigserial   PRIMARY KEY,
  org_id   uuid        NOT NULL,
  actor_id uuid,
  action   text        NOT NULL,
  target   text,
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_org_at_idx ON audit_log (org_id, at DESC);

-- Down Migration
DROP TABLE audit_log;
DROP TABLE event_types;
DROP TABLE applications;
DROP TABLE api_keys;
DROP TABLE memberships;
DROP TABLE users;
DROP TABLE organizations;
