import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useUpdateSettings } from '../api/hooks';
import { useLibrarianReady } from '../api/librarian';
import { useAuth } from '../auth/AuthContext';
import { layoutMedia, useMediaQuery } from '../lib/breakpoints';
import { useTheme } from '../theme/ThemeProvider';
import { MenuPresence } from './MenuPresence';
import { MenuAction, MenuSurface } from './MenuSurface';
import { ReaderIcon } from './reader/ReaderIcon';
import { useSettings } from './SettingsContext';

/** `page` on the view itself; `true` on a view that belongs to the item. */
function currentMark(path: string, to: string): 'page' | 'true' | undefined {
  if (path === to) return 'page';
  const within =
    to === '/' ? path === '/trash' || path.startsWith('/tags/') : path.startsWith(`${to}/`);
  return within ? 'true' : undefined;
}

function scrollPageToTop() {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  document
    .querySelector('.silo-content-body')
    ?.scrollTo({ top: 0, behavior: still ? 'auto' : 'smooth' });
}

export function MobileBar({ onSearch }: { onSearch: () => void }) {
  const { state: authState, logout } = useAuth();
  const librarianReady = useLibrarianReady();
  const phone = useMediaQuery(layoutMedia.phone);
  const [open, setOpen] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const { openSettings } = useSettings();
  const { theme, setTheme } = useTheme();
  const updateSettings = useUpdateSettings();
  const dark = theme === 'dark';
  useEffect(() => {
    if (!phone) setOpen(false);
  }, [phone]);
  if (!phone) return null;
  const destinations = [
    { to: '/', label: 'Library', icon: 'library' },
    { to: '/feeds', label: 'Feeds', icon: 'rss' },
    ...(librarianReady ? [{ to: '/librarian', label: 'Chat', icon: 'librarian' } as const] : []),
  ] as const;
  // Tapping the page you are on returns to its top instead of adding a history entry.
  const goTo = (to: string) => {
    if (location.pathname === to && !location.search) scrollPageToTop();
    else navigate(to);
  };
  return (
    <nav className="silo-mobile-bar" aria-label="Phone navigation">
      {destinations.map(({ to, label, icon }) => (
        <button
          key={to}
          type="button"
          className="silo-mobile-bar-button"
          aria-label={label}
          aria-current={currentMark(location.pathname, to)}
          onClick={() => {
            setOpen(false);
            goTo(to);
          }}
        >
          <ReaderIcon name={icon} size={28} />
        </button>
      ))}
      <button
        type="button"
        className="silo-mobile-bar-button"
        aria-label="Search"
        onClick={() => {
          setOpen(false);
          onSearch();
        }}
      >
        <ReaderIcon name="search" size={28} />
      </button>
      <button
        type="button"
        className="silo-mobile-bar-button silo-mobile-bar-more"
        aria-label="More"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <ReaderIcon name="more" size={28} />
      </button>
      <MenuPresence>
        {open && (
          <MenuSurface label="More" onClose={() => setOpen(false)}>
            <MenuAction
              icon={<ReaderIcon name="trash" />}
              onClick={() => {
                setOpen(false);
                navigate('/trash');
              }}
            >
              Trash
            </MenuAction>
            <MenuAction
              icon={<ReaderIcon name="settings" />}
              onClick={() => {
                setOpen(false);
                openSettings();
              }}
            >
              Settings
            </MenuAction>
            <MenuAction
              icon={<ReaderIcon name={dark ? 'sun' : 'moon'} />}
              onClick={() => {
                const next = dark ? 'light' : 'dark';
                setTheme(next);
                updateSettings.mutate({ theme: next });
                setOpen(false);
              }}
            >
              {dark ? 'Light mode' : 'Dark mode'}
            </MenuAction>
            {authState === 'authed' && (
              <MenuAction
                icon={<ReaderIcon name="logout" />}
                onClick={() => {
                  setOpen(false);
                  logout();
                }}
              >
                Log out
              </MenuAction>
            )}
            {import.meta.env.DEV && (
              <MenuAction
                icon={<ReaderIcon name="edit" />}
                onClick={() => {
                  setOpen(false);
                  window.dispatchEvent(new Event('silo:annotate'));
                }}
              >
                Annotate page
              </MenuAction>
            )}
          </MenuSurface>
        )}
      </MenuPresence>
    </nav>
  );
}
