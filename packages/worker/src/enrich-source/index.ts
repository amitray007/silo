/**
 * The per-source enrichment dispatcher — the one thing `enrich.ts` calls
 * after the generic `extract()` step (source-data/rich-previews slice, plan
 * 012). Re-runs `detectSource` on the link's own stored `url` to recover the
 * parsed itemId/owner+repo/videoId (the link's persisted `sourceKind` string
 * says WHICH enricher to run; `detectSource` recovers the typed params that
 * classification needs — cheaper and simpler than threading parsed params
 * through the job payload, and always in sync with the url actually stored).
 *
 * Contract (mirrors every enricher below): NEVER throws. A failure anywhere
 * in this module (network, parse, rate-limit, an unsupported/mismatched
 * sourceKind, or a plugin toggled off) resolves to `undefined` — "no source
 * enrichment this pass" — so `enrichLink` can unconditionally fold the
 * result into its `recordEnrichment` call without a try/catch of its own. A
 * best-effort rich-preview enricher must never fail (or even partially
 * degrade) the generic capture (plan R11's resolve-vs-throw contract in
 * `enrich.ts`).
 *
 * The registry (plan 017 — "extract the framework"): `PLUGINS` maps each
 * pluggable `DetectedSource['kind']` to its enricher function. That same
 * `kind` string doubles as the `plugins`-setting key (`schema.ts`'s
 * `hacker_news`/`github`/`youtube`/`twitter`) — one plugin-identifying name,
 * not two fields to keep in sync. `enrichSource` looks the descriptor up by
 * `detected.kind` and runs it — adding a plugin is: write the enricher, add
 * its `SourceData` union variant + `detectSource` case + settings key, then
 * add ONE descriptor here. No switch to edit. Kept deliberately small — this
 * is a registry over uniform functions, not a dynamic-load/lifecycle plugin
 * system (YAGNI; see docs/rules/architecture.md). `twitter` (live-enrichment
 * slice) is the 4th plugin, backed by the third-party FxEmbed API rather than
 * an official one — see `twitter.ts`'s doc comment for why that changes
 * nothing about this dispatcher's contract (still degrades to `undefined` on
 * any failure).
 */

import type { SettingsMap, SourceData } from '@silo/core';
import { detectSource, SETTINGS_DEFAULTS } from '@silo/core';
import type { SafeFetchResult } from '../fetch/safe-fetch.js';
import { safeFetch } from '../fetch/safe-fetch.js';
import { enrichGitHub } from './github.js';
import { enrichHackerNews } from './hacker-news.js';
import { enrichTwitter } from './twitter.js';
import { enrichYouTube } from './youtube.js';

/** Injectable seam for testing — defaults to the real `safeFetch`. */
export interface EnrichSourceDeps {
  fetchFn: (url: string) => Promise<SafeFetchResult>;
  /** Called when a source's rate limit left this pass with no data. */
  onRateLimited?: (() => void) | undefined;
}

const defaultDeps: EnrichSourceDeps = { fetchFn: safeFetch };

/**
 * A pluggable source kind — every `DetectedSource['kind']` except the
 * `'link'` floor, which has no enricher to toggle. Also the `plugins`-setting
 * key that gates this plugin (`schema.ts`'s `hacker_news`/`github`/`youtube`/
 * `twitter` — the SAME string on both sides; there's exactly one plugin-
 * identifying name per plugin, not two to keep in sync).
 */
type PluginKind = Exclude<ReturnType<typeof detectSource>['kind'], 'link'>;

/** One registered plugin: how to run it once dispatched. */
interface PluginDescriptor {
  kind: PluginKind;
  /** The HTTP statuses this source's API uses to say "rate limited". */
  rateLimitStatuses?: readonly number[];
  enrich: (
    detected: ReturnType<typeof detectSource>,
    fetchFn: EnrichSourceDeps['fetchFn'],
  ) => Promise<SourceData | undefined>;
}

/**
 * The whole framework: one descriptor per plugin. Adding a plugin is
 * registering one more entry here (after adding its enricher + `SourceData`
 * variant + `detectSource` case + settings key) — no dispatch code to edit.
 */
const PLUGINS: readonly PluginDescriptor[] = [
  {
    kind: 'hacker_news',
    enrich: (detected, fetchFn) => {
      if (detected.kind !== 'hacker_news') throw new Error('registry/detected kind mismatch');
      return enrichHackerNews(detected.itemId, fetchFn);
    },
  },
  {
    kind: 'github',
    rateLimitStatuses: [403, 429],
    enrich: (detected, fetchFn) => {
      if (detected.kind !== 'github') throw new Error('registry/detected kind mismatch');
      // GitHub's API requires a non-empty User-Agent on every request —
      // `fetchFn` (in production, `safeFetch`) already sends a fixed,
      // identifying one on every call (see fetch/safe-fetch.ts's
      // module-level USER_AGENT), which is all GitHub's API actually checks
      // for (presence, not a specific value) — no extra header plumbing
      // needed here.
      return enrichGitHub(detected.owner, detected.repo, fetchFn);
    },
  },
  {
    kind: 'youtube',
    enrich: (detected, fetchFn) => {
      if (detected.kind !== 'youtube') throw new Error('registry/detected kind mismatch');
      return enrichYouTube(detected.videoId, fetchFn);
    },
  },
  {
    kind: 'twitter',
    rateLimitStatuses: [429],
    enrich: (detected, fetchFn) => {
      if (detected.kind !== 'twitter') throw new Error('registry/detected kind mismatch');
      // FxEmbed (api.fxtwitter.com) — see twitter.ts's own doc comment for
      // the full field mapping + degrade contract.
      return enrichTwitter(detected.tweetId, fetchFn);
    },
  },
];

const PLUGINS_BY_KIND: ReadonlyMap<PluginKind, PluginDescriptor> = new Map(
  PLUGINS.map((plugin) => [plugin.kind, plugin]),
);

// Drift guard (mirrors queue.ts's runtime queue-name-drift check, module-load
// assertion + all): every enricher in the registry MUST have a matching
// settings key, so a plugin registered here without its toggle fails LOUDLY at
// import time rather than silently un-toggleable. The reverse is NOT required
// in general — the settings schema is allowed to carry a RENDER-ONLY plugin
// key with no enricher — but as of the live-enrichment slice (twitter backed
// by FxEmbed) every settings key currently DOES have a matching enricher, so
// this happens to assert set equality today. Kept as a ⊆ check (not `===`)
// so a future render-only-again plugin doesn't need this guard touched.
const REGISTRY_KINDS = new Set(PLUGINS.map((plugin) => plugin.kind));
const SETTINGS_PLUGIN_KEYS = new Set(Object.keys(SETTINGS_DEFAULTS.plugins));
const unregistered = [...REGISTRY_KINDS].filter((kind) => !SETTINGS_PLUGIN_KEYS.has(kind));
if (unregistered.length > 0) {
  throw new Error(
    `plugin registry/settings-schema drift: enricher(s) [${unregistered.join(', ')}] ` +
      `have no settings key. registry=[${[...REGISTRY_KINDS].join(', ')}] ` +
      `settings=[${[...SETTINGS_PLUGIN_KEYS].join(', ')}]`,
  );
}

async function runPlugin(
  plugin: PluginDescriptor,
  detected: ReturnType<typeof detectSource>,
  { fetchFn, onRateLimited }: EnrichSourceDeps,
): Promise<SourceData | undefined> {
  let limited = false;
  const data = await plugin.enrich(detected, async (url) => {
    const result = await fetchFn(url);
    if (!result.ok && plugin.rateLimitStatuses?.includes(result.status ?? 0)) limited = true;
    return result;
  });
  if (data === undefined && limited) onRateLimited?.();
  return data;
}

/**
 * Run the matching per-source enricher for `link`'s `sourceKind`/`url`, or
 * resolve `undefined` for `'link'`/an unrecognized kind, a plugin toggled
 * off, or on ANY failure.
 *
 * `enabledPlugins` is the CURRENT `plugins` settings map (read ONCE per
 * enrichment pass by `enrich.ts` — see its own doc comment — and threaded
 * through here rather than read per-source), or `undefined` when the caller
 * couldn't determine it (treated as "no toggles known" — falls through to
 * every plugin being enabled, matching `SETTINGS_DEFAULTS`; the
 * degrade-to-enabled decision itself lives in `enrich.ts`, which is what
 * actually reads the setting and handles a read failure).
 */
export async function enrichSource(
  sourceKind: string,
  url: string,
  deps: EnrichSourceDeps = defaultDeps,
  enabledPlugins?: SettingsMap['plugins'],
): Promise<SourceData | undefined> {
  try {
    const detected = detectSource(url);
    if (detected.kind !== sourceKind) {
      // The stored sourceKind and what the url currently detects as have
      // diverged (e.g. a caller explicitly set a kind detectSource wouldn't
      // derive) — degrade rather than enrich against a mismatched parse.
      return undefined;
    }

    if (detected.kind === 'link') {
      return undefined;
    }

    const plugin = PLUGINS_BY_KIND.get(detected.kind as PluginKind);
    if (!plugin) {
      // An unrecognized/not-yet-pluggable kind — no registered enricher to
      // dispatch to (defensive; every current `PluginKind` has one).
      return undefined;
    }

    // Missing map (enabledPlugins undefined) or missing key both mean
    // "unknown toggle state" — default to enabled, matching
    // `SETTINGS_DEFAULTS.plugins` (all true). The gate is the master
    // `.enabled` field only (plan 026 U2) — the per-feature `inline`/`hover`
    // flags are render-time decisions (U4/U5), not worker-fetch gates: we
    // still fetch source data whenever `enabled` is true even if both
    // render flags are off, since a cheap already-fetched read later is
    // preferable to re-fetching if a feature flag flips back on.
    const isEnabled = enabledPlugins?.[plugin.kind]?.enabled ?? true;
    if (!isEnabled) {
      return undefined;
    }

    return await runPlugin(plugin, detected, deps);
  } catch {
    // Defense in depth: even though every enricher above is itself
    // contracted to never throw, a genuinely unexpected error here (e.g. a
    // future enricher added without that discipline) must still degrade
    // rather than propagate — a rich-preview enrichment failing can never
    // fail the whole capture.
    return undefined;
  }
}
