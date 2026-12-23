import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { layoutMedia } from '../lib/breakpoints';
import { ModalShell } from './ModalShell';
import { PhoneSheet } from './PhoneSheet';

/** The scrim is the `role="dialog"` panel's parent — walking up one level from the panel gets it without a separate query. */
function scrimOf(panel: HTMLElement): HTMLElement {
  return panel.parentElement as HTMLElement;
}

describe('ModalShell', () => {
  it('defaults to zIndex 40 (byte-for-byte unchanged for existing callers)', () => {
    render(
      <ModalShell width={400} ariaLabel="Test modal" onClose={() => {}}>
        content
      </ModalShell>,
    );

    const panel = screen.getByRole('dialog', { name: 'Test modal' });
    expect(scrimOf(panel).style.zIndex).toBe('40');
  });

  it('respects an explicit zIndex override', () => {
    render(
      <ModalShell width={400} ariaLabel="Stacked modal" onClose={() => {}} zIndex={50}>
        content
      </ModalShell>,
    );

    const panel = screen.getByRole('dialog', { name: 'Stacked modal' });
    expect(scrimOf(panel).style.zIndex).toBe('50');
  });

  /**
   * The stacked-dialog case (`AccessTab`'s "Set up" → `McpSetupDialog` opens
   * ON TOP of `SettingsModal`): both mount their own `ModalShell`, each with
   * its own capture-phase document Escape listener. Capture-phase listeners
   * fire in ADD order regardless of `stopPropagation` (it only stops
   * propagation to OTHER nodes, not sibling listeners on `document`) — so
   * without the open-modal stack, the OUTER (earlier-mounted) modal's
   * listener would fire first and close the wrong one. This proves Escape
   * closes only the topmost (later-mounted) instance.
   */
  it('Escape closes only the topmost of two stacked ModalShell instances', () => {
    const outerClose = vi.fn();
    const innerClose = vi.fn();

    const { rerender } = render(
      <ModalShell width={400} ariaLabel="Outer" onClose={outerClose}>
        outer
      </ModalShell>,
    );
    rerender(
      <>
        <ModalShell width={400} ariaLabel="Outer" onClose={outerClose}>
          outer
        </ModalShell>
        <ModalShell width={400} ariaLabel="Inner" onClose={innerClose} zIndex={50}>
          inner
        </ModalShell>
      </>,
    );

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(innerClose).toHaveBeenCalledTimes(1);
    expect(outerClose).not.toHaveBeenCalled();
  });

  it('once the topmost modal unmounts, Escape falls back to the next one down', () => {
    const outerClose = vi.fn();
    const innerClose = vi.fn();

    const { rerender } = render(
      <>
        <ModalShell width={400} ariaLabel="Outer" onClose={outerClose}>
          outer
        </ModalShell>
        <ModalShell width={400} ariaLabel="Inner" onClose={innerClose} zIndex={50}>
          inner
        </ModalShell>
      </>,
    );

    // Simulate the inner dialog closing (as `McpSetupDialog`'s onClose would
    // do — the parent stops rendering it).
    rerender(
      <ModalShell width={400} ariaLabel="Outer" onClose={outerClose}>
        outer
      </ModalShell>,
    );

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(outerClose).toHaveBeenCalledTimes(1);
    expect(innerClose).not.toHaveBeenCalled();
  });
});

it('dismisses only when the press and click both target the backdrop', () => {
  const close = vi.fn();
  render(
    <ModalShell width={400} ariaLabel="Drag-safe modal" onClose={close}>
      <input aria-label="Text" />
    </ModalShell>,
  );
  const panel = screen.getByRole('dialog', { name: 'Drag-safe modal' });
  const layer = scrimOf(panel);
  fireEvent.pointerDown(screen.getByLabelText('Text'));
  fireEvent.click(layer);
  expect(close).not.toHaveBeenCalled();
  fireEvent.pointerDown(layer);
  fireEvent.click(panel);
  expect(close).not.toHaveBeenCalled();
  fireEvent.pointerDown(layer);
  fireEvent.click(layer);
  expect(close).toHaveBeenCalledOnce();
});

function MenuThenDialog() {
  const [open, setOpen] = useState<'menu' | 'dialog'>();
  return (
    <>
      <button type="button" onClick={() => setOpen('menu')}>
        row
      </button>
      {open === 'menu' && (
        <PhoneSheet label="Row menu" onClose={() => setOpen(undefined)}>
          <button type="button" onClick={() => setOpen('dialog')}>
            Edit
          </button>
        </PhoneSheet>
      )}
      {open === 'dialog' && (
        <ModalShell width={400} ariaLabel="Edit" onClose={() => setOpen(undefined)}>
          body
        </ModalShell>
      )}
    </>
  );
}

function phoneMedia() {
  const media = window.matchMedia;
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    ...media(query),
    matches: query === layoutMedia.phone,
  }));
}

it('on a phone, a dialog opened from a menu sheet returns focus to what opened the menu', () => {
  phoneMedia();
  render(<MenuThenDialog />);
  const row = screen.getByRole('button', { name: 'row' });
  row.focus();
  fireEvent.click(row);
  const edit = screen.getByRole('button', { name: 'Edit' });
  edit.focus();
  fireEvent.click(edit);
  fireEvent.keyDown(screen.getByRole('dialog', { name: 'Edit' }), { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(row);
  vi.mocked(window.matchMedia).mockRestore();
});

it('on a phone, returns focus to a trigger that was tapped', () => {
  phoneMedia();
  const trigger = document.createElement('button');
  document.body.append(trigger);
  trigger.focus();
  fireEvent.pointerDown(trigger);
  const view = render(
    <ModalShell width={400} ariaLabel="Phone" onClose={() => {}}>
      body
    </ModalShell>,
  );
  view.unmount();
  expect(document.activeElement).toBe(trigger);
  trigger.remove();
  vi.mocked(window.matchMedia).mockRestore();
});
