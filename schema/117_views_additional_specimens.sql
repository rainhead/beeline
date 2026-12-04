-- Additional specimens (beeline-3vs.10; the tables are schema/035). After
-- individuated_specimen, which sample_specimen_total reads, and before the
-- QC rules (schema/120) and pending_print_sample (schema/150), which read
-- these.

-- The specimens a request made: a live (uncanceled) run's
-- additional_specimen_label rows. Read off that table and not off a
-- specimen's latest label, so a reprint of a label a request made, which is a
-- later label in another run with no row there, leaves the specimen one the
-- request made. qc_rule_count_below_printed and the specimen count's floor
-- (setSpecimenCount) leave these out: they are not declared specimens, and
-- the declared count may sit below them.
CREATE VIEW specimen_from_request AS
SELECT l.specimen_id, sp.sample_id, sp.specimen_number, l.request_id, l.print_run_id
FROM additional_specimen_label l
JOIN print_run r ON r.entity_id = l.print_run_id
JOIN specimen sp ON sp.entity_id = l.specimen_id
WHERE r.canceled_at IS NULL;
COMMENT ON VIEW specimen_from_request IS 'Specimens an additional-specimens request made: a live (uncanceled) print run made their first label for the request. A reprint of one does not change that. Not counted as declared specimens by qc_rule_count_below_printed or the specimen count''s floor.';

-- Each request's state, derived and never written:
--   withdrawn  taken back (or changed, which withdraws it and asks again);
--   printing   a live run made its specimens and has not printed;
--   printed    that run has printed;
--   covered    the declared count rose to the request's place before any run
--              took it, so the declared labels are its labels (Peter,
--              2026-12-03);
--   open       waiting for the next print run.
-- A canceled run makes its request open again by itself. A covered request
-- whose count is lowered again is open again too.
CREATE VIEW additional_specimen_request_state AS
SELECT q.entity_id AS request_id, q.sample_id, q.quantity, q.count_seen,
       q.count_seen + q.quantity AS through_place,
       q.requested_by, q.requested_at, q.note, q.replaces_id, q.withdrawn_by, q.withdrawn_at,
       a.print_run_id,
       CASE WHEN q.withdrawn_at IS NOT NULL THEN 'withdrawn'
            WHEN a.request_id IS NOT NULL AND a.printed THEN 'printed'
            WHEN a.request_id IS NOT NULL THEN 'printing'
            WHEN s.specimen_count >= q.count_seen + q.quantity THEN 'covered'
            ELSE 'open' END AS state
FROM additional_specimen_request q
JOIN sample s ON s.entity_id = q.sample_id
LEFT JOIN (
  SELECT f.request_id, max(f.print_run_id) AS print_run_id, bool_and(r.printed_at IS NOT NULL) AS printed
  FROM specimen_from_request f
  JOIN print_run r ON r.entity_id = f.print_run_id
  GROUP BY f.request_id
) a ON a.request_id = q.entity_id;
COMMENT ON VIEW additional_specimen_request_state IS 'Every additional-specimens request with the place it asks for labels through (count_seen + quantity) and its state: open (waiting for a print run), covered (the declared count rose to its place before a run took it), printing (a live run made its specimens), printed (that run printed), or withdrawn. print_run_id is the live run that answered it.';

-- A sample's number of specimens as people read it (Peter, 2026-12-03): the
-- declared count, or the highest place a specimen a request for additional
-- specimens made holds where that is higher, which is where an answered
-- request leaves it. The count is not raised to match: the declared count
-- stays what somebody declared. It reads specimen_from_request and not every
-- individuated specimen above the count, because the listings sort on it and
-- the wider question costs about 30 ms over every sample on production's
-- store against about 1 ms; an old record numbered past its count keeps
-- showing its declared count and its count_below_printed warning, and takes
-- no request (src/additional-specimens.ts) until the count is corrected.
CREATE VIEW sample_specimen_total AS
SELECT s.entity_id AS sample_id,
       CAST(greatest(s.specimen_count, coalesce(made.highest, 0)) AS INTEGER) AS specimen_total
FROM sample s
LEFT JOIN (
  SELECT sample_id, max(specimen_number) AS highest
  FROM specimen_from_request
  GROUP BY sample_id
) made ON made.sample_id = s.entity_id;
COMMENT ON VIEW sample_specimen_total IS 'Per sample, its number of specimens as pages show it: the larger of its declared specimen_count and the highest place a specimen made for a request for additional specimens holds (specimen_from_request). The declared count itself is not changed.';
