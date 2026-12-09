-- Migration for schema/020, schema/117 and schema/119 (beeline-2zst): the tree files each bee species
-- under the subgenus Discover Life places it in.
--
-- animal_filing gains source (ecdysis or discoverlife) and discoverlife_release, so each row says which
-- reference filed the node. DuckDB accepts ADD COLUMN ... NOT NULL DEFAULT but not a CHECK on an added
-- column (see 0138), so the two values are held by test/subgenus-filing.test.ts. Every row already there
-- came from Ecdysis, which the default says.
--
-- animal_anchor now climbs past a subgenus, so a species filed under one still has its genus as its anchor.
-- animal_filing_rule gains the Discover Life rows and a source column, animal_filing_stale lists the source,
-- and animal_discoverlife_subgenus changes its comment only: the filing now reads it. The views under them
-- need no restating, since a view reads the views below it as they are now. Nothing is filed by this
-- migration: the next taxonomy load, adoption, promotion or pnpm discoverlife:load does that.

ALTER TABLE animal_filing ADD COLUMN source TEXT NOT NULL DEFAULT 'ecdysis';
ALTER TABLE animal_filing ADD COLUMN discoverlife_release TEXT;
COMMENT ON TABLE animal_filing IS 'One row for each node whose parent in effect differs from animal.parent_id: the node is filed under another one. Two sources, one row per node (see source): Ecdysis files a genus under its tribe rather than its family, and Discover Life files a bee species under a subgenus of its own genus (beeline-2zst). Derived from the thesaurus and the checklist by src/file-animals.ts and restated whenever the tree, the thesaurus or the checklist changes; a node that sits where it was created has no row, and a row is deleted when the rule stops reaching its node, except that an unloaded checklist leaves Discover Life''s rows alone. Read through animal_tree, never directly.';
COMMENT ON COLUMN animal_filing.ecdysis_fetched_on IS 'The day of the Ecdysis export the filing was decided against (ecdysis_taxon.fetched_on); NULL on a row whose source is discoverlife.';
COMMENT ON COLUMN animal_filing.source IS 'Where the filing came from: ecdysis (the thesaurus, for subfamilies, tribes and subtribes) or discoverlife (the checklist, for a bee species among the subgenera of its genus).';
COMMENT ON COLUMN animal_filing.discoverlife_release IS 'The release of Discover Life''s checklist the filing was decided against (discoverlife_name.release), such as v57.0; NULL on a row whose source is ecdysis.';
COMMENT ON COLUMN animal_filing.filed_at IS 'When this row was written or last changed, UTC.';

CREATE OR REPLACE VIEW animal_anchor AS
WITH RECURSIVE climb(node_id, cur_id, depth) AS (
  SELECT entity_id, filed_under_id, 1 FROM animal_tree WHERE filed_under_id IS NOT NULL
  UNION ALL
  SELECT climb.node_id, c.filed_under_id, climb.depth + 1
  FROM climb
  JOIN animal_tree c ON c.entity_id = climb.cur_id
  WHERE c.rank IN ('subfamily', 'tribe', 'subtribe', 'subgenus') AND c.filed_under_id IS NOT NULL AND climb.depth < 32
)
SELECT climb.node_id AS entity_id, c.entity_id AS anchor_id, c.ecdysis_tid AS anchor_tid
FROM climb
JOIN animal_tree c ON c.entity_id = climb.cur_id
WHERE c.rank NOT IN ('subfamily', 'tribe', 'subtribe', 'subgenus');
COMMENT ON VIEW animal_anchor IS 'The nearest ancestor of each node that is not a subfamily, tribe, subtribe or subgenus, by the tree as it stands: a genus''s family, a species'' genus even when it is filed under a subgenus. A root has none. Filing a node among subfamilies, tribes, subtribes and subgenera never changes it.';
COMMENT ON COLUMN animal_anchor.entity_id IS 'The node, animal.entity_id.';
COMMENT ON COLUMN animal_anchor.anchor_id IS 'Its anchor, animal.entity_id.';
COMMENT ON COLUMN animal_anchor.anchor_tid IS 'The anchor''s Ecdysis taxon id, or NULL where it has none.';

CREATE OR REPLACE VIEW animal_filing_rule AS
WITH held AS (
  SELECT ecdysis_tid AS tid, min(entity_id) AS entity_id FROM animal_tree WHERE ecdysis_tid IS NOT NULL GROUP BY ecdysis_tid
),
placed AS (
  SELECT species_id, genus_id, target_animal_id, target_ecdysis_tid
  FROM animal_discoverlife_subgenus
  WHERE outcome = 'placed'
)
SELECT c.node_id AS entity_id, c.tid AS filed_under_tid, h.entity_id AS target_id,
       CASE WHEN h.entity_id = c.anchor_id OR ta.anchor_id = c.anchor_id THEN h.entity_id END AS filed_under_id,
       n.parent_id AS created_under_id,
       'ecdysis' AS source
FROM animal_filing_chain c
JOIN animal n ON n.entity_id = c.node_id
LEFT JOIN held h ON h.tid = c.tid
LEFT JOIN animal_anchor ta ON ta.entity_id = h.entity_id
WHERE c.pos = 1
  AND NOT EXISTS (SELECT 1 FROM placed p WHERE p.species_id = c.node_id)
  AND NOT (NOT EXISTS (SELECT 1 FROM discoverlife_name)
           AND EXISTS (SELECT 1 FROM animal_filing f WHERE f.animal_id = c.node_id AND f.source = 'discoverlife'))
UNION ALL
SELECT p.species_id, p.target_ecdysis_tid, p.target_animal_id,
       CASE WHEN tn.filed_under_id = p.genus_id THEN p.target_animal_id END,
       n.parent_id,
       'discoverlife'
FROM placed p
JOIN animal n ON n.entity_id = p.species_id
LEFT JOIN animal_tree tn ON tn.entity_id = p.target_animal_id;
COMMENT ON VIEW animal_filing_rule IS 'Where each node the rule reaches is filed, one row per node, from one of two sources (source). ecdysis: a node whose anchor (animal_anchor) is the one Ecdysis reaches walking up past subfamilies, tribes and subtribes belongs under the name Ecdysis gives as its admitted parent, if that node is its anchor or sits under the same anchor. discoverlife: a bee species Discover Life places (animal_discoverlife_subgenus, outcome placed) belongs under the subgenus node of that name, provided the node sits under the species'' own genus; the row replaces the species'' Ecdysis row. NULL filed_under_id means no node can take it. What src/file-animals.ts writes into animal_filing, and what animal_filing_stale checks it against.';
COMMENT ON COLUMN animal_filing_rule.entity_id IS 'The node, animal.entity_id.';
COMMENT ON COLUMN animal_filing_rule.filed_under_tid IS 'The Ecdysis taxon id of the name the node belongs under: for source ecdysis the node''s admitted_parent_tid, for discoverlife the subgenus'' id by the store''s own match (NULL where Ecdysis has none).';
COMMENT ON COLUMN animal_filing_rule.target_id IS 'The animal node the filing names wherever it sits: the one carrying that Ecdysis id (ecdysis), or the node at rank subgenus of the target name (discoverlife); NULL where the tree has none.';
COMMENT ON COLUMN animal_filing_rule.filed_under_id IS 'target_id when it can take the node (ecdysis: it is the node''s anchor, or sits under the same anchor; discoverlife: it sits under the species'' genus); otherwise NULL.';
COMMENT ON COLUMN animal_filing_rule.created_under_id IS 'The parent the node was created under (animal.parent_id), so the filing can tell a node that belongs where it was made from one that has to be moved. Read nowhere else.';
COMMENT ON COLUMN animal_filing_rule.source IS 'Which reference decided the row: ecdysis or discoverlife. Written to animal_filing.source.';

CREATE OR REPLACE VIEW animal_filing_stale AS
SELECT r.entity_id, a.rank, a.scientific_name, r.source, r.filed_under_tid, r.filed_under_id AS should_be_under_id, r.target_id, t.filed_under_id AS is_under_id
FROM animal_filing_rule r
JOIN animal a ON a.entity_id = r.entity_id
JOIN animal_tree t ON t.entity_id = r.entity_id
WHERE r.filed_under_id IS NULL OR r.filed_under_id IS DISTINCT FROM t.filed_under_id;
COMMENT ON VIEW animal_filing_stale IS 'Nodes the rule reaches, from either source (Ecdysis, or Discover Life for a bee species among the subgenera), that sit somewhere other than where it would file them, or that it cannot file because no usable node holds the name (should_be_under_id is NULL; target_id says whether a node in another family holds it). Empty after src/file-animals.ts runs (a Discover Life placement while the checklist is not loaded is not a row of the rule, so it is not listed) unless Ecdysis and the tree disagree in a way the rule will not resolve by moving. It says nothing about nodes the rule does not reach: a genus whose family Ecdysis spells differently, a synonym, a name Ecdysis lacks.';
COMMENT ON COLUMN animal_filing_stale.source IS 'Which reference the rule row came from: ecdysis or discoverlife.';

CREATE OR REPLACE VIEW animal_discoverlife_subgenus AS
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
