-- Migration for schema/120_views_qc_rules.sql and schema/130_view_qc_finding.sql:
-- the duplicate_sample_number rule answers for one sample without working out
-- which of all the specimens are on paper (beeline-vwbd).
--
-- No finding changes. The rule's "no specimen of it is on paper" test is a
-- LEFT JOIN that found nothing in place of NOT EXISTS, which lets a filter on
-- sample_id reach specimen_on_paper. The rows are the same before and after
-- over the whole of last night's store; the schema file gives the figures.
-- The view has no COMMENT ON VIEW, before or after.

CREATE OR REPLACE VIEW qc_rule_sample_number AS
SELECT c.sample_id,
       CAST(NULL AS INTEGER) AS specimen_id,
       'duplicate_sample_number' AS rule_name,
       string_agg(c.details, '; ' ORDER BY c.details) AS details
FROM sample_number_conflict c
LEFT JOIN specimen_on_paper p ON p.sample_id = c.sample_id
WHERE p.sample_id IS NULL
GROUP BY c.sample_id;
