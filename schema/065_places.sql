-- iNaturalist's places, cached.
--
-- An observation carries `place_ids` — the places iNat stamped it with — and
-- `place_guess`, which is free text a volunteer typed ('Leach Botanical
-- Garden', 'Parkrose community orchard', '3334 NW Covey Run, Corvallis, OR
-- 97330, USA'). Only the first can answer "which state is this in", and it
-- answers with an id, so something has to know what an id means. That is this
-- table (beeline-2yt).
--
-- Why a cache rather than a lookup at read time: the ids are stable, the
-- corpus holds 2,556 distinct ones, and the alternative is an outbound HTTP
-- call inside promotion. Refreshed by `pnpm inat:fetch-places`
-- (src/fetch-places.ts), which fetches only ids it has never seen.
--
-- Not an entity (ADR 0002): nothing anchors on a place. No finding is about
-- one, no correction names one — it is reference data keyed by what it
-- describes, the same argument observation_field (schema/060) makes.
--
-- Deliberately not the whole place record. iNat returns geometry for every
-- place, which is megabytes and which nothing here reads: geography assigns
-- an atlas by *lookup, never a computation* (schema/010), so the polygons
-- would be storage with no reader.
CREATE TABLE inat_place (
  inat_place_id      BIGINT PRIMARY KEY,
  name               TEXT NOT NULL,
  admin_level        INTEGER,
  ancestor_place_ids BIGINT[],
  fetched_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE inat_place IS 'iNaturalist places, cached so an observation''s place_ids can be read as country/state/county without an HTTP call inside promotion. Reference data, not an entity (ADR 0002): nothing anchors on a place.';
COMMENT ON COLUMN inat_place.admin_level IS 'iNat''s administrative rank: 0 country, 10 state/province, 20 county. NULL for the majority — ecoregions, parks, and the user-drawn places that make up most of an observation''s place_ids ("Willamette Valley EcoRegion", "Total Solar Eclipse 2017 Path of Totality"). Nullable because that is the common case, not an omission.';
COMMENT ON COLUMN inat_place.ancestor_place_ids IS 'Self-inclusive, and NULL on the continent-sized places that have no ancestors. Carried so a place can be told which country it is under without a second fetch — the discriminator between Georgia the state and Georgia the country.';
COMMENT ON COLUMN inat_place.fetched_at IS 'When this row was read from iNat. Places change shape and get merged upstream; nothing re-reads them on a schedule yet, so this is what would say how stale the answer is.';

-- The place ids iNaturalist was asked for and did not return.
--
-- Places get merged and deleted upstream while an observation keeps naming
-- the old id: /v1/places/{id} answers such an id with HTTP 200 and an empty
-- results array, not a 404. Three of them were on the corpus when this was
-- added (beeline-0oj) — 117476 alone, a curated area around Burns, Oregon
-- that somebody deleted, is on 4,127 observations. Without this table
-- inat_place_uncached could never be empty, the fetcher spent one request per
-- run re-asking, and nothing could use that view as a "cache is complete"
-- check.
--
-- A separate table rather than a placeholder row in inat_place, because
-- observation_place reads inat_place and a placeholder would let it answer
-- confidently about a place that is gone. Here, "uncached" means "not yet
-- tried" and an id in this table means "tried and gone". Nothing re-asks on a
-- schedule; deleting a row is how to ask again. Costs nothing on the corpus:
-- the observations naming the three dead ids still resolve through their
-- other place ids.
CREATE TABLE inat_place_absent (
  inat_place_id BIGINT PRIMARY KEY,
  asked_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE inat_place_absent IS 'Place ids iNaturalist was asked for and did not return — merged or deleted upstream while an observation still names them. Subtracted from inat_place_uncached so "uncached" means "not yet tried" and the fetcher stops re-asking; delete a row to ask again. Kept apart from inat_place so observation_place never reads a placeholder as a place.';
COMMENT ON COLUMN inat_place_absent.asked_at IS 'When iNat was last asked and answered without it. A place can in principle come back (an undeleted or re-created id), so this is what would say how old the verdict is.';

-- The stored forms of two derivations (beeline-amdt.8): where each observation
-- is, and which part of its place guess is its locality. The definitions are
-- the views observation_current_place (schema/107) and
-- observation_current_locality (schema/108); these tables take the names the
-- readers already use. They are in a 0xx file so the 1xx views can read them.
--
-- Column types are exactly those the views had, because a reader binds
-- whatever type a name has and quietly returns it: an INTEGER where a BIGINT
-- was returned changes what JavaScript receives.
--
-- Written only by refreshObservationDerivations (src/refresh-observation-fields.ts),
-- by MERGE, never by deleting and inserting again (see that file).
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
