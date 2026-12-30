'use strict';

// Game rules by Minecraft version. The two name lists are what the server jars of
// 1.21.10 and 26.4.1 print themselves (net.minecraft.data.Main --reports).

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const containers = require('../src/docker/containers');
const { RULES, NUMBER_RULES, nameOf, fromSaved } = require('../src/services/gameRules');

const OLD =
  'allowEnteringNetherUsingPortals allowFireTicksAwayFromPlayer announceAdvancements blockExplosionDropDecay commandBlockOutput commandBlocksEnabled disableElytraMovementCheck disableRaids doDaylightCycle doEntityDrops doFireTick doImmediateRespawn doInsomnia doLimitedCrafting doMobLoot doMobSpawning doPatrolSpawning doTileDrops doTraderSpawning doVinesSpread doWardenSpawning doWeatherCycle drowningDamage enderPearlsVanishOnDeath fallDamage fireDamage forgiveDeadPlayers freezeDamage globalSoundEvents keepInventory lavaSourceConversion locatorBar logAdminCommands maxEntityCramming mobExplosionDropDecay mobGriefing naturalRegeneration playersSleepingPercentage projectilesCanBreakBlocks pvp randomTickSpeed reducedDebugInfo sendCommandFeedback showDeathMessages spawnMonsters spawnRadius spawnerBlocksEnabled spectatorsGenerateChunks tntExplodes tntExplosionDropDecay universalAnger waterSourceConversion'.split(
    ' '
  );
const NEW =
  'advance_time advance_weather allow_entering_nether_using_portals block_drops block_explosion_drop_decay command_block_output command_blocks_work drowning_damage elytra_movement_check ender_pearls_vanish_on_death entity_drops fall_damage fire_damage fire_spread_radius_around_player forgive_dead_players freeze_damage global_sound_events immediate_respawn keep_inventory lava_source_conversion limited_crafting locator_bar log_admin_commands max_entity_cramming mob_drops mob_explosion_drop_decay mob_griefing natural_health_regeneration players_sleeping_percentage projectiles_can_break_blocks pvp raids random_tick_speed reduced_debug_info respawn_radius send_command_feedback show_advancement_messages show_death_messages spawn_mobs spawn_monsters spawn_patrols spawn_phantoms spawn_wandering_traders spawn_wardens spawner_blocks_work spectators_generate_chunks spread_vines tnt_explodes tnt_explosion_drop_decay universal_anger water_source_conversion'.split(
    ' '
  );

// A server of one version: only its own names work.
let game = {};
let resumed = 0;
const files = {};
containers.execCapture = async (_id, cmd) => {
  // Without '--' the real rcon-cli takes a value like -1 for one of its own options.
  if (cmd[1] !== '--' && cmd.some((word) => /^-\d/.test(word))) return `Error: unknown shorthand flag in ${cmd.at(-1)}`;
  const [, sub, rule, value] = cmd.filter((word) => word !== '--');
  if (sub === 'time' && rule === 'resume') resumed++;
  if (sub === 'time') return 'The time is 6000';
  if (sub === 'difficulty') return 'The difficulty is Easy';
  if (sub !== 'gamerule') return '';
  if (!Object.hasOwn(game, rule)) return `Incorrect argument for command\n${cmd.slice(1).join(' ')}<--[HERE]`;
  if (value !== undefined) {
    game[rule] = value;
    return `Gamerule ${rule} is now set to: ${value}`;
  }
  return `Gamerule ${rule} is currently set to: ${game[rule]}`;
};
const wc = require('../src/services/worldControls');
const servers = require('../src/services/servers');
servers.setServerProperty = (id, key, value) => (files[key] = value);

const start = (names, over) => Object.fromEntries([...names.map((n) => [n, 'true']), ...Object.entries(over)]);
const oldGame = () =>
  start(OLD, { playersSleepingPercentage: '100', randomTickSpeed: '3', spawnRadius: '10', maxEntityCramming: '24' });
const newGame = () =>
  start(NEW, {
    fire_spread_radius_around_player: '128',
    players_sleeping_percentage: '100',
    random_tick_speed: '3',
    respawn_radius: '10',
    max_entity_cramming: '24',
  });

const ID = 'srv_rules';
let cookie;
test.before(async () => {
  await app.start();
  cookie = await app.adminCookie();
  app.seedServer(ID);
});
test.after(() => app.stop());
test.beforeEach(() => {
  wc.invalidateState(ID);
  for (const k in files) delete files[k];
  db.run("UPDATE servers SET status = 'running' WHERE id = ?", ID);
});

test('every name in the table is one the game itself lists', () => {
  for (const rule of Object.keys(RULES)) {
    assert.ok(OLD.includes(nameOf(rule, 'old')), `1.21.10: ${nameOf(rule, 'old')}`);
    assert.ok(NEW.includes(nameOf(rule, 'new')), `26.4.1: ${nameOf(rule, 'new')}`);
  }
});

test('every rule is read and nothing is hidden, on an old and on a new version', async () => {
  for (const make of [oldGame, newGame]) {
    game = make();
    wc.invalidateState(ID);
    const s = await wc.getState(ID);
    assert.equal(s.unsupported, undefined);
    for (const rule of Object.keys(RULES)) assert.ok(Object.hasOwn(s, rule), rule);
    assert.equal(s.randomTickSpeed, 3);
    assert.equal(s.doFireTick, true);
    assert.equal(s.pvpLive, true);
  }
});

test('a toggle does the same thing on both, turned-around names included', async () => {
  for (const make of [oldGame, newGame]) {
    for (const [rule, [slug]] of Object.entries(wc.RULE_TOGGLES)) {
      for (const on of [true, false]) {
        game = make();
        await wc.runQuick(ID, `${slug}-${on ? 'on' : 'off'}`);
        const s = await wc.getState(ID, { rules: [rule] });
        assert.equal(s[rule], on, `${slug} ${on}`);
      }
    }
  }
  game = newGame();
  await wc.runQuick(ID, 'raids-off');
  assert.equal(game.raids, 'false');
  game = oldGame();
  await wc.runQuick(ID, 'raids-off');
  assert.equal(game.disableRaids, 'true');
  game = newGame();
  await wc.runQuick(ID, 'firetick-off');
  assert.equal(game.fire_spread_radius_around_player, '0');
});

test('a frozen day shows as frozen, and unfreezing it also resumes a paused clock', async () => {
  for (const [make, rule] of [
    [oldGame, 'doDaylightCycle'],
    [newGame, 'advance_time'],
  ]) {
    game = make();
    resumed = 0;
    await wc.runQuick(ID, 'daycycle-off');
    assert.equal(game[rule], 'false');
    assert.equal((await wc.getState(ID, { rules: ['doDaylightCycle'] })).doDaylightCycle, false);
    assert.equal(resumed, 0);
    await wc.runQuick(ID, 'daycycle-on');
    assert.equal(game[rule], 'true');
    assert.equal(resumed, 1);
  }
});

test('PvP: live where it is a rule, from the next restart where it is not', async () => {
  game = newGame();
  assert.equal((await wc.runQuick(ID, 'pvp-off')).needsRestart, undefined);
  assert.equal(game.pvp, 'false');
  assert.equal(files.pvp, undefined);
  game = oldGame();
  delete game.pvp; // 1.21.8 and before
  wc.invalidateState(ID);
  const s = await wc.getState(ID, { rules: ['keepInventory', 'pvp'] });
  assert.equal(s.pvpLive, false);
  assert.equal(s.unsupported, undefined, 'the chip stays');
  const r = await wc.runQuick(ID, 'pvp-off');
  assert.equal(r.needsRestart, true);
  assert.equal(files.pvp, 'false');
});

test('a stopped server takes a new difficulty, and says no to what needs the game', async () => {
  db.run("UPDATE servers SET status = 'stopped' WHERE id = ?", ID);
  const r = await wc.runQuick(ID, 'difficulty-hard');
  assert.equal(files.difficulty, 'hard');
  assert.match(r.label, /from the next start$/);
  await assert.rejects(wc.runQuick(ID, 'keepinv-on'), { status: 409 });
  await assert.rejects(wc.setNumberRule(ID, 'randomTickSpeed', 5), { status: 409 });
});

test('number rules are set through the API, in range', async () => {
  game = newGame();
  const post = (body) => app.req('POST', `/api/servers/${ID}/world/rule`, { cookie, body });
  assert.equal((await post({ rule: 'spawnRadius', value: 0 })).status, 200);
  assert.equal(game.respawn_radius, '0');
  assert.equal((await post({ rule: 'playersSleepingPercentage', value: 102 })).status, 400);
  assert.equal((await post({ rule: 'keepInventory', value: 1 })).status, 400);
  assert.deepEqual(NUMBER_RULES.length, 4);
});

test('saved rules of both kinds of world', () => {
  assert.deepEqual(fromSaved({ disableRaids: 'true', randomTickSpeed: '3', doFireTick: 'false' }), {
    raids: false,
    randomTickSpeed: 3,
    doFireTick: false,
  });
  const s = fromSaved({
    'minecraft:raids': 0,
    'minecraft:pvp': 1,
    'minecraft:spawn_mobs': 1,
    'minecraft:random_tick_speed': 1,
    'minecraft:fire_spread_radius_around_player': -1,
  });
  assert.deepEqual(s, {
    raids: false,
    pvp: true,
    doMobSpawning: true,
    randomTickSpeed: 1,
    doFireTick: true,
    allowFireTicksAwayFromPlayer: true,
  });
});

test('a stopped 26.x server: rules, clock and difficulty from their own files', async () => {
  const data = dataPath('servers', ID, 'world', 'data', 'minecraft');
  fs.mkdirSync(data, { recursive: true });
  const from = path.join(__dirname, 'fixtures', 'world-26');
  fs.copyFileSync(path.join(from, 'level.dat'), dataPath('servers', ID, 'world', 'level.dat'));
  for (const f of ['game_rules.dat', 'world_clocks.dat']) fs.copyFileSync(path.join(from, f), path.join(data, f));
  const s = await wc.getStateOffline(ID);
  assert.equal(s.unsupported, undefined);
  assert.equal(s.keepInventory, true);
  assert.equal(s.raids, false);
  assert.equal(s.pvp, false);
  assert.equal(s.pvpLive, true);
  assert.equal(s.difficulty, 'easy');
  assert.equal(s.timeTicks, 234);
});
