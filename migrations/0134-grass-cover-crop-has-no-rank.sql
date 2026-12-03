-- Data only, no schema change (beeline-nju9, Peter, 2026-12-02): the one host
-- with no iNaturalist id that is filed as an order, 'Grass cover crop', gets no
-- rank.
--
-- Old Beeline gave it no rank (taxonRankPlant '-'). Promotion takes a legacy
-- host's rank from the plant column its name sat in, and this name sat in
-- orderPlant, so it became 'order' (ingest/promote-legacy.sql:723-733). The
-- name is no taxon at any rank. A sample's history does not record a host's
-- rank, so this change shows in no sample's history. Labels never print the
-- host, so nothing needs reprinting.
--
-- Guarded by name, rank and the absence of an id, so a store without the row,
-- or one that already has it fixed, is left as it is; running it twice changes
-- nothing.
UPDATE sample
SET host_rank = NULL
WHERE host_inat_taxon_id IS NULL
  AND host_name_as_observed = 'Grass cover crop'
  AND host_rank = 'order';
