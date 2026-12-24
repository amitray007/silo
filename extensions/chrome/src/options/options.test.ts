// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { installChromeMock } from '../test-support/chrome-mock.js';

describe('options page', () => {
  it('asks for a scheme instead of saving an address without one', async () => {
    const chrome = installChromeMock();
    document.body.innerHTML = '<div id="root"></div>';
    await import('./options.js');
    const input = await vi.waitFor(() => {
      const found = document.querySelector<HTMLInputElement>('#base-url');
      expect(found).not.toBeNull();
      return found!;
    });

    input.value = 'silo.example.com';
    document.querySelector<HTMLButtonElement>('#save-btn')!.click();

    expect(document.querySelector('#status')?.textContent).toBe('Include https://');
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
  });
});
