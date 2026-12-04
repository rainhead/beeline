-- Migration for schema/035_print_runs.sql, schema/117_views_additional_specimens.sql,
-- schema/120_views_qc_rules.sql, schema/150_view_pending_print_sample.sql and
-- schema/155_views_print_run.sql (beeline-3vs.10): requests for labels for
-- additional specimens of a trap sample, and the specimens a run made for
-- them. The two tables are new and empty; the views that count labels to
-- print and waiting take the requests in, and count_below_printed leaves out
-- the specimens a request made. Nothing is backfilled: counts staff raised
-- since #399 stay as they are.

CREATE TABLE additional_specimen_request (
  entity_id    INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  sample_id    INTEGER NOT NULL REFERENCES sample(entity_id),
  quantity     INTEGER NOT NULL CHECK (quantity >= 1),
  count_seen   INTEGER NOT NULL CHECK (count_seen >= 1),
  requested_by INTEGER NOT NULL REFERENCES person(entity_id),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  note         TEXT,
  replaces_id  INTEGER,
  withdrawn_by INTEGER,
  withdrawn_at TIMESTAMPTZ,
  CHECK (count_seen + quantity <= 999999),
  CHECK ((withdrawn_by IS NULL) = (withdrawn_at IS NULL)),
  CHECK (withdrawn_at IS NULL OR withdrawn_at >= requested_at)
);
COMMENT ON TABLE additional_specimen_request IS 'A request for labels for additional specimens of a trap sample (CONTEXT.md, Additional specimens; beeline-3vs.10): bees found after the sample was counted, labelled in the places above its declared count up to count_seen + quantity. Never changes sample.specimen_count. Its state (open, covered, printing, printed, withdrawn) is derived in additional_specimen_request_state.';
COMMENT ON COLUMN additional_specimen_request.quantity IS 'How many additional specimens need labels: 1 or more, with count_seen + quantity at most 999999, the most a specimen number can be.';
COMMENT ON COLUMN additional_specimen_request.count_seen IS 'The sample''s number of specimens when the request was made, as the page showed it: the larger of its declared specimen_count and the highest place a specimen holds (sample_specimen_total). The request asks for labels through place count_seen + quantity.';
COMMENT ON COLUMN additional_specimen_request.note IS 'Free text from whoever asked, for the printer and the sample''s page.';
COMMENT ON COLUMN additional_specimen_request.replaces_id IS 'The request this one changed, withdrawn in the same transaction, so the page can say "changed from 4 to 6". A plain INTEGER, not a foreign key.';
COMMENT ON COLUMN additional_specimen_request.withdrawn_by IS 'Who took the request back before a run took it. A person entity_id, not a foreign key, so the withdrawing UPDATE touches no index.';

-- Which specimens a print run made for a request (beeline-3vs.10), written by
-- the freeze beside printed_label. A satellite table rather than a column on
-- printed_label, because the question is about the specimen, not one label:
-- a reprint of a label a request made is a later label in another run, and
-- the specimen is still one the request made (specimen_from_request,
-- schema/117). Rows of a canceled run stay, as its labels do.
CREATE TABLE additional_specimen_label (
  request_id   INTEGER NOT NULL REFERENCES additional_specimen_request(entity_id),
  print_run_id INTEGER NOT NULL REFERENCES print_run(entity_id),
  specimen_id  INTEGER NOT NULL REFERENCES specimen(entity_id),
  PRIMARY KEY (print_run_id, specimen_id)
);
COMMENT ON TABLE additional_specimen_label IS 'One label a print run made for an additional-specimens request: the run, the specimen and the request it answered. A request is answered while an uncanceled run holds such a row; a canceled run''s rows stay as history and answer nothing.';

CREATE OR REPLACE VIEW specimen_from_request AS
SELECT l.specimen_id, sp.sample_id, sp.specimen_number, l.request_id, l.print_run_id
FROM additional_specimen_label l
JOIN print_run r ON r.entity_id = l.print_run_id
JOIN specimen sp ON sp.entity_id = l.specimen_id
WHERE r.canceled_at IS NULL;
COMMENT ON VIEW specimen_from_request IS 'Specimens an additional-specimens request made: a live (uncanceled) print run made their first label for the request. A reprint of one does not change that. Not counted as declared specimens by qc_rule_count_below_printed or the specimen count''s floor.';

CREATE OR REPLACE VIEW additional_specimen_request_state AS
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

CREATE OR REPLACE VIEW sample_specimen_total AS
SELECT s.entity_id AS sample_id,
       CAST(greatest(s.specimen_count, coalesce(above.highest, 0)) AS INTEGER) AS specimen_total
FROM sample s
LEFT JOIN (
  SELECT sp.sample_id, max(sp.specimen_number) AS highest
  FROM specimen sp
  JOIN sample h ON h.entity_id = sp.sample_id
  WHERE sp.specimen_number > h.specimen_count
    AND EXISTS (SELECT 1 FROM individuated_specimen i WHERE i.specimen_id = sp.entity_id)
  GROUP BY sp.sample_id
) above ON above.sample_id = s.entity_id;
COMMENT ON VIEW sample_specimen_total IS 'Per sample, its number of specimens as pages show it: the larger of its declared specimen_count and the highest place an individuated specimen holds (one a request for additional specimens made, or an old record numbered past its count). The declared count itself is not changed.';

CREATE OR REPLACE VIEW qc_rule_count_below_printed AS
SELECT s.entity_id AS sample_id,
       CAST(NULL AS INTEGER) AS specimen_id,
       'count_below_printed' AS rule_name,
       concat(printed.n, ' specimens printed but count is ', s.specimen_count) AS details
FROM sample s
JOIN (
  SELECT i.sample_id, count(*) AS n
  FROM individuated_specimen i
  WHERE NOT EXISTS (SELECT 1 FROM specimen_from_request r WHERE r.specimen_id = i.specimen_id)
  GROUP BY i.sample_id
) printed ON printed.sample_id = s.entity_id
WHERE printed.n > s.specimen_count;
COMMENT ON VIEW qc_rule_count_below_printed IS 'A sample whose declared specimen count is below the number of its specimens that hold a place (individuated_specimen), leaving out those a request for additional specimens made. A warning: the count was lowered after labels were frozen.';

CREATE OR REPLACE VIEW pending_print_sample AS
WITH scope AS (
  SELECT s.entity_id AS sample_id, s.specimen_count,
         -- The declared places print in an active season, or once released.
         CASE WHEN st.sample_id IS NULL THEN s.specimen_count ELSE 0 END AS declared_through,
         -- The places above the count an open request asks for (none: the count).
         greatest(coalesce(rq.through_place, 0), s.specimen_count) AS additional_through
  FROM printable_sample p
  JOIN sample s ON s.entity_id = p.sample_id
  LEFT JOIN settled_unreleased_sample st ON st.sample_id = s.entity_id
  LEFT JOIN (
    SELECT sample_id, max(through_place) AS through_place
    FROM additional_specimen_request_state
    WHERE state = 'open'
    GROUP BY sample_id
  ) rq ON rq.sample_id = s.entity_id
  WHERE (st.sample_id IS NULL OR rq.sample_id IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM sample_awaiting_place w WHERE w.sample_id = s.entity_id)
),
held AS (
  SELECT i.sample_id,
         count(*) FILTER (WHERE i.specimen_number <= sc.declared_through) AS declared,
         count(*) FILTER (WHERE i.specimen_number > sc.specimen_count
                            AND i.specimen_number <= sc.additional_through) AS additional
  FROM individuated_specimen i
  JOIN scope sc ON sc.sample_id = i.sample_id
  GROUP BY i.sample_id
),
counted AS (
  SELECT sc.sample_id,
         sc.declared_through - coalesce(h.declared, 0) AS declared,
         sc.additional_through - sc.specimen_count - coalesce(h.additional, 0) AS additional
  FROM scope sc
  LEFT JOIN held h ON h.sample_id = sc.sample_id
)
-- CAST because count() is 64-bit: the app reads these as plain numbers.
SELECT sample_id,
       CAST(declared + additional AS INTEGER) AS pending_count,
       CAST(additional AS INTEGER) AS additional_count
FROM counted
WHERE declared + additional > 0;
COMMENT ON VIEW pending_print_sample IS 'Printable samples with labels still to print, and how many (pending_count): the places 1..specimen_count no individuated specimen holds, in an active season or once a settled one is released and placed, plus the places above the count up to an open additional-specimens request''s place (additional_count of them), in any season. What the freeze takes and the Prepare screen counts.';

CREATE OR REPLACE VIEW print_scope_sample AS
SELECT p.sample_id, p.pending_count, p.additional_count
FROM pending_print_sample p
LEFT JOIN sample_atlas sa ON sa.sample_id = p.sample_id
LEFT JOIN atlas_printing ap ON ap.atlas_id = sa.atlas_id
WHERE ap.atlas_id IS NULL;
COMMENT ON VIEW print_scope_sample IS 'The pending samples an unscoped print run freezes: those filed under an atlas that does not print its own labels (absent from atlas_printing), or under no atlas at all. A run scoped to one atlas reads pending_print_sample joined to sample_atlas instead.';

CREATE OR REPLACE VIEW sample_labels_waiting AS
WITH base AS (
  SELECT s.entity_id AS sample_id, s.specimen_count,
         CASE WHEN st.sample_id IS NULL THEN s.specimen_count ELSE 0 END AS declared_through,
         greatest(coalesce(rq.through_place, 0), s.specimen_count) AS additional_through
  FROM sample s
  LEFT JOIN settled_unreleased_sample st ON st.sample_id = s.entity_id
  LEFT JOIN (
    SELECT sample_id, max(through_place) AS through_place
    FROM additional_specimen_request_state
    WHERE state IN ('open', 'printing')
    GROUP BY sample_id
  ) rq ON rq.sample_id = s.entity_id
  WHERE st.sample_id IS NULL OR rq.sample_id IS NOT NULL
),
paper AS (
  SELECT o.sample_id,
         count(*) FILTER (WHERE o.specimen_number <= b.declared_through) AS declared,
         count(*) FILTER (WHERE o.specimen_number > b.specimen_count
                            AND o.specimen_number <= b.additional_through) AS additional
  FROM specimen_on_paper o
  JOIN base b ON b.sample_id = o.sample_id
  GROUP BY o.sample_id
),
counted AS (
  SELECT b.sample_id,
         b.declared_through - coalesce(p.declared, 0)
           + b.additional_through - b.specimen_count - coalesce(p.additional, 0) AS waiting
  FROM base b
  LEFT JOIN paper p ON p.sample_id = b.sample_id
)
SELECT sample_id, CAST(waiting AS INTEGER) AS waiting
FROM counted
WHERE waiting > 0;
COMMENT ON VIEW sample_labels_waiting IS 'Samples with specimens whose labels are not on paper yet, and how many: the declared ones in an active season or a settled one staff have released for printing, and in any season the additional specimens of a request that is open or in a run that has not printed. Printable or held back by a flag, and including specimens in a run that has not printed. The listings'' "waiting on labels" filter (beeline-3v33).';

