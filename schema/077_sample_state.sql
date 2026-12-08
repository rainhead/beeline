-- What the sample change log last said about each sample (beeline-j5bd). The
-- log (data/sample-change.csv) is written by comparing the store against a
-- snapshot, and until now the snapshot was a file (data/sample-state.csv) that
-- every correction read and rewrote whole. This file creates the table that
-- replaced it. It was first created on its own, read and written by nothing, so
-- that its migration, which costs a deployed store about two minutes of
-- downtime, was deployed apart from the code that uses it; the passes now read
-- and write it (src/sample-change.ts). The entries a pass finds are the rows of
-- sample_change (schema/178), written in the same transaction as these rows.
-- Described in docs/architecture/and-to-a-sample.md.
--
-- Production is migrated and never rebuilt (ADR 0006), so two choices are made
-- on the first day:
--   * There is no foreign key to `sample`. A row has to outlive a deleted
--     sample until a full pass drops it, and a foreign key would refuse to let
--     the sample go first. (Measured on DuckDB 2.0.1: a table that refers to
--     another can still have its other columns dropped or renamed, so this is
--     not about keeping the columns changeable; schema/075_events.sql states
--     the stricter rule for the version it was written under.)
--   * Every column but the key is nullable text with no CHECK, so a field the
--     log learns to speak of later is a bare ADD COLUMN.
-- The columns are `sample_id` and then the columns of the snapshot file,
-- STATE_COLUMNS in src/sample-change.ts, whose names a test holds to this list.
-- A later ADD COLUMN appends, so a deployed store's column order can differ
-- from a fresh build's: code must always name this table's columns and never
-- write by position.

CREATE TABLE sample_state (
  sample_id         INTEGER PRIMARY KEY,
  collector         TEXT,
  sample_number     TEXT,
  date_start        TEXT,
  kind              TEXT,
  date_end          TEXT,
  specimen_count    TEXT,
  observation       TEXT,
  location          TEXT,
  location_source   TEXT,
  geoprivacy        TEXT,
  taxon_geoprivacy  TEXT,
  country           TEXT,
  state_province    TEXT,
  county            TEXT,
  locality          TEXT,
  protocol          TEXT,
  sampling_effort   TEXT,
  method            TEXT,
  trap_count        TEXT,
  host              TEXT,
  atlas             TEXT,
  atlas_assigned_by TEXT,
  co_collectors     TEXT,
  hold              TEXT,
  waivers           TEXT
);
COMMENT ON TABLE sample_state IS 'What the sample change log last said about each sample, one row per sample: the snapshot the passes in src/sample-change.ts compare the store against to find what changed. It is derived from the store (SAMPLE_STATE_SQL) and is never an input to promotion, so it can be rebuilt from the store, at the cost of the changes made since it was last written. There is no foreign key to sample: a row has to outlive a deleted sample until a full pass drops it, and a foreign key would refuse to let the sample go first. Every column but the key is text, because the log''s vocabulary is strings and a difference is string inequality. NULL means the log has never stated that field for the sample, which is how a field added later is filled without an entry in the log; the code that fills a column writes an empty string for a value that is empty.';
COMMENT ON COLUMN sample_state.sample_id IS 'The sample''s entity_id. Not a foreign key; see the table.';
COMMENT ON COLUMN sample_state.collector IS 'The primary collector as the person overlay names them (name:<display name>, or inat:<user id> where two people share a name): the first part of the reference the log files each entry under. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.sample_number IS 'The sample number, free text: the second part of the reference. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.date_start IS 'The date collecting started, as an ISO date: the third part of the reference. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.kind IS 'The sample''s kind. It is kept so the snapshot reads as it always has, but no pass logs a change to it. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.date_end IS 'The date collecting ended, as an ISO date. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.specimen_count IS 'The number of specimens, as written in decimal. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.observation IS 'The id of the iNaturalist observation the sample is linked to, as text; an empty string where there is none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.location IS 'The true coordinates as latitude,longitude, followed by the uncertainty in metres where there is one (for example 44.5,-123.2 ±30 m); an empty string where the sample has none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.location_source IS 'Where the coordinates came from (sample_location.source); an empty string where there are none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.geoprivacy IS 'The observation''s geoprivacy setting; an empty string where there is none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.taxon_geoprivacy IS 'The geoprivacy that iNaturalist applies because of the observed taxon; an empty string where there is none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.country IS 'The country of the locality; an empty string where there is none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.state_province IS 'The state or province of the locality; an empty string where there is none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.county IS 'The county of the locality; an empty string where there is none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.locality IS 'The locality text; an empty string where there is none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.protocol IS 'The collecting protocol; an empty string where there is none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.sampling_effort IS 'The sampling effort as recorded; an empty string where there is none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.method IS 'The code of the collecting method (sample_method.method_code); an empty string where there is none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.trap_count IS 'The number of traps, as written in decimal; an empty string where there is none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.host IS 'The host plant: the iNaturalist taxon id and the name as observed, separated by a space, or either alone; an empty string where there is none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.atlas IS 'The code of the atlas the sample is assigned to, none where it was deliberately assigned to no atlas, or an empty string where it has no assignment. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.atlas_assigned_by IS 'Who assigned the atlas, named as the person overlay names a person; an empty string where nobody is recorded. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.co_collectors IS 'The collectors after the first, in recordedBy order, each named as the person overlay names a person and separated by semicolons; ? stands for one the store does not know. An empty string where there are none. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.hold IS 'The reason staff are holding the sample back from printing; an empty string where it is not held. NULL until the log has stated it.';
COMMENT ON COLUMN sample_state.waivers IS 'The quality-control rules staff have waived for the sample, each as the rule name and its reason in brackets (with lapsed where the waiver is no longer in force), separated by semicolons; an empty string where there are none. NULL until the log has stated it.';
