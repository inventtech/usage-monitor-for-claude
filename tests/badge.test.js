// Badge-window selection tests. Run: node --test tests/
// Loads background.js into a sandbox with a stub `chrome`, so nothing here
// is shipped (scripts/build.sh packages runtime files only).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadBackground() {
  const calls = { badgeText: [], badgeColor: [] };
  const noop = () => {};
  const listener = { addListener: noop };
  const chrome = {
    alarms: { onAlarm: listener, create: noop, clear: async () => {} },
    runtime: { onInstalled: listener, onStartup: listener, onMessage: listener },
    storage: { sync: { get: async () => ({}) }, local: { get: async () => ({}), set: async () => {} } },
    notifications: { create: (id, opts) => calls.notifications = [...(calls.notifications || []), { id, opts }] },
    action: {
      setBadgeText: async ({ text }) => calls.badgeText.push(text),
      setBadgeBackgroundColor: async ({ color }) => calls.badgeColor.push(color),
      setBadgeTextColor: async () => {},
      setTitle: async () => {},
    },
  };
  const ctx = { chrome, console: {}, setTimeout, clearTimeout, Date, Math, JSON, AbortSignal, fetch: async () => { throw new Error('no network'); } };
  ctx.self = { addEventListener: noop };
  vm.createContext(ctx);
  const src = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  vm.runInContext(src + '\n;globalThis.__t = { parseStructuredLimits, findUsageWindows, classify, pickBadgeWindow, updateBadge, maybeNotify, DEFAULT_SETTINGS };', ctx);
  return { t: ctx.__t, calls };
}

// Mirror fetchUsage(): attach group/sortIndex from classify()
function classified(t, windows) {
  return windows.map(w => Object.assign(w, t.classify(w)));
}

const FUTURE = new Date(Date.now() + 15 * 3600e3).toISOString();

// The owner's case: only weekly limits, scoped Fable at 100, All Models at 99
const ownerLimits = {
  limits: [
    { group: 'weekly', kind: 'weekly_all', percent: 99, resets_at: FUTURE },
    { group: 'weekly', kind: 'weekly_scoped', percent: 100, resets_at: FUTURE,
      scope: { model: { display_name: 'Fable' } } },
  ],
};

test('default badge follows Weekly (All Models), not the higher model-scoped limit', async () => {
  const { t, calls } = loadBackground();
  const windows = classified(t, t.parseStructuredLimits(ownerLimits));
  assert.deepStrictEqual([...windows.map(w => w.label)], ['Weekly (All Models)', 'Weekly (Fable)']);
  const settings = { ...t.DEFAULT_SETTINGS };
  assert.strictEqual(settings.badgeSource, 'weekly_all');
  assert.strictEqual(t.pickBadgeWindow(windows, settings.badgeSource).label, 'Weekly (All Models)');
  await t.updateBadge({ planName: 'Max', windows }, null, settings);
  assert.deepStrictEqual([...calls.badgeText], ['99']);
  assert.deepStrictEqual([...calls.badgeColor], ['#dc2626']); // 99 >= critical 90
});

test('weekly_all is preferred over the session window when both exist', () => {
  const { t } = loadBackground();
  const windows = classified(t, t.parseStructuredLimits({
    limits: [{ kind: 'session', percent: 12, resets_at: FUTURE }, ...ownerLimits.limits],
  }));
  assert.strictEqual(t.pickBadgeWindow(windows, 'weekly_all').percent, 99);
  assert.strictEqual(t.pickBadgeWindow(windows, undefined).percent, 99); // unset setting = default
  assert.strictEqual(t.pickBadgeWindow(windows, 'session').label, '5-Hour Session');
  assert.strictEqual(t.pickBadgeWindow(windows, 'highest').label, 'Weekly (Fable)');
});

test('legacy walker shape: seven_day is Weekly (All Models)', () => {
  const { t } = loadBackground();
  const windows = classified(t, t.findUsageWindows({
    five_hour: { utilization: 40, resets_at: FUTURE },
    seven_day: { utilization: 61, resets_at: FUTURE },
    seven_day_opus: { utilization: 100, resets_at: FUTURE },
  }));
  assert.strictEqual(t.pickBadgeWindow(windows, 'weekly_all').percent, 61);
  assert.strictEqual(t.pickBadgeWindow(windows, 'session').percent, 40);
  assert.strictEqual(t.pickBadgeWindow(windows, 'highest').percent, 100);
});

test('fallbacks: missing weekly_all -> session -> highest limit', () => {
  const { t } = loadBackground();
  const sessionOnly = classified(t, t.parseStructuredLimits({
    limits: [{ kind: 'session', percent: 30 }, { kind: 'weekly_scoped', percent: 80, scope: { model: { display_name: 'Fable' } } }],
  }));
  assert.strictEqual(t.pickBadgeWindow(sessionOnly, 'weekly_all').percent, 30);
  const scopedOnly = classified(t, t.parseStructuredLimits({
    limits: [{ kind: 'weekly_scoped', percent: 80, scope: { model: { display_name: 'Fable' } } }],
  }));
  assert.strictEqual(t.pickBadgeWindow(scopedOnly, 'weekly_all').percent, 80);
  assert.strictEqual(t.pickBadgeWindow(scopedOnly, 'session').percent, 80);
  const weeklyAllOnly = classified(t, t.parseStructuredLimits({ limits: [ownerLimits.limits[0]] }));
  assert.strictEqual(t.pickBadgeWindow(weeklyAllOnly, 'session').percent, 99);
  assert.strictEqual(t.pickBadgeWindow([], 'weekly_all'), null);
});

test('threshold notification follows the badge window', async () => {
  const { t, calls } = loadBackground();
  const settings = { ...t.DEFAULT_SETTINGS, notifyOnIncident: false };
  const prev = { lastUsage: { windows: classified(t, t.parseStructuredLimits({
    limits: [{ kind: 'weekly_all', percent: 50 }, { kind: 'weekly_scoped', percent: 95, scope: { model: { display_name: 'Fable' } } }],
  })) } };
  const usage = { windows: classified(t, t.parseStructuredLimits({
    limits: [{ kind: 'weekly_all', percent: 75 }, { kind: 'weekly_scoped', percent: 100, scope: { model: { display_name: 'Fable' } } }],
  })) };
  await t.maybeNotify(usage, null, prev, settings);
  assert.strictEqual(calls.notifications.length, 1);
  assert.strictEqual(calls.notifications[0].id, 'usage-warn');
  assert.match(calls.notifications[0].opts.message, /Weekly \(All Models\) has reached 75%/);
});
