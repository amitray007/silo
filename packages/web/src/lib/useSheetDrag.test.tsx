import { act, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shouldClose, useSheetDrag } from './useSheetDrag';

it.each([
  [{ distance: 121, velocity: 0, height: 800 }, true],
  [{ distance: 120, velocity: 0, height: 800 }, false],
  [{ distance: 61, velocity: 0, height: 200 }, true],
  [{ distance: 25, velocity: 0.6, height: 800 }, true],
  [{ distance: 24, velocity: 2, height: 800 }, false],
])('shouldClose(%o) is %s', (release, expected) => {
  expect(shouldClose(release)).toBe(expected);
});

function Sheet({ onClose, enabled = true }: { onClose: () => void; enabled?: boolean }) {
  const panel = useRef<HTMLDivElement>(null);
  useSheetDrag(panel, { enabled, onClose });
  return (
    <div ref={panel} data-testid="panel">
      <div data-testid="list">
        <button type="button">Row</button>
      </div>
    </div>
  );
}

describe('a touch on the sheet', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function drag(to: number) {
    const row = screen.getByRole('button');
    fireEvent.touchStart(row, { touches: [{ clientX: 0, clientY: 0 }] });
    fireEvent.touchMove(row, { touches: [{ clientX: 0, clientY: to }] });
    fireEvent.touchEnd(row, { touches: [] });
  }

  it('closes once past the threshold', () => {
    const onClose = vi.fn();
    render(<Sheet onClose={onClose} />);
    const panel = screen.getByTestId('panel');
    drag(200);
    expect(panel.style.transform).toBe('translateY(100%)');
    act(() => vi.advanceTimersByTime(180));
    expect(onClose).toHaveBeenCalledOnce();
    // The sheet stayed enabled, so it refused: it comes back and clears its styles.
    act(() => vi.advanceTimersByTime(240));
    expect(panel.style.transform).toBe('');
  });

  it('drops the off-screen styles when reopened during the exit', () => {
    const view = render(<Sheet onClose={() => {}} />);
    drag(200);
    act(() => vi.advanceTimersByTime(180));
    view.rerender(<Sheet onClose={() => {}} enabled={false} />);
    view.rerender(<Sheet onClose={() => {}} />);
    expect(screen.getByTestId('panel').style.transform).toBe('');
  });

  it('settles back after a short drag', () => {
    const onClose = vi.fn();
    render(<Sheet onClose={onClose} />);
    drag(20);
    act(() => vi.advanceTimersByTime(500));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('panel').style.transform).toBe('');
  });

  it('leaves scrolled content to the browser', () => {
    const onClose = vi.fn();
    render(<Sheet onClose={onClose} />);
    screen.getByTestId('list').scrollTop = 40;
    drag(300);
    act(() => vi.advanceTimersByTime(500));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('panel').style.transform).toBe('');
  });
});
