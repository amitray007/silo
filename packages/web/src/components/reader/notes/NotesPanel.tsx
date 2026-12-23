import { type ReactNode, useContext, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { PhoneSheet } from '../../PhoneSheet';
import { DockHostContext } from '../dock/DockHostContext';
import { ReaderIcon } from '../ReaderIcon';

type Props = {
  children: ReactNode;
  container: HTMLElement;
  focusId: string | null;
  onClose: () => void;
};

/** The notes list as a phone sheet, opened on the note whose marker was tapped. */
function NotesSheet({ children, container, focusId, onClose }: Props) {
  const sheet = useRef<HTMLDivElement>(null);
  // The note editor portals here too: in one container the newer sheet paints on top.
  const dockHost = useContext(DockHostContext).element;
  useEffect(() => {
    const panel = sheet.current;
    if (!focusId || !panel) return;
    const target = panel.querySelector<HTMLElement>(`[data-note="${CSS.escape(focusId)}"]`);
    if (!target) return;
    const bar = panel.querySelector<HTMLElement>('.silo-sheet-bar')?.offsetHeight ?? 0;
    panel.scrollTop +=
      target.getBoundingClientRect().top - panel.getBoundingClientRect().top - bar - 8;
  }, [focusId]);

  return (
    <PhoneSheet
      label="Notes"
      className="silo-notes-sheet"
      container={dockHost ?? container}
      panelRef={sheet}
      onClose={() => {
        // Unmounting fires no blur: a note still being typed saves first.
        if (document.activeElement instanceof HTMLTextAreaElement) document.activeElement.blur();
        onClose();
      }}
    >
      <div className="silo-lane-overlay-body" data-notes-lane>
        {children}
      </div>
    </PhoneSheet>
  );
}

/** What the lane puts in the pane itself: its close button, and the list when nothing fits. */
export function NotesPanel({
  phone,
  open,
  overlay,
  ...props
}: Props & { phone: boolean; open: boolean; overlay: boolean }) {
  if (phone) return overlay ? <NotesSheet {...props} /> : null;
  const { children, container, onClose } = props;
  return (
    <>
      {open &&
        createPortal(
          <button
            type="button"
            className="silo-lane-close"
            data-notes-open
            aria-label="Close notes"
            title="Close notes (Esc)"
            onClick={onClose}
          >
            <ReaderIcon name="close" size={16} />
          </button>,
          container,
        )}
      {overlay &&
        createPortal(
          <aside className="silo-lane-overlay" aria-label="Notes" data-notes-lane>
            <div className="silo-lane-overlay-body">{children}</div>
          </aside>,
          container,
        )}
    </>
  );
}
