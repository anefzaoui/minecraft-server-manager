// Chat: what players say and what the panel sends, in one log. The page brings the
// last messages and asks for new ones while it is looked at. Sending styled
// tellraw/say messages has a live in-game preview.
import { capitalize } from '../lib/format.js';
import { toast } from '../lib/toast.js';
import { setBusy } from '../lib/loading.js';
import { formatDateTime, formatTime } from '../lib/datetime.js';
import { reveal } from '../lib/motion.js';

// The 16 vanilla text colors → hex (mirrors src/services/chat.js).
const COLORS = {
  black: '#000000',
  dark_blue: '#0000AA',
  dark_green: '#00AA00',
  dark_aqua: '#00AAAA',
  dark_red: '#AA0000',
  dark_purple: '#AA00AA',
  gold: '#FFAA00',
  gray: '#AAAAAA',
  dark_gray: '#555555',
  blue: '#5555FF',
  green: '#55FF55',
  aqua: '#55FFFF',
  red: '#FF5555',
  light_purple: '#FF55FF',
  yellow: '#FFFF55',
  white: '#FFFFFF',
};

const STYLES = [
  ['bold', 'B', 'Bold', 'font-bold'],
  ['italic', 'I', 'Italic', 'italic'],
  ['underlined', 'U', 'Underline', 'underline'],
  ['strikethrough', 'S', 'Strikethrough', 'line-through'],
  ['obfuscated', '▓', 'Obfuscated (scrambles in-game)', ''],
];

const STYLE_BTN_CLASS =
  'grid size-7 pointer-coarse:size-11 place-items-center rounded-sm border border-line bg-inset text-xs transition ' +
  'hover:border-line-strong aria-pressed:border-grass-500 aria-pressed:bg-grass-600/15 aria-pressed:text-ok ' +
  'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-diamond-400 disabled:opacity-50';

const ASK_EVERY_MS = 2000;
const LINES_KEPT = 500; // a page left open all day must not grow without end

const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const OBF_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789#$%&?';

const root = document.querySelector('[data-chat-server]');
if (root) init(root.dataset.chatServer);

function init(serverId) {
  const log = document.getElementById('chat-log');
  const input = document.getElementById('chat-input');
  const targetSel = document.getElementById('chat-target');
  const targetWrap = root.querySelector('[data-chat-target-wrap]');
  const colorsBox = document.getElementById('chat-colors');
  const formatsBox = document.getElementById('chat-formats');
  const modeBox = document.getElementById('chat-mode');
  const stylesBox = root.querySelector('[data-chat-styles]');
  const previewRow = root.querySelector('[data-chat-preview-row]');
  const previewEl = root.querySelector('[data-chat-preview]');
  const sendBtn = document.getElementById('chat-send');
  let mode = 'tellraw';
  let color = '';

  // ---- §k obfuscation: scramble registered spans in-game style ----
  const obfuscated = new Set();
  let obfTimer = null;
  const scramble = (text) =>
    [...text].map((c) => (c === ' ' ? ' ' : OBF_CHARS[Math.floor(Math.random() * OBF_CHARS.length)])).join('');
  function obfuscate(span, text) {
    span.dataset.obf = text;
    span.title = text; // the real content stays reachable
    span.textContent = scramble(text);
    if (REDUCED_MOTION) return; // one static scramble, no animation
    obfuscated.add(span);
    if (!obfTimer) {
      obfTimer = setInterval(() => {
        for (const el of obfuscated) {
          if (!el.isConnected) {
            obfuscated.delete(el);
            continue;
          }
          el.textContent = scramble(el.dataset.obf);
        }
        if (!obfuscated.size) {
          clearInterval(obfTimer);
          obfTimer = null;
        }
      }, 80);
    }
  }

  // Perceived-dark colors get a faint glow in the dark preview trough - black
  // text on the near-black console otherwise reads as "didn't send".
  function isDark(hex) {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    return 0.2126 * r ** 2.2 + 0.7152 * g ** 2.2 + 0.0722 * b ** 2.2 < 0.13;
  }

  /** Render text + tellraw style flags into a styled span (live preview). */
  function styledSpan(m) {
    const span = document.createElement('span');
    span.textContent = m.text;
    if (m.color && COLORS[m.color]) {
      span.style.color = COLORS[m.color];
      if (isDark(COLORS[m.color])) span.style.textShadow = '0 0 4px rgb(255 255 255 / 0.55)';
    }
    if (m.bold) span.style.fontWeight = '700';
    if (m.italic) span.style.fontStyle = 'italic';
    const deco = [];
    if (m.underlined) deco.push('underline');
    if (m.strikethrough) deco.push('line-through');
    if (deco.length) span.style.textDecoration = deco.join(' ');
    if (m.obfuscated) obfuscate(span, m.text);
    return span;
  }

  // ---- Message log ----
  function appendMessage(m, { autoScroll = true, animate = true } = {}) {
    log.querySelector('[data-chat-empty]')?.remove();
    const line = document.createElement('div');
    const at = Date.parse(m.ts);
    line.dataset.at = at;
    // Entrance only for genuinely new messages - a 50-line history replay
    // animating on load would be noise, not feedback.
    line.className = animate ? 'py-0.5 animate-[msg-in_.15s_ease-out]' : 'py-0.5';
    const time = document.createElement('span');
    time.className = 'mr-2 text-stone-400';
    time.textContent = formatTime(at);
    time.title = formatDateTime(at);
    const prefix = document.createElement('span');
    if (m.player) {
      prefix.className = 'mr-2 font-semibold text-stone-100';
      prefix.textContent = `<${m.player}>`;
    } else {
      prefix.className = 'mr-2 text-stone-400';
      prefix.textContent = m.mode === 'say' ? '[Server]' : `→ ${m.target === '@a' ? 'Everyone' : m.target}`;
      if (m.actor) prefix.title = `Sent by ${m.actor}`;
    }
    line.append(time, prefix, styledSpan(m));
    // Stick to the bottom only when already reading the bottom - never yank
    // someone who scrolled up into history.
    const nearBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 40;
    // One read late (from the time the panel was off) goes where it belongs.
    let before = log.lastElementChild;
    while (before && Number(before.dataset.at) > at) before = before.previousElementSibling;
    if (before) before.after(line);
    else log.prepend(line);
    while (log.childElementCount > LINES_KEPT) log.firstElementChild.remove();
    if (autoScroll && nearBottom) log.scrollTop = log.scrollHeight;
  }

  // Replay persisted history (oldest first), then jump to the latest.
  let cursor = '';
  try {
    const { messages, cursor: at } = JSON.parse(document.getElementById('chat-history').textContent);
    for (const m of messages) appendMessage(m, { autoScroll: false, animate: false });
    log.scrollTop = log.scrollHeight;
    cursor = at;
  } catch {
    /* corrupt island - start with the empty state */
  }

  // ---- New messages, while somebody looks ----
  let asking = null;
  /** Show what was said since the last answer. A panel that gives none is asked again at the next turn. */
  function refresh() {
    asking ||= fetch(`/api/servers/${serverId}/chat?after=${cursor}`)
      .then((res) => res.json())
      .then((data) => {
        if (!data.ok) return;
        cursor = data.cursor;
        for (const m of data.messages) appendMessage(m);
      })
      .catch(() => {})
      .finally(() => (asking = null));
    return asking;
  }
  if (cursor) {
    setInterval(() => !document.hidden && refresh(), ASK_EVERY_MS);
    document.addEventListener('visibilitychange', () => !document.hidden && refresh());
  }

  const fold = root.querySelector('[data-chat-fold]');
  fold?.addEventListener('click', () => {
    const open = fold.getAttribute('aria-expanded') !== 'true';
    fold.setAttribute('aria-expanded', String(open));
    fold.querySelector('svg').classList.toggle('rotate-180', open);
    reveal(stylesBox, open);
  });

  // ---- Build the formatting toolbar ----
  const noneBtn = document.createElement('button');
  noneBtn.type = 'button';
  noneBtn.className = 'swatch swatch-none';
  noneBtn.dataset.color = '';
  noneBtn.dataset.tip = 'Use the default color.';
  noneBtn.setAttribute('aria-label', 'Default color');
  noneBtn.setAttribute('aria-pressed', 'true'); // selected from the start
  colorsBox.appendChild(noneBtn);
  for (const [name, hex] of Object.entries(COLORS)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swatch';
    b.style.background = hex;
    b.dataset.color = name;
    b.dataset.tip = capitalize(name.replace(/_/g, ' '));
    b.setAttribute('aria-label', b.dataset.tip);
    b.setAttribute('aria-pressed', 'false');
    colorsBox.appendChild(b);
  }

  for (const [key, glyph, label, cls] of STYLES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `${STYLE_BTN_CLASS} ${cls}`;
    b.textContent = glyph;
    b.dataset.format = key;
    b.dataset.tip = label;
    b.setAttribute('aria-label', label);
    b.setAttribute('aria-pressed', 'false');
    formatsBox.appendChild(b);
  }

  colorsBox.addEventListener('click', (e) => {
    const b = e.target.closest('[data-color]');
    if (!b) return;
    color = b.dataset.color;
    colorsBox.querySelectorAll('[data-color]').forEach((el) => el.setAttribute('aria-pressed', String(el === b)));
    updatePreview();
  });

  formatsBox.addEventListener('click', (e) => {
    const b = e.target.closest('[data-format]');
    if (!b) return;
    b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'));
    updatePreview();
  });

  modeBox.addEventListener('click', (e) => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    mode = b.dataset.mode;
    modeBox.querySelectorAll('[data-mode]').forEach((el) => {
      el.setAttribute('aria-pressed', String(el === b));
    });
    // Say is a plain broadcast - no target, no styling. Real `disabled` (the
    // enhanced select trigger follows automatically), dimmed as a group.
    const plain = mode === 'say';
    stylesBox.querySelectorAll('button').forEach((el) => {
      el.disabled = plain;
    });
    stylesBox.classList.toggle('opacity-60', plain);
    targetSel.disabled = plain;
    targetWrap.classList.toggle('opacity-60', plain);
    updatePreview();
  });

  function currentFormats() {
    const f = {};
    formatsBox.querySelectorAll('[data-format]').forEach((el) => {
      if (el.getAttribute('aria-pressed') === 'true') f[el.dataset.format] = true;
    });
    return f;
  }

  // ---- Live preview: exactly what lands in-game, styled before sending ----
  function updatePreview() {
    const text = input.value.trim();
    previewRow.hidden = !text;
    previewEl.replaceChildren();
    if (!text) return;
    if (mode === 'say') {
      const tag = document.createElement('span');
      tag.className = 'mr-2 text-stone-400';
      tag.textContent = '[Server]';
      previewEl.append(tag, document.createTextNode(text));
    } else {
      previewEl.append(styledSpan({ text, color, ...currentFormats() }));
    }
  }
  input.addEventListener('input', updatePreview);

  async function send() {
    if (sendBtn.dataset.busy) return; // Enter path must respect in-flight state
    if (root.dataset.chatRunning !== '1') return;
    const typed = input.value;
    const text = typed.trim();
    if (!text) {
      input.focus();
      return;
    }
    const restore = setBusy(sendBtn);
    try {
      const res = await fetch(`/api/servers/${serverId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, target: targetSel.value, text, color, ...currentFormats() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || 'That message could not be sent. Please try again.');
      await asking; // it may have been asked before this one was sent
      await refresh();
      if (input.value === typed) input.value = ''; // or the next message is being typed already
      updatePreview();
      input.focus();
    } catch (err) {
      // Without an answer nobody knows: sending it again could show it twice.
      const lost =
        'The panel did not answer, so this message may have been sent. Check in the game before you send it again.';
      toast(err instanceof TypeError ? lost : err.message, {
        kind: 'error',
        timeout: err instanceof TypeError ? 12000 : 4500,
      });
    } finally {
      restore();
    }
  }

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      send();
    }
  });
  sendBtn.addEventListener('click', send);
}
