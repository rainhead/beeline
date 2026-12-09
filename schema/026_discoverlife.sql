-- Discover Life's checklist of the world's bees (beeline-pcno): a second
-- reference beside Ecdysis's thesaurus (schema/025), read for one thing, which
-- subgenus a bee species belongs to (beeline-2zst). The program's taxonomists
-- follow Discover Life for subgenera (Peter, 2026-12-08), and Ecdysis files
-- most species directly under their genus.
--
-- The source is a converted copy of the checklist published on Zenodo (record
-- 19954082, version 57.0, CC BY 4.0), made with GloBI's nomer. Cite it as
-- Ascher, J. S. and J. Pickering (2024), Discover Life bee species guide and
-- world checklist. src/fetch-discoverlife.ts pins the file by its md5 and
-- src/load-discoverlife.ts replaces this table with it, wholesale and in one
-- transaction. The table is a reference: the view
-- animal_discoverlife_subgenus (schema/119) says where it would file each
-- species in the tree, and animal_filing_rule files the species so (ADR 0010).
--
-- One row for each line of the file, in file order. A name is not a key: the
-- file repeats a synonym under each accepted name it was given, and a
-- homonym row has no accepted name at all.
--
-- Reference data keyed by its line number, not an entity (ADR 0002). Promotion
-- cannot recompute it, so db:reseed carries the table, as it carries
-- ecdysis_taxon.
CREATE TABLE discoverlife_name (
  line_number         INTEGER PRIMARY KEY,
  name                TEXT NOT NULL,
  authorship          TEXT,
  rank                TEXT,
  relation            TEXT NOT NULL CHECK (relation IN ('accepted', 'synonym', 'homonym')),
  accepted_name       TEXT,
  accepted_authorship TEXT,
  family              TEXT,
  subfamily           TEXT,
  tribe               TEXT,
  subtribe            TEXT,
  genus               TEXT,
  subgenus            TEXT,
  release             TEXT NOT NULL,
  fetched_on          DATE NOT NULL
);
COMMENT ON TABLE discoverlife_name IS 'Names in Discover Life''s checklist of the world''s bees (Ascher and Pickering 2024), as the Zenodo copy of it (record 19954082) gives them: accepted names, their synonyms and homonyms, each with the accepted name''s place in the classification. A reference for where a species belongs among the subgenera (view animal_discoverlife_subgenus), never the basis of the tree. Replaced wholesale by pnpm discoverlife:load (beeline-pcno) and carried by db:reseed, because promotion cannot recompute it.';
COMMENT ON COLUMN discoverlife_name.line_number IS 'The line of the data in the file, counting from 1 below the header. What identifies a row: the same name can appear on many lines.';
COMMENT ON COLUMN discoverlife_name.name IS 'The name as the file gives it (providedName): an accepted name, or a synonym or homonym of one. A subgenus is its bare epithet, as Discover Life writes it.';
COMMENT ON COLUMN discoverlife_name.authorship IS 'The authorship of that name, as the file gives it; NULL where it has none.';
COMMENT ON COLUMN discoverlife_name.rank IS 'The rank of the accepted name the row resolves to (genus, subgenus, species and so on). The file does not say what rank a synonym is, so a synonym''s is its accepted name''s, which is a species in every row the view reads. NULL on a homonym row, which resolves to nothing.';
COMMENT ON COLUMN discoverlife_name.relation IS 'accepted: the name is accepted in Discover Life (HAS_ACCEPTED_NAME). synonym: it is a synonym of accepted_name (SYNONYM_OF); the file sometimes repeats the accepted name itself as its own synonym. homonym: the file lists it as a homonym of another name and resolves it to nothing (HOMONYM_OF).';
COMMENT ON COLUMN discoverlife_name.accepted_name IS 'The accepted name the row resolves to; for an accepted name, its own. NULL on a homonym row.';
COMMENT ON COLUMN discoverlife_name.accepted_authorship IS 'The accepted name''s authorship; NULL where it has none.';
COMMENT ON COLUMN discoverlife_name.family IS 'The accepted name''s family, from the path the file gives it; NULL where the path has none, which the file writes as None.';
COMMENT ON COLUMN discoverlife_name.subfamily IS 'The accepted name''s subfamily; NULL where the path has none.';
COMMENT ON COLUMN discoverlife_name.tribe IS 'The accepted name''s tribe; NULL where the path has none.';
COMMENT ON COLUMN discoverlife_name.subtribe IS 'The accepted name''s subtribe; NULL where the path has none.';
COMMENT ON COLUMN discoverlife_name.genus IS 'The accepted name''s genus, as Discover Life writes it. A genus Discover Life is unsure of carries its suffix (Anthophora_sensu_lato).';
COMMENT ON COLUMN discoverlife_name.subgenus IS 'The accepted name''s subgenus exactly as Discover Life writes it, suffix and all: Callandrena_sensu_lato, or Uncertain where it does not know. NULL where the path has none. The view animal_discoverlife_subgenus strips the suffix and reads Uncertain as no subgenus; the table keeps what the source said.';
COMMENT ON COLUMN discoverlife_name.release IS 'The version of the Zenodo copy the row came from (v57.0), which is the Discover Life draft of 27 February 2024 as the site calls itself, taken in May 2026. Every row of a load carries the same one.';
COMMENT ON COLUMN discoverlife_name.fetched_on IS 'The day the file was fetched from Zenodo, from the fetch''s manifest. A later fetch of the same file (same md5) is skipped and a reload of the same rows rewrites none of them, so a row keeps the day its content first arrived; every row of a load that changed rows carries that load''s day.';
