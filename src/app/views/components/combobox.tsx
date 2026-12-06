import type { Child } from "hono/jsx";
import { Field } from "./field.js";

/**
 * A combobox: one text box that offers a short list of known values under
 * it (beeline-wn2). Use it wherever a field has values worth offering — a
 * locality suggested from the coordinates, a person, a taxon — instead of a
 * <select> beside a text box, or a bare text box the person has to guess
 * into.
 *
 * What it is, formally:
 *
 * - **Anatomy.** A label (a real `<label for>`, as every field here has); the
 *   box, `role="combobox"`; under it, while open, a panel holding the
 *   `listbox` of choices, each an `option` showing its value and an optional
 *   note in secondary text (where the value came from, say), or a line
 *   saying nothing matches; and the field's hint under the box.
 * - **Choices.** Each is a value, which fills the box and is what the form
 *   submits, with an optional note. The box holds text, not an id: a field
 *   whose answer is an entity takes the entity's name and the route looks
 *   it up, or uses the island's `search` and `pick` (the taxon picker).
 * - **Free or not.** `free` lets any text stand, a choice or not (staff
 *   writing a locality in); without it only a choice will do, and the route
 *   refuses anything else, since the server is where that is enforced.
 * - **Behaviour** (src/app/islands/combobox.ts, the rules in
 *   combobox-model.ts). Focusing or clicking the box opens the list, and so
 *   does the chevron at its right, which shows every choice whatever is
 *   typed (a search has no chevron: it has nothing to show untyped). Typing
 *   narrows it to the choices every typed word begins a word of, and an
 *   empty box, or one holding a choice exactly, shows them all. Down and Up
 *   move the highlight, Enter takes the highlighted choice into the box (and
 *   with nothing highlighted, submits free text as typed), Escape closes the
 *   list and a second Escape puts back what the box held, Tab moves on
 *   without choosing, and clicking a choice takes it. Focus stays in the box
 *   throughout, the highlight named by `aria-activedescendant`.
 * - **Without scripting** it is the same box with a native `<datalist>`:
 *   the browser offers the choices as the person types, and the form submits
 *   the same field. The island takes the box over when it starts, keeping
 *   its id, name and value.
 *
 * - **A list the server holds.** `src` names it (`/suggestions/<kind>.json`,
 *   src/app/suggestions.ts): the page carries none of it, the island fetches
 *   it once when the box first takes focus and searches it as the person
 *   types, saying so while it loads and offering Try again if it fails. A
 *   box with `src` is a plain text box without scripting (no datalist).
 *
 * Not for: a choice among a few fixed codes that are not text a person
 * would type (a status, a method) — that is a `SelectField`; or a long list
 * the page cannot carry, which wants the island's `search`.
 */
export interface ComboboxChoice {
  value: string;
  /**
   * Shown in the list in place of the value, which is still what fills the
   * box and is submitted: a locality offered as "Finley NWR, BentonCo, OR",
   * as the Place column writes it, that saves as "Finley NWR". The list
   * matches typing against both. Without scripting the browser's own list
   * shows the value.
   */
  label?: string;
  note?: string;
}

export function Combobox({
  id,
  name,
  label,
  value,
  choices = [],
  src,
  free = false,
  hint,
  placeholder,
  labelHidden = false,
}: {
  id: string;
  name: string;
  label: Child;
  value?: string | null;
  choices?: readonly ComboboxChoice[];
  /**
   * The address of a list the server holds (`/suggestions/<kind>.json`,
   * src/app/suggestions.ts), which the island fetches when the box first
   * takes focus and searches as the person types. The page carries none of
   * it, and without scripting the box is a plain text box (no datalist).
   */
  src?: string;
  free?: boolean;
  hint?: Child;
  placeholder?: string;
  /** Read aloud but not drawn, where something on screen already labels the box (a column heading). */
  labelHidden?: boolean;
}) {
  const listId = `${id}-choices`;
  return (
    <Field id={id} label={label} hint={hint} labelHidden={labelHidden}>
      {/* Present or absent, never "false": the island reads any value as true. */}
      <beeline-combobox free={free ? "" : undefined} src={src}>
        <input id={id} name={name} type="text" value={value ?? ""} list={src === undefined ? listId : undefined} autocomplete="off" placeholder={placeholder} />
        {src === undefined && (
          <datalist id={listId}>
            {choices.map((c) => (
              <option value={c.value} label={c.note} data-label={c.label} />
            ))}
          </datalist>
        )}
      </beeline-combobox>
    </Field>
  );
}

/**
 * The Place box of a listing's column menu (beeline-y2ic): a text box that suggests places as someone types (the
 * `place-filter-box` island, src/app/islands/place-filter.ts; the list is `/suggestions/places.json`, built for the
 * reader) and, when one is picked, sends what it is beside the text: its kind under `kindName` for a state, county or
 * locality, whose text is then that place's exact text, or its key under `areaName` for a named area, which the page
 * shows by name and leaves out of the address as text. With no pick the text is a word match, as it always was.
 * Without scripting it is a plain text box.
 */
export function PlaceFilterField({
  id,
  name,
  label,
  text,
  pickedKind,
  pickedArea,
  areaShown,
  alsoText,
  hint,
}: {
  id: string;
  name: string;
  label: Child;
  /** What the box shows: the place text in the address, or the name of the area it holds. */
  text: string;
  /** The kind of place the address names with the text, if it names one. */
  pickedKind: string;
  /** The area key the address holds, if any. */
  pickedArea: string;
  /** Whether the box shows the area's name (the page may name it to this reader), so the address's own `place`, if it has one, is not the box's text. */
  areaShown: boolean;
  /** The place text the address holds, which beside a shown area is not the box's text, and a submit that changes nothing keeps it. */
  alsoText: string;
  hint?: Child;
}) {
  // With an area the box shows the area's name, which is not a place to search, so the box is not named `place`: the
  // address's own place (if any), kind and area go as hidden fields, and the island replaces them as the text changes.
  const showsArea = pickedArea !== "" && areaShown;
  const alsoPlace = showsArea ? alsoText : "";
  return (
    <Field id={id} label={label} hint={hint}>
      <place-filter-box
        src="/suggestions/places.json"
        kind-name="place_kind"
        area-name="area"
        place-name={name}
        picked-kind={pickedKind === "" ? undefined : pickedKind}
        picked-area={pickedArea === "" ? undefined : pickedArea}
        also-place={alsoPlace === "" ? undefined : alsoPlace}
      >
        <input id={id} name={showsArea ? undefined : name} type="text" value={text} autocomplete="off" />
      </place-filter-box>
      {/* Without scripting these keep what the page was drawn with, so that submitting a box nobody touched changes nothing. */}
      {pickedKind !== "" && <input type="hidden" name="place_kind" value={pickedKind} />}
      {pickedArea !== "" && <input type="hidden" name="area" value={pickedArea} />}
      {showsArea && alsoPlace !== "" && <input type="hidden" name={name} value={alsoPlace} />}
    </Field>
  );
}

/**
 * The Taxon box of a listing's column menu (beeline-xngl.1): a text box that
 * suggests taxa as someone types (the `taxon-filter-box` island,
 * src/app/islands/taxon-filter.ts) and, when one is picked, sends its rank under
 * `rankName` beside its name, which is the box's text: with a rank, the text is
 * that taxon's exact scientific name, and without one it is a typed prefix. A
 * node is addressed by rank and name, never by entity id (src/app/taxonomy.ts).
 * Without scripting it is a plain text box, which filters by the start of a name.
 */
export function TaxonFilterField({
  id,
  name,
  rankName,
  label,
  text,
  pickedRank,
  hint,
}: {
  id: string;
  name: string;
  rankName: string;
  label: Child;
  text: string;
  /** The rank of the taxon the address names with the text, if it names one. */
  pickedRank: string;
  hint?: Child;
}) {
  return (
    <Field id={id} label={label} hint={hint}>
      <taxon-filter-box rank-name={rankName} picked={pickedRank === "" ? undefined : pickedRank}>
        <input id={id} name={name} type="text" value={text} autocomplete="off" />
      </taxon-filter-box>
    </Field>
  );
}
