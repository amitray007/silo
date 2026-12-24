import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Outlet, useLocation, useMatch } from 'react-router';
import { layoutMedia, useMediaQuery } from '../lib/breakpoints';
import { useOverlayHistory } from '../lib/overlayHistory';
import { useChatViewport } from '../lib/useChatViewport';
import { useCommandPalette } from '../lib/useCommandPalette';
import { isTextEntryElement, usePasteCapture } from '../lib/usePasteCapture';
import { ThemeSettingsSync } from '../theme/ThemeSettingsSync';
import { CommandPalette } from './CommandPalette';
import { EditModal } from './EditModal';
import { HoverPreviewProvider } from './HoverPreviewContext';
import { MobileBar } from './MobileBar';
import { NoticeHost } from './NoticeHost';
import { ReaderSettingsSync } from './ReaderSettingsSync';
import { RowMenuProvider, useRowMenu } from './RowMenuContext';
import { ReaderIcon } from './reader/ReaderIcon';
import { SearchSiloContext } from './SearchSiloContext';
import { SettingsProvider, useSettings } from './SettingsContext';
import { SettingsModal } from './SettingsModal';
import { Sidebar } from './Sidebar';
import { type SidebarControl, SidebarControlContext } from './SidebarControlContext';

const DRAWER_ID = 'silo-drawer';
const COLLAPSED_KEY = 'silo.sidebarCollapsed';

function RowMenuLayer({
  palette,
  drawerOpen,
}: {
  palette: ReturnType<typeof useCommandPalette>;
  drawerOpen: boolean;
}) {
  const { openMenuId, closeMenu, editingLink, editingFocus, closeEdit } = useRowMenu();
  const { open: settingsOpen } = useSettings();
  useEffect(() => {
    if (settingsOpen && editingLink) {
      closeEdit();
    }
  }, [settingsOpen, editingLink, closeEdit]);
  useEffect(() => {
    if (editingLink && palette.open) {
      palette.closePalette();
    }
  }, [editingLink, palette.open, palette.closePalette]);
  useEffect(() => {
    if ((palette.open || drawerOpen) && openMenuId !== null) {
      closeMenu();
    }
  }, [palette.open, drawerOpen, openMenuId, closeMenu]);
  useEffect(() => {
    if (openMenuId === null) return;
    const onMouseDown = () => closeMenu();
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [openMenuId, closeMenu]);
  useEffect(() => {
    if (openMenuId === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (
        palette.open ||
        drawerOpen ||
        document.querySelector('[role="dialog"], [role="alertdialog"], [data-reader-menu]')
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeMenu();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [openMenuId, closeMenu, palette.open, drawerOpen]);
  return editingLink ? (
    <EditModal key={editingLink.id} link={editingLink} focus={editingFocus} />
  ) : null;
}

function SettingsLayer({
  palette,
  closeDrawer,
}: {
  palette: ReturnType<typeof useCommandPalette>;
  closeDrawer: () => void;
}) {
  const { open } = useSettings();
  const { closeMenu } = useRowMenu();
  useEffect(() => {
    if (!open) return;
    palette.closePalette();
    closeMenu();
    closeDrawer();
  }, [open, palette.closePalette, closeMenu, closeDrawer]);
  return open ? <SettingsModal /> : null;
}

function initialCollapsed() {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === 'true';
  } catch {
    return false;
  }
}

function trapDrawerTab(event: KeyboardEvent, nav: HTMLElement | null) {
  if (event.key !== 'Tab') return;
  const elements = nav?.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input');
  const first = elements?.[0];
  const last = elements?.[elements.length - 1];
  if (event.shiftKey && (document.activeElement === first || document.activeElement === nav)) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first?.focus();
  }
}

export function AppFrame() {
  useChatViewport();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const drawerWasOpen = useRef(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  // On a phone the drawer also opens from the collection menu's Manage tags; focus returns to
  // whichever control opened it.
  const openedByButton = useRef(false);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const location = useLocation();
  const previousPath = useRef(location.pathname);
  const currentTag = useMatch('/tags/:name')?.params.name;
  usePasteCapture(currentTag);
  const commandPalette = useCommandPalette();
  const { setQ, openPalette } = commandPalette;
  const searchSilo = useCallback(
    (phrase: string) => {
      setQ(phrase);
      openPalette();
    },
    [setQ, openPalette],
  );
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  const phone = useMediaQuery(layoutMedia.phone);
  useOverlayHistory(phone && drawerOpen, closeDrawer);
  const toggleSidebar = useCallback(() => {
    if (!matchMedia(layoutMedia.sidebar).matches) {
      closeDrawer();
      return;
    }
    setCollapsed((current) => {
      const next = !current;
      try {
        localStorage.setItem(COLLAPSED_KEY, String(next));
      } catch {
        /* Storage may be unavailable. */
      }
      return next;
    });
  }, [closeDrawer]);
  // A tool that borrowed the sidebar may hand it back while the window is too narrow to dock it
  // (a resize to a phone). The restore is owed until the sidebar docks again.
  const restoreOwed = useRef(false);
  const collapseSidebar = useCallback((next: boolean) => {
    const docked = matchMedia(layoutMedia.sidebar).matches;
    if (next) {
      if (docked) setCollapsed(true);
      return;
    }
    restoreOwed.current = !docked;
    if (docked) setCollapsed(false);
  }, []);
  const sidebarControl = useMemo<SidebarControl>(
    () => ({
      collapsed,
      freedWidth: () =>
        collapsed || !matchMedia(layoutMedia.sidebar).matches
          ? 0
          : (sidebarRef.current?.getBoundingClientRect().width ?? 0),
      setCollapsed: collapseSidebar,
    }),
    [collapsed, collapseSidebar],
  );
  const showSidebar = () => {
    if (drawerOpen) {
      closeDrawer();
      return;
    }
    if (matchMedia(layoutMedia.sidebar).matches) {
      toggleSidebar();
      return;
    }
    setDrawerOpen(true);
  };

  useEffect(() => {
    if (previousPath.current !== location.pathname) {
      previousPath.current = location.pathname;
      setDrawerOpen(false);
      commandPalette.closePalette();
    }
  }, [location.pathname, commandPalette.closePalette]);
  useEffect(() => {
    const wide = matchMedia(layoutMedia.sidebar);
    const onChange = () => {
      setDrawerOpen(false);
      if (wide.matches && restoreOwed.current) {
        restoreOwed.current = false;
        setCollapsed(false);
      }
    };
    wide.addEventListener('change', onChange);
    return () => wide.removeEventListener('change', onChange);
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isTextEntryElement(event.target) ||
        isTextEntryElement(document.activeElement) ||
        document.querySelector('[role="dialog"], [role="alertdialog"], [data-reader-menu]')
      )
        return;
      if (event.key === '[') {
        event.preventDefault();
        if (matchMedia(layoutMedia.sidebar).matches) toggleSidebar();
        else setDrawerOpen((open) => !open);
      }
      if (event.key === 'n') {
        event.preventDefault();
        commandPalette.openPalette();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [toggleSidebar, commandPalette.openPalette]);
  useEffect(() => {
    if (!drawerOpen) {
      if (drawerWasOpen.current && !document.querySelector('[role="dialog"], [role="alertdialog"]'))
        (openedByButton.current || !matchMedia(layoutMedia.phone).matches
          ? menuButtonRef.current
          : document.querySelector<HTMLElement>('.silo-collection-trigger')
        )?.focus();
      drawerWasOpen.current = false;
      openedByButton.current = false;
      return;
    }
    drawerWasOpen.current = true;
    sidebarRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [data-reader-menu]'))
        return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeDrawer();
      }
      trapDrawerTab(event, sidebarRef.current);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [drawerOpen, closeDrawer]);

  return (
    <SettingsProvider>
      <ThemeSettingsSync />
      <ReaderSettingsSync />
      <SearchSiloContext.Provider value={searchSilo}>
        <SidebarControlContext.Provider value={sidebarControl}>
          <HoverPreviewProvider>
            <RowMenuProvider>
              <div className="silo-frame" data-collapsed={collapsed}>
                <div className="silo-band">
                  <button
                    type="button"
                    tabIndex={-1}
                    className="silo-scrim"
                    data-open={drawerOpen}
                    aria-hidden="true"
                    onClick={closeDrawer}
                  />
                  <Sidebar
                    id={DRAWER_ID}
                    ref={sidebarRef}
                    open={drawerOpen}
                    onNavigate={closeDrawer}
                    onOpenSearch={() => {
                      closeDrawer();
                      commandPalette.openPalette();
                    }}
                    onToggleSidebar={toggleSidebar}
                  />
                  <main className="silo-content" inert={drawerOpen}>
                    <button
                      ref={menuButtonRef}
                      type="button"
                      className="silo-list-menu silo-reader-iconbtn"
                      aria-label={drawerOpen ? 'Close menu' : 'Open menu'}
                      aria-expanded={drawerOpen}
                      aria-controls={DRAWER_ID}
                      onClick={() => {
                        openedByButton.current = true;
                        showSidebar();
                      }}
                    >
                      <ReaderIcon name="sidebar" />
                    </button>
                    <Outlet context={{ showSidebar, sidebarHidden: collapsed }} />
                    <MobileBar onSearch={commandPalette.openPalette} />
                  </main>
                  <RowMenuLayer palette={commandPalette} drawerOpen={drawerOpen} />
                </div>
                <NoticeHost />
                <CommandPalette palette={commandPalette} />
                <SettingsLayer palette={commandPalette} closeDrawer={closeDrawer} />
              </div>
            </RowMenuProvider>
          </HoverPreviewProvider>
        </SidebarControlContext.Provider>
      </SearchSiloContext.Provider>
    </SettingsProvider>
  );
}
