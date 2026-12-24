import type * as CoreOps from '@silo/core';
import { postgresReachable } from '@silo/db/test-support/disposable-database';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ErrorEnvelope } from '../app.js';
import { setupPgHarness } from '../test-support/pg-harness.js';

/**
 * HTTP-level integration tests for `POST /api/import` (import method file,
 * U2) — driven via Hono's `app.request(...)` against a real Postgres,
 * mirroring `routes/ingest.test.ts`'s `describeIfPg`/`setupPgHarness`
 * structure exactly (dedup/merge classification is a database behavior mocks
 * can't prove — `docs/rules/testing.md`). Covers the token gate (shared with
 * `/api/ingest` via `checkIngestAuth`), bad-JSON/bad-envelope 400s, and the
 * created/merged/skipped counting contract against `core.importLinks`.
 */
const describeIfPg = postgresReachable() ? describe : describe.skip;

const TEST_TOKEN = 'test-import-token-do-not-use-in-prod';

/** POSTs a raw string `body` (already-serialized, so a deliberately-malformed
 * JSON string can be sent) to `path` on `app`, optionally with an
 * `Authorization` header — mirrors `ingest.test.ts`'s `postJson` but takes
 * the body pre-stringified since the bad-JSON test needs to send a string
 * `JSON.stringify` would never itself produce. */
async function postRaw(
  app: Hono,
  path: string,
  body: string,
  authorization?: string,
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (authorization !== undefined) headers.authorization = authorization;
  return app.request(path, { method: 'POST', headers, body });
}

/** POSTs a JSON-serializable `body` to `path` on `app`. */
async function postJson(
  app: Hono,
  path: string,
  body: unknown,
  authorization?: string,
): Promise<Response> {
  return postRaw(app, path, JSON.stringify(body), authorization);
}

describeIfPg('POST /api/import (integration)', () => {
  const harness = setupPgHarness('silo_api_import_test', async () => {
    const core = (await import('@silo/core')) as typeof CoreOps;
    const { createApp } = await import('../app.js');
    const { pool } = await import('@silo/db');
    return { core, app: createApp(), pool };
  });

  beforeEach(() => {
    process.env.SILO_API_TOKEN = TEST_TOKEN;
  });

  afterEach(() => {
    delete process.env.SILO_API_TOKEN;
  });

  describe('trust gate — untrusted callers rejected', () => {
    it('no Authorization header -> 401 unauthorized, nothing imported', async () => {
      const { app, pool } = harness.mod();
      const before = (await pool.query('select count(*) from links')).rows[0]?.count;
      const res = await postJson(app, '/api/import', {
        version: 1,
        links: [{ url: 'https://example.com/no-auth-import', sourceKind: 'link' }],
      });
      expect(res.status).toBe(401);
      const body = (await res.json()) as ErrorEnvelope;
      expect(body.error).toBe('unauthorized');
      const after = (await pool.query('select count(*) from links')).rows[0]?.count;
      expect(after).toBe(before);
    });

    it('SILO_API_TOKEN unset on the process -> 401 even with a well-formed Bearer header (never falls open)', async () => {
      delete process.env.SILO_API_TOKEN;
      const { app, pool } = harness.mod();
      const before = (await pool.query('select count(*) from links')).rows[0]?.count;
      const res = await postJson(
        app,
        '/api/import',
        { version: 1, links: [] },
        'Bearer anything-at-all',
      );
      expect(res.status).toBe(401);
      const after = (await pool.query('select count(*) from links')).rows[0]?.count;
      expect(after).toBe(before);
    });
  });

  describe('trust gate — DB-backed access tokens (access-tokens slice, U2)', () => {
    it('a valid DB access token authorizes import, even with SILO_API_TOKEN unset (DB token existence IS the opt-in)', async () => {
      delete process.env.SILO_API_TOKEN;
      const { app, core } = harness.mod();
      const created = await core.generateAccessToken('import-test db-token');
      const res = await postJson(
        app,
        '/api/import',
        {
          version: 1,
          links: [{ url: 'https://example.com/import-db-token-no-env', sourceKind: 'link' }],
        },
        `Bearer ${created.token}`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as CoreOps.ImportResult;
      expect(body.created).toBe(1);
    });

    it('a REVOKED DB access token is 401, nothing imported', async () => {
      const { app, pool, core } = harness.mod();
      const created = await core.generateAccessToken('import-test revoked-token');
      const revoked = await core.revokeAccessToken(created.id);
      expect(revoked).toBe(true);

      const before = (await pool.query('select count(*) from links')).rows[0]?.count;
      const res = await postJson(
        app,
        '/api/import',
        {
          version: 1,
          links: [{ url: 'https://example.com/import-db-token-revoked', sourceKind: 'link' }],
        },
        `Bearer ${created.token}`,
      );
      expect(res.status).toBe(401);
      const after = (await pool.query('select count(*) from links')).rows[0]?.count;
      expect(after).toBe(before);
    });
  });

  describe('web app callers', () => {
    const PASSWORD = 'import-cookie-test-password';
    const EMPTY = JSON.stringify({ version: 1, links: [] });
    const JSON_TYPE = { 'content-type': 'application/json' };
    const CSRF = { 'x-silo-csrf': '1' };

    afterEach(() => {
      delete process.env.SILO_APP_PASSWORD;
    });

    function post(app: Hono, headers: Record<string, string>) {
      return app.request('/api/import', {
        method: 'POST',
        headers: { ...JSON_TYPE, ...headers },
        body: EMPTY,
      });
    }

    it('a session cookie with the CSRF header imports; without it -> 403', async () => {
      process.env.SILO_APP_PASSWORD = PASSWORD;
      const { app } = harness.mod();
      const login = await app.request('/api/login', {
        method: 'POST',
        headers: { ...JSON_TYPE, ...CSRF },
        body: JSON.stringify({ password: PASSWORD }),
      });
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
      expect((await post(app, { cookie, ...CSRF })).status).toBe(200);
      expect((await post(app, { cookie })).status).toBe(403);
    });

    it('an open instance imports with the CSRF header; without it -> 401', async () => {
      delete process.env.SILO_API_TOKEN;
      const { app } = harness.mod();
      expect((await post(app, CSRF)).status).toBe(200);
      expect((await post(app, {})).status).toBe(401);
    });
  });

  describe('trusted caller — validation', () => {
    it('correct token, bad JSON body -> 400 validation_error, nothing imported', async () => {
      const { app, pool } = harness.mod();
      const before = (await pool.query('select count(*) from links')).rows[0]?.count;
      const res = await postRaw(app, '/api/import', '{not valid json', `Bearer ${TEST_TOKEN}`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as ErrorEnvelope;
      expect(body.error).toBe('validation_error');
      const after = (await pool.query('select count(*) from links')).rows[0]?.count;
      expect(after).toBe(before);
    });

    it('correct token, version: 2 envelope -> 400 validation_error, nothing imported', async () => {
      const { app, pool } = harness.mod();
      const before = (await pool.query('select count(*) from links')).rows[0]?.count;
      const res = await postJson(
        app,
        '/api/import',
        { version: 2, links: [] },
        `Bearer ${TEST_TOKEN}`,
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as ErrorEnvelope;
      expect(body.error).toBe('validation_error');
      const after = (await pool.query('select count(*) from links')).rows[0]?.count;
      expect(after).toBe(before);
    });

    it.each([
      ['number', '42'],
      ['string', '"hello"'],
      ['null', 'null'],
    ])(
      'correct token, valid JSON but not an object (%s) -> 400 validation_error, not 500 or 200',
      async (_label, jsonBody) => {
        const { app, pool } = harness.mod();
        const before = (await pool.query('select count(*) from links')).rows[0]?.count;
        const res = await postRaw(app, '/api/import', jsonBody, `Bearer ${TEST_TOKEN}`);
        expect(res.status).toBe(400);
        const body = (await res.json()) as ErrorEnvelope;
        expect(body.error).toBe('validation_error');
        const after = (await pool.query('select count(*) from links')).rows[0]?.count;
        expect(after).toBe(before);
      },
    );

    it('correct token, content-length over the size cap -> 413, nothing imported (auth still ran first)', async () => {
      const { app, pool } = harness.mod();
      const before = (await pool.query('select count(*) from links')).rows[0]?.count;
      // Lie about content-length via a raw fetch-style request so the route's
      // manual header check rejects before ever reading the (small) actual
      // body — proves the guard is header-driven, not full-body-read-driven.
      const res = await app.request('/api/import', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${TEST_TOKEN}`,
          'content-length': String(26 * 1024 * 1024),
        },
        body: JSON.stringify({ version: 1, links: [] }),
      });
      expect(res.status).toBe(413);
      const after = (await pool.query('select count(*) from links')).rows[0]?.count;
      expect(after).toBe(before);
    });
  });

  it.each([0, 1])('enforces the 25 MiB import boundary plus %i bytes', async (extra) => {
    const { app } = harness.mod();
    const json = JSON.stringify({ version: 1, links: [] });
    const body = json + ' '.repeat(25 * 1024 * 1024 - json.length + extra);
    const res = await postRaw(app, '/api/import', body, `Bearer ${TEST_TOKEN}`);
    expect(res.status).toBe(extra === 0 ? 200 : 413);
    if (extra === 0) {
      expect(await res.json()).toMatchObject({ version: 1, total: 0, created: 0 });
    } else {
      expect(await res.json()).toEqual({
        error: 'payload_too_large',
        message: 'Import body exceeds 25 MB',
      });
    }
  });

  describe('trusted caller — happy path', () => {
    it('valid version:1 file -> 200 with correct created/merged/skipped counts', async () => {
      const { app, core } = harness.mod();

      // Seed one link that the import payload will re-import (-> merged).
      const seeded = await core.createLink({
        url: 'https://example.com/already-in-store',
        sourceKind: 'link',
      });
      expect(seeded).toBeTruthy();

      const res = await postJson(
        app,
        '/api/import',
        {
          version: 1,
          links: [
            { url: 'https://example.com/already-in-store', sourceKind: 'link' },
            { url: 'https://example.com/brand-new-import', sourceKind: 'link' },
          ],
        },
        `Bearer ${TEST_TOKEN}`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as CoreOps.ImportResult;
      expect(body.version).toBe(1);
      expect(body.total).toBe(2);
      expect(body.created).toBe(1);
      expect(body.merged).toBe(1);
      expect(body.skipped).toEqual([]);
    });
  });
});
