import {
  type AuthCodeCheck,
  exchangeAuthCode,
  getOAuthClient,
  normalizeResourceParam,
  type OAuthCode,
  rotateRefreshToken,
  verifyPkce,
} from '@silo/core';
import type { Context, Hono } from 'hono';

/** Same OAuth-spec error shape as `register.ts`'s `oauthError` — see that
 * module's doc comment for why this surface uses `{error, error_description}`
 * rather than silo's own `ErrorEnvelope`. */
function tokenError(c: Context, error: string, description: string, status: 400 = 400): Response {
  c.header('Cache-Control', 'no-store');
  return c.json({ error, error_description: description }, status);
}

type GrantRejection = { error: string; description: string };

/** Compares a token request with the authorization code it presents. */
function checkAuthCode(
  codeRow: OAuthCode,
  request: { clientId: string; redirectUri: string; codeVerifier: string; resource: string | null },
): AuthCodeCheck<GrantRejection> {
  const refuse = (error: string, description: string): AuthCodeCheck<GrantRejection> => ({
    ok: false,
    rejection: { error, description },
  });

  if (codeRow.clientId !== request.clientId) return refuse('invalid_grant', 'client_id mismatch');

  if (codeRow.redirectUri !== request.redirectUri) {
    return refuse('invalid_grant', 'redirect_uri mismatch');
  }

  if (!verifyPkce(request.codeVerifier, codeRow.codeChallenge, codeRow.codeChallengeMethod)) {
    return refuse('invalid_grant', 'PKCE verification failed');
  }

  if (!request.resource || request.resource !== codeRow.resource) {
    return refuse(
      'invalid_target',
      'Resource parameter missing or does not match the authorization request',
    );
  }

  return { ok: true, resource: request.resource };
}

/** The `authorization_code` grant branch of `POST /oauth/token` — split out
 * from the route handler purely to keep the handler's own cognitive
 * complexity under the project's lint threshold. See the route's own doc
 * comment below for the full behavioral description. */
async function handleAuthorizationCodeGrant(c: Context, form: URLSearchParams): Promise<Response> {
  const code = form.get('code');
  const redirectUri = form.get('redirect_uri');
  const codeVerifier = form.get('code_verifier');
  const clientId = form.get('client_id');
  const resource = normalizeResourceParam(form.get('resource'));

  if (!code || !redirectUri || !codeVerifier || !clientId) {
    return tokenError(
      c,
      'invalid_request',
      'Missing required parameters: code, redirect_uri, code_verifier, client_id',
    );
  }

  const exchanged = await exchangeAuthCode({ code, clientId }, (codeRow) =>
    checkAuthCode(codeRow, { clientId, redirectUri, codeVerifier, resource }),
  );
  if (!exchanged) {
    return tokenError(c, 'invalid_grant', 'Authorization code is invalid or expired');
  }
  if (!exchanged.ok) {
    return tokenError(c, exchanged.rejection.error, exchanged.rejection.description);
  }
  const { tokens } = exchanged;

  c.header('Cache-Control', 'no-store');
  return c.json({
    access_token: tokens.accessToken,
    refresh_token: tokens.refreshToken,
    token_type: 'Bearer',
    expires_in: tokens.accessExpiresIn,
    scope: tokens.scope,
  });
}

/** The `refresh_token` grant branch of `POST /oauth/token` — same
 * complexity-reduction split as `handleAuthorizationCodeGrant`. */
async function handleRefreshTokenGrant(c: Context, form: URLSearchParams): Promise<Response> {
  const refreshToken = form.get('refresh_token');
  const clientId = form.get('client_id');
  const resource = normalizeResourceParam(form.get('resource'));

  if (!refreshToken || !clientId) {
    return tokenError(
      c,
      'invalid_request',
      'Missing required parameters: refresh_token, client_id',
    );
  }

  if (!resource) {
    return tokenError(
      c,
      'invalid_target',
      'Resource parameter missing or does not match the authorization request',
    );
  }

  const rotated = await rotateRefreshToken({ refreshToken, clientId, resource });
  if (!rotated) {
    return tokenError(
      c,
      'invalid_grant',
      'Refresh token is invalid, expired, or client_id mismatch',
    );
  }

  c.header('Cache-Control', 'no-store');
  return c.json({
    access_token: rotated.accessToken,
    refresh_token: rotated.refreshToken,
    token_type: 'Bearer',
    expires_in: rotated.accessExpiresIn,
    scope: rotated.scope,
  });
}

/**
 * `POST /oauth/token` — the OAuth 2.1 token endpoint. Body is
 * `application/x-www-form-urlencoded` per spec (not JSON). Every response
 * (success or error) sets `Cache-Control: no-store` — a token response must
 * never be cached. Registered on the ROOT app in `app.ts`, wrapped in
 * `oauthCorsMiddleware()`.
 *
 * Two grant types, dispatched on the `grant_type` form field:
 *
 * - `authorization_code` (`handleAuthorizationCodeGrant`): `exchangeAuthCode`
 *   consumes the code (single-use — a replayed code fails here), then
 *   `checkAuthCode` verifies `client_id`, `redirect_uri`, the PKCE verifier and
 *   the RFC 8707 `resource` before the tokens are issued.
 * - `refresh_token` (`handleRefreshTokenGrant`): `rotateRefreshToken` does
 *   its own client/expiry/resource verification internally (returns `null`
 *   on ANY failure, OAUTH-INTERFACES.md) -> same response shape.
 *
 * The canonical MCP resource string isn't recomputed here — the resource
 * check is against what was already bound to the code at `/oauth/authorize`
 * time (which itself validated against `canonicalMcpResource(...)` — see
 * `authorize.ts`), so this route only needs to confirm the TOKEN request's
 * `resource` param agrees with what the CODE carries, after the same
 * trailing-slash normalization (`normalizeResourceParam`, shared with
 * `authorize.ts` — review fix SEC-2) stash's route applies.
 */
export function registerOAuthTokenRoutes(app: Hono): void {
  app.post('/oauth/token', async (c) => {
    let form: URLSearchParams;
    try {
      const raw = await c.req.text();
      form = new URLSearchParams(raw);
    } catch {
      return tokenError(c, 'invalid_request', 'Failed to parse request body');
    }

    const grantType = form.get('grant_type');
    const clientId = form.get('client_id');

    // `invalid_client` tells an app to register again; `invalid_grant` does not.
    if (clientId && !(await getOAuthClient(clientId))) {
      return tokenError(c, 'invalid_client', 'Unknown client_id');
    }

    if (grantType === 'authorization_code') {
      return handleAuthorizationCodeGrant(c, form);
    }

    if (grantType === 'refresh_token') {
      return handleRefreshTokenGrant(c, form);
    }

    return tokenError(
      c,
      'unsupported_grant_type',
      `grant_type '${grantType ?? '(missing)'}' is not supported. Use 'authorization_code' or 'refresh_token'.`,
    );
  });
}
