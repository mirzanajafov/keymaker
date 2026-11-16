CREATE TABLE revisions (
  rev bigint PRIMARY KEY,
  written_at timestamptz NOT NULL
);

CREATE INDEX revisions_written_at ON revisions (written_at);

CREATE TABLE tuples (
  object_type text NOT NULL,
  object_id text NOT NULL,
  relation text NOT NULL,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  subject_relation text NOT NULL DEFAULT '',
  created_rev bigint NOT NULL,
  deleted_rev bigint NOT NULL DEFAULT 9223372036854775807,
  PRIMARY KEY (object_type, object_id, relation, subject_type, subject_id, subject_relation, created_rev),
  CHECK (deleted_rev > created_rev)
);

CREATE UNIQUE INDEX tuples_live
  ON tuples (object_type, object_id, relation, subject_type, subject_id, subject_relation)
  WHERE deleted_rev = 9223372036854775807;

CREATE INDEX tuples_by_subject
  ON tuples (subject_type, subject_id, subject_relation, object_type, relation);

CREATE INDEX tuples_usersets
  ON tuples (object_type, object_id, relation)
  INCLUDE (subject_type, subject_id, subject_relation, created_rev, deleted_rev)
  WHERE subject_relation <> '';

CREATE INDEX tuples_created ON tuples (created_rev);

CREATE INDEX tuples_deleted ON tuples (deleted_rev)
  WHERE deleted_rev <> 9223372036854775807;
