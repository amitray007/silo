// Seed a loopback silo_perf_* database with bench.mjs from the newest checkout first.
// SILO_MCP_BENCH_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/silo_perf_bench \
//   /path/to/checkout/packages/app/node_modules/.bin/tsx scripts/perf/mcp-discovery.mjs \
//   /path/to/checkout [repetitions=100]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { TAGS, TERMS } from './fixtures.mjs';
import { assertDisposableUrl } from './safety.mjs';

const [checkout, rawReps = '100'] = process.argv.slice(2);
const reps = Number(rawReps);
assert(checkout, 'Pass the Silo checkout as the first argument');
assert(Number.isSafeInteger(reps) && reps > 0, 'Pass a positive number of repetitions');
const root = realpathSync(checkout);
const load = (path) => import(pathToFileURL(join(root, path)).href);
// biome-ignore lint/suspicious/noUndeclaredEnvVars: This script runs outside Turbo.
const databaseUrl = process.env.SILO_MCP_BENCH_DATABASE_URL;
assert(databaseUrl, 'Set SILO_MCP_BENCH_DATABASE_URL to the seeded loopback database URL');
const database = assertDisposableUrl(databaseUrl);
process.env.DATABASE_URL = databaseUrl;

let counters;

function recordQueries(pool) {
  pool.on('connect', (client) => {
    const query = client.query;
    client.query = function (...args) {
      if (counters) countQuery(...args);
      return query.apply(this, args);
    };
  });
}

function countQuery(config, params) {
  counters.sql += 1;
  const sql = typeof config === 'string' ? config : config.text;
  if (!sql?.includes('"settings"')) return;
  const values = Array.isArray(params) ? params : config.values;
  if (values?.[0] === 'linkCleaning') counters.linkCleaning += 1;
  if (values?.[0] === 'mcpAccess') counters.mcpAccess += 1;
}

const controlUrl = 'https://example.test/page?id=1&utm_source=fixture';
const warmupReps = 10;
const cases = [
  {
    name: 'list_tagged',
    tool: 'list_links',
    input: { tag: TAGS.rare, limit: 1 },
    check: (result) =>
      result.links.length > 0 && result.links.every(({ url }) => !url.includes('?')),
  },
  {
    name: 'search_rare',
    tool: 'search_links',
    input: { query: TERMS.rare },
    check: (result) =>
      result.results.length > 0 && result.results.every(({ url }) => !url.includes('?')),
  },
  {
    name: 'search_count',
    tool: 'search_links',
    input: { query: TERMS.rare, count_only: true },
    check: (result) => result.total > 0 && result.results === undefined,
  },
  {
    name: 'search_empty',
    tool: 'search_links',
    input: { query: TERMS.none },
    check: (result) => result.count === 0 && result.results.length === 0,
  },
  {
    name: 'clean_url_control',
    tool: 'clean_url',
    input: { url: controlUrl },
    check: (result) => result.originalUrl === controlUrl && Array.isArray(result.removed),
  },
];

function hash(text) {
  return createHash('sha256').update(text).digest('hex');
}

function percentile(sorted, share) {
  return Number(sorted[Math.ceil(sorted.length * share) - 1].toFixed(3));
}

async function measure(url, headers, { name, tool, input, check }) {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: tool, arguments: input },
  });
  async function request() {
    const start = performance.now();
    const response = await fetch(url, { method: 'POST', headers, body });
    const wire = await response.text();
    const duration = performance.now() - start;
    assert.equal(response.status, 200, name);
    return { duration, wire, contentType: response.headers.get('content-type') };
  }
  let warm;
  for (let i = 0; i < warmupReps; i++) warm = await request();
  const event = warm.wire.split('\n').find((line) => line.startsWith('data:'));
  const rpc = JSON.parse(event ? event.slice(5) : warm.wire);
  assert(!rpc.error && !rpc.result.isError && check(rpc.result.structuredContent), name);
  const wireHash = hash(warm.wire);
  const durations = [];
  counters = { sql: 0, linkCleaning: 0, mcpAccess: 0 };
  for (let i = 0; i < reps; i++) {
    const { duration, wire, contentType } = await request();
    assert.equal(contentType, warm.contentType, name);
    assert.equal(hash(wire), wireHash, name);
    durations.push(duration);
  }
  if (tool === 'clean_url') assert.equal(counters.linkCleaning, reps, 'settings counter control');
  durations.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      name,
      reps,
      p50Ms: percentile(durations, 0.5),
      p95Ms: percentile(durations, 0.95),
      bytes: Buffer.byteLength(warm.wire),
      wireHash,
      contentType: warm.contentType,
      ...counters,
    }),
  );
  counters = undefined;
}

async function benchmark() {
  const { pool } = await load('packages/db/src/client.ts');
  const token = 'silo-perf-scratch-token';
  let server;
  try {
    const { startMcpHttpServer } = await load('packages/app/src/mcp-http.ts');
    recordQueries(pool);
    const { rows } = await pool.query('select current_database() as name');
    assert.equal(rows[0].name, database.name);
    server = startMcpHttpServer({ host: '127.0.0.1', port: 0, token });
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/mcp`;
    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    for (const testCase of cases) await measure(url, headers, testCase);
  } finally {
    try {
      if (server) {
        await new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections();
        });
      }
    } finally {
      await pool.end();
    }
  }
}

await benchmark();
