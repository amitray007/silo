import { db, links } from '@silo/db';
import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm';
import { canonicalize, pageForm } from '../links/canonicalize.js';
import { enqueueEnrichment } from '../links/enqueue.js';
import type { Link, Tx } from '../links/executor.js';
import { whereCanonicalUrl, whereSavedAs } from '../links/live.js';
import { bestCaptureStatus, mergeCaptureFields } from '../links/merge-content.js';

const SAVE_SOURCE = { user: 'web', agent: 'mcp' } as const;

export type SaveFeedPostResult =
  | { id: string; outcome: 'created' | 'existing' | 'revived' }
  | { error: 'not_found' | 'not_feed_post' };

/** Captured content is already trusted storage. Keep Reader provenance with its payload. */
function copiedContent(post: Link) {
  return {
    url: post.url,
    canonicalUrl: post.canonicalUrl,
    title: post.title,
    titleSource: post.titleSource,
    description: post.description,
    descriptionSource: post.descriptionSource,
    imageUrl: post.imageUrl,
    siteName: post.siteName,
    extractedText: post.extractedText,
    contentHtml: post.contentHtml,
    contentImages: post.contentImages,
    readerVersion: post.readerVersion,
    readerCapturedAt: post.readerCapturedAt,
    readerRenderPending: post.readerRenderPending,
    readerAccess: post.readerAccess,
    readerAccessAt: post.readerAccessAt,
    readerSource: post.readerSource,
    readerSourceAt: post.readerSourceAt,
    sourceKind: post.sourceKind,
    sourceData: post.sourceData,
    captureStatus: post.captureStatus,
    enrichFloorStatus: post.enrichFloorStatus,
  };
}

function revivedContent(existing: Link, post: Link) {
  const titleOwner = existing.titleSource === 'user' || post.title === null ? existing : post;
  const reader = post.contentHtml === null ? existing : post;
  const source = existing.sourceKind === 'link' && post.sourceKind !== 'link' ? post : existing;
  return {
    ...copiedContent(post),
    ...mergeCaptureFields(existing, {
      ...post,
      title: titleOwner.title,
      titleSource: titleOwner.titleSource,
    }),
    contentHtml: reader.contentHtml,
    contentImages: reader.contentImages,
    readerVersion: reader.readerVersion,
    readerCapturedAt: reader.readerCapturedAt,
    readerRenderPending: reader.readerRenderPending,
    readerAccess: reader.readerAccess,
    readerAccessAt: reader.readerAccessAt,
    readerSource: reader.readerSource,
    readerSourceAt: reader.readerSourceAt,
    sourceKind: source.sourceKind,
    sourceData: source.sourceData,
    captureStatus: bestCaptureStatus(
      existing.captureStatus,
      existing.enrichFloorStatus,
      post.captureStatus,
      post.enrichFloorStatus,
    ),
    enrichFloorStatus: existing.enrichFloorStatus,
    deletedAt: null,
    enrichAttempts: 0,
  };
}

/**
 * Whether the post's fragment sets it apart from another entry of its feed. A
 * lone fragment is only a marker, so the page itself is what gets saved.
 */
async function sharesPage(tx: Tx, feedId: string, post: Link, page: string): Promise<boolean> {
  const [sibling] = await tx
    .select({ id: links.id })
    .from(links)
    .where(
      and(
        eq(links.feedId, feedId),
        ne(links.id, post.id),
        sql`rtrim(split_part(${links.canonicalUrl}, '#', 1), '/') = rtrim(${page}, '/')`,
      ),
    )
    .limit(1);
  return sibling !== undefined;
}

/** The canonical value for the post's library copy, and the condition that finds a copy. */
async function libraryIdentity(tx: Tx, feedId: string, post: Link) {
  const page = pageForm(post.url);
  const forms = [post.canonicalUrl, canonicalize(post.url, { keepFragment: true }).canonical];
  const isMarker =
    canonicalize(post.url).canonical === page && !(await sharesPage(tx, feedId, post, page));
  return isMarker
    ? { canonicalUrl: page, isCopy: whereCanonicalUrl(...forms, page) }
    : { canonicalUrl: post.canonicalUrl, isCopy: whereSavedAs(post.url, forms) };
}

async function saveWith(
  tx: Tx,
  feedId: string,
  postId: string,
  origin: 'user' | 'agent',
): Promise<SaveFeedPostResult> {
  // Serialize saves of this post, including the saved pointer and enqueue decision.
  const [post] = await tx.select().from(links).where(eq(links.id, postId)).for('update');
  if (!post || post.deletedAt) return { error: 'not_found' };
  if (!post.feedId) return { error: 'not_feed_post' };
  if (post.feedId !== feedId) return { error: 'not_found' };
  const { canonicalUrl, isCopy } = await libraryIdentity(tx, feedId, post);
  const [existing] = await tx
    .select()
    .from(links)
    .where(and(isNull(links.feedId), isCopy))
    .orderBy(
      desc(isNull(links.deletedAt)),
      desc(eq(links.canonicalUrl, canonicalUrl)),
      desc(links.deletedAt),
      desc(links.id),
    )
    .limit(1)
    .for('update');
  let id = existing?.id;
  let captureStatus = post.captureStatus;
  const outcome = existing ? (existing.deletedAt ? 'revived' : 'existing') : 'created';
  if (existing?.deletedAt) {
    const content = revivedContent(existing, post);
    captureStatus = content.captureStatus;
    await tx.update(links).set(content).where(eq(links.id, existing.id));
  } else if (!existing) {
    const [created] = await tx
      .insert(links)
      .values({
        ...copiedContent(post),
        canonicalUrl,
        source: SAVE_SOURCE[origin],
        addedBy: origin,
      })
      .returning({ id: links.id });
    id = created?.id;
  }
  if (!id) throw new Error('saveFeedPost: no pond link');
  await tx.update(links).set({ savedLinkId: id }).where(eq(links.id, postId));
  const needsEnrichment =
    outcome === 'revived' ? captureStatus !== 'full' : captureStatus === 'enriching';
  if (outcome !== 'existing' && needsEnrichment) {
    if (outcome === 'revived') {
      // Reviving requests a full capture, independent of a pre-trash narrow request.
      await tx
        .update(links)
        .set({ enrichFields: null, enrichRequestSeq: sql`${links.enrichRequestSeq} + 1` })
        .where(eq(links.id, id));
    }
    await enqueueEnrichment(tx, id, { trigger: 'capture', previousStatus: captureStatus });
  }
  return { id, outcome };
}

/** The pond partial unique index arbitrates races with other saves and normal captures. */
export async function saveFeedPost(
  feedId: string,
  postId: string,
  origin: 'user' | 'agent' = 'user',
): Promise<SaveFeedPostResult> {
  try {
    return await db.transaction((tx) => saveWith(tx, feedId, postId, origin));
  } catch (error) {
    const cause =
      error instanceof Error ? (error.cause as { code?: string; constraint?: string }) : undefined;
    if (cause?.code !== '23505' || cause.constraint !== 'links_canonical_url_library_unique_idx')
      throw error;
    return db.transaction((tx) => saveWith(tx, feedId, postId, origin));
  }
}
