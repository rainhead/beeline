-- Migration for schema/065_places.sql, schema/107_views_place.sql and
-- schema/108_views_minting.sql (beeline-amdt.8): observation_place and
-- observation_locality become stored tables.
--
-- They were views that worked out a place for every observation each time they
-- were read (about 350 ms however few observations were asked about). The
-- definitions move to observation_current_place and
-- observation_current_locality, and the tables take the old names, so every
-- reader of the old names reads the stored copy without a change. A view that
-- reads one of these names reads whatever it names when it is read, so the
-- views that depend on them are not restated. The tables' columns have the
-- types the views had, because a reader would quietly take any other.
--
-- The migration fills both tables from the new views as its last statements,
-- so the first fill commits together with the DDL. A store whose ledger shows
-- this migration therefore never has empty tables, whatever happens to the
-- refresh that `pnpm db:migrate` runs afterwards (src/migrate.ts,
-- refreshStoredDerivations). The locality is filled after the place, because
-- its definition reads observation_place.

DROP VIEW observation_place;
DROP VIEW observation_locality;

CREATE TABLE observation_place (
  inat_id          BIGINT PRIMARY KEY,
  country_place_id BIGINT,
  country_name     TEXT,
  state_place_id   BIGINT,
  state_name       TEXT,
  state_province   TEXT,
  country_code     TEXT,
  county_place_id  BIGINT,
  county_name      TEXT
);
COMMENT ON TABLE observation_place IS 'The stored form of observation_current_place (schema/107), which remains its definition: each observation''s country, state or province and county, from the places iNaturalist stamped it with. Refreshed inside a sync, inside each batch of the places fetch that caches a country, state or county, at the head of promotion and whenever pnpm db:migrate runs; observation_place_stale names any row that disagrees with the definition. Read this, not the view: the view costs about 350 ms however few observations are asked about.';
COMMENT ON COLUMN observation_place.inat_id IS 'One row per observation, the same observations observation_field has.';
COMMENT ON COLUMN observation_place.country_place_id IS 'The lowest-id country place (admin level 0) among the observation''s place ids, or NULL when none is cached.';
COMMENT ON COLUMN observation_place.country_name IS 'The name of that country place, as iNaturalist gives it.';
COMMENT ON COLUMN observation_place.state_place_id IS 'The lowest-id state or province place (admin level 10), or NULL.';
COMMENT ON COLUMN observation_place.state_name IS 'The name of that state or province place, as iNaturalist gives it.';
COMMENT ON COLUMN observation_place.state_province IS 'The two-letter code atlas_region gives that state place, which is what a sample carries; NULL when iNaturalist knows the state and atlas_region does not.';
COMMENT ON COLUMN observation_place.country_code IS 'The country atlas_region gives that state place; NULL when the state is not in atlas_region.';
COMMENT ON COLUMN observation_place.county_place_id IS 'The lowest-id county place (admin level 20), or NULL.';
COMMENT ON COLUMN observation_place.county_name IS 'The county''s name as a sample carries it: the text before the first comma of the place''s name, without a trailing '' County'' when the name was the disambiguated form (''Franklin County, US, WA'' gives ''Franklin''), so a label never prints the disambiguation.';

CREATE TABLE observation_locality (
  inat_id   BIGINT PRIMARY KEY,
  locality  TEXT,
  component BIGINT
);
COMMENT ON TABLE observation_locality IS 'The stored form of observation_current_locality (schema/108), which remains its definition: the locality a sample minted from an observation carries, taken from its place guess. Absent for an observation whose place guess has no usable component. Refreshed in the same places as observation_place, after it, because the definition reads observation_place; observation_locality_stale names any row that disagrees.';
COMMENT ON COLUMN observation_locality.inat_id IS 'One row per observation that has a usable locality.';
COMMENT ON COLUMN observation_locality.locality IS 'The first comma-separated component of the (private-preferred) place guess that reads like a place name.';
COMMENT ON COLUMN observation_locality.component IS 'The position of that component in the place guess, counting from 1.';

CREATE VIEW observation_current_place AS
WITH resolved AS (
  SELECT e.inat_id, p.admin_level, p.inat_place_id, p.name,
         -- Lowest id wins a tie. Arbitrary, but STABLE, which is the property
         -- that matters: a tie broken differently on different runs would
         -- move a sample between atlases with nothing to show for it.
         -- observation_place_ambiguous names every tie, so "arbitrary" never
         -- has to be taken on trust.
         row_number() OVER (PARTITION BY e.inat_id, p.admin_level
                            ORDER BY p.inat_place_id) AS rn
  FROM (
    SELECT o.inat_id,
           -- Private place ids first, exactly as the coordinate rule puts
           -- private_geojson first (ingest/promote-observations.sql). In
           -- practice this reads place_ids every time: iNaturalist's API v2
           -- never returns private_place_ids (the field is missing from its
           -- Observation response schema, and v2 drops a requested field the
           -- schema does not list, without an error), so no stored
           -- observation carries it. An obscured observation still resolves
           -- its state and county from its public place_ids. A private one
           -- has place_ids: [] and so no country, state or county here (88
           -- on production's backup of 2026-11-22). A sample minted from one
           -- is not left without a place: the nightly's find-areas step
           -- derives the county from the sample's true point, and
           -- stampCounties (src/derive-area.ts) writes its county, state and
           -- country and fills its atlas. The coalesce stays because it costs
           -- nothing and would start to work if v2 gained the field. (v1
           -- would return it to a viewer who gets private coordinates, by a
           -- reading of its source on 2026-11-22, not confirmed with a token.)
           unnest(CAST(coalesce(json_extract(o.content, '$.private_place_ids'),
                                json_extract(o.content, '$.place_ids')) AS BIGINT[])) AS place_id
    FROM observation_current o
  ) e
  JOIN inat_place p ON p.inat_place_id = e.place_id
  WHERE p.admin_level IN (0, 10, 20)
),
pivoted AS (
  SELECT inat_id,
         max(inat_place_id) FILTER (WHERE admin_level = 0)  AS country_place_id,
         max(name)          FILTER (WHERE admin_level = 0)  AS country_name,
         max(inat_place_id) FILTER (WHERE admin_level = 10) AS state_place_id,
         max(name)          FILTER (WHERE admin_level = 10) AS state_name,
         max(inat_place_id) FILTER (WHERE admin_level = 20) AS county_place_id,
         max(name)          FILTER (WHERE admin_level = 20) AS county_name
  FROM resolved WHERE rn = 1
  GROUP BY inat_id
)
-- Every observation, including the ones no place resolved for: "we have this
-- observation and cannot say where it is" is an answer something has to be
-- able to ask for, and an inner join would hide it.
SELECT o.inat_id,
       p.country_place_id, p.country_name,
       p.state_place_id, p.state_name,
       -- The two-letter code, which is what a sample carries and what
       -- atlas_region is keyed on. A state iNat knows and atlas_region does
       -- not leaves this null rather than dropping the row: "we know where
       -- this is and the model does not recognise it" is exactly the answer
       -- qc_rule_place_unrecognised exists to give.
       reg.state_province AS state_province,
       reg.country        AS country_code,
       p.county_place_id,
       -- iNaturalist names most counties bare ('Benton') and disambiguates a
       -- handful by appending the country and state: 'Franklin County, US, WA',
       -- 'Lincoln County, US, WA', 'Washington County, US, ID'. Taken verbatim
       -- that filled sample.county, and a label printed
       -- 'USA:WA:Franklin County, US, WACo Hanford Reach NM' — 172 of them in
       -- the first run anyone prepared (Peter, 2026-09-18; beeline-gr7). So
       -- the name is what stands before the first comma, and the ' County'
       -- that only the disambiguated form carries comes off with the suffix. A
       -- bare 'Strathcona County' is left alone: that is its name.
       CASE WHEN p.county_name LIKE '%,%'
            THEN CASE WHEN trim(split_part(p.county_name, ',', 1)) LIKE '% County'
                      THEN left(trim(split_part(p.county_name, ',', 1)),
                                length(trim(split_part(p.county_name, ',', 1))) - 7)
                      ELSE trim(split_part(p.county_name, ',', 1)) END
            ELSE p.county_name END AS county_name
FROM observation_current o
LEFT JOIN pivoted p ON p.inat_id = o.inat_id
LEFT JOIN atlas_region reg ON reg.inat_place_id = p.state_place_id;
COMMENT ON VIEW observation_current_place IS 'The definition of observation_place (schema/065), which stores its result: for every observation, its country, state or province and county, resolved from the places iNaturalist stamped it with (the private place ids first) through the inat_place cache, the lowest place id winning a tie at one level. Read observation_place, not this: filtering this view by observation does not make it cheaper, so it costs about 350 ms however few observations are asked about. Compared with the table by observation_place_stale.';

CREATE VIEW observation_place_stale AS
SELECT inat_id FROM (
  SELECT * FROM observation_current_place
  EXCEPT
  SELECT * FROM observation_place
) missing
UNION
SELECT inat_id FROM (
  SELECT * FROM observation_place
  EXCEPT
  SELECT * FROM observation_current_place
) extra;
COMMENT ON VIEW observation_place_stale IS 'Observations whose stored place (observation_place) disagrees with what observation_current_place gives now: a row worked out differently, an observation with no row, or a row whose observation is gone. Empty after every refresh; the nightly fails the run when it is not, checking before promotion refreshes the copy (beeline-amdt.8).';

CREATE VIEW observation_current_locality AS
WITH guess AS (
  -- Private first, exactly as observation_place and the coordinate rule do.
  SELECT f.inat_id,
         coalesce(nullif(trim(f.private_place_guess), ''),
                  nullif(trim(f.place_guess), '')) AS text
  FROM observation_field f
),
component AS (
  SELECT g.inat_id, c.position, trim(c.part) AS part
  FROM guess g,
  LATERAL (SELECT unnest(str_split_regex(g.text, ',\s*'))                  AS part,
                  generate_subscripts(str_split_regex(g.text, ',\s*'), 1)  AS position) c
  WHERE g.text IS NOT NULL
),
usable AS (
  SELECT c.inat_id, c.position, c.part
  FROM component c
  WHERE length(c.part) >= 2
    AND NOT regexp_matches(
          concat(' ', replace(replace(lower(c.part), '.', ' '), ',', ' , '), ' '),
          locality_street_suffix_pattern())
    AND NOT regexp_matches(c.part, '[0-9]{5}')
    -- A Canadian postcode ('BC V0H 1T5') and a Google plus code ('MGF8+RH')
    -- name no place a person can read, and neither has five digits in a row
    -- for the ZIP clause above to catch (beeline-kza).
    AND NOT regexp_matches(upper(c.part), '\b[A-Z][0-9][A-Z] ?[0-9][A-Z][0-9]\b')
    AND NOT regexp_matches(upper(c.part), '[23456789CFGHJMPQRVWX]{2,8}\+[23456789CFGHJMPQRVWX]{2,3}')
    AND NOT regexp_matches(c.part, '^[0-9]')
    AND upper(c.part) NOT IN (SELECT state_province FROM atlas_region)
    AND upper(c.part) NOT IN (SELECT country FROM atlas_region)
    AND upper(c.part) NOT IN ('US', 'CA', 'MX', 'UNITED STATES', 'CANADA', 'MEXICO')
    AND NOT regexp_full_match(upper(c.part), '(US|CA)-[A-Z]{2}')
    AND NOT EXISTS (SELECT 1 FROM observation_place p
                    WHERE p.inat_id = c.inat_id
                      AND (upper(c.part) = upper(p.country_name)
                        OR upper(c.part) = upper(p.state_name)
                        OR upper(c.part) IN (concat(upper(p.county_name), ' COUNTY'),
                                             concat(upper(p.county_name), ' CO'),
                                             concat(upper(p.county_name), ' CO.'))))
)
SELECT inat_id, part AS locality, position AS component
FROM (SELECT u.*, row_number() OVER (PARTITION BY u.inat_id ORDER BY u.position) AS rn FROM usable u) ranked
WHERE rn = 1;
COMMENT ON VIEW observation_current_locality IS 'The definition of observation_locality (schema/065), which stores its result, so read that, not this: the locality a sample minted from an observation carries: the first comma-separated component of its (private-preferred) place_guess that reads like a place name, however long. A component too long for a label is taken as written and flagged by qc_rule_locality_format; an observation with no usable component is absent here, and the sample it mints blocks as missing_required_field. Either is the volunteer''s to fix upstream on iNaturalist, as SOP, and an unprinted sample follows its observation, so the fix arrives on the next promotion (beeline-kza).';

CREATE VIEW observation_locality_stale AS
SELECT inat_id FROM (
  SELECT * FROM observation_current_locality
  EXCEPT
  SELECT * FROM observation_locality
) missing
UNION
SELECT inat_id FROM (
  SELECT * FROM observation_locality
  EXCEPT
  SELECT * FROM observation_current_locality
) extra;
COMMENT ON VIEW observation_locality_stale IS 'Observations whose stored locality (observation_locality) disagrees with what observation_current_locality gives now: a row worked out differently, an observation with no row, or a row whose observation is gone. Empty after every refresh; the nightly fails the run when it is not, checking before promotion refreshes the copy (beeline-amdt.8).';

INSERT INTO observation_place
  (inat_id, country_place_id, country_name, state_place_id, state_name, state_province, country_code, county_place_id, county_name)
SELECT inat_id, country_place_id, country_name, state_place_id, state_name, state_province, country_code, county_place_id, county_name
FROM observation_current_place;

INSERT INTO observation_locality (inat_id, locality, component)
SELECT inat_id, locality, component FROM observation_current_locality;
