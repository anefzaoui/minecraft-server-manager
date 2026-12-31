// A dialog that asks for one line of text: a new name, a folder, a label.
//
//   askText({ title: 'Rename World', label: 'Name', value: 'world', submit: 'Rename', busy: 'Renaming…',
//             required: 'Give the world a name.', run: (name) => request('PATCH', …) })
//
// Enter does it, the text is selected (`file`: without its ending), and what is
// wrong stands beside the field: `required` for an empty one, and the sentence
// of an error `run` throws when the panel refused the text. An answer that never
// came is a toast. Text that is the same as before only closes the dialog.
// `extra` is an element under the field; run(text, dialog) can read it, and
// `unchanged: () => boolean` then says whether it is untouched too.

import { fieldError } from './forms.js';
import { openModal } from './modal.js';
import { toast } from './toast.js';

const ABOUT_THE_TEXT = [400, 404, 409, 413, 422];
let ids = 0;

export function askText({
  title,
  label,
  value = '',
  placeholder = '',
  help = '',
  required = '',
  maxLength = 0,
  mono = false,
  file = false,
  submit = 'Save',
  busy = 'Saving…',
  extra = null,
  unchanged = () => true,
  run,
}) {
  ids += 1;
  const id = `ask-${ids}`;
  const content = document.createElement('div');
  const name = document.createElement('label');
  name.className = 'label';
  name.htmlFor = id;
  name.textContent = label;
  const input = document.createElement('input');
  input.className = mono ? 'input font-mono' : 'input';
  input.id = id;
  input.value = value;
  input.placeholder = placeholder;
  input.autocomplete = 'off';
  input.spellcheck = false;
  if (maxLength) input.maxLength = maxLength;
  content.append(name, input);
  if (help) {
    const p = document.createElement('p');
    p.className = 'help';
    p.id = `${id}-help`;
    p.textContent = help;
    input.setAttribute('aria-describedby', p.id);
    content.append(p);
  }
  if (extra) content.append(extra);

  const refuse = (message) => {
    fieldError(input, message);
    input.focus();
    return false;
  };
  const dialog = openModal({
    title,
    content,
    submitOnEnter: true,
    actions: [
      { label: 'Cancel', kind: 'ghost' },
      {
        label: submit,
        kind: 'primary',
        busyLabel: busy,
        onClick: async (ctx) => {
          const text = input.value.trim();
          if (!text && required) return refuse(required);
          if (value && text === value && unchanged()) return true;
          try {
            return await run(text, ctx);
          } catch (err) {
            if (ABOUT_THE_TEXT.includes(err.status)) return refuse(err.message);
            toast(err.message, { kind: 'error', timeout: 9000 });
            return false;
          }
        },
      },
    ],
  });
  const dot = file ? value.lastIndexOf('.') : 0;
  input.setSelectionRange(0, dot > 0 ? dot : value.length);
  return dialog;
}
