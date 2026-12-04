import { sql, type Kysely } from "kysely";
import type { Database } from "../model.js";
import type { Registrant } from "../ideal-logic.js";
import { collectorText } from "../label-text.js";
import type { PersonNameParts } from "../person-name.js";

/**
 * The mailing addresses of a print run's collectors (beeline-w8ab.3).
 *
 * The addresses are Ideal Logic's and are never written to disk (see
 * docs/architecture/ideal-logic.md). This module only reads the store for who
 * the collectors are, and joins them in memory to the registrants the caller
 * has just fetched. It holds nothing between calls.
 *
 * A printed label records the collector line as printed and no person: the
 * freeze (src/print-run.ts) reads `sample_primary_collector` to order the
 * sheets and keeps only the text. So the file follows each sample's primary
 * collector as it is now, and says so where that no longer matches the paper.
 * A label that goes to someone else (`printed_label_recipient`, a reprint an
 * admin sent to a named person) follows that person instead, whoever
 * collected the sample.
 */

/** One primary collector of a run's labels, and the registration they are linked to. */
export interface RunCollector {
  personId: number;
  displayName: string;
  familyName: string | null;
  givenName: string | null;
  /** How many of the run's labels go to this person: their own samples' and those sent to them. */
  labels: number;
  /** Of `labels`, those that are reprints of other collectors' specimens, sent to this person (printed_label_recipient). */
  forOthers?: number;
  /** The distinct collector lines printed for them on their own samples' labels, so staff can match the file to the cut sheets. */
  printedAs: string[];
  /** Null where the person is linked to no registration. */
  idealLogicId: string | null;
  /** True where a label of theirs was printed with a collector line that is not what their sample would print today. */
  collectorLineDiffers: boolean;
  /** Set where this person's labels are kept in the lab and not mailed (person_mailing_instruction). */
  keptInLab: boolean;
}

/** The collectors of a run, and how many labels the run holds in all. */
export interface RunCollectors {
  collectors: RunCollector[];
  /** Every label of the run, including those whose sample has no primary collector now. */
  totalLabels: number;
}

/** A part of an address that an envelope cannot be delivered without. */
export type MissingPart = "city" | "postalCode" | "stateProvince" | "country";

/** What a row says about itself, beside the names and the address. */
export type AddressNote =
  | { code: "noRegistration" | "noAddress" | "notInAnswer" | "collectorLineDiffers" | "keepInLab" }
  | { code: "incompleteAddress"; missing: MissingPart[] }
  | { code: "unaccountedLabels"; labels: number }
  /** On the row of a recipient who also collects in the run: how many of its labels are reprints of other collectors' specimens. */
  | { code: "includesOthersLabels"; labels: number };

export interface AddressRow {
  names: string[];
  line1: string;
  line2: string;
  city: string;
  stateProvince: string;
  postalCode: string;
  country: string;
  labels: number;
  printedAs: string[];
  notes: AddressNote[];
  /** True where the row holds a street address, complete or not. */
  hasAddress: boolean;
}

/**
 * Whether any primary collector of the run's labels is linked to a registration
 * and is not kept in the lab: a cheap check, made before Ideal Logic is asked.
 * A collector kept in the lab is given no address, so is not looked up.
 */
export async function runHasRegistration(db: Kysely<Database>, printRunId: number): Promise<boolean> {
  const found = await sql<{ one: number }>`
    SELECT 1 AS one
    FROM printed_label pl
    JOIN specimen sp ON sp.entity_id = pl.specimen_id
    LEFT JOIN printed_label_recipient lr ON lr.print_run_id = pl.print_run_id AND lr.specimen_id = pl.specimen_id
    LEFT JOIN sample_primary_collector pc ON pc.sample_id = sp.sample_id AND lr.specimen_id IS NULL
    JOIN person_registration reg ON reg.person_id = coalesce(lr.recipient_person_id, pc.person_id)
    LEFT JOIN person_mailing_instruction mi ON mi.person_id = reg.person_id
    WHERE pl.print_run_id = ${printRunId} AND mi.person_id IS NULL
    LIMIT 1`.execute(db);
  return found.rows.length > 0;
}

/** Whether any collector of the run is mailed and linked to a registration, so Ideal Logic must be asked. */
export function needsLookup({ collectors }: RunCollectors): boolean {
  return collectors.some((c) => !c.keptInLab && c.idealLogicId !== null);
}

/**
 * The distinct primary collectors of a run's labels, each with their
 * registration link. Every read happens in one transaction, so the labels, the
 * collectors and the links all come from one moment: a collector edited
 * meanwhile cannot be seen in one query and not in another.
 */
export async function runCollectors(db: Kysely<Database>, printRunId: number): Promise<RunCollectors> {
  return db.transaction().execute(async (trx) => {
    const total = await sql<{ n: number | bigint }>`
      SELECT count(*) AS n FROM printed_label WHERE print_run_id = ${printRunId}`.execute(trx);
    // A label counts towards a collector only when its sample has exactly one
    // primary collector. The store asserts that always holds after promotion;
    // the count guards the arithmetic should it not. A label that goes to
    // someone else counts towards that person whatever its sample's
    // collectors are, so it is not joined to them at all.
    const labels = await sql<{
      sample_id: number | bigint;
      person_id: number | bigint;
      display_name: string;
      family_name: string | null;
      given_name: string | null;
      collector_text: string;
      ideal_logic_id: string | null;
      kept_in_lab: boolean;
      primaries: number | bigint;
      elsewhere: boolean;
    }>`
      SELECT sp.sample_id, p.entity_id AS person_id, p.display_name, p.family_name, p.given_name, pl.collector_text,
             reg.ideal_logic_id, mi.person_id IS NOT NULL AS kept_in_lab,
             CASE WHEN lr.specimen_id IS NOT NULL THEN 1
                  ELSE (SELECT count(*) FROM sample_primary_collector q WHERE q.sample_id = sp.sample_id) END AS primaries,
             lr.specimen_id IS NOT NULL AS elsewhere
      FROM printed_label pl
      JOIN specimen sp ON sp.entity_id = pl.specimen_id
      LEFT JOIN printed_label_recipient lr ON lr.print_run_id = pl.print_run_id AND lr.specimen_id = pl.specimen_id
      LEFT JOIN sample_primary_collector pc ON pc.sample_id = sp.sample_id AND lr.specimen_id IS NULL
      JOIN person p ON p.entity_id = coalesce(lr.recipient_person_id, pc.person_id)
      LEFT JOIN person_registration reg ON reg.person_id = p.entity_id
      LEFT JOIN person_mailing_instruction mi ON mi.person_id = p.entity_id
      WHERE pl.print_run_id = ${printRunId}
      ORDER BY p.entity_id, pl.collector_text`.execute(trx);
    // Everyone who collects each of those samples now, to say what the labels
    // would print today.
    const everyone = await sql<{
      sample_id: number | bigint;
      display_name: string;
      given_name: string | null;
      family_name: string | null;
      label_name: string | null;
    }>`
      SELECT sc.sample_id, p.display_name, p.given_name, p.family_name, p.label_name
      FROM sample_collector sc
      JOIN person p ON p.entity_id = sc.person_id
      WHERE sc.sample_id IN (
        SELECT sp.sample_id FROM printed_label pl JOIN specimen sp ON sp.entity_id = pl.specimen_id
        WHERE pl.print_run_id = ${printRunId})
      ORDER BY sc.sample_id, sc.position`.execute(trx);
    const listOf = new Map<number, PersonNameParts[]>();
    for (const r of everyone.rows) {
      const key = Number(r.sample_id);
      if (!listOf.has(key)) listOf.set(key, []);
      listOf.get(key)!.push(r);
    }

    const byPerson = new Map<number, RunCollector>();
    for (const r of labels.rows) {
      if (Number(r.primaries) !== 1) continue;
      const id = Number(r.person_id);
      let c = byPerson.get(id);
      if (c === undefined) {
        c = {
          personId: id,
          displayName: r.display_name,
          familyName: r.family_name,
          givenName: r.given_name,
          labels: 0,
          forOthers: 0,
          printedAs: [],
          idealLogicId: r.ideal_logic_id,
          collectorLineDiffers: false,
          keptInLab: r.kept_in_lab,
        };
        byPerson.set(id, c);
      }
      c.labels += 1;
      // A label going to someone else is cut apart by who gets it, so its
      // collector line says nothing about this person and is never compared
      // with what the sample would print today.
      if (r.elsewhere) {
        c.forOthers = (c.forOthers ?? 0) + 1;
        continue;
      }
      if (!c.printedAs.includes(r.collector_text)) c.printedAs.push(r.collector_text);
      if (collectorText(listOf.get(Number(r.sample_id)) ?? []) !== r.collector_text) c.collectorLineDiffers = true;
    }
    return { collectors: [...byPerson.values()], totalLabels: Number(total.rows[0]!.n) };
  });
}

/** Lower-case letters and digits only, for a postal code, where a space means nothing: "V8W 1P6" and "v8w1p6" are one code. */
const fold = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * Lower-case, with each run of anything but letters and digits made one space,
 * for a street or a city. The boundary between runs survives, so "12 Oak St."
 * and "12 oak st" are one address while "12-14 Oak St" ("12 14 oak st") and
 * "1214 Oak St" are two.
 */
const foldWords = (s: string | null | undefined) =>
  (s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const byName = (a: RunCollector, b: RunCollector) =>
  (a.familyName ?? a.displayName).localeCompare(b.familyName ?? b.displayName) ||
  (a.givenName ?? "").localeCompare(b.givenName ?? "") ||
  a.personId - b.personId;

const countryName = (country: "USA" | "CAN" | null) => (country === "CAN" ? "CANADA" : "");

/**
 * The note for people who also collect in the run and were sent reprints of
 * other collectors' specimens: how many of their labels those are. Someone
 * who only receives such reprints needs no note, since all their labels are.
 */
const othersNote = (people: RunCollector[]): AddressNote[] => {
  const labels = people.filter((p) => p.labels > (p.forOthers ?? 0)).reduce((n, p) => n + (p.forOthers ?? 0), 0);
  return labels > 0 ? [{ code: "includesOthersLabels", labels }] : [];
};

const NO_ADDRESS = { line1: "", line2: "", city: "", stateProvince: "", postalCode: "", country: "" };

/**
 * One row per home, then the rows with an incomplete address, then one row for
 * each collector kept in the lab, then those with no address, then, if any of the run's labels are not in the file, one row saying
 * how many.
 *
 * Collectors linked to the same registration always share a row, with or without a street. Collectors
 * linked to different registrations share one only when the street, city,
 * state or province, postal code and country all agree after folding, and
 * never when the postal code is empty: the same street name in two towns is
 * two homes. Nobody is dropped.
 */
export function addressRows({ collectors, totalLabels }: RunCollectors, registrants: Registrant[]): AddressRow[] {
  const registrantById = new Map(registrants.map((r) => [r.id, r]));
  const byRegistration = new Map<string, { people: RunCollector[]; registrant: Registrant }>();
  // Collectors with no address, one entry for each registration they share
  // (a household with no street is one envelope's worth of nothing, not two),
  // and one each where they have no registration at all.
  const unaddressed = new Map<string, { people: RunCollector[]; code: "noRegistration" | "noAddress" | "notInAnswer" }>();
  const noted = (c: RunCollector, code: "noRegistration" | "noAddress" | "notInAnswer"): void => {
    const key = c.idealLogicId === null ? `person:${c.personId}` : `registration:${c.idealLogicId}`;
    const same = unaddressed.get(key);
    if (same === undefined) unaddressed.set(key, { people: [c], code });
    else same.people.push(c);
  };
  // One row each, never merged: two people kept in the lab are two bundles of
  // labels, whatever registration they are linked to. Their registration is
  // not looked up.
  const keptInLabRows: AddressRow[] = [];
  for (const c of [...collectors].sort(byName)) {
    if (c.keptInLab) {
      keptInLabRows.push({
        names: [c.displayName],
        ...NO_ADDRESS,
        labels: c.labels,
        printedAs: [...c.printedAs],
        notes: [
          { code: "keepInLab" },
          ...(c.collectorLineDiffers ? [{ code: "collectorLineDiffers" } as const] : []),
          ...othersNote([c]),
        ],
        hasAddress: false,
      });
      continue;
    }
    if (c.idealLogicId === null) {
      noted(c, "noRegistration");
      continue;
    }
    const registrant = registrantById.get(c.idealLogicId);
    if (registrant === undefined) {
      noted(c, "notInAnswer");
      continue;
    }
    if (registrant.address === null || foldWords(registrant.address.street) === "") {
      noted(c, "noAddress");
      continue;
    }
    const same = byRegistration.get(registrant.id);
    if (same === undefined) byRegistration.set(registrant.id, { people: [c], registrant });
    else same.people.push(c);
  }
  const noAddressRows: AddressRow[] = [...unaddressed.values()].map(({ people, code }) => {
    const printedAs: string[] = [];
    for (const p of people) for (const t of p.printedAs) if (!printedAs.includes(t)) printedAs.push(t);
    return {
      names: people.map((p) => p.displayName),
      ...NO_ADDRESS,
      labels: people.reduce((n, p) => n + p.labels, 0),
      printedAs,
      notes: [
        { code },
        ...(people.some((p) => p.collectorLineDiffers) ? [{ code: "collectorLineDiffers" } as const] : []),
        ...othersNote(people),
      ],
      hasAddress: false,
    };
  });

  // Registrations at one home are merged, in the order of their first collector.
  const homes = new Map<string, { people: RunCollector[]; registrant: Registrant }>();
  for (const reg of byRegistration.values()) {
    const a = reg.registrant.address!;
    const base = [foldWords(a.street), foldWords(a.city), foldWords(a.stateProvince), fold(a.postalCode), a.country ?? ""].join("|");
    const key = fold(a.postalCode) === "" ? `${base}|registration:${reg.registrant.id}` : base;
    const home = homes.get(key);
    if (home === undefined) homes.set(key, { people: [...reg.people], registrant: reg.registrant });
    else home.people.push(...reg.people);
  }

  const complete: AddressRow[] = [];
  const incomplete: AddressRow[] = [];
  for (const { people, registrant } of homes.values()) {
    const a = registrant.address!;
    const lines = a.street
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== "");
    const printedAs: string[] = [];
    for (const p of people) for (const t of p.printedAs) if (!printedAs.includes(t)) printedAs.push(t);
    const missing: MissingPart[] = [];
    if (foldWords(a.city) === "") missing.push("city");
    if (foldWords(a.stateProvince) === "") missing.push("stateProvince");
    if (fold(a.postalCode) === "") missing.push("postalCode");
    if (a.country === null) missing.push("country");
    const notes: AddressNote[] = [];
    if (missing.length > 0) notes.push({ code: "incompleteAddress", missing });
    if (people.some((p) => p.collectorLineDiffers)) notes.push({ code: "collectorLineDiffers" });
    notes.push(...othersNote(people));
    (missing.length > 0 ? incomplete : complete).push({
      names: people.map((p) => p.displayName),
      line1: lines[0] ?? "",
      line2: lines.slice(1).join(", "),
      city: a.city ?? "",
      stateProvince: a.stateProvince ?? "",
      postalCode: a.postalCode ?? "",
      country: countryName(a.country),
      labels: people.reduce((n, p) => n + p.labels, 0),
      printedAs,
      notes,
      hasAddress: true,
    });
  }

  const rows = [...complete, ...incomplete, ...keptInLabRows, ...noAddressRows];
  // Labels follow today's primary collector, so a sample that has none now, or
  // more than one, leaves a stack of labels out of this file.
  const inFile = collectors.reduce((n, c) => n + c.labels, 0);
  const missingLabels = Math.max(0, totalLabels - inFile);
  if (missingLabels > 0) {
    rows.push({
      names: [],
      ...NO_ADDRESS,
      labels: missingLabels,
      printedAs: [],
      notes: [{ code: "unaccountedLabels", labels: missingLabels }],
      hasAddress: false,
    });
  }
  return rows;
}
