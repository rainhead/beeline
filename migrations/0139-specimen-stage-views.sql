-- Migration for schema/156_views_specimen_stage.sql (beeline-mkvh): two new views, specimen_stage and
-- sample_specimen_stage, that say how many of a sample's specimens are at each stage. Nothing is
-- changed or written; the explanation is in the schema file.

CREATE VIEW specimen_stage AS
SELECT o.specimen_id,
       o.sample_id,
       CASE WHEN EXISTS (SELECT 1 FROM determination d WHERE d.specimen_id = o.specimen_id AND d.is_expert) THEN 'expert'
            WHEN EXISTS (SELECT 1 FROM determination d WHERE d.specimen_id = o.specimen_id) THEN 'volunteer'
            ELSE 'printed'
       END AS stage
FROM specimen_on_paper o;
COMMENT ON VIEW specimen_stage IS 'One row per specimen whose label is on paper (specimen_on_paper), with the furthest stage it is at now: expert (any determination with is_expert, a collector''s own and a nomenclatural adjustment included), else volunteer (any other determination), else printed (none). A precedence among three stages, not progress: say where the specimen is now. A specimen not on paper has no row; its place is in sample_specimen_stage (beeline-mkvh).';

CREATE VIEW sample_specimen_stage AS
WITH on_paper AS (
  SELECT sample_id,
         count(*) FILTER (WHERE stage = 'expert') AS expert,
         count(*) FILTER (WHERE stage = 'volunteer') AS volunteer,
         count(*) FILTER (WHERE stage = 'printed') AS printed
  FROM specimen_stage
  GROUP BY sample_id
),
-- Specimens in a live run that has not printed and have no label on paper (a reprint of one that does is not waiting).
in_run AS (
  SELECT sp.sample_id, count(DISTINCT pl.specimen_id) AS n
  FROM printed_label pl
  JOIN print_run r ON r.entity_id = pl.print_run_id AND r.printed_at IS NULL AND r.canceled_at IS NULL
  JOIN specimen sp ON sp.entity_id = pl.specimen_id
  WHERE NOT EXISTS (SELECT 1 FROM specimen_on_paper o WHERE o.specimen_id = pl.specimen_id)
  GROUP BY sp.sample_id
),
-- sample_labels_waiting's request: at most one open or printing request per sample.
request AS (
  SELECT sample_id, min(count_seen) AS req_from, max(through_place) AS req_through
  FROM additional_specimen_request_state
  WHERE state IN ('open', 'printing')
  GROUP BY sample_id
),
-- The declared places of a settled unreleased sample, as sample_labels_waiting counts them, with no specimen on paper.
never AS (
  SELECT s.entity_id AS sample_id,
         s.specimen_count
           - greatest(least(s.specimen_count, coalesce(rq.req_through, 0)) - least(s.specimen_count, coalesce(rq.req_from, 0)), 0)
           - (SELECT count(*) FROM specimen_on_paper o
              WHERE o.sample_id = s.entity_id
                AND o.specimen_number <= s.specimen_count
                AND NOT (o.specimen_number > coalesce(rq.req_from, 0) AND o.specimen_number <= coalesce(rq.req_through, 0))) AS places
  FROM sample s
  JOIN settled_unreleased_sample u ON u.sample_id = s.entity_id
  LEFT JOIN request rq ON rq.sample_id = s.entity_id
),
split AS (
  SELECT s.entity_id AS sample_id,
         coalesce(w.waiting, 0) AS waiting,
         -- A printable sample (a count and no blocking flag) that is not awaiting its place has every waiting
         -- place either for the next run to take (pending_print_sample's) or already in a run; reading
         -- pending_print_sample here as well made the view cost twice the flags' query, so it is not read.
         -- Otherwise only what a run not yet printed holds is ready, never more than is waiting.
         CASE WHEN b.sample_id IS NULL AND ap.sample_id IS NULL AND s.specimen_count > 0 THEN coalesce(w.waiting, 0)
              ELSE least(coalesce(w.waiting, 0), coalesce(ir.n, 0))
         END AS ready,
         (ap.sample_id IS NOT NULL) AS awaits,
         (b.sample_id IS NOT NULL) AS blocked
  FROM sample s
  LEFT JOIN sample_labels_waiting w ON w.sample_id = s.entity_id
  LEFT JOIN in_run ir ON ir.sample_id = s.entity_id
  LEFT JOIN sample_awaiting_place ap ON ap.sample_id = s.entity_id
  LEFT JOIN blocking_sample b ON b.sample_id = s.entity_id
)
SELECT s.sample_id,
       CAST(coalesce(op.expert, 0) AS INTEGER) AS expert,
       CAST(coalesce(op.volunteer, 0) AS INTEGER) AS volunteer,
       CAST(coalesce(op.printed, 0) AS INTEGER) AS printed,
       CAST(s.ready AS INTEGER) AS ready,
       CAST(CASE WHEN s.awaits THEN s.waiting - s.ready ELSE 0 END AS INTEGER) AS awaiting_place,
       CAST(CASE WHEN s.blocked AND NOT s.awaits THEN s.waiting - s.ready ELSE 0 END AS INTEGER) AS held_back,
       CAST(coalesce(n.places, 0) AS INTEGER) AS never_printed
FROM split s
LEFT JOIN on_paper op ON op.sample_id = s.sample_id
LEFT JOIN never n ON n.sample_id = s.sample_id;
COMMENT ON VIEW sample_specimen_stage IS 'One row per sample: how many of its specimens are at each stage, each counted once, zeros where none (beeline-mkvh). expert, volunteer and printed count specimens with a label on paper (specimen_stage). ready, awaiting_place, held_back and never_printed count places with no label on paper: ready is what the next print run takes plus specimens in a run not yet printed (never more than the sample is waiting for, sample_labels_waiting); awaiting_place is a released settled sample the nightly has not placed; held_back is the rest of the waiting labels where a blocking flag holds the sample (a waived flag does not); never_printed is a settled sample staff have not released, its declared places no label is on paper for. They say where each specimen is now, not where it goes next: a release, a flag or the season settling moves places between them. Their sum is sample_specimen_total plus the places of an open request for additional specimens, plus specimens numbered above the count that no request made.';
