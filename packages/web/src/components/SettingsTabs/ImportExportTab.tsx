import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiError, apiUrl } from '../../api/client';
import {
  type ImportOutcome,
  type ImportResult,
  importLibrary,
  refreshAfterImport,
} from '../../api/importLibrary';
import { layoutMedia, useMediaQuery } from '../../lib/breakpoints';
import { rowDesc, rowLabel, settingsRow, settingsRowDivided } from './rowStyles';
import { SettingsSelect } from './SettingsSelect';

type ExportFormat = 'json' | 'yaml' | 'csv';

/** The Import row's state; `null` before any file has been picked. */
type ImportState =
  | { kind: 'parse-error' }
  | { kind: 'progress'; done: number; linkCount: number }
  | ({ kind: 'done' } & ImportOutcome)
  | null;

const EXPORT_FORMAT_OPTIONS = [
  { value: 'json', label: 'JSON' },
  { value: 'yaml', label: 'YAML' },
  { value: 'csv', label: 'CSV' },
] as const satisfies ReadonlyArray<{ value: ExportFormat; label: string }>;

function ChevronDownIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m4.5 6.5 3.5 3 3.5-3" />
    </svg>
  );
}

/**
 * The Export row's format picker — mirrors `PreferencesTab`'s
 * `TrashPurgeDropdown` structure/classes/a11y exactly (same
 * `silo-settings-select-*` classes, `role="listbox"`, Escape-to-close,
 * outside-pointerdown-to-close). Unlike the purge dropdown, this selection is
 * transient UI state only — it is NOT persisted to `/api/settings` (export
 * format is a per-download choice, not a setting).
 */
function ExportFormatDropdown({
  value,
  onChange,
}: {
  value: ExportFormat;
  onChange: (value: ExportFormat) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const listboxId = useId();
  const selectedLabel =
    EXPORT_FORMAT_OPTIONS.find((option) => option.value === value)?.label ?? value;

  useEffect(() => {
    if (!open) return;

    function onPointerDown(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }

    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  function selectValue(nextValue: ExportFormat) {
    onChange(nextValue);
    setOpen(false);
  }

  return (
    <span ref={rootRef} className="silo-settings-select-wrap">
      <button
        type="button"
        className="silo-settings-select-trigger"
        aria-label="Export format"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpen(false);
        }}
      >
        <span>{selectedLabel}</span>
        <span aria-hidden="true" className="silo-settings-select-chevron">
          <ChevronDownIcon />
        </span>
      </button>
      {open && (
        <div id={listboxId} role="listbox" className="silo-settings-select-menu">
          {EXPORT_FORMAT_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="option"
              aria-selected={option.value === value}
              className="silo-settings-select-option"
              onClick={() => selectValue(option.value)}
            >
              <span>{option.label}</span>
              {option.value === value && (
                <span aria-hidden="true" className="silo-settings-select-check">
                  ✓
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

/** Builds the `/api/export` URL for the given format — factored out of the click handler so it's directly testable without simulating an anchor click. */
export function exportUrl(format: ExportFormat): string {
  return apiUrl(`/api/export?format=${format}`);
}

/**
 * Triggers a browser download of the export at `format` via a throwaway
 * anchor (`href` + `download`, appended/clicked/removed) rather than
 * `window.location.assign` — this way the current Settings modal stays open
 * and no navigation occurs; the server's `Content-Disposition: attachment`
 * (see `packages/api/src/routes/export.ts`) is what actually makes the
 * browser download rather than navigate.
 */
function downloadExport(format: ExportFormat): void {
  const anchor = document.createElement('a');
  anchor.href = exportUrl(format);
  anchor.download = '';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

function failureMessage(failure: unknown): string {
  if (failure instanceof ApiError && failure.status > 0 && failure.message) return failure.message;
  return 'Import failed — try again.';
}

/** A count that expands to one line per item. */
function SkippedList({ label, lines }: { label: string; lines: string[] }) {
  if (lines.length === 0) return null;
  return (
    <>
      {' · '}
      <details style={{ display: 'inline' }}>
        <summary style={{ display: 'inline', cursor: 'pointer' }} title={lines.join('\n')}>
          {label}
        </summary>
        <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </details>
    </>
  );
}

function skipLine({ index, url, reason }: { index: number; url?: string; reason: string }): string {
  return `#${index}${url ? ` ${url}` : ''} — ${reason}`;
}

function ImportSummary({ result }: { result: ImportResult }) {
  const issues = result.highlightIssues ?? [];
  const lostHighlights = issues.reduce((sum, issue) => sum + issue.skipped, 0);
  return (
    <div>
      Imported {result.total} — {result.created} new, {result.merged} merged
      <SkippedList
        label={`${result.skipped.length} skipped`}
        lines={result.skipped.map(skipLine)}
      />
      <SkippedList
        label={`${lostHighlights} ${lostHighlights === 1 ? 'highlight' : 'highlights'} skipped`}
        lines={issues.map(skipLine)}
      />
    </div>
  );
}

/** Progress and outcome under the Import row. The status region stays mounted so it is announced. */
function ImportStatusLine({ state }: { state: ImportState }) {
  const done = state?.kind === 'done' ? state : null;
  const failed = done?.failure !== undefined;
  return (
    <div style={{ ...rowDesc, fontVariantNumeric: 'tabular-nums' }}>
      {state?.kind === 'parse-error' && <p role="alert">That file isn't valid JSON.</p>}
      {failed && <p role="alert">{failureMessage(done?.failure)}</p>}
      {failed && done && done.linkCount > 0 && (
        <p>
          Stopped after {done.result.total.toLocaleString()} of {done.linkCount.toLocaleString()}{' '}
          links. Running the same file again is safe.
        </p>
      )}
      <div role="status">
        {state?.kind === 'progress' &&
          `Importing ${state.done.toLocaleString()} of ${state.linkCount.toLocaleString()}…`}
        {done && (!failed || done.result.total > 0) && <ImportSummary result={done.result} />}
      </div>
    </div>
  );
}

/**
 * Settings → Import + Export. Export downloads `GET /api/export` in the picked format. Import
 * parses a silo JSON export here and posts it to `/api/import` in batches (`importLibrary`).
 */
export function ImportExportTab() {
  const phone = useMediaQuery(layoutMedia.phone);
  const [format, setFormat] = useState<ExportFormat>('json');
  const [importState, setImportState] = useState<ImportState>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();

  async function handleFileSelected(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // Reset the input's value immediately so re-selecting the SAME file still
    // fires a fresh `change` event next time (a browser suppresses `change`
    // when the `<input>`'s value/FileList would be unchanged).
    event.target.value = '';
    if (!file) return;

    let parsed: unknown;
    try {
      const text = await file.text();
      parsed = JSON.parse(text);
    } catch {
      setImportState({ kind: 'parse-error' });
      return;
    }

    const outcome = await importLibrary(parsed, (done, linkCount) =>
      setImportState({ kind: 'progress', done, linkCount }),
    );
    setImportState({ kind: 'done', ...outcome });
    refreshAfterImport(queryClient);
  }

  return (
    <>
      <div style={settingsRowDivided}>
        <div style={{ flex: 1 }}>
          <div style={rowLabel}>Import</div>
          <div style={rowDesc}>A silo export (JSON)</div>
          <ImportStatusLine state={importState} />
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="application/json,.json"
          style={{ display: 'none' }}
          onChange={handleFileSelected}
        />
        <button
          type="button"
          className="silo-settings-btn"
          disabled={importState?.kind === 'progress'}
          onClick={() => fileInputRef.current?.click()}
        >
          Choose file…
        </button>
      </div>
      <div style={settingsRow}>
        <div style={{ flex: 1 }}>
          <div style={rowLabel}>Export</div>
          <div style={rowDesc}>
            Links, tags, notes, highlights and reading positions. Not feeds, chats, settings, Trash
            or saved pages.
          </div>
        </div>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {phone ? (
            <SettingsSelect
              ariaLabel="Export format"
              value={format}
              groups={[{ options: [...EXPORT_FORMAT_OPTIONS] }]}
              onChange={setFormat}
            />
          ) : (
            <ExportFormatDropdown value={format} onChange={setFormat} />
          )}
          <button
            type="button"
            className="silo-settings-btn"
            onClick={() => downloadExport(format)}
          >
            Download
          </button>
        </span>
      </div>
    </>
  );
}
