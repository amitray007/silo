import type { Link } from './executor.js';

type CaptureFields = Pick<
  Link,
  | 'title'
  | 'titleSource'
  | 'description'
  | 'descriptionSource'
  | 'imageUrl'
  | 'siteName'
  | 'extractedText'
>;

/** Re-saving adds captured values; absent fields never erase stored content. */
export function mergeCaptureFields(
  existing: CaptureFields,
  incoming: { [K in keyof CaptureFields]?: CaptureFields[K] | undefined },
) {
  // Only the owner replaces a description the owner wrote.
  const ownerKept = existing.descriptionSource === 'user' && incoming.descriptionSource !== 'user';
  const description = ownerKept ? null : (incoming.description ?? null);
  return {
    title: incoming.title ?? existing.title,
    titleSource: incoming.titleSource ?? existing.titleSource,
    description: description ?? existing.description,
    descriptionSource:
      description === null
        ? existing.descriptionSource
        : (incoming.descriptionSource ?? existing.descriptionSource),
    imageUrl: incoming.imageUrl ?? existing.imageUrl,
    siteName: incoming.siteName ?? existing.siteName,
    extractedText: incoming.extractedText ?? existing.extractedText,
  };
}

const statusRank = { enriching: 0, bare: 1, partial: 2, full: 3 } as const;

/** Keep the best captured content, including a protected in-flight enrichment floor. */
export function bestCaptureStatus(...statuses: (Link['captureStatus'] | null)[]) {
  return statuses.reduce<Link['captureStatus']>(
    (best, status) => (status && statusRank[status] > statusRank[best] ? status : best),
    'enriching',
  );
}
