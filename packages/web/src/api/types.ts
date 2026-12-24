/**
 * Web's OWN copy of the API's JSON response shapes. Deliberately NOT imported
 * from `@silo/api` (adapters don't share types across the workspace boundary —
 * `docs/rules/architecture.md`) or `@silo/core` (its barrel value-imports
 * `@silo/db` -> `pg` at module top level; a browser bundle can never pull that
 * in — see plan 008 W4/the bundling constraint in `CLAUDE.md`). Mirrors
 * `packages/api/src/link-json.ts`'s `LinkJson`/`TrashLinkJson`/
 * `SearchResultJson` and each route's response envelope field-for-field, with
 * one required divergence: dates are serialized over HTTP as ISO strings, so
 * every date field here is `string`, never `Date`.
 */
import type { HighlightColor } from '../lib/highlights';
import type { LibrarianActions } from '../lib/librarianActions';
import type { ReaderSettings } from '../lib/readerPrefs';
import type { DeepPartial } from '../lib/readerSync';

/** Mirrors `LinkJson['captureStatus']` in `packages/api/src/link-json.ts`. */
export type CaptureStatus = 'enriching' | 'full' | 'partial' | 'bare';

/** Mirrors `LinkJson['addedBy']` in `packages/api/src/link-json.ts`. */
export type AddedBy = 'user' | 'agent';

/**
 * Web's OWN copy of the closed capture-source value set — mirrors
 * `LinkJson['source']` in `packages/api/src/link-json.ts`, which in turn
 * mirrors `@silo/core`'s `CAPTURE_SOURCES` (`packages/core/src/links/
 * source.ts`), the single source of truth. Not imported from `@silo/core`
 * for the same bundling reason the rest of this file isn't (see the file's
 * top doc comment). The capture SURFACE a link came through (web UI, MCP,
 * CLI, Raycast, Chrome extension, generic ingest), orthogonal to `AddedBy`'s
 * who (human vs agent).
 */
export type CaptureSource =
  | 'web'
  | 'mcp'
  | 'cli'
  | 'raycast'
  | 'chrome'
  | 'ingest'
  | 'feed'
  | 'unknown';

/** One post of an X author's own thread, stored beside the saved post. */
type TweetThreadPost = {
  id: string;
  text: string;
  postedAt?: string;
  likes?: number;
  reposts?: number;
  replies?: number;
  mediaUrls?: string[];
  /** The post's video still or first photo. */
  thumbnailUrl?: string;
};

/**
 * Web's OWN copy of the API's `sourceData` union — mirrors
 * `@silo/core`'s `SourceData` (`packages/core/src/links/source-data.ts`)
 * field-for-field, string-safe (no `Date`s appear in this union, so no
 * divergence needed there). Not imported from `@silo/core` for the same
 * bundling reason the rest of this file isn't (see the file's top doc
 * comment) — `@silo/core`'s barrel value-imports `@silo/db` -> `pg` at
 * module top level, which a browser bundle can never pull in.
 *
 * Source-data/rich-previews slice (plan 012): drives the web's rich hover
 * previews (HN points/comments, GitHub repo stats, a YouTube
 * channel+thumbnail) once that rendering lands (a later phase) — the API
 * whitelist change (this type's server-side counterpart) is what un-blocks
 * it. The universal `{ kind: 'link' }` floor covers both a genuinely plain
 * link AND a detected-but-not-yet-enriched rich source (see `@silo/core`'s
 * `links.ts` `resolveSource` doc comment for why those two cases share one
 * representation) — never assume `kind !== 'link'` implies enriched data
 * is present elsewhere on the link.
 */
export type SourceData =
  | {
      kind: 'feed_media';
      content?: string;
      contentBaseUrl?: string;
      description?: string;
      imageUrl?: string;
      enclosureUrl?: string;
    }
  | { kind: 'link' }
  | { kind: 'hacker_news'; points: number; comments: number; author: string }
  | {
      kind: 'twitter';
      text: string;
      authorHandle: string;
      authorName: string;
      authorAvatarUrl?: string;
      likes: number;
      reposts: number;
      replies: number;
      quotes: number;
      bookmarks: number;
      postedAt?: string;
      language?: string;
      possiblySensitive?: boolean;
      mediaUrls?: string[];
      externalLinks?: string[];
      /** The tweet's own media thumbnail (video poster / photo), set by the
       * live FxEmbed enricher when present. Like `mediaUrls`, it is served
       * through silo (`/api/preview-image`, `/source-media/poster`) and never
       * rendered as a raw `twimg.com` URL. See `packages/core/src/links/source-data.ts`. */
      thumbnailUrl?: string;
      /** The author's own thread around the saved post, in thread order: the
       * posts before it and the posts after it, all by the same author. Absent
       * when the post is not part of a thread or was captured before threads
       * were stored. Media is served through `/source-media/{before|after}-N-M`. */
      threadBefore?: TweetThreadPost[];
      threadAfter?: TweetThreadPost[];
      /** The X article the post shares, as plain text with blank lines between
       * paragraphs. Only single-link reads carry it. */
      article?: { title: string; text: string };
    }
  | {
      kind: 'github';
      stars: number;
      forks: number;
      issues: number;
      description?: string;
      language?: string;
      languagePct?: number;
    }
  | {
      kind: 'youtube';
      channel: string;
      thumbnailUrl: string;
      videoId?: string;
      duration?: number;
      views?: number;
      publishedAt?: string;
      keywords?: string[];
    };

/**
 * Mirrors `LinkJson` in `packages/api/src/link-json.ts` — the whitelisted,
 * JSON-serialized shape of a link. `createdAt`/`updatedAt` are ISO date
 * strings (JSON has no native date type), NOT `Date`.
 */
export type LinkJson = {
  /** Current stored Reader supplies the prose; fetch default detail if it fails to load. */
  readerTextOmitted?: true;
  /** Browser-local write version captured when this detail request started. */
  readerPrefsVersion?: number;
  id: string;
  /** The served URL: tracking parameters removed per the owner's `linkCleaning` rules. */
  url: string;
  /** The URL exactly as captured. */
  originalUrl: string;
  title: string | null;
  titleSource?: 'page' | 'ai' | 'user';
  description: string | null;
  imageUrl: string | null;
  siteName: string | null;
  extractedText: string | null;
  sourceKind: string;
  sourceData: SourceData;
  readerSource: 'page' | 'feed' | 'archive' | 'extension' | null;
  readerSourceAt: string | null;
  readerAccess: 'paywalled' | 'blocked' | null;
  captureStatus: CaptureStatus;
  addedBy: AddedBy;
  source: CaptureSource;
  feedId: string | null;
  publishedAt?: string | null;
  archivedAt?: string | null;
  savedLinkId?: string | null;
  notes: string | null;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  /**
   * Where the reader stopped, as a share (0 to 1) of the article's words. Only single-link
   * reads carry it: `null` means none saved, and a list row leaves it out.
   */
  readerPrefs?: DeepPartial<ReaderSettings>;
  readingPosition?: ReadingPositionJson | null;
  /** Passage highlights. Only single-link reads carry them; a list row leaves them out. */
  highlights?: HighlightJson[];
};

/** One passage highlight with its optional note; dates are ISO strings. */
export type HighlightJson = {
  id: string;
  quote: string;
  prefix: string;
  suffix: string;
  /** Hints into the prose's normalised text; `null` when the writer had none (an agent). */
  startOffset: number | null;
  endOffset: number | null;
  color: HighlightColor;
  note: string | null;
  createdAt: string;
  updatedAt: string;
};

/** `PUT /api/links/:id/reading-position` returns this; `updatedAt` is an ISO string. */
export type ReadingPositionSource = 'pencil' | 'listen' | 'mark';
export type ReadingPositionJson = {
  position: number;
  source: ReadingPositionSource;
  updatedAt: string;
};

/**
 * `GET /api/links/:id/reader` -- the formatted Reader built live from the page.
 * `contentImages` is in document order; the Reader loads image `n` through
 * `/api/links/:id/content-image/n`.
 */
export type LiveReaderJson = {
  contentHtml: string;
  contentImages: string[];
  capturedAt: string | null;
};

/** `LinkJson` plus `deletedAt` (ISO string) — `GET /api/trash`'s per-row shape. */
export type TrashLinkJson = LinkJson & { deletedAt: string };

/** `LinkJson` plus a search `rank` — `GET /api/links/search`'s per-result shape. */
export type SearchResultJson = LinkJson & { rank: number };

/** A single tag with its live-link count — an entry in `GET /api/tags`'s list. */
export type TagCount = { name: string; count: number };

/** `GET /api/counts` — the sidebar's live/trash counts plus the read-only purge window. */
export type Counts = { live: number; trash: number; purgeWindowDays: number };

/** `GET /api/links` response envelope. */
export type LinksResponse = { links: LinkJson[]; nextCursor?: string };

/** `GET /api/links/search` response envelope. */
export type SearchResponse = { results: SearchResultJson[]; nextCursor?: string };

/** `GET /api/trash` response envelope. */
export type TrashResponse = { links: TrashLinkJson[]; nextCursor?: string };

/** A trashed link plus a search `rank` — `GET /api/trash/search`'s per-result shape. */
export type TrashSearchResultJson = TrashLinkJson & { rank: number };

/** `GET /api/trash/search` response envelope (Trash search slice — consumed by the command palette's Trash scope). */
export type TrashSearchResponse = { results: TrashSearchResultJson[]; nextCursor?: string };

/** `GET /api/links/:id` response envelope. */
export type LinkResponse = { link: LinkJson };

/**
 * `POST /api/links/:id/restore` response envelope — mirrors
 * `packages/api/src/routes/trash.ts`'s two success shapes. `outcome:
 * 'merged'` means the restored link collided with an already-live URL and
 * was folded into that OTHER link — `link.id` is that other id, not the id
 * originally requested (see the route's doc comment).
 */
export type RestoreResponse =
  | { outcome: 'restored'; link: LinkJson }
  | { outcome: 'merged'; link: LinkJson; message: string };

/** `DELETE /api/trash` (empty all) response envelope — mirrors `trash.ts`'s `c.json({ deleted }, 200)`. */
export type EmptyTrashResponse = { deleted: number };

/**
 * `POST /api/links` (capture) response envelope — mirrors
 * `links-write.ts`'s `c.json({ link, deduped }, 201)`. `deduped` is `true`
 * when the URL had already been captured and the write merged into the
 * existing row rather than creating a new one.
 */
export type CaptureResponse = { link: LinkJson; deduped: boolean };

/**
 * `POST /api/links` (capture) request body — mirrors `captureBodySchema`
 * (`packages/api/src/query-schemas.ts`). `source` is stamped centrally by
 * `useCaptureLink` (`hooks.ts`) as `'web'` for every capture through this
 * hook, not threaded in by callers — see the capture-source design spec.
 */
export type CaptureRequest = { url: string; tags?: string[]; note?: string; source?: 'web' };

/** `PATCH /api/links/:id` (edit) request body — mirrors `editBodySchema` (`packages/api/src/query-schemas.ts`). Every field optional; an empty body is a valid no-op. */
export type EditLinkRequest = { title?: string; description?: string; note?: string };

/** `GET /api/tags` response envelope. */
export type TagsResponse = { tags: TagCount[] };

/**
 * Web's OWN copy of `@silo/core`'s settings allowlist (plan 016, `plugins`
 * shape updated plan 026) — mirrors `packages/core/src/settings/schema.ts`'s
 * `SettingsMap`/`settingsSchema.plugins` shape field-for-field, same "not
 * imported from core" rule the rest of this file follows (see the file's top
 * doc comment — `@silo/core`'s barrel pulls in `pg` at module scope, which a
 * browser bundle can never load). Both `GET /api/settings` and `PATCH
 * /api/settings` share this exact shape — the PATCH response is the full,
 * freshly-merged map, not just the changed fields (see `settings.ts`'s route
 * doc comment).
 *
 * `plugins` (plan 026): each source is now a per-feature object rather than
 * a bare boolean — a master `enabled` (gates the worker fetch entirely) plus
 * the render-surface flags that source supports. `hacker_news` and `twitter`
 * render both an inline row line and a hover preview (`inline`/`hover`);
 * `github`/`youtube` are hover-only (no `inline`). Mirror core's shape
 * EXACTLY — do not add fields a source doesn't have. Each source also has a
 * `palette` flag gating its command-palette hover + inline surfaces
 * (independent of `inline`/`hover`, which gate the library surfaces).
 *
 * `mcpAccess` (Access-tab MCP-toggle unit): a scalar boolean, default `true`
 * — mirrors core's `settingsSchema.mcpAccess` (`packages/core/src/settings/
 * schema.ts`). Gates the HTTP MCP listener per-request server-side
 * (`packages/app/src/mcp-http.ts`: `403` when `false`); the web-side toggle
 * in `AccessTab` reads/writes this exact key.
 */
export type SettingsMap = {
  theme: 'light' | 'dark' | 'system';
  trashPurgeDays: 7 | 30 | 90;
  mcpAccess: boolean;
  // `linkPreviewImages` (Plugins-tab silo section): mirrors core's
  // `settingsSchema.linkPreviewImages`. When false, plain-link hover-preview
  // cards omit the captured og:image. Default true.
  linkPreviewImages: boolean;
  /** List-row hover cards. Default false; independent of palette previews. */
  hoverPreview: boolean;
  /** How Librarian answers arrive; absent reads as 'streamed'. */
  librarianThinking?: 'off' | 'low' | 'medium' | 'high';
  librarianSuggestions?: boolean;
  chatAnswers?: 'streamed' | 'complete';
  plugins: {
    hacker_news: { enabled: boolean; inline: boolean; hover: boolean; palette: boolean };
    github: { enabled: boolean; hover: boolean; palette: boolean };
    youtube: { enabled: boolean; hover: boolean; palette: boolean };
    // twitter has a live worker enricher (api.fxtwitter.com) AND can arrive
    // pre-extracted via the `silo ingest x` CLI; `enabled` gates the worker
    // fetch, `inline`/`hover` gate its two render surfaces. See
    // `packages/core/src/settings/schema.ts`'s doc comment.
    twitter: { enabled: boolean; inline: boolean; hover: boolean; palette: boolean };
  };
  /**
   * Synced reader preferences; mirrors core's `readerSchema`. `null` until the first save, so a
   * browser can upload the values it already holds once. A PATCH sends any subset of fields.
   */
  reader: ReaderSettings | null;
  /** Optional AI layer; mirrors core's `settingsSchema.ai`. The key is never a setting. */
  ai: {
    enabled: boolean;
    features: Record<
      string,
      { enabled: boolean; model: { provider: AiProviderKind; id: string } | null }
    >;
  };
  /** The Librarian's quick actions; absent until the owner edits them (then the defaults apply). */
  librarianActions?: LibrarianActions;
  /** Tracking-parameter cleaning for served links; mirrors core's `settingsSchema.linkCleaning`. */
  linkCleaning: LinkCleaning;
};

/** One per-site cleaning rule. `keep` beats every strip list. A name ending in `*` is a prefix. */
export type LinkCleaningSite = { domain: string; strip: string[]; keep: string[] };
export type LinkCleaning = {
  enabled: boolean;
  everySite: string[];
  sites: LinkCleaningSite[];
};

/** `POST /api/links/clean-preview` */
export type CleanPreview = { url: string; originalUrl: string; removed: string[] };

/** `PATCH /api/settings` request body — every field optional; an empty body is a valid no-op (mirrors `EditLinkRequest`'s discipline). */
export type UpdateSettingsRequest = Partial<Omit<SettingsMap, 'reader'>> & {
  writtenAt?: string;
  reader?: DeepPartial<ReaderSettings>;
};

export type AiProviderKind = 'anthropic' | 'openai' | 'gateway' | 'fireworks';

/** Stable failure codes a connection test reports (plus `unavailable`: the test could not run). */
export type AiTestCode =
  | 'invalid_key'
  | 'no_access'
  | 'model_not_found'
  | 'quota'
  | 'rate_limited'
  | 'timeout'
  | 'network'
  | 'provider_error'
  | 'unavailable';

export type AiTestResult = { ok: boolean; code?: AiTestCode; latencyMs?: number };

type AiLiveModel = {
  id: string;
  label: string;
  owner?: string;
  createdAt?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  structuredOutput: 'native' | 'unknown';
  reasoning: { type: AiProviderKind; thinking?: string; effort?: string; budgetTokens?: number };
};

export type AiProviderJson = {
  models?: AiLiveModel[];
  defaultModel?: string | null;
  modelsFetchedAt?: string | null;
  modelsRefreshError?: AiTestCode | null;
  kind: AiProviderKind;
  configured: boolean;
  keyLast4: string | null;
  /** False only when a key is stored but the server cannot decrypt it. */
  keyReadable: boolean;
  lastTest: { ok: boolean; at: string; code: AiTestCode | null } | null;
};

/** `GET /api/ai` response. No key ever appears here, only the last four characters. */
export type AiSettingsResponse = {
  status: {
    enabled: boolean;
    secretKey: 'ok' | 'missing' | 'invalid';
    features: Record<
      string,
      {
        ready: boolean;
        reason: string | null;
        provider: AiProviderKind | null;
        model: string | null;
      }
    >;
  };
  providers: AiProviderJson[];
  features: { id: string; label: string; description: string; plugin: string | null }[];
};

/** `PUT /api/ai/providers/:kind` response. */
export type SaveAiKeyResponse = { provider: AiProviderJson | null; test: AiTestResult };

/**
 * Mirrors `ErrorEnvelope` in `packages/api/src/app.ts` — every non-2xx JSON
 * body the API returns has this shape. `error` is a short machine-stable
 * code; `message` is human-readable; `details` is optional structured extra
 * context (e.g. a Zod issue list).
 */
export type ApiErrorBody = {
  error: string;
  message: string;
  details?: unknown;
};

/**
 * Web's OWN copy of a named access token's public shape — mirrors
 * `packages/api/src/routes/access-tokens.ts`'s `GET /api/access-tokens` list
 * entries and `@silo/core`'s `AccessTokenSummary`
 * (`packages/core/src/auth/tokens.ts`), the source of truth. Same
 * not-imported-from-core rule as the rest of this file (see the file's top
 * doc comment) — never includes `tokenHash`; the raw token is NEVER present
 * on this shape (only on `CreatedAccessTokenJson`, once, at creation).
 * `lastUsedAt` is `null` until the token's first successful use.
 */
export type AccessTokenJson = {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
};

/**
 * `POST /api/access-tokens`'s response shape — `AccessTokenJson` plus the
 * RAW token, present this ONE time. The caller (`AccessTab`) must show it to
 * the user immediately and never re-fetch/persist it — subsequent
 * `GET /api/access-tokens` calls return plain `AccessTokenJson` rows with no
 * `token` field at all.
 */
export type CreatedAccessTokenJson = AccessTokenJson & { token: string };

/** `GET /api/access-tokens` response envelope. */
export type AccessTokensResponse = { tokens: AccessTokenJson[] };

/**
 * Web's OWN copy of `@silo/core`'s `ConnectedOAuthClient` (`packages/core/
 * src/auth/oauth.ts`, mirrored in `docs/superpowers/specs/
 * OAUTH-INTERFACES.md`) — the MCP OAuth connected-apps list's per-group
 * shape. Same not-imported-from-core rule as the rest of this file (see the
 * file's top doc comment). Dedup already happened server-side (by
 * `clientName.toLowerCase()`); web just renders the group.
 *
 * `clientIds` carries EVERY `cli_` id folded into this group — a group
 * revoke fans out `DELETE /api/access-tokens/oauth-clients/:clientId` over
 * every id here (mirrors stash's group-revoke fan-out). `connectionCount`
 * (`clientIds.length`) is shown as "(N connections)" only when > 1 —
 * re-registration noise from repeated DCR on each connect is otherwise
 * invisible chrome for the common single-connection case.
 */
export type ConnectedOAuthClient = {
  clientName: string;
  clientIds: string[];
  grantedAt: string;
  lastUsedAt: string | null;
  activeTokenCount: number;
  connectionCount: number;
};

/** `GET /api/access-tokens/oauth-clients` response envelope. */
export type OAuthClientsResponse = { clients: ConnectedOAuthClient[] };

/**
 * `GET /api/config` response envelope (deployable-silo slice, Unit 4) —
 * mirrors `packages/api/src/routes/config.ts`'s `c.json(...)` shape exactly.
 * `mcpUrl` is present ONLY when the operator has set `SILO_PUBLIC_MCP_URL`
 * server-side; absent otherwise (never `null`). Consumed by
 * `packages/web/src/lib/mcpUrl.ts`'s resolver as step 1 of its precedence
 * (operator override > derived `mcp.<hostname>` > localhost dev default).
 */
export type AppConfig = { mcpUrl?: string };

export type FrameHint =
  | {
      mode: 'archive';
      archiveUrl: string;
      snapshotAt: string;
      darkTheme?: never;
      reason?: never;
      contentType?: never;
    }
  | {
      mode: 'direct' | 'view' | 'none';
      reason?: string;
      contentType?: string;
      darkTheme?: boolean;
    };

export type SavedLinksResponse = { saved: string[] };
/** Titles keyed by URL; a missing URL means no usable title was found. */
export type LinkTitlesResponse = { titles: Record<string, string> };

export type FeedJson = {
  lastPolledAt?: string | null;
  id: string;
  title: string;
  feedUrl: string;
  siteUrl: string | null;
  format: 'rss' | 'atom' | 'rdf' | 'json';
  status: 'active' | 'failing' | 'gone';
  lastError: string | null;
  postCount: number;
  inboxCount: number;
  createdAt: string;
};
export type FeedsResponse = { feeds: FeedJson[] };
export type FeedResponse = { feed: FeedJson };
export type FeedPostsResponse = {
  links: (Omit<LinkJson, 'extractedText'> & {
    snippet: string | null;
    feedId: string;
    publishedAt: string | null;
  })[];
  nextCursor?: string;
};
export type SubscribeFeedRequest = { url: string; syncRecents: boolean };
export type SubscribeFeedResponse = FeedResponse & { deduped: boolean };

export type FeedTab = 'inbox' | 'archive';
