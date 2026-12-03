-- Migration for schema/150_view_pending_print_sample.sql and
-- schema/173_view_sample_area.sql (beeline-glt4, Peter, 2026-11-30 and
-- 2026-12-02): a BC sample's county follows the regional district its point
-- lies in.
--
-- Adds sample_county_follows_district, the view that says which samples, and
-- sample_district_point under it, which holds every condition but the province. The
-- nightly's county stamp then writes the gazetteer's short name of the
-- district into those samples' county, and nothing else; the first night
-- after the deploy writes about 4,100 counties on production, each a history
-- entry from the stamp's pass. No sample is changed here.
--
-- sample_follows_point and sample_place_disagreement keep their definitions
-- and change only their comments, which now mention the second rule; each is
-- restated whole with its comment, since CREATE OR REPLACE drops the comment.

CREATE VIEW sample_district_point AS
SELECT s.entity_id AS sample_id
FROM sample s
JOIN sample_location l ON l.sample_id = s.entity_id
JOIN sample_area_derivation d ON d.sample_id = s.entity_id
WHERE abs(d.latitude - l.latitude) <= 5e-5
  AND abs(d.longitude - l.longitude) <= 5e-5
  AND d.county_inside
  AND (SELECT count(*) FROM sample_area_current c WHERE c.sample_id = s.entity_id AND c.kind = 'county') = 1
  AND EXISTS (SELECT 1 FROM sample_area_current c
              WHERE c.sample_id = s.entity_id AND c.kind = 'county' AND c.source = 'bc-abms')
  AND NOT (
    l.source = 'legacy_import'
    AND s.inat_observation_id IS NOT NULL
    AND (
      NOT EXISTS (SELECT 1 FROM observation_field f WHERE f.inat_id = s.inat_observation_id)
      OR EXISTS (SELECT 1 FROM observation_field f
                 WHERE f.inat_id = s.inat_observation_id
                   AND (nullif(f.geoprivacy, 'open') IS NOT NULL OR nullif(f.taxon_geoprivacy, 'open') IS NOT NULL)
                   AND NOT EXISTS (SELECT 1 FROM observation_location ol WHERE ol.inat_id = f.inat_id AND ol.source = 'inat_trusted'))
      OR EXISTS (SELECT 1 FROM observation_location ol
                 WHERE ol.inat_id = s.inat_observation_id
                   AND 111195 * sqrt(power(l.latitude - ol.latitude, 2)
                       + power((l.longitude - ol.longitude) * cos(radians(ol.latitude)), 2)) >= 100)));
COMMENT ON VIEW sample_district_point IS 'Samples whose point, as tested now, lies inside exactly one county area that is a bc-abms regional district, with every condition of sample_county_follows_district except the recorded province (beeline-glt4). Left out: a point the 1 km shore allowance gave its district (county_inside is FALSE), and an imported point that may be iNaturalist''s random stand-in for the observation''s true one, whichever point is true: the observation has not been read, or is obscured with no trusted point, or the observation''s own point is 100 m or more away (schema/106''s distance). A sample so left out keeps its stored county. Points within 100 m of a district line stay in. Read through sample_county_follows_district, and by the refusals of a county change for a sample about to be recorded as BC.';

CREATE VIEW sample_county_follows_district AS
SELECT s.entity_id AS sample_id
FROM sample s
JOIN sample_district_point p ON p.sample_id = s.entity_id
WHERE s.state_province = 'BC';
COMMENT ON VIEW sample_county_follows_district IS 'BC samples whose county follows the regional district their point lies in (beeline-glt4): recorded province BC, and a point inside exactly one bc-abms district that is not a possible stand-in (sample_district_point). The nightly''s county stamp writes the gazetteer''s short name of the district into county, and only the county, on printed and settled samples and old-system records too. A point in Washington or in no district, taken by the shore allowance, or a possible stand-in keeps the stored county. The staff correction, the collector''s own edit and the samples upload refuse a county change on these samples.';

CREATE OR REPLACE VIEW sample_follows_point AS
SELECT s.entity_id AS sample_id
FROM sample s
WHERE EXISTS (SELECT 1 FROM sample_location_override o WHERE o.sample_id = s.entity_id)
   OR ((s.inat_observation_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM sample_entry e WHERE e.sample_id = s.entity_id))
       AND NOT EXISTS (SELECT 1 FROM printed_sample ps WHERE ps.sample_id = s.entity_id)
       AND NOT EXISTS (SELECT 1 FROM settled_unreleased_sample ss WHERE ss.sample_id = s.entity_id));
COMMENT ON VIEW sample_follows_point IS 'Samples whose county, state and country follow their point, as the nightly''s county stamp writes them (src/derive-area.ts, stampCounties): one whose point staff set (sample_location_override), printed or not, or one with an observation or entered in Beeline that has no label on paper and is in an active season or released from a settled one. The one definition of "follows its point": the stamp, the staff correction of the place and sample_awaiting_place all read it. A BC sample''s county alone follows its regional district by a second rule, sample_county_follows_district (schema/173), which the stamp reads beside this one.';

CREATE OR REPLACE VIEW sample_place_disagreement AS
SELECT s.entity_id AS sample_id,
       s.country, s.state_province,
       d.country AS point_country, d.state_province AS point_state_province,
       d.county_inside, d.county_inside_100m,
       EXISTS (SELECT 1 FROM printed_sample p WHERE p.sample_id = s.entity_id) AS printed,
       EXISTS (SELECT 1 FROM settled_unreleased_sample ss WHERE ss.sample_id = s.entity_id) AS settled
FROM sample_area_derivation d
JOIN sample_location l ON l.sample_id = d.sample_id
JOIN sample s ON s.entity_id = d.sample_id
WHERE abs(d.latitude - l.latitude) <= 5e-5
  AND abs(d.longitude - l.longitude) <= 5e-5
  AND d.state_province IS NOT NULL
  AND (d.county_inside_100m OR NOT d.county_inside)
  AND (s.state_province IS DISTINCT FROM d.state_province OR s.country IS DISTINCT FROM d.country);
COMMENT ON VIEW sample_place_disagreement IS 'Samples whose recorded state or province, or country, is not the one their point says (sample_area_derivation), leaving out points within 100 m of their county''s edge. county_inside is FALSE where the point is in no county and took the nearest on the shore. printed says a label is on paper, and settled says the sample is from a settled season that staff have not released for printing: the two kinds of sample the county stamp leaves alone for that reason, except that a BC sample''s county follows its regional district whether printed or not (sample_county_follows_district), and the state and country it leaves alone stay here; read counts split by season.';
