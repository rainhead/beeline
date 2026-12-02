-- Migration for schema/150_view_pending_print_sample.sql and
-- schema/173_view_sample_area.sql (beeline-glt4, Peter, 2026-11-30 and
-- 2026-12-02): a BC sample's county follows the regional district its point
-- lies in.
--
-- Adds sample_county_follows_district, the view that says which samples. The
-- nightly's county stamp then writes the gazetteer's short name of the
-- district into those samples' county, and nothing else; the first night
-- after the deploy writes about 4,100 counties on production, each a history
-- entry from the stamp's pass. No sample is changed here.
--
-- sample_follows_point and sample_place_disagreement keep their definitions
-- and change only their comments, which now mention the second rule; each is
-- restated whole with its comment, since CREATE OR REPLACE drops the comment.

CREATE VIEW sample_county_follows_district AS
SELECT s.entity_id AS sample_id
FROM sample s
WHERE s.state_province = 'BC'
  AND (SELECT count(*) FROM sample_area_current c WHERE c.sample_id = s.entity_id AND c.kind = 'county') = 1
  AND EXISTS (SELECT 1 FROM sample_area_current c
              WHERE c.sample_id = s.entity_id AND c.kind = 'county' AND c.source = 'bc-abms')
  AND NOT EXISTS (
    SELECT 1
    FROM sample_location l
    JOIN observation_field f ON f.inat_id = s.inat_observation_id
    WHERE l.sample_id = s.entity_id
      AND l.source = 'legacy_import'
      AND (nullif(f.geoprivacy, 'open') IS NOT NULL OR nullif(f.taxon_geoprivacy, 'open') IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM observation_location ol WHERE ol.inat_id = f.inat_id AND ol.source = 'inat_trusted'));
COMMENT ON VIEW sample_county_follows_district IS 'BC samples whose county follows the regional district their point lies in (beeline-glt4): recorded province BC, and a point in exactly one county area, from bc-abms. The nightly''s county stamp writes the gazetteer''s short name of the district into county, and only the county, on printed and settled samples and old-system records too. Left out: a point in Washington or in no district, and a sample whose imported point may be the stand-in iNaturalist publishes for an obscured observation with no trusted point. The staff correction, the collector''s own edit and the samples upload refuse a county change on these samples.';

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
