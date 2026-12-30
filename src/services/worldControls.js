'use strict';

// World quick controls (time, weather, game rules, difficulty) for every Minecraft
// version. What a rule is called in which version is in gameRules.js. 26.x also moved
// /time to timelines ("time query day" instead of "time query daytime").

const fs = require('node:fs');
const nbt = require('prismarine-nbt');
const { execCapture } = require('../docker/containers');
const { cleanText } = require('../utils/ansi');
const httpError = require('../utils/httpError');
const { recordEvent } = require('../events');
const { dataPath } = require('../storage/pathGuard');
const servers = require('./servers');
const { RULES, NUMBER_RULES, nameOf, encode, decode, valueInReply, fromSaved } = require('./gameRules');

// gamerule toggle -> { slug for the -on/-off QUICK_ACTIONS, on/off toast text }.
// The chip in world-controls.hbs carries data-wc-toggle="<slug>" data-rule="<key>".
const RULE_TOGGLES = {
  keepInventory: ['keepinv', 'Keep inventory'],
  doDaylightCycle: ['daycycle', 'Day/night cycle'],
  doWeatherCycle: ['weathercycle', 'Weather cycle'],
  doImmediateRespawn: ['instantrespawn', 'Instant respawn'],
  doLimitedCrafting: ['limitedcraft', 'Limited crafting'],
  doTileDrops: ['tiledrops', 'Block drops'],
  doEntityDrops: ['entitydrops', 'Entity drops'],
  doFireTick: ['firetick', 'Fire spread'],
  allowFireTicksAwayFromPlayer: ['firetickaway', 'Fire ticks away from players'],
  doVinesSpread: ['vinesspread', 'Vines spread'],
  waterSourceConversion: ['waterconv', 'Water source conversion'],
  lavaSourceConversion: ['lavaconv', 'Lava source conversion'],
  tntExplodes: ['tntexplodes', 'TNT explosions'],
  projectilesCanBreakBlocks: ['projbreak', 'Projectiles break blocks'],
  blockExplosionDropDecay: ['blockdropdecay', 'Block-explosion drop decay'],
  mobExplosionDropDecay: ['mobdropdecay', 'Mob-explosion drop decay'],
  tntExplosionDropDecay: ['tntdropdecay', 'TNT-explosion drop decay'],
  enderPearlsVanishOnDeath: ['pearlvanish', 'Ender pearls vanish on death'],
  globalSoundEvents: ['globalsound', 'Global sound events'],
  spectatorsGenerateChunks: ['specchunks', 'Spectators generate chunks'],
  reducedDebugInfo: ['reduceddebug', 'Reduced debug info'],
  elytraMovementCheck: ['elytracheck', 'Elytra movement check'],
  allowEnteringNetherUsingPortals: ['netherportals', 'Nether portals'],
  commandBlocksEnabled: ['cmdblocks', 'Command blocks'],
  spawnerBlocksEnabled: ['spawners', 'Spawner blocks'],
  locatorBar: ['locatorbar', 'Locator bar'],
  doMobSpawning: ['mobspawn', 'Mob spawning'],
  spawnMonsters: ['monsters', 'Monster spawning'],
  mobGriefing: ['mobgrief', 'Mob griefing'],
  doInsomnia: ['phantoms', 'Phantoms'],
  doMobLoot: ['mobloot', 'Mob loot'],
  doPatrolSpawning: ['patrols', 'Pillager patrols'],
  doTraderSpawning: ['traders', 'Wandering traders'],
  doWardenSpawning: ['wardens', 'Warden spawning'],
  raids: ['raids', 'Raids'],
  forgiveDeadPlayers: ['forgivedead', 'Forgive dead players'],
  universalAnger: ['universalanger', 'Universal anger'],
  naturalRegeneration: ['naturalregen', 'Natural regeneration'],
  fallDamage: ['falldmg', 'Fall damage'],
  fireDamage: ['firedmg', 'Fire damage'],
  drowningDamage: ['drowndmg', 'Drowning damage'],
  freezeDamage: ['freezedmg', 'Freeze damage'],
  showDeathMessages: ['deathmsg', 'Death messages'],
  announceAdvancements: ['advancements', 'Advancement announcements'],
  sendCommandFeedback: ['cmdfeedback', 'Command feedback'],
  commandBlockOutput: ['cmdblockout', 'Command block output'],
  logAdminCommands: ['logadmin', 'Admin command logging'],
};

/** Build the '<slug>-on' / '<slug>-off' game rule entries for QUICK_ACTIONS. */
function ruleToggleActions() {
  const out = {};
  for (const [rule, [slug, name]] of Object.entries(RULE_TOGGLES)) {
    out[`${slug}-on`] = { rule, value: true, label: `${name} ON` };
    out[`${slug}-off`] = { rule, value: false, label: `${name} OFF` };
  }
  return out;
}

const QUICK_ACTIONS = {
  'time-day': { cmd: ['time', 'set', 'day'], label: 'Time set to day' },
  'time-noon': { cmd: ['time', 'set', 'noon'], label: 'Time set to noon' },
  'time-night': { cmd: ['time', 'set', 'night'], label: 'Time set to night' },
  'time-midnight': { cmd: ['time', 'set', 'midnight'], label: 'Time set to midnight' },
  'weather-clear': { cmd: ['weather', 'clear'], label: 'Weather cleared' },
  'weather-rain': { cmd: ['weather', 'rain'], label: 'Rain started' },
  'weather-thunder': { cmd: ['weather', 'thunder'], label: 'Thunderstorm started' },
  // Every boolean gamerule from RULE_TOGGLES as a '<slug>-on' / '<slug>-off' pair.
  ...ruleToggleActions(),
  // Overrides for the toggles that need a friendlier label or one more command.
  // These must come after the spread so they win.
  // The day stands still by its rule and not by 26.x's /time pause, which no command can
  // read back: the chip would go on saying the day runs. Turned on, it also resumes a clock
  // that was paused (by hand, or by this panel up to 0.15).
  'daycycle-on': { rule: 'doDaylightCycle', value: true, label: 'Day/night cycle ON', then: ['time', 'resume'] },
  'daycycle-off': { rule: 'doDaylightCycle', value: false, label: 'Day/night cycle FROZEN' },
  'weathercycle-off': { rule: 'doWeatherCycle', value: false, label: 'Weather cycle FROZEN' },
  'mobgrief-off': { rule: 'mobGriefing', value: false, label: 'Mob griefing OFF (no creeper holes)' },
  'phantoms-off': { rule: 'doInsomnia', value: false, label: 'Phantoms OFF (no insomnia)' },
  // PvP is a game rule since 1.21.9. Before that it is the `pvp` line in
  // server.properties, read when the server starts (see setPvp).
  'pvp-on': { rule: 'pvp', value: true, label: 'PvP ON' },
  'pvp-off': { rule: 'pvp', value: false, label: 'PvP OFF' },
  // Difficulty: the live command changes the running world, but a dedicated
  // server re-applies the server.properties `difficulty` on every boot, so the
  // property is written too (`persist`), which also un-sets the DIFFICULTY env.
  'difficulty-peaceful': { cmd: ['difficulty', 'peaceful'], label: 'Difficulty: Peaceful', persist: 'difficulty' },
  'difficulty-easy': { cmd: ['difficulty', 'easy'], label: 'Difficulty: Easy', persist: 'difficulty' },
  'difficulty-normal': { cmd: ['difficulty', 'normal'], label: 'Difficulty: Normal', persist: 'difficulty' },
  'difficulty-hard': { cmd: ['difficulty', 'hard'], label: 'Difficulty: Hard', persist: 'difficulty' },
  'save-all': { cmd: ['save-all', 'flush'], label: 'World saved' },
};

const looksLikeError = (out) =>
  /Incorrect argument|Unknown command|Can't find element|Expected|<--\[HERE\]|No game ?rule called|No such game ?rule/i.test(
    out
  );

async function rcon(serverId, args) {
  // '--': rcon-cli would take a value like -1 for one of its own options.
  return cleanText(await execCapture(serverId, ['rcon-cli', '--', ...args]));
}

/** Run modern args; fall back to legacy args when the syntax is rejected. */
async function tryVariants(serverId, variants) {
  let out = '';
  for (const args of variants) {
    out = await rcon(serverId, args);
    if (!looksLikeError(out)) return out;
  }
  return out;
}

const ERAS = /** @type {const} */ (['new', 'old']);

// One read of a rule under one era's name. `rejected` tells "this server version has no
// such rule" (both names get an error) apart from a read that merely flaked.
async function readRule(serverId, rule, era) {
  const out = await rcon(serverId, ['gamerule', nameOf(rule, era)]);
  const rejected = looksLikeError(out);
  return { value: rejected ? null : decode(rule, era, valueInReply(out)), rejected };
}

/** Run fn over items at most `limit` at a time; resolves to the results array. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Set a rule under its current name, or its old one, and read it back. */
async function writeRule(serverId, rule, value) {
  let reply = '';
  for (const era of ERAS) {
    reply = await rcon(serverId, ['gamerule', nameOf(rule, era), encode(rule, era, value)]);
    if (looksLikeError(reply)) continue;
    // The reply is translated on a server in another language, so an error can slip
    // through here. The value read back is the proof, and no value means: other name.
    const { value: readBack } = await readRule(serverId, rule, era);
    if (readBack !== null) return { reply, readBack };
  }
  return { reply, readBack: null };
}

// Decide whether a gamerule write took, from the value read back afterwards
// (`readBack`), the value we intended (`want`), and the set command's own reply
// (`setOutput`). The read-back is authoritative and locale-independent - a
// gamerule value is never translated. null = couldn't read it back; accept only
// if the set itself didn't visibly error.
function resolveRuleWrite(readBack, want, setOutput) {
  if (readBack === want) return { ok: true };
  if (readBack === null) return { ok: !looksLikeError(setOutput || '') };
  return { ok: false };
}

/** 0–23999 daytime ticks → "1:04 PM" (0 ticks = 6:00 AM in Minecraft). */
function clockFromTicks(ticks) {
  const h24 = Math.floor(ticks / 1000 + 6) % 24;
  const minutes = Math.floor(((ticks % 1000) / 1000) * 60);
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(minutes).padStart(2, '0')} ${h24 < 12 ? 'AM' : 'PM'}`;
}

async function queryTime(serverId) {
  const out = await tryVariants(serverId, [
    ['time', 'query', 'daytime'], // ≤1.21: "The time is N"
    ['time', 'query', 'day'], // 26.x: "Timeline minecraft:day is at N tick(s)"
  ]);
  const m = /The time is (\d+)/i.exec(out) || /is at (\d+) tick/i.exec(out);
  if (!m) return null;
  const ticks = Number(m[1]) % 24000;
  const label =
    ticks < 6000
      ? 'Morning'
      : ticks < 12000
        ? 'Afternoon'
        : ticks < 13800
          ? 'Sunset'
          : ticks < 22200
            ? 'Night'
            : 'Sunrise';
  return { ticks, label, clock: clockFromTicks(ticks) };
}

/** World day counter from total game time (works on ≤1.21 and 26.x). */
async function queryDay(serverId) {
  const out = await rcon(serverId, ['time', 'query', 'gametime']);
  // ≤1.21: "The time is N" · 26.x: "The game time is N tick(s)"
  const m = /(?:game time is|The time is)\s*(\d+)/i.exec(out) || /is at (\d+) tick/i.exec(out);
  return m ? Math.floor(Number(m[1]) / 24000) + 1 : null;
}

const DIFFICULTIES = ['peaceful', 'easy', 'normal', 'hard'];

/** Current world difficulty as one of DIFFICULTIES, or null if it can't be read. */
async function queryDifficulty(serverId) {
  // `/difficulty` with no args reports the current value on every version:
  // "The difficulty is Normal". The word is translated on a non-English server,
  // so match a known token rather than trusting the sentence shape.
  const out = await rcon(serverId, ['difficulty']);
  const m = /\b(peaceful|easy|normal|hard)\b/i.exec(out);
  return m ? m[1].toLowerCase() : null;
}

// Before 1.21.9 PvP is the `pvp` line in server.properties, read when the server
// starts. It is edited through servers.setServerProperty (like the whitelist
// toggle): the image would re-assert an env-backed PVP on the next start, so the
// choke point un-sets the env var and the edit sticks. The default is on.
function readProperties(serverId) {
  try {
    return fs.readFileSync(dataPath('servers', serverId, 'server.properties'), 'utf8');
  } catch {
    return ''; // fresh server
  }
}

function readPvp(serverId) {
  const m = /^pvp=(.*)$/m.exec(readProperties(serverId));
  return m ? m[1].trim() !== 'false' : true;
}

function writePvp(serverId, on, { actor = 'system' } = {}) {
  servers.setServerProperty(serverId, 'pvp', String(on), { actor });
}

// A running getState() is ~1 + N sequential `docker exec rcon-cli` round trips
// (N = number of gamerules asked for); opening "Show all world rules" makes that
// ~40. Several browser tabs, plus the immediate post-action refresh, would each
// pay that in full. Memoise the live read briefly so concurrent/rapid polls
// share one sweep. runQuick() busts the entry for its server so a toggle is
// never shown stale.
const STATE_TTL_MS = 8000;
const liveStateCache = new Map(); // serverId -> { at, key, state }

function cacheKey(rules) {
  return Array.isArray(rules) && rules.length ? [...rules].sort().join(',') : '*';
}

function invalidateState(serverId) {
  liveStateCache.delete(serverId);
}

// opts.rules: restrict the gamerule reads to this subset (the World Controls
// page only asks for the rules whose chips are on screen). Omit for the lot.
async function getState(serverId, opts = {}) {
  const key = cacheKey(opts.rules);
  const hit = liveStateCache.get(serverId);
  if (hit && hit.key === key && Date.now() - hit.at < STATE_TTL_MS) {
    return { ...hit.state };
  }
  const state = await readStateLive(serverId, opts);
  liveStateCache.set(serverId, { at: Date.now(), key, state: { ...state } });
  return state;
}

async function readStateLive(serverId, opts = {}) {
  const state = {};
  const time = await queryTime(serverId);
  if (time) {
    state.timeTicks = time.ticks;
    state.timeLabel = time.label;
    state.clock = time.clock;
    try {
      state.day = await queryDay(serverId);
    } catch {
      /* clock still works without a day count */
    }
  }
  // Asking for ~50 rules under both names would be ~100 RCON round trips per poll.
  // The first rule is asked under both, which tells the server's era, and the rest
  // follow in a small pool under the right name.
  const wanted =
    Array.isArray(opts.rules) && opts.rules.length ? opts.rules.filter((r) => Object.hasOwn(RULES, r)) : null;
  const rules = wanted && wanted.length ? wanted : Object.keys(RULES);
  const first = await readRule(serverId, rules[0], 'new');
  const era = first.rejected ? 'old' : 'new';
  const rejected = new Map(); // rule -> how many names got an error
  const take = (rule, answer) => {
    if (answer.value !== null) state[rule] = answer.value;
    else if (answer.rejected) rejected.set(rule, (rejected.get(rule) || 0) + 1);
  };
  take(rules[0], first);
  await mapLimit(rules.slice(era === 'new' ? 1 : 0), 6, async (rule) =>
    take(rule, await readRule(serverId, rule, era))
  );
  // Ask once more for what is missing, under the other name: the era guess was wrong
  // (the first rule doesn't exist on this version) or a single round trip flaked.
  // Without this, their chips read as "off" when they were only unread.
  const missed = rules.filter((rule) => !Object.hasOwn(state, rule));
  await mapLimit(missed, 6, async (rule) => {
    if (rejected.get(rule) !== 2) take(rule, await readRule(serverId, rule, era === 'new' ? 'old' : 'new'));
  });
  // An error for both names means this version doesn't have the rule (tntExplodes
  // before 1.21.5). That is not a failed read: the page hides its chip.
  const unsupported = missed.filter((rule) => !Object.hasOwn(state, rule) && rejected.get(rule) === 2);
  if (rules.includes('pvp')) {
    state.pvpLive = Object.hasOwn(state, 'pvp');
    if (!state.pvpLive) state.pvp = readPvp(serverId); // decided by the file, from the next start
  }
  const missing = unsupported.filter((rule) => rule !== 'pvp');
  if (missing.length) state.unsupported = missing;
  const difficulty = await queryDifficulty(serverId).catch(() => null);
  if (difficulty) state.difficulty = difficulty;
  return state;
}

/** prismarine-nbt simplify() returns a Long as [high, low] (two int32) or a number. */
function longToNum(v) {
  if (v == null) return null;
  if (Array.isArray(v)) return (v[0] >>> 0) * 4294967296 + (v[1] >>> 0);
  return Number(v);
}

const readNbt = async (file) => nbt.simplify((await nbt.parse(await fs.promises.readFile(file))).parsed);

/** The `Data` compound of the active world's level.dat, or null. */
async function readActiveLevelData(serverId) {
  const server = require('./servers').getServer(serverId);
  if (!server) return null;
  const level = require('./worlds').activeLevelName(server);
  let data;
  try {
    const s = await readNbt(dataPath('servers', serverId, level, 'level.dat'));
    data = s.Data || s;
  } catch {
    return null; // no world generated yet, or unreadable
  }
  // 26.x keeps the rules and the clocks in files of their own.
  const extra = async (name) => {
    const s = await readNbt(dataPath('servers', serverId, level, 'data', 'minecraft', name)).catch(() => null);
    return s && (s.data || s.Data || s);
  };
  if (!data.GameRules && !data.game_rules) data.game_rules = (await extra('game_rules.dat')) || undefined;
  if (data.DayTime === undefined) {
    const clocks = await extra('world_clocks.dat');
    const ticks = clocks?.['minecraft:overworld']?.total_ticks;
    if (ticks !== undefined) data.DayTime = ticks;
  }
  return data;
}

// Pure: derive the getState() shape from a simplified level.dat `Data` compound.
// Kept separate from the file IO so it is unit-testable without a DB/data dir.
function offlineStateFromLevelData(data, opts = {}) {
  const state = { offline: true };
  if (!data || typeof data !== 'object') return state;

  const dayTime = longToNum(data.DayTime);
  if (Number.isFinite(dayTime)) {
    const ticks = ((dayTime % 24000) + 24000) % 24000;
    state.timeTicks = ticks;
    state.timeLabel =
      ticks < 6000
        ? 'Morning'
        : ticks < 12000
          ? 'Afternoon'
          : ticks < 13800
            ? 'Sunset'
            : ticks < 22200
              ? 'Night'
              : 'Sunrise';
    state.clock = clockFromTicks(ticks);
  }
  const gameTime = longToNum(data.Time);
  if (Number.isFinite(gameTime)) state.day = Math.floor(gameTime / 24000) + 1;

  // A 0-3 byte (peaceful..hard) in older worlds, a word in 26.x.
  const word = String(data.difficulty_settings?.difficulty || '').toLowerCase();
  if (DIFFICULTIES.includes(word)) state.difficulty = word;
  const diff = longToNum(data.Difficulty);
  if (Number.isFinite(diff) && DIFFICULTIES[diff]) state.difficulty = DIFFICULTIES[diff];

  const saved = data.GameRules || data.game_rules || {};
  const wanted =
    Array.isArray(opts.rules) && opts.rules.length
      ? opts.rules.filter((r) => Object.hasOwn(RULES, r))
      : Object.keys(RULES);
  Object.assign(state, fromSaved(saved, wanted));
  // A world saves every rule its version knows, so one that is absent doesn't exist there.
  if (Object.keys(saved).length) {
    const unsupported = wanted.filter((rule) => rule !== 'pvp' && !Object.hasOwn(state, rule));
    if (unsupported.length) state.unsupported = unsupported;
  }
  return state;
}

// Same shape as getState(), read from level.dat instead of RCON, for a stopped
// server. The clock is whatever was last saved; gamerule chips reflect the
// on-disk values. The World Controls rail stays a read-only display offline
// (the <fieldset> is disabled), so this never writes.
async function getStateOffline(serverId, opts = {}) {
  const state = offlineStateFromLevelData(await readActiveLevelData(serverId), opts);
  // Difficulty (and PvP before 1.21.9) come from server.properties at every start, so
  // the file knows better than the world what the next start brings.
  const text = readProperties(serverId);
  const next = /^difficulty=(\w+)/m.exec(text)?.[1].toLowerCase();
  if (DIFFICULTIES.includes(next)) state.difficulty = next;
  state.pvpLive = Object.hasOwn(state, 'pvp');
  if (!state.pvpLive) state.pvp = readPvp(serverId);
  return state;
}

const NOT_ACCEPTED =
  "Minecraft didn't accept that change. Your server's version may not have this option, or it may need a plugin.";

const NUMBER_LABELS = {
  playersSleepingPercentage: 'Players who must sleep (%)',
  randomTickSpeed: 'Random tick speed',
  spawnRadius: 'Spawn radius',
  maxEntityCramming: 'Entity cramming limit',
};

const LIVE = new Set(['running', 'unhealthy']);
const isLive = (serverId) => LIVE.has(servers.getServer(serverId)?.status);

async function runQuick(serverId, action, { actor = 'system' } = {}) {
  const quick = QUICK_ACTIONS[action];
  if (!quick) throw httpError(400, `Unknown quick action: ${action}`);
  const ok = (out, label = quick.label) => {
    recordEvent({
      serverId,
      actor,
      type: 'rcon',
      summary: `Quick action: ${label}.`,
      details: { action, output: (out || '').slice(0, 300) },
    });
    invalidateState(serverId); // the next /world/state read must see this change
    return { label, output: (out || '').trim() };
  };
  const fail = (detail) => {
    // Record the failure too - the History tab is where an operator looks, and
    // "check the logs" was never useful (the log viewer shows the game's own
    // output, not the panel's).
    recordEvent({
      serverId,
      actor,
      type: 'rcon',
      summary: `Quick action failed: ${quick.label}.`,
      details: { action, reply: String(detail || '').slice(0, 300) },
    });
    // 4xx, not 5xx: the JSON error handler passes a sub-500 err.message straight
    // through to the browser, so the user sees this sentence instead of the
    // generic "unexpected server error - check the panel logs".
    throw httpError(422, NOT_ACCEPTED);
  };

  // A stopped server still takes what it reads from server.properties when it starts.
  if (!isLive(serverId)) {
    if (quick.persist) {
      servers.setServerProperty(serverId, quick.persist, quick.cmd[1], { actor });
      return ok('', `${quick.label}, from the next start`);
    }
    throw httpError(409, 'Start the server first. This can only be changed while it runs.');
  }

  // Game rules: the console's answer isn't proof. rcon-cli exits 0 even when Minecraft
  // rejects a command, and the answer is translated on a server in another language.
  // So the rule is read back: that value is the truth.
  if (quick.rule) {
    const { reply, readBack } = await writeRule(serverId, quick.rule, quick.value);
    if (resolveRuleWrite(readBack, quick.value, reply).ok) {
      if (quick.then) await rcon(serverId, quick.then).catch(() => {}); // older versions don't know it
      return ok(reply);
    }
    if (quick.rule === 'pvp') {
      writePvp(serverId, quick.value, { actor }); // no such rule here: also un-sets the PVP env var
      return { ...ok('', `${quick.label}, from the next restart`), needsRestart: true };
    }
    return fail(readBack === null ? reply.split('\n')[0] : `read back ${readBack}, expected ${quick.value}`);
  }

  // Remaining actions (time / weather / difficulty / save)
  // are vanilla commands present on every version; there is no single clean
  // read-back, so fall back to the reply heuristic.
  const out = await rcon(serverId, quick.cmd);
  if (looksLikeError(out)) return fail(out.split('\n')[0]);
  // Persist the value to server.properties as well (difficulty actions carry
  // `persist`): the command only changes the running world, and a dedicated
  // server re-applies the property on every boot. Writing it through the
  // choke point also un-sets the env var that would otherwise re-assert it.
  if (quick.persist) servers.setServerProperty(serverId, quick.persist, quick.cmd[1], { actor });
  return ok(out);
}

/** Set one of the rules that are a number. */
async function setNumberRule(serverId, rule, value, { actor = 'system' } = {}) {
  const range = RULES[rule]?.number;
  if (!range) throw httpError(400, 'That rule is not a number.');
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    throw httpError(400, `Enter a whole number from ${range.min} to ${range.max}.`);
  }
  if (!isLive(serverId)) throw httpError(409, 'Start the server first. This can only be changed while it runs.');
  const { reply, readBack } = await writeRule(serverId, rule, value);
  if (readBack !== value) throw httpError(422, NOT_ACCEPTED);
  const label = `${NUMBER_LABELS[rule]} set to ${value}`;
  recordEvent({
    serverId,
    actor,
    type: 'rcon',
    summary: `Quick action: ${label}.`,
    details: { rule, value, output: reply.slice(0, 300) },
  });
  invalidateState(serverId);
  return { label };
}

module.exports = {
  getState,
  getStateOffline,
  offlineStateFromLevelData,
  runQuick,
  setNumberRule,
  NUMBER_RULES,
  RULE_TOGGLES,
  resolveRuleWrite,
  invalidateState,
  QUICK_ACTIONS,
  looksLikeError,
};
