/**
 * Copy buttons: a <button data-copy="id"> copies the value of the field with
 * that id, and says data-copied ("Copied") or data-failed ("Copy failed")
 * for a moment after; either way the text is left selected. The server
 * draws them hidden, because copying needs scripting; without it the field
 * is still there to select by hand. Used by the header's "Send feedback"
 * panel, for a computer with no mail program (GitHub #497).
 */

const SHOW_COPIED_MS = 2000;

for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-copy]")) button.hidden = false;

document.addEventListener("click", (e) => {
  const button = (e.target as Element | null)?.closest?.("button[data-copy]");
  if (!(button instanceof HTMLButtonElement)) return;
  const field = document.getElementById(button.dataset.copy ?? "");
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return;
  // Selected as well as copied: if the clipboard refuses (an insecure
  // origin, a browser that asks first), the text is ready for Ctrl+C.
  field.select();
  const label = button.dataset.label ?? button.textContent ?? "";
  button.dataset.label = label;
  const say = (text: string | undefined) => {
    button.textContent = text ?? label;
    setTimeout(() => (button.textContent = label), SHOW_COPIED_MS);
  };
  if (navigator.clipboard === undefined) {
    say(button.dataset.failed);
    return;
  }
  navigator.clipboard.writeText(field.value).then(
    () => say(button.dataset.copied),
    () => say(button.dataset.failed),
  );
});
