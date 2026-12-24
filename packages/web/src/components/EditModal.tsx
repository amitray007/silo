import { useEffect, useRef, useState } from 'react';
import { useEditLink, useTrashLink } from '../api/hooks';
import type { LinkJson } from '../api/types';
import { layoutMedia, useMediaQuery } from '../lib/breakpoints';
import { deriveDomain, displayTitle } from '../lib/url';
import { Chip } from './Chip';
import { ConfirmDialog } from './ConfirmDialog';
import { ModalHeader, ModalShell } from './ModalShell';
import { useRowMenu } from './RowMenuContext';
import { ReaderIcon } from './reader/ReaderIcon';
import { TagTokenField, useLinkTags } from './TagOptionsList';

export function EditModal({
  link,
  focus = 'title',
}: {
  link: LinkJson;
  focus?: 'title' | 'note' | 'tags';
}) {
  const { closeEdit } = useRowMenu();
  const phone = useMediaQuery(layoutMedia.phone);
  // The fields as they opened: a later refetch must not read as the reader's edit.
  const [opened] = useState(() => ({
    title: link.title ?? '',
    description: link.description ?? '',
    note: link.notes ?? '',
  }));
  const [title, setTitle] = useState(opened.title);
  const [description, setDescription] = useState(opened.description);
  const [note, setNote] = useState(opened.note);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [tagsOpen, setTagsOpen] = useState(focus === 'tags');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const tags = useLinkTags(link);
  const edit = useEditLink(link.id);
  const trash = useTrashLink({ ownError: true });
  const domain = deriveDomain(link.url);
  const busy = edit.isPending || trash.isPending;
  useEffect(() => {
    if (focus === 'note') noteRef.current?.focus();
    if (focus === 'tags') document.getElementById('edit-tags')?.focus();
  }, [focus]);
  const changes = () => {
    const patch: { title?: string; description?: string; note?: string } = {};
    if (title !== opened.title) patch.title = title;
    if (description !== opened.description) patch.description = description;
    if (note !== opened.note) patch.note = note;
    return patch;
  };
  const dismiss = () => {
    if (busy) return;
    if (Object.keys(changes()).length) setConfirmingDiscard(true);
    else closeEdit();
  };
  const close = () => {
    if (busy) return;
    if (tagsOpen) {
      setTagsOpen(false);
      document.getElementById('edit-tags')?.blur();
    } else dismiss();
  };
  const save = () => {
    if (busy) return;
    const patch = changes();
    if (!Object.keys(patch).length) {
      closeEdit();
      return;
    }
    edit.mutate(patch, {
      onSuccess: closeEdit,
      onError: () => setError("Couldn't save this link. Try again."),
    });
  };
  // On a phone this sits at the end of the fields, clear of Cancel and Save.
  const trashButton = (
    <button
      type="button"
      className="silo-edit-footer-btn silo-quiet-danger"
      disabled={busy}
      onClick={() => {
        trash.mutate(link.id, {
          onSuccess: () => {
            closeEdit();
          },
          onError: () => setError("Couldn't move this link to trash. Try again."),
        });
      }}
    >
      <ReaderIcon name="trash" />
      Move to trash
    </button>
  );
  const modal = (
    <ModalShell
      width={448}
      ariaLabel="Edit link"
      onClose={close}
      onDragClose={dismiss}
      maxHeight="calc(100dvh - 32px)"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          event.preventDefault();
          save();
        }
      }}
    >
      <ModalHeader title="Edit link" onClose={close} />
      <div className="silo-url-card">
        <Chip domain={domain} size={18} />
        <div className="silo-url-text">
          <b>{domain}</b>
          <span title={link.url}>{link.url}</span>
        </div>
        <button
          type="button"
          className="silo-reader-iconbtn"
          aria-label={copied ? 'Link copied' : 'Copy link'}
          onClick={() => {
            navigator.clipboard
              .writeText(link.url)
              .then(() => setCopied(true))
              .catch(() => setError("Couldn't copy the link"));
          }}
        >
          <ReaderIcon name="copy" />
        </button>
        <a
          className="silo-reader-iconbtn"
          href={link.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Open original"
        >
          <ReaderIcon name="external" />
        </a>
      </div>
      <div className="silo-modal-body silo-edit-fields">
        <div className="silo-edit-field">
          <label htmlFor="edit-title">Title</label>
          <input
            id="edit-title"
            className="silo-field"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="How you'll look for it later"
          />
        </div>
        <div className="silo-edit-field">
          <label htmlFor="edit-tags">Tags</label>
          <TagTokenField membership={tags} open={tagsOpen} onOpenChange={setTagsOpen} />
        </div>
        <div className="silo-edit-field">
          <label htmlFor="edit-note">
            Note <span>Why you kept it · {note.length} characters</span>
          </label>
          <textarea
            ref={noteRef}
            id="edit-note"
            className="silo-field"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            rows={4}
            placeholder="Why you kept it"
          />
        </div>
        <div className="silo-edit-field silo-edit-description">
          <label htmlFor="edit-description">
            Description <span>From the page</span>
          </label>
          <textarea
            id="edit-description"
            className="silo-field"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            rows={4}
            placeholder="What this is, in your words"
          />
        </div>
        {error && <div role="alert">{error}</div>}
        {phone && trashButton}
      </div>
      <div className="silo-modal-footer">
        {!phone && trashButton}
        <span className="silo-footer-spacer" />
        <button type="button" className="silo-edit-footer-btn" disabled={busy} onClick={closeEdit}>
          Cancel
        </button>
        <button type="button" className="silo-edit-save-btn" disabled={busy} onClick={save}>
          Save <kbd className="silo-save-hint">⌘↵</kbd>
        </button>
      </div>
    </ModalShell>
  );
  return (
    <>
      {modal}
      {confirmingDiscard && (
        <ConfirmDialog
          title="Discard changes?"
          item={displayTitle(link)}
          action="Discard"
          cancelLabel="Keep editing"
          onConfirm={closeEdit}
          onClose={() => setConfirmingDiscard(false)}
        >
          Your edits to this link are not saved.
        </ConfirmDialog>
      )}
    </>
  );
}
