CREATE TABLE epochs (
  epoch integer PRIMARY KEY,
  started_after_rev bigint NOT NULL
);

INSERT INTO epochs (epoch, started_after_rev) VALUES (1, 0);
