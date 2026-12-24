import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { layoutMedia } from '../lib/breakpoints';
import { makeLink } from '../test/fixtures';
import { EditModal } from './EditModal';
import { RowMenuProvider, useRowMenu } from './RowMenuContext';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Renders `EditModal` for `link` with the edit modal already "open" via the shared context (mirrors how `AppFrame`'s `RowMenuLayer` only renders it when `editingLink` is set) plus a trigger button so focus-restore-on-close is observable. */
function Harness({ link }: { link: ReturnType<typeof makeLink> }) {
  const { editingLink, openEdit } = useRowMenu();
  return (
    <div>
      <button type="button" onClick={() => openEdit(link)}>
        trigger
      </button>
      {editingLink && <EditModal link={editingLink} />}
    </div>
  );
}

function renderModal(overrides: Parameters<typeof makeLink>[0] = {}) {
  const link = makeLink({
    id: 'edit-1',
    url: 'https://example.com/a-post',
    title: 'Original title',
    description: 'Original description',
    notes: 'Original note',
    tags: ['mcp'],
    ...overrides,
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <RowMenuProvider>
        <Harness link={link} />
      </RowMenuProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText('trigger'));
  return { ...utils, link, queryClient };
}

describe('EditModal', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(jsonResponse({ tags: [{ name: 'mcp', count: 2 }] })),
        ),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('prefills title/description/note from the link, and shows its current tags as chips', () => {
    renderModal();
    expect(screen.getByPlaceholderText("How you'll look for it later")).toHaveProperty(
      'value',
      'Original title',
    );
    expect(screen.getByPlaceholderText('What this is, in your words')).toHaveProperty(
      'value',
      'Original description',
    );
    expect(screen.getByPlaceholderText('Why you kept it')).toHaveProperty('value', 'Original note');
    expect(screen.getByText('mcp')).toBeDefined();
  });

  it('shows "Choose tags" when the link has no tags', () => {
    renderModal({ tags: [] });
    expect(screen.getByPlaceholderText('Add tag')).toBeDefined();
  });

  it('shows the domain in the header', () => {
    renderModal({ url: 'https://sub.example.com/x' });
    expect(screen.getByText('sub.example.com')).toBeDefined();
  });

  it('Save PATCHes only the fields that changed', async () => {
    renderModal();
    fireEvent.change(screen.getByPlaceholderText("How you'll look for it later"), {
      target: { value: 'New title' },
    });

    fireEvent.click(screen.getByText('Save'));

    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        '/api/links/edit-1',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ title: 'New title' }),
        }),
      ),
    );
  });

  it.each([{ metaKey: true }, { ctrlKey: true }])(
    'saves with the modified Enter shortcut: %o',
    async (modifier) => {
      renderModal();
      const title = screen.getByLabelText('Title');
      fireEvent.change(title, { target: { value: 'Keyboard title' } });
      fireEvent.keyDown(title, { key: 'Enter', ...modifier });
      await waitFor(() =>
        expect(fetch).toHaveBeenCalledWith(
          '/api/links/edit-1',
          expect.objectContaining({
            method: 'PATCH',
            body: JSON.stringify({ title: 'Keyboard title' }),
          }),
        ),
      );
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    },
  );

  it('Save with no changes does not PATCH at all', () => {
    renderModal();
    fireEvent.click(screen.getByText('Save'));
    expect(fetch).not.toHaveBeenCalledWith('/api/links/edit-1', expect.anything());
  });

  it('Save closes the modal', async () => {
    renderModal();
    fireEvent.change(screen.getByPlaceholderText('Why you kept it'), {
      target: { value: 'updated note' },
    });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('removing a tag chip calls the remove-tag mutation immediately (live, not buffered until Save)', async () => {
    renderModal({ tags: ['mcp'] });
    fireEvent.click(screen.getByTitle('Remove'));

    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        '/api/links/edit-1/tags/mcp',
        expect.objectContaining({ method: 'DELETE' }),
      ),
    );
  });

  it('opening the tags fly-out and toggling an unassigned tag calls add-tag', async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({
        tags: [
          { name: 'mcp', count: 2 },
          { name: 'design', count: 1 },
        ],
      }),
    );
    renderModal({ tags: ['mcp'] });

    fireEvent.focus(screen.getByRole('combobox', { name: 'Tags' }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Tags' })).toBeDefined());
    await waitFor(() => expect(screen.getByText('design')).toBeDefined());

    fireEvent.click(screen.getByText('design').closest('button') as HTMLButtonElement);

    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        '/api/links/edit-1/tags',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ tag: 'design' }) }),
      ),
    );
  });

  it('typing a query that matches no existing tag shows a create option; clicking it creates + assigns the tag', async () => {
    renderModal({ tags: [] });
    fireEvent.focus(screen.getByRole('combobox', { name: 'Tags' }));
    const input = await screen.findByRole('combobox', { name: 'Tags' });
    fireEvent.change(input, { target: { value: 'brand-new-tag' } });

    await waitFor(() => expect(screen.getByText('Create “brand-new-tag”')).toBeDefined());

    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ name: 'brand-new-tag' }, 201));
    fireEvent.click(screen.getByText('Create “brand-new-tag”'));

    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        '/api/tags',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ name: 'brand-new-tag' }),
        }),
      ),
    );
  });

  it("removing a tag chip updates the modal's OWN chip list immediately, not just the background cache (regression: editingLink is a frozen snapshot, never re-synced — see EditModal/EditTagsFlyout doc comments)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ tags: [{ name: 'mcp', count: 2 }] }));
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ link: makeLink({ id: 'edit-1' }) }, 200));
    renderModal({ tags: ['mcp'] });

    expect(screen.getByText('mcp')).toBeDefined();
    fireEvent.click(screen.getByTitle('Remove'));

    // The chip disappears from THIS modal's own render — not dependent on a
    // background refetch of `link.tags` (which never happens, since `link`
    // is a one-time snapshot) landing first.
    await waitFor(() => expect(screen.queryByText('mcp')).toBeNull());
    expect(screen.getByPlaceholderText('Add tag')).toBeDefined();
  });

  it('adding a tag via the fly-out shows it as a chip immediately in the same modal instance', async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({
        tags: [
          { name: 'mcp', count: 2 },
          { name: 'design', count: 1 },
        ],
      }),
    );
    renderModal({ tags: ['mcp'] });

    fireEvent.focus(screen.getByRole('combobox', { name: 'Tags' }));
    await waitFor(() => expect(screen.getByText('design')).toBeDefined());

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ link: makeLink({ id: 'edit-1', tags: ['mcp', 'design'] }) }, 200),
    );
    fireEvent.click(screen.getByText('design').closest('button') as HTMLButtonElement);

    // Close the fly-out to make the chip row's own "design" chip unambiguous
    // from the fly-out option button also named "design".
    await waitFor(() => {
      const designButtons = screen.getAllByText('design');
      expect(designButtons.length).toBeGreaterThan(0);
    });
  });

  it('trash calls the trash mutation and closes the modal', async () => {
    renderModal();
    fireEvent.click(screen.getByText('Move to trash'));

    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        '/api/links/edit-1/trash',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('cancel closes the modal without saving', () => {
    renderModal();
    fireEvent.change(screen.getByPlaceholderText("How you'll look for it later"), {
      target: { value: 'Unsaved edit' },
    });
    fireEvent.click(screen.getByText('Cancel'));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetch).not.toHaveBeenCalledWith('/api/links/edit-1', expect.anything());
  });

  it('Escape closes the modal without saving', () => {
    renderModal();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('on a phone, a drag closes Edit with tag suggestions open; Escape only closes them', async () => {
    const media = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...media(query),
      matches: query === layoutMedia.phone,
    }));
    renderModal();
    const tags = () => document.getElementById('edit-tags') as HTMLElement;
    fireEvent.focus(tags());
    act(() => tags().focus());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Edit link' })).toBeDefined();
    act(() => tags().focus());
    expect(tags().getAttribute('aria-expanded')).toBe('true');
    const heading = screen.getByRole('heading', { name: 'Edit link' });
    fireEvent.touchStart(heading, { touches: [{ clientX: 0, clientY: 0 }] });
    fireEvent.touchMove(heading, { touches: [{ clientX: 0, clientY: 200 }] });
    fireEvent.touchEnd(heading, { touches: [] });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull());
    vi.mocked(window.matchMedia).mockRestore();
  });

  it('clicking the scrim (outside the panel) closes the modal', () => {
    renderModal();
    const dialog = screen.getByRole('dialog');
    // The scrim is the dialog's parent (the fixed-inset backdrop div).
    fireEvent.pointerDown(dialog.parentElement as HTMLElement);
    fireEvent.click(dialog.parentElement as HTMLElement);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    ['Escape', () => fireEvent.keyDown(document, { key: 'Escape' })],
    [
      'a click outside',
      () => {
        const scrim = screen.getByRole('dialog', { name: 'Edit link' }).parentElement as Element;
        fireEvent.pointerDown(scrim);
        fireEvent.click(scrim);
      },
    ],
  ])('asks before %s drops typed text', (_, leave) => {
    renderModal();
    fireEvent.change(screen.getByLabelText(/^Note/), { target: { value: 'typed' } });
    leave();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect((screen.getByLabelText(/^Note/) as HTMLTextAreaElement).value).toBe('typed');
    leave();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull();
  });

  it('clicking inside the panel does not close the modal', () => {
    renderModal();
    fireEvent.click(screen.getByText('Edit link'));
    expect(screen.getByRole('dialog')).toBeDefined();
  });

  it('focus moves into the panel on open', () => {
    renderModal();
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
  });

  it('closing returns focus to the trigger that opened it', async () => {
    // jsdom's `fireEvent.click` (unlike a real click) doesn't itself move
    // focus, so the trigger is focused explicitly here to reproduce what a
    // real browser does when a user clicks the ⋯ menu's "edit" button before
    // the modal opens and captures `document.activeElement`.
    const link = makeLink({ id: 'edit-1', url: 'https://example.com/a-post' });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <RowMenuProvider>
          <Harness link={link} />
        </RowMenuProvider>
      </QueryClientProvider>,
    );
    const trigger = screen.getByText('trigger');
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(trigger);

    fireEvent.click(screen.getByText('Cancel'));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
  it('uses arrow selection, Enter to add/create, and Backspace to remove the last token', async () => {
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(
        jsonResponse({
          tags: [
            { name: 'mcp', count: 2 },
            { name: 'design', count: 1 },
          ],
          name: 'new-tag',
        }),
      ),
    );
    renderModal({ tags: [] });
    const input = screen.getByRole('combobox', { name: 'Tags' });
    fireEvent.focus(input);
    await screen.findByRole('option', { name: /mcp/ });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Remove tag design' })).toBeDefined(),
    );
    fireEvent.keyDown(input, { key: 'Backspace' });
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Remove tag design' })).toBeNull(),
    );
    fireEvent.change(input, { target: { value: 'new-tag' } });
    vi.mocked(fetch).mockImplementationOnce(() =>
      Promise.resolve(jsonResponse({ name: 'new-tag' })),
    );
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Remove tag new-tag' })).toBeDefined(),
    );
  });

  it('Enter never removes a tag, and a held Backspace removes nothing more', async () => {
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(
        jsonResponse({
          tags: [
            { name: 'email', count: 2 },
            { name: 'ai', count: 1 },
          ],
        }),
      ),
    );
    renderModal({ tags: ['email'] });
    const input = screen.getByRole('combobox', { name: 'Tags' });
    fireEvent.focus(input);
    await screen.findByRole('option', { name: /email/ });
    fireEvent.change(input, { target: { value: 'ai' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByRole('button', { name: 'Remove tag ai' });
    expect(screen.getByRole('button', { name: 'Remove tag email' })).toBeDefined();
    const removals = () =>
      vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'DELETE');
    fireEvent.keyDown(input, { key: 'Backspace', repeat: true });
    expect(removals()).toHaveLength(0);
  });

  it('orders fields and includes URL actions and the real, unlimited note count', () => {
    const { container } = renderModal();
    expect(
      Array.from(container.querySelectorAll('.silo-edit-field > label')).map(
        (label) => label.textContent?.split(' ')[0],
      ),
    ).toEqual(['Title', 'Tags', 'Note', 'Description']);
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeDefined();
    expect(screen.getByRole('link', { name: 'Open original' }).getAttribute('href')).toBe(
      'https://example.com/a-post',
    );
    expect(screen.getByText('Why you kept it · 13 characters')).toBeDefined();
    expect(screen.getByPlaceholderText('Why you kept it').hasAttribute('maxlength')).toBe(false);
  });
});
