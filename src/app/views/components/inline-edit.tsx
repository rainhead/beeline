import type { Child } from "hono/jsx";
import { PencilIcon } from "../icons.js";

/**
 * A value changed where it is shown (beeline-7ywr, beeline-8w8n): a pencil
 * beside the value that opens, in its place, a small form with Save and
 * Cancel. A <details>, so it opens without scripting. The value goes in an
 * `inline-edit-text` element just before it, in the same table cell or
 * definition, and gives way to the form while it is open (components.css).
 *
 * In a table cell the form would take the value's room and reflow the row
 * and the table, so there `popover` makes it a floating panel instead: the
 * same one a column menu uses, anchored to the pencil, with the value staying
 * where it is (components.css, "Floating panels"). In a definition list, the
 * sample page's, it still opens in place.
 *
 * Cancel is a link back to `back`, which closes the editor without
 * scripting and is intercepted to close it in place (islands/menus.ts).
 * `after` is drawn inside the editor under the form: a second form, such as
 * one that takes away what staff set, since forms cannot nest.
 */
export function InlineEdit({
  label,
  action,
  back,
  save,
  cancel,
  children,
  after,
  popover = false,
}: {
  /** What the pencil does, for a screen reader and as its hover text: it has no visible words. */
  label: string;
  action: string;
  back: string;
  save: string;
  cancel: string;
  children: Child;
  after?: Child;
  /** In a table cell: the form floats over the rows below, anchored to the pencil, instead of taking the value's place and reflowing the table. */
  popover?: boolean;
}) {
  return (
    <details class={popover ? "inline-edit inline-popover" : "inline-edit"}>
      <summary class="icon-button" aria-label={label} title={label}>
        <PencilIcon />
      </summary>
      <form method="post" action={action} class={popover ? "inline-edit-form floating-panel panel-anchored" : "inline-edit-form"}>
        <input type="hidden" name="back" value={back} />
        {children}
        <div class="row">
          <button type="submit" class="outlined compact-button">
            {save}
          </button>
          <a href={back} data-close-details="">
            {cancel}
          </a>
        </div>
      </form>
      {after}
    </details>
  );
}
