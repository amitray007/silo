import {
  type FormEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useCaptureLink } from '../api/hooks';
import { layoutMedia, useMediaQuery } from '../lib/breakpoints';
import { looksLikeUrl } from '../lib/url';
import { CaptureClientLogo } from './CaptureClientLogo';
import { MenuPresence, useMenuClosing } from './MenuPresence';
import { PhoneSheet } from './PhoneSheet';
import { RowPopover } from './RowPopover';
import { ReaderIcon } from './reader/ReaderIcon';

function CaptureSheet({
  children,
  panelRef,
  onClose,
}: {
  children: ReactNode;
  panelRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
}) {
  const closing = useMenuClosing();
  return (
    <PhoneSheet
      label="Paste to save"
      className="silo-capture-sheet"
      panelRef={panelRef}
      closing={closing}
      onClose={onClose}
    >
      {children}
    </PhoneSheet>
  );
}

export function PasteCaptureButton({ tags }: { tags?: string[] }) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [message, setMessage] = useState('');
  const capture = useCaptureLink();
  const phone = useMediaQuery(layoutMedia.phone);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const popover = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => setAnchor(trigger.current), []);
  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    const pointer = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!root.current?.contains(target) && !popover.current?.contains(target)) setOpen(false);
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(false);
    };
    document.addEventListener('mousedown', pointer);
    document.addEventListener('keydown', keyboard, true);
    return () => {
      document.removeEventListener('mousedown', pointer);
      document.removeEventListener('keydown', keyboard, true);
      trigger.current?.focus();
    };
  }, [open]);
  // The phone keyboard resizes the page (interactive-widget=resizes-content), which RowPopover
  // treats as a dismiss; keep the popover while the user types in it.
  const closePopover = useCallback(() => {
    if (!popover.current?.contains(document.activeElement)) setOpen(false);
  }, []);
  function save(text: string) {
    if (capture.isPending) return;
    const value = text.trim();
    if (!looksLikeUrl(value)) {
      setMessage("That doesn't look like a link");
      return;
    }
    setMessage('');
    capture.mutate(tags ? { url: value, tags } : { url: value }, {
      onSuccess: () => {
        setUrl('');
        setMessage('Saved');
      },
      onError: () => setMessage("Couldn't save that link. Try again."),
    });
  }
  async function paste() {
    try {
      if (!navigator.clipboard?.readText) {
        setMessage('Clipboard access blocked');
        return;
      }
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        setMessage('Clipboard is empty');
        return;
      }
      save(text);
    } catch {
      setMessage('Clipboard access blocked');
    }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    save(url);
  }
  const entry = (
    <>
      <div className="silo-capture-entry">
        <form className="silo-capture-form" onSubmit={submit}>
          <input
            ref={input}
            className="silo-field"
            aria-label="Link URL"
            placeholder="Paste or type a link"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
          <button
            type="submit"
            className="silo-reader-iconbtn silo-capture-submit"
            aria-label="Save link"
            disabled={capture.isPending || !url.trim()}
          >
            <ReaderIcon name="arrowUpRight" />
          </button>
        </form>
        {message && (
          <p className="silo-capture-message" role={message === 'Saved' ? 'status' : 'alert'}>
            {message}
          </p>
        )}
      </div>
      <button
        type="button"
        className="silo-menu-item silo-capture-paste"
        onClick={paste}
        disabled={capture.isPending}
      >
        <span className="silo-menu-icon">
          <ReaderIcon name="clipboard" />
        </span>
        Paste from clipboard
      </button>
      <div className="silo-menu-separator" />
      <p className="silo-capture-section">Apps &amp; extensions</p>
      <a
        className="silo-menu-item"
        href="https://github.com/amitray007/silo/releases?q=chrome-v&expanded=true"
        target="_blank"
        rel="noopener noreferrer"
      >
        <CaptureClientLogo client="chrome" />
        Chrome extension
      </a>
      <a
        className="silo-menu-item"
        href="https://github.com/amitray007/silo/releases?q=raycast-v&expanded=true"
        target="_blank"
        rel="noopener noreferrer"
      >
        <CaptureClientLogo client="raycast" />
        Raycast
      </a>
      <a
        className="silo-menu-item"
        href="https://github.com/amitray007/silo#clients"
        target="_blank"
        rel="noopener noreferrer"
      >
        <span className="silo-menu-icon">
          <ReaderIcon name="terminal" />
        </span>
        Command line
      </a>
    </>
  );
  return (
    <div className="silo-capture" ref={root}>
      <button
        type="button"
        ref={trigger}
        className="silo-reader-iconbtn silo-add-trigger"
        aria-label="Add link"
        title="Add link"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          setMessage('');
        }}
      >
        <ReaderIcon name="plus" />
      </button>
      {/* The portal escapes a narrow list column, which would clip the popover. */}
      <RowPopover anchor={anchor} onDismiss={closePopover}>
        <MenuPresence>
          {open &&
            (phone ? (
              <CaptureSheet panelRef={popover} onClose={() => setOpen(false)}>
                {entry}
              </CaptureSheet>
            ) : (
              <div
                ref={popover}
                role="dialog"
                aria-label="Paste to save"
                className="silo-popover silo-menu-surface silo-capture-popover"
                data-reader-menu
              >
                <div className="silo-capture-heading">
                  <p className="silo-capture-title">Paste to save</p>
                  <p className="silo-capture-hint">
                    Press <kbd>⌘V</kbd> anywhere on this page to save a link.
                  </p>
                </div>
                {entry}
              </div>
            ))}
        </MenuPresence>
      </RowPopover>
    </div>
  );
}
