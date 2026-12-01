ALTER TABLE demo.sandboxes ADD COLUMN written_at text;

UPDATE demo.sandboxes SET ended_at = now() WHERE written_at IS NULL AND ended_at IS NULL;
