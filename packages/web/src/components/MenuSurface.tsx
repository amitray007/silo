import { type ReactNode, useEffect, useRef } from 'react';
import type { LinkJson } from '../api/types';
import { layoutMedia } from '../lib/breakpoints';
import { deriveDomain, deriveTitleFromUrl } from '../lib/url';
import { useEscapeLayer } from '../lib/useEscapeLayer';
import { useSheetDrag } from '../lib/useSheetDrag';
import { Chip } from './Chip';
import { useMenuClosing } from './MenuPresence';
import { PhoneSheet } from './PhoneSheet';

export function LinkIdentity({ link }: { link: LinkJson }) {
  const domain = deriveDomain(link.url);
  return (
    <div className="silo-menu-heading">
      <Chip domain={domain} size={18} />
      <div>
        <div className="silo-menu-title">{link.title || deriveTitleFromUrl(link.url)}</div>
        <div className="silo-menu-domain">{domain}</div>
      </div>
    </div>
  );
}

/** Arrow navigation is shared by menus and tag suggestions. */
function moveMenuFocus(event: React.KeyboardEvent<HTMLElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(
      'button:not(:disabled):not(.silo-sheet-close), a[href], [data-menu-readonly]',
    ),
  );
  if (!rows.length) return;
  event.preventDefault();
  event.stopPropagation();
  const current = rows.indexOf(document.activeElement as HTMLElement);
  const index =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? rows.length - 1
        : (current + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
  rows[index]?.focus({ preventScroll: true });
}

function refreshShortcut(event: React.KeyboardEvent<HTMLElement>): void {
  if (
    event.key.toLowerCase() !== 'r' ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey
  )
    return;
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
    return;
  const refresh = event.currentTarget.querySelector<HTMLButtonElement>(
    'button[data-shortcut="r"]:not(:disabled)',
  );
  if (!refresh) return;
  event.preventDefault();
  event.stopPropagation();
  refresh.click();
}

export function MenuSurface({
  children,
  className = '',
  onClose,
  link,
  onMouseEnter,
  onMouseLeave,
  sheet = true,
  dragToClose = false,
  role = 'menu',
  label = 'Link actions',
}: {
  children: ReactNode;
  sheet?: boolean;
  /** A surface that stays in place on phones can still be dragged down to close. */
  dragToClose?: boolean;
  role?: 'menu' | 'dialog';
  label?: string;
  className?: string;
  onClose: () => void;
  link?: LinkJson | undefined;
  onMouseEnter?: (() => void) | undefined;
  onMouseLeave?: (() => void) | undefined;
}) {
  const closing = useMenuClosing();
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  const triggerRef = useRef<Element | null>(null);
  close.current = onClose;
  // Escape closes the newest layer first, in the order the shared stack keeps (notes lane,
  // popovers, dialogs and menus alike). A phone sheet brings its own layer and focus handling.
  const phone = sheet && matchMedia(layoutMedia.phone).matches;
  useEscapeLayer(!closing && !phone, () => close.current());
  useSheetDrag(ref, {
    enabled: dragToClose && !closing && matchMedia(layoutMedia.phone).matches,
    onClose,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: setup belongs to the opening; a rerun would steal focus.
  useEffect(() => {
    const trigger = document.activeElement;
    triggerRef.current = trigger;
    const panel = ref.current;
    const boundary = panel?.parentElement?.classList.contains('silo-menu-presence')
      ? panel.parentElement.parentElement
      : panel?.parentElement;
    if (!phone)
      (
        panel?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ??
        panel?.querySelector<HTMLElement>('input, button:not(:disabled), a[href]')
      )?.focus({ preventScroll: true });
    const pointer = (event: MouseEvent) => {
      if (
        !(event.target instanceof Element && event.target.closest('[data-reader-menu]')) &&
        !panel?.contains(event.target as Node) &&
        !boundary?.contains(event.target as Node)
      )
        close.current();
    };
    document.addEventListener('mousedown', pointer);
    return () => {
      document.removeEventListener('mousedown', pointer);
      if (
        !phone &&
        trigger instanceof HTMLElement &&
        trigger.isConnected &&
        (!document.activeElement ||
          document.activeElement === document.body ||
          panel?.contains(document.activeElement))
      )
        trigger.focus({ preventScroll: true });
    };
  }, []);
  if (phone)
    return (
      <PhoneSheet
        label={label}
        heading={link && <LinkIdentity link={link} />}
        role={role}
        className={className}
        panelRef={ref}
        closing={closing}
        onClose={onClose}
        onKeyDown={(event) => {
          refreshShortcut(event);
          moveMenuFocus(event);
        }}
      >
        {children}
      </PhoneSheet>
    );
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: both supported roles, menu and dialog, accept an accessible label.
    <div
      className={`silo-popover silo-menu-surface ${className}`}
      role={role}
      aria-label={label}
      ref={ref}
      data-reader-menu={closing ? undefined : true}
      data-closing={closing}
      aria-hidden={closing || undefined}
      inert={closing}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onKeyDown={(event) => {
        refreshShortcut(event);
        moveMenuFocus(event);
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
        if (role === 'menu' && event.key === 'Tab') {
          event.preventDefault();
          onClose();
          if (triggerRef.current instanceof HTMLElement)
            triggerRef.current.focus({ preventScroll: true });
        }
      }}
    >
      <div className="silo-menu-grab" />
      {link && <LinkIdentity link={link} />}
      {children}
    </div>
  );
}

export function MenuAction({
  children,
  icon,
  shortcut,
  danger = false,
  href,
  onClick,
  disabled = false,
  pressed,
  title,
}: {
  children: ReactNode;
  icon: ReactNode;
  shortcut?: string;
  danger?: boolean;
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
  pressed?: boolean;
  title?: string | undefined;
}) {
  const content = (
    <>
      <span className="silo-menu-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="silo-menu-label">{children}</span>
      {shortcut && (
        <span className="silo-menu-shortcut" aria-hidden="true">
          <kbd>{shortcut}</kbd>
        </span>
      )}
    </>
  );
  const className = `silo-menu-item${danger ? ' silo-menu-danger' : ''}`;
  return href ? (
    <a
      role="menuitem"
      className={className}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={onClick}
    >
      {content}
    </a>
  ) : (
    <button
      type="button"
      role="menuitem"
      className={className}
      onClick={onClick}
      disabled={disabled}
      data-shortcut={shortcut}
      title={title}
      aria-current={pressed ? 'true' : undefined}
    >
      {content}
    </button>
  );
}
