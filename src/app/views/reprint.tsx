import type { Messages } from "../messages/index.js";
import type { ReprintCandidate } from "../print-runs.js";
import { Button, Card, Combobox, Meta, PageHeader, Progress, SelectField, TextField } from "./components/index.js";

/**
 * The middle step of marking labels for reprint (beeline-k039): the ticked
 * specimens grouped by where their labels go by default, a choice for each
 * group, and the reason and note once for the whole request. Nothing is
 * kept on the server between the steps: the ids travel as hidden fields,
 * grouped by the field's name, and the confirm writes what this page said.
 *
 * "Another person" shows its name box with no script: the group's
 * `.send-to` container is styled with `:has()` on the checked radio
 * (components.css), so the box is drawn only while that radio is chosen.
 */

/** One group's fields are named by this key: `specimen_active`, `send_to_active`, `send_to_person_name_active`. */
type GroupKey = "active" | "settled";

function SendTo({ m, group, people, byDefault }: { m: Messages; group: GroupKey; people: readonly string[]; byDefault: "collector" | "me" }) {
  const t = m.listings.specimens.bulk.decide;
  const choices = [
    ["collector", t.toCollectors],
    ["me", t.toMe],
    ["person", t.toPerson],
  ] as const;
  return (
    <div class="send-to">
      <fieldset>
        <legend>{t.sendTo}</legend>
        {choices.map(([value, label]) => (
          <label class="send-to-choice">
            <input type="radio" name={`send_to_${group}`} value={value} checked={value === byDefault} />
            {label}
          </label>
        ))}
      </fieldset>
      <div class="send-to-person">
        <Combobox
          id={`send-to-person-${group}`}
          name={`send_to_person_name_${group}`}
          label={t.personName}
          choices={people.map((value) => ({ value }))}
        />
      </div>
    </div>
  );
}

/** The labels of one group, compactly: the field number and who collected it. Open only when short. */
function Labels({ m, rows }: { m: Messages; rows: readonly ReprintCandidate[] }) {
  return (
    <details open={rows.length <= 8}>
      <summary>{m.listings.specimens.bulk.decide.showLabels}</summary>
      <ul class="compact">
        {rows.map((r) => (
          <li>
            <span class="mono">{r.field_number ?? m.listings.specimens.noFieldNumber}</span> <Meta>{m.format.list(r.collectors)}</Meta>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ReprintDecide({
  m,
  active,
  settled,
  blocked,
  people,
  back,
  backTo,
}: {
  m: Messages;
  active: readonly ReprintCandidate[];
  settled: readonly ReprintCandidate[];
  blocked: readonly ReprintCandidate[];
  /** Everyone a label can be sent to, by name (reprintRecipientNames). */
  people: readonly string[];
  /** Where the way back goes, and what it is: the listing keeps its ticks in the tab; the specimen page has none. */
  back: string;
  backTo: "listing" | "specimen";
}) {
  const t = m.listings.specimens.bulk.decide;
  const b = m.listings.specimens.bulk;
  const markable = active.length + settled.length;
  const reasons = m.printRuns.reprintReason;
  const groups = [
    { key: "active" as const, rows: active, heading: t.groupActive(active.length), byDefault: "collector" as const },
    { key: "settled" as const, rows: settled, heading: t.groupSettled(settled.length), byDefault: "me" as const },
  ].filter((g) => g.rows.length > 0);
  const backLink = <a href={back}>{backTo === "listing" ? t.backToListing : t.backToSpecimen}</a>;
  return (
    <>
      <Progress label={t.progress} steps={t.steps} current={1} />
      <PageHeader title={t.title(markable)} />
      {markable === 0 && <p>{t.nothingToMark}</p>}
      <form method="post" action="/specimens/reprint" class="form-column">
        <input type="hidden" name="back" value={back} />
        {groups.map((g) => (
          <Card as="section">
            <h2>{g.heading}</h2>
            <SendTo m={m} group={g.key} people={people} byDefault={g.byDefault} />
            <Labels m={m} rows={g.rows} />
            {g.rows.map((r) => (
              <input type="hidden" name={`specimen_${g.key}`} value={String(r.specimen_id)} />
            ))}
          </Card>
        ))}
        {blocked.length > 0 && (
          <Card as="section">
            <h2>{t.blockedHeading(blocked.length)}</h2>
            <ul class="compact">
              {blocked.map((r) => (
                <li>
                  <span class="mono">{r.field_number ?? m.listings.specimens.noFieldNumber}</span>{" "}
                  <Meta>
                    {m.format.list(r.collectors)}: {b.blocker[r.blocker ?? ""]}
                  </Meta>
                </li>
              ))}
            </ul>
            {/* Carried so that the outcome counts them, as the one-step form's did. */}
            {blocked.map((r) => (
              <input type="hidden" name="specimen_blocked" value={String(r.specimen_id)} />
            ))}
          </Card>
        )}
        {markable > 0 && (
          <>
            <SelectField
              id="reprint-reason"
              name="reason"
              label={m.record.specimen.reprint.reason}
              value=""
              options={[["", m.record.specimen.reprint.noReason], ...Object.entries(reasons).map(([k, v]) => [k, v] as const)]}
            />
            <TextField id="reprint-note" name="note" label={m.record.specimen.reprint.note} />
          </>
        )}
        <p class="row">
          {markable > 0 && <Button>{b.button}</Button>}
          {backLink}
        </p>
      </form>
    </>
  );
}
