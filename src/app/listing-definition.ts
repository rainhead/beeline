import type { Messages } from "./messages/index.js";

/**
 * The URL side of a listing, defined once (beeline-k407).
 *
 * A listing's query is a set of fields that live in the query string. Most are
 * filters; a few are not (the scope, the sort and its direction, the page, the
 * bulk action), and those are named apart because the Clear link leaves them
 * alone; the toolbar's Clear link sets the page back to 1 itself. Each field is defined once, here: the parameter's name, the value
 * that stays out of the URL, how to read it from the URL and write it back,
 * and for a filter the pill that shows it and whether it counts as in use.
 * From those definitions {@link defineListing} gives the query type, the empty
 * query, the parser, the writer, the links, the pills and the Clear link's
 * overrides, so a filter that is defined is in every one of them and none can
 * be forgotten.
 *
 * This is the URL side only. What a filter does to a database query is not
 * here, because the listings do not agree on it: each listing keeps its own
 * table of conditions, typed so that a filter without an entry does not compile.
 */

/** One pill: what is in force, and what clears it. */
export interface PillText {
  label: string;
  value: string;
  /** What clearing sets; the field's empty value when absent. */
  clear?: Readonly<Record<string, unknown>>;
}

/**
 * What the API says about a field that is one of its parameters. A field with
 * none is not offered by the API: it is not accepted, and not listed in the
 * description.
 */
export interface ApiText {
  /** What the parameter means, for a program reading the description. */
  meaning: string;
  /** The values it takes, where that is a fixed list. The atlas codes, which vary, are added when the description is made. */
  values?: readonly string[];
}

/** Says what is wrong with a value, in a sentence. The API turns it into a 400; the pages pass one that does nothing. */
export type Reject = (problem: string) => void;

/** What a field has to say about itself, over a value of type V. */
export interface FieldDef<V, Parse, Use, View> {
  /** The URL parameter. */
  param: string;
  /**
   * The value that stays out of the URL: the field switched off. "In use" compares with `!==` (unless `inUse`
   * says otherwise), so only primitive values, and null, can be empty values.
   */
  empty: V;
  /**
   * Reads the field from the query string. It returns the field's own default
   * for anything unusable (the pages fall back, as they always have). `soFar`
   * is what the fields before it in the definition read. Where the value is
   * unusable, or the pages would quietly change it (cut a long text, take a
   * four-digit year), it also calls `reject` with a sentence saying so: the
   * pages pass a `reject` that does nothing, and the API refuses the request
   * with that sentence. The sort deliberately does not reject: the sorts differ by listing, so the API checks it against each listing's own list. The field's strict rule is stated here, once, beside
   * the lenient one.
   */
  parse(params: URLSearchParams, ctx: Parse, soFar: Readonly<Record<string, unknown>>, reject: Reject): V;
  /** The value as it goes in the URL, for any value but the empty one. */
  write(v: V): string;
  /**
   * Replaces the rule "in the URL unless it is the empty value", for a field
   * whose default depends on something else (the scope, the direction).
   * Returns null to leave the field out of the URL.
   */
  emit?(v: V, state: { merged: Readonly<Record<string, unknown>>; overrides: Readonly<Record<string, unknown>> }): string | null;
  /** Whether the field is narrowing the listing, where that is not "differs from the empty value". */
  inUse?(v: V, use: Use): boolean;
  /** The pill that shows the field while it is in use. A field without one has no pill. */
  pill?(v: V, m: Messages, view: Use & View): PillText;
  /** The API's parameter of this name, if there is one. */
  api?: ApiText;
}

// The type parameters are invariant in the value, so a record of definitions is held as `any` and read back through `Values`.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyField<Parse, Use, View> = FieldDef<any, Parse, Use, View>;
type FieldRecord<Parse, Use, View> = Record<string, AnyField<Parse, Use, View>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ValuesOf<R> = { [K in keyof R]: R[K] extends FieldDef<infer V, any, any, any> ? V : never };
type Flat<T> = { [K in keyof T]: T[K] };

/** The query a listing's fields make up. */
export type QueryOf<L, F, T> = Flat<ValuesOf<L> & ValuesOf<F> & ValuesOf<T>>;

/** A pill with the key of the field it belongs to. */
export interface ListedPill<Q = Record<string, unknown>> extends Omit<PillText, "clear"> {
  key: string;
  /** What clearing sets: the fields to override on the query. */
  clear: Partial<Q>;
}

export interface ListingSpec<L, F, T> {
  /** Fields written first and shown first, and that are not filters: the scope. */
  lead: L;
  /** The filters, in the order the URL writes them and the pills show them. */
  filters: F;
  /** Fields written last, that are not filters: the sort, its direction, the page, the bulk action. */
  tail: T;
}

export const defineListing =
  <Parse, Use, View>() =>
  <L extends FieldRecord<Parse, Use, View>, F extends FieldRecord<Parse, Use, View>, T extends FieldRecord<Parse, Use, View>>(
    spec: ListingSpec<L, F, T>,
  ) =>
    build<Parse, Use, View, L, F, T>(spec);

function build<
  Parse,
  Use,
  View,
  L extends FieldRecord<Parse, Use, View>,
  F extends FieldRecord<Parse, Use, View>,
  T extends FieldRecord<Parse, Use, View>,
>(spec: ListingSpec<L, F, T>) {
  type Q = QueryOf<L, F, T>;
  type Overrides = Partial<Q>;
  const lead = Object.entries(spec.lead);
  const filters = Object.entries(spec.filters);
  const tail = Object.entries(spec.tail);
  const all = [...lead, ...filters, ...tail];
  const byKey = new Map(all);

  const empty = Object.fromEntries(all.map(([key, def]) => [key, def.empty])) as Q;
  /** What Clear sets: every filter off, and nothing else touched. */
  const clearFilters = Object.fromEntries(filters.map(([key, def]) => [key, def.empty])) as ValuesOf<F>;

  const ignore: Reject = () => {};

  /** Reads the query string. A caller that wants to know what is wrong with it passes `reject`; the pages do not. */
  function parse(params: URLSearchParams, ctx: Parse, reject: Reject = ignore): Q {
    const read: Record<string, unknown> = {};
    for (const [key, def] of all) read[key] = def.parse(params, ctx, read, reject);
    return read as Q;
  }

  function writeParams(query: Q, overrides: Overrides = {}): URLSearchParams {
    const merged = { ...query, ...overrides } as Readonly<Record<string, unknown>>;
    const params = new URLSearchParams();
    for (const [key, def] of all) {
      const value = merged[key];
      const written = def.emit
        ? def.emit(value, { merged, overrides: overrides as Readonly<Record<string, unknown>> })
        : value === def.empty
          ? null
          : def.write(value);
      if (written !== null) params.set(def.param, written);
    }
    return params;
  }

  return {
    EMPTY: empty,
    clearFilters,
    /** The definitions, by field name. */
    fields: Object.fromEntries(all) as L & F & T,
    filters: spec.filters,
    /** The parameters the API offers, in definition order (the lead fields, the filters, then the tail), with what it says of each. */
    apiParameters(): Array<[string, ApiText]> {
      return all.flatMap(([, def]) => (def.api === undefined ? [] : [[def.param, def.api] as [string, ApiText]]));
    },
    parse,
    params: writeParams,
    /** The listing's own URL, with some parts changed. */
    href(path: string, query: Q, overrides: Overrides = {}): string {
      const search = writeParams(query, overrides).toString();
      return search === "" ? path : `${path}?${search}`;
    },
    /** Whether any filter (the lead and tail fields aside) is narrowing the listing, by each one's own in-use rule. */
    isFiltered(query: Q, use: Use = {} as Use): boolean {
      const q = query as Readonly<Record<string, unknown>>;
      return filters.some(([key, def]) => (def.inUse ? def.inUse(q[key], use) : q[key] !== def.empty));
    },
    /** Whether one field is narrowing the listing, by its own rule. */
    inUse(query: Q, key: keyof Q & string, use: Use): boolean {
      const def = byKey.get(key);
      if (def === undefined) return false;
      const value = (query as Readonly<Record<string, unknown>>)[key];
      return def.inUse ? def.inUse(value, use) : value !== def.empty;
    },
    /** The pills of every field in use that has one: the lead fields first, then the filters. */
    pills(query: Q, m: Messages, view: Use & View): ListedPill<Q>[] {
      const q = query as Readonly<Record<string, unknown>>;
      const out: ListedPill<Q>[] = [];
      for (const [key, def] of [...lead, ...filters]) {
        if (def.pill === undefined) continue;
        const value = q[key];
        const inUse = def.inUse ? def.inUse(value, view) : value !== def.empty;
        if (!inUse) continue;
        const pill = def.pill(value, m, view);
        out.push({ key, ...pill, clear: (pill.clear ?? { [key]: def.empty }) as Partial<Q> });
      }
      return out;
    },
  };
}

/**
 * A field definition with its value type stated, so a literal such as "any"
 * is not narrowed to its own type. The listing's context types are fixed by
 * the listing that calls this.
 */
export const fieldOf =
  <Parse, Use, View>() =>
  <V>(def: FieldDef<V, Parse, Use, View>): FieldDef<V, Parse, Use, View> =>
    def;
