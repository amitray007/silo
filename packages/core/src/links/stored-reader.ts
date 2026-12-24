import { db, links } from '@silo/db';
import { type AnyColumn, and, eq, ne, or, type SQL, sql } from 'drizzle-orm';
import { READER_VERSION, type ReaderContent, readerContentSchema } from '../capture.js';
import { FIELD_MAX } from './enrichment.js';
import { stripNuls } from './strip-nuls.js';

export type ReaderExtraction =
  | {
      status: 'reader';
      reader: ReaderContent;
      readerSource?: 'page' | 'feed' | 'archive' | 'extension';
      readerSourceAt?: Date | null;
      text?: string;
      renderPending?: boolean;
    }
  | { status: 'no_reader'; text?: string; renderPending?: boolean }
  | { status: 'fetch_failed' };
export type ReaderAccess = 'paywalled' | 'blocked';
/** `observation` is set only when the read saw the page or a block; `undefined` leaves access as it is. */
export type ObservedReader = ReaderExtraction & { observation?: ReaderAccess | null | undefined };
type ReaderLink = { id: string; url: string; sourceKind: string };
export type ReaderRefresher = (link: ReaderLink, signal: AbortSignal) => Promise<ObservedReader>;
export type StoredReader = ReaderContent & { capturedAt: string | null };
type RefreshResult =
  | { status: 'reader'; reader: StoredReader }
  | { status: 'no_reader' | 'fetch_failed' | 'not_found' | 'refresh_unavailable' };

const readerColumns = {
  contentHtml: links.contentHtml,
  contentImages: links.contentImages,
  readerVersion: links.readerVersion,
  readerSource: links.readerSource,
  readerCapturedAt: links.readerCapturedAt,
};

/** The hot path reads only Reader columns by primary key, with no tag hydration. */
export async function getStoredReader(id: string): Promise<StoredReader | undefined> {
  const [row] = await db
    .select(readerColumns)
    .from(links)
    .where(and(sql`${links.deletedAt} is null`, eq(links.id, id), ne(links.sourceKind, 'twitter')));
  if (
    !row?.contentHtml ||
    (row.readerSource !== 'extension' && row.readerVersion !== READER_VERSION)
  )
    return undefined;
  return {
    contentHtml: row.contentHtml,
    contentImages: row.contentImages ?? [],
    capturedAt: row.readerCapturedAt?.toISOString() ?? null,
  };
}

/** Atomic predicates preserve a current Reader even if capture and refresh overlap. */
export async function recordReader(
  id: string,
  extraction: ReaderExtraction,
  fetchedAt: Date,
  explicitRefresh = false,
  uploadAt?: Date,
): Promise<StoredReader | null> {
  const result = stripNuls(extraction);
  if (result.status === 'fetch_failed') return null;
  const parsed = result.status === 'reader' ? readerContentSchema.safeParse(result.reader) : null;
  if (parsed && !parsed.success) {
    console.error('[silo/core] Invalid Reader payload for link', id, parsed.error);
    return null;
  }
  const reader = parsed?.data ?? null;
  const fromBrowser = result.status === 'reader' && result.readerSource === 'extension';
  const uploadLength = fromBrowser ? (result.text?.trim().length ?? 0) : 0;
  const browserMayReplace = sql`(not ${fromBrowser} or ${links.contentHtml} is null or (${links.readerSource} is distinct from 'extension' and ${links.readerVersion} is distinct from ${READER_VERSION}) or length(coalesce(${links.extractedText}, '')) <= ${uploadLength})`;
  const [row] = await db
    .update(links)
    .set({
      ...readerUpdate(result, reader, fetchedAt, explicitRefresh || fromBrowser),
      ...(uploadAt ? { readerUploadAt: uploadAt } : {}),
    })
    .where(
      and(
        sql`${links.deletedAt} is null`,
        sql`(${links.readerSource} is distinct from 'extension' or ${explicitRefresh} or ${fromBrowser})`,
        browserMayReplace,
        uploadAt
          ? sql`(${links.readerUploadAt} is null or ${links.readerUploadAt} < ${uploadAt})`
          : undefined,
        and(
          eq(links.id, id),
          ne(links.sourceKind, 'twitter'),
          sql`(${links.readerCapturedAt} is null or ${links.readerCapturedAt} <= ${fetchedAt})`,
        ),
      ),
    )
    .returning(readerColumns);
  if (!row?.contentHtml) return null;
  return {
    contentHtml: row.contentHtml,
    contentImages: row.contentImages ?? [],
    capturedAt: row.readerCapturedAt?.toISOString() ?? null,
  };
}

/** Stored text worth keeping when an automatic read brings back much less. */
const KEPT_TEXT_MIN = 1_000;
/** A much shorter read under this length is taken for a teaser, not an edit. */
const TEASER_TEXT_MAX = 2_000;

/** True, per row, when an automatic result must not replace the stored text and Reader. */
function keepsStoredText(
  result: Exclude<ReaderExtraction, { status: 'fetch_failed' }>,
  length: number,
): SQL {
  const storedLength = sql`length(coalesce(${links.extractedText}, ''))`;
  const thinResult =
    length < TEASER_TEXT_MAX ||
    result.renderPending === true ||
    (result.status === 'reader' &&
      (result.readerSource === 'archive' || result.readerSource === 'feed'));
  return sql`(${storedLength} >= ${KEPT_TEXT_MIN} and ${storedLength} > ${2 * length}
    and (${thinResult} or ${links.readerAccess} is not null))`;
}

type UnlessKept = (column: AnyColumn, next: unknown) => SQL;

function readerOrigin(
  result: Extract<ReaderExtraction, { status: 'reader' }>,
  unlessKept: UnlessKept,
) {
  const source = result.readerSource ?? 'page';
  const sourceAt = source === 'archive' ? (result.readerSourceAt ?? null) : null;
  return {
    readerSource: unlessKept(links.readerSource, sql.param(source, links.readerSource)),
    readerSourceAt: unlessKept(links.readerSourceAt, sql`${sourceAt}::timestamptz`),
  };
}

function readerUpdate(
  result: Exclude<ReaderExtraction, { status: 'fetch_failed' }>,
  reader: ReaderContent | null,
  fetchedAt: Date,
  replacesStored: boolean,
) {
  const text = result.text?.trim();
  const keepCurrent = sql`${links.readerVersion} = ${READER_VERSION} and ${links.contentHtml} is not null`;
  const keepStored = replacesStored ? sql`false` : keepsStoredText(result, text?.length ?? 0);
  const unlessKept: UnlessKept = (column, next) =>
    sql`case when ${keepStored} then ${column} else ${next} end`;
  const clampedText = text?.slice(0, FIELD_MAX.text).replace(/[\uD800-\uDBFF]$/, '');
  return {
    ...(reader && result.status === 'reader' ? readerOrigin(result, unlessKept) : {}),
    contentHtml: unlessKept(
      links.contentHtml,
      reader
        ? sql.param(reader.contentHtml, links.contentHtml)
        : sql`case when ${keepCurrent} then ${links.contentHtml} else null end`,
    ),
    contentImages: unlessKept(
      links.contentImages,
      reader
        ? sql.param(reader.contentImages, links.contentImages)
        : sql`case when ${keepCurrent} then ${links.contentImages} else null end`,
    ),
    readerVersion: READER_VERSION,
    readerCapturedAt:
      reader || result.renderPending
        ? fetchedAt
        : sql`case when ${keepCurrent} and ${links.readerRenderPending} is not true and not ${keepStored} then ${links.readerCapturedAt} else ${fetchedAt}::timestamptz end`,
    readerRenderPending: result.renderPending ?? false,
    ...(clampedText
      ? {
          extractedText: unlessKept(
            links.extractedText,
            reader
              ? sql`${clampedText}`
              : sql`case when ${keepCurrent} then ${links.extractedText} else ${clampedText} end`,
          ),
        }
      : {}),
    // Reader maintenance must not change the link's metadata edit timestamp.
    updatedAt: sql`${links.updatedAt}`,
  };
}

let refresher: ReaderRefresher | undefined;
export function setReaderRefresher(next: ReaderRefresher | undefined): void {
  refresher = next;
}
const pending = new Map<string, { work: Promise<RefreshResult>; explicit: boolean }>();

async function extractAndRecord(
  link: ReaderLink,
  run = refresher,
  signal?: AbortSignal,
  explicitRefresh = false,
): Promise<RefreshResult> {
  if (link.sourceKind === 'twitter') return { status: 'no_reader' };
  if (!run) return { status: 'refresh_unavailable' };
  if (signal?.aborted) return { status: 'fetch_failed' };
  const fetchedAt = new Date();
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stop = () => {};
  const deadline = new Promise<ReaderExtraction>((resolve) => {
    stop = () => {
      controller.abort();
      resolve({ status: 'fetch_failed' });
    };
    signal?.addEventListener('abort', stop, { once: true });
    timeout = setTimeout(() => {
      controller.abort();
      resolve({ status: 'fetch_failed' });
    }, 45_000);
  });
  let result: ObservedReader;
  try {
    result = await Promise.race([run(link, controller.signal), deadline]);
  } catch {
    result = { status: 'fetch_failed' };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', stop);
  }
  if (controller.signal.aborted || signal?.aborted) return { status: 'fetch_failed' };
  if (result.observation !== undefined)
    await recordReaderAccess(link.id, result.observation, fetchedAt);
  if (result.status === 'fetch_failed') return result;
  if (result.status === 'reader' && !readerContentSchema.safeParse(result.reader).success) {
    return { status: 'fetch_failed' };
  }
  return recordRefresh(link.id, result, fetchedAt, explicitRefresh);
}

async function recordRefresh(
  id: string,
  result: Exclude<ReaderExtraction, { status: 'fetch_failed' }>,
  fetchedAt: Date,
  explicitRefresh: boolean,
): Promise<RefreshResult> {
  const written = await recordReader(id, result, fetchedAt, explicitRefresh);
  const reader = written ?? (await getStoredReader(id));
  if (
    reader &&
    (result.status === 'reader' ||
      (reader.capturedAt !== null && new Date(reader.capturedAt) > fetchedAt))
  ) {
    return { status: 'reader', reader };
  }
  const [existing] = await db
    .select({ id: links.id })
    .from(links)
    .where(and(sql`${links.deletedAt} is null`, eq(links.id, id)));
  return { status: existing ? 'no_reader' : 'not_found' };
}

function coalesce(
  id: string,
  load: () => Promise<ReaderLink | undefined>,
  run = refresher,
  signal?: AbortSignal,
  explicitRefresh = false,
): Promise<RefreshResult> {
  const running = pending.get(id);
  if (running && (!explicitRefresh || running.explicit)) return running.work;
  const work = (running ? running.work.then(load) : load())
    .then((link) =>
      link
        ? extractAndRecord(link, run, signal, explicitRefresh)
        : ({ status: 'not_found' } as const),
    )
    .finally(() => {
      if (pending.get(id)?.work === work) pending.delete(id);
    });
  pending.set(id, { work, explicit: explicitRefresh });
  return work;
}

export function refreshReader(id: string): Promise<RefreshResult> {
  return coalesce(
    id,
    async () => {
      const [link] = await db
        .select({ id: links.id, url: links.url, sourceKind: links.sourceKind })
        .from(links)
        .where(and(sql`${links.deletedAt} is null`, eq(links.id, id)));
      return link;
    },
    refresher,
    undefined,
    true,
  );
}

/** One candidate query; no per-link lookup or tag queries in the serial loop. */
export async function runReaderBackfill(
  run = refresher,
  signal?: AbortSignal,
): Promise<{ found: number; refreshed: number }> {
  if (signal?.aborted) return { found: 0, refreshed: 0 };
  const batch = await db
    .select({ id: links.id, url: links.url, sourceKind: links.sourceKind })
    .from(links)
    .where(
      and(
        sql`${links.deletedAt} is null`,
        and(
          or(
            sql`${links.readerVersion} is null`,
            ne(links.readerVersion, READER_VERSION),
            eq(links.readerRenderPending, true),
          ),
          sql`(${links.readerCapturedAt} is null or ${links.readerCapturedAt} < now() - interval '6 hours')`,
          ne(links.captureStatus, 'enriching'),
          sql`${links.readerSource} is distinct from 'extension'`,
          ne(links.sourceKind, 'twitter'),
        ),
      ),
    )
    .orderBy(sql`${links.readerCapturedAt} asc nulls first`, links.id)
    .limit(20);
  let refreshed = 0;
  for (const link of batch) {
    if (signal?.aborted) break;
    const fetchedAt = new Date();
    try {
      const result = await coalesce(link.id, async () => link, run, signal);
      if (signal?.aborted) break;
      if (result.status === 'fetch_failed') {
        await db
          .update(links)
          .set({ readerCapturedAt: fetchedAt, updatedAt: sql`${links.updatedAt}` })
          .where(
            and(
              sql`${links.deletedAt} is null`,
              and(
                eq(links.id, link.id),
                or(
                  sql`${links.readerVersion} is distinct from ${READER_VERSION}`,
                  eq(links.readerRenderPending, true),
                ),
                sql`(${links.readerCapturedAt} is null or ${links.readerCapturedAt} <= ${fetchedAt})`,
              ),
            ),
          );
      } else if (result.status === 'reader' || result.status === 'no_reader') refreshed++;
    } catch (error) {
      console.error('[silo/core] Reader backfill failed for link', link.id, error);
    }
  }
  return { found: batch.length, refreshed };
}

/** Access observations are ordered independently of stored Reader maintenance. */
export async function recordReaderAccess(
  id: string,
  access: ReaderAccess | null,
  observedAt: Date,
): Promise<void> {
  await db
    .update(links)
    .set({
      readerAccess: access,
      readerAccessAt: observedAt,
      updatedAt: sql`${links.updatedAt}`,
    })
    .where(
      and(
        eq(links.id, id),
        sql`${links.deletedAt} is null`,
        ne(links.sourceKind, 'twitter'),
        sql`(${links.readerAccessAt} is null or ${links.readerAccessAt} <= ${observedAt})`,
      ),
    );
}
