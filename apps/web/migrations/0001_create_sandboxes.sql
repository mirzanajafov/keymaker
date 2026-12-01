CREATE TABLE demo.sandboxes (
  id text PRIMARY KEY,
  session_hash bytea NOT NULL UNIQUE,
  acting_as text NOT NULL DEFAULT 'alice' CHECK (acting_as IN ('alice', 'bob', 'charlie', 'dana')),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_request_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX sandboxes_by_last_request ON demo.sandboxes (last_request_at);
