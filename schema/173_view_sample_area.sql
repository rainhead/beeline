-- The areas a sample lies inside, where they were worked out at the point the
-- sample has now (beeline-9jd4). Areas found for somewhere else are not shown:
-- the coordinates moved, or the sample has none now, and the next nightly
-- tests it again. The tolerance is schema/170's, for its reason.
CREATE VIEW sample_area_current AS
SELECT sa.sample_id, a.source, a.source_id, a.kind, a.name
FROM sample_area sa
JOIN area a ON a.source = sa.area_source AND a.source_id = sa.area_source_id
JOIN sample_area_derivation d ON d.sample_id = sa.sample_id
JOIN sample_location l ON l.sample_id = sa.sample_id
WHERE abs(d.latitude - l.latitude) <= 5e-5
  AND abs(d.longitude - l.longitude) <= 5e-5;

-- The samples whose county follows the regional district their point lies in
-- (beeline-glt4, Peter, 2026-11-30 and 2026-12-02), the second way a county
-- follows a point, beside sample_follows_point (schema/150). That view is for
-- a sample still to print; this one is for any BC sample, printed or settled
-- or from the old system, because the province's districts changed (the
-- Comox-Strathcona district split in 2008) and the old records spell them in
-- several ways. It says only which samples; the nightly's county stamp
-- (src/derive-area.ts) takes the name from the gazetteer, and writes the
-- county alone, never the state, country or atlas.
--
-- A sample qualifies when its recorded province is BC and its point is in
-- exactly one county area, a bc-abms district. A point in Washington, or in
-- no district, leaves the stored county as it was. A sample whose imported
-- point may be the random stand-in that iNaturalist publishes for an obscured
-- observation (schema/106) is left out, unless the true point is known: that
-- stand-in can lie in another district, and promotion replaces it with the
-- true point when the observation is trusted. So is one whose observation has
-- not been read, or whose imported point is 100 m or more from the
-- observation's own point (schema/106's distance): whichever of the two is
-- true, the stored county stays. A point the 1 km shore allowance gave its
-- district (county_inside FALSE) is left out too. The conditions but the
-- province are sample_district_point, so that a save that sets the province
-- to BC can be asked the same question before it is written.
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

-- Located samples that no ecoregion was found for (beeline-l5so): the file
-- covers the land, so a point in the sea off the coast, or in a country the
-- file leaves out, is in none, and so is a sample the derive step has not yet
-- tested against a gazetteer that holds ecoregions: with a gazetteer built
-- before they were added, every located sample is here, which is the signal
-- to rebuild it. A check count, so it says
-- which season the sample is in: ask it split, never as one number.
CREATE VIEW sample_ecoregion_missing AS
SELECT d.sample_id, EXISTS (SELECT 1 FROM settled_sample ss WHERE ss.sample_id = d.sample_id) AS settled
FROM sample_area_derivation d
JOIN sample_location l ON l.sample_id = d.sample_id
WHERE abs(d.latitude - l.latitude) <= 5e-5
  AND abs(d.longitude - l.longitude) <= 5e-5
  AND NOT EXISTS (SELECT 1 FROM sample_area_current c WHERE c.sample_id = d.sample_id AND c.kind = 'ecoregion');
COMMENT ON VIEW sample_ecoregion_missing IS 'Samples with a believed-true point, tested for areas at that point, that lie in no EPA ecoregion (a point in the sea beyond 1 km of the shore, or outside the file''s coverage), and every located sample while the gazetteer predates ecoregions, which is the signal to rebuild it. settled says whether the sample is from a settled season, so the count is read split: active seasons against settled ones.';

-- Samples whose recorded state or province, or country, is not what their
-- point says (beeline-rax1). The county stamp (src/derive-area.ts) makes the
-- two agree on every sample that follows its point, so what is left here is
-- mostly what it leaves alone on purpose: a printed sample, whose place is
-- what its labels say, a settled one, an old-system record, and one frozen
-- into a run that has not printed. printed and settled name the first two;
-- the others show neither, and neither does a sample tested by "Check
-- iNaturalist now" that the nightly has yet to stamp, which leaves the view
-- that night.
--
-- A point within 100 m of its county's edge (county_inside_100m FALSE) is
-- left out: that is the program's allowance for GPS error (Peter,
-- 2026-10-26, for wildernesses), and on production on 2026-11-17 it was ten
-- of 32 disagreements, among them two of the three from the active seasons:
-- samples 12 and 21 m inside Montana on the Idaho line, recorded ID. So is a sample in no county, or
-- in two: its point says nothing about the state. A point on the shore that
-- took the nearest county (county_inside FALSE) stays, since its nearest
-- county may be across a land border that the gazetteer has no outline
-- beyond, and the page words it that way.
--
-- A report, not a QC finding: it blocks nothing and changes nothing that
-- prints, and on a printed or settled sample the volunteer can rarely fix it
-- (Peter, 2026-11-17). Staff see it on the sample page. Only the point's
-- currency is checked, so after a change to AREA_RULE_VERSION or a new
-- gazetteer it shows the earlier answer until the nightly tests again.
CREATE VIEW sample_place_disagreement AS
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
