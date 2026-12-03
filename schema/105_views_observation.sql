-- Current state of an observation = its latest load.
CREATE VIEW observation_current AS
SELECT entity_id, inat_id, sync_run_id, fetched_at, content, content_hash
FROM (
  SELECT ol.*,
         row_number() OVER (PARTITION BY inat_id ORDER BY fetched_at DESC, entity_id DESC) AS rn
  FROM observation_load ol
) latest
WHERE rn = 1;

-- Typed extraction over the JSON projection, so downstream rules stay free
-- of JSON functions. This view is the accepted DuckDB-flavored seam (ADR
-- 0001): json_transform, JSON[] casts and list_filter's lambdas would spell
-- differently on Postgres.
-- The count OFV appears in the wild under two names; sampleId OFV values
-- include junk ('ID 1') — extraction is verbatim, findings judge validity.
--
-- Each load is parsed ONCE, by the json_transform at the bottom, and every
-- column reads the struct it returns (beeline-dmoi). Only the reading
-- changed; each column converts its value exactly as it did when it read the
-- text with its own json_extract, so every JSON leaf a column CASTs is
-- transformed as "JSON" and the cast stays in the column. The earlier form
-- parsed the document once per json_extract, about 25 times an observation,
-- and read the field values through six correlated subqueries that DuckDB
-- decorrelated into joins keyed on the whole JSON text. On the production
-- store of 2026-11-07 (65,939 observations, 66 MB of JSON) refreshing
-- observation_field that way raised the process's peak memory by about
-- 1.1 GB in 1.3 s. Most of that memory was outside DuckDB's own accounting
-- and so outside its memory_limit, and the joins alone needed more than
-- 512 MB of it. Parsed once, the same refresh adds about 120 MB, takes 0.3 s,
-- completes with memory_limit at 128 MB, and returns the same rows. So do not
-- add a column as one more json_extract over o.content: add its path to the
-- structure below and read it from o.j.
CREATE VIEW observation_current_fields AS
SELECT o.inat_id,
  CAST(o.j.observed_on AS DATE)                                          AS observed_on,
  -- A GeoJSON point is [longitude, latitude], and a list counts from 1 where
  -- a JSON path counts from 0: [2] here is what '$.coordinates[1]' was.
  CAST(o.j.geojson.coordinates[2] AS DOUBLE)                             AS latitude,
  CAST(o.j.geojson.coordinates[1] AS DOUBLE)                             AS longitude,
  CAST(o.j.private_geojson.coordinates[2] AS DOUBLE)                     AS private_latitude,
  CAST(o.j.private_geojson.coordinates[1] AS DOUBLE)                     AS private_longitude,
  CAST(o.j.positional_accuracy AS INTEGER)                               AS positional_accuracy,
  -- Stored because this view is a faithful shred of the load, NOT because
  -- anything should read it: an obscured public coordinate is a deliberately
  -- shifted pair with an inflated uncertainty, so it is not a weaker
  -- measurement of the location but not a measurement of it at all. Only true
  -- coordinates are useful, for us or for display (Peter, 2026-08-29) — which
  -- is the same stance that keeps shifted pairs out of the sample layer
  -- entirely (ADR 0003).
  CAST(o.j.public_positional_accuracy AS INTEGER)                        AS public_positional_accuracy,
  nullif(o.j.geoprivacy, 'null')                                         AS geoprivacy,
  nullif(o.j.taxon_geoprivacy, 'null')                                   AS taxon_geoprivacy,
  coalesce(CAST(o.j.viewer_trusted_by_observer AS BOOLEAN), false) AS viewer_trusted,
  CAST(o.j.user.id AS BIGINT)                                            AS user_id,
  o.j.user.login                                                         AS user_login,
  o.j.place_guess                                                        AS place_guess,
  CAST(o.j.taxon.id AS BIGINT)                                           AS host_taxon_id,
  o.j.taxon.name                                                         AS host_taxon_name,
  -- ancestor_ids is self-inclusive, so this is true for Tracheophyta
  -- (iNat taxon 211194) itself; NULL when the taxon is absent or the load
  -- predates ancestor_ids in the projection (clears on the next sync).
  list_contains(CAST(o.j.taxon.ancestor_ids AS BIGINT[]), 211194) AS host_is_tracheophyte,
  o.j.quality_grade                                                      AS quality_grade,
  -- Two field names, two eras. 'sampleId' is the 2019-onwards field; the 2018
  -- season used one named 'sample id', which nothing in Beeline or in the
  -- reference implementation has ever read (docs/reference-implementation.md:
  -- "No sample id ⇒ no rows"). It is not a stray: 1,054 of its 1,532 usable
  -- values match a sample already in the store on (collector, number, date),
  -- which a field nobody meant could not do. 1,608 of its 1,636 uses are
  -- 2018; the rest are stragglers, so this reads it by name rather than by
  -- season. Where an observation carries both, 'sampleId' wins and
  -- observation_sample_number_conflict names any disagreement. Empty on the
  -- corpus as it stands: 31 observations carry both fields, 17 with a value in
  -- each, and every one of those 17 agrees. The view earns its place as a
  -- guard rather than as a worklist — nothing enforces that the two fields
  -- stay in step, and a preference is only honest while the thing it overrules
  -- is visible.
  --
  -- A BLANK field counts as absent, which is why each arm tests the value
  -- rather than letting coalesce do it: coalesce falls through on NULL only,
  -- so a present-but-empty 'sampleId' would win, project as '', and take the
  -- real 2018 value with it — silently, since the conflict view drops blanks
  -- too. 119 observations carry a blank 'sampleId' and 2 of them carry a real
  -- 'sample id' underneath it. The same guard is on the count arms below: no
  -- observation needs it there today (349 blanks, none masking a value), and
  -- it is the same rule, so it is spelled the same way rather than waiting
  -- for the first one that does.
  coalesce(
    list_filter(o.j.ofvs, lambda j: j ->> '$.name' = 'sampleId' AND nullif(trim(j ->> '$.value'), '') IS NOT NULL)[1] ->> '$.value',
    list_filter(o.j.ofvs, lambda j: j ->> '$.name' = 'sample id' AND nullif(trim(j ->> '$.value'), '') IS NOT NULL)[1] ->> '$.value')                      AS sample_number_raw,
  coalesce(
    list_filter(o.j.ofvs, lambda j: j ->> '$.name' = 'numberOfSpecimens' AND nullif(trim(j ->> '$.value'), '') IS NOT NULL)[1] ->> '$.value',
    list_filter(o.j.ofvs, lambda j: j ->> '$.name' = 'Number of bees collected' AND nullif(trim(j ->> '$.value'), '') IS NOT NULL)[1] ->> '$.value')       AS specimen_count_raw,
  -- How the bee was caught, and the only controlled vocabulary in any of
  -- this: four values across 10,178 observations — net, pan trap, vane trap,
  -- nest block — with no effort smuggled into the string, which is exactly
  -- the failure mode the production free text shows ('6 Vane Traps') and
  -- docs/questions.md asks about (Trap sampling, q3). Verbatim like every
  -- other extraction here; whether it maps onto sample.protocol's vocabulary
  -- is a question for staff, not for this view.
  --
  -- NEW COLUMNS GO LAST, always: refreshObservationFields inserts positionally
  -- (INSERT INTO observation_field SELECT * FROM this view) and
  -- observation_field_stale below compares with EXCEPT, which is positional
  -- too — so a TEXT column added in the middle swaps silently with
  -- sample_number_raw and the alarm built for exactly that cannot see it.
  list_filter(o.j.ofvs, lambda j: j ->> '$.name' = 'OBA Collection Method')[1] ->> '$.value'             AS collection_method_raw,
  -- The locality text, private-preferred, exactly as the coordinate rule and
  -- observation_place prefer their private forms: iNaturalist withholds
  -- place_guess on a private observation and delivers private_place_guess
  -- instead when the reader is trusted. Unexercised by the dev corpus, which
  -- was synced without trust (0 of 63,280 loads carry it) — carried because
  -- the reference implementation reads it first and a minted sample's
  -- locality is derived from it (observation_locality, schema/108).
  nullif(o.j.private_place_guess, '')                                    AS private_place_guess,
  -- The floral host's rank, which decides whether its name is italicised.
  -- Not a nicety: TaxonName derives italics from rank because the string
  -- cannot be read for it — 'Onagraceae' (family, upright) and
  -- 'Chamaenerion' (genus, italic) are both one word, and ~1,500 hosts in
  -- the corpus sit at tribe, family, subfamily or subtribe, where italics
  -- would be wrong. Already whitelisted by the sync and sitting in every
  -- stored load; this view simply never read it.
  o.j.taxon.rank                                                         AS host_taxon_rank,
  -- The observer's own notes (beeline-hza): iNaturalist's `description`, the
  -- free text under an observation. Blank counts as absent, as it does for
  -- the sample number above — a volunteer who opened the box and typed
  -- nothing has said nothing, and an empty string displayed is worse than no
  -- row at all.
  --
  -- Verbatim, and stored as written. The text can contain markdown and HTML,
  -- which is a display problem and not a storage one: whoever renders it
  -- escapes it (src/app/views/record.tsx). Rewriting it here would make the
  -- store disagree with iNaturalist about what the collector said, which is
  -- the one thing this column exists to record.
  -- Blank counts as absent, but the value stored is the ORIGINAL, not the
  -- trimmed one: trim() is the blankness TEST and never the stored
  -- expression. nullif(trim(x), '') would store x with its leading and
  -- trailing whitespace removed, which is a small edit to what the collector
  -- typed, and this column's whole claim is that it makes none (CodeRabbit,
  -- #83).
  CASE WHEN trim(coalesce(o.j.description, '')) = ''
       THEN NULL
       ELSE o.j.description END                                            AS notes,
  -- Whether a sample-number field is attached at all, blank or not
  -- (beeline-a04). sample_number_raw above treats blank as absent, and that
  -- is right for the number, but it loses the one thing a blank says: the
  -- three synced projects are traditional ones that REQUIRE 'sampleId' to
  -- join, and an empty value satisfies the requirement. So an observation in
  -- the project with the field attached and empty was put there as a
  -- collection record by someone who left the number for later — 34 in the
  -- open season on the dev store, against 100 settled, none of them samples.
  coalesce(len(list_filter(o.j.ofvs, lambda j: j ->> '$.name' IN ('sampleId', 'sample id'))) > 0, false)
                                                                         AS sample_number_field_attached
FROM (SELECT inat_id, json_transform(content, '{
        "observed_on": "VARCHAR",
        "geojson": {"coordinates": "JSON[]"},
        "private_geojson": {"coordinates": "JSON[]"},
        "positional_accuracy": "JSON",
        "public_positional_accuracy": "JSON",
        "geoprivacy": "VARCHAR",
        "taxon_geoprivacy": "VARCHAR",
        "viewer_trusted_by_observer": "JSON",
        "user": {"id": "JSON", "login": "VARCHAR"},
        "place_guess": "VARCHAR",
        "private_place_guess": "VARCHAR",
        "taxon": {"id": "JSON", "name": "VARCHAR", "rank": "VARCHAR", "ancestor_ids": "JSON"},
        "quality_grade": "VARCHAR",
        "description": "VARCHAR",
        "ofvs": "JSON[]"
      }') AS j
      FROM observation_current) o;

-- The two sample-number fields disagreeing on one observation.
--
-- sample_number_raw above prefers 'sampleId', and a preference is only honest
-- if the thing it overrules is visible. Empty today: of the 31 observations
-- carrying both fields, 17 have a value in each and all 17 agree. (The other
-- 14 have a blank on one side, which is not a disagreement and is handled
-- above by treating blank as absent — the two were conflated when this was
-- first written, and the 14 was reported here as a conflict count.) A view
-- rather than a QC rule because it is
-- about an observation, and a finding is keyed to a sample (schema/050) —
-- most of these have no sample yet, which is the whole of beeline-oyq.
CREATE VIEW observation_sample_number_conflict AS
SELECT o.inat_id, modern.value AS sample_id_value, legacy.value AS sample_id_2018_value
FROM observation_current o,
LATERAL (SELECT (SELECT j.j ->> '$.value'
                 FROM (SELECT unnest(CAST(json_extract(o.content, '$.ofvs') AS JSON[])) AS j) j
                 WHERE j.j ->> '$.name' = 'sampleId' LIMIT 1) AS value) modern,
LATERAL (SELECT (SELECT j.j ->> '$.value'
                 FROM (SELECT unnest(CAST(json_extract(o.content, '$.ofvs') AS JSON[])) AS j) j
                 WHERE j.j ->> '$.name' = 'sample id' LIMIT 1) AS value) legacy
WHERE nullif(trim(modern.value), '') IS NOT NULL
  AND nullif(trim(legacy.value), '') IS NOT NULL
  AND trim(modern.value) <> trim(legacy.value);

-- Whether the stored projection still says what shredding the loads would.
--
-- observation_field (schema/060) keeps a view's output (as do observation_place
-- and observation_locality, schema/065), and the whole of its correctness is that a refresh ran. Nothing in the
-- engine enforces that: a sync that wrote loads and skipped the refresh, or
-- a store whose loads were inserted by hand, leaves three QC rules reading
-- an older answer with no way to tell. So the disagreement gets a name, the
-- same way sample_elevation_stale names an elevation about somewhere else
-- (schema/170) — and for the same reason, that correctness living in every
-- writer remembering is correctness one new writer can drop.
--
-- Symmetric: a row shredded differently, a load with no row, and a row whose
-- observation is gone are all staleness, and EXCEPT treats NULLs as equal,
-- which is what comparing two projections of the same JSON wants. A test
-- asserts it empty after a sync, and the nightly's last step fails the run
-- when it is not (checkObservationFields, beeline-pw1q.2); nothing reads it
-- at request time, so its cost is the shred it is checking.
CREATE VIEW observation_field_stale AS
SELECT inat_id FROM (
  SELECT * FROM observation_current_fields
  EXCEPT
  SELECT * FROM observation_field
) missing
UNION
SELECT inat_id FROM (
  SELECT * FROM observation_field
  EXCEPT
  SELECT * FROM observation_current_fields
) extra;

-- Where an observation says it was, believed true (beeline-942, moved here
-- from a temp table in ingest/promote-observations.sql so that promotion and
-- the sample page read one definition). Trust is evidenced by the PRESENCE
-- of private coordinates in the projection: viewer_trusted_by_observer
-- signals only personal trust, and project-level trust delivers
-- private_geojson with that flag false. An unobscured observation's public
-- coordinates are true by definition. Obscured without private coordinates
-- yields no row — deliberately shifted pairs never enter the sample layer.
-- The private pair is used only whole: a half-present pair (never seen from
-- the API, but ruinous if mixed) falls back to the public coordinates.
CREATE VIEW observation_location AS
SELECT f.inat_id,
       CASE WHEN f.private_latitude IS NOT NULL AND f.private_longitude IS NOT NULL
            THEN 'inat_trusted' ELSE 'inat_public' END AS source,
       CASE WHEN f.private_latitude IS NOT NULL AND f.private_longitude IS NOT NULL
            THEN f.private_latitude ELSE f.latitude END   AS latitude,
       CASE WHEN f.private_latitude IS NOT NULL AND f.private_longitude IS NOT NULL
            THEN f.private_longitude ELSE f.longitude END AS longitude,
       f.positional_accuracy                              AS coordinate_uncertainty_m
FROM observation_field f
WHERE (f.private_latitude IS NOT NULL AND f.private_longitude IS NOT NULL)
   OR (f.latitude IS NOT NULL AND f.longitude IS NOT NULL
       AND nullif(f.geoprivacy, 'open') IS NULL
       AND nullif(f.taxon_geoprivacy, 'open') IS NULL);
COMMENT ON VIEW observation_location IS 'Per observation with believed-true coordinates: the private pair where trust delivers one, else the public pair of an unobscured observation, with its source and uncertainty. Promotion writes it onto linked samples; nothing is here for an obscured observation without trust.';

-- A linked sample whose geoprivacy flags no longer say what its observation
-- does (beeline-ni5m.8). sample.geoprivacy and sample.taxon_geoprivacy are
-- a copy of the projection: observation promotion rewrites them from
-- observation_field on every pass, legacy promotion never writes them, and
-- they are kept on the sample so the QC rules and the listings — which
-- decide from them whether a location is withheld — need not join the
-- projection. Every other copy the store keeps has a view naming
-- disagreement (sample_elevation_stale, specimen_field_number_stale, the
-- override views, animal_ecdysis_stale, observation_field_stale), for the
-- reason those give: correctness that lives in a writer remembering is
-- correctness one new writer can drop, and an unrefreshed column is not a
-- visibly broken one. This is that view for the flags, and it is the
-- predicate promotion's UPDATE reads (ingest/promote-observations.sql), so
-- "moved" is stated once. iNaturalist sends 'open' as a string where the
-- sample vocabulary is NULL; the join is inner, since a sample whose
-- observation is gone from the projection keeps its flags by the writer's
-- own rule. Asserted empty after promotion by test.
CREATE VIEW sample_geoprivacy_stale AS
SELECT s.entity_id AS sample_id,
       s.geoprivacy, s.taxon_geoprivacy,
       nullif(f.geoprivacy, 'open')       AS observation_geoprivacy,
       nullif(f.taxon_geoprivacy, 'open') AS observation_taxon_geoprivacy
FROM sample s
JOIN observation_field f ON f.inat_id = s.inat_observation_id
WHERE s.geoprivacy       IS DISTINCT FROM nullif(f.geoprivacy, 'open')
   OR s.taxon_geoprivacy IS DISTINCT FROM nullif(f.taxon_geoprivacy, 'open');
COMMENT ON VIEW sample_geoprivacy_stale IS 'Linked samples whose geoprivacy or taxon_geoprivacy disagrees with their observation''s projection: the flags are a copy promotion rewrites, and this names a copy a writer left behind. Empty after every observation promotion; what that promotion''s flag statement updates.';

-- The floral host an observation names, as a sample is to take it
-- (beeline-rfkj.11): observation_field's host columns, except that a taxon
-- in inat_taxon_not_a_host (Homo sapiens, a user's flag) is no host at all,
-- so every column is NULL, as for an observation with no taxon. Minting
-- (ingest/mint-samples.sql), the QC rule on the host
-- (qc_rule_non_tracheophyte_host) and the dashboard's unminted observations
-- read this and not observation_field, so the three agree; observation_field
-- stays a faithful copy of the load.
CREATE VIEW observation_host AS
SELECT f.inat_id,
       CASE WHEN x.inat_taxon_id IS NULL THEN f.host_taxon_id END        AS host_taxon_id,
       CASE WHEN x.inat_taxon_id IS NULL THEN f.host_taxon_name END      AS host_taxon_name,
       CASE WHEN x.inat_taxon_id IS NULL THEN f.host_taxon_rank END      AS host_taxon_rank,
       CASE WHEN x.inat_taxon_id IS NULL THEN f.host_is_tracheophyte END AS host_is_tracheophyte
FROM observation_field f
LEFT JOIN inat_taxon_not_a_host x ON x.inat_taxon_id = f.host_taxon_id;
COMMENT ON VIEW observation_host IS 'Each observation''s floral host as a sample takes it: observation_field''s host_taxon_id, host_taxon_name, host_taxon_rank and host_is_tracheophyte, all NULL where the taxon is one that means no host (inat_taxon_not_a_host). What minting, qc_rule_non_tracheophyte_host and the dashboard read.';
