-- Migration for schema/175_views_locality_override.sql (beeline-8dx9.32):
-- sample_location_label_diverged counts a sample as printed through
-- printed_sample, so samples the old Beeline printed are offered too.

-- A printed sample whose observation now puts it somewhere else (beeline-1kb.17.1,
-- GitHub #298). Once labels print, the point stops following iNaturalist, so
-- a volunteer who moves the pin afterwards leaves the record agreeing with a
-- label that may be wrong. Usually the move is a fix: sample 797063 printed
-- in Nevada County, California, because the pin was dropped on the wrong
-- "Wolf Mountain", and was moved to Lane County, Oregon four days later.
-- Only staff can say which side is right, so this is not a QC flag; it is
-- what the sample page offers staff "Use iNaturalist's location" from.
--
-- 100 m, not a comparison of digits: it is what the label's three decimal
-- places resolve (Andony, GitHub #22), and a move of a few metres across a
-- rounding boundary changes nothing anyone would reprint for. A sample whose
-- point staff have set is not here: sample_location_override_diverged says
-- where its observation has gone. power(), not pow(), so the haversine is
-- the same text in Postgres (ADR 0001).
--
-- Printed means what printed_sample (schema/101) says: a label on paper from a
-- Beeline print run, or an imported specimen, whose labels the old Beeline
-- printed. Until 2026-12-08 the old Beeline's samples were left out: on the
-- store of 2026-11-10 the same test found 542 of them, a median 3 km from
-- their observations and some an ocean away (sample 113085's observation is
-- in China), which look like the old system holding a different point or
-- linking the wrong observation. Peter decided to include them (beeline-8dx9.32)
-- because on Washington's data 21 of the 26 such samples more than 1 km from
-- their observation were collectors who had moved the pin after the old
-- Beeline read it. Staff judge each one on the sample page, which shows where
-- iNaturalist puts it now. Showing the volunteer's side is beeline-1kb.17's.
--
-- The country, state and county of the new point are not columns: they come
-- from observation_place, which is read for the one observation of a row
-- that this view finds. It was kept out of this view when observation_place
-- was a view that cost every printed sample's page 140 ms to find, almost
-- always, nothing; it is a stored table now (schema/065, beeline-amdt.8).
CREATE OR REPLACE VIEW sample_location_label_diverged AS
SELECT d.*
FROM (
  SELECT s.entity_id AS sample_id,
         loc.latitude, loc.longitude,
         ol.latitude AS observation_latitude, ol.longitude AS observation_longitude,
         ol.coordinate_uncertainty_m AS observation_uncertainty_m,
         2 * 6371000 * asin(sqrt(
           power(sin(radians(ol.latitude - loc.latitude) / 2), 2)
           + cos(radians(loc.latitude)) * cos(radians(ol.latitude))
             * power(sin(radians(ol.longitude - loc.longitude) / 2), 2))) AS distance_m
  FROM sample s
  JOIN sample_location loc ON loc.sample_id = s.entity_id
  JOIN observation_location ol ON ol.inat_id = s.inat_observation_id
  WHERE EXISTS (SELECT 1 FROM printed_sample ps WHERE ps.sample_id = s.entity_id)
    AND NOT EXISTS (SELECT 1 FROM sample_location_override o WHERE o.sample_id = s.entity_id)
) d
WHERE d.distance_m > 100;
COMMENT ON VIEW sample_location_label_diverged IS 'Samples with a label on paper (printed_sample: Beeline print runs and the old Beeline''s imported specimens), with no staff-set point, whose observation now puts them more than 100 m from where the sample (and so its labels) says: where iNaturalist puts it now (observation_place has the country, state and county). /samples/:id offers staff the observation''s location from here (beeline-1kb.17.1).';
