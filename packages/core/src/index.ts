export const name = '@silo/core';

export type { AiErrorCode, AiFeatureDef, AiFeatureId, AiPluginKind } from './ai/features.js';
export { AI_ERROR_CODES, AI_FEATURES } from './ai/features.js';
// AI foundation (optional AI layer): live model lists, feature registry,
// encrypted provider keys, readiness, and the connection-test port. Adapters use
// `aiStatus` and `listAiProviders` (key-free). Anything that hands out the
// plaintext key lives in the `@silo/core/ai-credential` subpath, which adapters
// must not import (Biome + dependency-cruiser enforce it).
export type { AiLiveModel, AiProviderKind } from './ai/model-types.js';
export { AI_PROVIDER_KINDS, defaultModelFor, newestModels } from './ai/model-types.js';
export { refreshProviderModels, refreshStaleProviderModels } from './ai/models.js';
export type { AiProviderSummary } from './ai/providers.js';
export {
  InvalidAiApiKeyError,
  listAiProviders,
  recordAiTest,
  reencryptAiProviders,
  removeAiProvider,
  saveAiProviderKey,
} from './ai/providers.js';
export { SecretKeyMissingError, secretKeyStatus } from './ai/secret-box.js';
export type { AiNotReadyReason, AiStatus } from './ai/status.js';
export { aiStatus, isAiFeatureOn } from './ai/status.js';
export type { AiTestOutcome } from './ai/tester.js';
export { testAiProvider } from './ai/tester.js';
// Web-login primitives (web-auth cookie upgrade, U1): the human
// `SILO_APP_PASSWORD` check + the `silo_session` signed-cookie secret/name/
// value/max-age constants, shared by `@silo/api`'s login/logout routes and
// its general auth gate so all of them read one source of truth. The actual
// cookie sign/verify (`setSignedCookie`/`getSignedCookie`) stays at the
// `@silo/api` edge — see `auth/app-session.ts`'s doc comment for why core
// only owns the secret + the password check, not the Hono cookie mechanics.
export {
  readAppPassword,
  SESSION_COOKIE_NAME,
  SESSION_COOKIE_VALUE,
  SESSION_MAX_AGE_SECONDS,
  sessionSecret,
  verifyAppPassword,
} from './auth/app-session.js';
// MCP OAuth (MCP OAuth slice, U1): OAuth 2.1 + PKCE (S256) + Dynamic Client
// Registration + resource-indicator (RFC 8707) core logic, framework-free —
// see `auth/oauth.ts`'s doc comment and
// docs/superpowers/specs/2026-07-12-mcp-oauth-design.md for the full
// design. `@silo/api` (authorization server) and `@silo/app`'s mcp-http
// (resource server) both build against this one surface.
export type {
  AuthCodeCheck,
  ConnectedOAuthClient,
  IssuedOAuthTokens,
  OAuthCleanupCounts,
  OAuthClient,
  OAuthCode,
} from './auth/oauth.js';
export {
  authenticateOAuthToken,
  canonicalMcpResource,
  cleanupExpiredOAuth,
  clearExpiredSuccessors,
  createAuthCode,
  exchangeAuthCode,
  generateOpaque,
  getOAuthClient,
  hashToken,
  issueOAuthTokens,
  listOAuthClientsForOwner,
  MAX_UNUSED_OAUTH_CLIENTS,
  normalizeResourceParam,
  registerOAuthClient,
  revokeAllOAuthClients,
  revokeOAuthClient,
  rotateRefreshToken,
  verifyPkce,
} from './auth/oauth.js';
// Auth token primitives (MCP-HTTP slice, U1): timing-safe secret compare +
// env-var token read, moved here from `@silo/api`'s `token-auth.ts` so
// `@silo/app`'s HTTP MCP listener can reuse them without importing an
// adapter (`@silo/app` may not import `@silo/api` — see
// docs/rules/architecture.md). `@silo/api` re-exports both from
// `token-auth.ts` so its own existing call sites (`ingest-auth.ts`,
// `general-auth.ts`) are unaffected.
export { readTokenEnv, timingSafeEqual } from './auth/token.js';
// Named DB-backed access tokens (access-tokens slice, U1): mint/list/revoke/
// verify credentials from the web UI, checked by the API/MCP auth gates
// alongside the env SILO_API_TOKEN. See `auth/tokens.ts`'s doc comments for
// the hashing + timing-posture rationale.
export type { AccessTokenSummary, CreatedAccessToken } from './auth/tokens.js';
export {
  generateAccessToken,
  InvalidAccessTokenNameError,
  listAccessTokens,
  revokeAccessToken,
  TOKEN_PREFIX_LEN,
  verifyAccessToken,
} from './auth/tokens.js';
export { READER_HTML_MAX_BYTES, READER_VERSION, type ReaderContent } from './capture.js';
export type { Feed, FeedRow } from './feeds/feeds.js';
export {
  deleteFeed,
  entryIdentity,
  feedExists,
  getFeed,
  listDueFeeds,
  listFeedPosts,
  listFeeds,
  listFeedsPage,
  pollFeed,
  subscribeFeed,
} from './feeds/feeds.js';
export { type FeedPollEnqueuer, refreshFeed, setFeedPollEnqueuer } from './feeds/refresh.js';
export { feedTitleSchema, renameFeed } from './feeds/rename.js';
export { saveFeedPost } from './feeds/save.js';
export { searchFeedPosts } from './feeds/search.js';
export { setFeedPostArchived } from './feeds/triage.js';
export type { FeedEntry, FeedPollResult, FeedResolver, ResolvedFeed } from './feeds/types.js';
export { normalizeFeedUrl, setFeedResolver } from './feeds/types.js';
export { resolveLibrarianAction } from './librarian/action-resolution.js';
export {
  ARTICLE_ACTION_IDS,
  LIBRARIAN_ACTIONS_DEFAULTS,
  LIBRARY_ACTION_IDS,
  type LibrarianActionKind,
  type LibrarianActions,
  librarianActionsSchema,
  type OwnerAction,
  PASSAGE_ACTION_IDS,
  PASSAGE_PHRASE_ACTION_IDS,
  PASSAGE_WORD_ACTION_IDS,
} from './librarian/actions.js';
export {
  answerVersion,
  createChat,
  deleteChat,
  getChat,
  importLibrarianMessages,
  importMessagesSchema,
  incomingUserMessageSchema,
  type LibrarianMessage,
  librarianMessageSchema,
  listChats,
  quickLibrarianReply,
  quickRequestSchema,
  regenerateRequestSchema,
  replaceLastAnswer,
  saveChatMessages,
  selectLibrarianVersion,
  streamLibrarianReply,
  updateInitialChatTitle,
} from './librarian/index.js';
export { librarianMcpPersona, librarianPersona, promptVersion } from './librarian/persona.js';
export {
  requestLibrarianSuggestions,
  SUGGESTIONS_NOT_READY,
} from './librarian/suggestions.js';
// Bulk write ops + batch-read (agent-navigation slice U3): `*Many` variants
// of the single-id write ops above, modeled on `import.ts`'s sequential-
// bulk-with-per-item-results pattern (see bulk.ts's module doc comment).
// `getByIds` is the batch-read `get_link`'s `ids[]` mode will call.
export type {
  BulkCaptureResult,
  BulkGetResult,
  BulkItemResult,
} from './links/bulk.js';
export {
  addTagMany,
  captureMany,
  getByIds,
  MAX_BULK_IDS,
  removeTagMany,
  restoreMany,
  retryCaptureMany,
  TooManyIdsError,
  trashMany,
} from './links/bulk.js';
// URL canonicalization (U3): the normalize-url wrapper + dedup key used by
// `createLink`/`findByCanonicalUrl`.
export type { CanonicalizeResult } from './links/canonicalize.js';
export { canonicalize, captureUrl, InvalidUrlError } from './links/canonicalize.js';
export type { LinkCleaning, UrlCleaner } from './links/clean-url.js';
export { cleanUrl, LINK_CLEANING_DEFAULTS, loadUrlCleaner } from './links/clean-url.js';
// Source detection (source-data/rich-previews slice): pure URL -> source-kind
// classification (HN item / GitHub repo / YouTube video / plain link). Used
// by `createLink` to auto-derive `sourceKind`, and re-run by the worker's
// per-source enrichers to recover the parsed id/owner/repo/videoId.
export type { DetectedSource } from './links/detect-source.js';
export { detectSource } from './links/detect-source.js';
// Enrichment enqueue seam (enrichment-worker slice): createLink enqueues via a
// registered enqueuer (no-op by default). The worker registers the real
// pg-boss send at startup via setEnrichmentEnqueuer — this keeps core free of
// any @silo/worker dependency (dependency flows adapter -> core).
export type { EnrichJobData, EnrichmentEnqueuer, EnrichTrigger } from './links/enqueue.js';
export {
  ENRICH_LINK_QUEUE,
  enqueueEnrichment,
  enrichJobSchema,
  resetEnrichmentEnqueuer,
  setEnrichmentEnqueuer,
} from './links/enqueue.js';
// Enrichment write path (increment 3, U4): recordEnrichment writes an
// enrichment result (metadata + terminal capture_status) onto a live link;
// requestEnrich resets a live link back to `enriching` for an owner-started
// run (any status); requestRetry is the sweep's re-kick. All are
// live-scoped — trashed links are never touched/resurrected.
// The actual fetch/extract/enqueue is the worker's job (U2/U3/U5).
export type { EnrichField, EnrichmentResult, EnrichOptions } from './links/enrichment.js';
export {
  ENRICH_ATTEMPT_CAP,
  ENRICH_FIELD_DESCRIPTIONS,
  ENRICH_FIELDS,
  enrichFieldSchema,
  enrichmentResultSchema,
  recordEnrichment,
  recordSourceData,
  requestEnrich,
  requestRetry,
  settleGiveUp,
} from './links/enrichment.js';
// Executor types (shared db/tx handle) — the worker's real enqueuer is typed
// against these.
export type { Db, Executor, Tx } from './links/executor.js';
// Export (export-JSON-YAML-CSV slice, U1): exportLinks reads the full live
// library (trash excluded) and serializes it to JSON (default),
// YAML (same object), or CSV (flat partial view — drops
// sourceData/extractedText). One shared row->object mapper backs all three
// serializers so they can never drift on which fields exist. See
// export.ts's doc comments for the format-by-format contract.
export type { ExportFormat, ExportResult } from './links/export.js';
export { EXPORT_VERSION, exportLinks, InvalidExportFormatError } from './links/export.js';
export type {
  AddHighlightInput,
  EditHighlightInput,
  Highlight,
  HighlightColor,
  LibraryHighlight,
  ListLibraryHighlightsInput,
} from './links/highlights.js';
export {
  addHighlight,
  deleteHighlight,
  editHighlight,
  HIGHLIGHT_COLORS,
  HIGHLIGHT_NOTE_MAX,
  HIGHLIGHT_OFFSET_MAX,
  HIGHLIGHT_QUOTE_MAX,
  InvalidHighlightError,
  listHighlights,
  listHighlightsForLinks,
  listLibraryHighlights,
} from './links/highlights.js';
// Import (import slice, U1): importLinks is the write half of the export/
// import round-trip — restores a silo `version: 1` JSON export back into the
// store, reusing `createLink`'s existing canonical-URL dedup-merge (no new
// write path). Envelope-invalid payloads throw `InvalidImportError`;
// per-link failures are collected into `ImportResult.skipped` rather than
// failing the whole import. See import.ts's doc comments for the full
// validation/dedup contract.
export type { ImportResult, ImportSkip } from './links/import.js';
export { InvalidImportError, importLinks, MAX_IMPORT_LINKS } from './links/import.js';
export { FeedPostNotEditableError } from './links/library-write.js';
// Core link operations (U4): the typed data-access primitives the UI and
// MCP adapters both call — create (dedup/merge), read, list, search, edit,
// tag, trash/restore. See docs/rules/architecture.md — this is the one
// place business logic over `@silo/db` lives.
export type {
  CountFilter,
  CreateLinkInput,
  EditLinkInput,
  GetByIdOptions,
  Link,
  LinkCounts,
  LinkDetail,
  LinkSummaryWithTags,
  LinkWithTags,
  LinkWithTextWindow,
  ListFilter,
  ListPage,
  ListResultRow,
  PageParams,
  RestoreResult,
  SearchFilter,
  SearchPage,
  SearchResult,
  SearchResultRow,
  TextWindowOptions,
} from './links/links.js';
export {
  addTag,
  countLinks,
  createFeedPost,
  createLink,
  editLink,
  findByCanonicalUrl,
  getById,
  InvalidCursorError,
  list,
  removeTag,
  restore,
  search,
  softDelete,
  willDedupCapture,
} from './links/links.js';
export { type LiveReader, readLive, setLiveReader } from './links/live-reader.js';
export {
  cleanupPageSnapshots,
  deletePageSnapshot,
  fillPageMetadata,
  getPageSnapshot,
  savePageSnapshot,
  setPageEnqueuer,
} from './links/page-snapshots.js';
export { getPreviewImageFields } from './links/preview-image.js';
// Trash purge (U5): bounded, batched, unscheduled — see purgeTrash's doc
// comment for the batching/termination argument. Scheduling (pg-boss) is a
// later increment; this is the callable query.
export type { PurgeTrashOptions } from './links/purge.js';
export { getPurgeWindowDays, PURGE_WINDOW_DAYS, purgeTrash } from './links/purge.js';
export { clearReaderPrefs, patchReaderPrefs } from './links/reader-prefs.js';
export type {
  LibraryReadingPosition,
  ListReadingPositionsInput,
  ReadingPosition,
  ReadingPositionSource,
} from './links/reading-position.js';
export {
  clearReadingPosition,
  getReadingPosition,
  InvalidReadingPositionError,
  listReadingPositions,
  setReadingPosition,
} from './links/reading-position.js';
// "Find related" (agent-navigation slice U3): a mechanical seeded `search()`
// over a link's own tags + title terms — see related.ts's doc comment.
export { findRelated } from './links/related.js';
export { renameTag, tagTitleSchema } from './links/rename-tag.js';
export { findSavedUrls } from './links/saved.js';
export { findSiteIcons, type SiteIconFinder, setSiteIconFinder } from './links/site-icon.js';
// Capture-source provenance (capture-source slice): the closed value set +
// type for `CreateLinkInput.source` / `Link.source` — the SURFACE a link was
// captured through, orthogonal to `addedBy`. Single source of truth,
// mirrored (not re-declared) by `@silo/db`'s `captureSource` pgEnum and the
// API/MCP layers where they're allowed to import `@silo/core`.
export type { CaptureSource } from './links/source.js';
export { CAPTURE_SOURCES } from './links/source.js';
// Per-source `source_data` validation (U3): the Zod discriminated union
// keyed on `source_kind`, and its inferred type.
export type { SourceData } from './links/source-data.js';
export {
  sourceDataSchema,
  THREAD_SIDE_MAX,
  twitterThreadPostSchema,
  X_ARTICLE_TEXT_MAX,
  X_ARTICLE_TITLE_MAX,
} from './links/source-data.js';
export {
  getStoredReader,
  type ObservedReader,
  type ReaderAccess,
  type ReaderExtraction,
  type ReaderRefresher,
  recordReader,
  recordReaderAccess,
  refreshReader,
  runReaderBackfill,
  setReaderRefresher,
} from './links/stored-reader.js';
// Stranded-enriching sweep (scheduling-jobs slice): a live-scoped, bounded
// FIND for links stuck at capture_status='enriching' past a staleness
// window. Core exposes the find only — re-enqueueing (via requestRetry) is
// the caller's (the worker's scheduled job) job, keeping core free of any
// pg-boss dependency. See sweep.ts's doc comment for the full split rationale.
export type { FindStrandedEnrichingOptions, StrandedLink } from './links/sweep.js';
export { findStrandedEnriching, restoreHeldFull } from './links/sweep.js';
// Tag list with live-link counts (plan 007, C3): the sidebar's per-tag
// counts, e.g. "ai 23" — see tags.ts for the zero-count/ordering decisions.
export type { TagCount } from './links/tags.js';
export { createTag, deleteTag, listTagsWithCounts } from './links/tags.js';
// Title provenance values come from the database enum.
export { TITLE_SOURCES } from './links/title-source.js';
export { type LinkTitleFetcher, linkTitles, setLinkTitleFetcher } from './links/titles.js';
// Trash reads select deleted library links through `whereTrashedLibrary`.
// countLive/countTrash/getCounts use the same library boundary for sidebar counts.
// searchTrash mirrors library search with the same ranking and pagination shape.
// hardDelete/emptyTrash (plan 007, C3): DESTRUCTIVE, trashed-only targeted
// deletes (the mockup's "delete now"/"empty now") — see trash.ts's doc
// comments for the atomic WHERE-clause guard that makes a live link
// unreachable by either.
export type { Counts, TrashPage } from './links/trash.js';
export {
  countLive,
  countTrash,
  emptyTrash,
  getCounts,
  hardDelete,
  listTrash,
  searchTrash,
} from './links/trash.js';
export {
  type FrameHint,
  type PageView,
  type PageViewer,
  PageViewerUnavailableError,
  setPageViewer,
  viewPage,
} from './links/view.js';
export {
  addViewScrollScript,
  VIEW_SCROLL_SCRIPT,
  VIEW_SCROLL_SCRIPT_HASH,
} from './links/view-scroll.js';
// Settings persistence (plan 016): a single-user key -> value store —
// theme/trash-purge-cycle/plugin-toggle settings the web Settings modal
// reads + writes. Appended as its own minimal block (this barrel is shared
// with the parallel scheduling slice) — see `settings/schema.ts` for the
// per-key allowlist + defaults.
export type { ReaderPrefs, ReaderSettings } from './settings/reader.js';
export { readerPatchSchema } from './settings/reader.js';
export type { SettingKey, SettingsMap, SettingValue } from './settings/schema.js';
export { linkCleaningSchema, SETTINGS_DEFAULTS } from './settings/schema.js';
export {
  getAllSettings,
  getSetting,
  setSetting,
  settingsWriteEpoch,
  updateSettings,
} from './settings/settings.js';
export type { TtsFiles, TtsLocalFile, TtsServe } from './tts/files.js';
// Read aloud model files (reader tools, slice 4): the pinned manifest, the download-once file
// store, and the data directory. `@silo/api` serves them at `/api/tts/files`.
export { createTtsFiles, dataDir, TtsDownloadError } from './tts/files.js';
export type { TtsFileEntry, TtsManifest } from './tts/manifest.js';
export { TTS_MANIFEST } from './tts/manifest.js';
