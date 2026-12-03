// Fixed workload list. Add or reweight here; `weight` is the share of the combined mix (a rough
// "per 100 user actions" profile). Control workloads are expected to be unchanged by the PR
// under test: they separate machine drift from real change. Edit CONTROLS if the PR touches them.
import { DETAIL_INDEX, linkId, TAGS, TERMS, tagCatalog } from './fixtures.mjs';

const MCP_INIT = {
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'silo-perf', version: '0' },
  },
};

const query = (params) => new URLSearchParams(params).toString();
const links = (params) => `/api/links?${query(params)}`;
const search = (params) => `/api/links/search?${query(params)}`;
const nextPage = (path) => (previous) =>
  `${path}&cursor=${encodeURIComponent(previous.nextCursor)}`;

const listed = (key) => (pages) =>
  pages.every((page) => Array.isArray(page[key]) && page[key].length > 0)
    ? undefined
    : `expected a non-empty "${key}" on every page`;
const empty = (key) => (pages) =>
  pages.every((page) => Array.isArray(page[key]) && page[key].length === 0)
    ? undefined
    : `expected an empty "${key}"`;
const pagedFrom = (key) => (pages) =>
  pages.length === 2 && pages[0].nextCursor
    ? listed(key)(pages)
    : 'expected a nextCursor on the first page';
const mcpResult = (needs) => (messages) => {
  const message = messages.at(-1);
  if (message.error || !message.result) return 'MCP response has no result';
  if (message.result.isError) return 'MCP tool reported an error';
  return needs(message.result) ? undefined : 'MCP result is empty';
};

const api = (id, group, weight, paths, check, extra = {}) => ({
  id,
  kind: 'api',
  group,
  weight,
  paths: [].concat(paths),
  check,
  ...extra,
});
const mcp = (id, weight, rpcs, check) => ({
  id,
  kind: 'mcp',
  group: 'mcp',
  weight,
  rpcs: [].concat(rpcs),
  check,
});
const reader = (id, weight, size, maxReps, extra = {}) => ({
  id,
  kind: 'reader',
  group: 'reader',
  weight,
  size,
  maxReps,
  ...extra,
});

const CONTROLS = [
  api('control.health', 'control', 1, '/health', (pages) => (pages[0].ok ? undefined : 'not ok')),
  api('control.detail', 'control', 1, `/api/links/${linkId(DETAIL_INDEX)}`, (pages) =>
    pages[0].link?.id === linkId(DETAIL_INDEX) ? undefined : 'wrong link',
  ),
];

const settingsOk = (pages) =>
  pages.length === 12 && pages.every((page) => page && typeof page === 'object')
    ? undefined
    : 'expected 12 settings objects';
const zeroTotal = (pages) => (pages[0].total === 0 ? undefined : 'expected total 0');

/** `expected` is the manifest's live-row tally, used to verify each count. */
export function buildWorkloads(expected, encodeSearchCursor) {
  const home = links({ limit: '50' });
  const mediumLarge = search({ q: TERMS.medium, limit: '100' });
  const counted = (id, weight, path, expectTotal) =>
    api(id, 'count', weight, path, ([page]) =>
      page.total === expectTotal ? undefined : `total ${page.total}, expected ${expectTotal}`,
    );
  const count = (params) => search({ ...params, count_only: 'true' });
  return [
    ...CONTROLS,
    api('list.home', 'list', 10, [home, nextPage(home)], pagedFrom('links')),
    api('list.tag_rare', 'list', 6, links({ tag: TAGS.rare, limit: '50' }), listed('links')),
    api('list.tag_broad', 'list', 3, links({ tag: TAGS.broad, limit: '100' }), listed('links')),
    api(
      'list.tags_two',
      'list',
      2,
      links({ tags: `${TAGS.medium},${TAGS.broad}`, limit: '50' }),
      listed('links'),
    ),
    counted('list.count_all', 4, links({ count_only: 'true' }), expected.live),
    counted(
      'list.count_tag',
      3,
      links({ tag: TAGS.medium, count_only: 'true' }),
      expected.tagged.medium,
    ),
    api('search.rare', 'search', 8, search({ q: TERMS.rare }), listed('results')),
    api('search.medium', 'search', 4, search({ q: TERMS.medium }), listed('results')),
    api(
      'search.medium_large_page',
      'search',
      2,
      [mediumLarge, nextPage(mediumLarge)],
      pagedFrom('results'),
      { maxReps: 2 },
    ),
    api(
      'search.medium_late_newest',
      'search',
      0.25,
      search({
        q: TERMS.medium,
        sort: 'newest',
        limit: '100',
        cursor: encodeSearchCursor(100 * Math.floor((expected.matches.medium - 1) / 100)),
      }),
      listed('results'),
    ),
    api(
      'search.mid_newest',
      'search',
      1,
      search({ q: TERMS.mid, sort: 'newest', limit: '100' }),
      listed('results'),
      { maxReps: 2 },
    ),
    api(
      'search.rare_oldest',
      'search',
      1,
      search({ q: TERMS.rare, sort: 'oldest' }),
      listed('results'),
    ),
    api('search.broad', 'search', 1, search({ q: TERMS.broad }), listed('results'), { maxReps: 2 }),
    api(
      'search.rare_tag_scope',
      'search',
      2,
      search({ q: TERMS.medium, tag: TAGS.rare }),
      listed('results'),
    ),
    api(
      'search.two_terms',
      'search',
      2,
      search({ q: `${TERMS.medium} ${TERMS.mid}` }),
      listed('results'),
    ),
    api('search.tag_only', 'search', 1, search({ q: tagCatalog()[3].name }), listed('results')),
    api('search.empty', 'search', 3, search({ q: TERMS.none }), empty('results')),
    counted('count.rare', 4, count({ q: TERMS.rare }), expected.matches.rare),
    counted('count.medium', 2, count({ q: TERMS.medium }), expected.matches.medium),
    counted('count.broad', 1, count({ q: TERMS.broad }), expected.matches.broad),
    counted(
      'count.filtered',
      2,
      count({ q: TERMS.broad, tag: TAGS.rare, source: 'youtube' }),
      expected.broadRareTagYoutube,
    ),
    api(
      'count.filtered_empty',
      'count',
      2,
      count({ q: TERMS.medium, until: '2000-01-01' }),
      zeroTotal,
    ),
    counted(
      'count.date_wide',
      0.5,
      count({ q: TERMS.medium, since: '2000-01-01' }),
      expected.matches.medium,
    ),
    api('count.empty', 'count', 2, count({ q: TERMS.none }), zeroTotal),
    mcp(
      'mcp.initialize',
      2,
      MCP_INIT,
      mcpResult((result) => result.serverInfo),
    ),
    mcp(
      'mcp.tools_list',
      4,
      { method: 'tools/list' },
      mcpResult((result) => result.tools?.length),
    ),
    mcp(
      'mcp.list_links_tag',
      2,
      { method: 'tools/call', params: { name: 'list_links', arguments: { tag: TAGS.rare } } },
      mcpResult((result) => result.content?.length),
    ),
    mcp(
      'mcp.search_rare',
      2,
      { method: 'tools/call', params: { name: 'search_links', arguments: { query: TERMS.rare } } },
      mcpResult((result) => result.content?.length),
    ),
    // 12 concurrent GETs authenticated by a temporary DB access token (see child.mjs).
    api('auth.settings_db_token', 'auth', 1, '/api/settings', settingsOk, {
      credential: 'db',
      concurrent: 12,
      maxReps: 2,
    }),
    reader('reader.small', 2, 'small', 3),
    reader('reader.medium', 1, 'medium', 2),
    reader('reader.large', 0.25, 'large', 2),
    reader('reader.medium_burst', 0.5, 'medium', 2, { burst: 4 }),
  ];
}
