ALTER TABLE demo.sandboxes ADD COLUMN written_epoch integer, ADD COLUMN written_revision bigint;

UPDATE demo.sandboxes SET ended_at = now() WHERE written_epoch IS NULL AND ended_at IS NULL;
