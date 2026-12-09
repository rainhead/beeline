-- The rule that files the tree, and its check (beeline-stoi, beeline-2zst). In
-- this file rather than with animal_tree (schema/117) because the rule reads
-- animal_discoverlife_subgenus (schema/119), which must exist first.
--
-- Where each node the rule reaches is filed, from one of two sources, one row
-- per node (animal_filing.animal_id is a primary key, so a node with two rows
-- would break the MERGE in src/file-animals.ts).
--
-- Ecdysis: under the first name on its chain, which is its admitted_parent_tid.
-- The target is accepted only when it is the node's own anchor, or when its
-- anchor in the tree is the node's: so the rule follows Ecdysis between tribes
-- of one family, and never puts a node under a subfamily, tribe or subtribe
-- that sits in another family, however it got there. filed_under_id is NULL
-- when no node can take it: target_id is NULL too when the tree holds no node
-- for the name (which src/file-animals.ts creates), and set when a node holds
-- it in another family (which it reports and leaves, and animal_filing_stale
-- lists).
--
-- Discover Life (beeline-2zst): a bee species whose outcome in
-- animal_discoverlife_subgenus (schema/119) is placed belongs under the node
-- at rank subgenus named 'Genus (Subgenus)', provided that node sits under the
-- species' own genus. Its row replaces Ecdysis's for the species, which is how
-- a species has one row. Ecdysis keeps every other node. While the checklist
-- is not loaded the view says nothing about what it filed earlier, so a
-- species that animal_filing holds from Discover Life has no Ecdysis row
-- either, and src/file-animals.ts leaves its filing alone.
CREATE VIEW animal_filing_rule AS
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

CREATE VIEW animal_filing_stale AS
SELECT r.entity_id, a.rank, a.scientific_name, r.source, r.filed_under_tid, r.filed_under_id AS should_be_under_id, r.target_id, t.filed_under_id AS is_under_id
FROM animal_filing_rule r
JOIN animal a ON a.entity_id = r.entity_id
JOIN animal_tree t ON t.entity_id = r.entity_id
WHERE r.filed_under_id IS NULL OR r.filed_under_id IS DISTINCT FROM t.filed_under_id;
COMMENT ON VIEW animal_filing_stale IS 'Nodes the rule reaches, from either source (Ecdysis, or Discover Life for a bee species among the subgenera), that sit somewhere other than where it would file them, or that it cannot file because no usable node holds the name (should_be_under_id is NULL; target_id says whether a node in another family holds it). Empty after src/file-animals.ts runs (a Discover Life placement while the checklist is not loaded is not a row of the rule, so it is not listed) unless Ecdysis and the tree disagree in a way the rule will not resolve by moving. It says nothing about nodes the rule does not reach: a genus whose family Ecdysis spells differently, a synonym, a name Ecdysis lacks.';
COMMENT ON COLUMN animal_filing_stale.source IS 'Which reference the rule row came from: ecdysis or discoverlife.';
