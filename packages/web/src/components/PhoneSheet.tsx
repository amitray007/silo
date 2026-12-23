import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useOverlayHistory } from '../lib/overlayHistory';
import { rememberOpener } from '../lib/sheetOpener';
import { useEscapeLayer } from '../lib/useEscapeLayer';
import { useSheetDrag } from '../lib/useSheetDrag';
import { trapDialogTab } from './ModalShell';
import { ReaderIcon } from './reader/ReaderIcon';

const FIRST_CONTROL = ':is(input, textarea, button:not(:disabled), a[href]):not(.silo-sheet-close)';

function useSheetFocus(panelRef: RefObject<HTMLElement | null>, initialFocus: 'panel' | 'first') {
  // Read during the first render, before a child can take focus.
  const [trigger] = useState(() => document.activeElement);
  const initial = useRef(initialFocus);
  useEffect(() => {
    const panel = panelRef.current;
    if (panel && trigger) rememberOpener(panel, trigger);
    const first =
      initial.current === 'first' ? panel?.querySelector<HTMLElement>(FIRST_CONTROL) : undefined;
    (first ?? panel)?.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      const free = !active || active === document.body || panel?.contains(active);
      if (free && trigger instanceof HTMLElement && trigger.isConnected)
        trigger.focus({ preventScroll: true });
    };
  }, [panelRef, trigger]);
}

/** The one phone bottom sheet: scrim, title, focus, Escape, Back and drag to close. */
export function PhoneSheet({
  children,
  label,
  heading,
  role = 'dialog',
  id,
  className = '',
  container = document.body,
  panelRef,
  closing = false,
  onClose,
  onKeyDown,
  initialFocus = 'panel',
}: {
  children: ReactNode;
  label: string;
  heading?: ReactNode;
  role?: 'dialog' | 'menu';
  id?: string | undefined;
  className?: string;
  container?: Element;
  panelRef?: RefObject<HTMLDivElement | null>;
  closing?: boolean;
  onClose: () => void;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  initialFocus?: 'panel' | 'first';
}) {
  const own = useRef<HTMLDivElement>(null);
  const ref = panelRef ?? own;
  const scrimRef = useRef<HTMLButtonElement>(null);
  useSheetFocus(ref, initialFocus);
  useEscapeLayer(!closing, onClose);
  useOverlayHistory(!closing, onClose);
  useSheetDrag(ref, { enabled: !closing, onClose, scrimRef });

  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: only keeps outside-click listeners of the sheet or menu below from also closing.
    // biome-ignore lint/a11y/useKeyWithClickEvents: same guard, not a control.
    <div
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      className="silo-menu-sheet-layer"
      data-closing={closing}
      // The scrim belongs to the sheet: a surface below must not read it as an outside press.
      data-reader-menu={closing ? undefined : true}
      aria-hidden={closing || undefined}
      inert={closing}
    >
      <button
        ref={scrimRef}
        type="button"
        className="silo-menu-scrim"
        aria-label="Close menu"
        tabIndex={-1}
        onClick={onClose}
      />
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: both supported roles, menu and dialog, accept aria-label and aria-modal. */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: both allowed roles are interactive, with keyboard focus management. */}
      <div
        ref={ref}
        id={id}
        className={`silo-popover silo-menu-surface silo-sheet ${className}`}
        role={role}
        aria-label={label}
        aria-modal="true"
        tabIndex={-1}
        data-reader-menu={closing ? undefined : true}
        data-closing={closing}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (event.key !== 'Tab') return;
          // A nested sheet bubbles here through its portal; only the newest one traps.
          event.stopPropagation();
          trapDialogTab(event);
        }}
      >
        <div className="silo-menu-grab" />
        <div className="silo-sheet-bar">
          {heading ?? <h2 className="silo-sheet-title">{label}</h2>}
          <button type="button" className="silo-sheet-close" aria-label="Close" onClick={onClose}>
            <ReaderIcon name="close" />
          </button>
        </div>
        {children}
      </div>
    </div>,
    container,
  );
}
