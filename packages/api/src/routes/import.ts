import { InvalidImportError, importLinks } from '@silo/core';
import type { Hono } from 'hono';

/**
 * Ceiling on the import request body size, in bytes. 25MB sits well above
 * any realistic personal-library export (see `core.MAX_IMPORT_LINKS`'s doc
 * comment for the matching link-count ceiling) while still bounding how much
 * an authenticated-but-hostile — or just fat-fingered — upload can force
 * this single-user server to buffer into memory before `core.importLinks`
 * even gets to validate the envelope.
 */
const MAX_IMPORT_BODY_BYTES = 25 * 1024 * 1024;

/**
 * `POST /api/import` — restores a silo `version: 1` JSON export (produced by
 * `GET /api/export`) back into the store, over `core.importLinks` (import
 * method file, U2). Success returns the `ImportResult` summary
 * (`{version, total, created, merged, skipped}`) as the response body.
 *
 * Auth is `importAuth` (`ingest-auth.ts`), mounted in `app.ts`: a signed-in
 * web session, a bearer token, or, on an open instance, the CSRF header.
 *
 * The app-level bodyLimit enforces the 25 MiB cap on the stream before
 * JSON parsing, including requests without Content-Length. The header check
 * below remains a fast rejection after authentication.
 *
 * Body parsing is manual (`c.req.json().catch(...)`) rather than Hono's
 * usual "let a thrown `SyntaxError` fall to `onError`" — `core.importLinks`
 * takes `unknown` and does its OWN Zod validation of the parsed envelope
 * (`InvalidImportError` on a bad shape), so this route needs to distinguish
 * "not valid JSON at all" (400 here, before ever calling core) from
 * "valid JSON, invalid envelope" (400 via the `InvalidImportError` catch
 * below) — both land on `400 validation_error`, just via two different
 * paths, mirroring how `core.importLinks`'s own doc comment splits envelope-
 * level failure from per-link failure.
 */
export function registerImportRoutes(app: Hono): void {
  app.post('/import', async (c) => {
    // Size guard runs AFTER auth, BEFORE any body read — see doc comment above.
    const contentLength = Number(c.req.header('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_IMPORT_BODY_BYTES) {
      return c.json(
        { error: 'payload_too_large', message: 'Import body exceeds the maximum allowed size.' },
        413,
      );
    }

    const payload = await c.req.json().catch(() => null);
    if (payload === null) {
      return c.json({ error: 'validation_error', message: 'Request body is not valid JSON.' }, 400);
    }

    try {
      const result = await importLinks(payload);
      return c.json(result);
    } catch (error) {
      if (error instanceof InvalidImportError) {
        return c.json({ error: 'validation_error', message: error.message }, 400);
      }
      throw error;
    }
  });
}
