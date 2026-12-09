-- The tree as it stands now, and the names Ecdysis puts between a node and its
-- anchor (beeline-stoi). The rule that files each node from them and from
-- Discover Life's checklist is animal_filing_rule, in schema/119.
--
-- animal.parent_id is a node's parent at creation and is never updated
-- (schema/020), so the parent in effect is animal_filing's row for the node
-- if it has one and animal.parent_id otherwise. animal_tree is `animal` with
-- that parent under a name that cannot be mistaken for the column: every
-- walk of the tree reads this view, and a test fails on a read of
-- animal.parent_id anywhere else.
CREATE VIEW animal_tree AS
SELECT a.entity_id,
       coalesce(f.parent_id, a.parent_id) AS filed_under_id,
       a.rank,
       a.scientific_name,
       a.authorship,
       a.ecdysis_tid
FROM animal a
LEFT JOIN animal_filing f ON f.animal_id = a.entity_id;
COMMENT ON VIEW animal_tree IS 'Every animal node with the parent it is filed under now: animal_filing''s where the node has been moved, animal.parent_id where it has not. The only way to read a node''s parent. Walk it with filed_under_id; the creation parent is a column nobody should read.';
COMMENT ON COLUMN animal_tree.filed_under_id IS 'The node this one sits under now, animal.entity_id; NULL for a root.';

-- A node's anchor: its nearest ancestor in the tree that is not a subfamily,
-- tribe, subtribe or subgenus (a genus's is its family, and a species' is its
-- genus even when it is filed under a subgenus). Moving a node among those
-- four ranks never changes its anchor, which is what lets the rule below
-- promise never to move a node across families, and Discover Life's placing
-- a species among the subgenera never changes the genus Ecdysis's walk must
-- reach. A subgenus's own anchor is its genus, as before.
CREATE VIEW animal_anchor AS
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

-- The names Ecdysis puts between a node and its anchor: walking up Ecdysis's
-- admitted_parent_tid from the node, past subfamilies, tribes and subtribes
-- only, the names met (pos 1 is the node's admitted parent) up to and
-- including the first name of any other rank. Only for a node whose anchor is
-- that last name, so where the two trees disagree about the anchor, or the
-- node is a synonym (no admitted_parent_tid), it has no rows.
CREATE VIEW animal_filing_chain AS
WITH RECURSIVE hop(node_id, tid, pos) AS (
  SELECT n.entity_id, t.admitted_parent_tid, 1
  FROM animal_tree n
  JOIN ecdysis_taxon t ON t.tid = n.ecdysis_tid
  WHERE t.admitted_parent_tid IS NOT NULL
  UNION ALL
  SELECT hop.node_id, t.admitted_parent_tid, hop.pos + 1
  FROM hop
  JOIN ecdysis_taxon t ON t.tid = hop.tid
  WHERE t.rank IN ('subfamily', 'tribe', 'subtribe') AND t.admitted_parent_tid IS NOT NULL AND hop.pos < 8
)
SELECT a.entity_id AS node_id, a.anchor_id, hop.tid, hop.pos
FROM animal_anchor a
JOIN hop ON hop.node_id = a.entity_id
WHERE a.anchor_tid IS NOT NULL
  AND EXISTS (SELECT 1 FROM hop e JOIN ecdysis_taxon et ON et.tid = e.tid AND et.rank NOT IN ('subfamily', 'tribe', 'subtribe')
              WHERE e.node_id = a.entity_id AND e.tid = a.anchor_tid);
COMMENT ON VIEW animal_filing_chain IS 'For each node the filing rule reaches, the Ecdysis names between it and its anchor, nearest first, ending with the anchor itself. What src/file-animals.ts creates missing subfamilies, tribes and subtribes from.';
COMMENT ON COLUMN animal_filing_chain.node_id IS 'The node, animal.entity_id.';
COMMENT ON COLUMN animal_filing_chain.anchor_id IS 'The node''s anchor in the tree (animal_anchor).';
COMMENT ON COLUMN animal_filing_chain.tid IS 'The Ecdysis taxon id of a name on the walk.';
COMMENT ON COLUMN animal_filing_chain.pos IS 'Its place on the walk: 1 for the node''s admitted_parent_tid.';

-- animal_filing_rule, the rule that decides where each node is filed, and
-- animal_filing_stale, its check, are in schema/119_view_animal_filing_rule.sql:
-- the rule reads animal_discoverlife_subgenus (schema/119), so a fresh build
-- must create it first.
