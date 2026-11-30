# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Chrome **Manifest V3** extension (vanilla JS, no framework, no build step) that shows
Claude.ai usage as a toolbar badge and surfaces Anthropic service status. "Unofficial" —
it relies on claude.ai's *internal, undocumented* usage API.

## Commands

There is **no build step, lint, or package manager** — files are shipped as-is (`scripts/build.sh` only zips them).
Tests: `node --test tests/` (Node built-in runner; loads `background.js` in a `vm` sandbox with a stub `chrome`; not packaged).

Development loop:
1. `chrome://extensions` → Developer mode → **Load unpacked** → select repo root
2. After editing: click the **reload** ↻ on the extension card (or reload from the
   Extensions page). Reload the claude.ai tab too if you changed `sniffer-*.js`.
3. Inspect the service worker via the "service worker" link on the extension card;
   inspect the popup via right-click → Inspect on the open popup.

Releasing = bump `"version"` in `manifest.json` by hand (currently 1.7.2).

Release pipeline (GitHub Actions):
- `./scripts/build.sh` → `dist/usage-monitor-for-claude-v<version>.zip` (runtime files only;
  runs `node --check` and fails if the manifest references an unpackaged file). CI runs it on PRs.
- `.github/workflows/release.yml`: a push to `main` that changes `manifest.json` to a version
  with no `v<version>` tag builds, uploads + publishes via the Chrome Web Store API v2, then
  tags and creates a GitHub release. Not bumping the version = no deploy. Re-run a failed
  upload with *Run workflow* (workflow_dispatch).
- Needs repo variable `CWS_EXTENSION_ID` and secrets `CWS_PUBLISHER_ID`, `CWS_CLIENT_ID`,
  `CWS_CLIENT_SECRET`, `CWS_REFRESH_TOKEN`.

## Architecture — the one thing to understand

Anthropic publishes no usage API, so the extension **learns the endpoint by sniffing
the request the `claude.ai/settings/usage` page makes**, then replays it on a schedule.
This drives the whole content-script design and the MV3 two-world split:

- `sniffer-main.js` runs in the **MAIN world** (`world: "MAIN"` in manifest). It can
  monkey-patch the page's `window.fetch` / `XMLHttpRequest`, but has **no access to
  `chrome.*`**. On a URL matching `USAGE_URL_PATTERN` it dispatches a `CustomEvent`
  (`__claudeMonitorCapture`).
- `sniffer-bridge.js` runs in the **ISOLATED world**. It has `chrome.runtime` but
  cannot see the page's `fetch`. It only listens for that CustomEvent and forwards
  the payload to the background worker (`type: 'usageCaptured'`).
- `background.js` (service worker) persists captured endpoint *paths* into
  `chrome.storage.local.capturedEndpoints`, then on a `chrome.alarms` tick calls
  `fetchUsage()`: it tries captured endpoints first (orgId substituted in), then a
  hardcoded `ALL_ENDPOINTS` fallback list, parses every successful response, updates
  the badge, and fires threshold/incident notifications.

Splitting the sniffer"MAIN captures, ISOLATED relays" is not optional cleanup;
it is the only way to both override page `fetch` and reach `chrome.runtime` in MV3.

### Response parsing is deliberately schema-agnostic

The usage JSON shape is undocumented and **differs across Free/Pro/Max/Team/Enterprise**.
`background.js` therefore does *not* hardcode a schema. `findUsageWindows()` walks the
response tree recursively and `extractPercent()` / `extractRaw()` / `extractResetTime()`
probe a long list of candidate key names and tolerate percent-vs-fraction ambiguity.
When adapting to a new plan, **add key names to those lists** rather than special-casing
a path. `prettyLabel()` maps raw keys to human labels.

Two deliberate exceptions to the schema-agnostic walk (both since v1.7.0):

- `limits[]`: when the response carries this structured list (`kind`: `session` /
  `weekly_all` / `weekly_scoped`, plus `percent`, `resets_at`, `scope`), it is parsed by
  `parseStructuredLimits()` and the walker skips the `limits` subtree. It is the same list
  the usage page renders and it is the only place a model-scoped weekly window (e.g.
  "Weekly (Fable)") is exposed.
- `*_breakdown` keys (`seven_day_breakdown.rows[]`) are **never** windows: their `percent`
  is the share of the week's usage per product, not utilization of a limit. They are
  surfaced separately via `extractBreakdown()` -> `usage.breakdown` and must not feed the
  badge, `maxPercent`, or notifications.

When any response carries `limits[]`, walker windows that classify as `other` (codenamed
internal keys such as `iguana_necktie`, which the usage page never renders) are dropped.
A window whose `resets_at` is already in the past is reported as 0% (it has reset).

The badge and threshold notifications use `pickBadgeWindow(windows, settings.badgeSource)`:
`weekly_all` (default, Weekly (All Models)) / `session` / `highest`, falling back to the
other named window, then the highest non-`other` limit. Model-scoped weekly limits only
drive the badge under `highest`.

An idle window under a known plan/weekly key (`KNOWN_WINDOW_KEYS`, e.g. `five_hour` at
`{ utilization: 0, resets_at: null }`) is kept as a real 0%, so the badge always has the
session window to show.

### State split

- `chrome.storage.sync` — user settings only (`DEFAULT_SETTINGS`).
- `chrome.storage.local` — cached `lastUsage`/`lastStatus`/`lastError`, the learned
  `capturedEndpoints`, and `lastRawUsage` (powers the popup's Debug panel).

## Conventions that look like bugs but are intentional

- **Silent mode.** Every JS file no-ops `console.*` and `preventDefault()`s `error` /
  `unhandledrejection`, and `background.js` wraps work in `safe()`. This is a product
  decision (don't spam the user's DevTools). **Do not add logging or let errors
  propagate** to "fix" it — debug locally with temporary logs and remove them.
- Errors are surfaced to the **user via the popup UI** (`lastError` →
  rendered state), not via console/throw.
- `NOT_LOGGED_IN` is a sentinel error string the popup special-cases — preserve it.

## Permissions / network scope

Only `claude.ai` and `status.claude.com` (`host_permissions`). The extension must
never call any other origin — that scope is a stated privacy guarantee in the README.
