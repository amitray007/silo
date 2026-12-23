import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { BrowserRouter, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { useOverlayHistory } from './overlayHistory';

/** Stands in for the router: added after the module loads, before any overlay mounts. */
const routerSaw: unknown[] = [];
window.addEventListener('popstate', () => routerSaw.push(window.history.state?.siloDock));

function Overlay({ name, onClose }: { name: string; onClose: () => void }) {
  useOverlayHistory(true, onClose);
  return <div role="dialog" aria-label={name} />;
}

function App() {
  const [menu, setMenu] = useState(false);
  const [child, setChild] = useState(false);
  const [dialog, setDialog] = useState(false);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <>
      <output data-testid="page">{location.pathname}</output>
      <button type="button" onClick={() => setMenu(true)}>
        Menu
      </button>
      <button type="button" onClick={() => setChild(true)}>
        Child
      </button>
      <button type="button" onClick={() => setMenu(false)}>
        Close menu
      </button>
      <button
        type="button"
        onClick={() => {
          setMenu(false);
          setDialog(true);
        }}
      >
        Menu to dialog
      </button>
      <button
        type="button"
        onClick={() => {
          setMenu(false);
          setChild(false);
        }}
      >
        Close both
      </button>
      <button
        type="button"
        onClick={() => {
          setMenu(false);
          void navigate('/next');
        }}
      >
        Go
      </button>
      <button type="button" onClick={() => setBusy((value) => !value)}>
        Busy
      </button>
      {menu && <Overlay name="menu" onClose={() => !busy && setMenu(false)} />}
      {child && <Overlay name="child" onClose={() => setChild(false)} />}
      {dialog && <Overlay name="dialog" onClose={() => setDialog(false)} />}
    </>
  );
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const open = () => screen.queryAllByRole('dialog').map((el) => el.getAttribute('aria-label'));
const page = () => screen.getByTestId('page').textContent;
const token = () => window.history.state?.siloDock;
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));
async function back() {
  act(() => window.history.back());
  await settle();
}

beforeEach(async () => {
  window.history.replaceState({ idx: 0 }, '', '/start');
  window.history.pushState({ idx: 1 }, '', '/page');
  render(
    <BrowserRouter>
      <App />
    </BrowserRouter>,
  );
});
afterEach(async () => {
  cleanup();
  await waitFor(() => expect(token()).toBeUndefined());
});

it('closes nested overlays one Back at a time', async () => {
  click('Menu');
  click('Child');
  await back();
  expect(open()).toEqual(['menu']);
  await back();
  expect(open()).toEqual([]);
  expect(page()).toBe('/page');
  await back();
  expect(page()).toBe('/start');
});

it('consumes a button close, so the next Back leaves the page', async () => {
  click('Menu');
  click('Close menu');
  await settle();
  expect(token()).toBeUndefined();
  await back();
  expect(page()).toBe('/start');
});

it('hides an abandoned entry from the router', async () => {
  click('Menu');
  click('Close menu');
  await settle();
  routerSaw.length = 0;
  act(() => window.history.forward());
  await settle();
  // Only the page it lands on, not the entry it skipped.
  expect(routerSaw).toEqual([undefined]);
  expect(page()).toBe('/page');
});

it('reuses the entry when a menu hands over to a dialog', async () => {
  click('Menu');
  const first = token();
  const length = window.history.length;
  click('Menu to dialog');
  await settle();
  expect(token()).toBeDefined();
  expect(token()).not.toBe(first);
  expect(window.history.length).toBe(length);
  await back();
  expect(open()).toEqual([]);
  await back();
  expect(page()).toBe('/start');
});

it('consumes both entries when parent and child close together', async () => {
  click('Menu');
  click('Child');
  click('Close both');
  await settle();
  expect(token()).toBeUndefined();
  await back();
  expect(page()).toBe('/start');
});

it('passes over a parent entry whose overlay closed before its child', async () => {
  click('Menu');
  click('Child');
  click('Close menu');
  await settle();
  expect(open()).toEqual(['child']);
  await back();
  expect(open()).toEqual([]);
  expect(token()).toBeUndefined();
  await back();
  expect(page()).toBe('/start');
});

it('leaves no dead press when a close handler navigates', async () => {
  click('Menu');
  click('Go');
  await settle();
  expect(page()).toBe('/next');
  await back();
  expect(page()).toBe('/page');
  await back();
  expect(page()).toBe('/start');
});

it('keeps an overlay that refuses Back, and arms it again', async () => {
  click('Menu');
  click('Busy');
  await back();
  expect(open()).toEqual(['menu']);
  expect(token()).toBeDefined();
  await back();
  expect(open()).toEqual(['menu']);
  expect(page()).toBe('/page');
  click('Busy');
  await back();
  expect(open()).toEqual([]);
  expect(page()).toBe('/page');
});
