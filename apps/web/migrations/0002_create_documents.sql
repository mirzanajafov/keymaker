CREATE TABLE demo.documents (
  sandbox_id text NOT NULL REFERENCES demo.sandboxes (id) ON DELETE CASCADE,
  name text NOT NULL,
  title text NOT NULL,
  folder text,
  PRIMARY KEY (sandbox_id, name)
);

CREATE TABLE demo.versions (
  sandbox_id text NOT NULL,
  document text NOT NULL,
  number integer NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  author text NOT NULL CHECK (author IN ('alice', 'bob', 'charlie', 'dana')),
  zookie text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sandbox_id, document, number),
  FOREIGN KEY (sandbox_id, document) REFERENCES demo.documents (sandbox_id, name) ON DELETE CASCADE
);
