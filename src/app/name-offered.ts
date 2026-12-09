import { sql } from "kysely";

/**
 * Whether a node of the tree is offered to a person who names a specimen: the
 * Identify specimens picker and the workbook's Names tab both read this one
 * rule (beeline-2zst, ADR 0010). Every node is offered except a subgenus that
 * Discover Life's filing made and nothing vouches for: no Ecdysis id, no
 * addition in `animal_curation`, and no determination. A subgenus that a
 * taxonomist has determined to stays offered whatever Ecdysis says, since a
 * taxonomist's name is never taken away. `a` is the alias of `animal_tree`.
 */
export const nameOffered = (a: string) =>
  sql<boolean>`NOT (${sql.raw(a)}.rank = 'subgenus' AND ${sql.raw(a)}.ecdysis_tid IS NULL
    AND NOT EXISTS (SELECT 1 FROM animal_curation cu WHERE cu.animal_id = ${sql.raw(a)}.entity_id AND cu.kind = 'addition')
    AND NOT EXISTS (SELECT 1 FROM determination d WHERE d.animal_id = ${sql.raw(a)}.entity_id))`;
