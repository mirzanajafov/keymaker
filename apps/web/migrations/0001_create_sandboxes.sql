CREATE TABLE demo.sandboxes (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_request_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);

CREATE INDEX sandboxes_by_last_request ON demo.sandboxes (last_request_at);

CREATE TABLE demo.sessions (
  token_hash bytea PRIMARY KEY,
  sandbox_id text NOT NULL UNIQUE REFERENCES demo.sandboxes (id) ON DELETE CASCADE,
  acting_as text NOT NULL DEFAULT 'alice' CHECK (acting_as IN ('alice', 'bob', 'charlie', 'dana'))
);

CREATE TABLE demo.sandbox_objects (
  sandbox_id text NOT NULL REFERENCES demo.sandboxes (id) ON DELETE CASCADE,
  object_type text NOT NULL,
  object_id text NOT NULL,
  PRIMARY KEY (sandbox_id, object_type, object_id)
);
