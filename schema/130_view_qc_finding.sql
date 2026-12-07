-- Most rules report prose, and one reports a taxon: detail_taxon_name and
-- detail_taxon_rank are what a finding whose detail is a scientific name says
-- instead of spelling it into `details`, so the view can set it as a name
-- rather than as a machine value (beeline-dys, schema/120). NULL on every
-- other rule, which is why the thirteen of them are wrapped rather than each
-- carrying two casts: the NULLs belong in one place, and a new prose rule
-- stays one line.
CREATE VIEW qc_finding AS
SELECT sample_id, specimen_id, rule_name, details,
       CAST(NULL AS TEXT) AS detail_taxon_name,
       CAST(NULL AS TEXT) AS detail_taxon_rank
FROM (
  SELECT * FROM qc_rule_missing_required_field
  UNION ALL SELECT * FROM qc_rule_missing_recommended_field
  UNION ALL SELECT * FROM qc_rule_obscured_no_true_coordinates
  UNION ALL SELECT * FROM qc_rule_locality_format
  UNION ALL SELECT * FROM qc_rule_place_unabbreviated
  UNION ALL SELECT * FROM qc_rule_place_unrecognised
  UNION ALL SELECT * FROM qc_rule_coordinate_uncertainty
  UNION ALL SELECT * FROM qc_rule_coordinate_out_of_region
  UNION ALL SELECT * FROM qc_rule_sample_number
  UNION ALL SELECT * FROM qc_rule_count_mismatch
  UNION ALL SELECT * FROM qc_rule_count_below_printed
  UNION ALL SELECT * FROM qc_rule_observation_missing_upstream
  UNION ALL SELECT * FROM qc_rule_observation_date_differs
  UNION ALL SELECT * FROM qc_rule_staff_hold
  -- Stored ingestion-time findings join the derived ones (schema/050).
  UNION ALL SELECT sample_id, CAST(NULL AS INTEGER) AS specimen_id, rule_name, details
  FROM sample_promotion_finding
) prose
UNION ALL SELECT * FROM qc_rule_non_tracheophyte_host;

-- Every finding names its sample. One that is about a single specimen names
-- the specimen as well, in specimen_id, and its sample beside it: a rule
-- written over `specimen` has sample_id to hand. No rule is about a specimen
-- yet.
--
-- The findings that count against a sample: all of them, less the ones staff
-- have waived. Everything that asks "what is wrong with this sample" —
-- printability (schema/140), the listings' flag chips (src/app/listings.ts)
-- and the sample page (src/app/record.ts) — reads this, so there is one
-- definition rather than one per caller (beeline-2c3.29).
--
-- Until beeline-poon a finding about a specimen left sample_id NULL, and this
-- view found the sample through the specimen: coalesce(f.sample_id,
-- sp.sample_id). A filter on that expression cannot be handed down to the
-- rules, so a sample page asking for one sample's findings worked out every
-- sample's: 177 ms against 23 on production's store of 2026-11-17, and most
-- of the 23 is planning a query this wide, not running it. With the sample
-- on every finding, a filter on ONE sample id reaches each rule's own
-- tables. That held for every rule but duplicate_sample_number until
-- beeline-vwbd (its NOT EXISTS hid specimen_on_paper from the filter: 53 to
-- 82 ms for one sample against 9 to 17 after). A filter on a SET of ids, such
-- as a listing page's 50 samples, does not reach the tables that rule's first
-- case (samples sharing a collector, date and number) matches against: that
-- case still reads every sample's key, 60 to 80 ms on production's store of
-- 2026-12-06, so a page's flags pay it whatever the rewrite.
--
-- A finding staff have waived is not here (beeline-1kb.9, schema/050): not
-- on the front page, not in a listing's chips, and not blocking printing.
-- Only while the waiver is in force — the flag still says what it said when
-- it was waived, as the applier last checked — and never for a rule in
-- qc_rule_unwaivable. Matched on the sample and the rule alone, so no reader
-- pays for a finding's text. The waiver itself is shown on the sample page,
-- read from sample_qc_waiver.
CREATE VIEW sample_qc_finding AS
SELECT f.sample_id,
       f.specimen_id,
       f.rule_name,
       f.details,
       f.detail_taxon_name,
       f.detail_taxon_rank
FROM qc_finding f
WHERE NOT EXISTS (
  SELECT 1 FROM sample_qc_waiver w
  WHERE w.sample_id = f.sample_id
    AND w.rule_name = f.rule_name
    AND w.in_force
    AND NOT EXISTS (SELECT 1 FROM qc_rule_unwaivable u WHERE u.name = w.rule_name));
