// Every picture of the documentation: where it is shown (files, without .png,
// below docs/), which page it is of, and what to do there first.
//
//   path        the page
//   full        the whole page instead of one screen
//   element     only this part of the page
//   screen      'phone' for docs/images/mobile, otherwise a desktop window
//   user        who is signed in (alex, the admin, unless said otherwise; null for nobody)
//   emptyPanel  a panel nobody has set up yet
//   before      what to do on the page before the picture

/* global document, Event, localStorage, window */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SERVERS } = require('./sample.js');
const { codeAt } = require('../../src/services/totp.js');

const server = (key, tab = 'overview') => `/servers/${SERVERS[key].id}/${tab}`;

const dialog = (page) => page.locator('.modal-panel').last();
const button = (page, name) => page.getByRole('button', { name, exact: true });

/** Opens the menu behind the picture at the top right, or one of its dialogs. */
async function accountMenu(page, entry) {
  await page.click('[data-menu="user-menu"]');
  if (entry) await page.locator(`${entry}:visible`).first().click();
}

/** The list of the largest files is long. Half of it says the same. */
async function fewerRows(page) {
  await page.locator('#largest-files-body tr:nth-child(26)').waitFor({ state: 'attached' });
  const size = page.locator('select:has(option:text-is("25 per Page"))').last();
  await size.evaluate((select) => {
    select.value = '25';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.locator('#largest-files-body tr:nth-child(26)').waitFor({ state: 'hidden' });
}

let twoFactorOn = false;
async function openTwoFactor(page) {
  await accountMenu(page, '[data-open-2fa]');
  await page.waitForSelector('#tf-secret');
}
async function turnOnTwoFactor(page, password) {
  await openTwoFactor(page);
  const secret = await page.inputValue('#tf-secret');
  await page.fill('#tf-confirm-code', codeAt(secret));
  await page.fill('#tf-confirm-password', password);
  await button(dialog(page), 'Enable').click();
  await dialog(page).getByText('Save Your Backup Codes').waitFor();
  twoFactorOn = true;
}

/** Runs the version check of the Versions tab once and waits for its answer. */
let versionsChecked = false;
async function checkVersions(page) {
  if (versionsChecked) return;
  await page.click('#compat-scan');
  await page.waitForSelector('#compat-versions [data-compat-version]', { timeout: 120_000 });
  versionsChecked = true;
  await page.reload();
}

async function searchHangar(page) {
  await page.click('#mods-search');
  await page.click('#mr-platforms [data-platform="hangar"]');
  await dialog(page).locator('input').first().fill('worldedit');
  await dialog(page).getByRole('button', { name: 'Install' }).first().waitFor();
}

/** @type {any[]} */
export const PICTURES = [
  // ---- The panel's own pages ----
  { files: ['images/dashboard', 'screenshots/01-dashboard'], path: '/' },
  { files: ['images/servers-list'], path: '/servers' },
  {
    files: ['images/servers-rows'],
    path: '/servers',
    before: async (page) => {
      await page.click('#view-list');
      await page.evaluate(() => localStorage.removeItem('msm-dash-view')); // the next pictures show cards again
    },
  },
  { files: ['images/modpacks'], path: '/modpacks', wait: 2000 },
  { files: ['images/worlds'], path: '/worlds' },
  { files: ['images/blueprints', 'screenshots/13-blueprints'], path: '/blueprints' },
  { files: ['images/updates'], path: '/updates' },
  {
    files: ['images/updates-selected'],
    path: '/updates',
    before: async (page) => {
      for (const box of (await page.locator('[data-update-select]:visible').all()).slice(0, 4)) await box.check();
      await page.locator('#updates-selection').waitFor();
    },
  },
  { files: ['images/backups'], path: '/backups' },
  { files: ['images/panel-snapshots'], path: '/backups', element: '#panel-snapshots' },
  { files: ['images/schedules', 'screenshots/14-schedules'], path: '/schedules' },
  { files: ['images/automations-page'], path: '/schedules/automations' },
  { files: ['images/storage', 'screenshots/15-storage'], path: '/storage', full: true, before: fewerRows },
  { files: ['images/activity'], path: '/activity', full: true },
  { files: ['images/analytics'], path: '/analytics', full: true, wait: 1200 },
  { files: ['images/health'], path: '/health' },
  { files: ['images/chatbot-transcripts'], path: '/wizard-transcripts' },
  {
    files: ['images/new-server-defaults'],
    path: '/settings/new-servers',
    full: true,
    before: (page) => page.locator('[data-wd-section] summary').first().click(),
  },
  {
    files: ['images/bring-in-a-server'],
    path: '/servers/import',
    full: true,
    before: async (page) => {
      await page.getByText('See What Comes Along').click();
      await page.waitForTimeout(1500);
    },
  },
  { files: ['images/create-wizard', 'screenshots/02-create-wizard'], path: '/servers/new', full: true },
  {
    files: ['images/mrpack-import'],
    path: '/servers/new',
    full: true,
    before: async (page, { work }) => {
      await page.click('[data-source="modpack"]');
      await page.setInputFiles('input[type=file][accept=".zip,.mrpack"]', `${work}/weekend-pack.mrpack`);
      await page.locator('[data-role="meta"]').first().waitFor({ timeout: 60_000 });
    },
  },

  // ---- The panel's settings ----
  { files: ['images/settings-defaults'], path: '/settings', element: '#defaults-card' },
  { files: ['images/settings-retention'], path: '/settings', element: '#retention-card' },
  { files: ['images/settings-users'], path: '/settings', element: 'section.card:has(#users-table)' },
  { files: ['images/settings-public-api'], path: '/settings', element: '#api-tokens-card' },
  { files: ['images/settings-analytics'], path: '/settings', element: '#analytics-card' },
  { files: ['images/settings-discord-bot'], path: '/settings', element: '#discord-bot-card' },
  { files: ['images/settings-permissions'], path: '/settings/permissions', full: true },
  { files: ['images/permissions-reference'], path: '/settings/permissions', element: '#permissions-reference' },
  {
    files: ['images/permissions-editor'],
    path: '/settings/permissions',
    before: async (page) => {
      await page.click(`[data-username="jamie"] [data-perm-cell][data-server-id="${SERVERS.fabric.id}"]`);
      await dialog(page).waitFor();
    },
  },

  // ---- One server ----
  { files: ['images/server-overview', 'screenshots/03-server-overview'], path: server('harbor') },
  { files: ['images/world-controls'], path: server('harbor'), element: '#wc-rail > :not(summary)', full: true },
  {
    files: ['images/change-version'],
    path: server('fabric'),
    before: async (page) => {
      await page.click('[data-mc-change]');
      await dialog(page).getByText('Change Minecraft Version').waitFor();
      await page.locator('#mv-version').evaluate((select) => {
        select.value = [...select.options].find((o) => o.value && !o.disabled).value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await button(dialog(page), 'Continue').click();
      await dialog(page)
        .getByText(/^Change to/)
        .first()
        .waitFor({ timeout: 90_000 });
    },
  },
  { files: ['images/server-console', 'screenshots/05-console'], path: server('harbor', 'console'), wait: 1200 },
  { files: ['images/server-chat', 'screenshots/04-chat'], path: server('harbor', 'chat') },
  { files: ['images/chat-commands', 'screenshots/11-chat-commands'], path: server('harbor', 'commands'), full: true },
  { files: ['images/automations'], path: server('harbor', 'automations'), full: true },
  { files: ['images/players'], path: server('harbor', 'players') },
  { files: ['images/server-analytics'], path: server('harbor', 'analytics'), full: true, wait: 1200 },
  { files: ['images/mods', 'screenshots/06-mods'], path: server('fabric', 'mods'), full: true },
  {
    files: ['images/mods-revert'],
    path: server('fabric', 'mods'),
    before: async (page) => {
      await page.locator('[data-mod-row]:not([data-revert=""]) [data-menu]').click();
      await page.locator('[data-mod-act="revert"]:visible').hover();
    },
  },
  {
    files: ['images/mods-add-by-link'],
    path: server('fabric', 'mods'),
    before: async (page) => {
      await page.click('#mods-add-url');
      await page.fill('#mod-url', 'https://modrinth.com/mod/c2me-fabric');
    },
  },
  { files: ['images/mods-search-hangar'], path: server('harbor', 'mods'), before: searchHangar },
  { files: ['images/server-configs'], path: server('fabric', 'configs') },
  {
    files: ['images/config-form'],
    path: server('fabric', 'configs'),
    before: async (page) => {
      await page.click('[data-open-mod-config][data-path$="waystones-common.toml"]');
      const groups = dialog(page).locator('details');
      await groups.first().waitFor();
      await groups.evaluateAll((all) => all.forEach((group) => (group.open = true)));
    },
  },
  { files: ['images/server-files'], path: server('harbor', 'files'), full: true },
  { files: ['images/public-map'], path: server('harbor', 'map'), element: '#public-map' },
  { files: ['images/sleeping-server'], path: server('molten') },
  { files: ['screenshots/07-worlds'], path: server('harbor', 'worlds'), full: true },
  {
    files: ['images/world-shrink'],
    path: server('harbor', 'worlds'),
    before: async (page) => {
      await page.locator('#server-worlds-table [data-menu]').first().click();
      await page.locator('[data-world-act="shrink"]:visible').click();
      await dialog(page).waitFor();
    },
  },
  { files: ['images/server-backups', 'screenshots/08-backups'], path: server('harbor', 'backups'), full: true },
  {
    files: ['images/server-retention'],
    path: server('harbor', 'backups'),
    element: '#bk-retention',
    before: (page) => page.locator('#bk-retention').evaluate((el) => (el.open = true)),
  },
  {
    files: ['images/retention-preview'],
    path: server('harbor', 'backups'),
    before: async (page) => {
      await page.locator('#bk-retention').evaluate((el) => (el.open = true));
      await page.fill('#bk-retention [data-retention-key*="scheduled" i]', '2');
      await page.click('#bk-retention [data-retention-save]');
      await dialog(page).waitFor();
    },
  },
  {
    files: ['images/backup-rename'],
    path: server('harbor', 'backups'),
    before: async (page) => {
      await page.locator('[data-backup-action="rename"]').first().click();
      await dialog(page).locator('input').first().fill('before-the-spawn-rebuild');
    },
  },
  { files: ['images/monitoring-live'], path: server('harbor', 'metrics'), full: true, wait: 6000 },
  { files: ['screenshots/10-history'], path: server('harbor', 'history'), full: true },
  { files: ['images/crash-mclogs-card'], path: server('fabric', 'crashes') },
  {
    files: ['images/crash-insights'],
    path: server('fabric', 'crashes'),
    before: async (page) => {
      await page.locator('[data-crash-action="insights"]').first().click();
      await page.waitForTimeout(1500);
    },
  },
  { files: ['images/server-settings', 'screenshots/09-settings'], path: server('harbor', 'settings'), full: true },
  { files: ['images/update-policy'], path: server('harbor', 'settings'), element: '#update-policy' },
  { files: ['images/server-port'], path: server('harbor', 'settings'), element: '[data-port-card="game"]' },
  { files: ['images/bedrock-port'], path: server('harbor', 'settings'), element: '[data-port-card="bedrock"]' },
  {
    files: ['images/port-restart'],
    path: server('harbor', 'settings'),
    before: async (page) => {
      await page.fill('#st-port', '25574');
      await page.waitForTimeout(1200);
      await page.click('#st-port-save');
      await dialog(page).waitFor();
    },
  },
  { files: ['images/integrations-discord'], path: server('harbor', 'discord'), full: true },
  { files: ['images/integrations-chatbot'], path: server('harbor', 'chatbot'), full: true },

  // ---- Phones ----
  { screen: 'phone', files: ['images/mobile/dashboard'], path: '/' },
  { screen: 'phone', files: ['images/mobile/servers-list'], path: '/servers' },
  { screen: 'phone', files: ['images/mobile/modpacks'], path: '/modpacks', wait: 1500 },
  { screen: 'phone', files: ['images/mobile/updates'], path: '/updates' },
  { screen: 'phone', files: ['images/mobile/storage'], path: '/storage', full: true, before: fewerRows },
  { screen: 'phone', files: ['images/mobile/schedules'], path: '/schedules', full: true },
  { screen: 'phone', files: ['images/mobile/permissions'], path: '/settings/permissions', full: true },
  { screen: 'phone', files: ['images/mobile/settings'], path: '/settings', full: true },
  { screen: 'phone', files: ['images/mobile/analytics'], path: '/analytics', full: true, wait: 1200 },
  { screen: 'phone', files: ['images/mobile/create-wizard'], path: '/servers/new', full: true },
  { screen: 'phone', files: ['images/mobile/server-overview'], path: server('harbor') },
  { screen: 'phone', files: ['images/mobile/server-console'], path: server('harbor', 'console'), wait: 1200 },
  { screen: 'phone', files: ['images/mobile/players'], path: server('harbor', 'players') },
  { screen: 'phone', files: ['images/mobile/mods'], path: server('fabric', 'mods'), full: true },
  { screen: 'phone', files: ['images/mobile/server-worlds'], path: server('harbor', 'worlds'), full: true },
  { screen: 'phone', files: ['images/mobile/server-backups'], path: server('harbor', 'backups'), full: true },
  { screen: 'phone', files: ['images/mobile/monitoring'], path: server('harbor', 'metrics'), full: true, wait: 6000 },
  { screen: 'phone', files: ['images/mobile/history'], path: server('harbor', 'history'), full: true },
  { screen: 'phone', files: ['images/mobile/server-settings'], path: server('harbor', 'settings'), full: true },
  {
    screen: 'phone',
    files: ['images/mobile/world-controls-mobile'],
    path: server('harbor'),
    before: async (page) => {
      const rail = page.locator('#wc-rail');
      if (!(await rail.evaluate((el) => el.open))) await rail.locator('summary').first().click();
      await rail.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 72));
    },
  },
  { screen: 'phone', files: ['images/mobile/login'], path: '/login', user: null },

  // ---- What the panel looks up first ----
  {
    files: ['images/mods-collection'],
    path: server('fabric', 'mods'),
    before: async (page) => {
      await page.click('#mods-collection');
      await page.fill('#mc-link', 'https://modrinth.com/collection/WeekEnd1');
      await dialog(page).locator('.btn-primary').click();
      await page
        .getByText(/^\d+ projects$/)
        .first()
        .waitFor({ timeout: 60_000 });
    },
  },
  {
    files: ['images/server-versions', 'screenshots/16-versions'],
    path: server('fabric', 'updates'),
    before: checkVersions,
  },
  {
    files: ['images/server-versions-expanded'],
    path: server('fabric', 'updates'),
    before: async (page) => {
      await checkVersions(page);
      const version = page.locator('#compat-versions details:has(.badge-danger)').first();
      await version.locator('summary').first().click();
      await version.scrollIntoViewIfNeeded();
    },
  },
  {
    screen: 'phone',
    files: ['images/mobile/server-versions'],
    path: server('fabric', 'updates'),
    before: checkVersions,
  },

  // ---- Accounts, and the first start ----
  { files: ['images/login'], path: '/login', user: null },
  { files: ['images/2fa-user-menu'], path: '/', before: (page) => accountMenu(page) },
  {
    files: ['images/profile-picture'],
    path: '/',
    before: async (page) => {
      await accountMenu(page, '[data-open-avatar-picker]');
      await dialog(page).locator('img').first().waitFor();
    },
  },
  { files: ['images/2fa-enroll'], path: '/', user: 'jamie', before: openTwoFactor },
  {
    files: ['images/2fa-backup-codes'],
    path: '/',
    user: 'jamie',
    before: (page, { password }) => turnOnTwoFactor(page, password),
  },
  {
    files: ['images/2fa-login-challenge'],
    path: '/login',
    user: null,
    before: async (page, { password, as }) => {
      if (!twoFactorOn) await as('jamie', (other) => turnOnTwoFactor(other, password));
      await page.fill('#li-user', 'jamie');
      await page.fill('#li-pass', password);
      await page.click('form[action="/login"] button[type=submit]');
      await page.waitForSelector('#tf-code');
    },
  },
  {
    files: ['images/setup-system-check'],
    path: '/setup',
    emptyPanel: true,
    user: null,
    before: async (page) => {
      await page.click('[data-step="0"] [data-next]');
      await page.waitForFunction(() => !document.querySelector('#checks-list .animate-spin'));
    },
  },
];
