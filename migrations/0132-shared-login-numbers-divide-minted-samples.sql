-- Migration for schema/010_people_atlases.sql and schema/108_views_minting.sql
-- (beeline-nfw2, GitHub #472): a household that shares one iNaturalist login
-- divides its sample numbers between its members, and minting follows the
-- division.
--
-- Adds shared_login_number_range, with no rows: which person holds which
-- numbers is a staff decision, recorded in the person overlay as
-- `shared_login_numbers` and applied with `pnpm person:apply`, as acts_for is.
--
-- sample_mint_group keeps its columns and changes only which person it names,
-- so it is replaced in place; the views that read it (sample_mint_match,
-- sample_mint_ambiguous, sample_mint_free_link, sample_mint_pending) keep
-- their definitions and comments. No sample is changed: with no rows in the
-- table the view answers as before.

CREATE TABLE shared_login_number_range (
  person_id    INTEGER PRIMARY KEY REFERENCES person(entity_id),
  inat_user_id BIGINT NOT NULL,
  number_from  INTEGER NOT NULL,
  number_to    INTEGER,
  granted_by   TEXT,
  CHECK (number_from >= 0),
  CHECK (number_to IS NULL OR number_to >= number_from)
);
COMMENT ON TABLE shared_login_number_range IS 'The part of a shared iNaturalist login''s sample numbers that belongs to one person, for a household that divides numbers between its members (GitHub #472). An observation posted by inat_user_id whose sample number is a whole number from number_from to number_to becomes a sample whose first collector is person_id, not the account''s holder. One row per person. Read only when minting; existing samples are not changed.';
COMMENT ON COLUMN shared_login_number_range.person_id IS 'The person who collects the numbers in the range: someone with no iNaturalist account of their own, who uses the household''s login.';
COMMENT ON COLUMN shared_login_number_range.inat_user_id IS 'The shared login''s iNaturalist user id. Not a foreign key to inat_account: a login nobody holds mints nothing, so a range on it is inert rather than refused.';
COMMENT ON COLUMN shared_login_number_range.number_from IS 'The lowest sample number in the range, read as a whole number. A number written any other way ("A5", "05x") is outside every range.';
COMMENT ON COLUMN shared_login_number_range.number_to IS 'The highest sample number in the range; null means no upper limit.';
COMMENT ON COLUMN shared_login_number_range.granted_by IS 'iNat login of the staff member who set it. Not a foreign key, as person_delegate.granted_by is not.';

CREATE OR REPLACE VIEW sample_mint_group AS
SELECT coalesce(r.person_id, a.person_id) AS person_id,
       c.user_id,
       c.sample_number,
       c.observed_on,
       CAST(1 AS INTEGER)               AS observations,
       c.inat_id                        AS lead_inat_id,
       c.specimen_count
FROM observation_sample_candidate c
JOIN inat_account a ON a.inat_user_id = c.user_id
-- A household that shares a login divides its numbers (shared_login_number_range):
-- a whole number inside a person's range makes that person the first collector.
-- Only a number written wholly in digits counts, so "A5" and "05x" belong to
-- no range and go to the observer. The ranges for one login do not overlap
-- (the overlay refuses that), so the join adds at most one row.
LEFT JOIN shared_login_number_range r
  ON r.inat_user_id = c.user_id
 AND regexp_full_match(c.sample_number, '[0-9]+')
 AND try_cast(c.sample_number AS INTEGER) BETWEEN r.number_from AND coalesce(r.number_to, 2147483647)
WHERE NOT EXISTS (SELECT 1 FROM sample s WHERE s.inat_observation_id = c.inat_id)
  AND NOT EXISTS (SELECT 1 FROM sample_legacy_observation lo WHERE lo.inat_observation_id = c.inat_id);
COMMENT ON VIEW sample_mint_group IS 'Unlinked collection records, one per observation, each the sample it will become: one observation is one sample (beeline-0199). person_id is the person who becomes the new sample''s first collector: the one whose range of a shared login''s numbers holds the sample number (shared_login_number_range), otherwise the observer''s person. user_id is the observer''s iNaturalist account, by which an existing sample is matched (sample_match_account). lead_inat_id is the observation; an observation an imported sample''s legacy records came from is excluded, since those specimens are on pins already.';
