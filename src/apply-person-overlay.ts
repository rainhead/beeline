import type { DuckDBConnection } from "@duckdb/node-api";
import { refreshWaivers } from "./apply-sample-overlay.js";
import { pathToFileURL } from "node:url";
import { PROGRAM_MEMBERSHIP } from "./model.js";
import { splitCodes, splitRefs, parseRef, parseNumberRange, type OverlayField, type PersonOverlayRow } from "./person-overlay.js";

/**
 * Apply staff decisions about people to the store (ADR 0004 overlay, keyed as
 * described in person-overlay.ts). Runs at the end of legacy promotion so a
 * rebuilt store carries every decision forward, and again in-process whenever
 * the roster screen records one, so an edit is live without a rebuild.
 *
 * Nothing here guesses. A reference that names nobody, an account already held
 * by someone else, an atlas code that does not exist — each is returned as an
 * unresolved row for a human to look at, never quietly dropped and never
 * applied to the nearest plausible person.
 */

export interface Unresolved {
  person_ref: string;
  field: string;
  reason: string;
}

export interface ApplyResult {
  applied: number;
  unresolved: Unresolved[];
}

/** A resolved person, or why not — `missing` marking the one recoverable case. */
type Found = { id: number } | { problem: string; missing?: true };

const rows = async (conn: DuckDBConnection, sql: string, params: unknown[] = []) =>
  (await (await conn.run(sql, params as never)).getRows()) as unknown[][];

const scalar = async (conn: DuckDBConnection, sql: string, params: unknown[] = []) => {
  const r = await rows(conn, sql, params);
  return r[0]?.[0] ?? null;
};

const tableExists = async (conn: DuckDBConnection, name: string) =>
  Number(await scalar(conn, `SELECT count(*) FROM information_schema.tables WHERE table_name = $1`, [name])) > 0;

/**
 * ref → person_id, resolved against the promoted state.
 *
 * `name:` looks in legacy_person_name — the table promotion builds from the
 * distinct recordedBy names, and the natural key a rebuild reproduces — before
 * falling back to person.display_name for people who arrived through iNat
 * rather than legacy. Consulting the promoted name rather than the current one
 * is what lets a rename be replayed: renaming someone does not move the
 * reference that renamed them.
 */
export async function resolver(conn: DuckDBConnection, overlay: readonly PersonOverlayRow[] = []) {
  const byName = new Map<string, number[]>();
  if (await tableExists(conn, "legacy_person_name")) {
    for (const [name, id] of await rows(conn, `SELECT name, person_id FROM legacy_person_name`)) {
      byName.set(String(name), [...(byName.get(String(name)) ?? []), Number(id)]);
    }
  }
  // Legacy's mapping is authoritative where it exists — it keeps the promoted
  // name whatever the person is called now — so a name it already covers is
  // left alone. Everyone else is APPENDED, not set: two people sharing a
  // display name have to reach the ambiguity check below. Keeping only the
  // first would resolve an ambiguous reference to whichever person the scan
  // happened to reach first, which is the one outcome this whole module
  // refuses to produce.
  const fromLegacy = new Set(byName.keys());
  for (const [name, id] of await rows(conn, `SELECT display_name, entity_id FROM person`)) {
    const key = String(name);
    if (fromLegacy.has(key)) continue;
    byName.set(key, [...(byName.get(key) ?? []), Number(id)]);
  }
  const byInat = new Map<string, number>();
  for (const [uid, pid] of await rows(conn, `SELECT inat_user_id, person_id FROM inat_account`)) {
    byInat.set(String(uid), Number(pid));
  }
  // A rename the overlay itself records: `name:Ada Collector` still names the
  // person now called `Ada Collector-Smith`. Legacy-promoted stores get this
  // free from legacy_person_name, which keeps the promoted name whatever the
  // person is called later — but a store with no legacy staging has only the
  // current name, and without this a rename would orphan every later decision
  // about that person on replay.
  // Both directions. Forward covers a row that still names someone by the
  // name a previous row changed; backward covers the commoner case, a row the
  // app wrote after a rename and so keyed on the NEW name, replayed against a
  // freshly promoted store that only knows the old one.
  // Backward is keyed on the reference the rename row used, not on a name:
  // the roster renames somebody through `inat:` whenever their old name was
  // shared, and a rename it could not follow orphaned every later row about
  // the person under their new, now unique, name.
  // Every rename onto a name, not the last: the names form writes a
  // display_name row on every save, so a person renamed and then edited
  // again carries a row renaming them to the name they already have, which
  // must not hide the rename that reaches them. Two different people renamed
  // onto one name are an ambiguity, reported below like any other.
  const renamedTo = new Map<string, string>();
  const renamedFrom = new Map<string, string[]>();
  for (const r of overlay) {
    if (r.field !== "display_name") continue;
    const parsed = parseRef(r.person_ref);
    if (parsed === null) continue;
    if (parsed.kind === "name") renamedTo.set(parsed.key, r.value);
    renamedFrom.set(r.value, [...(renamedFrom.get(r.value) ?? []), r.person_ref]);
  }
  // A name a `create` row claims is a person of its own, never the name
  // somebody else is renamed to in the same file: admitting Nan Staffer and
  // renaming Ada Collector to Nan Staffer are decisions about two people.
  // Reaching a claimed name through the rename answered the create with
  // "already exists", minted nobody, and landed every row about the new
  // person — their account binding first — on the renamed one.
  const claimed = new Set<string>();
  for (const r of overlay) {
    if (r.field !== "create") continue;
    const parsed = parseRef(r.person_ref);
    if (parsed?.kind === "name") claimed.add(parsed.key);
  }

  const lookup = (key: string, seen: Set<string>): Found => {
    const ids = byName.get(key);
    if (ids !== undefined) {
      if (ids.length > 1) return { problem: `'${key}' names ${ids.length} people` };
      return { id: ids[0]! };
    }
    if (claimed.has(key)) return { problem: `no person named '${key}'`, missing: true };
    // Backward first: a rename row's own reference names the person it is
    // about. Forward — whoever now carries the name this one was changed to
    // — is consulted only when no rename reaches the name, because a
    // namesake who already had the new name answers it wrongly: Ada renamed
    // to Eve and then to Bo, beside another Bo, used to land on the other Bo.
    const through = (refs: readonly string[]): Set<number> => {
      const reached = new Set<number>();
      for (const ref of refs) {
        const parsed = parseRef(ref);
        if (parsed === null) continue;
        if (parsed.kind === "inat") {
          const id = byInat.get(parsed.key);
          if (id !== undefined) reached.add(id);
          continue;
        }
        if (seen.has(parsed.key)) continue;
        seen.add(parsed.key);
        const found = lookup(parsed.key, seen);
        if ("id" in found) reached.add(found.id);
      }
      return reached;
    };
    const to = renamedTo.get(key);
    const reached = through(renamedFrom.get(key) ?? []);
    if (reached.size === 0 && to !== undefined) for (const id of through([`name:${to}`])) reached.add(id);
    if (reached.size > 1) return { problem: `'${key}' names ${reached.size} people` };
    if (reached.size === 1) return { id: [...reached][0]! };
    // `missing` rather than just a reason: `create` may act on nobody-of-that-
    // name, and must not act on a name two people share. Only this branch
    // says the store has room for a new person.
    return { problem: `no person named '${key}'`, missing: true };
  };

  const resolve = (ref: string): Found => {
    const parsed = parseRef(ref);
    if (parsed === null) return { problem: `'${ref}' is not a person reference` };
    if (parsed.kind === "inat") {
      const id = byInat.get(parsed.key);
      return id === undefined ? { problem: `no person holds iNat account ${parsed.key}` } : { id };
    }
    return lookup(parsed.key, new Set([parsed.key]));
  };

  // A person minted mid-run has to be findable by the rows that follow —
  // the account binding and the admin grant are separate decisions about
  // somebody who did not exist when these maps were built.
  const remember = (name: string, id: number) => byName.set(name, [id]);

  return { resolve, remember };
}

export async function applyPersonOverlay(
  conn: DuckDBConnection,
  overlay: readonly PersonOverlayRow[],
): Promise<ApplyResult> {
  const result: ApplyResult = { applied: 0, unresolved: [] };
  if (overlay.length === 0) return result;
  const { resolve, remember } = await resolver(conn, overlay);
  const fail = (r: PersonOverlayRow, reason: string) =>
    result.unresolved.push({ person_ref: r.person_ref, field: r.field, reason });

  // `create` first, whatever order the file is in. The overlay is a set of
  // decisions rather than a script, and every other decision about a person
  // admitted here would otherwise resolve to nobody depending on line order.
  for (const row of overlay) {
    if (row.field !== "create") continue;
    const problem = await create(conn, row.person_ref, resolve, remember);
    if (problem !== null) fail(row, problem);
    else result.applied++;
  }

  for (const row of overlay) {
    if (row.field === "create") continue;
    const found = resolve(row.person_ref);
    if ("problem" in found) { fail(row, found.problem); continue; }
    const problem = await applyField(conn, found.id, row.field, row.value, row.author, resolve);
    if (problem !== null) fail(row, problem);
    else result.applied++;
  }
  // An account bound or moved changes which observations claim a sample, so
  // what a waived duplicate-number flag says (schema/050).
  await refreshWaivers(conn);
  return result;
}

/**
 * Admit a person the records never mention (beeline-2c3.32). Promotion mints
 * people from recordedBy names and iNat observers, so a staffer who collects
 * nothing has no other way in — and no way to sign in, since the approval gate
 * is an account bound to a person.
 *
 * Idempotent: a ref that already resolves is a replay, not a duplicate, which
 * is what lets this row sit in the curated file and be applied on every
 * rebuild. Ambiguity is refused rather than resolved by minting a third
 * person of the same name.
 */
async function create(
  conn: DuckDBConnection,
  ref: string,
  resolve: (ref: string) => Found,
  remember: (name: string, id: number) => void,
): Promise<string | null> {
  const found = resolve(ref);
  if ("id" in found) return null;
  const parsed = parseRef(ref);
  // An iNat id names an ACCOUNT, and a person the store has never seen holds
  // none — there would be no display name to give them. The name is the ref,
  // and the account follows as its own decision.
  if (parsed === null || parsed.kind !== "name") {
    return `create names a person by name: ('${ref}' would leave them with no name)`;
  }
  // Everything else the resolver refuses it still refuses: a name two people
  // share must not become a name three people share.
  if (!found.missing) return found.problem;
  const id = await scalar(conn, `INSERT INTO person (display_name) VALUES ($1) RETURNING entity_id`, [parsed.key]);
  if (id === null) return `could not create '${parsed.key}'`;
  remember(parsed.key, Number(id));
  return null;
}

/** One field onto one person; a string reason if it could not be set. */
async function applyField(
  conn: DuckDBConnection,
  personId: number,
  field: OverlayField,
  value: string,
  /** Who decided — the overlay row's author, recorded on the grant. */
  author: string,
  /** Resolves a person reference, for the fields whose VALUE names a person. */
  resolve: (ref: string) => Found,
): Promise<string | null> {
  if (field === "inat_user_id") {
    if (value === "") {
      await conn.run(`DELETE FROM inat_account WHERE person_id = $1`, [personId] as never);
      return null;
    }
    const [idPart, loginPart] = value.split(" ");
    const uid = Number(idPart);
    const holder = await scalar(conn, `SELECT person_id FROM inat_account WHERE inat_user_id = $1`, [uid]);
    if (holder !== null && Number(holder) !== personId) {
      return `iNat account ${uid} is already bound to person ${Number(holder)}`;
    }
    // Keep a login we already know over the number, so an id-only row does not
    // blank a good display value.
    const known = await scalar(conn, `SELECT login FROM inat_account WHERE inat_user_id = $1`, [uid]);
    const login = loginPart ?? (known === null ? String(uid) : String(known));
    await conn.run(`DELETE FROM inat_account WHERE person_id = $1`, [personId] as never);
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES ($1, $2, $3)`, [
      personId,
      uid,
      login,
    ] as never);
    return null;
  }

  if (field === "admin") {
    if (value === "no") {
      await conn.run(`DELETE FROM person_admin WHERE person_id = $1`, [personId] as never);
    } else {
      await conn.run(
        `INSERT INTO person_admin (person_id, granted_by) VALUES ($1, $2) ON CONFLICT (person_id) DO NOTHING`,
        [personId, author] as never,
      );
    }
    return null;
  }

  if (field === "acts_for") {
    // The row states the complete set, so replace it wholesale: latest-wins on
    // one row per (person_ref, field) cannot express "add one more".
    const refs = splitRefs(value);
    const targets: number[] = [];
    for (const ref of refs) {
      const found = resolve(ref);
      if ("problem" in found) return found.problem;
      if (found.id === personId) return `cannot act for themselves ('${ref}')`;
      targets.push(found.id);
    }
    // All or nothing: a half-applied grant set would silently drop whoever
    // came after the reference that failed, and the failure is already
    // reported. Deleting first is what makes a shrinking set replayable.
    await conn.run(`DELETE FROM person_delegate WHERE person_id = $1`, [personId] as never);
    for (const target of targets) {
      await conn.run(
        `INSERT INTO person_delegate (person_id, acts_for_id, granted_by) VALUES ($1, $2, $3)
         ON CONFLICT (person_id, acts_for_id) DO NOTHING`,
        [personId, target, author] as never,
      );
    }
    return null;
  }

  if (field === "shared_login_numbers") {
    // One row per person, replaced wholesale as acts_for is: the value is the
    // person's whole claim on the login, and an empty value takes it back.
    if (value === "") {
      await conn.run(`DELETE FROM shared_login_number_range WHERE person_id = $1`, [personId] as never);
      return null;
    }
    const range = parseNumberRange(value);
    if (range === null) return `'${value}' is not a range of numbers on an iNat account`;
    // Two people holding the same number on one login would leave minting
    // guessing, so the later row is refused and the earlier one stays. No
    // check that anyone holds the account: an unheld account mints nothing,
    // and the same pass may bind it afterwards.
    const clash = await scalar(
      conn,
      `SELECT p.display_name FROM shared_login_number_range r JOIN person p ON p.entity_id = r.person_id
       WHERE r.inat_user_id = $1 AND r.person_id <> $2
         AND r.number_from <= coalesce($4, 2147483647) AND $3 <= coalesce(r.number_to, 2147483647)`,
      [range.userId, personId, range.from, range.to] as never,
    );
    if (clash !== null) return `numbers ${range.from}-${range.to ?? ""} on iNat account ${range.userId} overlap those of ${String(clash)}`;
    await conn.run(`DELETE FROM shared_login_number_range WHERE person_id = $1`, [personId] as never);
    await conn.run(
      `INSERT INTO shared_login_number_range (person_id, inat_user_id, number_from, number_to, granted_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [personId, range.userId, range.from, range.to, author] as never,
    );
    return null;
  }

  if (field === "leads") {
    // The complete set, all or nothing, by acts_for's rule and for its
    // reason: a half-applied set would silently drop whichever program came
    // after the code that failed. Unlike acts_for, a lead already held is
    // kept rather than deleted and re-inserted, because promotion replays
    // this on every pass and would otherwise restamp granted_at each time.
    const programs: number[] = [];
    for (const code of splitCodes(value)) {
      const program = await scalar(conn, `SELECT entity_id FROM program WHERE code = $1`, [code]);
      if (program === null) return `no program with code '${code}'`;
      programs.push(Number(program));
    }
    const held = await conn.run(`SELECT program_id FROM program_lead WHERE person_id = $1`, [personId] as never);
    for (const [program] of await held.getRows()) {
      if (!programs.includes(Number(program))) {
        await conn.run(`DELETE FROM program_lead WHERE person_id = $1 AND program_id = $2`, [
          personId,
          Number(program),
        ] as never);
      }
    }
    for (const program of programs) {
      await conn.run(
        `INSERT INTO program_lead (program_id, person_id, granted_by) VALUES ($1, $2, $3)
         ON CONFLICT (program_id, person_id) DO NOTHING`,
        [program, personId, author] as never,
      );
    }
    return null;
  }

  if (field === "home_atlas") {
    // Clearing goes back to "never asked", which is not the same as "asked,
    // and no atlas applies" — that answer is PROGRAM_MEMBERSHIP, and telling
    // the two apart is the whole point of person_membership (beeline-lcl).
    if (value === "") {
      await conn.run(`DELETE FROM person_membership WHERE person_id = $1`, [personId] as never);
      return null;
    }
    // Membership is a program (schema/010): any program by its code, or
    // Master Melittology itself, which the overlay spells `program`, since
    // the file is the durable record and its vocabulary outlives the schema.
    const program = await scalar(conn, `SELECT entity_id FROM program WHERE code = $1`, [
      value === PROGRAM_MEMBERSHIP ? "MM" : value,
    ]);
    if (program === null) return `no program with code '${value}' ('${PROGRAM_MEMBERSHIP}' for Master Melittology with no atlas)`;
    await conn.run(
      `INSERT INTO person_membership (person_id, program_id) VALUES ($1, $2)
       ON CONFLICT (person_id) DO UPDATE SET program_id = excluded.program_id`,
      [personId, Number(program)] as never,
    );
    return null;
  }

  if (field === "orcid") {
    // An iD credits one person, so one staff has already given somebody else
    // is refused rather than moved: which of the two it belongs to is a
    // person's question, and quietly taking it away from the first would be
    // the answer nobody gave.
    if (value === "") {
      await conn.run(`DELETE FROM person_orcid WHERE person_id = $1`, [personId] as never);
      return null;
    }
    const holder = await scalar(conn, `SELECT person_id FROM person_orcid WHERE orcid = $1`, [value]);
    if (holder !== null && Number(holder) !== personId) {
      return `ORCID ${value} is already recorded for person ${Number(holder)}`;
    }
    await conn.run(
      `INSERT INTO person_orcid (person_id, orcid) VALUES ($1, $2)
       ON CONFLICT (person_id) DO UPDATE SET orcid = excluded.orcid`,
      [personId, value] as never,
    );
    return null;
  }

  // The name columns. Blank clears to NULL, except display_name, which the
  // parser already refuses to blank.
  const columns: Partial<Record<OverlayField, string>> = {
    display_name: "display_name",
    given_name: "given_name",
    family_name: "family_name",
    label_name: "label_name",
  };
  const column = columns[field];
  if (column === undefined) return `cannot apply '${field}'`;
  await conn.run(`UPDATE person SET ${column} = $1 WHERE entity_id = $2`, [
    value === "" ? null : value,
    personId,
  ] as never);
  return null;
}

// CLI: pnpm person:apply [db] — replay the overlay onto a store that already
// exists. Promotion does this at the end of a rebuild; this is the same step
// for a deployed store, where a bulk decision (a roster import, a curated file
// graduated into git) has to land without one.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { openDuckDb } = await import("./db.js");
  const { mergeOverlays, readOverlay } = await import("./person-overlay.js");
  // BEELINE_DB before the bare default, as db:migrate and promotion do: run
  // with no argument on a deployment whose store is not in the working
  // directory, this would otherwise CREATE an empty one beside the app and
  // apply the overlay to that.
  const dbPath = process.argv[2] ?? process.env.BEELINE_DB ?? "beeline.duckdb";
  const curated = process.argv[3] ?? "ingest/person-overlay.csv";
  const app = process.argv[4] ?? "data/person-overlay.csv";
  const instance = await openDuckDb(dbPath);
  const conn = await instance.connect();
  const result = await applyPersonOverlay(conn, mergeOverlays(await readOverlay(curated), await readOverlay(app)));
  await conn.run("CHECKPOINT");
  conn.closeSync();
  console.log(JSON.stringify(result, null, 2));
}
