/**
 * The game port to create a server with, or undefined to let the panel pick.
 * The wizard fills the field with a suggestion; left alone, that is not a
 * choice, and only a port nobody chose may move to the next free one when it
 * turns out to be busy at the first start.
 * @param {{ value: string, suggested: string, touched: boolean }} field
 * @returns {number | undefined}
 */
export function chosenPort({ value, suggested, touched }) {
  const typed = value.trim();
  if (!touched && typed === suggested) return undefined;
  return Number(typed) || undefined;
}
