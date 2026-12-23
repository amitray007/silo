import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it } from 'vitest';
import { PhoneSheet } from '../../PhoneSheet';
import { DockHostContext } from '../dock/DockHostContext';
import { NotesPanel } from './NotesPanel';

afterEach(cleanup);

/** The pane holds the dock host, as in the reader; the note editor portals into the host. */
function Reader() {
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [notes, setNotes] = useState(true);
  const [editing, setEditing] = useState(false);
  return (
    <DockHostContext.Provider value={{ element: host, scroll: null, panel, report: () => {} }}>
      <div ref={setPanel}>
        <div ref={setHost} />
      </div>
      {panel && host && (
        <>
          <NotesPanel
            phone
            open={notes}
            overlay={notes}
            container={panel}
            focusId={null}
            onClose={() => setNotes(false)}
          >
            <button type="button" onClick={() => setEditing(true)}>
              Edit note
            </button>
          </NotesPanel>
          {editing && (
            <PhoneSheet label="Note" container={host} onClose={() => setEditing(false)}>
              <textarea />
            </PhoneSheet>
          )}
        </>
      )}
    </DockHostContext.Provider>
  );
}

const sheets = () => screen.queryAllByRole('dialog').map((el) => el.getAttribute('aria-label'));
async function back() {
  act(() => window.history.back());
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));
}

it('puts the editor opened from Notes on top, and Back closes it before Notes', async () => {
  render(<Reader />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit note' }));
  // One z-index for every sheet, so the later one in the document paints on top.
  expect(sheets()).toEqual(['Notes', 'Note']);
  await back();
  expect(sheets()).toEqual(['Notes']);
  await back();
  expect(sheets()).toEqual([]);
});
