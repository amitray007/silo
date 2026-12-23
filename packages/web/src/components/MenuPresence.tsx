import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import { layoutMedia } from '../lib/breakpoints';

const ClosingContext = createContext(false);
export function useMenuClosing() {
  return useContext(ClosingContext);
}

/** Retain closing menus for their exit (100ms fade, 200ms phone sheet slide), with interaction disabled immediately. */
export function MenuPresence({ children }: { children: ReactNode }) {
  const present = Boolean(children);
  const previous = useRef(children);
  const [mounted, setMounted] = useState(present);
  if (present) previous.current = children;
  if (present && !mounted) setMounted(true);
  useEffect(() => {
    if (present) return;
    const exit = matchMedia(layoutMedia.phone).matches ? 200 : 100;
    const timer = setTimeout(() => setMounted(false), exit);
    return () => clearTimeout(timer);
  }, [present]);
  if (!present && !mounted) return null;
  return (
    <ClosingContext.Provider value={!present}>
      <span
        className="silo-menu-presence"
        data-closing={!present}
        aria-hidden={!present || undefined}
        inert={!present}
      >
        {present ? children : previous.current}
      </span>
    </ClosingContext.Provider>
  );
}
