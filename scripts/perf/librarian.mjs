// On Linux with Node 24+, installed checkout dependencies, psql, and loopback pgvector Postgres:
// TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres \
//   node scripts/perf/librarian.mjs /path/to/checkout [samples-per-case=20]
// Use the same machine, dependencies, Postgres instance, and UTC date for each checkout.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [checkoutArg, sampleArg = '20', mode] = process.argv.slice(2);
assert.equal(process.platform, 'linux', 'Run on the Linux benchmark box');
assert(checkoutArg, 'Pass the Silo checkout as the first argument');
const checkout = realpathSync(checkoutArg);
const samples = Number(sampleArg);
assert(Number.isInteger(samples) && samples > 0 && samples <= 200, 'Pass 1 to 200 samples');
const admin = postgresAdminUrl(process.env.TEST_DATABASE_URL);

function postgresAdminUrl(raw) {
  assert(raw && URL.canParse(raw), 'Set TEST_DATABASE_URL to the loopback Postgres admin URL');
  const url = new URL(raw);
  assert(['postgres:', 'postgresql:'].includes(url.protocol), 'Use a postgres:// URL');
  assert(
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname),
    'TEST_DATABASE_URL must point to loopback',
  );
  assert(
    url.pathname === '/postgres' && !raw.includes('?') && !raw.includes('#'),
    'Use the /postgres maintenance database with no query string or fragment',
  );
  return url;
}

function fromCheckout(path) {
  return import(pathToFileURL(join(checkout, path)).href);
}

const linkId = '5c632000-1234-4321-8321-000000000001';
const fakeText = 'Fixture answer from the offline provider.';
const modelId = 'claude-sonnet-4-6';
const apiToken = 'fixture-api-token-only';
const anthropicKey = 'fixture-anthropic-key-only';
const warmupSamples = 3;
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const sha = (raw) => createHash('sha256').update(raw).digest('hex');

function interceptAnthropic(trace) {
  globalThis.fetch = async (input, init) => {
    const { active } = trace;
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    assert.equal(url.origin + url.pathname, 'https://api.anthropic.com/v1/messages');
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init.headers).get('x-api-key'), anthropicKey);
    assert(active && !active.wire, 'Expected one streaming call per measured turn');
    active.providerMs = performance.now() - active.start;
    active.beforeProvider = active.sql.length;
    active.wire = String(init.body);
    assert.equal(JSON.parse(active.wire).stream, true);
    return fakeAnthropicStream();
  };
}

async function benchmark() {
  const trace = { active: undefined, toolActionCount: 0 };
  interceptAnthropic(trace);
  const requireDb = createRequire(join(checkout, 'packages/db/package.json'));
  const { Pool, Client } = requireDb('pg');
  const { drizzle } = requireDb('drizzle-orm/node-postgres');
  const { createDisposableDatabase } = await fromCheckout(
    'packages/db/src/test-support/disposable-database.ts',
  );
  const disposable = createDisposableDatabase('silo_chat_bench');
  process.env.DATABASE_URL = disposable.url;
  let dbPool;
  let mcp;
  let worker;
  try {
    const { runMigrations } = await fromCheckout('packages/db/src/migrate.ts');
    const migrationPool = new Pool({ connectionString: disposable.url });
    await runMigrations(
      drizzle(migrationPool),
      migrationPool,
      join(checkout, 'packages/db/drizzle'),
    );
    const { db, pool, links, aiProviders } = await fromCheckout('packages/db/src/index.ts');
    dbPool = pool;
    recordQueries(Client, () => trace.active);
    const core = await fromCheckout('packages/core/src/index.ts');
    const { createApp } = await fromCheckout('packages/api/src/index.ts');
    const { registerLibrarian } = await fromCheckout('packages/worker/src/ai/librarian/index.ts');
    const { registerLibrarianTools } = await fromCheckout('packages/app/src/librarian-tools.ts');
    const app = createApp();
    worker = registerLibrarian();
    mcp = await registerLibrarianTools();
    mcp.source.call = () => {
      trace.toolActionCount++;
      throw new Error('Tool execution is disabled in the benchmark');
    };

    await seedFixture(db, links, aiProviders, core);
    const cases = [];
    for (const historyTurns of [4, 60]) {
      cases.push(await measureHistory(app, core, trace, historyTurns));
    }
    return {
      checkout,
      head: execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: checkout,
        encoding: 'utf8',
      }).trim(),
      samplesPerCase: samples,
      toolActionCount: trace.toolActionCount,
      cases,
    };
  } finally {
    try {
      worker?.close();
      await mcp?.close();
    } finally {
      try {
        await dbPool?.end();
      } finally {
        disposable.drop();
      }
    }
  }
}

async function seedFixture(db, links, aiProviders, core) {
  await db.insert(links).values({
    id: linkId,
    url: 'https://example.invalid/reading',
    canonicalUrl: 'https://example.invalid/reading',
    title: 'Fixture article',
    siteName: 'Fixture site',
    sourceKind: 'link',
  });
  await core.saveAiProviderKey('anthropic', anthropicKey);
  await db.update(aiProviders).set({
    models: [
      {
        id: modelId,
        label: 'Benchmark model',
        contextWindow: 100000,
        structuredOutput: 'unknown',
        reasoning: { type: 'anthropic' },
      },
    ],
    modelsFetchedAt: new Date(),
  });
  await core.setSetting('ai', {
    enabled: true,
    features: {
      librarian: { enabled: true, model: { provider: 'anthropic', id: modelId } },
      'x-post-title': { enabled: false, model: null },
    },
  });
}

async function measureHistory(app, core, trace, historyTurns) {
  const runs = [];
  for (let i = -warmupSamples; i < samples; i++) {
    const chat = await core.createChat({ linkId });
    assert(chat);
    const history = fixtureHistory(historyTurns);
    await core.saveChatMessages(chat.id, history);
    const first = await measureTurn(app, core, trace, chat.id, history, 1);
    const second = await measureTurn(app, core, trace, chat.id, history, 2);
    assert.equal(trace.toolActionCount, 0);
    assert.equal(first.markedPrefixHash, second.replayedPrefixHash(first.markedBlocks));
    assert.equal(first.toolsHash, second.toolsHash);
    if (i >= 0) runs.push([first, second]);
    await core.deleteChat(chat.id);
  }
  return {
    seededMessages: historyTurns * 2,
    turns: [0, 1].map((offset) => summarize(runs.map((run) => run[offset]))),
  };
}

async function measureTurn(app, core, trace, chatId, history, turn) {
  const message = user(`request-${turn}`, `Follow up ${turn}`, {
    action: 'explain',
    quote: `Selected passage ${turn}`,
    paragraph: turn,
  });
  const body = JSON.stringify({ message });
  const record = { start: performance.now(), sql: [] };
  trace.active = record;
  const response = await app.request(`/api/librarian/chats/${chatId}/messages`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiToken}`,
      'content-type': 'application/json',
    },
    body,
  });
  const sse = await response.text();
  const totalMs = performance.now() - record.start;
  trace.active = undefined;
  assertAnswer(response.status, sse);
  assert(record.wire && record.beforeProvider > 0, 'Expected provider wire and SQL before fetch');
  const saved = await core.getChat(chatId);
  assert.deepEqual(saved.messages.slice(0, history.length), history);
  assert.equal(saved.messages.length, history.length + turn * 2);
  assert.equal(saved.messages.at(-1)?.metadata?.finalAnswer, true);
  return {
    providerMs: record.providerMs,
    totalMs,
    beforeProvider: sqlMetrics(record.sql.slice(0, record.beforeProvider)),
    afterProvider: sqlMetrics(record.sql.slice(record.beforeProvider)),
    ...promptMetrics(record.wire),
  };
}

function assertAnswer(status, sse) {
  assert.equal(status, 200, sse);
  const events = sse
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(6)));
  assert(!events.some(({ type }) => type === 'error'), sse);
  assert.equal(
    events
      .filter(({ type }) => type === 'text-delta')
      .map(({ delta }) => delta)
      .join(''),
    fakeText,
  );
}

function fakeAnthropicStream() {
  const chunks = [
    {
      type: 'message_start',
      message: {
        id: 'fixture-reply',
        model: modelId,
        role: 'assistant',
        content: [],
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: fakeText } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return new Response(
    chunks.map((chunk) => `event: ${chunk.type}\ndata: ${JSON.stringify(chunk)}\n\n`).join(''),
    {
      headers: { 'content-type': 'text/event-stream' },
    },
  );
}

function user(id, text, metadata = {}) {
  return { id, role: 'user', parts: [{ type: 'text', text }], metadata };
}

function fixtureHistory(turns) {
  return Array.from({ length: turns }, (_, i) => [
    user(`user-${i}`, `Question ${i}: how do the notes apply here?`),
    {
      id: `answer-${i}`,
      role: 'assistant',
      metadata: { finalAnswer: true },
      parts: [
        ...(i % 4 === 2
          ? [
              {
                type: 'tool-get_link',
                toolCallId: `tool-${i}`,
                state: 'output-available',
                input: { id: linkId },
                output: `Fixture passage ${i}: ${'Article notes with examples and citations. '.repeat(400)}`,
              },
            ]
          : []),
        { type: 'text', text: `Earlier answer ${i}: ${'See the examples. '.repeat(20)}` },
      ],
    },
  ]).flat();
}

function recordQueries(Client, current) {
  const query = Client.prototype.query;
  Client.prototype.query = function (...args) {
    const record = current();
    if (!record) return query.apply(this, args);
    const [config] = args;
    const entry = {
      text: typeof config === 'string' ? config : config.text,
      params: config.values ?? (Array.isArray(args[1]) ? args[1] : []),
      rows: [],
    };
    record.sql.push(entry);
    const observe = (result) => {
      entry.rows = result?.rows ?? [];
      return result;
    };
    const callback = args.at(-1);
    if (typeof callback === 'function') {
      args[args.length - 1] = (error, result) => callback(error, observe(result));
      return query.apply(this, args);
    }
    return query.apply(this, args).then(observe);
  };
}

function sqlMetrics(queries) {
  return {
    statements: queries.length,
    messageUpserts: queries.filter(({ text }) => /^insert into "librarian_messages"/i.test(text))
      .length,
    paramsJsonBytes: queries.reduce((sum, { params }) => sum + bytes(params), 0),
    rowsJsonBytes: queries.reduce((sum, { rows }) => sum + (rows.length ? bytes(rows) : 0), 0),
  };
}

function promptMetrics(wire) {
  const { system, messages, tools, cache_control: cacheControl } = JSON.parse(wire);
  const blocks = messages.flatMap(({ role, content }) =>
    content.map(({ cache_control: mark, ...block }) => ({ role, mark, block })),
  );
  const contextIndex = blocks.findLastIndex(
    ({ block }) => block.type === 'text' && block.text.startsWith('Request context (data):\n'),
  );
  assert(contextIndex > 0 && tools.length > 0);
  const markedBlocks = blocks.findLastIndex(({ mark }, i) => mark && i < contextIndex) + 1;
  assert(markedBlocks > 0, 'No cache breakpoint before the dynamic request context');
  const replayedPrefixHash = (count) =>
    sha(
      JSON.stringify([
        tools,
        system,
        blocks.slice(0, count).map(({ role, block }) => ({ role, block })),
      ]),
    );
  return {
    wireSha256: sha(wire),
    wireBytes: Buffer.byteLength(wire),
    promptJsonBytes: bytes([system, messages, tools]),
    promptCharsDiv4: Math.ceil(JSON.stringify([system, messages, tools]).length / 4),
    toolsCount: tools.length,
    toolsJsonBytes: bytes(tools),
    toolsHash: sha(JSON.stringify(tools)),
    cacheControl: cacheControl ?? null,
    markedBlocks,
    markedPrefixHash: replayedPrefixHash(markedBlocks),
    replayedPrefixHash,
  };
}

function summarizeSql(samples) {
  const { statements, messageUpserts } = samples[0];
  for (const sample of samples) {
    assert.equal(sample.statements, statements);
    assert.equal(sample.messageUpserts, messageUpserts);
  }
  // IDs and runtime metadata can vary in length. Report the median and range of the observed bytes.
  const bytes = (key) => samples.map((sample) => sample[key]).sort((a, b) => a - b);
  const params = bytes('paramsJsonBytes');
  const rows = bytes('rowsJsonBytes');
  const index = Math.floor((samples.length - 1) / 2);
  return {
    statements,
    messageUpserts,
    paramsJsonBytes: params[index],
    rowsJsonBytes: rows[index],
    paramsJsonBytesRange: [params[0], params.at(-1)],
    rowsJsonBytesRange: [rows[0], rows.at(-1)],
  };
}

function summarize(runs) {
  const first = runs[0];
  const percentile = (key, fraction) =>
    runs.map((run) => run[key]).sort((a, b) => a - b)[Math.ceil(runs.length * fraction) - 1];
  for (const run of runs) {
    assert.equal(run.wireSha256, first.wireSha256, 'Provider body changed across identical trials');
  }
  const { providerMs, totalMs, replayedPrefixHash, beforeProvider, afterProvider, ...metrics } =
    first;
  return {
    providerMsP50: percentile('providerMs', 0.5),
    providerMsP95: percentile('providerMs', 0.95),
    totalMsP50: percentile('totalMs', 0.5),
    totalMsP95: percentile('totalMs', 0.95),
    ...metrics,
    beforeProvider: summarizeSql(runs.map((run) => run.beforeProvider)),
    afterProvider: summarizeSql(runs.map((run) => run.afterProvider)),
  };
}

if (mode === 'worker') {
  console.log(JSON.stringify(await benchmark(), null, 2));
} else {
  const loader = join(checkout, 'packages/app/node_modules/tsx/dist/loader.mjs');
  const result = spawnSync(
    process.execPath,
    ['--import', loader, fileURLToPath(import.meta.url), checkout, String(samples), 'worker'],
    {
      cwd: checkout,
      env: {
        PATH: process.env.PATH,
        TEST_DATABASE_URL: admin.href,
        SILO_SECRET_KEY: Buffer.alloc(32, 21).toString('base64'),
        SILO_API_TOKEN: apiToken,
        TZ: 'UTC',
      },
      stdio: 'inherit',
    },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
