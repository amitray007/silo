import { useEffect, useMemo, useRef, useState } from 'react';
import { useSaveFeedPost, useTriageFeedPost } from '../../api/feedHooks';
import { useDeleteNow, useRestoreLink, useTrashLink } from '../../api/hooks';
import type { LinkJson } from '../../api/types';
import { isFeedPost } from '../../lib/isFeedPost';
import { isTextEntryElement } from '../../lib/usePasteCapture';
import { useRowMenu } from '../RowMenuContext';

const FEEDBACK_MS = 2500;

export function originalUrl(url: string): string | undefined {
  return /^https?:\/\//i.test(url) ? url : undefined;
}

export function useReaderActions(
  link: LinkJson | undefined,
  trashed: boolean,
  onRemoved: () => void,
) {
  const id = link?.id ?? '';
  const currentId = useRef(id);
  currentId.current = id;
  const trash = useTrashLink({ ownError: true });
  const restore = useRestoreLink({ ownError: true });
  const remove = useDeleteNow({ ownError: true });
  const triage = useTriageFeedPost();
  const save = useSaveFeedPost();
  const { openEdit } = useRowMenu();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [notice, setNotice] = useState({ id, message: '' });
  const feedback = notice.id === id ? notice.message : '';
  const setFeedback = (message: string) => setNotice({ id, message });
  // Each new notice replaces the timer; unmount clears it.
  useEffect(() => {
    if (!notice.message) return;
    const timer = setTimeout(() => setNotice({ id: notice.id, message: '' }), FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  const busy =
    trash.isPending || restore.isPending || remove.isPending || triage.isPending || save.isPending;

  async function copy() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      setFeedback('Link copied');
    } catch {
      setFeedback("Couldn't copy the link");
    }
  }

  function act(kind: 'trash' | 'restore' | 'delete') {
    if (!link || busy || isFeedPost(link)) return;
    const mutation = { trash, restore, delete: remove }[kind];
    const target = link.id;
    mutation.mutate(target, {
      // Step away only if the removed link is still the one on screen.
      onSuccess: () => {
        if (currentId.current === target) onRemoved();
      },
      onError: (error) => setFeedback(error.message),
      onSettled: () => setConfirmingDelete(false),
    });
  }

  return {
    busy,
    feedback,
    feedPost: Boolean(link && isFeedPost(link)),
    save: () => {
      if (!link?.feedId || busy) return;
      const target = link.id;
      save.mutate(
        { feedId: link.feedId, postId: target },
        {
          onError: (error) => {
            if (currentId.current === target) setFeedback(error.message);
          },
        },
      );
    },
    archive: () => {
      if (!link?.feedId || busy) return;
      const target = link.id;
      triage.mutate(
        { feedId: link.feedId, postId: target, archived: !link.archivedAt },
        {
          onError: (error) => {
            if (currentId.current === target) setFeedback(error.message);
          },
        },
      );
    },
    copy,
    trash: () => act('trash'),
    restore: () => act('restore'),
    remove: () => setConfirmingDelete(true),
    confirmingDelete,
    cancelDelete: () => setConfirmingDelete(false),
    confirmDelete: () => act('delete'),
    edit: (focus: 'title' | 'note' | 'tags' = 'title') =>
      !trashed && link && !isFeedPost(link) && openEdit(link, focus),
    open: () => {
      const url = link && originalUrl(link.url);
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
    },
  };
}

export function useReaderKeyboard({
  step,
  close,
  toggleTab,
  actions,
  trashed,
  selected,
}: {
  step: (delta: number) => void;
  close: () => void;
  toggleTab: () => void;
  actions: ReturnType<typeof useReaderActions>;
  trashed: boolean;
  selected: boolean;
}) {
  const { openMenuId } = useRowMenu();
  const commands = useMemo(() => {
    const commands: Record<string, (() => void) | undefined> = {
      j: () => step(1),
      ArrowDown: () => step(1),
      k: () => step(-1),
      ArrowUp: () => step(-1),
    };
    if (selected)
      Object.assign(commands, {
        Escape: close,
        e: actions.feedPost ? actions.archive : trashed ? undefined : () => actions.edit(),
        o: actions.open,
        c: actions.copy,
        r: toggleTab,
      });
    if (selected && !trashed)
      Object.assign(commands, { Backspace: actions.trash, Delete: actions.trash });
    return commands;
  }, [step, close, toggleTab, actions, selected, trashed]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (ignoreReaderKey(event) || openMenuId !== null) return;
      const command = commands[event.key];
      if (!command) return;
      event.preventDefault();
      if (event.key === 'Escape') event.stopImmediatePropagation();
      command();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [commands, openMenuId]);
}

function ignoreReaderKey(event: KeyboardEvent) {
  return (
    event.defaultPrevented ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    isTextEntryElement(event.target) ||
    isTextEntryElement(document.activeElement) ||
    Boolean(
      document.querySelector(
        '[role="dialog"], [role="alertdialog"], [data-reader-menu], .silo-sidebar[data-open="true"]',
      ),
    )
  );
}
