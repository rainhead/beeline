/**
 * What a combobox does, apart from drawing it (beeline-wn2): which options a
 * query shows, and what each key does to the open list. No DOM and no Lit,
 * so the rules are tested directly (test/combobox-model.test.ts) and the
 * element (combobox.ts) only draws the state these functions return.
 */

/** One choice. `value` is what fills the text box and is submitted; `label` is shown instead where given; `note` sits beside it in secondary text. */
export interface ComboboxOption<T = unknown> {
  value: string;
  label?: string;
  note?: string;
  /** What a suggestion from a place list is (`state`, `county`, `area`; a locality has none) and an area's key: a pick reads them (src/app/suggestions.ts). */
  kind?: string;
  key?: string;
  /** Whatever the caller needs back from a pick: a taxon, an id. */
  data?: T;
}

/** Lower case, brackets and full stops as spaces, split on whitespace. */
const words = (s: string) => s.toLowerCase().replace(/[().]/g, " ").split(/\s+/).filter(Boolean);

/**
 * Whether every word typed starts a word of `text`, in order: `bom vos` and
 * `b vos` both find Bombus vosnesenskii, `fin` finds Finley NWR. A query of
 * no words matches nothing; whether to show everything then is the
 * caller's choice.
 */
export function matchesWords(query: string, text: string): boolean {
  const q = words(query);
  if (q.length === 0) return false;
  let i = 0;
  for (const w of words(text)) if (i < q.length && w.startsWith(q[i]!)) i++;
  return i === q.length;
}

/**
 * The options a fixed list shows for what is in the box. All of them when
 * the box is empty or holds one of them exactly, which is what someone
 * opening the list to change a value wants to see; otherwise those whose
 * value or label the query matches.
 */
export function filterOptions<T>(options: readonly ComboboxOption<T>[], query: string): ComboboxOption<T>[] {
  const q = query.trim();
  if (q === "" || options.some((o) => o.value === q)) return [...options];
  return options.filter((o) => matchesWords(q, o.value) || (o.label !== undefined && matchesWords(q, o.label)));
}

/** The most a list fetched from the server shows at once: a place list holds thousands, and the rest is reached by typing more. */
export const LOADED_LIMIT = 50;

/**
 * The words of a loaded list's text: lower case, split on whitespace and on
 * the marks a name carries between its words (commas, slashes, hyphens,
 * quotes, brackets, full stops), so "Bald Hill/Oak Creek" has the word `oak`
 * and a typed "benton, or" is the words `benton` and `or`. Not
 * {@link matchesWords}' splitter, which the taxon picker and the fixed lists
 * keep as it was (a hyphenated epithet stays one word there).
 */
const searchWords = (s: string) => s.toLowerCase().split(/[\s,/\-'"\u2018\u2019\u201c\u201d()[\]{}.;:]+/).filter(Boolean);

/** A loaded option with its words, split once when the list arrives and not on every key press. */
export interface IndexedOption<T = unknown> {
  option: ComboboxOption<T>;
  /** The words of the value (and of the label shown in its place), the first word of the value first. */
  own: string[];
  note: string[];
  /** For a state or province: its code, the last word of the note ("state, WA"), which is found as the name is. */
  code: string | undefined;
}

export function indexLoaded<T>(options: readonly ComboboxOption<T>[]): IndexedOption<T>[] {
  return options.map((option) => ({
    option,
    own: [...searchWords(option.value), ...(option.label === undefined ? [] : searchWords(option.label))],
    note: option.note === undefined ? [] : searchWords(option.note),
    code: option.kind === "state" ? searchWords(option.note ?? "").at(-1) : undefined,
  }));
}

/**
 * The options of a loaded list (a combobox's `src`) that the typed words find,
 * at most {@link LOADED_LIMIT}. Every typed word must start some word of the
 * option, in any order ("oregon benton" and "benton oregon" are the same), and
 * the words may be in the value or in the note beside it ("blackberry" finds
 * Rubus ursinus by its common name). Four groups, each in the list's own
 * order: a state or province whose name or code starts with what was typed
 * (only a list that has such rows, the places), then options whose value starts
 * with what was typed (the first typed word starts the value's first word), then
 * options found at a later word of the value, then options found only with the
 * help of the note. So "wa" shows WA
 * and the counties that start with it before the counties that merely lie in
 * WA, and "co" is not buried in every "County".
 */
export function searchLoaded<T>(index: readonly IndexedOption<T>[], query: string): ComboboxOption<T>[] {
  const q = searchWords(query);
  if (q.length === 0) return [];
  const found = (words: readonly string[]) => q.every((t) => words.some((w) => w.startsWith(t)));
  // A state or province whose name or code starts with the text comes before everything else, group 0.
  const groups: ComboboxOption<T>[][] = [[], [], [], []];
  // The whole index is scanned, each group keeping its first LOADED_LIMIT: a state far down the list must not be missed
  // because fifty earlier options already matched. Only a full first group ends the scan, since nothing can pass it.
  const add = (group: number, option: ComboboxOption<T>) => {
    if (groups[group]!.length < LOADED_LIMIT) groups[group]!.push(option);
  };
  for (const e of index) {
    if (e.code !== undefined && found([...e.own, e.code]) && (e.own[0]!.startsWith(q[0]!) || e.code.startsWith(q[0]!))) add(0, e.option);
    else if (found(e.own)) add(e.own[0]!.startsWith(q[0]!) ? 1 : 2, e.option);
    else if (e.note.length > 0 && found([...e.own, ...e.note])) add(3, e.option);
    if (groups[0]!.length >= LOADED_LIMIT) break;
  }
  return groups.flat().slice(0, LOADED_LIMIT);
}

/** The list's state as the keys see it. */
export interface KeyState {
  open: boolean;
  /** The highlighted option, or -1 for none. */
  active: number;
  /** How many options the list shows now. */
  count: number;
  /** Whether text that is no option may stand: false on a picker, which must yield one of its options. */
  free: boolean;
  /** Whether the open list has a control under it, such as the taxon picker's bycatch box, that Tab moves into. */
  footer?: boolean;
}

/**
 * What a key does. `open` and `active` are the new state; `pick` means the
 * active option is taken; `revert` puts back the value the box had when it
 * was focused; `cancel` tells the page the person backed out; `prevent`
 * means the browser must not do its own thing with the key (Enter
 * submitting the form while a choice is being made, arrows moving the
 * caret). Keys not listed return the state unchanged and are left to the
 * browser.
 */
export interface KeyResult {
  open: boolean;
  active: number;
  pick: boolean;
  revert: boolean;
  cancel: boolean;
  prevent: boolean;
}

export function keyAction(state: KeyState, key: string, alt = false, shift = false): KeyResult {
  const same = { open: state.open, active: state.active, pick: false, revert: false, cancel: false, prevent: false };
  switch (key) {
    case "ArrowDown":
      // Alt+Down only opens, as a <select> does; Down opens on the first
      // option, or moves down, stopping at the last.
      if (!state.open) return { ...same, open: true, active: alt ? state.active : Math.max(state.active, 0), prevent: true };
      if (alt) return { ...same, prevent: true };
      return { ...same, active: Math.min(state.active + 1, state.count - 1), prevent: true };
    case "ArrowUp":
      if (!state.open) return { ...same, open: true, prevent: true };
      if (alt) return { ...same, open: false, prevent: true };
      return { ...same, active: Math.max(state.active - 1, 0), prevent: true };
    case "Enter":
      if (state.open && state.active >= 0 && state.active < state.count) {
        return { ...same, open: false, pick: true, prevent: true };
      }
      // Nothing highlighted: free text submits the form as typed; a picker
      // has nothing to submit.
      return { ...same, open: false, prevent: !state.free };
    case "Escape":
      // The first Escape closes the list; with it closed, the box goes back
      // to what it held. Either way the page hears that the person backed out.
      if (state.open) return { ...same, open: false, active: -1, cancel: true, prevent: true };
      return { ...same, revert: true, cancel: true, prevent: true };
    case "Tab":
      // Moving on never picks: a highlighted option is not a choice. Tab
      // forward into a control under the open list keeps the list open,
      // since that control belongs to it; otherwise it closes.
      if (state.open && state.footer === true && !shift) return same;
      return { ...same, open: false };
    default:
      return same;
  }
}

/**
 * What a box shows and holds after its form is reset (Cancel in an inline
 * editor, beeline-u7r7): what the server drew, with its list closed and
 * nothing highlighted, whatever was typed or picked since. A box drawn with no
 * value is empty again.
 */
export function afterReset(value: string): { query: string; open: false; active: -1 } {
  return { query: value, open: false, active: -1 };
}
