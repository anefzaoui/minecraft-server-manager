'use strict';

// The game rules the World Controls know, and what each Minecraft version calls them.
//
// Up to 1.21.10 a rule is camelCase (doMobSpawning). 1.21.11 renamed them to snake_case,
// and about half also got another name (spawn_mobs). Two turned around (disableRaids is now
// `raids`), and two on/off rules for fire became one number. The names below come from the
// command list each server jar writes itself (`net.minecraft.data.Main --reports`), so don't
// derive one from the other.
//
// The panel's own key for a rule is its old name, apart from the two that turned around.

const FIRE = 'fire_spread_radius_around_player'; // 0 = no spread, -1 = everywhere, 128 = the game's default

/** @typedef {{ old?: string, now?: string, inverted?: boolean, number?: { min: number, max: number }, toNew?: (v: any) => string, fromNew?: (n: any) => any }} Rule */

/** @type {Record<string, Rule>} */
const RULES = {
  // World
  keepInventory: { now: 'keep_inventory' },
  doDaylightCycle: { now: 'advance_time' },
  doWeatherCycle: { now: 'advance_weather' },
  doImmediateRespawn: { now: 'immediate_respawn' },
  doLimitedCrafting: { now: 'limited_crafting' },
  doTileDrops: { now: 'block_drops' },
  doEntityDrops: { now: 'entity_drops' },
  doFireTick: { now: FIRE, toNew: (on) => (on ? '128' : '0'), fromNew: (n) => n !== 0 },
  allowFireTicksAwayFromPlayer: { now: FIRE, toNew: (on) => (on ? '-1' : '128'), fromNew: (n) => n === -1 },
  doVinesSpread: { now: 'spread_vines' },
  waterSourceConversion: { now: 'water_source_conversion' },
  lavaSourceConversion: { now: 'lava_source_conversion' },
  tntExplodes: { now: 'tnt_explodes' },
  projectilesCanBreakBlocks: { now: 'projectiles_can_break_blocks' },
  blockExplosionDropDecay: { now: 'block_explosion_drop_decay' },
  mobExplosionDropDecay: { now: 'mob_explosion_drop_decay' },
  tntExplosionDropDecay: { now: 'tnt_explosion_drop_decay' },
  enderPearlsVanishOnDeath: { now: 'ender_pearls_vanish_on_death' },
  globalSoundEvents: { now: 'global_sound_events' },
  spectatorsGenerateChunks: { now: 'spectators_generate_chunks' },
  reducedDebugInfo: { now: 'reduced_debug_info' },
  elytraMovementCheck: { old: 'disableElytraMovementCheck', now: 'elytra_movement_check', inverted: true },
  allowEnteringNetherUsingPortals: { now: 'allow_entering_nether_using_portals' },
  commandBlocksEnabled: { now: 'command_blocks_work' },
  spawnerBlocksEnabled: { now: 'spawner_blocks_work' },
  locatorBar: { now: 'locator_bar' },
  // Mobs and damage
  doMobSpawning: { now: 'spawn_mobs' },
  spawnMonsters: { now: 'spawn_monsters' },
  mobGriefing: { now: 'mob_griefing' },
  doInsomnia: { now: 'spawn_phantoms' },
  doMobLoot: { now: 'mob_drops' },
  doPatrolSpawning: { now: 'spawn_patrols' },
  doTraderSpawning: { now: 'spawn_wandering_traders' },
  doWardenSpawning: { now: 'spawn_wardens' },
  raids: { old: 'disableRaids', now: 'raids', inverted: true },
  forgiveDeadPlayers: { now: 'forgive_dead_players' },
  universalAnger: { now: 'universal_anger' },
  naturalRegeneration: { now: 'natural_health_regeneration' },
  fallDamage: { now: 'fall_damage' },
  fireDamage: { now: 'fire_damage' },
  drowningDamage: { now: 'drowning_damage' },
  freezeDamage: { now: 'freeze_damage' },
  pvp: { now: 'pvp' }, // a rule since 1.21.9, a line in server.properties before
  // Chat and messages
  showDeathMessages: { now: 'show_death_messages' },
  announceAdvancements: { now: 'show_advancement_messages' },
  sendCommandFeedback: { now: 'send_command_feedback' },
  commandBlockOutput: { now: 'command_block_output' },
  logAdminCommands: { now: 'log_admin_commands' },
  // Numbers
  playersSleepingPercentage: { now: 'players_sleeping_percentage', number: { min: 0, max: 101 } },
  randomTickSpeed: { now: 'random_tick_speed', number: { min: 0, max: 4096 } },
  spawnRadius: { now: 'respawn_radius', number: { min: 0, max: 1000 } },
  maxEntityCramming: { now: 'max_entity_cramming', number: { min: 0, max: 1000 } },
};

const NUMBER_RULES = Object.keys(RULES).filter((k) => RULES[k].number);

/** What a rule is called: `era` is 'new' (1.21.11 and later) or 'old'. */
const nameOf = (rule, era) => (era === 'new' ? RULES[rule].now : RULES[rule].old || rule);

/** The value to send for a rule, in the words of that era. */
function encode(rule, era, value) {
  const r = RULES[rule];
  if (r.number) return String(value);
  if (era === 'new') return r.toNew ? r.toNew(value) : String(value);
  return String(r.inverted ? !value : value);
}

/** What a value read from the game means for the panel: a boolean, a number, or null. */
function decode(rule, era, raw) {
  const r = RULES[rule];
  const text = String(raw ?? '').trim();
  if (r.number || (era === 'new' && r.fromNew)) {
    if (!/^-?\d+$/.test(text)) return null;
    return r.number ? Number(text) : r.fromNew(Number(text));
  }
  // Commands say true and false, the world's files 1 and 0.
  const bool = /^(true|1)$/i.test(text) ? true : /^(false|0)$/i.test(text) ? false : null;
  return bool !== null && era === 'old' && r.inverted ? !bool : bool;
}

/** The value in a console reply: "Gamerule x is currently set to: true" on every version. */
function valueInReply(out) {
  const m = /\bset to:?\s*(true|false|-?\d+)\b/i.exec(out) || /\b(true|false|-?\d+)\s*$/i.exec(String(out).trim());
  return m ? m[1] : null;
}

/**
 * Every known rule in a world's saved rules, whichever version wrote them:
 * `{ keepInventory: 'true' }` before 1.21.11, `{ 'minecraft:keep_inventory': 1 }` since.
 */
function fromSaved(saved, rules = Object.keys(RULES)) {
  const plain = Object.fromEntries(Object.entries(saved).map(([k, v]) => [k.replace(/^minecraft:/, ''), v]));
  const state = {};
  for (const rule of rules) {
    for (const era of ['new', 'old']) {
      const name = nameOf(rule, era);
      // `raids` and `pvp` are spelled alike in both; the new spelling is the only one that has them.
      if (!Object.hasOwn(plain, name)) continue;
      const value = decode(rule, era, plain[name]);
      if (value === null) continue;
      state[rule] = value;
      break;
    }
  }
  return state;
}

module.exports = { RULES, NUMBER_RULES, nameOf, encode, decode, valueInReply, fromSaved };
