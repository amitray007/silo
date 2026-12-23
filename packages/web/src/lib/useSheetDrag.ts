import { type RefObject, useEffect, useRef, useState } from 'react';

const SLOP = 8;
const CLOSE_MS = 180;
const SETTLE_MS = 240;
const FLICK_WINDOW_MS = 100;
const NO_DRAG = 'input, textarea, select, [contenteditable], [data-no-drag]';

type Release = { distance: number; velocity: number; height: number };
type Point = { y: number; t: number };
type Gesture = {
  x: number;
  y: number;
  base: number;
  target: Element;
  dragging: boolean;
  trail: Point[];
};

export function shouldClose({ distance, velocity, height }: Release): boolean {
  return distance > Math.min(120, 0.3 * height) || (velocity > 0.5 && distance > 24);
}

function scrolledToTop(target: Element, panel: Element): boolean {
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (node.scrollTop > 0) return false;
    if (node === panel) break;
  }
  return true;
}

function flickVelocity(trail: Point[], now: number): number {
  const recent = trail.filter((point) => point.t >= now - FLICK_WINDOW_MS);
  const first = recent[0];
  const last = recent.at(-1);
  return first && last && last.t > first.t ? (last.y - first.y) / (last.t - first.t) : 0;
}

/** Owns the inline styles that move the sheet and fade its scrim. */
function sheetMotion(panel: HTMLElement, scrim: HTMLElement | null) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settling = false;
  const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const paint = (transition: string, transform: string, opacity: string) => {
    panel.style.transition = transition;
    panel.style.transform = transform;
    if (!scrim) return;
    scrim.style.transition = transition && transition.replace('transform', 'opacity');
    scrim.style.opacity = opacity;
  };
  const follow = (offset: number) => {
    const height = panel.offsetHeight;
    paint('none', `translateY(${offset}px)`, height ? `${1 - offset / height}` : '');
  };
  const rest = () => {
    settling = false;
    paint('', '', '');
  };
  return {
    follow,
    rest,
    /** Stops a settle where it is and returns that offset. */
    grab(): number {
      clearTimeout(timer);
      // The entrance animation would override the inline transform.
      for (const animation of panel.getAnimations?.() ?? []) animation.finish();
      if (!settling) return 0;
      settling = false;
      const matrix = /matrix\(([^)]+)\)/.exec(getComputedStyle(panel).transform);
      const offset = Number(matrix?.[1]?.split(',')[5] ?? 0);
      follow(offset);
      return offset;
    },
    settle() {
      if (still()) return rest();
      settling = true;
      paint(`transform ${SETTLE_MS}ms var(--ease-drawer)`, 'translateY(0px)', '1');
      timer = setTimeout(rest, SETTLE_MS);
    },
    dismiss(done: () => void) {
      const wait = still() ? 0 : CLOSE_MS;
      paint(wait ? `transform ${wait}ms ease-in` : 'none', 'translateY(100%)', '0');
      if (wait) timer = setTimeout(done, wait);
      else done();
    },
    stop: () => clearTimeout(timer),
  };
}

function attachDrag(panel: HTMLElement, scrim: HTMLElement | null, onDismissed: () => void) {
  const motion = sheetMotion(panel, scrim);
  // A sheet reopened during its exit still carries the drag's off-screen styles.
  motion.rest();
  let gesture: Gesture | undefined;
  let dismissing = false;

  const release = (now: number, cancelled: boolean) => {
    const done = gesture;
    gesture = undefined;
    if (!done?.dragging) return;
    const distance = Math.max(0, done.base + (done.trail.at(-1)?.y ?? done.y) - done.y);
    const velocity = flickVelocity(done.trail, now);
    if (cancelled || !shouldClose({ distance, velocity, height: panel.offsetHeight })) {
      motion.settle();
      return;
    }
    dismissing = true;
    motion.dismiss(onDismissed);
  };
  const start = (event: TouchEvent) => {
    const touch = event.touches[0];
    const target = event.target;
    if (dismissing || event.touches.length !== 1 || !touch) return;
    if (!(target instanceof Element) || target.closest(NO_DRAG)) return;
    const base = motion.grab();
    gesture = {
      x: touch.clientX,
      y: touch.clientY,
      base,
      target,
      dragging: base > 0,
      trail: [{ y: touch.clientY, t: event.timeStamp }],
    };
  };
  const decide = (current: Gesture, dx: number, dy: number) => {
    if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return;
    if (dy > Math.abs(dx) && scrolledToTop(current.target, panel)) current.dragging = true;
    else gesture = undefined;
  };
  const move = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!gesture || !touch) return;
    if (event.touches.length > 1) return release(event.timeStamp, true);
    const current = gesture;
    const dy = touch.clientY - current.y;
    if (!current.dragging) decide(current, touch.clientX - current.x, dy);
    if (!current.dragging) return;
    if (event.cancelable) event.preventDefault();
    current.trail = [
      ...current.trail.filter((point) => point.t >= event.timeStamp - FLICK_WINDOW_MS),
      { y: touch.clientY, t: event.timeStamp },
    ];
    motion.follow(Math.max(0, current.base + dy));
  };
  const end = (event: TouchEvent) => release(event.timeStamp, false);
  const cancel = (event: TouchEvent) => release(event.timeStamp, true);

  panel.addEventListener('touchstart', start, { passive: true });
  panel.addEventListener('touchmove', move, { passive: false });
  panel.addEventListener('touchend', end);
  panel.addEventListener('touchcancel', cancel);
  return {
    settle() {
      dismissing = false;
      motion.settle();
    },
    detach() {
      motion.stop();
      panel.removeEventListener('touchstart', start);
      panel.removeEventListener('touchmove', move);
      panel.removeEventListener('touchend', end);
      panel.removeEventListener('touchcancel', cancel);
    },
  };
}

/** Drag a bottom sheet down to close it, but only from content that is scrolled to its top. */
export function useSheetDrag(
  panelRef: RefObject<HTMLElement | null>,
  {
    enabled,
    onClose,
    scrimRef,
  }: {
    enabled: boolean;
    onClose: () => void;
    scrimRef?: RefObject<HTMLElement | null>;
  },
) {
  const close = useRef(onClose);
  close.current = onClose;
  const settle = useRef<(() => void) | undefined>(undefined);
  const [dismissed, setDismissed] = useState(0);

  useEffect(() => {
    const panel = panelRef.current;
    if (!enabled || !panel) return;
    const drag = attachDrag(panel, scrimRef?.current ?? null, () => {
      close.current();
      setDismissed((count) => count + 1);
    });
    settle.current = drag.settle;
    return () => {
      settle.current = undefined;
      drag.detach();
    };
  }, [enabled, panelRef, scrimRef]);

  // Runs after onClose has rendered: a sheet that is still enabled refused to close.
  useEffect(() => {
    if (dismissed) settle.current?.();
  }, [dismissed]);
}
