CREATE TABLE revision_head (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  rev bigint NOT NULL
);

INSERT INTO revision_head (rev) VALUES (0);
