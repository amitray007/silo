// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installChromeMock } from '../test-support/chrome-mock.js';
import { showToast, type ToastPayload } from './toast.js';

describe('showToast', () => {
  let chrome: ReturnType<typeof installChromeMock>;
  beforeEach(() => {
    chrome = installChromeMock();
  });

  it('injects with the payload passed through args', async () => {
    await showToast(7, {
      kind: 'saved',
      title: 'T',
      url: 'https://x',
      linkId: 'id1',
      note: '',
      tags: [],
    });
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { tabId: 7 },
        args: [expect.objectContaining({ kind: 'saved', linkId: 'id1' })],
      }),
    );
  });

  it('swallows an injection failure', async () => {
    (
      chrome.scripting.executeScript as unknown as { mockRejectedValueOnce: (e: Error) => void }
    ).mockRejectedValueOnce(new Error('cannot inject'));
    await expect(
      showToast(7, {
        kind: 'saved',
        title: 'T',
        url: 'https://x',
        linkId: 'id1',
        note: '',
        tags: [],
      }),
    ).resolves.toBeUndefined();
  });
});

/** Runs the injected function in this document and returns its closed shadow root. */
async function renderInPage(payload: ToastPayload): Promise<ShadowRoot> {
  const chrome = installChromeMock();
  const sendMessage = vi.fn(async () => ({ ok: true, tags: [] }));
  Object.assign(chrome.runtime, { sendMessage });
  await showToast(1, payload);
  const [injection] = vi.mocked(chrome.scripting.executeScript).mock.calls[0]!;
  const { func, args } = injection as unknown as {
    func: (p: ToastPayload) => void;
    args: [ToastPayload];
  };
  const attach = vi.spyOn(Element.prototype, 'attachShadow');
  func(...args);
  const shadow = attach.mock.results[0]?.value as ShadowRoot;
  attach.mockRestore();
  return shadow;
}

describe('toast edit card', () => {
  const payload: ToastPayload = {
    kind: 'deduped',
    title: 'T',
    url: 'https://x',
    linkId: 'id1',
    note: 'old note',
    tags: [],
  };

  function openCard(shadow: ShadowRoot): HTMLTextAreaElement {
    shadow.querySelector<HTMLButtonElement>('[aria-label="Edit details"]')!.click();
    return shadow.querySelector('textarea')!;
  }

  function save(shadow: ShadowRoot): void {
    [...shadow.querySelectorAll('button')].find((b) => b.textContent === 'Save details')!.click();
  }

  function sentDiffs(): unknown[] {
    return vi
      .mocked(chrome.runtime.sendMessage as (m: unknown) => Promise<unknown>)
      .mock.calls.map(([m]) => m as { type: string; diff?: unknown })
      .filter((m) => m.type === 'silo-apply-edit')
      .map((m) => m.diff);
  }

  it('starts from the existing note and saves the edited text', async () => {
    const shadow = await renderInPage(payload);
    const note = openCard(shadow);
    expect(note.value).toBe('old note');
    note.value = 'old note, extended';
    save(shadow);
    expect(sentDiffs()).toEqual([{ note: 'old note, extended', addedTags: [], removedTags: [] }]);
  });

  it('sends nothing when the note is untouched', async () => {
    const shadow = await renderInPage(payload);
    openCard(shadow);
    save(shadow);
    expect(sentDiffs()).toEqual([]);
  });

  it('keeps typing in the card away from the page shortcuts', async () => {
    const note = openCard(await renderInPage(payload));
    const pageShortcut = vi.fn();
    document.addEventListener('keydown', pageShortcut);
    note.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true, composed: true }));
    expect(pageShortcut).not.toHaveBeenCalled();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    expect(pageShortcut).toHaveBeenCalledOnce();
    document.removeEventListener('keydown', pageShortcut);
  });
});
