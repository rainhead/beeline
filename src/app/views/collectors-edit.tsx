import type { Messages } from "../messages/index.js";
import { Button, Callout, PageHeader, TextField } from "./components/index.js";
import { Combobox } from "./components/combobox.js";

/** What a check of the change answered: the list as it would be saved, or why it cannot be. */
export type CollectorsAnswer =
  | { kind: "refused"; reason: string }
  | { kind: "unchanged" }
  | { kind: "plan"; names: readonly string[]; ids: readonly number[]; warnings: readonly string[]; nobodySignsIn: boolean; before: readonly number[] };

/**
 * Changing who collected a sample: staff (beeline-v0j), the first collector, or whoever acts for them (beeline-phiy). The list is the trap
 * form's collector boxes, with its combobox. Checking the change shows what
 * saving would do, and a second button saves exactly that list.
 */
export function CollectorsEditPage({
  m,
  sampleId,
  sampleNumber,
  names,
  note,
  choices,
  answer,
}: {
  m: Messages;
  sampleId: number;
  sampleNumber: string;
  /** The names in the boxes: the sample's now, or what was typed. */
  names: readonly string[];
  note: string;
  choices: readonly { name: string; trap: boolean }[];
  answer: CollectorsAnswer | null;
}) {
  const t = m.collectorsEdit;
  const people = choices.map((p) => ({ value: p.name, note: p.trap ? m.trapSample.trapCollectorNote : undefined }));
  // The first collector and one more, or a box for each of the sample's own where it has more.
  // Counted from every box submitted, so a blank box above a name does not drop it.
  const slots = Math.max(2, names.length);
  const action = `/samples/${sampleId}/collectors`;
  return (
    <>
      <PageHeader title={t.title(sampleNumber)} lede={t.intro} />
      <form method="post" action={action} class="form-column">
        {Array.from({ length: slots }, (_, i) => (
          <Combobox
            id={`collectors-${i}`}
            name="collector"
            label={i === 0 ? t.firstField : t.otherField(i + 1)}
            value={names[i] ?? ""}
            choices={people}
            hint={i === 0 ? t.hint : undefined}
          />
        ))}
        <TextField id="collectors-note" name="note" label={t.noteField} value={note} />
        <p class="row">
          <Button>{t.check}</Button>
          <a href={`/samples/${sampleId}`}>{t.cancel}</a>
        </p>
      </form>
      {answer === null ? null : answer.kind === "refused" ? (
        <Callout tone="blocking">{answer.reason}</Callout>
      ) : answer.kind === "unchanged" ? (
        <Callout>{t.unchanged}</Callout>
      ) : (
        <section class="collectors-answer">
          <h2>{t.resultHeading}</h2>
          <p>{t.listLabel}</p>
          <ol>
            {answer.names.map((n) => (
              <li>{n}</li>
            ))}
          </ol>
          {answer.warnings.map((w) => (
            <p>{w}</p>
          ))}
          {answer.nobodySignsIn && <Callout tone="warning">{t.nobodySignsIn}</Callout>}
          <form method="post" action={action} class="form-column">
            <input type="hidden" name="confirm" value="1" />
            {/* The people the preview showed, by id, so the save writes them even if a name has moved to someone else since. */}
            {answer.ids.map((id) => (
              <input type="hidden" name="collector" value={String(id)} />
            ))}
            <input type="hidden" name="note" value={note} />
            {answer.before.map((id) => (
              <input type="hidden" name="was" value={String(id)} />
            ))}
            <p class="row">
              <Button>{t.confirm}</Button>
            </p>
          </form>
        </section>
      )}
    </>
  );
}
