/**
 * Where a person is in a task that takes several pages (beeline-k039): the
 * steps named in order, the one they are on marked. It is a heading for the
 * page, not the way to move: each page has its own button and its own way
 * back, so nothing here is a link and nothing remembers state.
 *
 * A real `<ol>` in a `<nav>`, so the numbers come from the list and a screen
 * reader says "2 of 3". The step on is `aria-current="step"`; steps before it
 * are drawn as done, steps after it as still to come. Not for a list of
 * instructions to follow, which is `Steps`.
 */
export function Progress({ label, steps, current }: { label: string; steps: readonly string[]; current: number }) {
  return (
    <nav aria-label={label}>
      <ol class="progress">
        {steps.map((name, i) => (
          <li class={i < current ? "done" : i > current ? "ahead" : undefined} aria-current={i === current ? "step" : undefined}>
            {name}
          </li>
        ))}
      </ol>
    </nav>
  );
}
