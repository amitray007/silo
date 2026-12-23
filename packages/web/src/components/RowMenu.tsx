import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRefreshReader, useRetryCapture, useTrashLink } from '../api/hooks';
import type { LinkJson } from '../api/types';
import { layoutMedia, useMediaQuery } from '../lib/breakpoints';
import { isFeedPost } from '../lib/isFeedPost';
import { deriveTitleFromUrl } from '../lib/url';
import { MenuPresence } from './MenuPresence';
import { MenuAction, MenuSurface } from './MenuSurface';
import { useRowMenu } from './RowMenuContext';
import { ReaderIcon } from './reader/ReaderIcon';
import { TagPicker, useLinkTags } from './TagOptionsList';

export function RowMenu({ link }: { link: LinkJson }) {
  const { closeMenu } = useRowMenu();
  return (
    <MenuSurface className="silo-row-menu" link={link} onClose={closeMenu}>
      <LinkMenuActions link={link} onClose={closeMenu} />
    </MenuSurface>
  );
}

export function LinkMenuActions({
  link,
  onClose: closeMenu,
  onTrash,
  onCopy,
  busy = false,
  showEdit = true,
  trashed = false,
}: {
  link: LinkJson;
  onClose: () => void;
  onTrash?: () => void;
  onCopy?: () => Promise<void>;
  busy?: boolean;
  showEdit?: boolean;
  trashed?: boolean;
}) {
  const { openEdit } = useRowMenu();
  const libraryPost = !isFeedPost(link);
  const [tagsOpen, setTagsOpen] = useState(false);
  const phone = useMediaQuery(layoutMedia.phone);
  const [copied, setCopied] = useState(false);
  const [copiedOriginal, setCopiedOriginal] = useState(false);
  const trash = useTrashLink();
  const retry = useRetryCapture(link.id, link.title ?? deriveTitleFromUrl(link.url));
  const refresh = useRefreshReader(link.id);
  const refreshFailed = refresh.isError;
  const resetRefresh = refresh.reset;
  useEffect(() => {
    if (!refreshFailed) return;
    const timer = setTimeout(resetRefresh, 5000);
    return () => clearTimeout(timer);
  }, [refreshFailed, resetRefresh]);
  const tags = useLinkTags(link);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const originalTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const tagsTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      clearTimeout(copyTimer.current);
      clearTimeout(originalTimer.current);
      clearTimeout(tagsTimer.current);
    },
    [],
  );
  const keep = () => {
    clearTimeout(tagsTimer.current);
    setTagsOpen(true);
  };
  const hide = () => {
    if (matchMedia(layoutMedia.phone).matches) return;
    clearTimeout(tagsTimer.current);
    tagsTimer.current = setTimeout(() => setTagsOpen(false), 140);
  };
  return (
    <>
      <MenuAction
        href={link.url}
        onClick={closeMenu}
        icon={<ReaderIcon name="external" />}
        shortcut="o"
      >
        Open original
      </MenuAction>
      <MenuAction
        icon={<ReaderIcon name="copy" />}
        shortcut="c"
        onClick={() => {
          (onCopy ? onCopy() : navigator.clipboard.writeText(link.url)).catch(() => {});
          setCopied(true);
          clearTimeout(copyTimer.current);
          copyTimer.current = setTimeout(() => setCopied(false), 700);
        }}
      >
        {copied ? 'Copied' : 'Copy link'}
      </MenuAction>
      {link.originalUrl !== link.url && (
        <MenuAction
          icon={<ReaderIcon name="copy" />}
          onClick={() => {
            navigator.clipboard.writeText(link.originalUrl).catch(() => {});
            setCopiedOriginal(true);
            clearTimeout(originalTimer.current);
            originalTimer.current = setTimeout(() => setCopiedOriginal(false), 700);
          }}
        >
          {copiedOriginal ? 'Copied' : 'Copy original link'}
        </MenuAction>
      )}
      {!trashed &&
        !('deletedAt' in link) &&
        link.sourceKind !== 'twitter' &&
        link.sourceData.kind !== 'twitter' && (
          <MenuAction
            icon={<ReaderIcon name="refresh" />}
            shortcut="r"
            disabled={refresh.isPending}
            onClick={() => refresh.mutate()}
          >
            {refresh.isPending ? 'Refreshing…' : 'Refresh reader'}
          </MenuAction>
        )}
      {refresh.isError &&
        // The menu surface is transformed, which would trap a fixed toast inside it.
        createPortal(
          <div className="silo-toast" role="alert">
            {refresh.error.message}
          </div>,
          document.body,
        )}
      {showEdit && libraryPost && (
        <MenuAction
          icon={<ReaderIcon name="edit" />}
          shortcut="e"
          onClick={() => {
            closeMenu();
            openEdit(link);
          }}
        >
          Edit
        </MenuAction>
      )}
      {libraryPost && (
        /* biome-ignore lint/a11y/noStaticElementInteractions: hover supplements the native Tags button. */
        <div
          className="silo-tags-anchor"
          onMouseEnter={() => {
            if (!matchMedia(layoutMedia.phone).matches) keep();
          }}
          onMouseLeave={() => {
            if (!matchMedia(layoutMedia.phone).matches) hide();
          }}
        >
          <button
            type="button"
            className="silo-menu-item"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={tagsOpen}
            onClick={keep}
          >
            <span className="silo-menu-icon">
              <ReaderIcon name="hash" />
            </span>
            <span>Tags</span>
            {tags.tags.length > 0 && <span className="silo-tag-count">{tags.tags.length}</span>}
            <span className="silo-menu-chevron">
              <ReaderIcon name="right" />
            </span>
          </button>
          <MenuPresence>
            {tagsOpen && (
              <TagPicker
                membership={tags}
                link={link}
                className={phone ? 'silo-tags-sheet' : 'silo-tags-flyout'}
                onClose={() => setTagsOpen(false)}
                onMouseEnter={keep}
                onMouseLeave={hide}
              />
            )}
          </MenuPresence>
        </div>
      )}
      <MenuAction
        icon={<ReaderIcon name="refresh" />}
        onClick={() => {
          closeMenu();
          retry.mutate();
        }}
      >
        {link.captureStatus === 'enriching' ? 'Re-enrich' : 'Enrich'}
      </MenuAction>
      {libraryPost && (
        <>
          <div className="silo-menu-separator" />
          <MenuAction
            icon={<ReaderIcon name="trash" />}
            danger
            shortcut="⌫"
            disabled={busy}
            onClick={() => {
              closeMenu();
              if (onTrash) onTrash();
              else trash.mutate(link.id);
            }}
          >
            Move to trash
          </MenuAction>
        </>
      )}
    </>
  );
}
