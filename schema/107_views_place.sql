-- Where an observation is, as the model states places: a country, a state or
-- province, a county (beeline-2yt).
--
-- The source is `place_ids` — the places iNaturalist stamped the observation
-- with — resolved through the inat_place cache (schema/065). Country, state
-- and county come from here and nowhere else, because they have to be exact
-- codes a lookup can join on.
--
-- LOCALITY IS A DIFFERENT QUESTION and this view deliberately does not answer
-- it. `place_guess` is not raw geocoder output to be discarded: it is the
-- designed input to locality, and shaping it is part of the volunteer's
-- collecting workflow. The reference implementation reads it that way —
-- OccurrenceService.parseLocalityFromPlaceGuess splits on commas, takes the
-- first component when there are exactly three ('Corvallis, OR, US' ->
-- 'Corvallis'), and otherwise wraps the whole string in quote characters,
-- which is what makes qc_rule_locality_format's double-quote test fire. The
-- quoting IS the "a human must fix this" marker, and the fix is upstream on
-- iNaturalist, where the next sync collects it.
--
-- That rule produced the corpus we have: of 45,906 linked samples whose
-- place_guess has three parts, 38,212 carry exactly its first component as
-- their locality. Applied to the 1,441 samples a first minting pass would
-- create, it yields a clean label-usable locality for 566 of them and marks
-- the rest for a human — a worklist, not noise (beeline-oyq).
--
-- Note for whoever wires that up: the reference prefers `private_place_guess`
-- over `place_guess`, the same private-first rule this view applies to place
-- ids, and observation_current_fields does not extract it yet.
--
-- Deliberately NOT folded into observation_field, and stored in a table of
-- its own (beeline-amdt.8). observation_field's licence to be stored is that
-- its only input is observation_load, which nothing but a sync writes
-- (schema/060). This reads inat_place as well, which the places fetch writes,
-- so it has a second writer. Each writer refreshes the table inside its own
-- transaction (src/refresh-observation-fields.ts), and
-- observation_place_stale (below) names any row that disagrees.
--
-- Why it is stored at all. Readers ask about one observation or fifty, and
-- DuckDB does not pass a filter on inat_id down through the unnest and the
-- window below, so a view that answered for every observation each time cost
-- about 350 ms. The definition is this view, observation_current_place; the
-- name observation_place belongs to the stored copy of it (schema/065), so no
-- reader changes.
--
-- The state is the useful one: atlas_region keys on the two-letter code, so
-- this is the only route from an observation to an atlas.
--
-- One pass, not three. The obvious spelling is a LATERAL per level, each
-- selecting the lowest-id place of that admin_level — and it re-unnests the
-- JSON once per level per observation, which over 63k observations and 1.57M
-- place ids does not finish in two minutes. Shredding once and pivoting with
-- FILTER runs in well under a second. observation_current_fields learned the
-- same lesson about its own JSON and now parses each load once (beeline-dmoi).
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

-- Observations whose stored place disagrees with what the definition gives
-- now (beeline-amdt.8), in observation_field_stale's idiom (schema/105):
-- symmetric, so a row worked out differently, an observation with no row and
-- a row whose observation is gone all count, and EXCEPT treats NULLs as equal.
-- It compares by position, so the two column lists must stay in the same
-- order. The nightly checks it after fetching places and before promotion,
-- which would repair the copy, and fails the run when it has rows
-- (checkObservationPlaces); nothing reads it on a request.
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

-- Observations carrying two places at one administrative level.
--
-- observation_place picks the lowest id, and that is only defensible while
-- somebody can see how often it has to. In the `sample_elevation_stale`
-- idiom, and like it, a test asserts this empty against the real corpus —
-- if it ever fires, the tie-break stops being a formality and becomes a
-- decision about which place wins.
CREATE VIEW observation_place_ambiguous AS
-- CAST because count() is 64-bit, as pending_print_sample does.
SELECT e.inat_id, p.admin_level, CAST(count(*) AS INTEGER) AS places,
       array_to_string(list_sort(list(p.name)), ' | ') AS names
FROM (
  SELECT o.inat_id,
         unnest(CAST(coalesce(json_extract(o.content, '$.private_place_ids'),
                              json_extract(o.content, '$.place_ids')) AS BIGINT[])) AS place_id
  FROM observation_current o
) e
JOIN inat_place p ON p.inat_place_id = e.place_id
WHERE p.admin_level IN (0, 10, 20)
GROUP BY e.inat_id, p.admin_level
HAVING count(*) > 1;

-- Places an observation names that the cache has never been asked about.
--
-- The cache is filled by an outbound fetch (the nightly pipeline's fetch-
-- places step, or pnpm inat:fetch-places by hand) and a sync can bring in
-- observations naming places it has never seen, so the two go out of step in
-- one direction only: this names the gap. It is also what the fetcher
-- selects, so the definition of "missing" is stated once.
--
-- An id iNat was asked for and did not return (inat_place_absent, schema/065)
-- is not missing, it is gone: subtracting it is what lets this view be empty
-- at all, and so be asserted empty after a fetch (beeline-0oj).
CREATE VIEW inat_place_uncached AS
SELECT DISTINCT unnest(CAST(coalesce(json_extract(o.content, '$.private_place_ids'),
                                     json_extract(o.content, '$.place_ids')) AS BIGINT[])) AS inat_place_id
FROM observation_current o
EXCEPT
SELECT inat_place_id FROM inat_place
EXCEPT
SELECT inat_place_id FROM inat_place_absent;
