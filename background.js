// =========================================================
// Usage Monitor for Claude - Background Service Worker (v1.7.2)
// =========================================================
// Changes:
//   - v1.7.2: Badge follows Weekly (All Models) by default; new "Badge shows" setting
//   - v1.7.1: When `limits[]` is present show only what the usage page shows
//             (weekly + per-model windows): drop codenamed internal fields
//             such as `iguana_necktie`. A window whose reset time has passed
//             reads 0% instead of the stale pre-reset figure. Max 20x tier is
//             labelled "Ultra" like the page.
//   - v1.7.0: Adapt to the new /usage response shape: parse the structured
//             `limits[]` list (session / weekly_all / weekly_scoped), stop
//             reading `seven_day_breakdown` shares as limit utilization
//             (badge showed "Claude Code: 100%" while idle), keep an idle
//             0% session window visible, show the weekly per-product
//             breakdown in the popup as information only.
//   - v1.6.6: Post-merge review follow-up — persist discovered endpoints,
//             full discovery sweep (keeps /rate_limits plan tier), trailing
//             refresh re-run, fetch timeouts, stale-data disclosure in popup,
//             no status retention, incident seen-set fixes.
//   - v1.6.5: Reliability fixes — capture relative URLs, keep cached usage
//             across failed refreshes, single-flight refresh, stop sweeping
//             fallback endpoints once a working endpoint is known.
//   - v1.6.4: Popup now groups windows by section to match the layout of
//             claude.ai/settings/usage: Plan / Weekly / Additional / Extra.
//   - v1.6.3: Badge always shows 5-Hour Session (was max of all windows).
//   - v1.6.2: Fix bug where utilization: 1 was misread as 100%.
//   - v1.6.0: Silent mode — no console output, swallow uncaught errors
//   - v1.5.0: rate_limit_tier → plan name (e.g. "Max (5x)"), english copy
//   - v1.2.0: MAIN-world fetch sniffer for endpoint auto-discovery
// =========================================================

// Silence all uncaught errors and unhandled rejections so the extension
// never spams the user's console.
self.addEventListener('error', (e) => { try { e.preventDefault(); } catch (_) {} });
self.addEventListener('unhandledrejection', (e) => { try { e.preventDefault(); } catch (_) {} });

// Replace console methods with no-ops so any stray logging stays quiet.
try {
  for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
    if (typeof console !== 'undefined' && console[m]) console[m] = () => {};
  }
} catch (_) { /* ignore */ }

const DEFAULT_SETTINGS = {
  refreshMinutes: 1,
  warnThreshold: 70,
  criticalThreshold: 90,
  notifyOnThreshold: true,
  notifyOnIncident: true,
  badgeSource: 'weekly_all', // 'weekly_all' | 'session' | 'highest'
};

const ALL_ENDPOINTS = [
  // Common across Pro/Max/Free
  '/api/organizations/{orgId}/usage',
  '/api/organizations/{orgId}/usage_v2',
  '/api/organizations/{orgId}/usage/limits',
  '/api/organizations/{orgId}/limits',
  '/api/organizations/{orgId}/rate_limits',
  // Enterprise / Team
  '/api/organizations/{orgId}/usage_overview',
  '/api/organizations/{orgId}/billing/usage',
  '/api/organizations/{orgId}/quota',
  '/api/organizations/{orgId}/quotas',
  '/api/organizations/{orgId}/usage_summary',
  '/api/organizations/{orgId}/account_usage',
  '/api/organizations/{orgId}/billing/quota',
  '/api/organizations/{orgId}/settings/usage',
  // Others
  '/api/account/usage',
  '/api/user/usage',
  '/api/usage',
];

// -------------------- Storage --------------------
async function getSettings() {
  const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

async function getState() {
  return await chrome.storage.local.get([
    'lastUsage', 'lastStatus', 'lastError', 'lastIncidentIds',
    'lastRawUsage', 'capturedEndpoints'
  ]);
}

// Track endpoints captured from the claude.ai/settings/usage page
// (ground truth — endpoints the page actually uses)
// Writes are serialized: near-simultaneous captures share a read-modify-write
// window on capturedEndpoints and would otherwise drop each other's entries.
let captureWriteChain = Promise.resolve();
function recordCapturedEndpoint(url, data) {
  captureWriteChain = captureWriteChain
    .then(() => recordCapturedEndpointNow(url, data))
    .catch(() => {});
  return captureWriteChain;
}

async function recordCapturedEndpointNow(url, data) {
  const state = await chrome.storage.local.get('capturedEndpoints');
  const captured = state.capturedEndpoints || {};

  // Store path part (so it works across organizations)
  try {
    // The page may fetch with a relative URL — resolve against claude.ai
    const u = new URL(url, 'https://claude.ai');

    // Already-known path: nothing to learn. The sniffer fires on every
    // usage-shaped call on any claude.ai page, so refreshing here would turn
    // normal conversation traffic into constant fetch cycles.
    if (captured[u.pathname]) return;

    captured[u.pathname] = {
      lastUrl: u.href,
      lastSeen: Date.now(),
    };
    await chrome.storage.local.set({ capturedEndpoints: captured });

    // Refresh immediately when a new endpoint is learned
    refresh();
  } catch (_) {
    /* swallow */
  }
}

async function setState(patch) {
  await chrome.storage.local.set(patch);
}

// -------------------- Generic Percent Parser --------------------

/**
 * Extract a usage percent from an object of arbitrary shape.
 *
 * Note: Anthropic returns utilization as a 0-100 percentage,
 * e.g. { utilization: 50 } means 50%,
 * NOT a fraction (0-1).
 */
function extractPercent(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  // 1) Direct percent fields (always 0-100, treated as a percent)
  for (const k of ['percent_used', 'percent', 'percentage', 'usage_percent', 'usage_percentage']) {
    if (typeof obj[k] === 'number') {
      const v = obj[k];
      if (!isFinite(v) || v < 0) return null;
      return Math.min(100, Math.round(v));
    }
  }

  // 2) utilization (Anthropic format: always 0-100 as a percent, never a fraction)
  if (typeof obj.utilization === 'number') {
    const v = obj.utilization;
    if (!isFinite(v) || v < 0) return null;
    return Math.min(100, Math.round(v));
  }

  // 3) used / limit
  const usedKeys  = ['used', 'used_tokens', 'used_count', 'used_credits', 'current', 'consumed', 'count', 'value', 'usage'];
  const limitKeys = ['limit', 'monthly_limit', 'total', 'max', 'cap', 'quota', 'allowed', 'limit_value', 'max_value'];
  let used = null, limit = null;
  for (const k of usedKeys)  if (typeof obj[k] === 'number') { used = obj[k]; break; }
  for (const k of limitKeys) if (typeof obj[k] === 'number') { limit = obj[k]; break; }
  if (used !== null && limit && limit > 0) {
    return Math.min(100, Math.round((used / limit) * 100));
  }
  if (used !== null && limit === 0) return 0;
  return null;
}

function extractResetTime(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of [
    'resets_at', 'reset_at', 'resetsAt', 'resetAt',
    'expires_at', 'expiresAt',
    'next_reset_at', 'nextResetAt',
    'reset_time', 'resetTime',
    'window_end', 'windowEnd', 'end_time', 'endTime'
  ]) {
    if (obj[k]) return obj[k];
  }
  return null;
}

function extractRaw(obj) {
  // Extract raw used/limit numbers for display (e.g. "0 / 25")
  if (!obj || typeof obj !== 'object') return null;
  const usedKeys  = ['used', 'used_count', 'current', 'consumed', 'count', 'value'];
  const limitKeys = ['limit', 'total', 'max', 'cap', 'quota', 'allowed'];
  let used = null, limit = null;
  for (const k of usedKeys)  if (typeof obj[k] === 'number') { used = obj[k]; break; }
  for (const k of limitKeys) if (typeof obj[k] === 'number') { limit = obj[k]; break; }
  if (used !== null && limit !== null) return { used, limit };
  return null;
}

/**
 * Raw key -> human-friendly label.
 */
const LABEL_MAP = {
  // Pro/Max plan keys (observed in real /usage responses)
  'five_hour': '5-Hour Session',
  'fivehour': '5-Hour Session',
  'seven_day': 'Weekly (All Models)',
  'sevenday': 'Weekly (All Models)',
  'seven_day_sonnet': 'Weekly (Sonnet)',
  'sevendaysonnet': 'Weekly (Sonnet)',
  'seven_day_opus': 'Weekly (Opus)',
  'sevendayopus': 'Weekly (Opus)',
  'seven_day_haiku': 'Weekly (Haiku)',
  'seven_day_cowork': 'Weekly (Cowork)',
  'seven_day_oauth_apps': 'Weekly (OAuth Apps)',
  'seven_day_omelette': 'Weekly (Skills)',
  'extra_usage': 'Extra Credits',
  'spend': 'Extra Usage',

  // Enterprise/Team keys
  'current_session': 'Current Session',
  'session': 'Session',
  'weekly': 'Weekly',
  'weekly_opus': 'Weekly (Opus)',
  'opus_weekly': 'Weekly (Opus)',
  'all_models': 'Weekly (All Models)',
  'claude_design': 'Claude Design',
  'daily': 'Daily',
  'monthly': 'Monthly',
  'routine_runs': 'Routine Runs',
  'daily_routine_runs': 'Daily Routine Runs',
  'daily_included_routine_runs': 'Daily Routine Runs',
};

// Plan / weekly window keys. A window under one of these keys is real even
// when idle ({ utilization: 0, resets_at: null }): an unused 5-hour session
// is "0%", not a placeholder, and must stay visible so the badge can show it
// instead of falling back to some unrelated high number.
const KNOWN_WINDOW_KEYS = new Set([
  'five_hour', 'fivehour', 'current_session', 'session',
  'seven_day', 'sevenday', 'weekly', 'all_models',
  'seven_day_sonnet', 'seven_day_opus', 'seven_day_haiku',
  'seven_day_cowork', 'seven_day_oauth_apps', 'seven_day_omelette',
]);

function normalizeKey(rawLabel) {
  return String(rawLabel)
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function prettyLabel(rawLabel) {
  const normalized = normalizeKey(rawLabel);
  if (LABEL_MAP[normalized]) return LABEL_MAP[normalized];

  // fallback: snake_case → Title Case
  return String(rawLabel)
    .replace(/[_-]/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());
}

/**
 * Walk an object recursively and collect anything that looks like a usage window
 */
function findUsageWindows(root, skipKeys) {
  const windows = [];
  const visited = new WeakSet();
  const skip = skipKeys instanceof Set ? skipKeys : new Set();

  // Keys whose subtree is never a limit window, at any depth. `*_breakdown`
  // blocks report the *share* of usage per product (seven_day_breakdown
  // .rows[].percent), so "Claude Code: 100%" there means "all of this week's
  // usage came from Claude Code", not "limit reached". Callers also pass
  // keys they already parsed structurally (see parseStructuredLimits).
  function isSkippedKey(k) {
    return skip.has(k) || /(^|_)breakdown$/i.test(k);
  }

  function walk(node, path, parentKey) {
    try {
      if (!node || typeof node !== 'object' || visited.has(node)) return;
      visited.add(node);

      if (Array.isArray(node)) {
        node.forEach((item, i) => walk(item, `${path}[${i}]`, parentKey));
        return;
      }

      // Is this node itself a window?
      const pct = extractPercent(node);
      if (pct !== null && pct >= 0 && pct <= 100) {
        // Skip windows that look unused (0% + no reset time + no used/limit)
        const resetsAt = extractResetTime(node);
        const raw = extractRaw(node);
        const looksUnused = pct === 0 && !resetsAt && !raw;
        if (looksUnused) {
          // Keep if it has an explicit name (the user probably wants to see
          // it) or sits under a known plan/weekly key (an idle session is a
          // real 0%). Anything else is a placeholder-like { utilization: 0 }.
          const hasExplicitName = node.name || node.label || node.display_name || node.title;
          const isKnownWindow = KNOWN_WINDOW_KEYS.has(normalizeKey(parentKey || ''));
          if (!hasExplicitName && !isKnownWindow) {
            for (const [k, v] of Object.entries(node)) {
              if (isSkippedKey(k)) continue;
              walk(v, path ? `${path}.${k}` : k, k);
            }
            return;
          }
        }

        let label = node.name || node.label || node.display_name
                  || node.title || node.type || node.key
                  || parentKey;
        if (!label) {
          const parts = path.split('.').filter(p => !p.match(/^\[\d+\]$/));
          label = parts[parts.length - 1] || 'Usage';
        }

        windows.push({
          label: prettyLabel(label),
          rawLabel: String(label),
          percent: pct,
          resetsAt,
          raw,
          path,
        });
      }

      for (const [k, v] of Object.entries(node)) {
        if (isSkippedKey(k)) continue;
        walk(v, path ? `${path}.${k}` : k, k);
      }
    } catch (_) { /* ignore one bad subtree */ }
  }

  try {
    walk(root, '', '');
  } catch (_) { /* ignore */ }

  // Dedup by (label, percent, path)
  try {
    const seen = new Set();
    return windows.filter(w => {
      const key = `${w.rawLabel}:${w.percent}:${w.path}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  } catch (_) {
    return windows;
  }
}

/**
 * claude.ai now ships a structured `limits` list next to the legacy
 * five_hour / seven_day objects. It is the same list the usage page renders,
 * with a machine-readable `kind` and an explicit `scope`, so it is preferred
 * over guessing from key names. Returns null when the response has no such
 * list (older shape, other plans) so the caller falls back to the walker.
 *
 *   { group: 'weekly', kind: 'weekly_scoped', percent: 28,
 *     resets_at: '...', scope: { model: { display_name: 'Fable' } } }
 */
function parseStructuredLimits(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.limits)) return null;
  const windows = [];
  data.limits.forEach((item, i) => {
    try {
      if (!item || typeof item !== 'object' || typeof item.percent !== 'number') return;
      const pct = item.percent;
      if (!isFinite(pct) || pct < 0) return;
      windows.push({
        label: structuredLimitLabel(item),
        rawLabel: String(item.kind || item.group || 'limit'),
        percent: Math.min(100, Math.round(pct)),
        resetsAt: extractResetTime(item),
        raw: null,
        path: `limits[${i}]`,
        isActive: item.is_active === true,
        severity: typeof item.severity === 'string' ? item.severity : null,
      });
    } catch (_) { /* skip one bad entry */ }
  });
  return windows;
}

function structuredLimitLabel(item) {
  const kind = normalizeKey(item.kind || '');
  const scope = item.scope || {};
  const scopeName = scope.model?.display_name
    || scope.surface?.display_name
    || (typeof scope.surface === 'string' ? scope.surface : null)
    || (typeof scope.model === 'string' ? scope.model : null);
  const suffix = scopeName ? ` (${prettyLabel(scopeName)})` : '';

  if (kind === 'session') return '5-Hour Session';
  if (kind === 'weekly_all') return 'Weekly (All Models)';
  if (kind === 'weekly_scoped') return scopeName ? `Weekly${suffix}` : 'Weekly (Scoped)';
  if (kind.startsWith('weekly')) return `Weekly${suffix}`;
  // Unknown kind: fall back to the generic label mapping
  return prettyLabel(kind || item.group || 'Limit') + suffix;
}

/**
 * Weekly per-product breakdown (seven_day_breakdown.rows[]): the share of
 * this week's usage each product consumed. Informational only; it is never
 * treated as a window and never drives the badge or notifications.
 */
function extractBreakdown(data) {
  if (!data || typeof data !== 'object') return null;
  for (const [key, block] of Object.entries(data)) {
    if (!/(^|_)breakdown$/i.test(key) || !block || !Array.isArray(block.rows)) continue;
    const rows = [];
    for (const r of block.rows) {
      if (!r || typeof r !== 'object' || typeof r.percent !== 'number' || !isFinite(r.percent)) continue;
      rows.push({
        label: String(r.display_name || prettyLabel(r.key || r.name || 'Other')),
        key: r.key || null,
        percent: Math.max(0, Math.min(100, Math.round(r.percent))),
      });
    }
    if (!rows.length) continue;
    return {
      source: key,
      rows,
      asOf: block.as_of || null,
      windowStartedAt: block.window_started_at || null,
    };
  }
  return null;
}

function extractPlanName(orgsData, usageData) {
  try {
    // 0) Server-provided display name, when the org carries one
    const org0 = Array.isArray(orgsData) ? orgsData[0] : orgsData;
    for (const v of [org0?.plan_display_name, org0?.plan_display_label]) {
      if (typeof v === 'string' && v.trim()) return v.trim();
    }

    // 1) From rate_limit_tier (/rate_limits response, or the org itself)
    const tierSrc = typeof usageData?.rate_limit_tier === 'string'
      ? usageData.rate_limit_tier : org0?.rate_limit_tier;
    if (typeof tierSrc === 'string') {
      const tier = tierSrc;
      // claude.ai now brands the Max 20x tier as "Ultra"
      if (/claude_max_20x$/.test(tier)) return 'Ultra';
      // 'default_claude_max_5x' → 'Max (5x)'
      // 'default_claude_pro' → 'Pro'
      // 'default_claude_ai' → 'Free'
      const match = tier.match(/claude_(\w+?)(?:_(\d+x))?$/);
      if (match) {
        const planKey = match[1];
        const multiplier = match[2];
        const labels = {
          'ai': 'Free',
          'free': 'Free',
          'pro': 'Pro',
          'max': 'Max',
          'team': 'Team',
          'enterprise': 'Enterprise',
        };
        const label = labels[planKey] || planKey.charAt(0).toUpperCase() + planKey.slice(1);
        return multiplier ? `${label} (${multiplier})` : label;
      }
      return tier;
    }

    if (usageData?.plan) return usageData.plan;
    if (usageData?.plan_name) return usageData.plan_name;
    if (usageData?.plan_type) return usageData.plan_type;
    if (usageData?.subscription?.plan_type) return usageData.subscription.plan_type;

    const org = Array.isArray(orgsData) ? orgsData[0] : orgsData;
    if (!org) return 'Unknown';

    if (org.organization_type) {
      const t = org.organization_type;
      return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
    }

    const sub = org.settings?.claude_pro_subscription;
    if (sub?.plan_type) {
      return sub.plan_type.charAt(0).toUpperCase() + sub.plan_type.slice(1).toLowerCase();
    }

    const caps = org.capabilities || [];
    if (caps.includes('claude_max'))   return 'Max';
    if (caps.includes('claude_pro'))   return 'Pro';
    if (caps.includes('claude_team'))  return 'Team';
    if (caps.includes('enterprise'))   return 'Enterprise';

    return 'Free';
  } catch (_) {
    return 'Unknown';
  }
}

// Order windows to match the layout of claude.ai/settings/usage
// (Plan usage limits → Weekly limits → Additional features → Extra usage)
// Each window gets a `group` and `sortIndex` so the popup can section them out.
const ORDER = [
  // Plan usage limits
  { match: /^(5[- ]?hour|five[_ ]?hour|current[_ ]?session|session)$/i, group: 'plan', order: 0, groupLabel: 'Plan usage limits' },
  // Weekly limits
  { match: /weekly[_ ]?\(all[_ ]?models?\)|^(seven[_ ]?day|weekly|all[_ ]?models?)$/i, group: 'weekly', order: 10, groupLabel: 'Weekly limits' },
  { match: /weekly[_ ]?\(sonnet\)|seven[_ ]?day[_ ]?sonnet|sonnet[_ ]?only/i, group: 'weekly', order: 11, groupLabel: 'Weekly limits' },
  { match: /weekly[_ ]?\(opus\)|seven[_ ]?day[_ ]?opus|opus[_ ]?only/i, group: 'weekly', order: 12, groupLabel: 'Weekly limits' },
  { match: /weekly[_ ]?\(haiku\)|seven[_ ]?day[_ ]?haiku|haiku[_ ]?only/i, group: 'weekly', order: 13, groupLabel: 'Weekly limits' },
  { match: /claude[_ ]?design/i, group: 'weekly', order: 14, groupLabel: 'Weekly limits' },
  { match: /weekly[_ ]?\(skills\)|seven[_ ]?day[_ ]?omelette/i, group: 'weekly', order: 15, groupLabel: 'Weekly limits' },
  { match: /weekly[_ ]?\(cowork\)|seven[_ ]?day[_ ]?cowork/i, group: 'weekly', order: 16, groupLabel: 'Weekly limits' },
  { match: /weekly[_ ]?\(oauth/i, group: 'weekly', order: 17, groupLabel: 'Weekly limits' },
  // Any other scoped weekly window, e.g. "Weekly (Fable)" from limits[].scope
  { match: /^weekly[_ ]?\(/i, group: 'weekly', order: 18, groupLabel: 'Weekly limits' },
  // Additional features
  { match: /routine[_ ]?runs?|daily/i, group: 'additional', order: 20, groupLabel: 'Additional features' },
  // Extra usage
  { match: /extra[_ ]?(usage|credit)/i, group: 'extra', order: 30, groupLabel: 'Extra usage' },
];

function classify(w) {
  const candidates = [w.label, w.rawLabel];
  for (const rule of ORDER) {
    for (const c of candidates) {
      if (c && rule.match.test(c)) {
        return { group: rule.group, sortIndex: rule.order, groupLabel: rule.groupLabel };
      }
    }
  }
  // Unknown: put it last under "Other"
  return { group: 'other', sortIndex: 99, groupLabel: 'Other' };
}

// -------------------- Usage Fetcher --------------------
// A hung request must not wedge the single-flight refresh for the worker's
// lifetime — cap every fetch. Guarded: AbortSignal.timeout needs Chrome 103+.
const FETCH_TIMEOUT_MS = 20000;
function fetchTimeoutSignal() {
  try { return AbortSignal.timeout(FETCH_TIMEOUT_MS); } catch (_) { return undefined; }
}

async function fetchUsage() {
  // Step 1: get organizations
  const orgsResp = await fetch('https://claude.ai/api/organizations', {
    credentials: 'include',
    headers: { 'Accept': 'application/json' },
    signal: fetchTimeoutSignal(),
  });

  if (orgsResp.status === 401 || orgsResp.status === 403) {
    // A WAF/bot challenge also answers 401/403, but with an HTML body — only
    // a JSON response is a real logged-out signal. NOT_LOGGED_IN is the one
    // error that wipes the cached snapshot, so it must not misfire.
    const contentType = orgsResp.headers.get('content-type') || '';
    if (contentType.includes('json')) throw new Error('NOT_LOGGED_IN');
  }
  if (!orgsResp.ok) {
    throw new Error(`Organizations API: HTTP ${orgsResp.status}`);
  }

  const orgs = await orgsResp.json();
  if (!Array.isArray(orgs) || orgs.length === 0) {
    throw new Error('No organizations found');
  }
  const orgId = orgs[0].uuid;

  // Step 2: assemble the list of endpoints to try.
  // Known paths = captured (sniffed from the usage page) ∪ discovered (found
  // answering in an earlier fallback sweep). Endpoints are complementary —
  // different ones carry different windows / the plan tier — so every known
  // path is queried every tick; the window set stays stable across ticks.
  const stored = await chrome.storage.local.get(['capturedEndpoints', 'discoveredEndpoints']);
  const captured = stored.capturedEndpoints || {};
  const discovered = Array.isArray(stored.discoveredEndpoints) ? stored.discoveredEndpoints : [];

  // Substitute the current orgId into a stored path
  const substituteOrg = (path) =>
    path.replace(/\/organizations\/[^/]+\//, `/organizations/${orgId}/`);

  const knownPaths = new Set();
  for (const path of Object.keys(captured)) knownPaths.add(substituteOrg(path));
  for (const path of discovered) knownPaths.add(substituteOrg(path));

  const triedResults = [];
  const errors = [];
  const gonePaths = new Set();

  async function tryEndpoint(path) {
    const url = `https://claude.ai${path}`;
    try {
      const resp = await fetch(url, {
        credentials: 'include',
        headers: { 'Accept': 'application/json' },
        signal: fetchTimeoutSignal(),
      });
      if (resp.ok) {
        const data = await resp.json();
        // Prefer the structured `limits[]` list when the response has one;
        // the generic walker then covers everything else (extra usage,
        // feature-flagged windows) without re-reading the same limits.
        const structured = parseStructuredLimits(data);
        const skipKeys = new Set(structured ? ['limits'] : []);
        const windows = (structured || []).concat(findUsageWindows(data, skipKeys));
        // Tag each window with its origin endpoint (for debugging)
        for (const w of windows) w.fromEndpoint = url;
        triedResults.push({ endpoint: url, path, data, windows, structured: !!structured, breakdown: extractBreakdown(data) });
      } else if (resp.status === 404) {
        gonePaths.add(path);
      } else {
        errors.push(`${path} → HTTP ${resp.status}`);
      }
    } catch (e) {
      errors.push(`${path} → ${e.message}`);
    }
  }

  for (const path of knownPaths) await tryEndpoint(path);

  // Discovery sweep: only when no known endpoint answered at all (an HTTP-ok
  // response with zero windows still counts as answering — an idle account
  // must not re-trigger the sweep every tick). Sweep the whole list with no
  // early break so complementary responses are not lost; answering endpoints
  // are persisted below, so the full sweep does not repeat next tick.
  if (triedResults.length === 0) {
    for (const template of ALL_ENDPOINTS) {
      const path = template.replace('{orgId}', orgId);
      if (!knownPaths.has(path)) await tryEndpoint(path);
    }
  }

  // Remember endpoints that answered; drop discovered ones that now 404.
  await safe(async () => {
    const nextDiscovered = new Set(discovered.map(substituteOrg));
    for (const r of triedResults) nextDiscovered.add(r.path);
    for (const path of gonePaths) nextDiscovered.delete(path);
    await chrome.storage.local.set({ discoveredEndpoints: Array.from(nextDiscovered) });
  });

  if (triedResults.length === 0) {
    throw new Error(
      `No usage endpoint returned data.\n` +
      `Tip: open https://claude.ai/settings/usage and wait 5 seconds — ` +
      `the extension will capture the correct endpoint automatically.\n\n` +
      `Errors:\n${errors.join('\n')}`
    );
  }

  // Aggregate windows across all successful responses
  let allWindows = [];
  for (const r of triedResults) {
    allWindows = allWindows.concat(r.windows);
  }

  const now = Date.now();
  for (const w of allWindows) {
    const c = classify(w);
    w.group = c.group;
    w.sortIndex = c.sortIndex;
    w.groupLabel = c.groupLabel;
    // A window whose reset time has already passed has reset: nothing has
    // been used in the new window yet, so it is 0% — not the stale (often
    // 100%) figure the server still reports until the next request lands.
    const resetMs = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (isFinite(resetMs) && resetMs <= now) {
      w.percent = 0;
      w.resetsAt = null;
    }
  }

  // When claude.ai ships the structured `limits[]` list, that list is exactly
  // what the usage page renders (weekly + per-model windows). Anything the
  // walker found that does not classify as a known limit is an internal,
  // codenamed field (e.g. `iguana_necktie`, a hidden dollar cap) the page
  // never shows — drop it so it cannot fill the popup or fire a 100% alert.
  if (triedResults.some(r => r.structured)) {
    allWindows = allWindows.filter(w => w.group !== 'other');
  }

  // Dedup across endpoints — first occurrence wins

  const dedup = new Map();
  for (const w of allWindows) {
    const key = w.label;
    if (!dedup.has(key)) dedup.set(key, w);
  }
  const windows = Array.from(dedup.values());

  // Sort by predefined order so popup matches claude.ai layout
  windows.sort((a, b) => (a.sortIndex - b.sortIndex) || a.label.localeCompare(b.label));

  // Keep raw data around for the debug panel
  await setState({
    lastRawUsage: {
      endpoints: triedResults.map(r => r.endpoint),
      data: triedResults.length === 1
        ? triedResults[0].data
        : triedResults.map(r => ({ endpoint: r.endpoint, data: r.data })),
      errors,
    }
  });

  const planName = extractPlanName(
    orgs,
    // Combine all responses so extractPlanName can find rate_limit_tier
    triedResults.reduce((acc, r) => ({ ...acc, ...r.data }), {})
  );

  // First endpoint that carries a per-product breakdown wins (only /usage does today)
  const breakdown = triedResults.map(r => r.breakdown).find(Boolean) || null;

  if (windows.length === 0) {
    return {
      planName,
      maxPercent: 0,
      windows: [],
      breakdown,
      warning: 'No usage windows found in response — please copy raw JSON and send to developer',
      fetchedAt: Date.now(),
    };
  }

  const maxPercent = Math.max(...windows.map(w => w.percent));

  return {
    planName,
    maxPercent,
    windows,
    breakdown,
    fetchedAt: Date.now(),
  };
}

// -------------------- Status Fetcher --------------------
async function fetchStatus() {
  const resp = await fetch('https://status.claude.com/api/v2/summary.json', {
    signal: fetchTimeoutSignal(),
  });
  if (!resp.ok) throw new Error(`Status API: HTTP ${resp.status}`);
  const data = await resp.json();

  const indicator = data?.status?.indicator || 'none';
  const description = data?.status?.description || 'Unknown';

  const components = (data.components || []).map(c => ({
    name: c.name,
    status: c.status,
  }));

  const activeIncidents = (data.incidents || []).filter(
    i => i.status !== 'resolved' && i.status !== 'postmortem'
  );

  return {
    indicator,
    description,
    components,
    incidents: activeIncidents.map(i => ({
      id: i.id,
      name: i.name,
      status: i.status,
      url: i.shortlink,
      updatedAt: i.updated_at,
    })),
    fetchedAt: Date.now(),
  };
}

// -------------------- Badge --------------------
// Pick the window that drives the badge (and threshold notifications).
// `source` is the user's `badgeSource` setting:
//   'weekly_all' (default) — Weekly (All Models); model-scoped weekly limits
//                such as "Weekly (Fable)" never drive the badge
//   'session'   — the 5-hour session window
//   'highest'   — the highest-percent limit window
// If the chosen window is missing, fall back to the other named one, then to
// the highest-percent limit window, so the badge always shows something.
const WEEKLY_ALL_KEYS = new Set(['weekly_all', 'seven_day', 'sevenday', 'weekly', 'all_models']);

function isWeeklyAllWindow(w) {
  return WEEKLY_ALL_KEYS.has(normalizeKey(w.rawLabel || ''))
    || /^weekly \(all models?\)$/i.test(w.label || '');
}

function isSessionWindow(w) {
  return /5[- ]?hour|five[_ ]?hour|current[_ ]?session|session/i.test(w.rawLabel || w.label);
}

function highestLimitWindow(windows) {
  // Unclassified "other" windows are unknown fields and must not drive the
  // badge or notifications.
  const limits = windows.filter(w => w.group && w.group !== 'other');
  const pool = limits.length ? limits : windows;
  return pool.reduce((a, b) => (a.percent >= b.percent ? a : b));
}

function pickBadgeWindow(windows, source) {
  if (!windows || !windows.length) return null;
  if (source === 'highest') return highestLimitWindow(windows);
  const order = source === 'session'
    ? [isSessionWindow, isWeeklyAllWindow]
    : [isWeeklyAllWindow, isSessionWindow];
  for (const match of order) {
    const w = windows.find(match);
    if (w) return w;
  }
  return highestLimitWindow(windows);
}

async function updateBadge(usage, status, settings) {
  let text = '';
  let bgColor = '#10a37f';
  let title = 'Usage Monitor for Claude';

  if (status && (status.indicator === 'critical' || status.indicator === 'major')) {
    text = '!';
    bgColor = '#dc2626';
    title = `🔴 ${status.description}`;
  } else if (usage && usage.windows?.length) {
    const badgeWindow = pickBadgeWindow(usage.windows, settings.badgeSource);
    const pct = badgeWindow ? badgeWindow.percent : 0;
    text = pct >= 100 ? '100' : String(pct);

    if (pct >= settings.criticalThreshold) {
      bgColor = '#dc2626';
    } else if (pct >= settings.warnThreshold) {
      bgColor = '#f59e0b';
    } else {
      bgColor = '#10a37f';
    }

    const windowSummary = usage.windows.map(w => `${w.label}: ${w.percent}%`).join(' | ');
    title = `Claude ${usage.planName} — ${windowSummary}`;

    if (status && status.indicator === 'minor') {
      title = `⚠️ ${status.description}\n${title}`;
    }
  } else {
    text = '?';
    bgColor = '#6b7280';
    title = 'Usage Monitor for Claude — could not fetch usage';
  }

  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color: bgColor });
  if (chrome.action.setBadgeTextColor) {
    await chrome.action.setBadgeTextColor({ color: '#ffffff' });
  }
  await chrome.action.setTitle({ title });
}

// -------------------- Notifications --------------------
async function maybeNotify(usage, status, prev, settings) {
  if (settings.notifyOnThreshold && usage && prev?.lastUsage) {
    // Threshold alerts follow the same window as the badge
    const oldWindow = prev.lastUsage.windows ? pickBadgeWindow(prev.lastUsage.windows, settings.badgeSource) : null;
    const newWindow = pickBadgeWindow(usage.windows || [], settings.badgeSource);
    const oldPct = oldWindow ? oldWindow.percent : 0;
    const newPct = newWindow ? newWindow.percent : 0;
    const label = newWindow ? newWindow.label : 'Usage';

    // Fixed notification ids so a repeat crossing replaces the toast
    // instead of stacking duplicates.
    if (oldPct < settings.criticalThreshold && newPct >= settings.criticalThreshold) {
      chrome.notifications.create('usage-critical', {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: '🔴 Claude Usage Critical',
        message: `${label} has reached ${newPct}%`,
        priority: 2,
      });
    } else if (oldPct < settings.warnThreshold && newPct >= settings.warnThreshold) {
      chrome.notifications.create('usage-warn', {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: '⚠️ Claude Usage Warning',
        message: `${label} has reached ${newPct}%`,
        priority: 1,
      });
    }
  }

  if (status) {
    // The seen-set is maintained even while incident notifications are off —
    // otherwise it freezes and re-enabling replays every incident opened in
    // between. An unset seen-set (fresh install) seeds silently instead of
    // toasting every incident already active.
    const knownIds = prev?.lastIncidentIds;
    if (settings.notifyOnIncident && Array.isArray(knownIds)) {
      const prevIds = new Set(knownIds);
      const newIncidents = (status.incidents || []).filter(i => !prevIds.has(i.id));
      for (const inc of newIncidents) {
        chrome.notifications.create(`incident-${inc.id}`, {
          type: 'basic',
          iconUrl: 'icons/icon128.png',
          title: '🚨 Claude Incident',
          message: inc.name,
          priority: 2,
        });
      }
    }
    await setState({ lastIncidentIds: status.incidents.map(i => i.id) });
  }
}

// -------------------- Main --------------------
// Helper: run an async function and swallow any errors silently.
async function safe(fn) {
  try { return await fn(); } catch (_) { return undefined; }
}

async function doRefresh() {
  const settings = await safe(getSettings) ?? DEFAULT_SETTINGS;
  const prev = await safe(getState) ?? {};

  let usage = null, usageError = null;
  try {
    usage = await fetchUsage();
  } catch (e) {
    usageError = (e && e.message) ? e.message : 'unknown error';
  }

  let status = null, statusError = null;
  try {
    status = await fetchStatus();
  } catch (e) {
    statusError = (e && e.message) ? e.message : 'unknown error';
  }

  // Keep the cached usage snapshot across transient fetch failures — wiping it
  // blanks the badge and resets the threshold-crossing check, so an alert that
  // spans one failed tick would never fire. A real logout does clear it.
  // Status is NOT retained: a cached major/critical snapshot would pin the
  // badge red until the status API recovers, hiding the usage percent.
  const loggedOut = usageError === 'NOT_LOGGED_IN';
  const effectiveUsage = usage ?? (loggedOut ? null : prev.lastUsage ?? null);

  await safe(() => setState({
    lastUsage: effectiveUsage,
    lastStatus: status,
    lastError: { usage: usageError, status: statusError, at: Date.now() },
  }));

  await safe(() => updateBadge(effectiveUsage, status, settings));
  await safe(() => maybeNotify(usage, status, prev, settings));
}

// Single-flight with a trailing re-run: concurrent triggers race on stored
// state and double-fire notifications, but a trigger landing mid-run (a fresh
// capture, a settings change, the popup's Refresh) must not be dropped — it
// queues one follow-up run that re-reads settings and endpoints.
let refreshInFlight = null;
let refreshQueued = false;
function refresh() {
  if (refreshInFlight) {
    refreshQueued = true;
    return refreshInFlight;
  }
  refreshInFlight = (async () => {
    do {
      refreshQueued = false;
      await doRefresh();
    } while (refreshQueued);
  })().finally(() => { refreshInFlight = null; });
  return refreshInFlight;
}

async function setupAlarm() {
  try {
    const { refreshMinutes } = await getSettings();
    await chrome.alarms.clear('refresh');
    await chrome.alarms.create('refresh', {
      periodInMinutes: Math.max(1, refreshMinutes),
    });
  } catch (_) { /* ignore */ }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  try {
    if (alarm.name === 'refresh') refresh().catch(() => {});
  } catch (_) { /* ignore */ }
});

chrome.runtime.onInstalled.addListener(() => {
  (async () => {
    await safe(setupAlarm);
    await safe(refresh);
  })();
});

chrome.runtime.onStartup.addListener(() => {
  (async () => {
    await safe(setupAlarm);
    await safe(refresh);
  })();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.type === 'refresh') {
        await safe(refresh);
        try { sendResponse({ ok: true }); } catch (_) {}
      } else if (msg?.type === 'settingsChanged') {
        await safe(setupAlarm);
        await safe(refresh);
        try { sendResponse({ ok: true }); } catch (_) {}
      } else if (msg?.type === 'getState') {
        const state = await safe(getState) ?? {};
        const settings = await safe(getSettings) ?? DEFAULT_SETTINGS;
        try { sendResponse({ state, settings }); } catch (_) {}
      } else if (msg?.type === 'usageCaptured') {
        // From content-script: settings/usage page just made an API call
        await safe(() => recordCapturedEndpoint(msg.payload.url, msg.payload.data));
        try { sendResponse({ ok: true }); } catch (_) {}
      } else {
        try { sendResponse({ ok: false }); } catch (_) {}
      }
    } catch (_) {
      try { sendResponse({ ok: false }); } catch (_) {}
    }
  })();
  return true;
});
