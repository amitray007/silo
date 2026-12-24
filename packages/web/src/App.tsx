import { useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useEffect, useRef } from 'react';
import { Route, Routes } from 'react-router';
import { AuthProvider, type AuthState, useAuth } from './auth/AuthContext';
import { LoginGate } from './auth/LoginGate';
import { AppFrame } from './components';
import { ChunkErrorBoundary } from './components/ChunkErrorBoundary';
import { ReaderLayout } from './components/reader/ReaderLayout';
import { SegmentTabs } from './components/reader/ReaderSegment';
import { useOverlayHistory } from './lib/overlayHistory';
import { useEscapeLayer } from './lib/useEscapeLayer';
import { LibraryView } from './routes/LibraryView';
import { NotFoundView } from './routes/NotFoundView';
import { SettingsView } from './routes/SettingsView';
import { ContentFrame } from './routes/shared/ListHeader';
import { LoadingState } from './routes/shared/ListStates';
import { TagView } from './routes/TagView';
import { TrashView } from './routes/TrashView';

const FeedsView = lazy(() =>
  import('./routes/FeedsView').then((module) => ({ default: module.FeedsView })),
);
const LibrarianView = lazy(() =>
  import('./routes/LibrarianView').then((module) => ({ default: module.LibrarianView })),
);
const FeedView = lazy(() =>
  import('./routes/FeedView').then((module) => ({ default: module.FeedView })),
);

function FeedRouteLoading({ detail = false }: { detail?: boolean }) {
  return (
    <ReaderLayout links={[]} title="Feeds" loading>
      <ContentFrame
        title="Feeds"
        headerSlot={null}
        headerBelow={
          detail ? (
            <div className="silo-feed-tabs">
              <SegmentTabs
                id="feed-loading"
                tab="inbox"
                disabled
                label="Feed posts"
                tabs={[
                  { value: 'inbox', label: 'Inbox' },
                  { value: 'archive', label: 'Archive' },
                ]}
                setTab={() => {}}
              />
            </div>
          ) : undefined
        }
      >
        <LoadingState />
      </ContentFrame>
    </ReaderLayout>
  );
}

function LibrarianRouteLoading() {
  return (
    <div className="silo-three-pane" data-reader="false">
      <section className="silo-listpane" aria-label="Chats">
        <ContentFrame title="Chats" headerSlot={null}>
          <LoadingState />
        </ContentFrame>
      </section>
    </div>
  );
}

/**
 * The real route table (W5): `AppFrame` is the layout route (renders the
 * sidebar + an `<Outlet/>`) wrapping each content view. Views are thin
 * `ComingSoon` wrappers for now — the list/capture/edit screens land one at a
 * time into this frame in later slices.
 */
function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppFrame />}>
        <Route path="/" element={<LibraryView />} />
        <Route
          path="/feeds"
          element={
            <ChunkErrorBoundary kind="feed" key="feeds">
              <Suspense fallback={<FeedRouteLoading />}>
                <FeedsView />
              </Suspense>
            </ChunkErrorBoundary>
          }
        />
        <Route
          path="/feeds/:id"
          element={
            <ChunkErrorBoundary kind="feed" key="feed">
              <Suspense fallback={<FeedRouteLoading detail />}>
                <FeedView />
              </Suspense>
            </ChunkErrorBoundary>
          }
        />
        <Route
          path="/librarian"
          element={
            <ChunkErrorBoundary kind="librarian" key="librarian">
              <Suspense fallback={<LibrarianRouteLoading />}>
                <LibrarianView />
              </Suspense>
            </ChunkErrorBoundary>
          }
        />
        <Route path="/trash" element={<TrashView />} />
        <Route path="/tags/:name" element={<TagView />} />
        <Route path="/settings/*" element={<SettingsView />} />
        <Route path="*" element={<NotFoundView />} />
      </Route>
    </Routes>
  );
}

const keepOpen = () => {};

/** The login screen as a modal layer: the app behind it keeps its state and takes no input. */
function LoginOverlay() {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  useEscapeLayer(true, keepOpen);
  useOverlayHistory(true, keepOpen);
  return (
    <dialog
      ref={ref}
      className="silo-login-overlay"
      aria-label="Log in again"
      // Android's Back closes a native dialog whatever the page says, so it opens again.
      onClose={() => ref.current?.showModal()}
    >
      <LoginGate />
    </dialog>
  );
}

/** Refetches everything once a lost session is back. */
function useRefetchAfterLogin(state: AuthState) {
  const queryClient = useQueryClient();
  const lost = useRef(false);
  useEffect(() => {
    if (state === 'needs-login') lost.current = true;
    else if (lost.current) {
      lost.current = false;
      void queryClient.invalidateQueries();
    }
  }, [state, queryClient]);
}

/**
 * Gates `AppRoutes` behind the auth state: `'loading'` renders nothing (avoids
 * flashing the login card before the first check resolves). Without a session
 * in this page load, `LoginGate` renders instead of the routes. A session lost
 * later puts it over the mounted app, so typed text survives.
 */
function AuthGate() {
  const { state, sessionHeld } = useAuth();
  useRefetchAfterLogin(state);

  if (state === 'loading') return null;
  if (!sessionHeld) return <LoginGate />;
  return (
    <>
      <AppRoutes />
      {state === 'needs-login' && <LoginOverlay />}
    </>
  );
}

/**
 * `AuthProvider` wraps the gate here (rather than in `main.tsx`) because it
 * needs the api client, which works unmodified either place, but keeping it
 * inside `App`'s own tree keeps `main.tsx` a pure provider-stack and this
 * file the single "what does the authenticated app look like" entry point.
 * It sits inside `QueryClientProvider` + `BrowserRouter` (both already wrap
 * `<App/>` in `main.tsx`), which is what it needs.
 */
export function App() {
  return (
    <AuthProvider>
      <AuthGate />
    </AuthProvider>
  );
}
