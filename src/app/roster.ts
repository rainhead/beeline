import { sql, type Kysely, type RawBuilder } from "kysely";
import { likeContains } from "./like-pattern.js";
import { PROGRAM_MEMBERSHIP, type Database, type MembershipKind } from "../model.js";
import type { PersonChange } from "../person-change.js";
import { splitCodes } from "../person-overlay.js";
import type { Messages } from "./messages/index.js";
import { defineListing, fieldOf, type QueryOf } from "./listing-definition.js";
import { ALL, countSpecimens, EMPTY_QUERY, listingHref, STAFF_READER, toCsv } from "./listings.js";

/**
 * The people roster: who is in the store, and which iNaturalist account each
 * one signs in with. A listing of people, first and — after cutover — only.
 *
 * The account a person files under is a conclusion promotion drew from their
 * older records, and when it drew a wrong one (beeline-eft) nothing on any
 * screen said so: 'andonymelathopoulos' looked exactly as settled as
 * 'amelathopoulos' until someone counted the records behind each. So a wrong
 * one still has to be visible here. But checking them is a job that ends when
 * the legacy records stop being the source, so it does not get a column, a
 * sort order, or a vocabulary of its own: a row says something only when
 * something is wrong with it, in the words anyone would use.
 */

export const PAGE_SIZE = 50;

/**
 * How many of the log's newest entries the roster shows. Small on purpose:
 * the panel answers "has anything happened to these people lately", and the
 * whole story of any one of them is on their own page.
 */
export const RECENT_CHANGES = 8;

export type BindingVerdict =
  /** The account is the one most of their records use. */
  | "supported"
  /** Another account on their records is used far more — probably wrong. */
  | "outweighed"
  /** An account no older record of theirs mentions. */
  | "unattested"
  /** No account: they cannot sign in. */
  | "unbound"
  /** Nothing to weigh — an iNat-native person, or a store without staging. */
  | "no-evidence";

/** The two that mean something is wrong, and the only two a row reports. */
export const LOOKS_WRONG: readonly BindingVerdict[] = ["outweighed", "unattested"];

export interface RosterRow {
  person_id: number;
  display_name: string;
  login: string | null;
  inat_user_id: number | null;
  samples: number;
  /**
   * Where they belong (schema/010). Null = nobody has said; 'atlas' = a
   * program with a region, named in atlas_code; 'program' = somebody said,
   * and the answer is Master Melittology itself with no member atlas — a real
   * state, not a gap to chase (beeline-lcl). Read off the program since the
   * fold of 2026-10-31, when the row stopped carrying a kind of its own.
   */
  membership: MembershipKind | null;
  atlas_code: string | null;
  /** The atlas as people abbreviate it (program_abbreviation), for display; atlas_code is the key. */
  atlas_abbreviation: string | null;
  is_admin: boolean;
  /** The codes of the programs they lead, alphabetical; empty for almost everybody (beeline-7c1). */
  leads: string[];
  /** The same, as people write them (WABA, not WaBA), joined for the roster's Leads column. */
  leads_shown: string;
  /** Records backing the bound login, null when there is nothing to weigh. */
  bound_records: number | null;
  /** The best-attested account on their records, and its count. */
  top_login: string | null;
  top_uid: number | null;
  top_records: number | null;
  /**
   * Who holds that account, when it is somebody else. A household shares one
   * iNaturalist login and only one of them can hold it (inat_user_id is
   * unique), so the partner's row would otherwise read as a blank where the
   * truth is "signs in as Gretchen" — beeline-eyk, Robert Pederson and his
   * 1,087 samples.
   */
  top_holder: string | null;
  verdict: BindingVerdict;
  /** When they last collected, and when they were last here. Both say the
   * same thing in different registers: is this person still active. */
  last_sample: Date | string | null;
  /** A request they made. Null for anyone who has not been here since
   * person_activity existed, which is when the sign-in below has to answer. */
  last_visit: Date | string | null;
  /** When they last signed in — the weaker answer, printed as itself. */
  last_login: Date | string | null;
}

/**
 * Still active, or gone quiet: collected a sample or been here within the
 * last twelve months, or neither (beeline-caa). Either date counts, since
 * somebody can collect for years without signing in and sign in without
 * having collected since 2019.
 */
export type ActivityFilter = "any" | "active" | "inactive";
export const ACTIVITY_FILTERS = ["any", "active", "inactive"] as const;
export const ACTIVE_WITHIN_MONTHS = 12;

/** Where the person belongs: an atlas code, the program, nobody has said, or the filter off. */
export const MEMBER_ANY = "";
export const MEMBER_UNRECORDED = "unrecorded";

/** Which program they lead: a program code, any program at all, or the filter off. */
export const LEAD_OFF = "";
export const LEAD_SOME = "any";

/** A program, as a form or a filter offers it (schema/010, beeline-7c1). */
export interface ProgramOption {
  code: string;
  name: string;
}

/** The atlases first, in the order they were seeded, then the programs with no region. */
export async function programOptions(db: Kysely<Database>): Promise<ProgramOption[]> {
  // Seed order (schema/010): the atlases, then Master Melittology and the BLM surveys.
  return db.selectFrom("program").select(["code", "name"]).orderBy("entity_id").execute();
}

export type RosterSort = "name" | "login" | "samples" | "lastSample" | "lastSeen" | "membership";
export const ROSTER_SORTS = ["name", "login", "samples", "lastSample", "lastSeen", "membership"] as const;
export type SortDirection = "asc" | "desc";
/** Ordered as a roster: the people who collect most, first, and then by name. */
export const DEFAULT_ROSTER_SORT: RosterSort = "samples";

/**
 * One People sort. `kind` gives the menu its words ("A to Z", "newest first"); `first` is the direction it runs
 * when the URL does not say, which here is the largest or newest first for counts and dates (unlike the record
 * listings, whose counts start smallest). `order` is over the judged roster's own column names; every order is
 * followed by the same ending, in {@link rosterOrder}.
 */
export interface RosterSortDef {
  kind: "text" | "number" | "date";
  first: SortDirection;
  order(dir: SortDirection): RawBuilder<unknown>;
}
const rosterDir = (dir: SortDirection) => (dir === "desc" ? sql`DESC` : sql`ASC`);
export const ROSTER_SORT_DEFS: { [K in RosterSort]: RosterSortDef } = {
  name: { kind: "text", first: "asc", order: (dir) => sql`lower(display_name) ${rosterDir(dir)}` },
  login: { kind: "text", first: "asc", order: (dir) => sql`lower(login) ${rosterDir(dir)} NULLS LAST` },
  samples: { kind: "number", first: "desc", order: (dir) => sql`samples ${rosterDir(dir)}` },
  lastSample: { kind: "date", first: "desc", order: (dir) => sql`last_sample ${rosterDir(dir)} NULLS LAST` },
  lastSeen: { kind: "date", first: "desc", order: (dir) => sql`greatest(last_visit, last_login) ${rosterDir(dir)} NULLS LAST` },
  membership: { kind: "text", first: "asc", order: (dir) => sql`coalesce(atlas_code, membership) ${rosterDir(dir)} NULLS LAST` },
};
export const defaultRosterDirection = (key: RosterSort): SortDirection => ROSTER_SORT_DEFS[key].first;

/** What reading a roster URL needs to know: which atlas and program codes exist. */
export interface RosterParseOptions {
  atlasCodes: readonly string[];
  programCodes: readonly string[];
}
/** What a filter needs to know to say whether it is narrowing the roster; none does. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export type RosterUseContext = {};
/** What a pill needs to know to be worded: the names of the atlases and programs a code stands for. */
export interface RosterViewContext {
  atlases: ReadonlyArray<{ code: string; name: string }>;
  programs: readonly ProgramOption[];
}

const field = fieldOf<RosterParseOptions, RosterUseContext, RosterViewContext>();

const isChoice = <V extends string>(choices: readonly V[], raw: string): raw is V => (choices as readonly string[]).includes(raw);

/**
 * A flag that is on when the URL says 1. The roster has always written 1 and
 * read nothing else as on; the pill's wording is the one the column's menu uses.
 */
const flagField = (param: string, pill: (m: Messages) => { label: string; value: string }) =>
  field<boolean>({
    param,
    empty: false,
    parse: (params) => params.get(param) === "1",
    write: () => "1",
    pill: (_v, m) => pill(m),
  });

/**
 * The roster's fields, defined once (beeline-k407) with the machinery the
 * Samples and Specimens listings use. The URL names the search "q" and the
 * query calls it search; the search is trimmed and not cut, and the page number
 * has no cap, as before. What a filter does to the statement is in
 * {@link listRoster}, which is one statement whose conditions are always there.
 */
export const ROSTER = defineListing<RosterParseOptions, RosterUseContext, RosterViewContext>()({
  lead: {},
  filters: {
    search: field<string>({
      param: "q",
      empty: "",
      parse: (params) => (params.get("q") ?? "").trim(),
      write: (v) => v,
      pill: (v, m) => ({ label: m.people.search, value: v }),
    }),
    /** Only rows whose account does not match the records behind it. */
    suspect: flagField("suspect", (m) => ({ label: m.people.colAccount, value: m.people.onlySuspect })),
    active: field<ActivityFilter>({
      param: "active",
      empty: "any",
      parse: (params) => {
        const raw = params.get("active") ?? "";
        return isChoice(ACTIVITY_FILTERS, raw) ? raw : "any";
      },
      write: (v) => v,
      pill: (v, m) => ({ label: m.people.activity, value: v === "active" ? m.people.activityActive : m.people.activityInactive }),
    }),
    member: field<string>({
      param: "member",
      empty: MEMBER_ANY,
      parse: (params, opts) => {
        const member = params.get("member") ?? "";
        return member === PROGRAM_MEMBERSHIP || member === MEMBER_UNRECORDED || opts.atlasCodes.includes(member) ? member : MEMBER_ANY;
      },
      write: (v) => v,
      pill: (v, m, view) => ({
        label: m.people.colMembership,
        value:
          v === PROGRAM_MEMBERSHIP
            ? m.people.membershipProgram
            : v === MEMBER_UNRECORDED
              ? m.people.memberUnrecorded
              : (view.atlases.find((a) => a.code === v)?.name ?? v),
      }),
    }),
    /** Only the admins. */
    admin: flagField("admin", (m) => ({ label: m.people.colAdmin, value: m.people.onlyAdmins })),
    /** Only the leads of one program, or of any (LEAD_SOME); LEAD_OFF for everyone. */
    lead: field<string>({
      param: "lead",
      empty: LEAD_OFF,
      parse: (params, opts) => {
        const lead = params.get("lead") ?? "";
        return lead === LEAD_SOME || opts.programCodes.includes(lead) ? lead : LEAD_OFF;
      },
      write: (v) => v,
      pill: (v, m, view) => ({
        label: m.people.colLeads,
        value: v === LEAD_SOME ? m.people.leadSome : (view.programs.find((x) => x.code === v)?.name ?? v),
      }),
    }),
  },
  tail: {
    sort: field<RosterSort>({
      param: "sort",
      empty: DEFAULT_ROSTER_SORT,
      parse: (params) => {
        const raw = params.get("sort") ?? "";
        return isChoice(ROSTER_SORTS, raw) ? raw : DEFAULT_ROSTER_SORT;
      },
      write: (v) => v,
    }),
    // In the URL only when it is not the sort's own default direction.
    dir: field<SortDirection>({
      param: "dir",
      empty: defaultRosterDirection(DEFAULT_ROSTER_SORT),
      parse: (params, _opts, soFar) => {
        const dir = params.get("dir");
        return dir === "asc" || dir === "desc" ? dir : defaultRosterDirection(soFar.sort as RosterSort);
      },
      write: (v) => v,
      emit: (v, { merged }) => (v !== defaultRosterDirection(merged.sort as RosterSort) ? v : null),
    }),
    /** 1-based; any whole number from 1. */
    page: field<number>({
      param: "page",
      empty: 1,
      parse: (params) => {
        const page = Number(params.get("page") ?? "1");
        return Number.isInteger(page) && page >= 1 ? page : 1;
      },
      write: (v) => String(v),
      emit: (v) => (v > 1 ? String(v) : null),
    }),
  },
});

export type RosterQuery = QueryOf<(typeof ROSTER)["fields"], Record<never, never>, Record<never, never>>;

export const EMPTY_ROSTER_QUERY: RosterQuery = ROSTER.EMPTY;

export function parseRosterQuery(
  params: URLSearchParams,
  atlasCodes: readonly string[] = [],
  programCodes: readonly string[] = [],
): RosterQuery {
  return ROSTER.parse(params, { atlasCodes, programCodes });
}

/** The query as URL parameters: one place, so hidden inputs and hrefs agree about what a default looks like. */
export function rosterParams(query: RosterQuery, overrides: Partial<RosterQuery> = {}): URLSearchParams {
  return ROSTER.params(query, overrides);
}

export function rosterHref(query: RosterQuery, overrides: Partial<RosterQuery> = {}, path = "/people"): string {
  return ROSTER.href(path, query, overrides);
}

/** Whether anything but the sort is narrowing the roster. */
export const isRosterFiltered = (q: RosterQuery) => ROSTER.isFiltered(q);

/**
 * Whether legacy staging is still attached. Without it there is nothing to
 * weigh an account against, so the screen drops the checking apparatus
 * entirely rather than reporting a verdict it did not reach — which is also
 * the shape this page takes after cutover.
 */
export async function hasLegacyEvidence(db: Kysely<Database>): Promise<boolean> {
  const found = await sql<{ n: number | bigint }>`
    SELECT count(*) AS n FROM information_schema.tables
    WHERE table_name IN ('legacy_occurrence', 'legacy_person_map')`.execute(db);
  return Number(found.rows[0]?.n ?? 0) === 2;
}

/**
 * When somebody was last here — a visit, meaning a request they actually made.
 * `person_activity` is the durable record and `session` the live one, fresher
 * inside the activity table's one-hour throttle; both are the same kind of
 * evidence, so the later wins.
 */
const lastVisitSql = sql`greatest(
  (SELECT act.last_seen_at FROM person_activity act WHERE act.inat_user_id = a.inat_user_id),
  (SELECT max(sn.last_seen_at) FROM session sn
     JOIN inat_account ia ON ia.inat_user_id = sn.inat_user_id
    WHERE ia.person_id = p.entity_id))`;

/**
 * When they last signed in — weaker evidence, and kept apart from the visit
 * rather than folded into one date with it. Tokens do not expire, so this can
 * be months behind somebody who has used the site every week since; the roster
 * reads the column to judge whether a person is still active, and that is
 * exactly the judgement a silent fallback got wrong (beeline-dji).
 */
const lastLoginSql = sql`(
  SELECT t.last_login_at FROM inat_sign_in t WHERE t.inat_user_id = a.inat_user_id)`;

/** The programs they lead as people write them (program_abbreviation), for the roster's column; leadsSql holds the codes. */
// The programs and their abbreviations are joined in a subquery of their own:
// an outer join inside this correlated subquery made DuckDB 2.0 fail to bind
// p.entity_id ("Failed to bind column reference").
const leadsShownSql = sql`coalesce((
  SELECT array_to_string(list(pw.shown ORDER BY pw.code), ', ')
  FROM program_lead pl
  JOIN (SELECT pr.entity_id, pr.code, coalesce(ab.abbreviation, pr.code) AS shown
        FROM program pr LEFT JOIN program_abbreviation ab ON ab.program_id = pr.entity_id) pw ON pw.entity_id = pl.program_id
  WHERE pl.person_id = p.entity_id), '')`;

/**
 * The programs they lead, as the overlay spells them: codes, alphabetical,
 * joined with ';' — so the person page's form and the file it writes say the
 * same thing, and the change log (PERSON_STATE_SQL) agrees with both.
 */
const leadsSql = sql`coalesce((
  SELECT array_to_string(list(pr.code ORDER BY pr.code), ';')
  FROM program_lead pl
  JOIN program pr ON pr.entity_id = pl.program_id
  WHERE pl.person_id = p.entity_id), '')`;

/**
 * When they last collected. Read from sample_collector, never from
 * sample.collector_id: two thirds of trap samples were collected by a pair,
 * and the second collector's last season is as real as the first's
 * (beeline-77j).
 */
const lastSampleSql = sql`(
  SELECT max(s.date_start) FROM sample s
  JOIN sample_collector sc ON sc.sample_id = s.entity_id
  WHERE sc.person_id = p.entity_id)`;

/**
 * Per-person login counts from the legacy records, as a SQL fragment usable
 * as a CTE. Only referenced when hasLegacyEvidence() is true.
 */
const loginWeights = sql`
  SELECT m.person_id, r.userLogin AS login,
         try_cast(r.userId AS BIGINT) AS uid, count(*) AS records
  FROM legacy_occurrence r
  JOIN legacy_person_map m
    ON m.fn IS NOT DISTINCT FROM r.firstName AND m.ln IS NOT DISTINCT FROM r.lastName
  WHERE nullif(r.userLogin, '') IS NOT NULL
  GROUP BY 1, 2, 3`;

export interface RosterPage {
  rows: RosterRow[];
  total: number;
  page: number;
  pages: number;
  /** False when the store carries no staging to weigh an account against. */
  evidence: boolean;
  /**
   * People anywhere in the store whose account does not match their records —
   * not just on this page. The listing no longer sorts them to the front, so
   * this is how someone learns there is anything to look at.
   */
  lookWrong: number;
}

export async function listRoster(
  db: Kysely<Database>,
  query: RosterQuery,
  opts: { limit?: number; offset?: number } = {},
): Promise<RosterPage> {
  const evidence = await hasLegacyEvidence(db);
  const lastVisit = lastVisitSql;
  const lastLogin = lastLoginSql;
  const limit = opts.limit ?? PAGE_SIZE;
  const offset = opts.offset ?? (query.page - 1) * PAGE_SIZE;

  // Without legacy staging every evidence column is null and the verdict
  // collapses to bound/unbound; the screen says so rather than implying the
  // bindings were checked.
  const weights = evidence
    ? sql`weights AS (${loginWeights}),
          best AS (
            SELECT person_id, arg_max(login, records) AS top_login,
                   arg_max(uid, records) AS top_uid, max(records) AS top_records
            FROM weights GROUP BY 1
          ),`
    : sql`best AS (SELECT NULL::INTEGER AS person_id, NULL::TEXT AS top_login,
                          NULL::BIGINT AS top_uid, NULL::BIGINT AS top_records),`;
  const boundRecords = evidence
    ? // Weighed on the iNat user id, never the login string. An account that
      // was renamed upstream keeps its id and loses its old name, so matching
      // by name would flag four correct bindings as unattested — which is
      // exactly the false alarm that buries the one real one.
      // Falling back to the login where legacy recorded no id at all: those
      // bindings came from resolving the login through the iNat API
      // (src/backfill-inat-accounts.ts), and calling them unattested would
      // report work that succeeded as work to check.
      sql`(SELECT sum(w.records) FROM weights w
           WHERE w.person_id = p.entity_id
             AND (w.uid = a.inat_user_id
                  OR (w.uid IS NULL AND lower(w.login) = lower(a.login))))`
    : sql`NULL::BIGINT`;

  const judged = sql`
    WITH ${weights}
    roster AS (
      SELECT p.entity_id AS person_id,
             p.display_name,
             a.login,
             a.inat_user_id,
             (SELECT count(*) FROM sample_collector sc WHERE sc.person_id = p.entity_id) AS samples,
             CASE WHEN pm.person_id IS NULL THEN NULL WHEN atl.code = 'MM' THEN 'program' ELSE 'atlas' END AS membership,
             CASE WHEN atl.code <> 'MM' THEN atl.code END AS atlas_code,
             CASE WHEN atl.code <> 'MM' THEN coalesce(atlab.abbreviation, atl.code) END AS atlas_abbreviation,
             (adm.person_id IS NOT NULL) AS is_admin,
             ${leadsSql} AS leads,
             ${leadsShownSql} AS leads_shown,
             ${boundRecords} AS bound_records,
             best.top_login,
             best.top_uid,
             best.top_records,
             (SELECT h.display_name FROM inat_account ia
              JOIN person h ON h.entity_id = ia.person_id
              WHERE ia.inat_user_id = best.top_uid AND ia.person_id <> p.entity_id) AS top_holder,
             ${lastSampleSql} AS last_sample,
             ${lastVisit} AS last_visit,
             ${lastLogin} AS last_login
      FROM person p
      LEFT JOIN inat_account a ON a.person_id = p.entity_id
      LEFT JOIN person_membership pm ON pm.person_id = p.entity_id
      LEFT JOIN program atl ON atl.entity_id = pm.program_id
      LEFT JOIN program_abbreviation atlab ON atlab.program_id = atl.entity_id
      LEFT JOIN person_admin adm ON adm.person_id = p.entity_id
      LEFT JOIN best ON best.person_id = p.entity_id
    ),
    judged AS (
      SELECT *,
             CASE
               WHEN login IS NULL THEN 'unbound'
               WHEN top_login IS NULL THEN 'no-evidence'
               WHEN bound_records IS NULL THEN 'unattested'
               WHEN top_uid IS DISTINCT FROM inat_user_id AND top_records > bound_records THEN 'outweighed'
               ELSE 'supported'
             END AS verdict
      FROM roster
    )
    SELECT * FROM judged`;

  // Active: either date within the window, counted in calendar months —
  // twelve thirties is 360 days, which called somebody last seen 362 days ago
  // inactive (CodeRabbit on #68). The interval is a constant of ours, never
  // input, and the quoted form is the one both engines read (ADR 0001).
  const cutoff = sql`CAST(current_date - ${sql.raw(`INTERVAL '${ACTIVE_WITHIN_MONTHS} months'`)} AS DATE)`;
  const isActive = sql`(last_sample >= ${cutoff}
                        OR CAST(last_visit AS DATE) >= ${cutoff}
                        OR CAST(last_login AS DATE) >= ${cutoff})`;
  const activity =
    query.active === "active"
      ? sql`${isActive}`
      : query.active === "inactive"
        ? sql`NOT coalesce(${isActive}, FALSE)`
        : sql`TRUE`;
  const member =
    query.member === MEMBER_ANY
      ? sql`TRUE`
      : query.member === MEMBER_UNRECORDED
        ? sql`membership IS NULL`
        : query.member === PROGRAM_MEMBERSHIP
          ? sql`membership = 'program'`
          : sql`atlas_code = ${query.member}`;
  // `leads` is the codes joined with ';' (leadsSql). A code is letters and
  // digits only (valueProblem), so bounded by separators it is a whole code,
  // and it carries no LIKE wildcard.
  const lead =
    query.lead === LEAD_OFF
      ? sql`TRUE`
      : query.lead === LEAD_SOME
        ? sql`leads <> ''`
        : sql`concat(';', leads, ';') LIKE ${`%;${query.lead};%`}`;
  const base = sql`
    SELECT * FROM (${judged})
    WHERE (${query.search === ""} OR ${likeContains(sql`lower(display_name)`, query.search)} OR ${likeContains(sql`lower(coalesce(login, ''))`, query.search)})
      AND (${!query.suspect} OR verdict IN ('outweighed', 'unattested'))
      AND ${activity}
      AND ${member}
      AND (${!query.admin} OR is_admin)
      AND ${lead}`;

  const counted = await sql<{ n: number | bigint }>`SELECT count(*) AS n FROM (${base})`.execute(db);
  const total = Number(counted.rows[0]?.n ?? 0);
  // Unfiltered on purpose: the count is an invitation to go and look, so it
  // has to answer "is there anything to look at", not "on this page".
  const wrong = await sql<{ n: number | bigint }>`
    SELECT count(*) AS n FROM (${judged}) WHERE verdict IN ('outweighed', 'unattested')`.execute(db);
  // Ordered as a listing of people, not as a worklist. Sorting the doubtful
  // ones to the front made the first page a queue wearing a roster's name;
  // a column's own order is a reader's choice and ends in the roster's.
  const listed = await sql<Omit<RosterRow, "leads"> & { leads: string }>`
    ${base}
    ORDER BY ${rosterOrder(query)}, samples DESC, display_name, person_id
    LIMIT ${limit} OFFSET ${offset}`.execute(db);

  return {
    rows: listed.rows.map((r) => ({
      ...r,
      leads: splitCodes(r.leads),
      person_id: Number(r.person_id),
      samples: Number(r.samples),
      inat_user_id: r.inat_user_id === null ? null : Number(r.inat_user_id),
      bound_records: r.bound_records === null ? null : Number(r.bound_records),
      top_records: r.top_records === null ? null : Number(r.top_records),
      top_uid: r.top_uid === null ? null : Number(r.top_uid),
      is_admin: Boolean(r.is_admin),
    })),
    total,
    page: query.page,
    pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    evidence,
    lookWrong: Number(wrong.rows[0]?.n ?? 0),
  };
}

/** The chosen sort over the judged roster's own column names; its ending is added in the statement, in one place. */
function rosterOrder(query: RosterQuery) {
  return ROSTER_SORT_DEFS[query.sort].order(query.dir);
}

/**
 * CSV export of the roster, the same rows the filters select. Headers are
 * stable machine names, as the listings' are; the id is here where it is of
 * use to a script, and off the screen where it only made rows taller.
 */
export function rosterCsv(page: RosterPage): string {
  const iso = (d: Date | string | null) => (d === null ? "" : d instanceof Date ? d.toISOString().slice(0, 10) : String(d));
  // The listings' writer, so quoting, the formula guard and the line that
  // says a file stopped short are one implementation rather than two.
  return toCsv(
    [
      "display_name",
      "login",
      "inat_user_id",
      "samples",
      "last_sample",
      "last_visit",
      "last_login",
      "membership",
      "atlas",
      "admin",
      "leads",
    ],
    page.rows.map((r) => [
      r.display_name,
      r.login,
      r.inat_user_id,
      r.samples,
      iso(r.last_sample),
      iso(r.last_visit),
      iso(r.last_login),
      r.membership,
      r.atlas_code,
      r.is_admin ? "yes" : "no",
      r.leads.join(";"),
    ]),
  );
}

export interface LoginWeight {
  login: string;
  uid: number | null;
  records: number;
  /** True for the account this person is currently bound to (by id). */
  bound: boolean;
}

/** A roster row, less what only the roster's own columns show. */
export interface PersonDetail extends Omit<RosterRow, "atlas_abbreviation" | "leads_shown"> {
  given_name: string | null;
  family_name: string | null;
  label_name: string | null;
  /** Every login on their legacy records, best-attested first. */
  logins: LoginWeight[];
  /** Samples where they are the primary collector. */
  primary_samples: number;
  /**
   * Who this person may act for, as the overlay spells it —
   * `name:Robert Pederson;name:Jane Pope` — so the form staff edit and the
   * file it is written to say the same thing (beeline-oyl). Empty for almost
   * everybody.
   */
  acts_for: string;
  /** The ORCID iD staff recorded (person_orcid), bare. */
  orcid_staff: string | null;
  /** The one their bound iNaturalist account has connected (inat_user_orcid), bare. */
  orcid_inat: string | null;
  /** Everyone else the iD of record also credits (person_orcid_shared); empty for almost everybody. */
  orcid_shared_with: string[];
}

export async function personDetail(db: Kysely<Database>, personId: number): Promise<PersonDetail | null> {
  const lastVisit = lastVisitSql;
  const lastLogin = lastLoginSql;
  const found = await sql<Omit<PersonDetail, "leads" | "orcid_shared_with"> & { leads: string }>`
    SELECT p.entity_id AS person_id, p.display_name, p.given_name, p.family_name, p.label_name,
           a.login, a.inat_user_id,
           (SELECT count(*) FROM sample_collector sc WHERE sc.person_id = p.entity_id) AS samples,
           (SELECT count(*) FROM sample_primary_collector pc WHERE pc.person_id = p.entity_id) AS primary_samples,
           CASE WHEN pm.person_id IS NULL THEN NULL WHEN atl.code = 'MM' THEN 'program' ELSE 'atlas' END AS membership,
           CASE WHEN atl.code <> 'MM' THEN atl.code END AS atlas_code,
           (adm.person_id IS NOT NULL) AS is_admin,
           coalesce((SELECT array_to_string(list(concat('name:', p2.display_name) ORDER BY p2.display_name), ';')
                     FROM person_delegate d
                     JOIN person p2 ON p2.entity_id = d.acts_for_id
                     WHERE d.person_id = p.entity_id), '') AS acts_for,
           ${leadsSql} AS leads,
           po.orcid AS orcid_staff,
           io.orcid AS orcid_inat,
           ${lastSampleSql} AS last_sample,
           ${lastVisit} AS last_visit,
           ${lastLogin} AS last_login
    FROM person p
    LEFT JOIN inat_account a ON a.person_id = p.entity_id
    LEFT JOIN person_membership pm ON pm.person_id = p.entity_id
    LEFT JOIN program atl ON atl.entity_id = pm.program_id
    LEFT JOIN person_admin adm ON adm.person_id = p.entity_id
    LEFT JOIN person_orcid po ON po.person_id = p.entity_id
    LEFT JOIN inat_user_orcid io ON io.inat_user_id = a.inat_user_id
    WHERE p.entity_id = ${personId}`.execute(db);
  const row = found.rows[0];
  if (row === undefined) return null;
  const sharedWith = await sql<{ display_name: string }>`
    SELECT p.display_name FROM person_orcid_of_record mine
    JOIN person_orcid_of_record other ON other.orcid = mine.orcid AND other.person_id <> mine.person_id
    JOIN person p ON p.entity_id = other.person_id
    WHERE mine.person_id = ${personId}
    ORDER BY p.display_name`.execute(db);

  const evidence = await hasLegacyEvidence(db);
  const logins: LoginWeight[] = [];
  if (evidence) {
    const weighed = await sql<{ login: string; uid: number | bigint | null; records: number | bigint }>`
      SELECT login, uid, records FROM (${loginWeights}) WHERE person_id = ${personId}
      ORDER BY records DESC, login`.execute(db);
    for (const w of weighed.rows) {
      logins.push({
        login: w.login,
        uid: w.uid === null ? null : Number(w.uid),
        records: Number(w.records),
        bound:
          row.inat_user_id !== null &&
          (Number(w.uid) === Number(row.inat_user_id) ||
            (w.uid === null && row.login !== null && w.login.toLowerCase() === row.login.toLowerCase())),
      });
    }
  }
  // Who holds the account their records point at, when it is somebody else:
  // the shared-household case, where only one of a couple can hold the login.
  const top = logins[0];
  const holder =
    top?.uid == null
      ? null
      : ((
          await sql<{ display_name: string }>`
            SELECT h.display_name FROM inat_account ia
            JOIN person h ON h.entity_id = ia.person_id
            WHERE ia.inat_user_id = ${top.uid} AND ia.person_id <> ${personId}`.execute(db)
        ).rows[0]?.display_name ?? null);
  // Summed, not the first match, so this agrees with the listing: one account
  // can appear under more than one weight row (case-variant logins, or a
  // rename recorded against the same id), and taking one of them would show a
  // smaller count here than the roster shows for the same person.
  const boundRows = logins.filter((l) => l.bound);
  const bound =
    boundRows.length === 0
      ? undefined
      : { uid: boundRows[0]!.uid, records: boundRows.reduce((sum, l) => sum + l.records, 0) };
  const verdict: BindingVerdict =
    row.login === null
      ? "unbound"
      : top === undefined
        ? "no-evidence"
        : bound === undefined
          ? "unattested"
          : top.uid !== bound.uid && top.records > bound.records
            ? "outweighed"
            : "supported";

  return {
    ...row,
    leads: splitCodes(row.leads),
    orcid_shared_with: sharedWith.rows.map((r) => r.display_name),
    person_id: Number(row.person_id),
    samples: Number(row.samples),
    primary_samples: Number(row.primary_samples),
    inat_user_id: row.inat_user_id === null ? null : Number(row.inat_user_id),
    is_admin: Boolean(row.is_admin),
    bound_records: bound?.records ?? null,
    top_login: top?.login ?? null,
    top_uid: top?.uid ?? null,
    top_records: top?.records ?? null,
    top_holder: holder,
    logins,
    verdict,
  };
}

/**
 * How a person is addressed in a URL: their login where they have one, and
 * their entity_id otherwise.
 *
 * Neither handle is permanent, and the login is the less bad of the two. An
 * entity_id is a per-store sequence draw (ADR 0002) that a rebuild or a
 * reseed redraws, so /people/722436 was Steve Lang in one promotion of the
 * same data and Robert Pederson in the next. A login changes only when its
 * owner changes it, and sync refreshes the cached copy when they do.
 *
 * Distinct from personRef() below, which is how a person is named in the
 * OVERLAY — a durable record replayed onto a store that does not exist yet,
 * and so keyed on the display name rather than on anything iNaturalist owns.
 */
export function personHandle(row: { person_id: number; login: string | null }): string {
  return row.login ?? String(row.person_id);
}

/**
 * The parsed form of a URL segment naming a person. All digits is an
 * entity_id; anything else is a login. Unambiguous because iNaturalist logins
 * must begin with a letter — none of the 411 in the store is all digits — and
 * an all-digit one would simply be reachable by its entity_id instead.
 */
export type PersonHandle = { id: number } | { login: string };

export function parsePersonHandle(segment: string): PersonHandle | null {
  const trimmed = segment.trim();
  if (trimmed === "") return null;
  if (/^\d+$/.test(trimmed)) {
    const id = Number(trimmed);
    return Number.isSafeInteger(id) && id > 0 ? { id } : null;
  }
  return { login: trimmed };
}

/** person_id for a handle, or null when nobody answers to it. */
export async function resolvePersonHandle(
  db: Kysely<Database>,
  handle: PersonHandle,
): Promise<number | null> {
  if ("id" in handle) return handle.id;
  // Case-insensitively: logins are displayed as their owner cased them, and a
  // URL typed by hand will not be.
  const found = await sql<{ person_id: number }>`
    SELECT person_id FROM inat_account WHERE lower(login) = lower(${handle.login})`.execute(db);
  return found.rows[0]?.person_id ?? null;
}

/**
 * How a person is named in the overlay — the key a rebuild reproduces.
 *
 * The display name is preferred even for people who have an account, because
 * `inat:` refs are self-defeating for the commonest edit this screen makes:
 * a row that rebinds inat:1542612 to 429964 names a person that the next
 * rebuild, applying the corrected promotion rule, no longer binds to 1542612
 * at all — so the row would resolve to nobody exactly when it mattered. The
 * name survives a rebinding; it is only unusable when two people share one.
 */
export function personRef(row: {
  display_name: string;
  inat_user_id: number | null;
  nameIsUnique: boolean;
}): string {
  if (row.nameIsUnique) return `name:${row.display_name}`;
  if (row.inat_user_id !== null) return `inat:${row.inat_user_id}`;
  throw new Error(`cannot reference '${row.display_name}': the name is shared and there is no account to name them by`);
}

/** Whether exactly one person carries this display name. */
export async function nameIsUnique(db: Kysely<Database>, displayName: string): Promise<boolean> {
  const found = await sql<{ n: number | bigint }>`
    SELECT count(*) AS n FROM person WHERE display_name = ${displayName}`.execute(db);
  return Number(found.rows[0]?.n ?? 0) === 1;
}

/**
 * A log entry with the person it is about: who they are called now, and the
 * handle their page is at. Both come from the store rather than the log,
 * because a reference carries the name a person had when the entry was
 * written and neither the name nor the handle is what it names (beeline-o22).
 *
 * Null handle where the store cannot answer — a person the last rebuild no
 * longer mints, a name two people now share, or an entry the log knows only
 * by an account, which may since have changed hands. The entry still shows;
 * it is the link that goes, since a link to the wrong person is worse than
 * none.
 */
export interface LinkedChange extends PersonChange {
  current_name: string | null;
  handle: string | null;
}

export async function linkChanges(
  db: Kysely<Database>,
  changes: ReadonlyArray<PersonChange & { current_name: string | null }>,
): Promise<LinkedChange[]> {
  if (changes.length === 0) return [];
  // By name only. An entry filed under an account reference is deliberately
  // NOT resolved through whoever holds that account now: an account moves
  // between people here on purpose, so the current holder is exactly who this
  // entry might not be about (beeline-o22). Such a row shows without a link
  // rather than with a wrong one.
  const names = [...new Set(changes.map((c) => c.current_name).filter((n): n is string => n !== null))];
  const found = await sql<{ key: string; display_name: string; login: string | null; person_id: number }>`
    SELECT p.display_name AS key, p.display_name, a.login, p.entity_id AS person_id
    FROM person p LEFT JOIN inat_account a ON a.person_id = p.entity_id
    WHERE ${names.length === 0 ? sql`false` : sql`p.display_name IN ${sql`(${sql.join(names.map((n) => sql`${n}`))})`}`}`.execute(db);
  const by = new Map<string, { display_name: string; handle: string } | null>();
  for (const row of found.rows) {
    // A key two people answer to names nobody: recorded as null so the entry
    // loses its link rather than gaining a wrong one.
    by.set(row.key, by.has(row.key) ? null : { display_name: row.display_name, handle: personHandle({ person_id: Number(row.person_id), login: row.login }) });
  }
  return changes.map((c) => {
    const match = c.current_name === null ? null : (by.get(c.current_name) ?? null);
    return { ...c, handle: match?.handle ?? null };
  });
}

/**
 * The specimens a person collected, for their page, and where to see them.
 *
 * With a login, the count is the Specimens listing's own count of the query
 * the link carries (all scopes, collector = the login), so the number and the
 * page it links to cannot disagree: the collector filter matches anyone on a
 * sample's collector list, not only its primary, and it counts `specimen`
 * rows, so a sample that has only a working count and no rows yet adds
 * nothing, here and there. Without a login the filter would have to match the
 * name as free text, which also finds other people whose names contain it, so
 * there is no link; the count is then by the person's own rows in
 * `sample_collector`, which is the same reach as the filter.
 */
export async function specimensCollected(
  db: Kysely<Database>,
  person: { person_id: number; login: string | null },
): Promise<{ count: number; href: string | null }> {
  if (person.login !== null && person.login !== "") {
    const query = { ...EMPTY_QUERY, scope: ALL, collector: person.login };
    const counted = await countSpecimens(db, query, 0, STAFF_READER);
    return { count: counted.total, href: listingHref("/specimens", EMPTY_QUERY, { scope: ALL, collector: person.login }) };
  }
  const found = await sql<{ n: number | bigint }>`
    SELECT count(*) AS n FROM specimen sp
    WHERE EXISTS (SELECT 1 FROM sample_collector c WHERE c.sample_id = sp.sample_id AND c.person_id = ${person.person_id})`.execute(db);
  return { count: Number(found.rows[0]?.n ?? 0), href: null };
}
