import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('silo flags', () => {
  const originalArgv = process.argv;
  const fetchMock = vi.fn();
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.exitCode = 0;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function failureOf(args: string[]): Promise<string> {
    process.argv = ['node', 'silo', ...args];
    await import('./main.js');
    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled());
    expect(process.exitCode).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    return errorSpy.mock.calls.join('\n');
  }

  it('rejects an unknown flag', async () => {
    expect(await failureOf(['ingest', 'x', '--dryrun'])).toContain('--dryrun');
  });

  it.each(['abc', '0', '1.5'])('rejects --limit %s', async (limit) => {
    expect(await failureOf(['list', '--limit', limit])).toContain('positive integer');
  });
});
