import type { DuckDBConnection } from "@duckdb/node-api";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { compareLegacyExport, DEFAULT_RULINGS, dropComparisonTables } from "./compare-legacy-export.js";
import { openDuckDb } from "./db.js";
import { legacyExportPath, writeLegacyExport } from "./legacy-export.js";
import { readRulings, type Ruling } from "./legacy-export-rulings.js";
import { sampleLogFor } from "./sample-change.js";
import { CATCH_ALL_CODE, describePrograms, NO_STATE_WRITTEN, orderPrograms, PROGRAM_ORDER_SQL, programGroups } from "./legacy-program.js";

/**
 * What new Beeline did to old Beeline's records, in a taxonomist's words
 * (beeline-eznn): for Lincoln Best, who kept his own list of corrections to
 * the old records, never applied before cutover, so that the three-way merge
 * of the old records, new Beeline and his list starts from a ledger he can
 * read (Peter, 2026-11-15).
 *
 * The ledger is the old-versus-new comparison (src/compare-legacy-export.ts):
 * every value of the legacy-format export that differs from the old record
 * it came from, each given a kind and explained by a ruling
 * (ingest/legacy-export-rulings.csv). This module sorts those differences
 * into lines that each say one thing new Beeline did, under a few headings,
 * by their kind and the column they are in. The first line that matches
 * wins, and a test holds the lines to never overlapping and to covering every
 * kind the comparison gives; a difference no ruling explains is a line of its
 * own whatever its kind, and one no line describes falls to `other`, so
 * nothing is left off the page.
 *
 * The `legacy-changes` job runs it each night after the export and writes
 * `summary.json` and one CSV per line into `<exportsDir>/changes/`,
 * which /exports/changes reads: the comparison takes a minute and a half
 * and most of a gigabyte, far too much for a page request.
 *
 * The words live here rather than in the message catalog because the page
 * and the CSVs both say them and they must change with the mapping; admin
 * pages are English-only (Peter, 2026-08-22).
 */

/** The template's columns that name the bee, as the expert identified it. */
const IDENTIFICATION = ["family", "genus", "subgenus", "specificEpithet", "scientificName", "taxonRank", "identifiedBy"];
const SEX_CASTE = ["sex", "caste"];
/** Every column that holds a name, the expert's or the volunteer's. */
const NAMES = ["order", "family", "genus", "subgenus", "specificEpithet", "scientificName", "taxonRank", "familyVolDet", "genusVolDet", "speciesVolDet"];
const CLASSIFICATION = ["phylum", "class", "order", "family", "taxonRank", "scientificName"];
const COLLECTOR = ["recordedBy", "firstName", "lastName"];
const ACCOUNT = ["userLogin", "userId"];
const PLACE = [
  "decimalLatitude", "decimalLongitude", "coordinateUncertaintyInMeters", "coordinateSource", "verbatimElevation",
  "county", "locality", "geoprivacy", "taxon_geoprivacy", "url",
];
const DAY_OF_YEAR = ["startDayofYear", "endDayofYear"];
/** Why promotion held a record back (ingest/promote-legacy.sql), as the comparison kinds a record old Beeline alone holds. */
const HELD_BACK = ["bad_date", "bad_specimen_number", "missing_sample_number", "missing_person", "duplicate_specimen", "not_exported"];

export const CATEGORIES = [
  {
    id: "identifications",
    title: "Identifications",
    intro: "Where the identification of a specimen is not old Beeline's, and why.",
  },
  {
    id: "staff",
    title: "Corrected by staff",
    intro: "Corrections staff made to old Beeline's records by hand, the other list of corrections already in new Beeline.",
  },
  {
    id: "gaps",
    title: "What new Beeline cannot hold yet",
    intro: "What old Beeline said that new Beeline does not say, because it has nowhere to keep it yet or a newer identification left it out.",
  },
  {
    id: "names",
    title: "Names written in a standard form",
    intro: "The same identification, written as zoological names are written, and filled out from the name.",
  },
  {
    id: "specimens",
    title: "Specimens and their records",
    intro: "Where one of old Beeline's records is not simply one specimen in new Beeline.",
  },
  {
    id: "collectors",
    title: "Collectors",
    intro: "Who collected the specimen, written one way for each person.",
  },
  {
    id: "places",
    title: "Places, dates and other forms",
    intro: "Where and when the specimen was collected, and values that are the same written another way.",
  },
  {
    id: "unsorted",
    title: "Not sorted yet",
    intro: "Differences that no line above describes, or that nobody has explained yet. Each needs a look.",
  },
] as const;
export type CategoryId = (typeof CATEGORIES)[number]["id"];

export interface ChangeLine {
  id: string;
  category: CategoryId;
  /** What new Beeline did, as a heading. */
  title: string;
  /** What it did and why, in a sentence or three. */
  did: string;
  /**
   * What the line takes: each a set of the comparison's kinds, in these
   * columns only, or every column where none are named; and only where old
   * Beeline's value was blank, or only where it was not, where `old` says so.
   */
  match: readonly { kinds: readonly string[]; columns?: readonly string[]; old?: "blank" | "given" }[];
  /**
   * A download kept elsewhere that says more than this line's own would, in
   * place of it, or null for none at all. A record new Beeline does not hold
   * has no value of new Beeline's to compare, so its row would say only that
   * old Beeline had it; and a specimen old Beeline never had is nothing a list
   * of corrections to old Beeline can name.
   */
  download?: { href: string; label: string } | null;
  /**
   * The line's own CSV, where its rows say more as something other than one
   * value against another: the SELECT list over the line's rows (`chg_line c`),
   * and what its button says.
   */
  csv?: { select: string; label: string };
}

/** The specimen a second record of its pin is tied to, by the record's field number (`fn`). */
const TIED_TO = (fn: string) => `(SELECT min(sp.field_number) FROM legacy_duplicate_record r
  JOIN legacy_occurrence o ON o._id = r._id JOIN specimen sp ON sp.entity_id = r.specimen_id
  WHERE o."fieldNumber" = ${fn})`;

/**
 * Each line, in the page's order. The counts on the page are records, and
 * a record whose identification changed counts once on each line it is on.
 */
export const LINES: readonly ChangeLine[] = [
  {
    id: "expert_differs",
    category: "identifications",
    title: "An expert identification that differs from old Beeline's",
    did: "Old Beeline named the bee, and new Beeline names it otherwise, from an expert identification in Ecdysis or made in new Beeline. New Beeline shows the identification it received last, which is not always the one made last: where a taxonomist corrected a name in old Beeline after the earlier name reached Ecdysis, the earlier name is the one new Beeline shows. These are the records to check against a list of corrections.",
    match: [{ kinds: ["newer_determination"], columns: IDENTIFICATION, old: "given" }],
  },
  {
    id: "expert_added",
    category: "identifications",
    title: "An expert identification where old Beeline had none",
    did: "Old Beeline left the name blank, and new Beeline gives one from an expert identification in Ecdysis or made in new Beeline: the name, its rank and family, and who determined it.",
    match: [{ kinds: ["newer_determination"], columns: IDENTIFICATION, old: "blank" }],
  },
  {
    id: "newer_expert_sex",
    category: "identifications",
    title: "Sex or caste from a newer expert identification",
    did: "New Beeline takes the sex and caste from the newest expert identification that gives one. Where that identification was made after old Beeline stopped receiving them, the sex can differ from old Beeline's, most often a specimen old Beeline called male that the expert's Ecdysis record calls female.",
    match: [{ kinds: ["newer_determination"], columns: SEX_CASTE }],
  },
  {
    id: "default_sex",
    category: "identifications",
    title: "Old Beeline's default sex left off unidentified specimens",
    did: "From 2023 old Beeline wrote male on every new record until somebody identified the specimen: it was the entry form's default, not anybody's reading of the bee. New Beeline gives a sex only where an expert identification states one. These records had no identification in old Beeline, and no expert identification since has stated a sex, so they give none. A few of them said female rather than male; they give none either, for the same reason.",
    match: [{ kinds: ["unidentified_sex_dropped"] }],
  },
  {
    id: "volunteer",
    category: "identifications",
    title: "A volunteer identification old Beeline never received",
    did: "A volunteer's identification of the specimen, from their worksheet or made in new Beeline, where old Beeline had none or an earlier one. The expert's identification is unchanged by it.",
    match: [{ kinds: ["newer_volunteer_determination"] }],
  },
  {
    id: "trap_plant",
    category: "identifications",
    title: "A trap's plant is near the trap, not a flower its bees visited",
    did: "Old Beeline said the bees of a trapped sample visited flowers of the plant its observation names. A trap does not say which flower any bee visited, so new Beeline says the plant was near the trap.",
    match: [{ kinds: ["changed", "filled"], columns: ["relationshipOfResource"] }],
  },
  {
    id: "host_follows_observation",
    category: "identifications",
    title: "A floral host that follows its iNaturalist observation",
    did: "New Beeline takes a sample's floral host from its iNaturalist observation each night. Where the observation was identified again after old Beeline copied it, or had no plant then, new Beeline writes the plant the observation names today: its name, rank, family, order and phylum.",
    match: [{ kinds: ["host_follows_observation"] }],
  },
  {
    id: "plant_family_moved",
    category: "identifications",
    title: "A plant placed in another family or order",
    did: "The same plant, which iNaturalist now places in another family, order or phylum than old Beeline's record gave. New Beeline writes where iNaturalist places it today.",
    match: [{ kinds: ["taxonomy_moved"] }],
  },
  {
    id: "not_a_plant",
    category: "identifications",
    title: "A floral host that was not a plant",
    did: "Old Beeline wrote as the plant whatever its observation showed, a person (Homo sapiens) or another animal, and flagged the record. New Beeline holds no floral host for such a sample, so it gives no plant.",
    match: [{ kinds: ["not_a_plant"] }],
  },
  {
    id: "claim_without_plant",
    category: "identifications",
    title: "A visit claimed to a plant that was not named",
    did: "The old record said the bees visited flowers of a plant, or that a plant was near the trap, and the sample has no floral host: most of these records name no plant at all, and some name a person their observation showed. New Beeline writes no relationship.",
    match: [{ kinds: ["claim_without_plant"] }],
  },
  {
    id: "visit_stated",
    category: "identifications",
    title: "Visits to the plant stated",
    did: "The old record named no relationship to its plant. Where the sample has a floral host, new Beeline writes that the bees visited flowers of it, as it does for every specimen.",
    match: [{ kinds: ["visit_stated"], columns: ["relationshipOfResource"] }],
  },
  {
    id: "subgenus_dropped",
    category: "gaps",
    title: "Subgenus no longer given after a newer identification",
    did: "A newer expert identification replaced old Beeline's, and the subgenus the old record gave is no longer written, because the newer identification did not state one and Discover Life, which new Beeline follows for subgenera, gives the species none or a different one.",
    match: [{ kinds: ["subgenus_dropped"] }],
  },
  {
    id: "subgenus_discoverlife",
    category: "names",
    title: "Subgenus as Discover Life files it",
    did: "A newer expert identification replaced old Beeline's, and new Beeline writes the subgenus Discover Life files the species under, written bare as old Beeline wrote it (Pyrobombus), where the old record gave none or another.",
    match: [{ kinds: ["subgenus_discoverlife"] }],
  },
  {
    id: "coarser",
    category: "gaps",
    title: "A newer identification names less than old Beeline's",
    did: "The newest expert identification names only a genus, or a rank above it, where old Beeline's named a species or a genus. New Beeline shows the newest; whether it should stand is for the taxonomists to say.",
    match: [{ kinds: ["coarser_determination"] }],
  },
  {
    id: "morphospecies",
    category: "gaps",
    title: "Morphospecies shown as their genus",
    did: "New Beeline cannot yet hold a morphospecies such as Melissodes sp.1, so these specimens are filed under the genus until it can.",
    match: [{ kinds: ["morphospecies"] }],
  },
  {
    id: "authorship",
    category: "names",
    title: "Author and year left off the name",
    did: "Old Beeline added the author and year to the scientific name on some records (Halictus ligatus Say, 1837); new Beeline writes the name alone.",
    match: [{ kinds: ["authorship"] }],
  },
  {
    id: "capitals",
    category: "names",
    title: "Capital letters put right in a name",
    did: "A genus is capitalised and an epithet never is: Mesillae is written mesillae, and andrena Andrena. A plant's rank is written in lower case, order and not Order.",
    match: [{ kinds: ["case"], columns: [...NAMES, "taxonRankPlant"] }],
  },
  {
    id: "no_rank",
    category: "names",
    title: "A plant's rank left blank",
    did: "Old Beeline gave the plant a rank and new Beeline gives none. For the host Grass cover crop, which is no taxon at any rank, old Beeline's rank was a dash.",
    match: [{ kinds: ["blanked"], columns: ["taxonRankPlant"] }],
  },
  {
    id: "plant_form",
    category: "names",
    title: "A plant's name written in the standard form",
    did: "Old Beeline sometimes wrote the plant's whole name in the genus column, an epithet alone in the species column, or left the rank blank. New Beeline writes the genus in its column, the species name in full in the species column, and the rank iNaturalist gives.",
    match: [{ kinds: ["plant_form"] }],
  },
  {
    id: "subgenus_column",
    category: "names",
    title: "Subgenus written apart from the genus",
    did: "Where old Beeline wrote a subgenus in the genus column, Lasioglossum (Dialictus), new Beeline writes the genus there and keeps the subgenus in its own column. An identification to a subgenus is written with its genus in the scientific name.",
    match: [{ kinds: ["subgenus_form"] }],
  },
  {
    id: "misspelt",
    category: "names",
    title: "A misspelt name corrected",
    did: "A misspelt genus or species, such as Agopostemon for Agapostemon, is written as the name that was meant.",
    match: [{ kinds: ["taxon_alias"] }],
  },
  {
    id: "epithet_column",
    category: "names",
    title: "Epithet written in its own column",
    did: "Where old Beeline wrote the epithet only inside the scientific name (Lasioglossum nr. tenax), new Beeline writes it in the epithet column too.",
    match: [{ kinds: ["filled"], columns: ["specificEpithet"] }],
  },
  {
    id: "contradicted_name",
    category: "names",
    title: "A name that contradicted the rest of its record",
    did: "One record at a time, decided by hand: a scientific name that disagreed with the record's own epithet (octodentata beside octodentatus), a subspecies ranked as a species, a fly filed under Hymenoptera, a volunteer's family that does not hold their genus.",
    match: [{ kinds: ["changed"], columns: NAMES }],
  },
  {
    id: "sex_caste_words",
    category: "names",
    title: "Sex and caste in one set of words",
    did: "Male is written male, a caste written in the sex column gives the sex too (a worker is female), and old Beeline's Queen is written gyne. A word that is neither a sex nor a caste is left out.",
    match: [{ kinds: ["sex_caste_vocabulary"] }],
  },
  {
    id: "classification",
    category: "names",
    title: "Higher classification filled in",
    did: "The phylum, class, order and family, the rank, and the scientific name in full, written from the identification where the old record left them blank.",
    match: [{ kinds: ["filled"], columns: CLASSIFICATION }],
  },
  {
    id: "second_print",
    category: "specimens",
    title: "Identification carried over from a second record of the same pin",
    did: "Old Beeline held two records for one pin, whose label was printed twice. New Beeline keeps one specimen, ties the other record to it, and takes the identification from whichever record had one.",
    match: [{ kinds: ["second_print"] }],
  },
  {
    id: "second_record",
    category: "specimens",
    title: "A second record of the same pin, tied to its specimen",
    did: "Old Beeline's second record of a pin whose label was printed twice. New Beeline ties it to the specimen it records rather than making it a specimen of its own, so its field number names no specimen; the note on the specimen gives it. A correction that names one of these field numbers belongs to the specimen it is tied to, which the download gives for each.",
    match: [{ kinds: ["tied_second_record"] }],
    // Where each record went, which is what a list naming its field number needs.
    csv: {
      select: `c.field_number AS old_field_number,
               c.program AS program,
               ${TIED_TO("c.field_number")} AS tied_to_field_number,
               CASE WHEN EXISTS (SELECT 1 FROM chg_line s WHERE s.field_number = ${TIED_TO("c.field_number")} AND s.kind = 'second_print')
                    THEN 'yes' ELSE 'no' END AS specimen_identified_from_a_second_record`,
      label: "Download the specimen each record is tied to",
    },
  },
  {
    id: "note",
    category: "specimens",
    title: "A note on the specimen",
    did: "A note old Beeline's record did not have. Most say that old Beeline recorded the specimen twice, and under which field numbers.",
    match: [{ kinds: ["filled"], columns: ["occurrenceRemarks"] }],
  },
  {
    id: "placed",
    category: "specimens",
    title: "Placed in its sample by inference, with a note",
    did: "Old Beeline's record lacked a detail, such as the day or the sample number, but led to one sample of the same collector. New Beeline placed it in that sample, so its date, point and sample number are the sample's, and a note on the specimen says what was inferred.",
    match: [{ kinds: ["repair_placed"] }],
  },
  {
    id: "held_back",
    category: "specimens",
    title: "Not carried over",
    did: "Records new Beeline did not make into specimens, because the collector, the sample number, a date it can read or the specimen number was missing, or because they repeat a record that was kept. The held-back page lists each, with its reason. Counted here by field number, and there by record: old Beeline gave some field numbers to several empty records.",
    match: [{ kinds: HELD_BACK }],
    download: {
      href: "/exports/held-back.csv",
      label: "Download every held-back record, with every column old Beeline held and why (CSV)",
    },
  },
  {
    id: "numbered_here",
    category: "specimens",
    title: "Numbered by new Beeline",
    did: "Specimens new Beeline has numbered and printed since cutover, which old Beeline did not have. The nightly copy puts them there for volunteers to identify. No correction to old Beeline's records can name one, so they are counted and not listed.",
    match: [{ kinds: ["minted_by_beeline"] }],
    download: null,
  },
  {
    id: "reprinted",
    category: "specimens",
    title: "Label printed again",
    did: "The specimen's label was printed again in new Beeline, so the print date is the newest printing's.",
    match: [{ kinds: ["reprinted"] }],
  },
  {
    id: "collector_misspelt",
    category: "collectors",
    title: "A misspelt collector's name corrected",
    did: "The record misspelt the collector's name; new Beeline writes the name the collector uses on iNaturalist.",
    match: [{ kinds: ["collector_alias"] }],
  },
  {
    id: "collector_spelling",
    category: "collectors",
    title: "One spelling for each collector",
    did: "A collector whose name old Beeline spelt more than one way, in capitals, spaces or hyphens, is written the way they spelt it last.",
    match: [{ kinds: ["name_spelling"] }, { kinds: ["case"], columns: COLLECTOR }],
  },
  {
    id: "collector_pair",
    category: "collectors",
    title: "Two collectors written one way",
    did: "Where two people collected together, old Beeline wrote them in several forms: Ada and Bea, S./S., one family name for both, or the two in one order in one column and the other order in the next. New Beeline gives each collector their own name, in one order.",
    match: [{ kinds: ["collector_list_form", "collector_order_contradicted"] }],
  },
  {
    id: "collector_added",
    category: "collectors",
    title: "The sample's other collectors added",
    did: "A sample has one list of collectors, so each of its specimens names every collector its records name, where the old record named only some of them.",
    match: [{ kinds: ["collector_added"] }],
  },
  {
    id: "initials",
    category: "collectors",
    title: "Initials written as the label gives them",
    did: "The initial printed before a collector's family name: with its full stop (S. rather than S), taken from the first name rather than the family name, or as the collector's own label name gives it.",
    match: [{ kinds: ["initial_form", "initial_from_surname", "label_name", "changed", "case"], columns: ["firstNameInitial"] }],
  },
  {
    id: "collector_contradicted",
    category: "collectors",
    title: "A collector's name that contradicted the rest of its record",
    did: "One record at a time, decided by hand: a family name written in the first-name column, or a collector column naming someone other than the sample's collectors.",
    match: [{ kinds: ["changed"], columns: COLLECTOR }],
  },
  {
    id: "account",
    category: "collectors",
    title: "The collector's iNaturalist account",
    did: "New Beeline writes the iNaturalist account of the collector: where the old record had none, under its newer login where the account was renamed, in lower case as iNaturalist writes logins, and the collector's own account where the old record had somebody else's, such as a household member's.",
    match: [{ kinds: ["login_renamed", "filled", "changed", "case"], columns: ACCOUNT }],
  },
  {
    id: "host_set_by_staff",
    category: "staff",
    title: "A floral host set by staff",
    did: "Staff set this sample's floral host in new Beeline, or said it has none. The plant, its rank, family, order and phylum are the ones staff gave, in place of each old record's own, and new Beeline no longer changes them when the observation is identified again.",
    match: [{ kinds: ["staff_host"] }],
  },
  {
    id: "staff_corrected",
    category: "staff",
    title: "Corrected by staff",
    did: "A correction staff made to the old record, in new Beeline or in a file of corrections before cutover, which can be to any of its collector, numbers, dates, place or method. On 15 November 2026 they were trap samples whose method and end date were put right, and a few counties and localities.",
    match: [{ kinds: ["staff_correction"] }],
  },
  {
    id: "edited_in_beeline",
    category: "places",
    title: "A place edited in new Beeline",
    did: "A person changed this sample's locality, state or county in new Beeline, and the sample's history records it. The file writes what they set, in place of each old record's own.",
    match: [{ kinds: ["edited_in_beeline"] }],
  },
  {
    id: "true_point",
    category: "places",
    title: "The true point of an obscured observation",
    did: "For an obscured observation, old Beeline wrote the point iNaturalist shows the public, which is deliberately not where the bee was. New Beeline holds the true point the observer shared with the project, with its own accuracy and elevation.",
    match: [{ kinds: ["standin_replaced"] }],
  },
  {
    id: "staff_point",
    category: "places",
    title: "A point set by staff",
    did: "Staff set this sample's point in new Beeline, where the old record's was wrong or missing. The point, its accuracy and the elevation are the new ones, and the county, state and country follow the point.",
    match: [{ kinds: ["staff_point"] }],
  },
  {
    id: "bc_district",
    category: "places",
    title: "A BC county that follows its regional district",
    did: "Beeline writes a BC sample's county from the regional district its point lies in, as the province draws the districts now. The old record spelled the district another way, named one the province has since split (Comox-Strathcona), or named the wrong one.",
    match: [{ kinds: ["bc_district"] }],
  },
  {
    id: "sample_disagreement",
    category: "places",
    title: "One value for a sample whose records disagreed",
    did: "Old Beeline's records of one sample disagreed about this, and the sample holds one value.",
    match: [{ kinds: ["sample_disagreement"], columns: ["country", "stateProvince", "county", "locality", "samplingProtocol"] }],
  },
  {
    id: "place_filled",
    category: "places",
    title: "Place and point filled in",
    did: "The point and its accuracy, the elevation, county and locality, the geoprivacy and the iNaturalist link, from the observation new Beeline linked the sample to, or worked out at its point, where the old record left them blank.",
    match: [{ kinds: ["filled"], columns: PLACE }],
  },
  {
    id: "dates",
    category: "places",
    title: "The same date, written in numbers",
    did: "Roman-numeral months written as numbers (VI as 6); a collection on one day written without the end date old Beeline gave it on the same day; and the days of the year, which old Beeline left blank beside a Roman month.",
    match: [{ kinds: ["date_form", "one_day_range"] }, { kinds: ["filled"], columns: DAY_OF_YEAR }],
  },
  {
    id: "same_value",
    category: "places",
    title: "The same value, written another way",
    did: "CAN written CA, as the template writes countries; a number without a trailing zero; and a value of nothing but spaces written blank.",
    match: [{ kinds: ["country_code", "number_form", "whitespace"] }],
  },
  {
    id: "other",
    category: "unsorted",
    title: "Something no line above describes",
    did: "A difference a ruling explains, of a kind this page does not sort yet. There should be none.",
    match: [{ kinds: [] }],
  },
  {
    id: "unexplained",
    category: "unsorted",
    title: "Not yet explained",
    did: "A difference no ruling explains yet: new Beeline may be wrong, or it may be doing something nobody has written down.",
    match: [{ kinds: [] }],
  },
];

/** The rulings' outcomes, as the page says them. */
export const OUTCOME_WORDS: Record<string, string> = {
  "reference-wrong": "Old Beeline's value was wrong",
  expected: "Not a fault in either",
  "known-gap": "New Beeline cannot hold it yet",
  "beeline-wrong": "New Beeline's value is wrong",
  unexplained: "Not yet explained",
};

/** Columns whose values are never shown on the page: the old point of an obscured observation is the public one, and the page shows no point at all. */
export const HIDDEN_VALUE_COLUMNS = new Set(["decimalLatitude", "decimalLongitude"]);

const list = (xs: readonly string[]) => xs.map((x) => `'${x.replaceAll("'", "''")}'`).join(", ");
const sqlString = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** The line of a difference in `cmp_kinded`, as SQL over its kind, column and outcome. */
export const LINE_SQL = `CASE
  WHEN outcome = 'unexplained' THEN 'unexplained'
  ${LINES.flatMap((l) =>
    l.match
      .filter((m) => m.kinds.length > 0)
      .map(
        (m) =>
          `WHEN kind IN (${list(m.kinds)})${m.columns ? ` AND "column" IN (${list(m.columns)})` : ""}` +
          `${m.old === "blank" ? " AND legacy = ''" : m.old === "given" ? " AND legacy <> ''" : ""} THEN '${l.id}'`,
      ),
  ).join("\n  ")}
  ELSE 'other'
END`;

export interface ChangeValue {
  column: string;
  kind: string;
  /** Null where the column's values are not shown. */
  old: string | null;
  new: string | null;
}

export interface ChangeExample {
  /** The program of the record, by the name people read; absent from a summary written before programs had pages of their own. */
  program?: string;
  fieldNumber: string;
  /** The specimen in new Beeline, where there is one. */
  specimenId: number | null;
  values: ChangeValue[];
}

export interface LineSummary {
  line: string;
  /** Records by program (src/legacy-program.ts); a program with none is absent. */
  records: Record<string, number>;
  /** Values: a record can differ in several columns on one line. */
  values: number;
  /** The same count for each program; absent from a summary written before programs had pages of their own. */
  valuesByProgram?: Record<string, number>;
  /** Records under each outcome, commonest first. */
  outcomes: { outcome: string; records: Record<string, number> }[];
  examples: ChangeExample[];
  /** The line's CSV, every difference on it, in the night's folder; null where the line's download is kept elsewhere. */
  file: string | null;
  bytes: number | null;
  /**
   * The line's CSV for each program that has records on it (the same rows
   * as `file`, that program's only), by the program's name, with its size.
   * Only a program's own name makes one; Master Melittology's also holds the At large rows, and the group with no state has none.
   */
  programFiles?: Record<string, number>;
  /** The size of the line's file of rows in no program (`lineUnownedFile`), where the line has any; absent from a summary written before it. */
  unownedBytes?: number;
}

export interface ChangesSummary {
  writtenAt: string;
  /** The programs that have a record anywhere on the page, in its order. */
  programs: string[];
  reference: { rows: number; fingerprint: string };
  /** Records matched by field number, by program. */
  matched: Record<string, number>;
  /** Field numbers both sides hold, one of them more than once, which the comparison cannot pair and so leaves off every line. */
  duplicated: number;
  /** The same count for each program, which a program's page shows in place of the whole; absent from a summary written before it. */
  duplicatedByProgram?: Record<string, number>;
  /** When the export compared was written: tonight's, unless the export failed and an older file was read. */
  exportWrittenAt: string;
  /**
   * The folder under the summary's own that holds this night's CSVs. Each
   * night writes a new one and the summary names it, so the counts on the
   * page and the file a reader downloads are always one night's, however a
   * night fails.
   */
  generation: string;
  /** Every line that has a difference, in the page's order. */
  lines: LineSummary[];
}

export const changesDir = (exportsDir: string) => join(exportsDir, "changes");
const SUMMARY = "summary.json";
export const lineFile = (line: string) => `${line}.csv`;
/** A program's file for a line: `<line>.<program>.csv`, the program by the name people read (a name that is plain letters and digits). */
export const lineProgramFile = (line: string, program: string) => `${line}.${program}.csv`;
const PLAIN_NAME = /^[A-Za-z0-9_-]+$/;
/** The file of the rows of records in no program (the group that wrote no state and has no sample), which staff's page links: `<line>.unowned.csv`. */
export const lineUnownedFile = (line: string) => `${line}.unowned.csv`;
/** A night's folder, named for the instant it was written: 2026-11-16T12-00-00-000Z. */
export const GENERATION = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

/**
 * The summary the job last wrote, or null where none has been. A summary
 * written before the counts were by program (it names no `programs`) is read
 * as none: after a deploy the page shows the previous night's file until the
 * job runs again, and the page cannot count it by program.
 */
export async function readChangesSummary(exportsDir: string): Promise<ChangesSummary | null> {
  return readSummaryIn(changesDir(exportsDir));
}

async function readSummaryIn(dir: string): Promise<ChangesSummary | null> {
  try {
    const summary = JSON.parse(await readFile(join(dir, SUMMARY), "utf8")) as Partial<ChangesSummary> | null;
    if (summary === null || !Array.isArray(summary.programs) || !Array.isArray(summary.lines)) return null;
    return summary as ChangesSummary;
  } catch {
    return null;
  }
}

/**
 * The summary as a program's own page shows it: only the programs named in
 * `only`, every count, outcome, example and download cut to them, and a line
 * with none of their records left out. Null where the summary was written
 * before the counts were kept for each program, which the next night's run
 * replaces. A program's page names itself only; the admin page names the
 * group no program owns (no state written; At large is Master Melittology's).
 */
export function summaryFor(summary: ChangesSummary, only: readonly string[]): ChangesSummary | null {
  if (summary.duplicatedByProgram === undefined || summary.lines.some((l) => l.valuesByProgram === undefined)) return null;
  const keep = (r: Record<string, number>) => Object.fromEntries(Object.entries(r).filter(([p]) => only.includes(p)));
  const sum = (r: Record<string, number>) => Object.values(r).reduce((t, x) => t + x, 0);
  const lines = summary.lines.flatMap((l): LineSummary[] => {
    const records = keep(l.records);
    if (sum(records) === 0) return [];
    const valuesByProgram = keep(l.valuesByProgram!);
    return [
      {
        ...l,
        records,
        values: sum(valuesByProgram),
        valuesByProgram,
        outcomes: l.outcomes.map((o) => ({ ...o, records: keep(o.records) })).filter((o) => sum(o.records) > 0),
        examples: l.examples.filter((e) => e.program !== undefined && only.includes(e.program)),
        programFiles: l.programFiles === undefined ? {} : keep(l.programFiles),
        // The whole-line file holds every program's rows: only the staff page (the group no program owns) keeps a link to it.
        file: only.includes(NO_STATE_WRITTEN) ? l.file : null,
        bytes: only.includes(NO_STATE_WRITTEN) ? l.bytes : null,
        unownedBytes: only.includes(NO_STATE_WRITTEN) ? l.unownedBytes : undefined,
      },
    ];
  });
  return { ...summary, programs: summary.programs.filter((p) => only.includes(p)), matched: keep(summary.matched), duplicated: sum(keep(summary.duplicatedByProgram)), duplicatedByProgram: keep(summary.duplicatedByProgram), lines };
}

/** The night's folder the summary names, whatever shape it is in, or null. */
async function readGenerationIn(dir: string): Promise<string | null> {
  try {
    const g = (JSON.parse(await readFile(join(dir, SUMMARY), "utf8")) as { generation?: unknown } | null)?.generation;
    return typeof g === "string" && GENERATION.test(g) ? g : null;
  } catch {
    return null;
  }
}

const EXAMPLES_PER_LINE = 3;
const VALUES_PER_EXAMPLE = 8;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/**
 * Compare the export at `exportPath` with old Beeline's records, sort every
 * difference into its line, and write the summary and the CSVs
 * into `dir`, one file per line in a folder of the night's own. On one thread, as the export is, for its memory: measured on
 * the production backup of 15 November 2026 it completed with DuckDB held to
 * 768 MB, spilling. Every temporary table it made is gone when it returns,
 * since the app's shared connection runs it.
 */
export async function writeChanges(
  conn: DuckDBConnection,
  exportPath: string,
  rulings: readonly Ruling[],
  dir: string,
  /** The sample change log, which the comparison reads to tell an edit made in new Beeline. */
  sampleChangesPath: string | null = null,
): Promise<ChangesSummary> {
  await mkdir(dir, { recursive: true });
  const [[threads]] = (await (await conn.run(`SELECT current_setting('threads')`)).getRows()) as [[bigint | number]];
  await conn.run("SET threads = 1");
  try {
    const comparison = await compareLegacyExport(conn, exportPath, rulings, sampleChangesPath);
    // A field number held more than once on one side and present on the
    // other names no pair the comparison can make, so none of its differences
    // is on any line. One held twice on one side only is a record that side
    // alone holds, which a line already counts (the empty records not carried
    // over, say), so the comparison's own `duplicated` overstates the gap.
    // By program too: a field number is in its specimen's program, else in its old record's.
    const duplicatedByProgram: Record<string, number> = {};
    for (const [program, n] of (await (await conn.run(`
      SELECT coalesce(sp.program, (SELECT min(lp.program) FROM legacy_occurrence l JOIN cmp_legacy_program lp ON lp._id = l._id WHERE l."fieldNumber" = x.n)) AS program,
             count(*)
      FROM (
        SELECT "fieldNumber" AS n FROM cmp_export GROUP BY 1 HAVING count(*) > 1
        UNION
        SELECT "fieldNumber" FROM legacy_occurrence WHERE nullif("fieldNumber", '') IS NOT NULL GROUP BY 1 HAVING count(*) > 1) x
      LEFT JOIN cmp_specimen_program sp ON sp.field_number = x.n
      WHERE EXISTS (SELECT 1 FROM cmp_export e WHERE e."fieldNumber" = x.n)
        AND EXISTS (SELECT 1 FROM legacy_occurrence l WHERE l."fieldNumber" = x.n)
      GROUP BY 1`)).getRows()) as [string | null, bigint][]) {
      duplicatedByProgram[program ?? NO_STATE_WRITTEN] = (duplicatedByProgram[program ?? NO_STATE_WRITTEN] ?? 0) + Number(n);
    }
    const unmatched = Object.values(duplicatedByProgram).reduce((t, x) => t + x, 0);
    await conn.run(`
      CREATE OR REPLACE TEMP TABLE chg_line AS
      SELECT k.*, ${LINE_SQL} AS line FROM cmp_kinded k`);
    await conn.run(`CREATE OR REPLACE TEMP TABLE chg_meta (line TEXT, category TEXT, title TEXT)`);
    await conn.run(`INSERT INTO chg_meta VALUES ${LINES.map((l) => `(${sqlString(l.id)}, ${sqlString(l.category)}, ${sqlString(l.title)})`).join(", ")}`);
    await conn.run(`CREATE OR REPLACE TEMP TABLE chg_outcome (outcome TEXT, words TEXT)`);
    await conn.run(`INSERT INTO chg_outcome VALUES ${Object.entries(OUTCOME_WORDS).map(([o, w]) => `(${sqlString(o)}, ${sqlString(w)})`).join(", ")}`);

    const known = ((await (await conn.run(PROGRAM_ORDER_SQL)).getRows()) as [string][]).map(([p]) => p);
    // The name the pages count Master Melittology by, found from its code and not assumed to be the code.
    const [catchAllLabel] = ((await (await conn.run(`
      SELECT coalesce(ab.abbreviation, p.code) FROM program p LEFT JOIN program_abbreviation ab ON ab.program_id = p.entity_id
      WHERE p.code = ${sqlString(CATCH_ALL_CODE)}`)).getRows()) as [string][]).map(([l]) => l);
    const byLine = new Map<string, { records: Record<string, number>; values: number; valuesByProgram: Record<string, number> }>();
    for (const [line, program, records, values] of (await (await conn.run(`
      SELECT line, program, count(DISTINCT field_number), count(*) FROM chg_line GROUP BY 1, 2`)).getRows()) as [string, string, bigint, bigint][]) {
      const n = byLine.get(line) ?? { records: {}, values: 0, valuesByProgram: {} };
      n.records[program] = Number(records);
      n.values += Number(values);
      n.valuesByProgram[program] = Number(values);
      byLine.set(line, n);
    }
    const outcomes = new Map<string, { outcome: string; records: Record<string, number> }[]>();
    for (const [line, outcome, program, records] of (await (await conn.run(`
      SELECT line, outcome, program, count(DISTINCT field_number) FROM chg_line GROUP BY 1, 2, 3`)).getRows()) as [string, string, string, bigint][]) {
      const mine = outcomes.get(line) ?? [];
      let o = mine.find((x) => x.outcome === outcome);
      if (o === undefined) mine.push((o = { outcome, records: {} }));
      o.records[program] = Number(records);
      outcomes.set(line, mine);
    }
    const total = (r: Record<string, number>) => Object.values(r).reduce((t, x) => t + x, 0);
    // A few records each, one for each of the commonest changes the line
    // makes, so the examples show its range rather than one change three
    // times, and then the lowest field numbers where it makes fewer kinds of
    // change than that (a record not carried over is one change, however
    // many there are); each with every value the line changed on it.
    const examples = (await (await conn.run(`
      -- Each program's own examples, so a program's page shows none of another's records.
      WITH pairs AS (SELECT line, program, "column", kind, legacy, exported, count(*) AS n, min(field_number) AS fn
                     FROM chg_line GROUP BY ALL),
           candidate AS (SELECT line, program, fn, n AS score, 0 AS tier FROM pairs
                         UNION ALL
                         SELECT line, program, field_number, 0, 1 FROM (
                           SELECT line, program, field_number, row_number() OVER (PARTITION BY line, program ORDER BY field_number) AS k
                           FROM (SELECT DISTINCT line, program, field_number FROM chg_line)) WHERE k <= ${EXAMPLES_PER_LINE}),
           best AS (SELECT line, program, fn, min(tier) AS tier, max(score) AS score FROM candidate GROUP BY ALL),
           pick AS (SELECT line, program, fn, row_number() OVER (PARTITION BY line, program ORDER BY tier, score DESC, fn) AS r FROM best
                    QUALIFY r <= ${EXAMPLES_PER_LINE}),
           vals AS (SELECT p.line, p.program, p.fn, p.r, c."column", c.kind, c.legacy, c.exported,
                           row_number() OVER (PARTITION BY p.line, p.program, p.fn ORDER BY c."column") AS v
                    FROM pick p JOIN chg_line c ON c.line = p.line AND c.program = p.program AND c.field_number = p.fn)
      -- The specimen, or for a second record the specimen it is tied to.
      SELECT v.line, v.program, v.fn,
             coalesce((SELECT min(sp.entity_id) FROM specimen sp WHERE sp.field_number = v.fn),
                      (SELECT min(r.specimen_id) FROM legacy_duplicate_record r JOIN legacy_occurrence o ON o._id = r._id
                       WHERE o."fieldNumber" = v.fn)),
             v."column", v.kind, v.legacy,
             -- A second record's new value is the specimen it is tied to.
             CASE WHEN v.kind = 'tied_second_record' THEN coalesce(${TIED_TO("v.fn")}, '') ELSE v.exported END
      FROM vals v WHERE v.v <= ${VALUES_PER_EXAMPLE}
      ORDER BY v.line, v.program, v.r, v."column"`)).getRows()) as [string, string, string, number | bigint | null, string, string, string, string][];

    // Read apart from the shape check: the folder an old-shaped summary names is still being downloaded from.
    const previous = await readGenerationIn(dir);
    const generation = new Date().toISOString().replace(/[:.]/g, "-");
    await mkdir(join(dir, generation), { recursive: true });
    const lines: LineSummary[] = [];
    for (const l of LINES) {
      const path = join(dir, generation, lineFile(l.id));
      const n = byLine.get(l.id);
      if (n === undefined) continue;
      const mine: ChangeExample[] = [];
      for (const [line, program, fieldNumber, specimenId, column, kind, legacy, exported] of examples) {
        if (line !== l.id) continue;
        let ex = mine.at(-1);
        if (ex?.fieldNumber !== fieldNumber || ex.program !== program) {
          ex = { program, fieldNumber, specimenId: specimenId === null ? null : Number(specimenId), values: [] };
          mine.push(ex);
        }
        const hidden = HIDDEN_VALUE_COLUMNS.has(column);
        ex.values.push({ column, kind, old: hidden ? null : legacy, new: hidden ? null : exported });
      }
      if (l.download === undefined) await writeLineCsv(conn, l.id, path, l.csv);
      // One file more for each program that has a record on the line.
      const programFiles: Record<string, number> = {};
      if (l.download === undefined) {
        for (const program of known) {
          // Master Melittology's file also holds the At large rows (programGroups), whatever its label is.
          const groups = programGroups(program === catchAllLabel ? CATCH_ALL_CODE : "", program);
          if (!PLAIN_NAME.test(program) || !groups.some((g) => g in n.records)) continue;
          const own = join(dir, generation, lineProgramFile(l.id, program));
          await writeLineCsv(conn, l.id, own, l.csv, groups);
          programFiles[program] = (await stat(own)).size;
        }
      }
      let unownedBytes: number | undefined;
      if (l.download === undefined && NO_STATE_WRITTEN in n.records) {
        const unowned = join(dir, generation, lineUnownedFile(l.id));
        await writeLineCsv(conn, l.id, unowned, l.csv, [NO_STATE_WRITTEN]);
        unownedBytes = (await stat(unowned)).size;
      }
      lines.push({
        line: l.id,
        ...n,
        // Commonest first, then by name.
        outcomes: (outcomes.get(l.id) ?? []).sort((a, b) => total(b.records) - total(a.records) || a.outcome.localeCompare(b.outcome)),
        examples: mine,
        file: l.download === undefined ? lineFile(l.id) : null,
        bytes: l.download === undefined ? (await stat(path)).size : null,
        ...(l.download === undefined ? { programFiles } : {}),
        ...(unownedBytes === undefined ? {} : { unownedBytes }),
      });
    }

    const programs = orderPrograms([...Object.keys(comparison.matchedByProgram), ...lines.flatMap((l) => Object.keys(l.records))], known);
    const summary: ChangesSummary = {
      writtenAt: new Date().toISOString(),
      programs,
      reference: comparison.reference,
      matched: comparison.matchedByProgram,
      duplicated: unmatched,
      duplicatedByProgram,
      exportWrittenAt: (await stat(exportPath)).mtime.toISOString(),
      generation,
      lines,
    };
    // Last, so a page never reads a summary naming files not yet written.
    await writeFile(join(dir, `${SUMMARY}.tmp`), JSON.stringify(summary, null, 2));
    await rename(join(dir, `${SUMMARY}.tmp`), join(dir, SUMMARY));
    // Every older night's folder but the one the last summary named, which a
    // reader who loaded the page just before may still be downloading from.
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      // Only a folder named as this writes one, so --out pointed at a folder
      // with anything else in it never loses the rest.
      if (entry.isDirectory() && GENERATION.test(entry.name) && entry.name !== generation && entry.name !== previous) {
        await rm(join(dir, entry.name), { recursive: true, force: true });
      }
    }
    return summary;
  } finally {
    try {
      await conn.run(`SET threads = ${Number(threads)}`);
    } finally {
      await dropComparisonTables(conn);
    }
  }
}

/**
 * Every difference on one line, one row each: the record, its program, the
 * column, old Beeline's value and new Beeline's, what new Beeline did and the
 * outcome, with the record's program. Not the ruling's own reason, which is written for whoever keeps
 * the comparison (file names, issue numbers). With a byte order mark, so a
 * spreadsheet reads the names in it as UTF-8; replaced only once complete.
 */
async function writeLineCsv(conn: DuckDBConnection, line: string, path: string, csv?: ChangeLine["csv"], programs?: string[]): Promise<void> {
  const only = programs === undefined ? "" : ` AND c.program IN (${programs.map(sqlString).join(", ")})`;
  const body = `${path}.body.tmp`;
  const whole = `${path}.tmp`;
  const query =
    csv === undefined
      ? `SELECT c.field_number, c.program,
               c."column", c.legacy AS old_beeline, c.exported AS new_beeline,
               m.title AS what_new_beeline_did, coalesce(o.words, c.outcome) AS outcome
        FROM chg_line c
        JOIN chg_meta m ON m.line = c.line
        LEFT JOIN chg_outcome o ON o.outcome = c.outcome
        WHERE c.line = ${sqlString(line)}${only}
        ORDER BY c.field_number, c."column"`
      : `SELECT ${csv.select} FROM chg_line c WHERE c.line = ${sqlString(line)}${only} ORDER BY c.field_number`;
  try {
    await conn.run(`
      COPY (${query}) TO ${sqlString(body)} (HEADER, DELIMITER ',', QUOTE '"', ESCAPE '"')`);
    const out = createWriteStream(whole);
    out.write(BOM);
    await pipeline(createReadStream(body), out);
    await rename(whole, path);
  } finally {
    await rm(body, { force: true });
    await rm(whole, { force: true });
  }
}

/** Describe a summary for the job's run detail. */
export function describeChanges(s: ChangesSummary): string {
  const records = (id: string) => {
    const l = s.lines.find((x) => x.line === id);
    const total = l === undefined ? 0 : Object.values(l.records).reduce((t, x) => t + x, 0);
    return total === 0 ? "0" : `${total} (${describePrograms(l!.records, s.programs)})`;
  };
  const values = s.lines.reduce((t, l) => t + l.values, 0);
  return `${values} differing values on ${s.lines.length} lines; records not yet explained ${records("unexplained")}, unsorted ${records("other")}`;
}

// CLI: pnpm legacy:changes [db] [export.csv] [--out dir]
// With no export path, writes a fresh export to data/exports/ first.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--out");
  let out = changesDir("data/exports");
  if (i !== -1) {
    const v = args[i + 1];
    if (v === undefined) throw new Error("--out needs a directory");
    out = v;
    args.splice(i, 2);
  }
  const dbPath = args[0] ?? process.env.BEELINE_DB ?? "beeline.duckdb";
  const instance = await openDuckDb(dbPath);
  const conn = await instance.connect();
  let exportPath = args[1];
  if (exportPath === undefined) {
    // Under data/, which git ignores: the file names every collector.
    exportPath = legacyExportPath("data/exports");
    // No sample change log: the comparison leaves beelineModified out (COMPARED_COLUMNS), so its times are not read.
    await writeLegacyExport(conn, exportPath);
  }
  const summary = await writeChanges(conn, exportPath, await readRulings(DEFAULT_RULINGS), out, sampleLogFor(dbPath, process.env)?.log ?? null);
  conn.closeSync();
  console.log(describeChanges(summary));
  for (const l of summary.lines) {
    console.log(`  ${l.line.padEnd(24)} ${describePrograms(l.records, summary.programs).padEnd(40)}  e.g. ${l.examples.map((e) => e.fieldNumber).join(", ")}`);
  }
  console.error(`written to ${out}`);
}
