import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhoneSheet } from './PhoneSheet';

function Sheets({ onClose }: { onClose: () => void }) {
  const [outer, setOuter] = useState(false);
  const [inner, setInner] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOuter(true)}>
        trigger
      </button>
      {outer && (
        <PhoneSheet
          label="Outer"
          onClose={() => {
            onClose();
            setOuter(false);
          }}
        >
          <button type="button" onClick={() => setInner(true)}>
            nest
          </button>
          {inner && (
            <PhoneSheet label="Inner" onClose={() => setInner(false)}>
              <button type="button">deep</button>
            </PhoneSheet>
          )}
        </PhoneSheet>
      )}
    </>
  );
}

describe('PhoneSheet', () => {
  const onClose = vi.fn();
  const button = (name: string) => screen.getByRole('button', { name });
  const sheet = (name: string) => screen.queryByRole('dialog', { name });
  /** The scrim and the bar's button share the Close names; the scrim comes first. */
  const scrim = (at: number) =>
    screen.getAllByRole('button', { name: 'Close menu' })[at] as Element;
  const open = () => {
    button('trigger').focus();
    fireEvent.click(button('trigger'));
  };

  beforeEach(() => {
    onClose.mockClear();
    // jsdom lays nothing out, and the focus trap skips unrendered controls.
    vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(document.body);
    render(<Sheets onClose={onClose} />);
    open();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('focuses the panel, and returns focus to the trigger', () => {
    expect(document.activeElement).toBe(sheet('Outer'));
    fireEvent.click(button('Close'));
    expect(document.activeElement).toBe(button('trigger'));
  });

  it('wraps Tab inside the sheet', () => {
    button('nest').focus();
    fireEvent.keyDown(button('nest'), { key: 'Tab' });
    expect(document.activeElement).toBe(button('Close'));
    fireEvent.keyDown(button('Close'), { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(button('nest'));
  });

  it('closes only the top sheet on Escape', () => {
    fireEvent.click(button('nest'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(sheet('Inner')).toBeNull();
    expect(sheet('Outer')).not.toBeNull();
  });

  it.each([
    ['the scrim', () => scrim(0)],
    ['Close', () => button('Close')],
  ])('calls onClose once from %s', (_, target) => {
    fireEvent.click(target());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('leaves the lower sheet open when the nested scrim is pressed', () => {
    fireEvent.click(button('nest'));
    fireEvent.mouseDown(scrim(1));
    fireEvent.click(scrim(1));
    expect(sheet('Inner')).toBeNull();
    expect(sheet('Outer')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});
