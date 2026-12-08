-- Migration for schema/178_sample_change.sql (beeline-j5bd): the table that holds the sample change log's entries from
-- this release on, written in the transaction of the sample_state rows. New and empty. The code that writes it is in
-- the same release; this migration is deployed first and alone, as 0139 was.

CREATE TABLE sample_change (
  change_id        INTEGER NOT NULL,
  seq              INTEGER NOT NULL,
  changed_at       TIMESTAMP NOT NULL,
  sample_id        INTEGER,
  collector        TEXT NOT NULL,
  sample_number    TEXT NOT NULL,
  date_start       TEXT NOT NULL,
  field            TEXT NOT NULL,
  old_value        TEXT NOT NULL,
  new_value        TEXT NOT NULL,
  author           TEXT,
  author_person_id INTEGER,
  source           TEXT NOT NULL,
  reason           TEXT,
  job_run_id       INTEGER,
  PRIMARY KEY (change_id, seq)
);
COMMENT ON TABLE sample_change IS 'What happened to a sample, one row for each field that changed in one pass, as src/sample-change.ts finds it by comparing the store with sample_state and writes it in the same transaction as the sample_state rows it restates. Append-only; nothing refers to it and it refers to nothing. Entries filed before this table are in data/sample-change.csv, which is frozen and read as the older part of a sample''s history. Two kinds of row are not about a sample (sample_id is null): a shared_reference row, which says that two samples stood on one reference, and an ids_restart row, which says that sample ids above one number are handed out again. A journal file, data/sample-journal.csv, is written from this table after each commit.';
COMMENT ON COLUMN sample_change.change_id IS 'One pass: every row one pass wrote has the same change_id, drawn from entity_id_seq just before the pass''s transaction (a pass that writes nothing draws none). It orders the passes of one store as they were recorded, and says nothing about when a thing was true. Not an entity. A store put back to a backup draws the numbers it had not reached again, so a journal can hold one twice, between restore lines.';
COMMENT ON COLUMN sample_change.seq IS 'The order of the rows inside one pass, from 1: marker rows first, then one row for each sample and field in the order the pass found them. With change_id it is the key.';
COMMENT ON COLUMN sample_change.changed_at IS 'The pass''s instant, in UTC, to the millisecond. Every row of a pass has the same one.';
COMMENT ON COLUMN sample_change.sample_id IS 'The sample (sample.entity_id) the row is about, with no foreign key. Null on a shared_reference or ids_restart row.';
COMMENT ON COLUMN sample_change.collector IS 'The reference the sample had before the pass, part one: the primary collector as the person overlay names them (name: or inat:), as in the old file. It joins a sample to what was filed by reference before entries carried ids. Empty on an ids_restart row.';
COMMENT ON COLUMN sample_change.sample_number IS 'The reference the sample had before the pass, part two: the sample number. Empty on an ids_restart row.';
COMMENT ON COLUMN sample_change.date_start IS 'The reference the sample had before the pass, part three: the start date as text (2026-06-12). Empty on an ids_restart row.';
COMMENT ON COLUMN sample_change.field IS 'What changed: a name in SAMPLE_FIELDS (src/sample-change.ts), or shared_reference, or ids_restart. Plain text with no CHECK, because a CHECK on this table could never be changed.';
COMMENT ON COLUMN sample_change.old_value IS 'What the field said before, as text; the empty string means nothing, as in the old file. On an ids_restart row, empty.';
COMMENT ON COLUMN sample_change.new_value IS 'What the field says now, as text; the empty string means nothing. On an ids_restart row, the last sample id that was drawn before ids began to be handed out again: the entries filed before the row under higher ids are about samples that are gone.';
COMMENT ON COLUMN sample_change.author IS 'The iNaturalist login of the person who made the change, as it was then. Null or empty where nobody did: a pass found it.';
COMMENT ON COLUMN sample_change.author_person_id IS 'The person (person.entity_id) who made the change, with no foreign key. Null where the pass found the change and nobody made it, or where the writer did not know them.';
COMMENT ON COLUMN sample_change.source IS 'Who noticed: one of SAMPLE_CHANGE_SOURCES (app, api, upload, legacy_promotion, observation_promotion, reconcile, coordinates). Plain text with no CHECK.';
COMMENT ON COLUMN sample_change.reason IS 'Why, in the author''s words, where the change was made with a reason. Null or empty where none was given.';
COMMENT ON COLUMN sample_change.job_run_id IS 'The run of a job (job_run.entity_id) that made the pass, with no foreign key. Null for a pass made by a request or a command-line run.';
