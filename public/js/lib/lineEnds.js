// The line ends of a file that is edited in a text area. No DOM and no imports, so
// test/line-ends.test.js runs this same file in Node.

/**
 * A text area turns every line end into \n. Give each line its own back: lines that
 * stayed keep theirs, new ones get what most lines of the file have.
 * @param {string} original the file @param {string} edited what the text area says
 */
export function keepLineEnds(original, edited) {
  const parts = original.split(/(\r\n|\n|\r)/); // line, its end, line, ...
  const was = parts.filter((_, i) => i % 2 === 0);
  const old = parts.filter((_, i) => i % 2 === 1);
  const lines = edited.split(/\r\n|\n|\r/);
  const count = {};
  for (const end of old) count[end] = (count[end] || 0) + 1;
  const usual = Object.keys(count).sort((a, b) => count[b] - count[a])[0] || '\n';
  const endOf = (i) => old[i] || usual;
  const ends = lines.map((_, i) => (lines.length === was.length ? endOf(i) : usual));
  let top = 0;
  while (top < lines.length && top < was.length && lines[top] === was[top]) {
    ends[top] = endOf(top);
    top += 1;
  }
  let low = 0;
  while (low < lines.length - top && low < was.length - top && lines.at(-1 - low) === was.at(-1 - low)) {
    ends[lines.length - 1 - low] = endOf(was.length - 1 - low);
    low += 1;
  }
  if (Object.keys(count).length > 1) {
    // Several places changed in a file that mixes line ends: follow the lines that are still in order.
    let i = top;
    for (let n = top; n < lines.length - low; n++) {
      const found = lines[n] ? was.indexOf(lines[n], i) : was[i] === '' ? i : -1;
      if (found !== -1 && found < was.length - low) {
        ends[n] = endOf(found);
        i = found + 1;
      }
    }
  }
  return lines.map((line, n) => (n < lines.length - 1 ? line + ends[n] : line)).join('');
}
