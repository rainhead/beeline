-- Migration for schema/156_views_specimen_stage.sql (beeline-mkvh): three new views, specimen_stage,
-- sample_specimen_stage_part and sample_specimen_stage, that say how many of a sample's specimens are at each stage. Nothing is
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

CREATE VIEW sample_specimen_stage_part AS
WITH request AS (
  -- sample_labels_waiting's request: at most one open or printing request per sample.
  SELECT sample_id, min(count_seen) AS req_from, max(through_place) AS req_through
  FROM additional_specimen_request_state
  WHERE state IN ('open', 'printing')
  GROUP BY sample_id
),
facts AS (
  SELECT sample_id,
         CAST(sum(expert) AS INTEGER) AS expert,
         CAST(sum(volunteer) AS INTEGER) AS volunteer,
         CAST(sum(printed) AS INTEGER) AS printed,
         CAST(sum(waiting) AS INTEGER) AS waiting,
         CAST(sum(run_all) AS INTEGER) AS run_all,
         CAST(sum(run_in_waiting) AS INTEGER) AS run_in_waiting,
         CAST(sum(run_declared) AS INTEGER) AS run_declared,
         CAST(sum(paper_declared) AS INTEGER) AS paper_declared
  FROM (
    -- Every sample has a row.
    SELECT entity_id AS sample_id, 0 AS expert, 0 AS volunteer, 0 AS printed, 0 AS waiting,
           0 AS run_all, 0 AS run_in_waiting, 0 AS run_declared, 0 AS paper_declared
    FROM sample
    UNION ALL
    SELECT sample_id,
           count(*) FILTER (WHERE stage = 'expert'), count(*) FILTER (WHERE stage = 'volunteer'), count(*) FILTER (WHERE stage = 'printed'),
           0, 0, 0, 0, 0
    FROM specimen_stage
    GROUP BY sample_id
    UNION ALL
    SELECT sample_id, 0, 0, 0, waiting, 0, 0, 0, 0
    FROM sample_labels_waiting
    UNION ALL
    -- Specimens in a live run that has not printed and have no label on paper (a reprint of one that does is not
    -- waiting): all of them, those among the places waiting counts, and those among the declared places.
    SELECT sp.sample_id, 0, 0, 0, 0,
           count(*),
           count(*) FILTER (WHERE (sp.specimen_number <= CASE WHEN u.sample_id IS NULL THEN s.specimen_count ELSE 0 END
                                   AND NOT (sp.specimen_number > coalesce(rq.req_from, 0) AND sp.specimen_number <= coalesce(rq.req_through, 0)))
                                  OR (sp.specimen_number > coalesce(rq.req_from, 0) AND sp.specimen_number <= coalesce(rq.req_through, 0))),
           count(*) FILTER (WHERE sp.specimen_number <= s.specimen_count
                              AND NOT (sp.specimen_number > coalesce(rq.req_from, 0) AND sp.specimen_number <= coalesce(rq.req_through, 0))),
           0
    FROM (
      SELECT DISTINCT pl.specimen_id
      FROM printed_label pl
      JOIN print_run r ON r.entity_id = pl.print_run_id AND r.printed_at IS NULL AND r.canceled_at IS NULL
      WHERE NOT EXISTS (SELECT 1 FROM specimen_on_paper o WHERE o.specimen_id = pl.specimen_id)
    ) x
    JOIN specimen sp ON sp.entity_id = x.specimen_id
    JOIN sample s ON s.entity_id = sp.sample_id
    LEFT JOIN settled_unreleased_sample u ON u.sample_id = s.entity_id
    LEFT JOIN request rq ON rq.sample_id = s.entity_id
    GROUP BY sp.sample_id
    UNION ALL
    -- Specimens on paper among the declared places (for never_printed).
    SELECT o.sample_id, 0, 0, 0, 0, 0, 0, 0, count(*)
    FROM specimen_on_paper o
    JOIN sample s ON s.entity_id = o.sample_id
    LEFT JOIN request rq ON rq.sample_id = o.sample_id
    WHERE o.specimen_number <= s.specimen_count
      AND NOT (o.specimen_number > coalesce(rq.req_from, 0) AND o.specimen_number <= coalesce(rq.req_through, 0))
    GROUP BY o.sample_id
  ) parts
  GROUP BY sample_id
)
SELECT f.sample_id,
       f.expert,
       f.volunteer,
       f.printed,
       -- Every specimen in a run that has not printed: ready whatever a flag says.
       f.run_all AS run_ready,
       -- The waiting places no run holds yet, of a sample not awaiting its place: they print (ready) where the sample
       -- can print, and otherwise are held back. Which it is depends on blocking_sample alone, and on a sample with
       -- a count above 0 (count_positive), so that is all the second view adds.
       CAST(CASE WHEN ap.sample_id IS NULL THEN f.waiting - f.run_in_waiting ELSE 0 END AS INTEGER) AS unrun,
       CAST(CASE WHEN ap.sample_id IS NOT NULL THEN f.waiting - f.run_in_waiting ELSE 0 END AS INTEGER) AS awaiting_place,
       CAST(CASE WHEN u.sample_id IS NOT NULL
                 THEN s.specimen_count
                        - greatest(least(s.specimen_count, coalesce(rq.req_through, 0)) - least(s.specimen_count, coalesce(rq.req_from, 0)), 0)
                        - f.paper_declared - f.run_declared
                 ELSE 0 END AS INTEGER) AS never_printed,
       s.specimen_count > 0 AS count_positive
FROM facts f
JOIN sample s ON s.entity_id = f.sample_id
LEFT JOIN settled_unreleased_sample u ON u.sample_id = f.sample_id
LEFT JOIN request rq ON rq.sample_id = f.sample_id
LEFT JOIN sample_awaiting_place ap ON ap.sample_id = f.sample_id;
COMMENT ON VIEW sample_specimen_stage_part IS 'Everything sample_specimen_stage says except which waiting places a blocking flag holds back (beeline-8jj2.4): one row per sample with expert, volunteer, printed, awaiting_place and never_printed as that view counts them, run_ready (every specimen in a run not yet printed), unrun (the waiting places no run holds yet, of a sample not awaiting its place) and count_positive (the sample''s count is above 0). A sample that can print has ready = run_ready + unrun and held_back = 0; one a blocking flag holds, or whose count is 0, has ready = run_ready and held_back = unrun. The view exists because blocking_sample costs about 300 ms however few samples are asked for (beeline-vwbd), and a listing page already reads each of its samples'' flags: it reads this view for its samples and applies the rule itself, and test/specimen-stage.test.ts holds the page''s read equal to sample_specimen_stage.';

CREATE VIEW sample_specimen_stage AS
SELECT p.sample_id,
       p.expert,
       p.volunteer,
       p.printed,
       CAST(p.run_ready + CASE WHEN p.count_positive AND b.sample_id IS NULL THEN p.unrun ELSE 0 END AS INTEGER) AS ready,
       p.awaiting_place,
       CAST(CASE WHEN p.count_positive AND b.sample_id IS NULL THEN 0 ELSE p.unrun END AS INTEGER) AS held_back,
       p.never_printed
FROM sample_specimen_stage_part p
LEFT JOIN blocking_sample b ON b.sample_id = p.sample_id;
COMMENT ON VIEW sample_specimen_stage IS 'One row per sample: how many of its specimens are at each stage, each counted once, zeros where none (beeline-mkvh). expert, volunteer and printed count specimens with a label on paper (specimen_stage). ready, awaiting_place, held_back and never_printed count places with no label on paper. ready is every specimen in a run not yet printed, whatever a flag, the season or a lowered count says since, plus the waiting places no run holds yet where the sample can print; awaiting_place is those places of a released settled sample the nightly has not placed (it wins over held_back); held_back is those places where a blocking flag holds the sample (a waived flag does not) or its count is 0; never_printed is a settled sample staff have not released, or whose release they withdrew: its declared places with no label on paper and none in a run not yet printed. They say where each specimen is now, not where it goes next: a release, a flag or the season settling moves places between them. Their sum is sample_specimen_total plus the places of an open request for additional specimens (less any a raised count already counts), plus individuated specimens numbered above the count that no request made.';
