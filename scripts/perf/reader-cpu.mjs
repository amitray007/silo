#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, release } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import publicPages from './public-pages.json' with { type: 'json' };

const HELP = `Usage (Node >= 24.22.0, dependencies installed in both checkouts):
  node scripts/perf/reader-cpu.mjs --before <checkout> --after <checkout> \\
    --public-pages <directory> [--rounds 8] [--reps 3] [--out <file.json>]

The directory must contain the six pinned <id>.html files in public-pages.json.
One warmup pass is followed by the measured rounds. JSON goes to stdout without --out.`;
const SIDES = ['before', 'after'];
const STARTUP_TIMEOUT_MS = 30_000;
const PAGE_TIMEOUT_MS = 20_000;
const sha256 = (input) => createHash('sha256').update(input).digest('hex');

function positiveInteger(value, flag) {
  const number = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(number))
    throw new Error(`--${flag} must be a positive integer`);
  return number;
}

function describeCheckout(path) {
  const root = realpathSync(path);
  const git = (...args) =>
    execFileSync('git', ['--no-optional-locks', '-C', root, ...args], { encoding: 'utf8' }).trim();
  if (realpathSync(git('rev-parse', '--show-toplevel')) !== root)
    throw new Error(`Expected a checkout root: ${root}`);
  const entry = join(root, 'packages/worker/src/extract/reader-thread.mjs');
  if (!statSync(entry).isFile()) throw new Error(`Expected a worker file: ${entry}`);
  return {
    root,
    entry,
    commit: git('rev-parse', 'HEAD'),
    dirty: git('status', '--porcelain', '--untracked-files=all') !== '',
  };
}

function loadPages(directory) {
  return publicPages.map(({ id, url, sha256: inputSha256 }) => {
    const path = join(directory, `${id}.html`);
    const input = readFileSync(path);
    if (sha256(input) !== inputSha256) throw new Error(`Pinned HTML digest mismatch: ${path}`);
    const html = input.toString('utf8');
    // The Reader can fetch embedded Gists during enrichment.
    if (/<script\b[^>]*\bsrc\s*=\s*["']?https:\/\/gist\.github\.com\/|silo-gist/i.test(html))
      throw new Error(`Offline benchmark input contains a Gist embed: ${path}`);
    return { id, url, bytes: input.length, inputSha256, html };
  });
}

function startWorker(entry, side, abort) {
  const worker = new Worker(entry, {
    execArgv: [],
    env: { TZ: 'UTC' },
    resourceLimits: { maxOldGenerationSizeMb: 256 },
    stdout: true,
    stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  const fail = (error) =>
    abort.abort(new Error(`${side} worker: ${error.message}`, { cause: error }));
  worker.on('error', fail);
  worker.on('messageerror', fail);
  worker.once('exit', (code) => fail(new Error(`exited (${code})`)));
  return worker;
}

async function exchange(worker, stopped, label, page) {
  const timeoutMs = page ? PAGE_TIMEOUT_MS : STARTUP_TIMEOUT_MS;
  const signal = AbortSignal.any([stopped, AbortSignal.timeout(timeoutMs)]);
  try {
    const initialCpu = page ? await worker.cpuUsage() : undefined;
    signal.throwIfAborted();
    const start = performance.now();
    if (page) worker.postMessage({ html: page.html, url: page.url });
    const [reply] = await once(worker, 'message', { signal });
    const elapsedMs = performance.now() - start;
    if (!page && reply?.ready) return;
    if (!page || reply?.error || !reply?.result?.text || !reply.result.reader)
      throw new Error(reply?.error ?? 'unexpected Reader response');
    const { user, system } = await worker.cpuUsage(initialCpu);
    signal.throwIfAborted();
    if (![user, system].every((value) => Number.isSafeInteger(value) && value >= 0))
      throw new Error('invalid worker CPU delta');
    return {
      elapsedMs,
      cpuMs: (user + system) / 1000,
      userCpuUs: user,
      systemCpuUs: system,
      outputSha256: sha256(JSON.stringify(reply.result)),
    };
  } catch (error) {
    throw new Error(`${label}: ${signal.reason?.message ?? error.message}`, { cause: error });
  }
}

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function summarize(items, reduce) {
  return Object.fromEntries(
    SIDES.map((side) => [
      side,
      {
        elapsedMs: reduce(items.map((item) => item[side].elapsedMs)),
        cpuMs: reduce(items.map((item) => item[side].cpuMs)),
      },
    ]),
  );
}

async function measure(checkouts, pages, rounds, reps) {
  const abort = new AbortController();
  const workers = {};
  const expected = new Map();
  let beforeFirst = true;

  async function runPair(page, phase, rep) {
    const order = beforeFirst ? SIDES : ['after', 'before'];
    beforeFirst = !beforeFirst;
    const pair = { rep, order };
    for (const side of order) {
      const label = `${phase} ${page.id} rep ${rep} ${side}`;
      const sample = await exchange(workers[side], abort.signal, label, page);
      const hash = expected.get(page.id);
      if (hash === undefined) expected.set(page.id, sample.outputSha256);
      else if (hash !== sample.outputSha256)
        throw new Error(`${label}: output SHA-256 ${sample.outputSha256} differs from ${hash}`);
      pair[side] = sample;
    }
    return pair;
  }

  async function runRound(round, repetitions) {
    const phase = round === 0 ? 'warmup' : `round ${round}`;
    const documents = [];
    for (let index = 0; index < pages.length; index++) {
      // Rotating pages balances which side starts each page when reps is odd.
      const page = pages[(index + round) % pages.length];
      const samples = [];
      for (let rep = 1; rep <= repetitions; rep++) samples.push(await runPair(page, phase, rep));
      documents.push({ id: page.id, samples, medians: summarize(samples, median) });
    }
    return {
      round,
      documents,
      workload: summarize(
        documents.map((document) => document.medians),
        (values) => values.reduce((sum, value) => sum + value, 0) / values.length,
      ),
    };
  }

  try {
    for (const side of SIDES) {
      workers[side] = startWorker(checkouts[side].entry, side, abort);
      await exchange(workers[side], abort.signal, `${side} startup`);
    }
    const warmup = await runRound(0, 1);
    const measurements = [];
    for (let round = 1; round <= rounds; round++) measurements.push(await runRound(round, reps));
    return {
      warmup,
      rounds: measurements,
      documentMedians: pages.map(({ id }) => ({
        id,
        medians: summarize(
          measurements.map(
            (round) => round.documents.find((document) => document.id === id).medians,
          ),
          median,
        ),
      })),
      workloadMedians: summarize(
        measurements.map((round) => round.workload),
        median,
      ),
    };
  } finally {
    await Promise.all(Object.values(workers).map((worker) => worker.terminate()));
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      before: { type: 'string' },
      after: { type: 'string' },
      'public-pages': { type: 'string' },
      rounds: { type: 'string', default: '8' },
      reps: { type: 'string', default: '3' },
      out: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return console.log(HELP);
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 24 || (major === 24 && minor < 22) || typeof Worker.prototype.cpuUsage !== 'function')
    throw new Error('Node >= 24.22.0 with Worker.cpuUsage() is required');
  for (const flag of [...SIDES, 'public-pages']) {
    if (!values[flag]?.trim()) throw new Error(`Pass --${flag} <path>`);
  }
  if (values.out !== undefined && !values.out.trim()) throw new Error('Pass --out <file.json>');
  const rounds = positiveInteger(values.rounds, 'rounds');
  const reps = positiveInteger(values.reps, 'reps');
  const checkouts = Object.fromEntries(SIDES.map((side) => [side, describeCheckout(values[side])]));
  if (checkouts.before.root === checkouts.after.root) throw new Error('Checkouts must differ');
  const directory = realpathSync(values['public-pages']);
  const pages = loadPages(directory);
  const measurement = await measure(checkouts, pages, rounds, reps);
  const report = {
    runtime: {
      node: process.version,
      v8: process.versions.v8,
      platform: process.platform,
      arch: process.arch,
      kernel: release(),
      cpu: cpus()[0]?.model,
      availableParallelism: availableParallelism(),
    },
    checkouts,
    config: { rounds, reps, pageTimeoutMs: PAGE_TIMEOUT_MS, startupTimeoutMs: STARTUP_TIMEOUT_MS },
    inputDirectory: directory,
    inputs: pages.map(({ id, url, bytes, inputSha256 }) => ({
      id,
      url,
      bytes,
      inputSha256,
      weight: 1,
    })),
    workloadAggregation:
      'Mean of the six page medians per round, then median across measured rounds',
    ...measurement,
  };
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) writeFileSync(values.out, json);
  else process.stdout.write(json);
}

try {
  await main();
} catch (error) {
  console.error(`reader-cpu: ${error.message}`);
  process.exitCode = 1;
}
