import { type ReactNode, type RefObject, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import type { LinkJson } from '../../api/types';
import { layoutMedia, useMediaQuery } from '../../lib/breakpoints';
import { purgeCountdownDays } from '../../lib/buckets';
import { isFeedPost } from '../../lib/isFeedPost';
import { deriveTitleFromUrl } from '../../lib/url';
import { useHideOnScroll } from '../../lib/useHideOnScroll';
import { useHideOnViewScroll } from '../../lib/useHideOnViewScroll';
import { useHideWhileReading } from '../../lib/useHideWhileReading';
import { ReaderPrefsProvider, useReaderPrefs } from '../../lib/useReaderPrefs';
import { FeedSaveAction } from '../FeedSaveAction';
import { MenuPresence } from '../MenuPresence';
import { MenuAction, MenuSurface } from '../MenuSurface';
import { LinkMenuActions } from '../RowMenu';
import { Spinner } from '../Spinner';
import { DockHostContext } from './dock/DockHostContext';
import { embedFor } from './embedFor';
import { Original } from './Original';
import { ReaderContent } from './ReaderContent';
import { ReaderIcon } from './ReaderIcon';
import { ReaderSkeleton } from './ReaderLoading';
import { ReaderMeta } from './ReaderMeta';
import { ReaderPlayer } from './ReaderPlayer';
import { ReaderSegment } from './ReaderSegment';
import { ReaderSettings } from './ReaderSettings';
import { type OriginalState, useOriginal } from './useOriginal';
import type { useReaderActions } from './useReaderActions';
import { seekChapter, YouTubeStats } from './YouTubeDetails';

type Actions = ReturnType<typeof useReaderActions>;
type Tab = 'reader' | 'original';

function IconButton({
  name,
  label,
  onClick,
  disabled = false,
}: {
  name: Parameters<typeof ReaderIcon>[0]['name'];
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="silo-reader-iconbtn"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
    >
      <ReaderIcon name={name} />
    </button>
  );
}

function ReaderActions({
  actions,
  disabled,
  trashed,
  feedPost,
  archived,
  compact,
  link,
}: {
  actions: Actions;
  disabled: boolean;
  trashed: boolean;
  feedPost: boolean;
  archived: boolean;
  compact: boolean;
  link: LinkJson | undefined;
}) {
  return (
    <div className="silo-reader-tools" data-compact={compact}>
      {!compact && (
        <>
          <IconButton name="copy" label="Copy link" onClick={actions.copy} disabled={disabled} />
          <IconButton
            name="external"
            label="Open original"
            onClick={actions.open}
            disabled={disabled}
          />
        </>
      )}
      {feedPost && link && (
        <FeedSaveAction link={link} save={actions.save} busy={disabled || actions.busy} />
      )}
      {feedPost && (
        <IconButton
          name={archived ? 'unarchive' : 'archive'}
          label={archived ? 'Unarchive' : 'Archive'}
          onClick={actions.archive}
          disabled={disabled || actions.busy}
        />
      )}
      {!feedPost && (
        <IconButton
          name={trashed ? 'restore' : 'trash'}
          label={trashed ? 'Restore' : 'Move to trash'}
          onClick={trashed ? actions.restore : actions.trash}
          disabled={disabled || actions.busy}
        />
      )}
    </div>
  );
}

/** Save and Archive, for a reader head too narrow to show them as buttons. */
function FeedPostMenuActions({
  actions,
  link,
  close,
}: {
  actions: Actions;
  link: LinkJson;
  close: () => void;
}) {
  const navigate = useNavigate();
  const run = (action: () => void) => () => {
    close();
    action();
  };
  const { savedLinkId } = link;
  return (
    <>
      <MenuAction
        icon={<ReaderIcon name={savedLinkId ? 'bookmarkFilled' : 'bookmark'} />}
        disabled={!savedLinkId && actions.busy}
        onClick={run(savedLinkId ? () => navigate(`/?link=${savedLinkId}`) : actions.save)}
      >
        {savedLinkId ? 'Open saved' : 'Save to Home'}
      </MenuAction>
      <MenuAction
        icon={<ReaderIcon name={link.archivedAt ? 'unarchive' : 'archive'} />}
        disabled={actions.busy}
        onClick={run(actions.archive)}
      >
        {link.archivedAt ? 'Unarchive' : 'Archive'}
      </MenuAction>
      <div className="silo-menu-separator" />
    </>
  );
}

function ReaderMore({
  actions,
  disabled,
  trashed,
  link,
  original,
  open,
  setOpen,
  feedInMenu,
}: {
  feedInMenu: boolean;
  actions: Actions;
  disabled: boolean;
  trashed: boolean;
  link: LinkJson | undefined;
  original: OriginalState | undefined;
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  return (
    <div className="silo-reader-more">
      <button
        type="button"
        className="silo-reader-iconbtn"
        aria-label="More actions"
        aria-expanded={open}
        aria-haspopup="true"
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        <ReaderIcon name="more" />
      </button>
      <MenuPresence>
        {open && (
          <MenuSurface className="silo-reader-more-menu" link={link} onClose={() => setOpen(false)}>
            {feedInMenu && link && (
              <FeedPostMenuActions actions={actions} link={link} close={() => setOpen(false)} />
            )}
            {!trashed && !actions.feedPost && (
              <MenuAction
                icon={<ReaderIcon name="edit" />}
                shortcut="e"
                onClick={() => {
                  setOpen(false);
                  actions.edit();
                }}
              >
                Edit
              </MenuAction>
            )}
            {original && original.mode !== 'player' && (
              <MenuAction
                icon={<ReaderIcon name="refresh" />}
                disabled={original.preparing}
                onClick={() => {
                  setOpen(false);
                  if (link) original.refresh.mutate(link.id);
                }}
              >
                Reload page
              </MenuAction>
            )}
            {((!trashed && !actions.feedPost) || (original && original.mode !== 'player')) && (
              <div className="silo-menu-separator" />
            )}
            {!trashed && link ? (
              <LinkMenuActions
                link={link}
                onClose={() => setOpen(false)}
                onTrash={actions.trash}
                onCopy={actions.copy}
                showEdit={false}
                busy={actions.busy}
              />
            ) : (
              <>
                <MenuAction
                  icon={<ReaderIcon name="external" />}
                  shortcut="o"
                  onClick={() => {
                    setOpen(false);
                    actions.open();
                  }}
                >
                  Open original
                </MenuAction>
                <MenuAction icon={<ReaderIcon name="copy" />} shortcut="c" onClick={actions.copy}>
                  Copy link
                </MenuAction>
                <div className="silo-menu-separator" />
                <MenuAction
                  icon={<ReaderIcon name={trashed ? 'restore' : 'trash'} />}
                  danger={!trashed}
                  disabled={actions.busy}
                  onClick={() => {
                    setOpen(false);
                    if (trashed) actions.restore();
                    else actions.trash();
                  }}
                >
                  {trashed ? 'Restore' : 'Move to trash'}
                </MenuAction>
              </>
            )}
          </MenuSurface>
        )}
      </MenuPresence>
    </div>
  );
}

function ArticleBody({
  topPlayerSrc,
  link,
  loading,
  trashed,
  showLive,
}: {
  topPlayerSrc?: string | undefined;
  link: LinkJson;
  loading: boolean;
  trashed: boolean;
  showLive: () => void;
}) {
  return loading ? (
    <ReaderSkeleton />
  ) : (
    <ReaderContent link={link} trashed={trashed} showLive={showLive} topPlayerSrc={topPlayerSrc} />
  );
}

function ReaderArticle({
  link,
  actions,
  trashed,
  purgeWindowDays,
  loading,
  showLive,
}: {
  link: LinkJson;
  actions: Actions;
  trashed: boolean;
  purgeWindowDays: number;
  loading: boolean;
  showLive: () => void;
}) {
  const {
    prefs: { width },
    style,
  } = useReaderPrefs();
  const embed = embedFor(link.url, link.sourceData);
  const video = embed?.video ? embed : undefined;
  const deletedAt = 'deletedAt' in link && typeof link.deletedAt === 'string' ? link.deletedAt : '';
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: delegated native anchor clicks also fire on Enter.
    <article
      className="silo-reader"
      data-width={width}
      style={style}
      onClick={(event) => seekChapter(event, video)}
    >
      {trashed && (
        <div className="silo-reader-trashnote">
          <ReaderIcon name="trash" />
          <span>In trash · Purges in {purgeCountdownDays(deletedAt, purgeWindowDays)} days</span>
          <div className="silo-reader-trashactions">
            <button
              type="button"
              className="silo-reader-btn"
              disabled={actions.busy}
              onClick={actions.restore}
            >
              Restore
            </button>
            <button
              type="button"
              className="silo-reader-btn silo-reader-danger"
              disabled={actions.busy}
              onClick={actions.remove}
            >
              Delete forever
            </button>
          </div>
        </div>
      )}
      {video && <ReaderPlayer key={video.src} embed={video} url={link.url} />}
      <h2>{link.title ?? deriveTitleFromUrl(link.url)}</h2>
      <YouTubeStats source={link.sourceData} />
      <ReaderMeta key={link.id} link={link} trashed={trashed} />
      <div className="silo-reader-body-column">
        <div className="silo-reader-body-wrap">
          <ArticleBody
            link={link}
            loading={loading}
            trashed={trashed}
            showLive={showLive}
            topPlayerSrc={video?.src}
          />
        </div>
      </div>
    </article>
  );
}

type LiveHead = 'hidden' | 'shown' | undefined;

/**
 * Keyboard focus pins the header so focused controls stay visible. A mouse
 * click on a header control (the Reader/Live tabs) leaves focus there too, but
 * that must not stop the header from hiding while you read.
 */
function keyboardFocus(element: Element | null): boolean {
  try {
    return element?.matches(':focus-visible') ?? false;
  } catch {
    return false;
  }
}

/**
 * Reader and Live's Silo view copy hide the header on the same scroll distances.
 * Pages loaded straight from their site hide their scroll, so those use the pointer.
 * `liveHead` stays unset until Live first hides, so opening Live does not animate.
 */
function useHeadHidden({
  panelRef,
  scrollRef,
  tab,
  free,
  mode,
  resetKey,
}: {
  panelRef: RefObject<HTMLElement | null>;
  scrollRef: RefObject<HTMLElement | null>;
  tab: Tab;
  free: boolean;
  mode: OriginalState['mode'] | undefined;
  resetKey: string;
}): { hidden: boolean; liveHead: LiveHead } {
  const live = tab === 'original' && free;
  const scrolledAway = useHideOnScroll(scrollRef, tab === 'reader' && free, resetKey);
  const resting = useHideWhileReading(panelRef, live && mode === 'direct', resetKey);
  const viewScrolled = useHideOnViewScroll(panelRef, live && mode === 'view', resetKey);
  const liveHidden = resting || viewScrolled;
  const [moved, setMoved] = useState<string | null>(null);
  useEffect(() => {
    if (liveHidden) setMoved(resetKey);
    // Leaving Live forgets the slide, so returning to the same article opens still.
    else if (tab !== 'original') setMoved(null);
  }, [liveHidden, resetKey, tab]);
  let liveHead: LiveHead;
  if (liveHidden) liveHead = 'hidden';
  else if (moved === resetKey) liveHead = 'shown';
  return { hidden: scrolledAway || liveHidden, liveHead };
}

/** The scroll region is a tab panel only while the head shows the Reader/Live tabs. */
function panelSemantics(id: string, tab: string, selected: boolean) {
  return selected ? { role: 'tabpanel', 'aria-labelledby': `${id}-${tab}` } : {};
}

/** Which actions the head shows as buttons; a narrow one moves a feed post's into More. */
function useHeadActions(phone: boolean, link: LinkJson | undefined) {
  const narrow = useMediaQuery(layoutMedia.narrowReaderHead);
  const feedPost = isFeedPost(link);
  const feedInMenu = narrow && feedPost;
  return { feedInMenu, showActions: (!phone || feedPost) && !feedInMenu };
}

function EmptyReader({ message, trashed }: { message: string | undefined; trashed: boolean }) {
  return (
    <div className="silo-empty-reader">
      <div>
        <ReaderIcon name="sidebar" />
        <p>{message ?? 'Select a link to read'}</p>
        {!message && (
          <span>Use ↑ ↓ or j k to move through your {trashed ? 'trash' : 'library'}.</span>
        )}
      </div>
    </div>
  );
}

type PaneProps = Parameters<typeof ReaderPaneContent>[0];

export function ReaderPane(props: PaneProps) {
  return props.link ? (
    <ReaderPrefsProvider link={props.link}>
      <ReaderPaneContent {...props} />
    </ReaderPrefsProvider>
  ) : (
    <ReaderPaneContent {...props} />
  );
}

function ReaderPaneContent({
  link,
  selectedId,
  tab,
  setTab,
  close,
  step,
  index,
  canGoNext,
  actions,
  trashed,
  purgeWindowDays,
  loading,
  emptyMessage,
}: {
  link: LinkJson | undefined;
  selectedId: string | null;
  tab: Tab;
  setTab: (tab: Tab) => void;
  close: () => void;
  step: (delta: number) => void;
  index: number;
  canGoNext: boolean;
  actions: Actions;
  trashed: boolean;
  purgeWindowDays: number;
  loading: boolean;
  emptyMessage?: string | undefined;
}) {
  const phone = useMediaQuery(layoutMedia.phone);
  const { showActions, feedInMenu } = useHeadActions(phone, link);
  const fullWindow = useMediaQuery(layoutMedia.fullWindowReader);
  const original = useOriginal(link, tab === 'original');
  const {
    prefs: { type },
  } = useReaderPrefs();
  const [dockElement, setDockElement] = useState<HTMLElement | null>(null);
  const [proseReady, setProseReady] = useState(false);
  // The scroll area and the pane exist from the first render; the dock's tools draw in them.
  const [areas, setAreas] = useState<{ scroll: HTMLElement | null; panel: HTMLElement | null }>({
    scroll: null,
    panel: null,
  });
  const shownOriginal = tab === 'original' && link ? original : undefined;
  const id = useId();
  const panelRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => setAreas({ scroll: scrollRef.current, panel: panelRef.current }), []);
  const dockHost = useMemo(
    () => ({ element: dockElement, ...areas, report: setProseReady }),
    [dockElement, areas],
  );
  const [openMenu, setOpenMenu] = useState<'more' | 'settings' | null>(null);
  const [headerFocused, setHeaderFocused] = useState(false);
  const [headerHovered, setHeaderHovered] = useState(false);
  const wasOpen = useRef(false);
  const wasFullWindow = useRef(fullWindow);
  useEffect(() => {
    if (selectedId && fullWindow && (!wasOpen.current || !wasFullWindow.current))
      panelRef.current?.focus();
    wasOpen.current = Boolean(selectedId);
    wasFullWindow.current = fullWindow;
  }, [selectedId, fullWindow]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset scroll when the content changes.
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setOpenMenu(null);
    setHeaderHovered(false);
    const active = document.activeElement;
    setHeaderFocused(
      Boolean(panelRef.current?.querySelector('.silo-reader-head')?.contains(active)) &&
        keyboardFocus(active),
    );
  }, [selectedId, tab]);
  const { hidden, liveHead } = useHeadHidden({
    panelRef,
    scrollRef,
    tab,
    free: Boolean(link) && !openMenu && !headerFocused && !headerHovered,
    mode: shownOriginal?.mode,
    resetKey: `${selectedId}-${tab}`,
  });

  let content: ReactNode = <EmptyReader message={emptyMessage} trashed={trashed} />;
  if (loading)
    content = (
      <div className="silo-empty-reader">
        <Spinner label="Loading link" />
      </div>
    );
  if (link)
    content =
      tab === 'original' ? (
        <Original key={link.id} link={link} state={original} showReader={() => setTab('reader')} />
      ) : (
        <ReaderArticle
          link={link}
          actions={actions}
          trashed={trashed}
          purgeWindowDays={purgeWindowDays}
          loading={loading}
          showLive={() => setTab('original')}
        />
      );
  return (
    <section
      className="silo-readerpane"
      data-reader-theme={tab === 'reader' && proseReady ? type.theme : undefined}
      aria-label="Link reader"
      ref={panelRef}
      tabIndex={-1}
      onPointerMove={(event) => {
        if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return;
        const head = event.currentTarget.querySelector('.silo-reader-head');
        setHeaderHovered(
          event.clientY - event.currentTarget.getBoundingClientRect().top <= 40 ||
            Boolean(head?.contains(event.target as Node)),
        );
      }}
      onPointerLeave={() => setHeaderHovered(false)}
      onPointerOver={(event) => {
        // Moves inside the iframe never reach this document, so entering it ends header hover.
        if (event.target instanceof HTMLIFrameElement) setHeaderHovered(false);
      }}
    >
      {liveHead === 'hidden' && <div className="silo-reader-reveal" aria-hidden="true" />}
      <div
        className="silo-reader-head"
        data-hidden={hidden}
        onFocusCapture={(event) => setHeaderFocused(keyboardFocus(event.target))}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setHeaderFocused(false);
        }}
      >
        {selectedId && (
          <>
            <div className="silo-reader-navigation" role="toolbar" aria-label="Reader navigation">
              <div className="silo-reader-tools">
                <IconButton
                  name="close"
                  label="Close reader"
                  onClick={close}
                  disabled={!selectedId}
                />
                <IconButton
                  name="up"
                  label="Previous"
                  onClick={() => step(-1)}
                  disabled={index <= 0}
                />
                <IconButton
                  name="down"
                  label="Next"
                  onClick={() => step(1)}
                  disabled={!canGoNext}
                />
              </div>
            </div>
            <div className="silo-reader-viewtools">
              <ReaderSegment id={id} tab={tab} setTab={setTab} disabled={!link} />
            </div>
            <div className="silo-reader-right">
              {shownOriginal && (
                <ReaderSettings
                  key={`settings-${selectedId}-${tab}`}
                  original={shownOriginal}
                  open={openMenu === 'settings'}
                  setOpen={(open) => setOpenMenu(open ? 'settings' : null)}
                />
              )}
              {showActions && (
                <div className="silo-reader-inline-actions" data-feed={isFeedPost(link)}>
                  <ReaderActions
                    actions={actions}
                    disabled={!link}
                    trashed={trashed}
                    feedPost={isFeedPost(link)}
                    archived={Boolean(link?.archivedAt)}
                    compact={phone}
                    link={link}
                  />
                </div>
              )}
              <ReaderMore
                key={selectedId}
                feedInMenu={feedInMenu}
                actions={actions}
                disabled={!link}
                trashed={trashed}
                link={link}
                original={shownOriginal}
                open={openMenu === 'more'}
                setOpen={(open) => setOpenMenu(open ? 'more' : null)}
              />
            </div>
          </>
        )}
      </div>
      {actions.feedback && (
        <div className="silo-toast" role="status">
          {actions.feedback}
        </div>
      )}
      {shownOriginal?.refresh.isError && (
        <div className="silo-toast" role="alert">
          Refresh failed
        </div>
      )}
      <div
        className="silo-reader-scroll"
        data-original={tab === 'original'}
        data-head={liveHead}
        ref={scrollRef}
        id={`${id}-panel`}
        {...panelSemantics(id, tab, Boolean(selectedId))}
      >
        <DockHostContext.Provider value={dockHost}>{content}</DockHostContext.Provider>
      </div>
      <div className="silo-reader-dock-host" ref={setDockElement} />
    </section>
  );
}
