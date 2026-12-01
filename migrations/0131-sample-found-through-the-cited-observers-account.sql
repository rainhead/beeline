-- Migration for schema/108_views_minting.sql (beeline-v0j): an existing sample
-- is found through two iNaturalist accounts, its first collector's and the
-- one that posted the observation it cites, so that staff can change the
-- first collector of a sample that cites an observation (two households share
-- one login) without the observer's other observations losing their match.
--
-- sample_mint_group gains a column (user_id), so the views that read it are
-- dropped, dependents first, and made again as schema/108 states them.
-- sample_multi_observation and sample_claiming_observation keep their columns
-- and are replaced in place. Nothing is promoted here: on production's copy of
-- 2026-12-01 no existing sample gains a claim or a match from the change.

DROP VIEW IF EXISTS sample_mint_pending;
DROP VIEW IF EXISTS sample_mint_free_link;
DROP VIEW IF EXISTS sample_mint_ambiguous;
DROP VIEW IF EXISTS sample_mint_match;
DROP VIEW IF EXISTS sample_mint_group;

CREATE VIEW sample_match_account AS
SELECT pc.sample_id, a.inat_user_id AS user_id
FROM sample_primary_collector pc
JOIN inat_account a ON a.person_id = pc.person_id
UNION
SELECT s.entity_id AS sample_id, f.user_id
FROM sample s
JOIN observation_field f ON f.inat_id = s.inat_observation_id
WHERE f.user_id IS NOT NULL;
COMMENT ON VIEW sample_match_account IS 'The iNaturalist accounts through which a sample''s observations are found: its first collector''s account, and the account that posted the observation the sample cites. One row per sample and account; minting, claims and the several-observations check read it in place of the first collector''s account alone (beeline-v0j).';

CREATE VIEW sample_mint_group AS
SELECT a.person_id,
       c.user_id,
       c.sample_number,
       c.observed_on,
       CAST(1 AS INTEGER)               AS observations,
       c.inat_id                        AS lead_inat_id,
       c.specimen_count
FROM observation_sample_candidate c
JOIN inat_account a ON a.inat_user_id = c.user_id
WHERE NOT EXISTS (SELECT 1 FROM sample s WHERE s.inat_observation_id = c.inat_id)
  AND NOT EXISTS (SELECT 1 FROM sample_legacy_observation lo WHERE lo.inat_observation_id = c.inat_id);
COMMENT ON VIEW sample_mint_group IS 'Unlinked collection records, one per observation, each the sample it will become: one observation is one sample (beeline-0199). person_id is the observer''s person, who becomes the new sample''s first collector, and user_id is the observer''s iNaturalist account, by which an existing sample is matched (sample_match_account). lead_inat_id is the observation; an observation an imported sample''s legacy records came from is excluded, since those specimens are on pins already.';

CREATE VIEW sample_mint_match AS
SELECT g.person_id, g.sample_number, g.observed_on, g.lead_inat_id,
       s.entity_id AS sample_id,
       s.inat_observation_id
FROM sample_mint_group g
JOIN sample_match_account ma ON ma.user_id = g.user_id
JOIN sample s ON s.entity_id = ma.sample_id
             AND s.sample_number = g.sample_number
             AND g.observed_on BETWEEN s.date_start AND s.date_end;
COMMENT ON VIEW sample_mint_match IS 'A group of unlinked observations against the existing sample it is already recorded as, keyed on the observer''s account (the sample''s first collector''s, or that of the observation it cites: sample_match_account), the sample number, and the observed date falling inside the sample''s date range.';

CREATE VIEW sample_mint_ambiguous AS
SELECT person_id, sample_number, observed_on, lead_inat_id,
       CAST(count(*) AS INTEGER) AS samples,
       array_to_string(list_sort(list(sample_id)), ' | ') AS sample_ids
FROM sample_mint_match
WHERE inat_observation_id IS NULL
GROUP BY person_id, sample_number, observed_on, lead_inat_id
HAVING count(*) > 1;
COMMENT ON VIEW sample_mint_ambiguous IS 'An unlinked observation matching two or more existing samples that cite none: neither linked nor minted, since picking one silently would be worse than saying so. Samples already citing another observation do not count — they are other collecting events, and the observation is minted beside them (beeline-0199).';

CREATE VIEW sample_mint_free_link AS
SELECT sample_id, lead_inat_id, person_id, sample_number, observed_on
FROM (
  SELECT m.sample_id, m.lead_inat_id, m.person_id, m.sample_number, m.observed_on,
         row_number() OVER (PARTITION BY m.sample_id ORDER BY m.lead_inat_id) AS rn
  FROM sample_mint_match m
  WHERE m.inat_observation_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM sample_mint_ambiguous a WHERE a.lead_inat_id = m.lead_inat_id)
    -- A sample entered in Beeline is its own record (Beeline is its only one),
    -- and one staff released for printing has had its count and place vouched
    -- for: linking an observation would make its number, count and locality
    -- follow iNaturalist and undo that (beeline-3vs.7). Both stay in
    -- sample_mint_match, so sample_mint_pending still refuses to mint a second
    -- sample beside them.
    AND NOT EXISTS (SELECT 1 FROM sample_entry e WHERE e.sample_id = m.sample_id)
    AND NOT EXISTS (SELECT 1 FROM sample_print_release r WHERE r.sample_id = m.sample_id)
) ranked
WHERE rn = 1;
COMMENT ON VIEW sample_mint_free_link IS 'An existing sample, neither one entered in Beeline nor one staff released for printing, that cites no observation and whose collector, number and date range an unlinked observation matches: the link is free, and it is what carries believed-true coordinates and geoprivacy onto a record the legacy dump supplied without them.';

CREATE VIEW sample_mint_pending AS
SELECT g.*
FROM sample_mint_group g
WHERE NOT EXISTS (SELECT 1 FROM sample_mint_match m
                  WHERE m.lead_inat_id = g.lead_inat_id
                    AND (m.inat_observation_id IS NULL
                         OR EXISTS (SELECT 1 FROM printed_sample p WHERE p.sample_id = m.sample_id)));
COMMENT ON VIEW sample_mint_pending IS 'The samples ingest/mint-samples.sql will create on its next run, one per observation: an observation matching no existing sample, or only unprinted ones citing other observations (beeline-0199). One matching a sample citing nothing, or a printed sample, is not minted.';

CREATE OR REPLACE VIEW sample_multi_observation AS
SELECT s.entity_id AS sample_id, s.inat_observation_id AS cited_inat_id,
       CAST(count(*) AS INTEGER) AS other_observations,
       CAST(sum(c.specimen_count) AS INTEGER) AS other_specimen_count
FROM sample s
JOIN sample_match_account ma ON ma.sample_id = s.entity_id
JOIN observation_sample_candidate c ON c.user_id = ma.user_id
                                   AND c.sample_number = s.sample_number
                                   AND c.observed_on BETWEEN s.date_start AND s.date_end
WHERE s.inat_observation_id IS NOT NULL
  AND c.inat_id <> s.inat_observation_id
GROUP BY s.entity_id, s.inat_observation_id;
COMMENT ON VIEW sample_multi_observation IS 'A sample more than one observation claims, which is a collector error (beeline-0199). It cites one; a scalar link cannot say more. This is what explains a count_mismatch finding on a sample whose count is the total over all of them.';

CREATE OR REPLACE VIEW sample_claiming_observation AS
SELECT now_claims.sample_id, now_claims.inat_id
FROM (
  SELECT s.entity_id AS sample_id, c.inat_id
  FROM sample s
  JOIN sample_match_account ma ON ma.sample_id = s.entity_id
  JOIN observation_sample_candidate c ON c.user_id = ma.user_id
                                     AND c.sample_number = s.sample_number
                                     AND c.observed_on = s.date_start
  WHERE s.date_end = s.date_start
  UNION ALL
  SELECT s.entity_id AS sample_id, c.inat_id
  FROM sample s
  JOIN sample_match_account ma ON ma.sample_id = s.entity_id
  JOIN observation_sample_candidate c ON c.user_id = ma.user_id
                                     AND c.sample_number = s.sample_number
                                     AND c.observed_on BETWEEN s.date_start AND s.date_end
  WHERE s.date_end > s.date_start
) now_claims
WHERE NOT EXISTS (SELECT 1 FROM sample other
                  WHERE other.inat_observation_id = now_claims.inat_id
                    AND other.entity_id <> now_claims.sample_id)
UNION
SELECT sample_id, inat_observation_id FROM sample_legacy_observation;
COMMENT ON VIEW sample_claiming_observation IS 'Each iNaturalist observation that claims a sample: the observations of its first collector''s account and of the account that posted the observation it cites (sample_match_account) carrying its number on its dates now, and those its legacy records came from (sample_legacy_observation). A cited observation since renumbered claims it no longer.';

