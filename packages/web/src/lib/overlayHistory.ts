import { useEffect, useRef, useState } from 'react';

const MARKER = 'siloDock';
const SKIP_TIMEOUT_MS = 500;
type Entry = { token: string; url: string; live: boolean; close: () => void };

/** Entries we put in browser history, oldest first. A dead one still needs consuming. */
let pushed: Entry[] = [];
let pending: Entry[] = [];
let waiting: (() => void)[] = [];
let traveling = false;
let skipTimer: ReturnType<typeof setTimeout> | undefined;
let scheduled = false;
let lastIndex: number | undefined;
let tail: { token: string; length: number } | undefined;

function historyIndex(): number | undefined {
  const index = window.history.state?.idx;
  return typeof index === 'number' ? index : undefined;
}

function owns(entry: Entry) {
  return window.location.href === entry.url && window.history.state?.[MARKER] === entry.token;
}

function trailingDead() {
  return pushed.length - 1 - pushed.findLastIndex((entry) => entry.live);
}

function stamp(entry: Entry) {
  entry.token = crypto.randomUUID();
  entry.url = window.location.href;
  return { ...window.history.state, [MARKER]: entry.token };
}

function remember(entry: Entry) {
  lastIndex = historyIndex();
  tail = { token: entry.token, length: window.history.length };
}

function push(entry: Entry) {
  const state = stamp(entry);
  window.history.pushState({ ...state, idx: (state.idx ?? 0) + 1 }, '', entry.url);
  pushed.push(entry);
  remember(entry);
}

/** Chrome skips entries pushed without a user tap, so a new overlay takes over a dead one. */
function reuse(entry: Entry) {
  window.history.replaceState(stamp(entry), '', entry.url);
  pushed[pushed.length - 1] = entry;
  remember(entry);
}

function travel(count: number) {
  lastIndex = historyIndex();
  traveling = true;
  window.history.go(-count);
}

/** Returns false while a history move is in flight. */
function settleDead(dead: number): boolean {
  const top = pushed.at(-1);
  if (!top || !owns(top)) {
    // The router moved on; the skipping in onPopState passes over what is left behind.
    pushed.length -= dead;
    lastIndex = historyIndex();
    return true;
  }
  const next = waiting.length ? undefined : pending[0];
  if (!next || dead > 1) {
    travel(next ? dead - 1 : dead);
    return false;
  }
  pending.shift();
  reuse(next);
  return true;
}

function reconcile() {
  scheduled = false;
  if (traveling) return;
  const dead = trailingDead();
  if (dead && !settleDead(dead)) return;
  if (!waiting.length) {
    for (const entry of pending.splice(0)) push(entry);
    return;
  }
  const run = waiting.splice(0);
  if (pending.length) schedule();
  for (const navigate of run) navigate();
}

function schedule() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(reconcile);
}

function add(entry: Entry) {
  if (!traveling && !pending.length && !trailingDead()) push(entry);
  else {
    pending.push(entry);
    schedule();
  }
}

function release(entry: Entry) {
  pending = pending.filter((other) => other !== entry);
  if (!entry.live) return;
  entry.live = false;
  schedule();
}

function closeNewestFirst(entries: Entry[]) {
  for (const entry of entries.reverse()) {
    if (!entry.live) continue;
    entry.live = false;
    entry.close();
  }
}

/** Forward and back across entries no overlay owns any more. */
function skipGhost(event: PopStateEvent, token: string, direction: number) {
  // React Router must only see the final destination, not an abandoned overlay entry.
  event.stopImmediatePropagation();
  traveling = true;
  const atTail = tail?.token === token && tail.length === window.history.length;
  // Forward has no destination beyond the tail, and a reload forgets the tail: go back then.
  if (direction > 0 && tail && !atTail) window.history.forward();
  else window.history.back();
  // A move past either end fires no popstate; never leave navigation queued behind it.
  skipTimer = setTimeout(() => {
    traveling = false;
    schedule();
  }, SKIP_TIMEOUT_MS);
}

function onPopState(event: PopStateEvent) {
  clearTimeout(skipTimer);
  const index = historyIndex();
  const previous = lastIndex;
  lastIndex = index;
  const token = window.history.state?.[MARKER];
  const at = pushed.findIndex((entry) => entry.token === token);
  closeNewestFirst(pushed.splice(at + 1));
  if (token && at === -1 && index !== undefined && previous !== undefined) {
    const direction = Math.sign(index - previous);
    if (direction) {
      skipGhost(event, token, direction);
      return;
    }
  }
  traveling = false;
  schedule();
}

// Added while this module loads, before the router mounts and adds its own: Chromium runs window
// `popstate` listeners in the order they were added, whatever `capture` says.
window.addEventListener('popstate', onPopState);

/** Navigation waits for the overlays' Back, so it cannot land on the next page. */
export function afterOverlayHistory(navigate: () => void) {
  const open = [...pushed, ...pending].filter((entry) => entry.live);
  pending = [];
  closeNewestFirst(open);
  waiting.push(navigate);
  reconcile();
}

/** Each open overlay owns one same-URL entry, and Back closes only the newest. */
export function useOverlayHistory(open: boolean, onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  // Bumped by Back: an overlay that refused to close is still open and takes a new entry.
  const [popped, setPopped] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `popped` re-arms a refused close.
  useEffect(() => {
    if (!open) return;
    const entry: Entry = {
      token: '',
      url: '',
      live: true,
      close: () => {
        close.current();
        setPopped((count) => count + 1);
      },
    };
    add(entry);
    return () => release(entry);
  }, [open, popped]);
}
