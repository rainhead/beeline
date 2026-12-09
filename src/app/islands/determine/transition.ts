/**
 * The batch's rows arriving and leaving (beeline-llz7).
 *
 * `document.startViewTransition()` draws a picture of the page before and
 * after a change and animates between them. Only the rows that change, and
 * the rows below them that move to fill the gap, are given a
 * `view-transition-name`; the rest of the page stays in the root picture.
 * A name must be unique in the document or the browser skips the whole
 * transition, so the names are keyed by specimen id, never by position.
 */

/** Which rows an addition or a removal touches, by specimen id. */
export interface RowChange {
  /** In the new list and not the old: the rows that arrive. */
  entering: number[];
  /** In the old list and not the new: the rows that leave. */
  leaving: number[];
  /** In both, after the first change: the rows that slide up or down. */
  moving: number[];
}

/** Compare the rows before and after, both in display order. */
export function rowChange(before: readonly number[], after: readonly number[]): RowChange {
  const was = new Set(before);
  const is = new Set(after);
  const entering = after.filter((id) => !was.has(id));
  const leaving = before.filter((id) => !is.has(id));
  const moving: number[] = [];
  if (leaving.length > 0) {
    // A survivor moves up when a row above it left.
    const first = before.findIndex((id) => !is.has(id));
    for (const id of before.slice(first + 1)) if (is.has(id)) moving.push(id);
  } else if (entering.length > 0) {
    // Rows that arrive in the middle push the later survivors down.
    const first = after.findIndex((id) => !was.has(id));
    for (const id of after.slice(first + 1)) if (was.has(id)) moving.push(id);
  }
  return { entering, leaving, moving };
}

/** The most arriving rows that are named: a long scanned run is drawn as part of the page, not row by row. */
export const MOST_ENTERING = 50;

/**
 * The ids to name: the rows that change and the moving rows that are on
 * screen (`onScreen`, asked of the rows as they are before the change). Rows
 * off screen are left out, which keeps the number of names small in a batch
 * of 400.
 */
export function namedRows(change: RowChange, onScreen: (id: number) => boolean): Set<number> {
  return new Set([...change.entering.slice(0, MOST_ENTERING), ...change.leaving.filter(onScreen), ...change.moving.filter(onScreen)]);
}

/** The CSS name for a row. */
export function rowTransitionName(id: number): string {
  return `row-${id}`;
}

/** Whether a transition may start here: the browser has them and the reader has not asked for less motion. */
export function canTransition(): boolean {
  return typeof document.startViewTransition === "function" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
