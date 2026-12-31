// Who would be thrown out: what to ask before a server with people on it goes down.
// No DOM in here, so the unit tests run this very file.

const WORDS = {
  stop: { title: 'Stop', label: 'Stop', then: 'They will be disconnected.' },
  restart: { title: 'Restart', label: 'Restart', then: 'They will be disconnected until the server is back.' },
  recreate: { title: 'Rebuild', label: 'Rebuild', then: 'They will be disconnected until the server is back.' },
};

export const people = (n) => (n === 1 ? '1 person is playing.' : `${n} people are playing.`);

/**
 * The question before a power action, as confirmDialog takes it, or null when there is
 * nothing to ask. A force stop always asks, since it can lose what the world didn't save.
 * @param {string} action
 * @param {string} name the server's
 * @param {number} online how many people are playing
 */
export function powerQuestion(action, name, online) {
  if (action === 'kill') {
    return {
      title: `Force stop ${name}?`,
      message: `${online ? `${people(online)} ` : ''}A force stop skips the normal shutdown, so any unsaved world changes can be lost. Use Stop instead unless the server is frozen.`,
      confirmLabel: 'Force Stop',
      danger: true,
    };
  }
  const words = Object.hasOwn(WORDS, action) ? WORDS[action] : null;
  if (!words || !online) return null;
  return {
    title: `${words.title} ${name}?`,
    message: `${people(online)} ${words.then}`,
    confirmLabel: words.label,
    danger: true,
  };
}

/** What the panel knows of its servers right now, by ID, or null when it can't say. */
async function allNow() {
  try {
    const res = await fetch('/api/servers/live', { signal: AbortSignal.timeout(3000) });
    return (await res.json()).servers;
  } catch {
    return null; // The question is a courtesy: without a number the button does what it says.
  }
}

/** The same for one server: its status and players. */
export const liveNow = async (serverId) => (await allNow())?.[serverId] || null;

/** How many play on these servers right now. 0 when it can't say. */
export async function playingNow(...serverIds) {
  const servers = (await allNow()) || {};
  return serverIds.reduce((n, id) => n + (servers[id]?.players?.online || 0), 0);
}
