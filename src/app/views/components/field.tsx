import type { Child } from "hono/jsx";

/**
 * A labelled form control with an optional hint.
 *
 * The label is always a real `<label for>` — placeholder-as-label is not a
 * pattern here, because it vanishes exactly when the volunteer needs it.
 */
export function Field({
  id,
  label,
  hint,
  children,
  labelHidden = false,
}: {
  id: string;
  label: Child;
  hint?: Child;
  children: Child;
  /** Read aloud but not drawn, where something on screen already labels the control (a column heading). Still a real label. */
  labelHidden?: boolean;
}) {
  return (
    <div class="field">
      <label for={id} class={labelHidden ? "visually-hidden" : undefined}>
        {label}
      </label>
      {children}
      {hint !== undefined && <p class="field-hint">{hint}</p>}
    </div>
  );
}

/**
 * The common case: a single-line text field. `base` rides along as a hidden
 * input so a save can tell a touched field from a stale prefill
 * (beeline-0br).
 */
export function TextField({
  id,
  name,
  label,
  value,
  hint,
  placeholder,
  base,
  list,
  required,
}: {
  id: string;
  name: string;
  label: Child;
  value?: string | null;
  hint?: Child;
  placeholder?: string;
  base?: string | null;
  /** The id of a `<datalist>` whose options the browser offers as the person types. */
  list?: string;
  /** The browser refuses a blank value before the form is sent; the server's check stays. */
  required?: boolean;
}) {
  return (
    <Field id={id} label={label} hint={hint}>
      {base !== undefined && <input type="hidden" name={`base:${name}`} value={base ?? ""} />}
      <input id={id} name={name} type="text" value={value ?? ""} placeholder={placeholder} list={list} required={required} />
    </Field>
  );
}

/**
 * A `<select>` with the same label-and-hint treatment as a text field.
 * Options are (value, label) pairs so the value stays a stable code and the
 * label stays translatable.
 */
export function SelectField({
  id,
  name,
  label,
  value,
  options,
  hint,
}: {
  id: string;
  name: string;
  label: Child;
  value: string;
  options: ReadonlyArray<readonly [string, Child]>;
  hint?: Child;
}) {
  return (
    <Field id={id} label={label} hint={hint}>
      <select id={id} name={name}>
        {options.map(([optionValue, optionLabel]) => (
          <option value={optionValue} selected={optionValue === value}>
            {optionLabel}
          </option>
        ))}
      </select>
    </Field>
  );
}

/**
 * A short choice drawn as a segmented control, like the scope toggle's (`.segmented`), but as radio buttons so that it
 * waits for Apply inside a filter form, where the toggle's links apply at once. A fieldset and its legend name the
 * group; the arrow keys move between segments, as they do between any radio buttons. The radio is hidden from the eye,
 * never from assistive technology: the label is the segment.
 *
 * Use it for two or three choices whose labels are a word or two, one of them "no filter". A longer list, or longer
 * labels, stay a `SelectField`.
 */
export function SegmentedField({
  name,
  label,
  value,
  options,
  hint,
}: {
  name: string;
  label: Child;
  /** The value now chosen. */
  value: string;
  /** (value, label) pairs, the values being what the form sends. */
  options: ReadonlyArray<readonly [string, Child]>;
  hint?: Child;
}) {
  return (
    <fieldset class="field segmented-field">
      <legend>{label}</legend>
      <div class="segmented">
        {options.map(([optionValue, optionLabel]) => (
          <label>
            <input type="radio" name={name} value={optionValue} checked={optionValue === value} />
            <span>{optionLabel}</span>
          </label>
        ))}
      </div>
      {hint !== undefined && <p class="field-hint">{hint}</p>}
    </fieldset>
  );
}

/**
 * A checkbox and its label, on one line.
 *
 * The label goes *after* the control here, against the pattern every other
 * field follows, because a checkbox is read as a sentence you agree with
 * rather than as a slot you fill. Stacking the label above a 13px box, as the
 * generic field shape does, leaves it floating over nothing.
 */
export function CheckboxField({
  id,
  name,
  label,
  checked,
  hint,
}: {
  id: string;
  name: string;
  label: Child;
  checked?: boolean;
  hint?: Child;
}) {
  return (
    <div class="field">
      <span class="row">
        <input id={id} name={name} type="checkbox" value="1" checked={checked} />
        <label for={id}>{label}</label>
      </span>
      {hint !== undefined && <p class="field-hint">{hint}</p>}
    </div>
  );
}
