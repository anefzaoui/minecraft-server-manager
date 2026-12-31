// Shows a field that can't be seen right now, so it can take the focus. No DOM
// at load time: test/ui-uncover.test.js runs this same file in Node.

/** Open every closed <details> around an element. */
function openAround(el) {
  for (let at = el.closest('details:not([open])'); at; at = at.parentElement?.closest('details:not([open])')) {
    at.open = true;
  }
}

/**
 * Closed sections open by themselves. What a page hides (a search over its own
 * fields) it shows again when it hears 'msm:uncover' from the field.
 */
export function uncover(el) {
  openAround(el);
  if (el.checkVisibility()) return;
  el.dispatchEvent(new CustomEvent('msm:uncover', { bubbles: true }));
  openAround(el); // a search that is cleared closes the sections it had opened
}
