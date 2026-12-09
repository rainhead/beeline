# ADR 0010: Discover Life places bee species among the subgenera

**Status:** accepted (2026-12-08, Peter) · partly departs from beeline-7gob,
which made the tree follow Ecdysis's thesaurus · built in beeline-pcno (the
checklist is loaded) and beeline-2zst (the tree is filed by it)

## Context

Beeline's taxonomy follows Ecdysis, the Symbiota portal where the program's
taxonomists determine. Ecdysis files most species directly under their genus
and holds few of the bee subgenera: of the 3,405 species in the tree on
2026-12-08, Ecdysis files only 403 under a subgenus. So a listing filtered by
a subgenus found only the specimens determined to the subgenus itself (Bombus
(Pyrobombus) found 8), although 3,469 determinations name a subgenus and 2,180
specimens have Lasioglossum (Dialictus) as their name of record.

The taxonomists follow Discover Life, Ascher and Pickering's bee species guide
and world checklist, for subgenera (Peter, from conversations with them,
2026-12-08). A converted copy of it is published on Zenodo (record 19954082,
version 57.0, CC BY 4.0), and it places 2,551 of the tree's species under a
subgenus of their own genus.

## Decision

Discover Life decides where a bee species is filed among the subgenera of its
own genus, and the tree is refiled to match: each such species sits under the
node `Genus (Subgenus)` instead of directly under its genus. The nodes that
are missing are created (190 on production). Species are refiled in the tree
itself, not recorded in a table beside it, so every walk of the tree, each
count and each filter sees the subgenus as an ancestor with no further change.

Ecdysis still decides everything else: accepted names and synonyms, where
genera and everything above them are filed, the names the Identify specimens
picker offers and how a name is adopted, the weekly refresh, and the ids sent
with uploads. Discover Life moves no genus, and nothing outside the bees. A
subgenus Ecdysis lacks is filed and shown on /taxonomy, but the picker and the
workbook's Names tab leave it out until Ecdysis has the name, a curation
decision adds it, or a determination names it. A subgenus that already has a
determination stays offered: a taxonomist's name is never taken away.

## Consequences

- `animal_filing` has one row for each node that sits away from where it was
  created, from one of two sources, and says which (`source`, and the checklist
  release for Discover Life's rows). The rule view gives each node one row.
- An empty or missing checklist leaves what it filed in place, and says so,
  rather than returning 2,551 species to their genera at the next weekly
  refresh.
- A subgenus's species are found by a pick of the subgenus, which the listings'
  Taxon box can then offer (beeline-2zst's third change).
- A determination is never changed. The five subgenus nodes no species uses
  keep theirs: Xenoglossa (Peponapis), Sphecodes (Arctosphecodes), Ceratina
  (Hemihalictus), Epimelissodes (Svastra) and Hylaeus (Cephahylaeus).
- Discover Life is a pinned copy dated 2024, and some names have since been
  removed from the site. A species it lacks stays where Ecdysis files it, and a
  later release replaces the table and refiles at the next load.
- The legacy-format export and the Darwin Core archives write the subgenus with
  its genus, `Osmia (Osmia)`, as the term asks (Peter, 2026-12-08). The old
  Beeline wrote both forms, so a bare legacy value against the bracketed one is
  a difference of form, not of subgenus.
