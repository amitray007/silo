#!/usr/bin/env node
// Same-database A/B benchmark across 2-3 Silo checkouts. See HELP below.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, cpus, tmpdir, totalmem } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import publicPages from './public-pages.json' with { type: 'json' };
import { adminUrl, assertDisposableUrl } from './safety.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CHILD = join(HERE, 'child.mjs');
const MIN_ROUNDS = 5;
const NOISE_FLOOR = 0.05;
const ABSOLUTE_FLOOR_MS = 0.3;

const HELP = `Silo perf harness: identical synthetic library, same database, 2-3 checkouts.

Prerequisites
  - Node >= 24; pnpm install done in EVERY checkout (the harness runs <checkout>/packages/app's tsx).
  - A disposable Postgres (pgvector) on loopback and a database named silo_perf_<suffix>.
    The database URL comes only from --database-url; the environment's DATABASE_URL is never read.

Seed once (uses the checkout with the NEWEST migrations; all sides then share that schema):
  node scripts/perf/bench.mjs seed --checkout <path> --database-url <url> [--rows 16000] [--create]
  Refuses a database whose library (links, tags, feeds) is not empty. --create makes the database.

Run (the same harness file drives every side; label=path, first is the baseline):
  node scripts/perf/bench.mjs run --database-url <url> \\
    --checkout main=<path> --checkout previous=<path> --checkout optimized=<path> \\
    [--rounds 5] [--reps 3] [--only <regex>] [--out <file.json>]

Pass --public-pages <directory> to measure only the pinned offline HTML in public-pages.json.

Paired Librarian and MCP discovery benchmarks (two checkouts, first is the baseline):
  node scripts/perf/bench.mjs librarian --database-url <url> \\
    --checkout before=<path> --checkout after=<path> [--rounds 6] [--reps 5] [--out <file.json>]
  node scripts/perf/bench.mjs mcp-discovery --database-url <url> \\
    --checkout before=<path> --checkout after=<path> [--rounds 6] [--reps 40] [--out <file.json>]
  Both use the seeded fixture and check output hashes from warm-up through the last round.
  Librarian needs Linux and psql to create and drop a fresh database for each pass.

What it does
  1. Verifies the database (name, loopback, seeded fingerprint, applied migrations) before and after.
  2. One warm-up pass per side, then --rounds (>= ${MIN_ROUNDS}) passes with the side order rotated each round.
     Each pass is a fresh process; per workload it runs once unmeasured, then --reps timed runs.
  3. Fails (exit 3) if any workload's output hash differs between sides, rounds or repetitions.
     Hashed: status, content type and full body. Only bySource map key order is normalized.
  4. Reports median and range per workload, paired per-round ratios, a conservative verdict, and
     a fixed weighted mix (see weights in workloads.mjs). Controls show machine drift.
Verdict rule: faster/slower only if the paired ratio moves the same way in every round, by more
than max(${NOISE_FLOOR * 100}%, the larger side's round-to-round spread), and by at least ${ABSOLUTE_FLOOR_MS} ms.
Otherwise "within noise". Raw numbers go to the report and the --out JSON.
Workloads: API app routes (in-process requests), MCP over loopback HTTP (initialize, tools/list,
tools/call), Reader extraction offline (reader-worker extractPage on synthetic pages).`;

const { positionals, values: opts } = parseArgs({
  allowPositionals: true,
  options: {
    checkout: { type: 'string', multiple: true, default: [] },
    'database-url': { type: 'string' },
    rows: { type: 'string', default: '16000' },
    rounds: { type: 'string' },
    reps: { type: 'string' },
    only: { type: 'string' },
    'public-pages': { type: 'string' },
    out: { type: 'string' },
    create: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});

function fail(message, code = 1) {
  console.error(`error: ${message}`);
  process.exit(code);
}

function parseCheckouts(values) {
  const checkouts = values.map((value) => {
    const [alias, path] = value.includes('=') ? value.split(/=(.*)/s) : [undefined, value];
    if (!existsSync(path)) fail(`checkout not found: ${path}`);
    const root = realpathSync(resolve(path));
    const label = alias ?? basename(root);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(label) || Object.hasOwn(Object.prototype, label))
      fail(`invalid checkout label: ${label}`);
    const tsx = join(root, 'packages/app/node_modules/.bin/tsx');
    if (!existsSync(tsx)) fail(`${root}: no packages/app/node_modules/.bin/tsx (run pnpm install)`);
    return { label, root, tsx };
  });
  if (new Set(checkouts.map((c) => c.label)).size !== checkouts.length)
    fail('labels must be unique');
  if (new Set(checkouts.map((c) => c.root)).size !== checkouts.length)
    fail('checkouts must differ');
  return checkouts;
}

function databaseUrl() {
  const url = opts['database-url'];
  if (!url) fail('pass --database-url');
  try {
    assertDisposableUrl(url);
  } catch (error) {
    fail(error.message);
  }
  return url;
}

// A small allowlist: no inherited SILO_* secrets, tokens or live DATABASE_URL reach a child.
function childEnv(databaseEnv) {
  const keep = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'];
  const env = Object.fromEntries(
    keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]),
  );
  return { ...env, ...databaseEnv, TZ: 'UTC' };
}

function runChild(checkout, mode, flags, { url, dir, inherit = false }) {
  const result = join(dir, `${mode}-${checkout.label}-${Date.now()}.json`);
  const run = spawnSync(
    checkout.tsx,
    [CHILD, mode, '--checkout', checkout.root, '--result', result, ...flags],
    {
      cwd: join(checkout.root, 'packages/app'),
      env: childEnv({ DATABASE_URL: url }),
      stdio: inherit ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      maxBuffer: 512 * 1024 * 1024,
    },
  );
  checkChild(run, mode, checkout);
  return JSON.parse(readFileSync(result, 'utf8'));
}

function checkChild(run, mode, checkout) {
  if (run.status === 0) return;
  const tail = `${run.stdout ?? ''}\n${run.stderr ?? ''}`.trim().split('\n').slice(-40).join('\n');
  fail(
    `${mode} failed for ${checkout.label} (${run.error?.message ?? `exit ${run.status}`})\n${tail}`,
  );
}

function temporaryDirectory() {
  const dir = mkdtempSync(join(tmpdir(), 'silo-perf-'));
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedCommand() {
  const url = databaseUrl();
  const [checkout] = parseCheckouts(opts.checkout);
  if (opts.checkout.length !== 1) fail('seed needs one --checkout <path>');
  const context = {
    url,
    dir: temporaryDirectory(),
    inherit: true,
  };
  runChild(checkout, 'migrate', opts.create ? ['--create'] : [], context);
  const manifest = runChild(checkout, 'seed', ['--rows', opts.rows], context);
  console.log(
    `seeded ${manifest.rows} links; fingerprint ${digest([JSON.stringify(manifest.fingerprint)])}`,
  );
}

const digest = (parts) =>
  createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16);
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const spread = (values) => (Math.max(...values) - Math.min(...values)) / median(values);

function journalLength(root) {
  const journal = join(root, 'packages/db/drizzle/meta/_journal.json');
  return JSON.parse(readFileSync(journal, 'utf8')).entries.length;
}

function verifyDatabase(checkouts, context) {
  const state = runChild(checkouts[0], 'verify', [], context);
  const notes = [];
  if (!isDeepStrictEqual(state.fingerprint, state.manifest.fingerprint)) {
    fail('database content differs from the seeded fingerprint (reseed a fresh database)');
  }
  for (const checkout of checkouts) {
    const journal = journalLength(checkout.root);
    if (journal > state.migrationsApplied) {
      fail(`${checkout.label} has ${journal} migrations, database has ${state.migrationsApplied}`);
    }
    if (journal < state.migrationsApplied)
      notes.push(
        `${checkout.label}: ${journal} of ${state.migrationsApplied} migrations (shared newer schema)`,
      );
  }
  return { state, notes };
}

function describe(checkout, { fullHead = false } = {}) {
  const git = (...args) =>
    spawnSync('git', ['-C', checkout.root, ...args], { encoding: 'utf8' }).stdout?.trim();
  const dirty = git('status', '--porcelain') ? '+dirty' : '';
  return {
    label: checkout.label,
    path: checkout.root,
    head: `${git('rev-parse', ...(fullHead ? [] : ['--short']), 'HEAD')}${dirty}`,
  };
}

function recordHashes(reference, label, workloads, where) {
  const problems = [];
  if (reference.size > 0 && reference.size !== workloads.length) {
    problems.push(`${label} ${where}: ${workloads.length} workloads, expected ${reference.size}`);
  }
  for (const { id, hash } of workloads) {
    const known = reference.get(id);
    if (!known) reference.set(id, { hash, label });
    else if (known.hash !== hash) {
      problems.push(
        `${id}: ${label} (${where}) ${hash.slice(0, 12)} != ${known.label} ${known.hash.slice(0, 12)}`,
      );
    }
  }
  if (problems.length > 0)
    fail(`outputs differ, timings are not comparable:\n  ${problems.join('\n  ')}`, 3);
}

function runPlan(checkouts, rounds, step) {
  step('warm-up', checkouts);
  for (let round = 0; round < rounds; round++) {
    const rotated = checkouts.map((_, i) => checkouts[(i + round) % checkouts.length]);
    step(`round ${round + 1}/${rounds}`, rotated, round);
  }
}

function recordSamples(samples, label, workloads) {
  for (const { id, reps } of workloads) {
    const entry = samples[label][id] ?? { medians: [], reps: [] };
    samples[label][id] = entry;
    entry.medians.push(median(reps));
    entry.reps.push(reps);
  }
}

function collectSamples(checkouts, context, flags, rounds) {
  const reference = new Map();
  const samples = Object.fromEntries(checkouts.map((c) => [c.label, {}]));
  let info;
  runPlan(checkouts, rounds, (where, order, round) => {
    for (const checkout of order) {
      const { workloads } = runChild(checkout, 'bench', flags, context);
      if (workloads.length === 0) fail('no workloads matched --only');
      recordHashes(reference, checkout.label, workloads, where);
      info ??= workloads.map(({ id, group, weight }) => ({ id, group, weight }));
      if (round !== undefined) recordSamples(samples, checkout.label, workloads);
    }
    console.log(`${where} done`);
  });
  const hashes = Object.fromEntries([...reference].map(([id, v]) => [id, v.hash]));
  return { samples, info, hashes };
}

/** Conservative comparison of paired per-round values. */
function compare(base, other) {
  const ratios = other.map((value, i) => value / base[i]);
  const ratio = median(ratios);
  const noise = Math.max(spread(base), spread(other));
  const effect = 1 - ratio;
  const consistent = ratios.every((r) => r < 1) || ratios.every((r) => r > 1);
  const big = Math.abs(effect) > Math.max(NOISE_FLOOR, noise);
  const absolute = Math.abs(median(other) - median(base)) >= ABSOLUTE_FLOOR_MS;
  let verdict = 'within noise';
  if (big && consistent && absolute) verdict = effect > 0 ? 'FASTER' : 'SLOWER';
  else if (big && absolute) verdict = 'unclear (not consistent every round)';
  return { ratio, ratioMin: Math.min(...ratios), ratioMax: Math.max(...ratios), noise, verdict };
}

function mixValues(samples, label, entries) {
  const rounds = samples[label][entries[0].id].medians.length;
  return Array.from({ length: rounds }, (_, r) =>
    entries.reduce((sum, { id, weight }) => sum + weight * samples[label][id].medians[r], 0),
  );
}

const fmt = (n) => (n < 10 ? n.toFixed(2) : n < 100 ? n.toFixed(1) : n.toFixed(0));
const range = (values) => `${fmt(Math.min(...values))}-${fmt(Math.max(...values))}`;

function rowFor(labels, series, name) {
  const base = series[labels[0]];
  const cells = labels.map((label) => `${fmt(median(series[label]))} (${range(series[label])})`);
  const verdicts = labels.slice(1).map((label) => {
    const result = compare(base, series[label]);
    return { label, ...result };
  });
  return { name, cells, verdicts };
}

function printTable(labels, rows) {
  const nameWidth = Math.max(...rows.map((r) => r.name.length), 8);
  const header = ['workload'.padEnd(nameWidth), ...labels.map((l) => `${l} ms (range)`.padEnd(22))];
  console.log(`${header.join('  ')}  vs ${labels[0]}`);
  for (const row of rows) {
    const cells = row.cells.map((c) => c.padEnd(22));
    const vs = row.verdicts
      .map(
        (v) =>
          `${v.label} x${v.ratio.toFixed(2)} [${v.ratioMin.toFixed(2)}-${v.ratioMax.toFixed(2)}] ${v.verdict} (noise ${(v.noise * 100).toFixed(0)}%)`,
      )
      .join(' | ');
    console.log(`${row.name.padEnd(nameWidth)}  ${cells.join('  ')}  ${vs}`);
  }
}

function seriesOf(samples, labels, id) {
  return Object.fromEntries(labels.map((label) => [label, samples[label][id].medians]));
}

function buildRows(labels, samples, info) {
  const byKind = (predicate) => info.filter(predicate);
  const serve = byKind((w) => !['control', 'reader'].includes(w.group));
  const mixes = [
    ['MIX serve (api+mcp, weighted)', serve],
    ['MIX reader (weighted)', byKind((w) => w.group === 'reader')],
    ['MIX all non-control', byKind((w) => w.group !== 'control')],
  ].filter(([, entries]) => entries.length > 0);
  return {
    controls: byKind((w) => w.group === 'control').map((w) =>
      rowFor(labels, seriesOf(samples, labels, w.id), w.id),
    ),
    workloads: byKind((w) => w.group !== 'control').map((w) =>
      rowFor(labels, seriesOf(samples, labels, w.id), w.id),
    ),
    mixes: mixes.map(([name, entries]) =>
      rowFor(
        labels,
        Object.fromEntries(labels.map((l) => [l, mixValues(samples, l, entries)])),
        name,
      ),
    ),
  };
}

function printRaw(labels, samples, info) {
  console.log('\nRaw per-round medians (ms), then per-round repetitions:');
  for (const { id } of info) {
    for (const label of labels) {
      const { medians, reps } = samples[label][id];
      console.log(
        `${id} ${label}: ${medians.map(fmt).join(' ')} | ${reps.map((r) => r.map(fmt).join('/')).join(' ')}`,
      );
    }
  }
}

function printReport(labels, collected, rounds) {
  const rows = buildRows(labels, collected.samples, collected.info);
  for (const [heading, entries] of [
    ['Controls (expected unchanged; movement means machine drift)', rows.controls],
    ['Workloads', rows.workloads],
    ['Fixed mixes (sum of weight x per-round median)', rows.mixes],
  ]) {
    if (entries.length === 0) continue;
    console.log(`\n${heading}:`);
    printTable(labels, entries);
  }
  const drift = rows.controls.some((r) => r.verdicts.some((v) => v.verdict !== 'within noise'));
  if (drift)
    console.log('\nWARNING: a control moved; discount verdicts and rerun on a quiet machine.');
  console.log(
    `\nOutputs identical across ${labels.length} sides, ${rounds} rounds: digest ${digest(Object.values(collected.hashes))}`,
  );
  printRaw(labels, collected.samples, collected.info);
  return rows;
}

function writeResults(path, payload) {
  const target = resolve(
    path ?? join(HERE, 'results', `${new Date().toISOString().replace(/[:.]/g, '-')}.json`),
  );
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(payload, null, 2));
  console.log(`\nresults: ${target}`);
}

function runtime() {
  return {
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    cpu: cpus()[0]?.model,
    availableCpus: availableParallelism(),
    memoryBytes: totalmem(),
  };
}

function runCounts(defaultRounds, defaultReps) {
  const rounds = Number(opts.rounds ?? defaultRounds);
  if (!Number.isSafeInteger(rounds) || rounds < MIN_ROUNDS)
    fail(`--rounds must be an integer >= ${MIN_ROUNDS}`);
  const reps = Number(opts.reps ?? defaultReps);
  if (!Number.isSafeInteger(reps) || reps < 1) fail('--reps must be a positive integer');
  return { rounds, reps };
}

function runCommand() {
  const url = databaseUrl();
  const checkouts = parseCheckouts(opts.checkout);
  if (checkouts.length < 2 || checkouts.length > 3) fail('run needs 2 or 3 --checkout label=path');
  const { rounds, reps } = runCounts(MIN_ROUNDS, 3);
  const flags = ['--reps', String(reps), ...(opts.only ? ['--only', opts.only] : [])];
  if (opts['public-pages']) flags.push('--public-pages', realpathSync(opts['public-pages']));
  const context = { url, dir: temporaryDirectory() };
  const before = verifyDatabase(checkouts, context);
  console.log(
    `node ${process.version}; ${before.state.manifest.rows} links; rounds ${rounds}, reps ${reps}`,
  );
  for (const note of before.notes) console.log(`note: ${note}`);
  const labels = checkouts.map((c) => c.label);
  const collected = collectSamples(checkouts, context, flags, rounds);
  const after = verifyDatabase(checkouts, context);
  if (!isDeepStrictEqual(after.state.fingerprint, before.state.fingerprint))
    fail('database changed during the run', 3);
  const rows = printReport(labels, collected, rounds);
  writeResults(opts.out, {
    runtime: runtime(),
    harnessDigest: digest(
      [
        'bench.mjs',
        'child.mjs',
        'fixtures.mjs',
        'workloads.mjs',
        'safety.mjs',
        'public-pages.json',
      ].map((file) => readFileSync(join(HERE, file), 'utf8')),
    ),
    ...(opts['public-pages'] ? { publicPages } : {}),
    fixture: before.state.manifest,
    migrationsApplied: before.state.migrationsApplied,
    checkouts: checkouts.map((checkout) => describe(checkout)),
    rounds,
    reps,
    ...collected,
    rows,
  });
}

function runPairedChild(kind, checkout, url, reps) {
  const librarian = kind === 'librarian';
  const env = childEnv(
    librarian ? { TEST_DATABASE_URL: adminUrl(url) } : { SILO_MCP_BENCH_DATABASE_URL: url },
  );
  const run = spawnSync(
    librarian ? process.execPath : checkout.tsx,
    [join(HERE, `${kind}.mjs`), checkout.root, String(reps)],
    { cwd: checkout.root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  checkChild(run, kind, checkout);
  try {
    return librarian
      ? JSON.parse(run.stdout)
      : run.stdout
          .split('\n')
          .filter((line) => line.startsWith('{'))
          .map((line) => JSON.parse(line));
  } catch (error) {
    fail(`${kind} returned invalid JSON for ${checkout.label}: ${error.message}`);
  }
}

function pairedMetrics(kind, raw, where) {
  if (kind === 'librarian') {
    if (raw.cases?.length !== 2 || raw.cases.some(({ turns }) => turns?.length !== 2))
      fail(`${where}: expected two Librarian histories with two turns each`);
    return raw.cases.flatMap(({ seededMessages, turns }) =>
      turns.map((turn, index) => ({
        name: `librarian.${seededMessages}.turn${index + 1}`,
        fingerprint: [turn.wireSha256, turn.markedPrefixHash, turn.wireBytes, turn.toolsHash],
        p50: { 'to provider': turn.providerMsP50, total: turn.totalMsP50 },
      })),
    );
  }
  if (raw.length !== 5) fail(`${where}: expected five MCP discovery cases`);
  return raw.map(({ name, wireHash, bytes, contentType, p50Ms }) => ({
    name,
    fingerprint: [wireHash, bytes, contentType],
    p50: { latency: p50Ms },
  }));
}

function checkPairedMetrics(metrics, reference, location) {
  for (const { name, fingerprint, p50 } of metrics) {
    if (!name || fingerprint.some((value) => value == null || value === ''))
      fail(`${location}: missing output fingerprint`, 3);
    if (Object.values(p50).some((value) => !Number.isFinite(value) || value <= 0))
      fail(`${location}: invalid p50 for ${name}`);
  }
  const fingerprints = metrics.map(({ name, fingerprint }) => [name, ...fingerprint]);
  reference ??= fingerprints;
  const changed = fingerprints.findIndex(
    (entry, index) => !isDeepStrictEqual(entry, reference[index]),
  );
  if (changed !== -1)
    fail(`${location}: output differs from baseline warm-up for ${metrics[changed].name}`, 3);
  return reference;
}

function collectPaired(kind, checkouts, url, rounds, reps) {
  const samples = [];
  let reference;
  let warmup;
  runPlan(checkouts, rounds, (where, order, round) => {
    const pair = {};
    for (const checkout of order) {
      const raw = runPairedChild(kind, checkout, url, reps);
      const location = `${checkout.label} (${where})`;
      const metrics = pairedMetrics(kind, raw, location);
      reference = checkPairedMetrics(metrics, reference, location);
      pair[checkout.label] = { raw, metrics };
    }
    if (round === undefined) warmup = pair;
    else samples.push(pair);
    console.log(`${where} done`);
  });
  const labels = checkouts.map(({ label }) => label);
  const rows = samples[0][labels[0]].metrics.flatMap(({ name, p50 }, index) =>
    Object.keys(p50).map((metric) => {
      const series = Object.fromEntries(
        labels.map((label) => [
          label,
          samples.map((pair) => pair[label].metrics[index].p50[metric]),
        ]),
      );
      return rowFor(labels, series, `${name} ${metric} p50`);
    }),
  );
  const rawPair = (pair) =>
    Object.fromEntries(Object.entries(pair).map(([label, { raw }]) => [label, raw]));
  return { warmup: rawPair(warmup), rounds: samples.map(rawPair), rows };
}

function pairedCommand(kind) {
  const url = databaseUrl();
  const checkouts = parseCheckouts(opts.checkout);
  if (checkouts.length !== 2) fail(`${kind} needs two --checkout label=path`);
  const { rounds, reps } = runCounts(6, kind === 'librarian' ? 5 : 40);
  if (kind === 'librarian' && reps > 200) fail('librarian supports at most 200 --reps');
  const startedAt = new Date().toISOString();
  const revisions = checkouts.map((checkout) => describe(checkout, { fullHead: true }));
  const context = { url, dir: temporaryDirectory() };
  const before = verifyDatabase(checkouts, context);
  console.log(`node ${process.version}; ${kind}; rounds ${rounds}, reps ${reps}`);
  for (const note of before.notes) console.log(`note: ${note}`);
  const collected = collectPaired(kind, checkouts, url, rounds, reps);
  const after = verifyDatabase(checkouts, context);
  if (!isDeepStrictEqual(after.state, before.state)) fail('database changed during the run', 3);
  printTable(
    checkouts.map(({ label }) => label),
    collected.rows,
  );
  writeResults(opts.out, {
    benchmark: kind,
    startedAt,
    runtime: runtime(),
    heads: Object.fromEntries(
      revisions.map(({ label, head }) => [label, head.replace(/\+dirty$/, '')]),
    ),
    checkouts: revisions,
    fixture: before.state.manifest,
    migrationsApplied: before.state.migrationsApplied,
    reps,
    ...collected,
  });
}

const COMMANDS = {
  seed: seedCommand,
  run: runCommand,
  librarian: () => pairedCommand('librarian'),
  'mcp-discovery': () => pairedCommand('mcp-discovery'),
};
const command = COMMANDS[positionals[0]];
if (opts.help || !command) {
  console.log(HELP);
  process.exit(opts.help ? 0 : 1);
}
command();
