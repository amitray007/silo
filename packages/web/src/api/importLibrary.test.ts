import { afterEach, describe, expect, it, vi } from 'vitest';
import { importLibrary } from './importLibrary';

/** Answers each post as a server would: every link created, its first one skipped. */
function stubImport() {
  const posted: unknown[][] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const { links } = JSON.parse(init.body as string) as { links: unknown[] };
      posted.push(links);
      return new Response(
        JSON.stringify({
          version: 1,
          total: links.length,
          created: links.length - 1,
          merged: 0,
          skipped: [{ index: 0, reason: 'bad' }],
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }),
  );
  return posted;
}

describe('importLibrary', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('splits by count, keeps every link, and numbers skips by their place in the file', async () => {
    const posted = stubImport();
    const links = Array.from({ length: 450 }, (_, i) => ({ url: `https://example.com/${i}` }));

    const { result } = await importLibrary({ version: 1, links }, () => {});

    expect(posted.map((batch) => batch.length)).toEqual([200, 200, 50]);
    expect(posted.flat()).toEqual(links);
    expect(result).toMatchObject({ total: 450, created: 447 });
    expect(result.skipped.map((skip) => skip.index)).toEqual([0, 200, 400]);
  });

  it('splits by size and sends an oversized link alone', async () => {
    const posted = stubImport();
    const text = (megabytes: number) => ({ extractedText: 'x'.repeat(megabytes * 1024 * 1024) });

    await importLibrary({ version: 1, links: [text(3), text(3), text(6), text(1)] }, () => {});

    expect(posted.map((batch) => batch.length)).toEqual([1, 1, 1, 1]);
  });
});
