import { useEffect } from 'react';
import { useOverlayHistory } from './overlayHistory';

/** Article navigation waits for the overlay's Back, so it cannot land on the next article. */
export { afterOverlayHistory as afterDockHistory } from './overlayHistory';

/** Dock controls leave selections in chat and elsewhere untouched. */
export function clearArticleSelection(prose: HTMLElement | null) {
  const selection = window.getSelection();
  if (selection?.rangeCount && prose?.contains(selection.getRangeAt(0).commonAncestorContainer))
    selection.removeAllRanges();
}

/** One same-URL entry protects the reader while any dock overlay is open. */
export function useDockHistory(open: boolean, onClose: () => void, prose: HTMLElement | null) {
  useEffect(() => {
    if (open) clearArticleSelection(prose);
  }, [open, prose]);
  useOverlayHistory(open, onClose);
}
