// Deterministic synthetic library. The same (rows, SEED) always yields the same bytes, so every
// checkout benchmarks identical data. Marker terms are invented words with controlled document
// frequency, so search paths below and above the 512-candidate cutoff are exercised on purpose.
import { createHash } from 'node:crypto';

export const FIXTURE_VERSION = 1;
const SEED = 20261203;
const BASE_TIME = Date.UTC(2026, 0, 1);
const ROW_STEP_MS = 97_000;

export const TERMS = {
  rare: 'quillfern',
  medium: 'marblethorn',
  mid: 'thistlewick',
  broad: 'ambervale',
  none: 'zzqxnomatch',
};
// Tag display names. Tag membership also makes a link match the same-named search term.
export const TAGS = { rare: 'Quillfern', medium: 'Marblethorn', broad: 'Ambervale' };
export const DETAIL_INDEX = 7;

const SYLLABLES = [
  ...'ba be bi bo ka ke ki ko la le li lo ma me mi mo na ne ni no ra re ri ro sa se si so'.split(
    ' ',
  ),
  ...'ta te ti to va ve vo wi zu den gor lin mar pol ren sil tor vel'.split(' '),
];
const SOURCE_KINDS = ['link', 'hacker_news', 'github', 'youtube'];

function hash32(value, salt) {
  let h = Math.imul(value ^ Math.imul(salt + 1, 0x9e3779b1), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

const pct = (index, salt) => hash32(index, salt) % 100;

export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function uuidFrom(label) {
  const h = createHash('md5').update(label).digest('hex');
  const variant = '89ab'[Number.parseInt(h[16], 16) & 3];
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const linkId = (index) => uuidFrom(`silo-perf:link:${index}`);

function makeWord(rng, syllables) {
  let word = '';
  for (let n = 0; n < syllables; n++) word += SYLLABLES[Math.floor(rng() * SYLLABLES.length)];
  return word;
}

function makeVocabulary() {
  const rng = mulberry32(SEED);
  const reserved = new Set(Object.values(TERMS));
  const words = new Set();
  while (words.size < 4000) {
    const word = makeWord(rng, 2 + Math.floor(rng() * 3));
    if (!reserved.has(word)) words.add(word);
  }
  return [...words];
}

function makeTagCatalog() {
  const rng = mulberry32(SEED + 1);
  const names = new Map(Object.values(TAGS).map((name) => [name.toLowerCase(), name]));
  while (names.size < 243) {
    const word = makeWord(rng, 3);
    names.set(word, word[0].toUpperCase() + word.slice(1));
  }
  const generic = [...names.values()].filter((name) => !Object.values(TAGS).includes(name));
  const catalog = [...Object.values(TAGS), ...generic].map((name) => ({
    id: uuidFrom(`silo-perf:tag:${name.toLowerCase()}`),
    name,
    key: name.toLowerCase(),
  }));
  return { catalog, generic: catalog.slice(Object.keys(TAGS).length) };
}

let cached;
function context() {
  cached ??= { vocabulary: makeVocabulary(), tags: makeTagCatalog() };
  return cached;
}

export const tagCatalog = () => context().tags.catalog;

/** Which marker terms a row carries, and which of those arrive through a tag. */
function rowPlan(index) {
  const rareTag = index % 523 === 9;
  return {
    trashed: index % 50 === 13,
    text: {
      rare: index % 397 === 5,
      medium: pct(index, 2) < 8 || (rareTag && pct(index, 6) < 50),
      mid: pct(index, 3) < 30,
      broad: pct(index, 4) < 62,
    },
    tag: { rare: rareTag, medium: pct(index, 5) < 5, broad: pct(index, 7) < 55 },
    sourceKind: SOURCE_KINDS[[60, 80, 90].filter((cut) => pct(index, 8) >= cut).length],
    status: ['full', 'partial', 'bare'][pct(index, 9) < 70 ? 0 : pct(index, 9) < 90 ? 1 : 2],
    hasNotes: pct(index, 10) < 30,
  };
}

function bodyBytes(rng, status) {
  if (status === 'bare') return 0;
  const u = rng();
  if (status === 'partial' || u < 0.6) return 1000 + Math.floor(rng() * 3000);
  if (u < 0.9) return 5000 + Math.floor(rng() * 15000);
  if (u < 0.99) return 20000 + Math.floor(rng() * 40000);
  return 100000 + Math.floor(rng() * 100000);
}

function sample(rng, list) {
  return list[Math.floor(list.length * rng() ** 2.5)];
}

function words(rng, count, extra = []) {
  const { vocabulary } = context();
  const out = Array.from({ length: count }, () => sample(rng, vocabulary));
  for (const marker of extra) out.splice(Math.floor(rng() * out.length), 0, marker);
  return out;
}

function bodyText(rng, bytes, markers) {
  if (bytes === 0) return null;
  const estimatedWords = Math.max(1, Math.floor(bytes / 7));
  const positions = markers.map(() => Math.floor(rng() * estimatedWords)).sort((a, b) => a - b);
  const parts = [];
  let size = 0;
  let wordIndex = 0;
  let sentence = 0;
  while (size < bytes) {
    const count = 6 + Math.floor(rng() * 12);
    const inserts = [];
    while (positions.length > 0 && positions[0] < wordIndex + count) {
      positions.shift();
      inserts.push(markers.shift());
    }
    const text = `${words(rng, count, inserts).join(' ')}.${++sentence % 5 === 0 ? '\n\n' : ' '}`;
    parts.push(text);
    size += text.length;
    wordIndex += count;
  }
  // Positions are estimated, so a marker that fell past the end still lands in the body.
  if (markers.length > 0) parts.push(` ${markers.join(' ')}.`);
  return parts.join('').trim();
}

const MARKER_SALTS = { rare: 20, medium: 21, mid: 22, broad: 23 };

function markerField(slot, bare) {
  if (slot < 25) return 'title';
  if (slot < 50) return 'description';
  if (slot < 60) return 'notes';
  return bare ? 'title' : 'body';
}

/** Marker placement: title, description, notes, or body. Bare rows have no body. */
function placeMarkers(index, plan) {
  const fields = { title: [], description: [], notes: [], body: [] };
  for (const [key, salt] of Object.entries(MARKER_SALTS)) {
    if (!plan.text[key]) continue;
    const field = markerField(pct(index, salt), plan.status === 'bare');
    if (field === 'notes') plan.hasNotes = true;
    fields[field].push(TERMS[key]);
  }
  return fields;
}

function sourceData(kind, index) {
  const author = `author${index % 311}`;
  if (kind === 'hacker_news') return { kind, points: index % 900, comments: index % 240, author };
  if (kind === 'github') {
    return { kind, stars: index % 5000, forks: index % 300, issues: index % 90 };
  }
  if (kind === 'youtube') {
    const thumbnailUrl = 'https://img.example.test/t.jpg';
    return { kind, channel: `channel ${index % 53}`, thumbnailUrl };
  }
  return { kind: 'link' };
}

function tagsFor(index, plan) {
  const { catalog, generic } = context().tags;
  const rng = mulberry32(hash32(index, 30));
  const chosen = new Set();
  const count = Math.floor(rng() * 6);
  for (let n = 0; n < count; n++) chosen.add(sample(rng, generic).id);
  for (const [key, flag] of Object.entries(plan.tag)) {
    if (flag) chosen.add(catalog.find((tag) => tag.name === TAGS[key]).id);
  }
  return [...chosen];
}

/** One link row (column names match the `links` table) plus the facts used for expectations. */
export function buildRow(index) {
  const plan = rowPlan(index);
  const rng = mulberry32(hash32(index, 40));
  const fields = placeMarkers(index, plan);
  const created = new Date(BASE_TIME - index * ROW_STEP_MS).toISOString();
  const url = `https://site${index % 977}.example.test/p/${index}`;
  const title = words(rng, 4 + Math.floor(rng() * 6), fields.title).join(' ');
  const row = {
    id: linkId(index),
    url,
    canonical_url: url,
    title: title[0].toUpperCase() + title.slice(1),
    description: words(rng, 15 + Math.floor(rng() * 25), fields.description).join(' '),
    image_url: index % 3 === 0 ? `https://img.example.test/${index}.jpg` : null,
    site_name: `Site ${index % 977}`,
    extracted_text: bodyText(rng, bodyBytes(rng, plan.status), fields.body),
    source_kind: plan.sourceKind,
    source_data: JSON.stringify(sourceData(plan.sourceKind, index)),
    capture_status: plan.status,
    notes: plan.hasNotes ? words(rng, 5 + Math.floor(rng() * 15), fields.notes).join(' ') : null,
    created_at: created,
    updated_at: created,
    deleted_at: plan.trashed ? created : null,
  };
  return { row, tagIds: tagsFor(index, plan), plan };
}

export function emptyExpected() {
  return {
    live: 0,
    matches: { rare: 0, medium: 0, mid: 0, broad: 0 },
    tagged: { rare: 0, medium: 0, broad: 0 },
    rareTagAndMedium: 0,
    broadRareTagYoutube: 0,
  };
}

/** Live-row counts a correct implementation must return for the workload expectations. */
export function tally(expected, plan) {
  if (plan.trashed) return;
  expected.live++;
  const hit = (key) => plan.tag[key] || plan.text[key];
  for (const key of Object.keys(expected.matches)) if (hit(key)) expected.matches[key]++;
  for (const key of Object.keys(expected.tagged)) if (plan.tag[key]) expected.tagged[key]++;
  if (plan.tag.rare && hit('medium')) expected.rareTagAndMedium++;
  if (plan.tag.rare && hit('broad') && plan.sourceKind === 'youtube') {
    expected.broadRareTagYoutube++;
  }
}

const READER_BYTES = { small: 20_000, medium: 200_000, large: 800_000 };

/** A static article with chrome, headings, lists, code, a table and images. */
export function readerPage(kind) {
  const rng = mulberry32(hash32(READER_BYTES[kind], 50));
  const sections = [];
  let size = 0;
  for (let n = 0; size < READER_BYTES[kind]; n++) {
    const paragraph = `<p>${words(rng, 60 + Math.floor(rng() * 80)).join(' ')}.</p>`;
    const items = words(rng, 4).map((word) => `<li>${word} ${word}</li>`);
    const extra = [
      `<ul>${items.join('')}</ul>`,
      `<blockquote>${words(rng, 20).join(' ')}</blockquote>`,
      `<pre><code class="language-js">const ${words(rng, 1)[0]} = ${n};\nreturn ${words(rng, 1)[0]};</code></pre>`,
      `<table><tr><th>a</th><th>b</th></tr><tr><td>${n}</td><td>${words(rng, 2).join(' ')}</td></tr></table>`,
      `<img src="https://img.example.test/r${n}.jpg" alt="${words(rng, 3).join(' ')}">`,
    ];
    const section = `<h2>${words(rng, 5).join(' ')}</h2>${paragraph}${extra[n % extra.length]}`;
    sections.push(section);
    size += section.length;
  }
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Perf ${kind} article</title><meta name="description" content="Synthetic reader fixture"></head><body><nav><a href="/">Home</a> <a href="/about">About</a></nav><article><h1>Perf ${kind} article</h1>${sections.join('')}</article><footer>Footer links and legal text.</footer></body></html>`;
  return { html, url: `https://reader.example.test/${kind}` };
}
