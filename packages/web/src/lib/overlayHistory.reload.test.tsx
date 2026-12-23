import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { afterOverlayHistory, useOverlayHistory } from './overlayHistory';

// Its own file: the module starts with no remembered tail, as after a reload.
function Listener() {
  useOverlayHistory(false, () => {});
  return null;
}

const wait = (ms = 30) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
async function move(delta: number) {
  act(() => window.history.go(delta));
  await wait();
}

beforeEach(async () => {
  window.history.replaceState({ idx: 0 }, '', '/start');
  window.history.pushState({ idx: 1 }, '', '/page');
  window.history.pushState({ idx: 2, siloDock: 'old' }, '', '/page');
  render(<Listener />);
  await move(-2);
  await move(1);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('goes back from an old entry it has no tail for, and keeps navigating', async () => {
  const forward = vi.spyOn(window.history, 'forward');
  await move(1);
  expect(forward).not.toHaveBeenCalled();
  expect(window.history.state).toEqual({ idx: 1 });
  const navigate = vi.fn();
  act(() => afterOverlayHistory(navigate));
  expect(navigate).toHaveBeenCalledOnce();
});

it('lets navigation through when the skip gets no popstate', async () => {
  vi.spyOn(window.history, 'back').mockImplementation(() => {});
  await move(1);
  const navigate = vi.fn();
  act(() => afterOverlayHistory(navigate));
  expect(navigate).not.toHaveBeenCalled();
  await wait(600);
  expect(navigate).toHaveBeenCalledOnce();
});
