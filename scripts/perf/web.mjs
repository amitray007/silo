// Run after building each checkout and installing its pinned Chromium.
// packages/app/node_modules/.bin/tsx scripts/perf/web.mjs --checkout main=/path/to/main \
//   --checkout candidate=/path/to/pr --rounds 5 --out /tmp/silo-web.json
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { access, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { availableParallelism, cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { linkId } from './fixtures.mjs';

const { values } = parseArgs({
  options: {
    checkout: { type: 'string', multiple: true, default: [] },
    rounds: { type: 'string', default: '5' },
    out: { type: 'string' },
  },
});
const rounds = Number(values.rounds);
if (!Number.isInteger(rounds) || rounds < 5) throw new Error('Use at least five rounds.');
if (values.checkout.length < 2 || values.checkout.length > 3)
  throw new Error('Pass two or three --checkout label=/path arguments.');

const sides = [];
for (const arg of values.checkout) {
  const match = /^([a-z\d_-]+)=(.+)$/i.exec(arg);
  if (!match) throw new Error(`Invalid checkout: ${arg}`);
  const [, label, path] = match;
  const root = await realpath(path);
  if (sides.some((side) => side.label === label || side.root === root))
    throw new Error('Checkout labels and paths must be unique.');
  const dist = join(root, 'packages/web/dist');
  await access(join(dist, 'index.html'));
  const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  sides.push({ label, root, dist, head });
}

// Every bundle uses the first side's compression, fixture shape, settings and Chromium.
const common = sides[0].root;
const from = (pkg) => createRequire(join(common, 'packages', pkg, 'package.json'));
const moduleFrom = (file) => import(pathToFileURL(join(common, file)).href);
const { Hono } = from('api')('hono');
const { serve } = from('api')('@hono/node-server');
const { serveStatic } = from('api')('@hono/node-server/serve-static');
const { chromium } = from('worker')('playwright-core');
const { compression } = await moduleFrom('packages/api/src/compression.ts');
const { makeLink } = await moduleFrom('packages/web/src/test/fixtures.ts');
// Loading settings also constructs a lazy pg pool. All HTTP data below comes from memory.
process.env.DATABASE_URL = 'postgres://127.0.0.1:1/silo_perf_web_unused';
const { SETTINGS_DEFAULTS } = await moduleFrom('packages/core/src/settings/schema.ts');
const links = Array.from({ length: 50 }, (_, i) =>
  makeLink({
    id: linkId(i),
    title: `Browser fixture ${i + 1}`,
    url: `https://article.example.test/${i + 1}`,
    createdAt: new Date(Date.UTC(2026, 0, 1) - i * 60000).toISOString(),
  }),
);
const first = links[0];
const paragraph = 'The saved paragraph is visible in Reader.';
const api = new Map(
  Object.entries({
    '/api/auth/check': { authRequired: false },
    '/api/config': {},
    '/api/links': { links },
    '/api/settings': SETTINGS_DEFAULTS,
    '/api/counts': { live: links.length, trash: 0, purgeWindowDays: 30 },
    '/api/tags': { tags: [] },
    '/api/feeds': { feeds: [] },
    '/api/ai': {
      status: { enabled: false, secretKey: 'missing', features: {} },
      providers: [],
      features: [],
    },
    '/api/librarian/chats': { chats: [], nextCursor: null },
    [`/api/links/${first.id}`]: { link: { ...first, readingPosition: null, highlights: [] } },
    [`/api/links/${first.id}/reader`]: {
      capturedAt: first.createdAt,
      contentHtml: `<p>${paragraph}</p>`,
      contentImages: [],
    },
  }),
);

async function serveBundle(dist, unexpected) {
  const app = new Hono();
  app.use('*', compression);
  app.all('/api/*', (c) => {
    const path = c.req.path;
    if (path === '/api/favicon') return c.body(null, 404);
    if (c.req.method === 'GET' && api.has(path)) return c.json(api.get(path));
    unexpected.add(`${c.req.method} ${path}`);
    return c.body(null, 404);
  });
  app.get('*', serveStatic({ root: dist }));
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  return server;
}

const network = {
  offline: false,
  latency: 40,
  downloadThroughput: 1_250_000,
  uploadThroughput: 375_000,
};
const cpuRate = 2;

async function sample(browser, origin, label, unexpected) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: 'block',
  });
  let page;
  const errors = new Set();
  try {
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    page = await context.newPage();
    page.on('pageerror', (error) => errors.add(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.add(message.text());
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', network);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
    // Start measuring in the page, before the app runs, so driver polling adds no time.
    await page.addInitScript(
      ({ id, title, body }) => {
        const onScreen = (node) => {
          const box = node?.getBoundingClientRect();
          return box && box.width > 0 && box.height > 0 && box.top < innerHeight && box.bottom > 0;
        };
        const measure = (callback) => {
          const frame = () => {
            if (!callback()) requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        };
        measure(() => {
          const row = document.querySelector('.silo-link-row');
          if (row?.dataset.linkId !== id || !onScreen(row) || !row.textContent.includes(title))
            return false;
          const now = performance.now();
          const scripts = performance
            .getEntriesByType('resource')
            .filter((r) => new URL(r.name).pathname.endsWith('.js') && r.responseEnd <= now);
          const entry = document.querySelector('script[type="module"][src]')?.src;
          window.siloWebSample = {
            firstRowMs: now,
            entryJsBytes: scripts.find((r) => r.name === entry)?.encodedBodySize,
            jsBytesAtFirstRow: scripts.reduce((sum, r) => sum + r.encodedBodySize, 0),
          };
          return true;
        });
        document.addEventListener(
          'click',
          (event) => {
            if (event.target.closest('.silo-link-row')?.dataset.linkId !== id) return;
            const start = performance.now();
            measure(() => {
              const prose = document.querySelector('article.silo-reader .silo-reader-prose p');
              if (prose?.textContent !== body || !onScreen(prose)) return false;
              if (document.querySelector('article.silo-reader h2')?.textContent !== title)
                return false;
              window.siloWebSample.readerOpenMs = performance.now() - start;
              return true;
            });
          },
          { capture: true },
        );
      },
      { id: first.id, title: first.title, body: paragraph },
    );
    await page.goto(origin, { waitUntil: 'commit' });
    await page.waitForFunction(() => window.siloWebSample, undefined, { timeout: 45_000 });
    await page.locator(`.silo-link-row[data-link-id="${first.id}"]`).click();
    await page.waitForFunction(() => window.siloWebSample.readerOpenMs > 0, undefined, {
      timeout: 30_000,
    });
    const marks = await page.evaluate(() => window.siloWebSample);
    if (!(marks.entryJsBytes > 0 && marks.jsBytesAtFirstRow >= marks.entryJsBytes))
      throw new Error('Chromium did not record the encoded entry script size.');
    return marks;
  } catch (cause) {
    const visible = await page
      ?.locator('body')
      .innerText({ timeout: 1000 })
      .catch(() => '');
    throw new Error(
      JSON.stringify({
        label,
        location: page?.url(),
        missingFixtures: [...unexpected],
        browserErrors: [...errors].slice(0, 10),
        visibleText: visible?.slice(0, 1200),
      }),
      { cause },
    );
  } finally {
    await context.close();
  }
}

const servers = [];
const samples = [];
const unexpected = new Set();
const browser = await chromium.launch();
try {
  for (const side of sides) servers.push(await serveBundle(side.dist, unexpected));
  for (let round = -1; round < rounds; round++) {
    for (let i = 0; i < sides.length; i++) {
      const index = (Math.max(round, 0) + i) % sides.length;
      const label = sides[index].label;
      const origin = `http://127.0.0.1:${servers[index].address().port}`;
      const result = await sample(browser, origin, label, unexpected);
      if (unexpected.size) throw new Error(`Missing web fixtures: ${[...unexpected].join(', ')}`);
      if (round >= 0) samples.push({ round: round + 1, label, ...result });
    }
    console.error(round < 0 ? 'Warm-up complete' : `Round ${round + 1}/${rounds} complete`);
  }
  const json = JSON.stringify(
    {
      sides,
      browser: browser.version(),
      node: process.version,
      cpuModel: cpus()[0].model,
      cpuCount: availableParallelism(),
      memoryBytes: totalmem(),
      network,
      cpuRate,
      samples,
    },
    null,
    2,
  );
  if (values.out) await writeFile(values.out, json);
  else console.log(json);
} finally {
  await browser.close();
  await Promise.all(
    servers.map(
      (server) =>
        new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections();
        }),
    ),
  );
}
