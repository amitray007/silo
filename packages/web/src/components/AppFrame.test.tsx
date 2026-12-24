import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../auth/AuthContext';
import { layoutMedia } from '../lib/breakpoints';
import { SettingsView } from '../routes/SettingsView';
import { makeLink } from '../test/fixtures';
import { ThemeProvider } from '../theme/ThemeProvider';
import { AppFrame } from './AppFrame';
import { useRowMenu } from './RowMenuContext';
import { useSearchSilo } from './SearchSiloContext';
import { useSidebarControl } from './SidebarControlContext';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Exercises menu and modal coordination through the real AppFrame. */
function EscapeProbe() {
  const { openMenuId, toggleMenu, openEdit } = useRowMenu();

  return (
    <div>
      <span>menu: {openMenuId ?? 'none'}</span>
      <button type="button" onClick={() => toggleMenu('row-1')}>
        open menu
      </button>
      <button
        type="button"
        onClick={() => openEdit(makeLink({ id: 'edit-1', url: 'https://example.com/x' }))}
      >
        open edit
      </button>
    </div>
  );
}

/** Echoes the current route's pathname into the DOM — lets a test assert the URL DIDN'T change after a click, not just what content rendered. */
function PathProbe() {
  const location = useLocation();
  return <span data-testid="current-path">{location.pathname}</span>;
}

/** What the Reader's selection toolbar does: ask the frame to open search with a phrase. */
function SearchSiloProbe() {
  const searchSilo = useSearchSilo();
  return (
    <button type="button" onClick={() => searchSilo('quoted passage')}>
      search silo
    </button>
  );
}

/** What a Reader tool does when it needs the room: borrow the sidebar's width, then give it back. */
function SidebarProbe() {
  const sidebar = useSidebarControl();
  return (
    <>
      <span>{sidebar.collapsed ? 'collapsed' : 'open'}</span>
      <button type="button" onClick={() => sidebar.setCollapsed(!sidebar.collapsed)}>
        borrow
      </button>
    </>
  );
}

function renderAppFrame(initialEntries: string[] = ['/']) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={initialEntries}>
          <AuthProvider>
            <Routes>
              <Route element={<AppFrame />}>
                <Route
                  path="/"
                  element={
                    <>
                      <PathProbe />
                      <div>outlet content</div>
                    </>
                  }
                />
                <Route path="/search-silo" element={<SearchSiloProbe />} />
                <Route path="/sidebar" element={<SidebarProbe />} />
                <Route path="/trash" element={<div>trash content</div>} />
                <Route path="/probe" element={<EscapeProbe />} />
                <Route path="/settings/:tab" element={<SettingsView />} />
              </Route>
            </Routes>
          </AuthProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe('AppFrame', () => {
  beforeEach(() => {
    // `AuthProvider`'s mount-time `GET /api/auth/check` also lands on this
    // mock — a Counts-shaped body has no `authRequired` key, so it classifies
    // as falsy/'open' (no gate), which is what every pre-existing test here
    // assumes (Sidebar renders unconditionally, no Log out row).
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ live: 0, trash: 0, purgeWindowDays: 30 })),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens the command palette with a phrase already typed, through the context', async () => {
    renderAppFrame(['/search-silo']);
    fireEvent.click(screen.getByRole('button', { name: 'search silo' }));
    const input = await screen.findByRole('combobox');
    expect((input as HTMLInputElement).value).toBe('quoted passage');
  });

  it('lets a tool collapse and restore the docked sidebar without saving the choice', () => {
    const wide = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('min-width'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    vi.stubGlobal('matchMedia', wide);
    localStorage.removeItem('silo.sidebarCollapsed');
    const { container } = renderAppFrame(['/sidebar']);
    const frame = container.querySelector('.silo-frame') as HTMLElement;
    expect(frame.dataset.collapsed).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'borrow' }));
    expect(frame.dataset.collapsed).toBe('true');
    expect(screen.getByText('collapsed')).toBeDefined();
    expect(localStorage.getItem('silo.sidebarCollapsed')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'borrow' }));
    expect(frame.dataset.collapsed).toBe('false');
  });

  it('still restores a borrowed sidebar when the window docks it again after a phone-width hand-back', () => {
    let docked = true;
    const listeners = new Set<() => void>();
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? docked : false;
        },
        media: query,
        addEventListener: (_: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
      })),
    );
    const { container } = renderAppFrame(['/sidebar']);
    const frame = container.querySelector('.silo-frame') as HTMLElement;
    fireEvent.click(screen.getByRole('button', { name: 'borrow' }));
    expect(frame.dataset.collapsed).toBe('true');
    // The window shrinks to a phone, and the tool hands the sidebar back there.
    docked = false;
    act(() => {
      for (const listener of listeners) listener();
    });
    fireEvent.click(screen.getByRole('button', { name: 'borrow' }));
    expect(frame.dataset.collapsed).toBe('true');
    // Back on a desktop the owed restore lands.
    docked = true;
    act(() => {
      for (const listener of listeners) listener();
    });
    expect(frame.dataset.collapsed).toBe('false');
  });

  it('renders the sidebar and the routed outlet content (the theme toggle now lives in Settings, not the sidebar)', () => {
    renderAppFrame();

    expect(screen.getAllByText('silo').length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: /library/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /^light$/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^dark$/i })).toBeNull();
    expect(screen.getByText('outlet content')).toBeDefined();
  });

  describe('Settings modal', () => {
    it('clicking the sidebar Settings nav item opens the modal, with the real theme toggle inside Preferences', async () => {
      renderAppFrame();

      fireEvent.click(screen.getByRole('link', { name: /settings/i }));
      expect(screen.getByRole('dialog', { name: 'Settings' })).toBeDefined();

      fireEvent.click(screen.getByRole('tab', { name: 'Preferences' }));
      expect(
        await screen.findByRole('button', { name: /^light$/i }, { timeout: 5000 }),
      ).toBeDefined();
      expect(screen.getByRole('button', { name: /^dark$/i })).toBeDefined();
    });

    it('keeps the outlet and URL behind the Settings modal', () => {
      renderAppFrame();
      fireEvent.click(screen.getByRole('link', { name: /settings/i }));
      expect(screen.getByRole('dialog', { name: 'Settings' })).toBeDefined();
      expect(screen.getByText('outlet content')).toBeDefined();
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(screen.getByTestId('current-path').textContent).toBe('/');
    });

    it('Escape returns from the Settings modal', () => {
      renderAppFrame();
      fireEvent.click(screen.getByRole('link', { name: /settings/i }));
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
      expect(screen.getByText('outlet content')).toBeDefined();
    });

    it('clicking inside the modal leaves Settings open', () => {
      renderAppFrame();
      fireEvent.click(screen.getByRole('link', { name: /settings/i }));
      fireEvent.click(screen.getByRole('dialog', { name: 'Settings' }));
      expect(screen.getByRole('dialog', { name: 'Settings' })).toBeDefined();
    });

    it('switches tabs via the underlined tab strip (opens on Plugins by default, matching v3)', async () => {
      renderAppFrame();

      fireEvent.click(screen.getByRole('link', { name: /settings/i }));
      expect((await screen.findAllByText('Hacker News')).length).toBeGreaterThan(0);
      expect(screen.queryByText(/plugins add inline detail/i)).toBeNull();

      fireEvent.click(screen.getByRole('tab', { name: 'Preferences' }));
      expect(await screen.findByText(/match the app to light or dark/i)).toBeDefined();

      fireEvent.click(screen.getByRole('tab', { name: 'Access' }));
      expect(
        await screen.findByText(/let an agent add, search, and read your links/i),
      ).toBeDefined();
    });

    it('opening Settings closes an already-open Edit modal (mutual exclusion — no two stacked scrim modals)', () => {
      renderAppFrame(['/probe']);

      // Open the Edit modal (via the probe's real useRowMenu().openEdit).
      fireEvent.click(screen.getByText('open edit'));
      expect(screen.getByRole('dialog', { name: /edit link/i })).toBeDefined();

      // Now open Settings from the sidebar — the Edit modal must close, so the
      // two focus-trapped scrim modals never coexist (each registers its own
      // capture-phase Escape listener; both open at once = double-close bugs).
      fireEvent.click(screen.getByRole('link', { name: /settings/i }));

      expect(screen.getByRole('dialog', { name: 'Settings' })).toBeDefined();
      expect(screen.queryByRole('dialog', { name: /edit link/i })).toBeNull();
    });
  });

  it('the ☰ button starts closed with correct a11y wiring', () => {
    renderAppFrame();

    const menuButton = screen.getByRole('button', { name: /open menu/i });
    expect(menuButton.getAttribute('aria-expanded')).toBe('false');
    expect(menuButton.getAttribute('aria-controls')).toBe('silo-drawer');

    const drawer = screen.getByLabelText('Sidebar');
    expect(drawer.getAttribute('data-open')).toBe('false');
    expect(drawer.id).toBe('silo-drawer');
  });

  it('opens the drawer on ☰ click, flipping aria-expanded and data-open', () => {
    renderAppFrame();

    const menuButton = screen.getByRole('button', { name: /open menu/i });
    fireEvent.click(menuButton);

    expect(menuButton.getAttribute('aria-expanded')).toBe('true');
    expect(menuButton.getAttribute('aria-label')).toMatch(/close menu/i);
    const drawer = screen.getByLabelText('Sidebar');
    expect(drawer.getAttribute('data-open')).toBe('true');
  });

  it('moves focus into the drawer when it opens', () => {
    renderAppFrame();

    fireEvent.click(screen.getByRole('button', { name: /open menu/i }));

    const drawer = screen.getByLabelText('Sidebar');
    expect(document.activeElement).toBe(drawer);
  });

  it('closes the phone drawer on Back', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === layoutMedia.phone,
      addEventListener() {},
      removeEventListener() {},
    }));
    renderAppFrame();
    fireEvent.click(screen.getByRole('button', { name: /open menu/i }));
    const drawer = screen.getByLabelText('Sidebar');
    expect(drawer.getAttribute('data-open')).toBe('true');
    act(() => window.history.back());
    await waitFor(() => expect(drawer.getAttribute('data-open')).toBe('false'));
  });

  it('closes the drawer on Escape and returns focus to the ☰ button', () => {
    renderAppFrame();

    const menuButton = screen.getByRole('button', { name: /open menu/i });
    fireEvent.click(menuButton);
    expect(screen.getByLabelText('Sidebar').getAttribute('data-open')).toBe('true');

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.getByLabelText('Sidebar').getAttribute('data-open')).toBe('false');
    expect(document.activeElement).toBe(menuButton);
  });

  it('closes the drawer when the scrim is clicked, returning focus to the ☰ button', () => {
    const { container } = renderAppFrame();

    const menuButton = screen.getByRole('button', { name: /open menu/i });
    fireEvent.click(menuButton);

    const scrim = container.querySelector('.silo-scrim');
    expect(scrim).not.toBeNull();
    fireEvent.click(scrim as Element);

    expect(screen.getByLabelText('Sidebar').getAttribute('data-open')).toBe('false');
    expect(menuButton.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(menuButton);
  });

  it('closes the drawer when a nav item is clicked (route change)', () => {
    renderAppFrame();

    fireEvent.click(screen.getByRole('button', { name: /open menu/i }));
    expect(screen.getByLabelText('Sidebar').getAttribute('data-open')).toBe('true');

    fireEvent.click(screen.getByRole('link', { name: /settings/i }));

    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeDefined();
    expect(screen.getByLabelText('Sidebar').getAttribute('data-open')).toBe('false');
  });

  describe('command palette mutual exclusion (review fix #1, plan 024)', () => {
    /** Routes fetch by path so the palette's own hooks (useTags/useSearchLinks/useLinksByTag/useInfiniteLinks) get sane, empty responses instead of the counts-shaped default every other AppFrame test uses — needed here because these tests actually open the palette, not just probe row-menu state. */
    /** The per-URL routing table for `mockAppFrameFetch`, split out purely to keep that function's cognitive complexity under the lint ceiling. */
    function respondToAppFrameUrl(url: string): Response {
      if (url.startsWith('/api/counts')) {
        return jsonResponse({ live: 0, trash: 0, purgeWindowDays: 30 });
      }
      if (url.startsWith('/api/tags')) {
        return jsonResponse({ tags: [] });
      }
      if (url.startsWith('/api/links')) {
        return jsonResponse({ links: [] });
      }
      return jsonResponse({ error: 'not_found', message: url }, 404);
    }

    function mockAppFrameFetch() {
      vi.mocked(fetch).mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        return Promise.resolve(respondToAppFrameUrl(url));
      });
    }

    function pressCmdK() {
      fireEvent.keyDown(document, { key: 'k', metaKey: true });
    }

    it('opening the palette (⌘K) while the row ⋯ menu is open closes the menu', () => {
      mockAppFrameFetch();
      renderAppFrame(['/probe']);

      fireEvent.click(screen.getByText('open menu'));
      expect(screen.getByText('menu: row-1')).toBeDefined();

      pressCmdK();

      expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeDefined();
      expect(screen.getByText('menu: none')).toBeDefined();
    });

    it('⌘K while the Edit modal is open does NOT open the palette (the palette yields to a real ModalShell overlay, never stacking two)', () => {
      mockAppFrameFetch();
      renderAppFrame(['/probe']);

      fireEvent.click(screen.getByText('open edit'));
      expect(screen.getByRole('dialog', { name: /edit/i })).toBeDefined();

      pressCmdK();

      // Still exactly ONE dialog — Edit, untouched. The palette never
      // stacked on top (which would have meant two ModalShell instances,
      // each with its own capture-phase Escape listener, fighting).
      const dialogs = screen.getAllByRole('dialog');
      expect(dialogs).toHaveLength(1);
      expect(dialogs[0]?.getAttribute('aria-label')).toMatch(/edit/i);
    });

    it('⌘K still opens search beside an open reader dock sheet', () => {
      mockAppFrameFetch();
      const { container } = renderAppFrame();
      const sheet = document.createElement('div');
      sheet.className = 'silo-type-sheet';
      sheet.setAttribute('role', 'dialog');
      container.append(sheet);
      pressCmdK();
      expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeDefined();
    });

    it('⌘K does nothing while the Settings modal is open', () => {
      mockAppFrameFetch();
      renderAppFrame();
      fireEvent.click(screen.getByRole('link', { name: /settings/i }));
      pressCmdK();
      expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull();
      expect(screen.getByRole('dialog', { name: 'Settings' })).toBeDefined();
    });

    it('opening Settings closes the previous search palette', () => {
      mockAppFrameFetch();
      renderAppFrame();
      pressCmdK();
      fireEvent.click(screen.getByRole('link', { name: /settings/i }));
      expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull();
      expect(screen.getByRole('dialog', { name: 'Settings' })).toBeDefined();
    });
  });

  it('closes the row menu on Escape', () => {
    renderAppFrame(['/probe']);
    fireEvent.click(screen.getByText('open menu'));
    expect(screen.getByText('menu: row-1')).toBeDefined();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByText('menu: none')).toBeDefined();
  });
});

describe('AppFrame notices', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const paste = (text: string) =>
    fireEvent.paste(document.body, { clipboardData: { getData: () => text } });

  it('names the host when a page-wide paste fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === 'POST'
          ? jsonResponse({ error: 'internal_error', message: 'boom' }, 500)
          : jsonResponse({ live: 0, trash: 0, purgeWindowDays: 30 }),
      ),
    );
    renderAppFrame();

    paste('https://example.com/article');

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("Couldn't save example.com");
  });

  it('says a paste made offline is waiting, until it is sent', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse({ live: 0, trash: 0, purgeWindowDays: 30 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    renderAppFrame();
    onlineManager.setOnline(false);
    try {
      paste('https://example.com/article');
      await screen.findByText('Waiting for connection');
    } finally {
      onlineManager.setOnline(true);
    }
    await waitFor(() => expect(screen.queryByText('Waiting for connection')).toBeNull());
  });
});
