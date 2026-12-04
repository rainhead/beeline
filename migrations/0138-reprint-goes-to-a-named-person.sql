-- Migration for schema/035 and schema/155 (beeline-k039): a reprint goes to
-- the collector or to a person the admin who marks it names.
--
-- reprint_request gains send_to_person_id, a plain person id with no foreign
-- key, NULL meaning the sample's primary collector, and printed_label gains
-- reprint_request_id, the request a label answered. Every request and label
-- already stored reads as going to the collector, which is what it did. Both
-- are nullable with no default and no CHECK, so DuckDB has nothing to refuse
-- (it also accepted ADD COLUMN ... NOT NULL DEFAULT on a table with rows,
-- tried 2026-12-04, but refuses a CHECK on an added column).
--
-- The three views over reprint_request are restated whole (pending_reprint
-- gains send_to_person_id, and the other two are SELECT p.*, which a view does
-- not re-expand by itself), as is sample_label_in_progress, which gains the
-- counts of labels going to the collector. printed_label_recipient is new.

ALTER TABLE reprint_request ADD COLUMN send_to_person_id INTEGER;
ALTER TABLE printed_label ADD COLUMN reprint_request_id INTEGER;

CREATE OR REPLACE VIEW pending_reprint AS
SELECT q.entity_id AS reprint_request_id, q.specimen_id, sp.sample_id,
       q.requested_by, q.requested_at, q.reason, q.note, q.send_to_person_id
FROM reprint_request q
JOIN specimen sp ON sp.entity_id = q.specimen_id
WHERE q.withdrawn_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM printed_label pl
    JOIN print_run r ON r.entity_id = pl.print_run_id
    WHERE pl.specimen_id = q.specimen_id
      AND r.canceled_at IS NULL
      AND r.prepared_at >= q.requested_at);
COMMENT ON VIEW pending_reprint IS 'Reprint requests waiting for a run: neither withdrawn nor taken by an uncanceled print run prepared since. Includes those a flag is holding back; printable_reprint is what a run takes. send_to_person_id says who the reprint goes to (reprint_request.send_to_person_id), NULL for the collector.';

CREATE OR REPLACE VIEW printable_reprint AS
SELECT p.*
FROM pending_reprint p
JOIN specimen sp ON sp.entity_id = p.specimen_id
WHERE sp.field_number IS NOT NULL
  AND NOT EXISTS (
  SELECT 1 FROM sample_qc_finding f
  JOIN qc_rule_unwaivable u ON u.name = f.rule_name
  WHERE f.sample_id = p.sample_id);
COMMENT ON VIEW printable_reprint IS 'The pending reprints a print run can take: those of a specimen with a field number whose sample has no finding from qc_rule_unwaivable (a staff hold, a missing required field, an obscured point without a true one). The rest wait in pending_reprint.';

CREATE OR REPLACE VIEW print_scope_reprint AS
SELECT p.*
FROM printable_reprint p
LEFT JOIN sample_atlas sa ON sa.sample_id = p.sample_id
LEFT JOIN atlas_printing ap ON ap.atlas_id = sa.atlas_id
WHERE ap.atlas_id IS NULL;
COMMENT ON VIEW print_scope_reprint IS 'The printable reprints an unscoped print run takes: those of samples filed under an atlas that does not print its own labels, or under none. A run scoped to one atlas reads printable_reprint joined to sample_atlas instead.';

-- A label that goes to someone other than the sample's collector (the design
-- is in docs/architecture/printing.md, Reprints): a reprint whose request
-- named a person to send it to, when that person is not the sample's
-- primary collector. Someone who sends a reprint of their own sample to
-- themselves is its collector and gets no row. The one definition, read by
-- the sheet layout, the address file, the front page and the pages that
-- name a label's recipient; a label with no row goes to the collector,
-- which is every first print and every label printed before requests named
-- a recipient. A person who is any one of the sample's primary collectors
-- counts as the collector; the join below is an anti-join on the person (not
-- NOT EXISTS, which DuckDB fails to plan inside this view), so a sample with
-- two primary collectors still gives a label at most one row.
CREATE OR REPLACE VIEW printed_label_recipient AS
SELECT pl.print_run_id, pl.specimen_id, q.entity_id AS reprint_request_id, q.send_to_person_id AS recipient_person_id
FROM printed_label pl
JOIN reprint_request q ON q.entity_id = pl.reprint_request_id
JOIN specimen sp ON sp.entity_id = pl.specimen_id
LEFT JOIN sample_primary_collector pc ON pc.sample_id = sp.sample_id AND pc.person_id = q.send_to_person_id
WHERE q.send_to_person_id IS NOT NULL
  AND pc.person_id IS NULL;
COMMENT ON VIEW printed_label_recipient IS 'The labels that go to someone other than their sample''s collector: those that answered a reprint request naming a person (send_to_person_id) who is not the sample''s primary collector. recipient_person_id is that person. Every other label, including every first print, goes to the collector and has no row.';

CREATE OR REPLACE VIEW sample_label_in_progress AS
SELECT sp.sample_id,
       CAST(count(*) FILTER (WHERE r.printed_at IS NULL)     AS INTEGER) AS printing_count,
       CAST(count(*) FILTER (WHERE r.printed_at IS NOT NULL) AS INTEGER) AS printed_count,
       max(r.printed_at) AS printed_at,
       CAST(count(*) FILTER (WHERE r.printed_at IS NULL     AND lr.specimen_id IS NULL) AS INTEGER) AS collector_printing_count,
       CAST(count(*) FILTER (WHERE r.printed_at IS NOT NULL AND lr.specimen_id IS NULL) AS INTEGER) AS collector_printed_count,
       max(r.printed_at) FILTER (WHERE lr.specimen_id IS NULL) AS collector_printed_at
FROM printed_label pl
JOIN print_run r ON r.entity_id = pl.print_run_id
JOIN specimen sp ON sp.entity_id = pl.specimen_id
LEFT JOIN printed_label_recipient lr ON lr.print_run_id = pl.print_run_id AND lr.specimen_id = pl.specimen_id
WHERE r.canceled_at IS NULL AND r.mailed_at IS NULL
GROUP BY sp.sample_id;
COMMENT ON VIEW sample_label_in_progress IS 'Per sample with labels in a live, unmailed print run: how many are still being printed and how many are printed but not yet mailed, whoever they go to. The guards that refuse or skip a write to a sample while its labels are about to print read this. The collector_ columns count only the labels going to the sample''s collector (a label going to someone else is in printed_label_recipient), and are what the collector''s front page reads, since an envelope to the collector is coming only for those.';

COMMENT ON COLUMN printed_label.reprint_request_id IS 'The reprint_request this label answered, which says who it was meant for (printed_label_recipient, schema/155); NULL for a first print and for a reprint made before requests named a recipient, both of which go to the sample''s collector. A plain INTEGER, not a foreign key.';
COMMENT ON COLUMN reprint_request.send_to_person_id IS 'The person entity_id the reprinted label goes to, or NULL for the sample''s primary collector. The admin who marks the reprint chooses: the collector, themselves, or another person (a lead who asked a colleague to mark it). A person who is the sample''s primary collector is the collector all the same (printed_label_recipient). Not a foreign key.';
