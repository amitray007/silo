import { createHash, randomBytes } from 'node:crypto';
import { accessTokens, db, oauthClients, oauthCodes } from '@silo/db';
import {
  and,
  arrayContained,
  arrayContains,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  lt,
  lte,
  notExists,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { lastUsedIsStale, touchLastUsed } from './last-used.js';

/** The pooled `db` singleton or a transaction handle — lets `issueOAuthTokens`
 * run its inserts inside a caller-supplied transaction (`rotateRefreshToken`,
 * review fix M3) as easily as standalone. Same shape as `links/executor.ts`'s
 * `Executor`, defined locally rather than imported since it's a different
 * domain (auth vs. links) and the type is a two-line derivation. */
type Executor = typeof db | Parameters<Parameters<(typeof db)['transaction']>[0]>[0];

/**
 * MCP OAuth core logic (MCP OAuth slice, U1): OAuth 2.1 + PKCE (S256) +
 * Dynamic Client Registration (RFC 7591) + resource indicators (RFC 8707),
 * framework-free — ported from the reference implementation in
 * [stash](https://github.com/amitray007/stash)'s `lib/auth/oauth.ts`, adapted to
 * silo's single-owner posture (no `userId` scoping — silo has exactly one
 * owner) and its unified `access_tokens` table (silo extends the existing
 * table with `kind`/`clientId`/`expiresAt`/... instead of a parallel
 * `api_tokens` table — see `packages/db/src/schema/access-tokens.ts`'s doc
 * comment). See `docs/superpowers/specs/2026-07-12-mcp-oauth-design.md` for
 * the full design and `docs/superpowers/specs/OAUTH-INTERFACES.md` for the
 * exact contract downstream builders (api/mcp/web) build against.
 *
 * Only `@silo/core` may import `@silo/db` (docs/rules/architecture.md) — all
 * OAuth persistence goes through this module.
 */

const ACCESS_TTL_MS = 60 * 60 * 1000; // 1 hour
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * OAuth refresh reuse grace window: how long a just-rotated refresh token
 * stays valid for a RETRIED/racing rotation request to replay idempotently
 * (see `rotateRefreshToken`'s doc comment). Access tokens live 1h, so a
 * well-behaved connector refreshes roughly hourly; a slow response or
 * dropped socket on any one of those refreshes must not read as
 * "connection expired".
 */
const GRACE_MS = 60 * 1000; // 60 seconds

/** The single scope silo issues today (see design doc's non-goals — no per-scope permissions). */
const OAUTH_SCOPE = 'silo';

/** Generates a random opaque token/id: `prefix` + `bytes` random bytes as hex. Raw value returned once by callers — never stored. */
export function generateOpaque(prefix: string, bytes = 32): string {
  return prefix + randomBytes(bytes).toString('hex');
}

/** SHA-256 hex digest — the only form of a token/code ever persisted. */
export function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/**
 * Verifies a PKCE `code_verifier` against a stored `code_challenge`. Only
 * `S256` is supported (per the MCP authorization spec's requirement) — any
 * other method, including `plain`, is rejected outright.
 */
export function verifyPkce(verifier: string, challenge: string, method: string): boolean {
  if (method !== 'S256') return false;
  const computed = createHash('sha256').update(verifier).digest('base64url');
  return computed === challenge;
}

/**
 * Normalizes a configured public MCP URL into the canonical RFC 8707
 * resource string both the api (authorization server) and mcp (resource
 * server) containers must agree on bit-for-bit: no trailing slash, ending in
 * `/mcp`. Single source of truth — both containers call this on the same
 * `SILO_PUBLIC_MCP_URL` env value (see design doc's "cross-origin agreement
 * seams").
 */
export function canonicalMcpResource(publicMcpUrl: string): string {
  const trimmed = stripTrailingSlashes(publicMcpUrl.trim());
  return trimmed.endsWith('/mcp') ? trimmed : `${trimmed}/mcp`;
}

/**
 * Normalizes a CLIENT-SUPPLIED `resource` param (the `resource=` query/body
 * value a client sends at `/oauth/authorize` or `/oauth/token`) before
 * comparing it against `canonicalMcpResource`'s output — strips only a
 * trailing slash, unlike `canonicalMcpResource` which also appends `/mcp`.
 * Single source of truth for that comparison (review fix SEC-2): three call
 * sites (`authorize.ts`, `token.ts`, and formerly a copy here too) each had
 * their own slightly different trailing-slash regex, which could silently
 * drift. Returns `null` for a missing/empty input so callers can treat
 * "absent" and "malformed" the same way. Fail-closed: this only ever narrows
 * what compares equal to the canonical resource, never widens it.
 */
export function normalizeResourceParam(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = stripTrailingSlashes(raw);
  return trimmed || null;
}

/**
 * Strips all trailing `/` characters (non-regex — CodeQL js/polynomial-redos
 * flagged `/\/+$/` as backtrack-prone on attacker-controlled `resource`
 * input; a plain loop is linear and has the identical observable behavior).
 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

/** A registered OAuth client, as returned by `registerOAuthClient`/`getOAuthClient`. */
export type OAuthClient = {
  id: string;
  name: string;
  redirectUris: string[];
  grantTypes: string[];
  tokenEndpointAuthMethod: string;
  createdAt: Date;
};

/** The most registered clients that may hold neither a token nor a code. */
export const MAX_UNUSED_OAUTH_CLIENTS = 200;

/** How long an unused client is kept after its creation or its last token, so a returning app keeps its id. */
const UNUSED_CLIENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

/** SQL condition: no token row and no code references the client. */
function isUnusedClient(executor: Executor) {
  return and(
    notExists(
      executor.select().from(accessTokens).where(eq(accessTokens.clientId, oauthClients.id)),
    ),
    notExists(executor.select().from(oauthCodes).where(eq(oauthCodes.clientId, oauthClients.id))),
  );
}

type ClientMetadata = Pick<
  OAuthClient,
  'name' | 'redirectUris' | 'grantTypes' | 'tokenEndpointAuthMethod'
>;

/** SQL condition: both arrays hold the same entries, in any order. */
function sameEntries(
  column: typeof oauthClients.redirectUris | typeof oauthClients.grantTypes,
  wanted: string[],
) {
  return and(
    arrayContains(column, wanted),
    arrayContained(column, wanted),
    sql`cardinality(${column}) = ${wanted.length}`,
  );
}

/** The earliest registration with identical metadata (name is case-insensitive). */
async function findMatchingClient(
  executor: Executor,
  wanted: ClientMetadata,
): Promise<OAuthClient | null> {
  const [row] = await executor
    .select()
    .from(oauthClients)
    .where(
      and(
        sql`lower(${oauthClients.name}) = ${wanted.name.toLowerCase()}`,
        eq(oauthClients.tokenEndpointAuthMethod, wanted.tokenEndpointAuthMethod),
        sameEntries(oauthClients.redirectUris, wanted.redirectUris),
        sameEntries(oauthClients.grantTypes, wanted.grantTypes),
      ),
    )
    .orderBy(oauthClients.createdAt)
    .limit(1);
  return row ?? null;
}

/** At the unused-client cap, deletes the oldest unused client that no other transaction holds. */
async function makeRoomForClient(executor: Executor): Promise<void> {
  const [unused] = await executor
    .select({ total: count() })
    .from(oauthClients)
    .where(isUnusedClient(executor));
  if ((unused?.total ?? 0) < MAX_UNUSED_OAUTH_CLIENTS) return;

  const [oldest] = await executor
    .select({ id: oauthClients.id })
    .from(oauthClients)
    .where(isUnusedClient(executor))
    .orderBy(oauthClients.createdAt)
    .limit(1)
    .for('update', { skipLocked: true });
  if (!oldest) return;

  // Checked again: a token or code may have committed before the row lock was taken.
  await executor
    .delete(oauthClients)
    .where(and(eq(oauthClients.id, oldest.id), isUnusedClient(executor)));
}

/**
 * Makes token grants and revocations of the same client wait for each other.
 * Every such transaction takes this lock first, in id order. `no key update`
 * does not block the foreign key checks of token and code inserts.
 */
async function lockClients(executor: Executor, condition?: SQL): Promise<void> {
  await executor
    .select({ id: oauthClients.id })
    .from(oauthClients)
    .where(condition)
    .orderBy(oauthClients.id)
    .for('no key update');
}

/**
 * Registers a new public OAuth client (RFC 7591 dynamic registration).
 * Public clients only — callers (the `@silo/api` DCR route) are responsible
 * for rejecting any `tokenEndpointAuthMethod` other than `'none'` before
 * calling this; this function does not itself validate the auth method.
 *
 * Dedup (DCR-dedup slice): Claude/ChatGPT re-run dynamic registration on
 * every connect, which used to mint a fresh `cli_…` id each time — this
 * caused both unbounded `oauth_clients` growth AND refresh breakage (a
 * refresh token bound to the OLD `cli_…` id stops matching once the
 * connector starts sending requests under a newly-minted id). RFC 7591 does
 * not forbid returning an existing registration for an identical request,
 * and `listOAuthClientsForOwner` already dedupes by lowercased name at
 * *display* time — doing it at *registration* time is the durable fix, so a
 * connector that re-registers with identical metadata gets its stable
 * `cli_…` back instead of a new one.
 *
 * A match requires identical metadata (see `findMatchingClient`); with
 * several matches the earliest wins. A new client counts against
 * `MAX_UNUSED_OAUTH_CLIENTS` (see `makeRoomForClient`).
 */
export async function registerOAuthClient(opts: {
  clientName: string;
  redirectUris: string[];
  grantTypes?: string[];
  tokenEndpointAuthMethod?: string;
}): Promise<OAuthClient> {
  const wanted: ClientMetadata = {
    name: opts.clientName,
    redirectUris: opts.redirectUris,
    grantTypes: opts.grantTypes ?? ['authorization_code', 'refresh_token'],
    tokenEndpointAuthMethod: opts.tokenEndpointAuthMethod ?? 'none',
  };

  return db.transaction(async (tx) => {
    // Serializes registrations so concurrent ones cannot pass the cap together.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('oauth_client_registration'))`);

    const match = await findMatchingClient(tx, wanted);
    if (match) return match;
    await makeRoomForClient(tx);

    const [row] = await tx
      .insert(oauthClients)
      .values({ id: generateOpaque('cli_', 24), ...wanted })
      .returning();

    if (!row) {
      // Unreachable in practice (insert...returning always yields the inserted
      // row), but satisfies noUncheckedIndexedAccess without a non-null assertion.
      throw new Error('Failed to register OAuth client.');
    }
    return row;
  });
}

/** Looks up a registered OAuth client by id. Returns `null` if unknown. */
export async function getOAuthClient(clientId: string): Promise<OAuthClient | null> {
  const [row] = await db.select().from(oauthClients).where(eq(oauthClients.id, clientId)).limit(1);
  return row ?? null;
}

/** A stored, not-yet-consumed authorization code row. */
export type OAuthCode = {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  resource: string | null;
  expiresAt: Date;
  createdAt: Date;
};

/**
 * Stores a short-lived (5 min) authorization code after the owner approves
 * consent. Returns the raw code — the ONLY time it exists outside the DB
 * (stored in plaintext here, unlike tokens, since it's single-use and
 * short-lived; mirrors stash's `oauth_codes` design).
 */
export async function createAuthCode(opts: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope?: string;
  resource: string;
}): Promise<string> {
  const code = generateOpaque('oac_', 24);
  const expiresAt = new Date(Date.now() + CODE_TTL_MS);

  await db.insert(oauthCodes).values({
    code,
    clientId: opts.clientId,
    redirectUri: opts.redirectUri,
    codeChallenge: opts.codeChallenge,
    codeChallengeMethod: opts.codeChallengeMethod,
    scope: opts.scope ?? OAUTH_SCOPE,
    resource: opts.resource,
    expiresAt,
  });

  return code;
}

/**
 * Consumes an authorization code: single-use — a replayed code fails
 * because the row is already gone. A single atomic `DELETE ... RETURNING`
 * (review fix M2) rather than a separate SELECT-then-DELETE: two concurrent
 * requests racing the same code can no longer both observe the row via
 * SELECT and both proceed to spend it before either DELETE lands — Postgres
 * serializes the deletes, so only one `RETURNING` yields a row and the other
 * gets none. Returns `null` if the code is missing or expired.
 */
async function consumeAuthCode(code: string, executor: Executor): Promise<OAuthCode | null> {
  const now = new Date();

  const [row] = await executor
    .delete(oauthCodes)
    .where(and(eq(oauthCodes.code, code), gt(oauthCodes.expiresAt, now)))
    .returning();

  return row ?? null;
}

/** A freshly-issued OAuth access + refresh token pair. Raw values — never persisted, returned once. */
export type IssuedOAuthTokens = {
  accessToken: string;
  refreshToken: string;
  accessExpiresIn: number;
  refreshExpiresIn: number;
  scope: string;
};

/**
 * Issues an OAuth access token (`oat_`, 1h TTL) + refresh token (`ort_`, 30d
 * TTL) pair and stores both as `access_tokens` rows (hashes only). The
 * access row's `refreshTokenHash` links it to its paired refresh row so
 * `rotateRefreshToken` can delete both sides of a pair by one lookup. Takes
 * an optional `executor` (defaults to the pooled `db`) so a rotation or a code
 * exchange can run these inserts inside its own transaction.
 */
export async function issueOAuthTokens(
  opts: {
    clientId: string;
    scope?: string;
    resource: string;
  },
  executor: Executor = db,
): Promise<IssuedOAuthTokens> {
  const scope = opts.scope ?? OAUTH_SCOPE;
  const accessToken = generateOpaque('oat_', 32);
  const refreshToken = generateOpaque('ort_', 32);

  const accessHash = hashToken(accessToken);
  const refreshHash = hashToken(refreshToken);

  const now = Date.now();
  const accessExpiresAt = new Date(now + ACCESS_TTL_MS);
  const refreshExpiresAt = new Date(now + REFRESH_TTL_MS);

  const label = `oauth:${opts.clientId}`;

  await executor.insert(accessTokens).values({
    name: label,
    tokenHash: accessHash,
    tokenPrefix: accessToken.slice(0, 12),
    kind: 'oauth_access',
    clientId: opts.clientId,
    expiresAt: accessExpiresAt,
    refreshTokenHash: refreshHash,
    scope,
    resource: opts.resource,
  });

  await executor.insert(accessTokens).values({
    name: label,
    tokenHash: refreshHash,
    tokenPrefix: refreshToken.slice(0, 12),
    kind: 'oauth_refresh',
    clientId: opts.clientId,
    expiresAt: refreshExpiresAt,
    scope,
    resource: opts.resource,
  });

  return {
    accessToken,
    refreshToken,
    accessExpiresIn: Math.floor(ACCESS_TTL_MS / 1000),
    refreshExpiresIn: Math.floor(REFRESH_TTL_MS / 1000),
    scope,
  };
}

/** The caller's verdict on a consumed code: the resource to bind, or why to refuse it. */
export type AuthCodeCheck<Rejection> =
  | { ok: true; resource: string }
  | { ok: false; rejection: Rejection };

/**
 * Exchanges an authorization code for a token pair in one transaction. The code
 * is spent even when `check` refuses it. Returns `null` if the code is missing
 * or expired. `check` must refuse a code that belongs to another client.
 */
export async function exchangeAuthCode<Rejection>(
  opts: { code: string; clientId: string },
  check: (codeRow: OAuthCode) => AuthCodeCheck<Rejection>,
): Promise<{ ok: true; tokens: IssuedOAuthTokens } | { ok: false; rejection: Rejection } | null> {
  return db.transaction(async (tx) => {
    await lockClients(tx, eq(oauthClients.id, opts.clientId));
    const codeRow = await consumeAuthCode(opts.code, tx);
    if (!codeRow) return null;

    const checked = check(codeRow);
    if (!checked.ok) return checked;

    const tokens = await issueOAuthTokens(
      { clientId: codeRow.clientId, scope: codeRow.scope, resource: checked.resource },
      tx,
    );
    return { ok: true, tokens };
  });
}

/**
 * Rotates a refresh token: verifies it belongs to `clientId`, is not
 * expired, and matches the bound `resource`; issues a fresh pair; returns
 * `null` on any verification failure (unknown hash, wrong client, expired,
 * resource mismatch) without leaking which check failed.
 *
 * Grace window + idempotent successor replay (fix for connectors reading a
 * RETRIED refresh as "connection expired"): access tokens live 1h, so a
 * refresh fires roughly hourly. If a client's refresh request is retried
 * (slow response, dropped socket, two tabs racing) after the FIRST attempt
 * already rotated the token server-side, the naive "delete old pair
 * instantly" behavior makes the retry's lookup miss (row gone) and return
 * `null` → `invalid_grant` → "connection expired", even though the first
 * attempt actually succeeded. To tolerate this:
 *
 * - On a FRESH rotation (the old refresh row has no recorded successor
 *   yet): the paired old ACCESS token is deleted immediately (1h access
 *   tokens have no retry semantics — only the refresh leg needs grace); the
 *   old REFRESH row is kept, but its `expiresAt` is pulled in to
 *   `now + GRACE_MS` and the newly-minted successor's raw tokens are
 *   recorded on it (`successorAccessToken`/`successorRefreshToken` —
 *   see `access-tokens.ts`'s doc comment for why raw, time-boxed storage is
 *   the deliberate, narrow exception here). The new pair is returned.
 * - On a REPLAYED rotation (same old refresh token presented again, and the
 *   old row still carries a recorded successor): if still within the grace
 *   window, the SAME successor pair is returned again — idempotent, no third
 *   pair minted, no additional writes. Once the grace window has elapsed,
 *   the row's own `expiresAt` filter in the lookup excludes it, so the call
 *   falls through to `null` — this is now genuine reuse of a long-dead
 *   token, correctly treated as `invalid_grant`.
 * - A refresh token that was never rotated (no successor recorded) rotates
 *   normally, per the fresh-rotation path above.
 *
 * The whole rotation runs in one transaction that locks the old refresh row,
 * so concurrent requests for one token produce one successor pair: the second
 * waits for the first, then replays it.
 */
export async function rotateRefreshToken(opts: {
  refreshToken: string;
  clientId: string;
  resource: string;
}): Promise<IssuedOAuthTokens | null> {
  const refreshHash = hashToken(opts.refreshToken);

  return db.transaction(async (tx) => {
    await lockClients(tx, eq(oauthClients.id, opts.clientId));
    const [refreshRow] = await tx
      .select()
      .from(accessTokens)
      .where(
        and(
          eq(accessTokens.tokenHash, refreshHash),
          eq(accessTokens.kind, 'oauth_refresh'),
          eq(accessTokens.clientId, opts.clientId),
          gt(accessTokens.expiresAt, new Date()),
        ),
      )
      .limit(1)
      .for('update');

    if (!refreshRow) return null;
    if ((refreshRow.resource ?? null) !== opts.resource) return null;

    // Idempotent replay: a row with a successor that is still unexpired is
    // inside its grace window. Hand back the same pair; do not mint a third.
    if (refreshRow.successorAccessToken && refreshRow.successorRefreshToken) {
      return {
        accessToken: refreshRow.successorAccessToken,
        refreshToken: refreshRow.successorRefreshToken,
        accessExpiresIn: Math.floor(ACCESS_TTL_MS / 1000),
        refreshExpiresIn: Math.floor(REFRESH_TTL_MS / 1000),
        scope: refreshRow.scope ?? OAUTH_SCOPE,
      };
    }

    // Delete the paired access token immediately (looked up by the refresh
    // row's own hash, since the ACCESS row is the one carrying
    // `refreshTokenHash`) — the 1h access token has no retry semantics, only
    // the refresh leg needs the grace window.
    await tx
      .delete(accessTokens)
      .where(
        and(eq(accessTokens.refreshTokenHash, refreshHash), eq(accessTokens.kind, 'oauth_access')),
      );

    const issued = await issueOAuthTokens(
      {
        clientId: opts.clientId,
        scope: refreshRow.scope ?? OAUTH_SCOPE,
        resource: opts.resource,
      },
      tx,
    );

    // Keep the old refresh row alive for GRACE_MS instead of deleting it,
    // recording the successor so a retried rotation within the window
    // replays idempotently (see this function's doc comment).
    await tx
      .update(accessTokens)
      .set({
        expiresAt: new Date(Date.now() + GRACE_MS),
        successorAccessToken: issued.accessToken,
        successorRefreshToken: issued.refreshToken,
      })
      .where(eq(accessTokens.id, refreshRow.id));

    await clearExpiredSuccessors(tx);

    return issued;
  });
}

/** Erases the raw successor tokens of every refresh row whose grace window has ended. */
export async function clearExpiredSuccessors(executor: Executor = db): Promise<void> {
  await executor
    .update(accessTokens)
    .set({ successorAccessToken: null, successorRefreshToken: null })
    .where(
      and(isNotNull(accessTokens.successorRefreshToken), lte(accessTokens.expiresAt, new Date())),
    );
}

/**
 * Authenticates a raw OAuth access token (`oat_…`) against the canonical MCP
 * resource it must be bound to (RFC 8707 audience check). Requires
 * `kind='oauth_access'` AND not-expired AND `resource` matches exactly — a
 * token minted for a different resource is rejected here, not just at
 * mint-time. On a match, best-effort updates `lastUsedAt` (never fails auth
 * if that write fails — mirrors `verifyAccessToken`'s posture in
 * `tokens.ts`).
 */
export async function authenticateOAuthToken(
  rawToken: string,
  canonicalResource: string,
): Promise<boolean> {
  const tokenHash = hashToken(rawToken);
  const now = new Date();

  const [row] = await db
    .select({ id: accessTokens.id, resource: accessTokens.resource, stale: lastUsedIsStale })
    .from(accessTokens)
    .where(
      and(
        eq(accessTokens.tokenHash, tokenHash),
        eq(accessTokens.kind, 'oauth_access'),
        gt(accessTokens.expiresAt, now),
      ),
    )
    .limit(1);

  if (!row) return false;
  if (row.resource !== canonicalResource) return false;

  // Throttled to once per minute, same as `verifyAccessToken` (see `last-used.ts`).
  if (row.stale) await touchLastUsed(row.id);

  return true;
}

/** One deduped "connected app" row for the settings UI — see `listOAuthClientsForOwner`'s doc comment. */
export type ConnectedOAuthClient = {
  /** The client's display name (case as first seen), NOT lowercased. */
  clientName: string;
  /** Every `cli_…` id registered under this (lowercased) name. */
  clientIds: string[];
  /** Earliest `oauth_access` token grant among the group. */
  grantedAt: Date;
  /** Latest `lastUsedAt` among the group's tokens, or `null` if none have been used. */
  lastUsedAt: Date | null;
  /** Count of non-expired `oauth_access` tokens across the group. */
  activeTokenCount: number;
  /** Number of distinct `cli_…` ids in the group (>1 means re-registration noise — see design doc). */
  connectionCount: number;
};

/** One raw token row joined to its client, as read by `listOAuthClientsForOwner`.
 * `clientCreatedAt` is the CLIENT's own registration time (`oauth_clients.created_at`) —
 * the stable source for `grantedAt` (review fix H1: `accessTokens.createdAt` marches
 * forward on every refresh, since `rotateRefreshToken` deletes+reinserts the access row;
 * the client's registration time never changes). */
type OwnerOAuthTokenRow = {
  clientId: string | null;
  clientCreatedAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  kind: string;
  clientName: string;
};

/**
 * Folds one token row into its name-keyed group, creating the group on
 * first sight. Extracted from `listOAuthClientsForOwner` to keep that
 * function's cognitive complexity under Biome's ceiling (see
 * docs/rules/typescript.md) — the merge rules themselves (earliest grant,
 * latest use, active-token tally, distinct-id count) live here.
 */
function mergeOAuthClientRow(
  groups: Map<string, ConnectedOAuthClient>,
  row: OwnerOAuthTokenRow,
  now: Date,
): void {
  if (!row.clientId) return;
  const key = row.clientName.toLowerCase();
  const isActive = row.kind === 'oauth_access' && row.expiresAt !== null && row.expiresAt > now;

  const existing = groups.get(key);
  if (!existing) {
    groups.set(key, {
      clientName: row.clientName,
      clientIds: [row.clientId],
      grantedAt: row.clientCreatedAt,
      lastUsedAt: row.lastUsedAt,
      activeTokenCount: isActive ? 1 : 0,
      connectionCount: 1,
    });
    return;
  }

  if (!existing.clientIds.includes(row.clientId)) {
    existing.clientIds.push(row.clientId);
    existing.connectionCount += 1;
  }
  if (row.clientCreatedAt < existing.grantedAt) existing.grantedAt = row.clientCreatedAt;
  if (row.lastUsedAt && (!existing.lastUsedAt || row.lastUsedAt > existing.lastUsedAt)) {
    existing.lastUsedAt = row.lastUsedAt;
  }
  if (isActive) existing.activeTokenCount += 1;
}

/**
 * Lists every connected OAuth app, deduped by lowercased client name —
 * Claude/ChatGPT re-run DCR on every connect, minting a fresh `cli_…` id
 * each time, so without dedup the settings UI would show dozens of rows for
 * what a human sees as one app. Grouped by `client.name.toLowerCase()`;
 * within a group: `clientIds` collects every id, `grantedAt` is the
 * earliest of the group's `oauth_clients.created_at` (registration time —
 * stable across refreshes, review fix H1), `lastUsedAt` is the latest use,
 * `activeTokenCount` counts non-expired access tokens. A client is listed
 * while it holds any unexpired access OR refresh token: an idle app with only
 * a refresh token still has access. Sorted most-recently-granted group first.
 */
export async function listOAuthClientsForOwner(): Promise<ConnectedOAuthClient[]> {
  const now = new Date();
  const connectedClientIds = db
    .select({ clientId: accessTokens.clientId })
    .from(accessTokens)
    .where(and(isNotNull(accessTokens.clientId), gt(accessTokens.expiresAt, now)));

  const rows = await db
    .select({
      clientId: accessTokens.clientId,
      clientCreatedAt: oauthClients.createdAt,
      lastUsedAt: accessTokens.lastUsedAt,
      expiresAt: accessTokens.expiresAt,
      kind: accessTokens.kind,
      clientName: oauthClients.name,
    })
    .from(accessTokens)
    .innerJoin(oauthClients, eq(accessTokens.clientId, oauthClients.id))
    .where(inArray(accessTokens.clientId, connectedClientIds))
    .orderBy(desc(oauthClients.createdAt));

  const groups = new Map<string, ConnectedOAuthClient>();
  for (const row of rows) {
    mergeOAuthClientRow(groups, row, now);
  }

  return [...groups.values()].sort((a, b) => b.grantedAt.getTime() - a.grantedAt.getTime());
}

/**
 * Ends tokens by expiring them. The rows stay until `cleanupExpiredOAuth`
 * prunes them, and record when the client last had a token.
 */
async function expireTokens(executor: Executor, condition: SQL | undefined): Promise<void> {
  await executor
    .update(accessTokens)
    .set({ expiresAt: new Date(), successorAccessToken: null, successorRefreshToken: null })
    .where(condition);
}

/** Revokes every token and pending code of one OAuth client. The client registration stays. */
export async function revokeOAuthClient(clientId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockClients(tx, eq(oauthClients.id, clientId));
    await expireTokens(tx, eq(accessTokens.clientId, clientId));
    await tx.delete(oauthCodes).where(eq(oauthCodes.clientId, clientId));
  });
}

/** Revokes every OAuth token and pending code of every client — leaves manual `kind='bearer'` tokens untouched. */
export async function revokeAllOAuthClients(): Promise<void> {
  await db.transaction(async (tx) => {
    await lockClients(tx);
    await expireTokens(
      tx,
      and(
        isNotNull(accessTokens.clientId),
        inArray(accessTokens.kind, ['oauth_access', 'oauth_refresh']),
      ),
    );
    await tx.delete(oauthCodes);
  });
}

/** Counts of rows removed by one `cleanupExpiredOAuth` pass. Logged (counts only, never token/client values) by the `oauth-cleanup` worker job. */
export type OAuthCleanupCounts = {
  codes: number;
  tokens: number;
  clients: number;
};

/**
 * Garbage-collects the OAuth tables' never-swept growth sinks (P1 review
 * finding — nothing previously purged expired codes/tokens or orphaned
 * clients, so all three grow forever): expired `oauth_codes`, expired
 * `oauth_access`/`oauth_refresh` rows, and `oauth_clients` left behind with
 * no remaining reference. Scheduled daily by
 * `packages/worker/src/jobs/oauth-cleanup.ts`; also safe to call ad hoc.
 *
 * Runs as three deletes inside one `db.transaction` (a consistent pass — no
 * caller ever observes a state where e.g. tokens are gone but their
 * now-orphaned client hasn't been swept yet), in this order:
 *
 * 1. **Expired codes** — `oauth_codes` rows past `expiresAt`. These are
 *    already dead weight: `consumeAuthCode` deletes on exchange,
 *    so a surviving expired row was abandoned mid-flow and can never be
 *    exchanged again (the `expiresAt` filter there excludes it already).
 * 2. **Expired tokens** — expired OAuth rows that a newer token row of the
 *    same client supersedes, or that are older than the retention period. The
 *    newest row of each client stays for that period to record when the
 *    client last had a token. A rotated refresh row inside its grace window is
 *    not expired, so it stays.
 * 3. **Unused clients** — no token row, no code (see `isUnusedClient`; the FK
 *    cascade would delete live rows, so the guard is explicit), and created
 *    before the retention period. An app that returns within it keeps its id.
 *
 * Returns the count removed from each table (never token/client values) so
 * the caller can log volume without ever logging anything secret.
 */
export async function cleanupExpiredOAuth(): Promise<OAuthCleanupCounts> {
  return db.transaction(async (tx) => {
    const now = new Date();

    const deletedCodes = await tx
      .delete(oauthCodes)
      .where(lt(oauthCodes.expiresAt, now))
      .returning({ code: oauthCodes.code });

    const retainedSince = new Date(now.getTime() - UNUSED_CLIENT_RETENTION_MS);
    const newer = alias(accessTokens, 'newer_token');
    const deletedTokens = await tx
      .delete(accessTokens)
      .where(
        and(
          inArray(accessTokens.kind, ['oauth_access', 'oauth_refresh']),
          lt(accessTokens.expiresAt, now),
          or(
            lt(accessTokens.createdAt, retainedSince),
            exists(
              tx
                .select()
                .from(newer)
                .where(
                  and(
                    eq(newer.clientId, accessTokens.clientId),
                    gt(newer.createdAt, accessTokens.createdAt),
                  ),
                ),
            ),
          ),
        ),
      )
      .returning({ id: accessTokens.id });

    const deletedClients = await tx
      .delete(oauthClients)
      .where(and(isUnusedClient(tx), lt(oauthClients.createdAt, retainedSince)))
      .returning({ id: oauthClients.id });

    return {
      codes: deletedCodes.length,
      tokens: deletedTokens.length,
      clients: deletedClients.length,
    };
  });
}
