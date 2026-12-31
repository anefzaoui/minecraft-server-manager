// The words for a field that isn't filled in right. Pure functions, no DOM,
// so test/ui-form-rules.test.js runs this same file in Node.

const KINDS = {
  email: 'Enter an email address, such as name@example.com.',
  url: 'Enter a full link, such as https://example.com.',
};

/**
 * One friendly sentence for what the browser's own check found, or '' when the
 * field is fine.
 * @param {Partial<ValidityState>} validity
 * @param {{ type?: string, min?: string, max?: string, step?: string, minLength?: number, maxLength?: number, value?: string, hint?: string, custom?: string }} field
 *   `hint` is the page's own sentence for a value of the wrong shape (the input's title or data-error).
 */
export function validityMessage(validity, field = {}) {
  const { type = 'text', min, max, step, minLength, maxLength, value = '', hint, custom } = field;
  const has = (v) => v !== undefined && v !== '';
  if (validity.customError) return custom || hint || 'Check this value.';
  if (validity.valueMissing) {
    if (type === 'checkbox') return 'Tick this box to go on.';
    if (type === 'radio' || type === 'select') return 'Pick one of these.';
    if (type === 'file') return 'Pick a file.';
    return 'Fill in this field.';
  }
  if (validity.badInput) return type === 'number' ? 'Enter a number.' : hint || 'Check this value.';
  if (validity.rangeUnderflow || validity.rangeOverflow) {
    if (has(min) && has(max)) return `Enter a value from ${min} to ${max}.`;
    return validity.rangeUnderflow ? `Enter ${min} or more.` : `Enter ${max} or less.`;
  }
  if (validity.stepMismatch) {
    return has(step) && step !== '1' ? `Enter a value in steps of ${step}.` : 'Enter a whole number.';
  }
  if (validity.tooShort) {
    const missing = Number(minLength) - value.length;
    return `Use at least ${minLength} characters (${missing} more).`;
  }
  if (validity.tooLong) return `Use at most ${maxLength} characters.`;
  if (validity.typeMismatch) return KINDS[type] || hint || 'Check this value.';
  if (validity.patternMismatch) return hint || 'Check this value.';
  return '';
}

/** Does a file fit an accept list such as ".zip,.jar,application/zip,image/*"? */
export function fileAccepted({ name = '', type = '' }, accept = '') {
  const rules = accept
    .split(',')
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);
  if (!rules.length) return true;
  const file = name.toLowerCase();
  const mime = type.toLowerCase();
  return rules.some((r) => {
    if (r.startsWith('.')) return file.endsWith(r);
    if (r.endsWith('/*')) return mime.startsWith(r.slice(0, -1));
    return mime === r;
  });
}

/** Does a field hold something else than the server rendered? Letters in a number field read as an empty value. */
export function wasEdited({ value, defaultValue, validity }) {
  return Boolean(validity?.badInput) || defaultValue === undefined || value !== defaultValue;
}
