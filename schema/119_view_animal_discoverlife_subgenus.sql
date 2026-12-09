-- Where Discover Life would file each species of the tree, among the
-- subgenera (beeline-pcno, beeline-2zst). The filing reads it: animal_filing_rule
-- (schema/119_view_animal_filing_rule.sql) files each placed species under the
-- subgenus node named by target_name, and src/file-animals.ts creates the nodes
-- that are missing. ADR 0010 says why Discover Life decides this and Ecdysis
-- does not.
--
-- One row for every species in the tree. A species is matched by its name to
-- Discover Life's names (schema/026): accepted rows are preferred, and the
-- synonym rows are read, through their accepted name, only when no accepted
-- row has the name. Only a row whose genus is the genus node the species is
-- filed under counts. If the rows that remain give the species more than one
-- subgenus (counting no subgenus as one of them) it gets none, and the
-- outcome says so.
--
-- While discoverlife_name is empty every species has the outcome not_loaded,
-- as animal_ecdysis says 'not loaded' of an empty thesaurus: an empty table is
-- never read as Discover Life having none of the names.
--
-- Discover Life's spelling of a subgenus is cleaned here and nowhere else: a
-- trailing _sensu_lato (or ' sl') is dropped from the subgenus and from the
-- genus the species is compared with, and Uncertain means no subgenus. The
-- target is written 'Genus (Subgenus)', as animal.scientific_name and
-- ecdysis_taxon.name write one. Whether the tree already has that node, and
-- the Ecdysis id the store's own match would give it (animal_ecdysis_match,
-- schema/118): the one name at rank subgenus and that spelling, an accepted
-- name preferred over a synonym, with an id only where one remains. A node
-- the tree does not have yet takes the same rule, read from ecdysis_taxon.
CREATE VIEW animal_discoverlife_subgenus AS
WITH species AS (
  SELECT s.entity_id AS species_id, s.scientific_name AS species_name, s.ecdysis_tid,
         g.entity_id AS genus_id, g.scientific_name AS genus_name
  FROM animal_tree s
  LEFT JOIN animal_tree p ON p.entity_id = s.filed_under_id
  LEFT JOIN animal_tree g ON g.entity_id = CASE WHEN p.rank = 'subgenus' THEN p.filed_under_id ELSE p.entity_id END
                         AND g.rank = 'genus'
  WHERE s.rank = 'species'
),
preferred AS (
  SELECT name,
         CASE WHEN count(*) FILTER (WHERE relation = 'accepted') > 0 THEN 'accepted' ELSE 'synonym' END AS relation
  FROM discoverlife_name
  WHERE rank = 'species' AND relation IN ('accepted', 'synonym')
  GROUP BY name
),
candidate AS (
  SELECT sp.species_id, sp.genus_name, regexp_replace(d.genus, '(_sensu_lato| sl)$', '') AS genus, p.relation,
         nullif(regexp_replace(d.subgenus, '(_sensu_lato| sl)$', ''), 'Uncertain') AS subgenus
  FROM species sp
  JOIN preferred p ON p.name = sp.species_name
  JOIN discoverlife_name d ON d.name = p.name AND d.relation = p.relation AND d.rank = 'species'
),
judged AS (
  SELECT species_id,
         count(*) FILTER (WHERE genus = genus_name) AS in_genus,
         count(DISTINCT coalesce(subgenus, '')) FILTER (WHERE genus = genus_name) AS distinct_subgenera,
         min(subgenus) FILTER (WHERE genus = genus_name) AS subgenus,
         min(relation) AS matched_by
  FROM candidate
  GROUP BY species_id
),
outcome AS (
  SELECT sp.*, j.subgenus, j.matched_by,
         CASE WHEN j.species_id IS NOT NULL AND j.in_genus > 0 AND j.distinct_subgenera = 1 AND j.subgenus IS NOT NULL
              THEN concat(sp.genus_name, ' (', j.subgenus, ')') END AS target_name,
         CASE
           WHEN NOT EXISTS (SELECT 1 FROM discoverlife_name) THEN 'not_loaded'
           WHEN j.species_id IS NULL THEN 'absent'
           WHEN j.in_genus = 0 THEN 'other_genus'
           WHEN j.distinct_subgenera > 1 THEN 'ambiguous'
           WHEN j.subgenus IS NULL THEN 'no_subgenus'
           ELSE 'placed'
         END AS outcome
  FROM species sp
  LEFT JOIN judged j ON j.species_id = sp.species_id
),
ecdysis_subgenus AS (
  SELECT t.name, p.status, CASE WHEN count(*) = 1 THEN min(t.tid) END AS tid
  FROM ecdysis_taxon t
  JOIN (SELECT name,
               CASE WHEN count(*) FILTER (WHERE status = 'accepted') > 0 THEN 'accepted' ELSE 'synonym' END AS status
        FROM ecdysis_taxon
        WHERE rank = 'subgenus'
        GROUP BY name) p ON p.name = t.name AND p.status = t.status
  WHERE t.rank = 'subgenus'
  GROUP BY t.name, p.status
)
SELECT o.species_id, o.species_name, o.genus_id, o.genus_name, o.outcome, o.matched_by,
       CASE WHEN o.outcome = 'placed' THEN o.subgenus END AS subgenus,
       o.target_name,
       n.entity_id AS target_animal_id,
       CASE WHEN o.target_name IS NOT NULL THEN coalesce(e.status, 'absent') END AS target_ecdysis_standing,
       coalesce(m.tid, e.tid) AS target_ecdysis_tid,
       pp.name AS ecdysis_subgenus
FROM outcome o
LEFT JOIN animal n ON n.rank = 'subgenus' AND n.scientific_name = o.target_name
LEFT JOIN animal_ecdysis_match m ON m.entity_id = n.entity_id
LEFT JOIN ecdysis_subgenus e ON e.name = o.target_name
LEFT JOIN ecdysis_taxon et ON et.tid = o.ecdysis_tid
LEFT JOIN ecdysis_taxon ea ON ea.tid = coalesce(et.accepted_tid, et.tid)
LEFT JOIN ecdysis_taxon pp ON pp.tid = ea.parent_tid AND pp.rank = 'subgenus';
COMMENT ON VIEW animal_discoverlife_subgenus IS 'Where Discover Life would file each species of the tree among the subgenera, one row per species (beeline-pcno). outcome: not_loaded (the checklist is not loaded, so nothing is known), placed (one subgenus in the species'' own genus), no_subgenus (matched in its genus, but Discover Life gives none or Uncertain), ambiguous (the matching rows disagree), other_genus (Discover Life has the name only in another genus) or absent (the checklist is loaded and no row has the name). matched_by says whether the rows read were accepted ones or synonym rows (read through their accepted name). target_name is ''Genus (Subgenus)'' for a placed species, with the _sensu_lato or sl marker dropped from the subgenus, and from Discover Life''s genus before it is compared with the tree''s; target_animal_id is the tree''s node of that name at rank subgenus where it has one; target_ecdysis_standing and target_ecdysis_tid say what Ecdysis makes of the name, by the same rule as animal_ecdysis_match; ecdysis_subgenus is the subgenus Ecdysis files the species under (through its accepted name, where the species holds a synonym''s id), for comparison. animal_filing_rule files each placed species under its target (ADR 0010).';
