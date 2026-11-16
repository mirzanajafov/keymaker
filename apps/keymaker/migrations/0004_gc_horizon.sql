CREATE TABLE gc_horizon (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  rev bigint NOT NULL
);

INSERT INTO gc_horizon (rev) VALUES (0);
