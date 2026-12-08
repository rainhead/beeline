-- Migration for schema/178_sample_state_position.sql (beeline-j5bd): the one-row table that says how far into the
-- sample change log sample_state reflects. New and empty; the code that writes it is in the same release.

CREATE TABLE sample_state_position (
  id        INTEGER PRIMARY KEY CHECK (id = 1),
  log_bytes BIGINT NOT NULL CHECK (log_bytes >= 0),
  log_fingerprint TEXT NOT NULL
);
COMMENT ON TABLE sample_state_position IS 'How far into the sample change log (data/sample-change.csv) the sample_state table reflects: one row, written in the same transaction as every write to sample_state. At boot the app reads the log after this position, to tell a table write lost after its log append from a store put back to an earlier copy (ADR 0009, After a store is put back). No row means no pass has written sample_state yet.';
COMMENT ON COLUMN sample_state_position.id IS 'Always 1: the table holds one row.';
COMMENT ON COLUMN sample_state_position.log_bytes IS 'The size in bytes of the sample change log when sample_state was last written: everything before this is reflected in the table. A byte offset and not a count of lines, because a record can span lines and the offset is exact.';
COMMENT ON COLUMN sample_state_position.log_fingerprint IS 'The SHA-256 of the up to 4096 bytes of the log just before log_bytes, in hex. At boot it says whether the log at that path is still the one the position belongs to: a log that is missing, shorter, or whose bytes there differ is another store''s or was rewritten, and the app records no sample history until someone settles it.';
