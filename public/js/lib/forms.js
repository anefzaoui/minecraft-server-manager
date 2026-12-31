// What every form control in the panel shares. app.js loads this once and it
// works by itself on what the server rendered and on what a script adds later:
//
//   - a value that doesn't fit gets a sentence under its field, and a refused
//     submit moves the focus to the first such field;
//   - a form that posts can't be sent twice;
//   - password fields get a show button, number fields with data-stepper get
//     minus and plus buttons, file pickers take a dropped file, text areas grow.
//
// For page scripts:
//   fieldError(field, 'That name is taken.')   show a sentence under a field ('' clears it)
//   checkFields(root, { editedOnly })          check every field in root, true when all are fine
//   showErrors(root, { name: 'Too long.' })    the same for errors a server sent, by name or id
//   trackUnsaved(root, { onSave })             warn before leaving, with a bar to save or discard
//   'msm:uncover' on a field                   it is wrong and out of sight: a page that hides fields
//                                              (a search) listens for it and shows them again

import { onAdded } from './added.js';
import { validityMessage, fileAccepted, wasEdited } from './formRules.js';
import { iconSvg } from './icons.js';
import { setBusy } from './loading.js';
import { leaveAndRemove, nudge } from './motion.js';
import { toast } from './toast.js';
import { uncover } from './uncover.js';

const FIELD = 'input, select, textarea';
let ids = 0;

// ---- Errors beside the field ----------------------------------------------

const messages = new WeakMap(); // field -> its message element
const setDuring = new WeakMap(); // field -> the event in which a page last said something about it

/** The element that stands for a field on screen (the picker button of a select, the frame of a password field). */
function faceOf(field) {
  if (field.matches('select') && field.nextElementSibling?.classList.contains('msm-select')) {
    return field.nextElementSibling;
  }
  return field;
}

function messagePlace(field) {
  let el = field.closest('.field-affix') || faceOf(field);
  if (field.matches('[type="checkbox"], [type="radio"]')) el = field.closest('label') || el;
  // In a row (a field with its button beside it) the message goes under the whole row.
  for (let i = 0; i < 3; i++) {
    const parent = el.parentElement;
    const style = getComputedStyle(parent);
    const isRow =
      (style.display.endsWith('flex') && !style.flexDirection.startsWith('column')) || parent.matches('label');
    if (!isRow) break;
    el = parent;
  }
  return el;
}

/** Show a sentence under a field, or take it away with ''. The field is announced as invalid with it. */
export function fieldError(field, message = '') {
  const face = faceOf(field);
  const old = messages.get(field);
  setDuring.set(field, window.event);
  if (!message) {
    field.removeAttribute('aria-invalid');
    face.removeAttribute('aria-invalid');
    if (old) {
      messages.delete(field);
      face.removeAttribute('aria-errormessage');
      const ids = (face.getAttribute('aria-describedby') || '').split(' ').filter((id) => id && id !== old.id);
      if (ids.length) face.setAttribute('aria-describedby', ids.join(' '));
      else face.removeAttribute('aria-describedby');
      leaveAndRemove(old);
    }
    return;
  }
  field.setAttribute('aria-invalid', 'true');
  face.setAttribute('aria-invalid', 'true');
  if (old?.isConnected) {
    old.firstElementChild.textContent = message;
    return;
  }
  const el = document.createElement('div');
  el.className = 'field-error';
  ids += 1;
  el.id = `field-error-${ids}`;
  el.setAttribute('role', 'alert');
  const text = document.createElement('p');
  text.textContent = message;
  el.append(text);
  messagePlace(field).after(el);
  messages.set(field, el);
  face.setAttribute('aria-errormessage', el.id);
  face.setAttribute('aria-describedby', `${face.getAttribute('aria-describedby') || ''} ${el.id}`.trim());
}

const CHECKS =
  'customError valueMissing badInput rangeUnderflow rangeOverflow tooShort tooLong typeMismatch patternMismatch';

/** `strict` also holds a number to its step, as a form's own submit does; elsewhere a step is only what the arrows add. */
function messageFor(field, { strict = false } = {}) {
  if (!field.willValidate) return '';
  const found = Object.fromEntries(CHECKS.split(' ').map((k) => [k, field.validity[k]]));
  if (strict) found.stepMismatch = field.validity.stepMismatch;
  return validityMessage(found, {
    type: field.matches('select') ? 'select' : field.type,
    min: field.min,
    max: field.max,
    step: field.step,
    minLength: field.minLength,
    maxLength: field.maxLength,
    value: field.value,
    hint: field.dataset.error || field.title,
    custom: field.validationMessage,
  });
}

const focusField = (field) => {
  const face = faceOf(field);
  uncover(face); // out of sight it can't take the focus
  face.focus();
  nudge(face);
};

/**
 * Check every field in `root`; show what's wrong and go to the first one.
 * `editedOnly` skips the ones that still hold what the server rendered: a page
 * that saves only what changed must not refuse over a value nobody touched.
 */
export function checkFields(root, { editedOnly = false } = {}) {
  const bad = [...root.querySelectorAll(FIELD)].filter((field) => {
    if (editedOnly && !wasEdited(field)) return false;
    const message = messageFor(field);
    fieldError(field, message);
    return message;
  });
  if (bad.length) focusField(bad[0]);
  return !bad.length;
}

/**
 * Errors by field name, id or data-f, as a server sends them; an empty one clears its field.
 * Goes to the first bad field and returns the errors that belong to no field here.
 */
export function showErrors(root, errors) {
  const rest = {};
  let first = null;
  for (const [name, message] of Object.entries(errors)) {
    const key = CSS.escape(name);
    const field = root.querySelector(`[name="${key}"], #${key}, [data-f="${key}"]`);
    if (!field) {
      rest[name] = message;
      continue;
    }
    fieldError(field, message);
    if (message) first ||= field;
  }
  if (first) focusField(first);
  return rest;
}

let refused = null; // the first field of the submit the browser is refusing right now
document.addEventListener(
  'invalid',
  (e) => {
    e.preventDefault(); // our sentence instead of the browser's bubble
    fieldError(e.target, messageFor(e.target, { strict: true }));
    if (refused) return;
    refused = e.target;
    // One event per bad field, all in this turn: the first one gets the focus.
    setTimeout(() => {
      focusField(refused);
      refused = null;
    }, 0);
  },
  true
);

const edited = new WeakSet();
/** Check a field that has a message again, unless the page's own listener wrote it for this very event. */
const recheck = (field, e) => {
  if (messages.has(field) && setDuring.get(field) !== e) fieldError(field, messageFor(field));
};
document.addEventListener('input', (e) => {
  const field = e.target;
  if (!field.matches?.(FIELD)) return;
  edited.add(field);
  recheck(field, e);
});
document.addEventListener('change', (e) => {
  if (e.target.matches?.(FIELD)) recheck(e.target, e);
});
// Someone leaves a field they changed: say what's wrong now, not at the end. An empty one can wait.
document.addEventListener('focusout', (e) => {
  const field = e.target;
  if (!field.matches?.(FIELD) || !edited.has(field)) return;
  if (field.value === '' && !field.validity.badInput) return;
  const message = messageFor(field);
  if (message) fieldError(field, message);
});

// ---- One submit is one submit ---------------------------------------------

document.addEventListener('submit', (e) => {
  const form = e.target;
  if (e.defaultPrevented || form.method !== 'post' || form.target) return;
  if (form.dataset.sent !== undefined) {
    e.preventDefault();
    return;
  }
  form.dataset.sent = '';
  const btn = e.submitter || form.querySelector('button[type="submit"], input[type="submit"]');
  // After the browser has read the form: a disabled button isn't sent.
  if (btn) setTimeout(() => sent.push(setBusy(btn)), 0);
});
const sent = [];
// Back to a page the browser kept: its form can be sent again.
window.addEventListener('pageshow', (e) => {
  if (!e.persisted) return;
  for (const form of document.querySelectorAll('form[data-sent]')) delete form.dataset.sent;
  for (const restore of sent.splice(0)) restore();
});

// ---- Password fields: show what was typed ----------------------------------

const LAYOUT =
  /^((sm|md|lg|xl|max-sm):)?(flex-1|grow|shrink-0|basis-.+|w-.+|min-w-.+|max-w-.+|m[trblxy]?-.+|col-span-.+|order-.+)$/;

/** Put a field in a frame that can hold buttons on it. The frame takes over the field's place in the layout. */
function frame(field) {
  const hadFocus = document.activeElement === field;
  const wrap = document.createElement('span');
  wrap.className = 'field-affix';
  for (const cls of [...field.classList].filter((c) => LAYOUT.test(c))) {
    field.classList.remove(cls);
    wrap.classList.add(cls);
  }
  field.before(wrap);
  wrap.append(field);
  if (hadFocus) field.focus({ preventScroll: true });
  return wrap;
}

function affixButton(icon, label) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'affix-btn';
  btn.setAttribute('aria-label', label);
  btn.innerHTML = iconSvg(icon);
  return btn;
}

onAdded('input.input[type="password"]:not([data-plain])', (field) => {
  if (field.closest('.field-affix')) return;
  const wrap = frame(field);
  const btn = affixButton('eye', 'Show the password');
  btn.setAttribute('aria-pressed', 'false');
  const showIt = (on) => {
    field.type = on ? 'text' : 'password';
    btn.innerHTML = iconSvg(on ? 'eyeOff' : 'eye');
    btn.setAttribute('aria-pressed', String(on));
  };
  btn.addEventListener('click', () => {
    const at = [field.selectionStart, field.selectionEnd];
    showIt(field.type === 'password');
    field.focus();
    field.setSelectionRange(...at);
  });
  // Sent, saved or left as text, a password could end up in the browser's own list of past entries.
  field.form?.addEventListener('submit', () => showIt(false));
  wrap.append(btn);
});

// ---- Number fields with their own minus and plus ---------------------------

onAdded('input.input[type="number"][data-stepper]', (field) => {
  if (field.closest('.field-affix')) return;
  const wrap = frame(field);
  wrap.classList.add('stepper');
  const change = (dir) => {
    if (field.disabled || field.readOnly) return;
    const was = field.value;
    // An empty field shows the default it stands for: count on from there.
    if (!was && field.placeholder && Number.isFinite(Number(field.placeholder))) field.value = field.placeholder;
    if (dir > 0) field.stepUp();
    else field.stepDown();
    if (field.value === was) return;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  };
  for (const [dir, icon, label] of [
    [-1, 'minus', 'Less'],
    [1, 'plus', 'More'],
  ]) {
    const btn = affixButton(icon, label);
    btn.tabIndex = -1; // the arrow keys do this in the field itself
    let timer;
    const stop = () => clearTimeout(timer);
    btn.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      e.preventDefault();
      change(dir);
      const again = (wait) => {
        timer = setTimeout(() => {
          change(dir);
          again(Math.max(40, wait * 0.8));
        }, wait);
      };
      again(400);
    });
    for (const type of ['pointerup', 'pointerleave', 'pointercancel']) btn.addEventListener(type, stop);
    btn.addEventListener('click', (e) => e.detail === 0 && change(dir)); // a screen reader's click has no pointer
    if (dir < 0) field.before(btn);
    else field.after(btn);
  }
});

// ---- Text areas that grow with their text ----------------------------------

if (!CSS.supports('field-sizing', 'content')) {
  const grow = (el) => {
    if (el.style.height && el.dataset.grown !== el.style.height) return; // sized by hand
    el.style.height = '';
    if (el.scrollHeight <= el.clientHeight) return;
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
    el.dataset.grown = el.style.height;
  };
  document.addEventListener('input', (e) => e.target.matches?.('textarea.input') && grow(e.target));
}

// ---- Files dropped on the button that picks them ----------------------------

/** The part of the page a file can be dropped on for this picker: its data-drop box, or its label. */
const dropBox = (input) => input.closest('[data-drop]') || input.closest('label') || null;

const carriesFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
let over = null;
const setOver = (box) => {
  if (over === box) return;
  over?.classList.remove('drop-over');
  over = box;
  over?.classList.add('drop-over');
};

function pickerAt(target) {
  const box = target.closest?.('[data-drop], label');
  const input = box?.querySelector('input[type="file"]');
  return input && !input.disabled && dropBox(input) === box ? { box, input } : null;
}

document.addEventListener('dragover', (e) => {
  if (e.defaultPrevented || !carriesFiles(e)) return;
  // Without this, a file dropped beside its box opens in the browser and the page is gone.
  e.preventDefault();
  const picker = pickerAt(e.target);
  e.dataTransfer.dropEffect = picker ? 'copy' : 'none';
  setOver(picker?.box || null);
});
document.addEventListener('dragleave', (e) => e.relatedTarget === null && setOver(null));
document.addEventListener('drop', (e) => {
  if (e.defaultPrevented || !carriesFiles(e)) return;
  e.preventDefault();
  setOver(null);
  const picker = pickerAt(e.target);
  if (!picker) return;
  const { input } = picker;
  const files = [...e.dataTransfer.files];
  const fits = files.filter((f) => fileAccepted(f, input.accept));
  if (!fits.length) {
    toast(`Pick a file of one of these types: ${input.accept.replace(/,(?! )/g, ', ')}.`, { kind: 'error' });
    return;
  }
  const bag = new DataTransfer();
  for (const file of input.multiple ? fits : fits.slice(0, 1)) bag.items.add(file);
  input.files = bag.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
});

// ---- Unsaved changes ---------------------------------------------------------

const valueOf = (f) => (f.type === 'checkbox' || f.type === 'radio' ? String(f.checked) : f.value);

/**
 * Notice changes in `root` that weren't saved: the browser asks before the page
 * is left, and with `onSave` a bar offers to save or discard them. A value
 * typed and put back doesn't count.
 * @param {HTMLElement} root
 * @param {{ onSave?: () => (Promise<unknown>|unknown), onDiscard?: () => void, onChange?: (dirty: boolean) => void }} [options]
 *   `onSave` returns false when it didn't save.
 */
export function trackUnsaved(root, { onSave = null, onDiscard = null, onChange = null } = {}) {
  let saved = new Map();
  let dirty = false;
  let bar = null;
  const fields = () =>
    [...root.querySelectorAll(FIELD)].filter((f) => f.type !== 'file' && f.dataset.noGuard === undefined);
  const remember = () => {
    saved = new Map(fields().map((f) => [f, valueOf(f)]));
  };
  function check() {
    const now = [...saved].some(([f, value]) => f.isConnected && valueOf(f) !== value);
    if (now === dirty) return;
    dirty = now;
    onChange?.(dirty);
    if (!onSave) return;
    if (dirty) showBar();
    else hideBar();
  }
  function hideBar() {
    if (bar) leaveAndRemove(bar);
    bar = null;
  }
  function showBar() {
    bar = document.createElement('div');
    bar.className = 'save-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Unsaved changes');
    bar.innerHTML = `<span class="min-w-0 flex-1" role="status">Your changes aren't saved yet.</span>
      <button type="button" class="btn btn-ghost btn-sm" data-discard>Discard</button>
      <button type="button" class="btn btn-primary btn-sm" data-save>Save Changes</button>`;
    bar.querySelector('[data-discard]').addEventListener('click', discard);
    bar.querySelector('[data-save]').addEventListener('click', save);
    root.append(bar);
  }
  function discard() {
    for (const [f, value] of saved) {
      if (!f.isConnected || valueOf(f) === value) continue;
      if (f.type === 'checkbox' || f.type === 'radio') f.checked = value === 'true';
      else f.value = value;
      fieldError(f);
      f.dispatchEvent(new Event('input', { bubbles: true }));
      f.dispatchEvent(new Event('change', { bubbles: true }));
    }
    onDiscard?.();
    check();
  }
  async function save(e) {
    if (!checkFields(root)) return;
    const restore = setBusy(e.currentTarget, 'Saving…');
    try {
      if ((await onSave()) !== false) tracker.saved();
    } finally {
      restore();
    }
  }
  const warn = (e) => dirty && e.preventDefault();
  const tracker = {
    get dirty() {
      return dirty;
    },
    /** What the fields hold now is what is saved. */
    saved() {
      remember();
      check();
    },
    stop() {
      window.removeEventListener('beforeunload', warn);
      root.removeEventListener('input', check);
      root.removeEventListener('change', check);
      hideBar();
    },
  };
  remember();
  root.addEventListener('input', check);
  root.addEventListener('change', check);
  // Its own submit takes the values along.
  root.addEventListener('submit', (e) => setTimeout(() => !e.defaultPrevented && tracker.saved(), 0));
  window.addEventListener('beforeunload', warn);
  return tracker;
}

onAdded('[data-guard-unsaved]', (root) => {
  if (root.dataset.guarded !== undefined) return;
  root.dataset.guarded = '';
  trackUnsaved(root);
});
