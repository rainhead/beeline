-- Migration for schema/040_determinations.sql (beeline-f4qy): the table that keeps the
-- determinations the Ecdysis loader deletes as duplicates, and two table comments
-- that said a determination was never deleted and had one Ecdysis row.

-- Determinations Beeline deleted because they were the same Ecdysis
-- identification recorded twice (beeline-f4qy). Before the loader linked an
-- archive's history row to the occurrence's own copy of the same identification
-- (PR #476), a load could record both, as two determinations on one specimen.
-- (Counted on the nightly copy of 2026-12-01, production held 520 such pairs.)
-- The loader (src/load-ecdysis.ts) finds a pair by the bug's signature, keeps the
-- occurrence's copy, moves the history row's recordID onto it, and deletes the
-- other determination after the load's transaction committed, because DuckDB will not delete a row in the transaction
-- that removed the rows referencing it. This table holds every column of the
-- deleted row, so nothing it said is lost. It has no foreign keys: the row it
-- describes is gone.
CREATE TABLE determination_merged (
  removed_id              INTEGER PRIMARY KEY,
  kept_id                 INTEGER NOT NULL,
  record_id               TEXT NOT NULL,
  specimen_id             INTEGER NOT NULL,
  animal_id               INTEGER NOT NULL,
  qualifier               TEXT CHECK (qualifier IN ('cf.', 'aff.', 'nr.')),
  verbatim_identification TEXT,
  sex                     TEXT CHECK (sex IN ('female', 'male', 'gynandromorph')),
  caste                   TEXT CHECK (caste IN ('gyne', 'worker', 'drone')),
  determiner_id           INTEGER,
  determiner_name         TEXT,
  is_expert               BOOLEAN NOT NULL,
  channel                 TEXT NOT NULL CHECK (channel IN ('in_app', 'ecdysis_import', 'legacy_import', 'worksheet_import')),
  determined_on           DATE,
  determined_on_precision TEXT CHECK (determined_on_precision IN ('month', 'year')),
  recorded_at             TIMESTAMPTZ NOT NULL,
  notes                   TEXT,
  merged_at               TIMESTAMPTZ NOT NULL
);
COMMENT ON TABLE determination_merged IS 'A determination Beeline deleted because it was the same Ecdysis identification as another determination on the specimen, recorded twice (beeline-f4qy). The row of the deleted determination is kept here in full, beside the determination that stays and the Ecdysis recordID that moved onto it. While a row here names a determination that still exists, the loader has not finished: it deletes the determination once nothing references it, and never adopts it in the meantime. The columns from specimen_id to notes are the deleted row''s, with the meaning they have in determination.';
COMMENT ON COLUMN determination_merged.removed_id IS 'The entity id the deleted determination had. Not a foreign key, since the row is gone or about to be.';
COMMENT ON COLUMN determination_merged.kept_id IS 'The determination that stays, which the removed one''s Ecdysis recordID now points at.';
COMMENT ON COLUMN determination_merged.record_id IS 'The Ecdysis identification recordID (ecdysis_identification.record_id) that pointed at the removed determination and now points at the kept one.';
COMMENT ON COLUMN determination_merged.merged_at IS 'When the loader found the pair and moved the recordID.';

COMMENT ON TABLE determination IS 'A person asserting a taxon (and sex/caste) for a specimen. Append-only events: a correction is a newer event, never an edit. The one exception is a determination the Ecdysis loader deleted because it was the same Ecdysis identification recorded twice; determination_merged keeps the row it deleted (beeline-f4qy). The volunteer draft/commit boundary lives in the app — only deliberate assertions become rows.';
COMMENT ON TABLE ecdysis_identification IS 'Provenance and idempotence for determinations imported from Ecdysis: the Symbiota identification recordID each one came from. A row here means that identification is already recorded, whatever export it next arrives in. A determination may have several rows: an identification from the archive''s history that says what the occurrence''s own copy says is linked to the copy''s determination, and so is the second determination of a pair that determination_merged records (beeline-f4qy).';
