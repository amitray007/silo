import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { emitAuthCleared } from './api/auth';
import { ThemeProvider } from './theme/ThemeProvider';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function renderApp(initialEntries: string[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={initialEntries}>
          <App />
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe('App routing', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = String(input);
        // `AuthProvider`'s mount-time check — `authRequired: false` (no
        // `SILO_API_TOKEN` on this "deployment") so these route tests render
        // the app immediately, unaffected by the auth gate added in plan 030.
        if (url.includes('/api/auth/check')) {
          return Promise.resolve(jsonResponse({ authRequired: false }));
        }
        if (url === '/api/tags') return Promise.resolve(jsonResponse({ tags: [] }));
        if (url.includes('/api/links') || url.includes('/api/trash')) {
          return Promise.resolve(jsonResponse({ links: [] }));
        }
        return Promise.resolve(jsonResponse({ live: 128, trash: 2, purgeWindowDays: 30 }));
      }),
    );
  });

  afterEach(() => {
    localStorage.removeItem('silo.sidebarCollapsed');
    vi.unstubAllGlobals();
  });

  it('renders the Library view (and its active nav item) at /', async () => {
    renderApp(['/']);
    // Both the sidebar and list header show the server total.
    await waitFor(() => expect(screen.getAllByText('128')).toHaveLength(1));
    await waitFor(() => expect(screen.getByText('Nothing saved yet')).toBeDefined());
    expect(screen.getByRole('heading', { name: 'Library' })).toBeDefined();
    const libraryLink = screen.getByRole('link', { name: /library/i });
    expect(libraryLink.getAttribute('aria-current')).toBe('page');
  });

  it('renders the Trash view + active nav item at /trash', async () => {
    // The Library/Trash switcher only shows while the sidebar is collapsed.
    localStorage.setItem('silo.sidebarCollapsed', 'true');
    renderApp(['/trash']);
    await waitFor(() => expect(screen.getByText('Trash is empty')).toBeDefined());
    fireEvent.click(
      screen.getByRole('heading', { name: 'Trash' }).querySelector('button') as HTMLButtonElement,
    );
    expect(screen.getByRole('menuitem', { name: /Library/ })).toBeDefined();
    expect(screen.getByRole('menuitem', { name: /Trash/ })).toBeDefined();
  });

  it('renders the tag-scoped Library view (title + empty state) at /tags/:name', async () => {
    renderApp(['/tags/mcp']);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: '# mcp', level: 1 })).toBeDefined(),
    );
    await waitFor(() => expect(screen.getByText('No links tagged #mcp')).toBeDefined());
  });

  it('renders the Settings view at /settings', async () => {
    renderApp(['/settings']);
    // v3's Settings is a MODAL — landing on /settings opens it over an empty
    // route backdrop (the modal IS the settings surface).
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Settings' })).toBeDefined());
    // The modal's own content is present (a tab), not a stale "coming soon".
    expect(screen.getByRole('tab', { name: /preferences/i })).toBeDefined();
  });

  it.each([
    ['/settings?tab=prefs', 'Preferences'],
    ['/settings/prefs', 'Preferences'],
    ['/settings/import-export', 'Import & export'],
    ['/settings/unknown', 'Plugins'],
    ['/settings/preferences/legacy', 'Preferences'],
  ])('resolves the Settings deep link %s', async (route, selectedTab) => {
    renderApp([route]);
    await screen.findByRole('dialog', { name: 'Settings' });
    expect(screen.getByRole('tab', { name: selectedTab }).getAttribute('aria-selected')).toBe(
      'true',
    );
  });

  it('closes the Settings modal when navigating away from /settings (no floating modal over the new route)', async () => {
    renderApp(['/settings']);
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Settings' })).toBeDefined());

    // Click the Library nav item — leaving /settings unmounts SettingsView,
    // whose cleanup closes the modal.
    fireEvent.click(screen.getByRole('link', { name: /silo home/i }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull());
  });

  it('renders a calm not-found view for an unknown path', async () => {
    renderApp(['/nope']);
    await waitFor(() => expect(screen.getByText(/Not found/i)).toBeDefined());
  });
});

describe('session loss', () => {
  beforeEach(() => {
    // jsdom has no modal dialogs.
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/auth/check'))
          return jsonResponse({ authRequired: true, authenticated: true });
        if (url === '/api/tags') return jsonResponse({ tags: [] });
        if (url.includes('/api/links')) return jsonResponse({ links: [] });
        return jsonResponse({ ok: true, live: 0, trash: 0, purgeWindowDays: 30 });
      }),
    );
  });

  afterEach(() => vi.unstubAllGlobals());

  const listCalls = () =>
    vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith('/api/links')).length;

  it('covers the mounted app with the login screen and refetches after login', async () => {
    renderApp(['/']);
    const heading = await screen.findByRole('heading', { name: 'Library' });
    await screen.findByText('Nothing saved yet');

    act(() => emitAuthCleared());
    const password = screen.getByLabelText('Password');
    fireEvent.keyDown(password, { key: 'Escape' });
    expect(heading.isConnected).toBe(true);
    expect(password.isConnected).toBe(true);

    const dialog = password.closest('dialog') as HTMLDialogElement;
    dialog.open = false;
    fireEvent(dialog, new Event('close'));
    expect(dialog.open).toBe(true);

    act(() => password.blur());
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true });
    expect(document.querySelector('.silo-palette')).toBeNull();

    const before = listCalls();
    fireEvent.change(password, { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.queryByLabelText('Password')).toBeNull());
    expect(heading.isConnected).toBe(true);
    await waitFor(() => expect(listCalls()).toBeGreaterThan(before));
  });

  it('removes the app on Log out', async () => {
    renderApp(['/']);
    const heading = await screen.findByRole('heading', { name: 'Library' });
    fireEvent.click(screen.getByRole('button', { name: /log out/i }));
    await screen.findByLabelText('Password');
    expect(heading.isConnected).toBe(false);
  });
});
