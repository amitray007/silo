import { getCounts, getPurgeWindowDays } from '@silo/core';
import type { Hono } from 'hono';

/**
 * `GET /api/counts`: the sidebar's live and trash counts plus the purge window in effect,
 * e.g. `{ live: 128, trash: 2, purgeWindowDays: 30 }`.
 */
export function registerCountsRoutes(app: Hono): void {
  app.get('/counts', async (c) => {
    const [counts, purgeWindowDays] = await Promise.all([getCounts(), getPurgeWindowDays()]);
    return c.json({ ...counts, purgeWindowDays });
  });
}
