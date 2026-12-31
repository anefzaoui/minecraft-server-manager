// JSON as people write it in a config file. No DOM and no imports.

/**
 * The same text with its comments and the commas before a closing bracket as
 * spaces, so every other character keeps its place. What is inside quotes stays.
 */
export function withoutComments(text) {
  const blank = (part) => part.replace(/[^\r\n]/g, ' ');
  return text
    .replace(/"(?:\\.|[^"\\\r\n])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (part) => (part[0] === '"' ? part : blank(part)))
    .replace(/"(?:\\.|[^"\\\r\n])*"|,(?=\s*[}\]])/g, (part) => (part === ',' ? ' ' : part));
}

/**
 * What is wrong with this JSON, with the line when the browser knows the place; '' when nothing is.
 * @param {string} text
 * @param {{ comments?: boolean }} [options] comments: the file may hold them (.jsonc)
 */
export function jsonProblem(text, { comments = false } = {}) {
  try {
    const value = JSON.parse(comments ? withoutComments(text) : text);
    return value && typeof value === 'object' ? '' : 'The file has to hold settings between { and }.';
  } catch (error) {
    const at = /position (\d+)/.exec(error.message);
    const line = at ? ` Look at line ${text.slice(0, Number(at[1])).split('\n').length}.` : '';
    return `This is not valid JSON: a comma, quote, or bracket is missing or too many.${line}`;
  }
}
