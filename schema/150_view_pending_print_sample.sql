-- Released settled samples still to be placed (beeline-3vs.7): see the
-- comment on the view. It sits first because pending_print_sample reads it.
CREATE VIEW sample_follows_point AS
SELECT s.entity_id AS sample_id
FROM sample s
WHERE EXISTS (SELECT 1 FROM sample_location_override o WHERE o.sample_id = s.entity_id)
   OR ((s.inat_observation_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM sample_entry e WHERE e.sample_id = s.entity_id))
       AND NOT EXISTS (SELECT 1 FROM printed_sample ps WHERE ps.sample_id = s.entity_id)
       AND NOT EXISTS (SELECT 1 FROM settled_unreleased_sample ss WHERE ss.sample_id = s.entity_id));
COMMENT ON VIEW sample_follows_point IS 'Samples whose county, state and country follow their point, as the nightly''s county stamp writes them (src/derive-area.ts, stampCounties): one whose point staff set (sample_location_override), printed or not, or one with an observation or entered in Beeline that has no label on paper and is in an active season or released from a settled one. The one definition of "follows its point": the stamp, the staff correction of the place and sample_awaiting_place all read it. A BC sample''s county alone follows its regional district by a second rule, sample_county_follows_district (schema/173), which the stamp reads beside this one.';

CREATE VIEW sample_awaiting_place AS
SELECT s.entity_id AS sample_id
FROM sample s
JOIN settled_sample st ON st.sample_id = s.entity_id
JOIN sample_print_release r ON r.sample_id = s.entity_id
JOIN sample_follows_point f ON f.sample_id = s.entity_id
LEFT JOIN (
  SELECT p.sample_id, p.stamped_at
  FROM sample_place_stamped p
  JOIN sample_location l ON l.sample_id = p.sample_id
  WHERE abs(p.latitude - l.latitude) <= 5e-5 AND abs(p.longitude - l.longitude) <= 5e-5
) looked ON looked.sample_id = s.entity_id AND looked.stamped_at >= r.released_at
WHERE looked.sample_id IS NULL;
COMMENT ON VIEW sample_awaiting_place IS 'Settled samples staff have released for printing whose county, state and country follow their point (sample_follows_point: an observation, an entry in Beeline or a staff point, and no label on paper unless staff set the point) and which the nightly''s county stamp has not looked at since the release, at the sample''s present point (sample_place_stamped, schema/038): they wait here, and are not pending, so no label carries a place typed before the point was read. A released sample that does not follow its point (old records) is never here. A sample with no point is here too, since it cannot print anyway.';

-- What is waiting on labels: printable, and not yet frozen into a print
-- run. Specimens are individuated by printing — a run's freeze creates the
-- specimen rows for what it takes (schema/035) — so a sample with fewer
-- individuated specimens (schema/117: a canceled run's do not count) than
-- its working count has that many labels still to come, and a sample a
-- prepared run holds is not pending even though nothing is on paper yet,
-- which is what stops a second run taking it. The same count read from the
-- other direction is qc_rule_count_below_printed. Rows appear here
-- when samples arrive unprinted — minted from iNaturalist, in-app trap entry
-- — or when a count is raised above what was already frozen; the legacy
-- import writes one specimen per historical row, so it contributes none.
-- Membership follows printable_sample, so the waiver clause and any
-- later rule reach this view without the app knowing. A
-- run with no atlas freezes the subset print_scope_sample names (schema/155).
-- A settled sample (schema/102) is pending only once staff have released it
-- (sample_print_release, schema/102; Peter, 2026-11-19): trap bottles are
-- pinned years after they were collected, so a sample staff entered, or whose
-- count they set, prints whatever its season. One minted late from an old
-- observation, or whose count only iNaturalist gave, stays out, as every
-- settled sample did from 2026-10-14 (Peter), because nobody pins those. And
-- a released one that follows its point for its county, state and country is
-- not pending until the nightly's county stamp has placed it
-- (sample_awaiting_place, above): a label made before would carry what was
-- typed, and a printed label is permanent.
--
-- The count is the freeze's definition, not the difference of two totals
-- (beeline-ni5m.13): the freeze fills every open place in 1..count, so what
-- is pending is the places at or below the count that no individuated
-- specimen holds. The two agreed until a count was lowered under an open
-- run — freeze 1..3, raise to 5, freeze 4 and 5, cancel the first run, lower
-- to 4 — where "count minus individuated" said 2 and the freeze minted 3, the
-- open places 1, 2 and 3, and schema/155 promises the Prepare screen and the
-- freeze cannot disagree. A specimen numbered above the count stays
-- individuated and is qc_rule_count_below_printed's to name.
--
-- Who is pending is stated a second time in schema/156 (sample_specimen_stage's
-- `ready`: the waiting places no run holds yet, where a sample has a count, no
-- blocking flag and is not awaiting its place), so that view need not read this
-- one. A change to the rules here changes that view too.
--
-- An open request for additional specimens (beeline-3vs.10) adds its places,
-- count_seen + 1 .. through_place, that nothing numbers, in any season and
-- whatever the declared count says now (additional_count); a declared place
-- that lies among them is the request's, not counted twice. A sample has at
-- most one open request (src/additional-specimens.ts refuses a second while
-- one is open or printing), so one range per sample.
CREATE VIEW pending_print_sample AS
WITH request AS (
  SELECT sample_id, min(count_seen) AS req_from, max(through_place) AS req_through
  FROM additional_specimen_request_state
  WHERE state = 'open'
  GROUP BY sample_id
),
scope AS (
  SELECT s.entity_id AS sample_id,
         -- The declared places print in an active season, or once released.
         CASE WHEN st.sample_id IS NULL THEN s.specimen_count ELSE 0 END AS declared_through,
         coalesce(rq.req_from, 0) AS req_from,
         coalesce(rq.req_through, 0) AS req_through
  FROM printable_sample p
  JOIN sample s ON s.entity_id = p.sample_id
  LEFT JOIN settled_unreleased_sample st ON st.sample_id = s.entity_id
  LEFT JOIN request rq ON rq.sample_id = s.entity_id
  WHERE (st.sample_id IS NULL OR rq.sample_id IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM sample_awaiting_place w WHERE w.sample_id = s.entity_id)
),
held AS (
  SELECT i.sample_id,
         count(*) FILTER (WHERE i.specimen_number <= sc.declared_through
                            AND NOT (i.specimen_number > sc.req_from AND i.specimen_number <= sc.req_through)) AS declared,
         count(*) FILTER (WHERE i.specimen_number > sc.req_from AND i.specimen_number <= sc.req_through) AS additional
  FROM individuated_specimen i
  JOIN scope sc ON sc.sample_id = i.sample_id
  GROUP BY i.sample_id
),
counted AS (
  SELECT sc.sample_id,
         -- The declared places 1..declared_through outside the request's places.
         sc.declared_through
           - greatest(least(sc.declared_through, sc.req_through) - least(sc.declared_through, sc.req_from), 0)
           - coalesce(h.declared, 0) AS declared,
         sc.req_through - sc.req_from - coalesce(h.additional, 0) AS additional
  FROM scope sc
  LEFT JOIN held h ON h.sample_id = sc.sample_id
)
-- CAST because count() is 64-bit: the app reads these as plain numbers.
SELECT sample_id,
       CAST(declared + additional AS INTEGER) AS pending_count,
       CAST(additional AS INTEGER) AS additional_count
FROM counted
WHERE declared + additional > 0;
COMMENT ON VIEW pending_print_sample IS 'Printable samples with labels still to print, and how many (pending_count): the places 1..specimen_count no individuated specimen holds, in an active season or once a settled one is released and placed, plus, in any season, the places an open additional-specimens request asks for (count_seen + 1 .. through_place) that nothing numbers (additional_count of them; a declared place among them is counted once, as the request''s). What the freeze takes and the Prepare screen counts.';

-- What a sample waiting to be placed will print once placed (beeline-3vs.10;
-- the Fable merge review): pending_print_sample leaves such a sample out, so
-- the Prepare screen and the front page read this, which counts its labels
-- the same way, an open request's included.
CREATE VIEW sample_awaiting_place_pending AS
WITH request AS (
  SELECT sample_id, min(count_seen) AS req_from, max(through_place) AS req_through
  FROM additional_specimen_request_state
  WHERE state = 'open'
  GROUP BY sample_id
),
scope AS (
  -- Released, so its declared places print once placed.
  SELECT s.entity_id AS sample_id, s.specimen_count AS declared_through,
         coalesce(rq.req_from, 0) AS req_from, coalesce(rq.req_through, 0) AS req_through
  FROM sample_awaiting_place w
  JOIN sample s ON s.entity_id = w.sample_id
  LEFT JOIN request rq ON rq.sample_id = s.entity_id
),
held AS (
  SELECT i.sample_id,
         count(*) FILTER (WHERE i.specimen_number <= sc.declared_through
                            AND NOT (i.specimen_number > sc.req_from AND i.specimen_number <= sc.req_through)) AS declared,
         count(*) FILTER (WHERE i.specimen_number > sc.req_from AND i.specimen_number <= sc.req_through) AS additional
  FROM individuated_specimen i
  JOIN scope sc ON sc.sample_id = i.sample_id
  GROUP BY i.sample_id
),
counted AS (
  SELECT sc.sample_id,
         sc.declared_through
           - greatest(least(sc.declared_through, sc.req_through) - least(sc.declared_through, sc.req_from), 0)
           - coalesce(h.declared, 0)
           + sc.req_through - sc.req_from - coalesce(h.additional, 0) AS pending
  FROM scope sc
  LEFT JOIN held h ON h.sample_id = sc.sample_id
)
SELECT sample_id, CAST(pending AS INTEGER) AS pending_count
FROM counted
WHERE pending > 0;
COMMENT ON VIEW sample_awaiting_place_pending IS 'Samples waiting for the nightly to place them (sample_awaiting_place) that have labels to print once placed, and how many, counted as pending_print_sample counts: the declared places no individuated specimen holds, and an open additional-specimens request''s places nothing numbers, a declared place among them counted once. The Prepare screen''s and the front page''s count of labels on their way.';
