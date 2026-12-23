import { lazy, type RefObject, Suspense, useEffect, useRef } from 'react';
import { layoutMedia, useMediaQuery } from '../lib/breakpoints';
import { useOverlayHistory } from '../lib/overlayHistory';
import { useEscapeLayer } from '../lib/useEscapeLayer';
import { ChunkErrorBoundary } from './ChunkErrorBoundary';
import { ModalHeader, ModalShell } from './ModalShell';
import { ReaderIcon } from './reader/ReaderIcon';
import { type SettingsTab, useSettings } from './SettingsContext';
import { Spinner } from './Spinner';

const AccessTab = lazy(() =>
  import('./SettingsTabs/AccessTab').then((module) => ({ default: module.AccessTab })),
);
const AiTab = lazy(() =>
  import('./SettingsTabs/AiTab').then((module) => ({ default: module.AiTab })),
);
const ImportExportTab = lazy(() =>
  import('./SettingsTabs/ImportExportTab').then((module) => ({ default: module.ImportExportTab })),
);
const PluginsTab = lazy(() =>
  import('./SettingsTabs/PluginsTab').then((module) => ({ default: module.PluginsTab })),
);
const PreferencesTab = lazy(() =>
  import('./SettingsTabs/PreferencesTab').then((module) => ({ default: module.PreferencesTab })),
);
const ReaderTab = lazy(() =>
  import('./SettingsTabs/ReaderTab').then((module) => ({ default: module.ReaderTab })),
);

const LinksTab = lazy(() =>
  import('./SettingsTabs/LinksTab').then((module) => ({ default: module.LinksTab })),
);

const TABS: { key: SettingsTab; name: string }[] = [
  { key: 'plugins', name: 'Plugins' },
  { key: 'ai', name: 'AI' },
  { key: 'prefs', name: 'Preferences' },
  { key: 'reader', name: 'Reader' },
  { key: 'links', name: 'Links' },
  { key: 'import', name: 'Import & export' },
  { key: 'access', name: 'Access' },
];

function SettingsTabStrip({
  tab,
  onSelect,
}: {
  tab: SettingsTab;
  onSelect: (t: SettingsTab) => void;
}) {
  return (
    <div role="tablist" aria-label="Settings sections" className="silo-settings-tabs">
      <span className="silo-settings-nav-title">Settings</span>
      {TABS.map((t, index) => {
        const active = t.key === tab;
        return (
          <button
            key={t.key}
            type="button"
            role="tab"
            id={`settings-tab-${t.key}`}
            onClick={() => onSelect(t.key)}
            aria-selected={active}
            aria-controls={`settings-panel-${tab}`}
            tabIndex={active ? 0 : -1}
            onKeyDown={(event) => {
              if (
                !['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(
                  event.key,
                )
              )
                return;
              event.preventDefault();
              const delta = ['ArrowDown', 'ArrowRight'].includes(event.key) ? 1 : -1;
              let next = (index + delta + TABS.length) % TABS.length;
              if (event.key === 'Home') next = 0;
              if (event.key === 'End') next = TABS.length - 1;
              const target = TABS[next];
              if (target) {
                onSelect(target.key);
                document.getElementById(`settings-tab-${target.key}`)?.focus();
              }
            }}
            className="silo-settings-tab"
          >
            {t.name}
          </button>
        );
      })}
    </div>
  );
}

const TAB_DESCRIPTIONS: Record<SettingsTab, string> = {
  plugins: 'Choose the details silo captures and shows for each source.',
  ai: 'Optional AI features, using your own provider key.',
  prefs: 'How silo looks and how long it keeps things.',
  reader: 'How articles look and sound, on every device.',
  links: 'Hide tracking parameters from the links silo shows and serves.',
  import: 'Move your library in and out.',
  access: 'Connect agents and other tools to silo.',
};

function ActiveTabPanel({ tab }: { tab: SettingsTab }) {
  const { pluginFocus, clearPluginFocus } = useSettings();
  switch (tab) {
    case 'plugins':
      return <PluginsTab focusPlugin={pluginFocus} onPluginFocused={clearPluginFocus} />;
    case 'ai':
      return <AiTab />;
    case 'prefs':
      return <PreferencesTab />;
    case 'reader':
      return <ReaderTab />;
    case 'links':
      return <LinksTab />;
    case 'import':
      return <ImportExportTab />;
    case 'access':
      return <AccessTab />;
    default:
      return null;
  }
}

function SettingsPanel({
  tab,
  phone,
  slide,
}: {
  tab: SettingsTab;
  phone: boolean;
  slide: boolean;
}) {
  return (
    <div
      id={`settings-panel-${tab}`}
      className="silo-settings-panel"
      role={phone ? undefined : 'tabpanel'}
      aria-labelledby={phone ? undefined : `settings-tab-${tab}`}
      data-slide={(phone && slide) || undefined}
    >
      {!phone && <h3>{TABS.find((entry) => entry.key === tab)?.name}</h3>}
      <p className="silo-settings-lead">{TAB_DESCRIPTIONS[tab]}</p>
      <ChunkErrorBoundary kind="settings" key={tab}>
        <Suspense fallback={<Spinner label="Loading settings" />}>
          <ActiveTabPanel tab={tab} />
        </Suspense>
      </ChunkErrorBoundary>
    </div>
  );
}

/** The phone's first level: one row per section. */
function SettingsList({
  covered,
  slide,
  onSelect,
}: {
  covered: boolean;
  slide: boolean;
  onSelect: (t: SettingsTab) => void;
}) {
  return (
    <nav
      aria-label="Settings sections"
      className="silo-settings-list"
      data-covered={covered || undefined}
      data-slide={slide || undefined}
      inert={covered}
    >
      {TABS.map((t) => (
        <button
          key={t.key}
          type="button"
          id={`settings-row-${t.key}`}
          className="silo-settings-row"
          onClick={() => onSelect(t.key)}
        >
          <span>
            <span className="silo-settings-row-name">{t.name}</span>
            <span className="silo-settings-row-about">{TAB_DESCRIPTIONS[t.key]}</span>
          </span>
          <ReaderIcon name="back" />
        </button>
      ))}
    </nav>
  );
}

/** Focus the section heading going in, and the section's row coming out. */
function useLevelFocus(
  section: boolean | undefined,
  tab: SettingsTab,
  heading: RefObject<HTMLHeadingElement | null>,
) {
  const previous = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    if (section) heading.current?.focus({ preventScroll: true });
    else if (section === false && previous.current)
      document.getElementById(`settings-row-${tab}`)?.focus({ preventScroll: true });
    previous.current = section;
  }, [section, tab, heading]);
}

export function SettingsModal() {
  const { tab, setTab, inSection, showList, closeSettings } = useSettings();
  const phone = useMediaQuery(layoutMedia.phone);
  const section = phone && inSection;
  const heading = useRef<HTMLHeadingElement>(null);
  // No slide for the level Settings opened on.
  const opened = useRef(inSection);
  const moved = useRef(false);
  moved.current ||= inSection !== opened.current;
  const name = TABS.find((entry) => entry.key === tab)?.name ?? '';
  // These effects run after ModalShell's, so the section is the newer layer.
  useOverlayHistory(section, showList);
  useEscapeLayer(section, showList);
  useLevelFocus(phone ? inSection : undefined, tab, heading);

  return (
    <ModalShell
      width={780}
      maxHeight="min(560px, 100%)"
      ariaLabel="Settings"
      onClose={closeSettings}
      variant="settings"
    >
      <ModalHeader
        title={section ? name : 'Settings'}
        titleRef={phone ? heading : undefined}
        start={
          section && (
            <button
              type="button"
              className="silo-settings-back"
              aria-label="Back to Settings"
              onClick={showList}
            >
              <ReaderIcon name="back" />
            </button>
          )
        }
        onClose={closeSettings}
        showCloseIcon
      />
      {phone ? (
        <SettingsList covered={inSection} slide={moved.current} onSelect={setTab} />
      ) : (
        <SettingsTabStrip tab={tab} onSelect={setTab} />
      )}
      {(!phone || inSection) && (
        <SettingsPanel tab={tab} phone={phone} slide={moved.current} />
      )}
    </ModalShell>
  );
}
