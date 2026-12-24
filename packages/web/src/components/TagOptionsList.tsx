import { useEffect, useId, useRef, useState } from 'react';
import { useAddTag, useCreateTag, useRemoveTag, useTags } from '../api/hooks';
import type { LinkJson } from '../api/types';
import { layoutMedia, useMediaQuery } from '../lib/breakpoints';
import { buildTagOptions, defaultTagChoice } from '../lib/tagOptions';
import { MenuSurface } from './MenuSurface';

/** Live tag membership, shared by strip, submenu, and edit tokens. */
export function useLinkTags(link: LinkJson) {
  const [tags, setTags] = useState(link.tags);
  const [error, setError] = useState('');
  useEffect(() => setTags(link.tags), [link.tags]);
  const add = useAddTag(link.id);
  const remove = useRemoveTag(link.id);
  const create = useCreateTag();
  const busy = add.isPending || remove.isPending || create.isPending;
  async function toggle(name: string, active: boolean, isNew = false) {
    if (busy) return;
    setError('');
    try {
      if (isNew) name = (await create.mutateAsync(name)).name;
      if (active) await remove.mutateAsync(name);
      else await add.mutateAsync(name);
      setTags((current) =>
        active ? current.filter((tag) => tag !== name) : [...new Set([...current, name])],
      );
    } catch {
      setError("Couldn't update tags. Try again.");
    }
  }
  return { tags, toggle, busy, error };
}

type Membership = ReturnType<typeof useLinkTags>;

function useTagOptions(tags: string[], query: string) {
  const { data } = useTags();
  const all = data?.tags ?? [];
  const { opts, hidden } = buildTagOptions(all, tags, query);
  const name = query.trim();
  const canCreate =
    name.length > 0 &&
    ![...all.map((tag) => tag.name), ...tags].some(
      (tag) => tag.toLowerCase() === name.toLowerCase(),
    );
  return { opts, hidden, name, canCreate, all };
}

function TagChoices({
  membership,
  query,
  onChosen,
  selected = -1,
  listId,
}: {
  membership: Membership;
  query: string;
  onChosen?: (() => void) | undefined;
  selected?: number;
  listId: string;
}) {
  const { opts, hidden, name, canCreate, all } = useTagOptions(membership.tags, query);
  return (
    <div id={listId} role="listbox" aria-label="Tags" aria-multiselectable="true">
      {opts.map((opt, index) => (
        <button
          id={`${listId}-${index}`}
          type="button"
          role="option"
          aria-selected={opt.active}
          key={opt.name}
          disabled={membership.busy}
          className={`silo-menu-item silo-tag-option${selected === index ? ' is-current' : ''}`}
          onClick={() => {
            void membership.toggle(opt.name, opt.active);
            onChosen?.();
          }}
        >
          <span
            className={`silo-tag-checkbox${opt.active ? ' is-checked' : ''}`}
            aria-hidden="true"
          >
            {opt.active && (
              <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
                <path
                  d="m3.5 8.5 3 3 6-7"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </span>
          <span className="silo-tag-name">{opt.name}</span>
          <span className="silo-tag-count">
            {all.find((tag) => tag.name === opt.name)?.count ?? 0}
          </span>
        </button>
      ))}
      {canCreate && (
        <button
          id={`${listId}-${opts.length}`}
          type="button"
          role="option"
          aria-selected="false"
          className={`silo-menu-item silo-tag-option${selected === opts.length ? ' is-current' : ''}`}
          disabled={membership.busy}
          onClick={() => {
            void membership.toggle(name, false, true);
            onChosen?.();
          }}
        >
          <span className="silo-tag-checkbox silo-tag-create" aria-hidden="true">
            +
          </span>
          <span className="silo-tag-name">Create “{name}”</span>
        </button>
      )}
      {hidden > 0 && <div className="silo-tag-more">{hidden} more, type to filter</div>}
      {opts.length === 0 && !canCreate && <div className="silo-tag-more">No tags yet</div>}
    </div>
  );
}

export function TagPicker({
  membership,
  link,
  onClose,
  className,
  onMouseEnter,
  onMouseLeave,
}: {
  membership: Membership;
  link: LinkJson;
  onClose: () => void;
  className?: string;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}) {
  const [query, setQuery] = useState('');
  const id = useId();
  const phone = useMediaQuery(layoutMedia.phone);
  return (
    <MenuSurface
      className={`silo-tag-picker ${className ?? ''}`}
      // On a phone the picker is its own sheet and is titled for what it edits.
      {...(phone ? { label: 'Tags' } : { link })}
      onClose={onClose}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div className="silo-tag-search">
        <input
          className="silo-field"
          aria-label="Find or create tag"
          placeholder="Find or create tag"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <TagChoices membership={membership} query={query} listId={id} />
      {membership.error && <div role="alert">{membership.error}</div>}
    </MenuSurface>
  );
}

export function TagTokenField({
  membership,
  open,
  onOpenChange,
}: {
  membership: Membership;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [query, setQuery] = useState('');
  // Null until an arrow key moves off the default choice.
  const [moved, setMoved] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const { opts, canCreate, name } = useTagOptions(membership.tags, query);
  const count = opts.length + Number(canCreate);
  const selected = Math.min(moved ?? defaultTagChoice(opts, name, canCreate), count - 1);
  const changeOpen = (value: boolean) => {
    onOpenChange(value);
  };
  const moveSelection = (step: number) =>
    setMoved(count ? (selected + step + count) % count : null);
  // Enter only adds; an assigned or absent choice leaves the tags as they are.
  const chooseSelected = () => {
    const choice = opts[selected];
    if (selected >= 0 && !choice?.active)
      void membership.toggle(choice?.name ?? name, false, !choice);
    setQuery('');
    setMoved(null);
  };
  return (
    <fieldset
      aria-label="Tags"
      className="silo-tag-token-group"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) changeOpen(false);
      }}
    >
      <div className="silo-tag-tokens">
        {membership.tags.map((tag) => (
          <span className="silo-tag-token" key={tag}>
            <b>#</b>
            <span>{tag}</span>
            <button
              type="button"
              title="Remove"
              aria-label={`Remove tag ${tag}`}
              disabled={membership.busy}
              onClick={() => void membership.toggle(tag, true)}
            >
              ×
            </button>
          </span>
        ))}
        <input
          ref={input}
          id="edit-tags"
          role="combobox"
          aria-label="Tags"
          aria-expanded={open}
          aria-controls={id}
          aria-activedescendant={open && selected >= 0 ? `${id}-${selected}` : undefined}
          aria-autocomplete="list"
          placeholder="Add tag"
          value={query}
          onFocus={() => changeOpen(true)}
          onChange={(event) => {
            setQuery(event.target.value);
            setMoved(null);
            changeOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              changeOpen(true);
              moveSelection(event.key === 'ArrowDown' ? 1 : -1);
            }
            if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && open && count) {
              event.preventDefault();
              chooseSelected();
            }
            if (event.key === 'Backspace' && !event.repeat && !query && membership.tags.length)
              void membership.toggle(membership.tags.at(-1) as string, true);
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              changeOpen(false);
            }
          }}
        />
      </div>
      {open && (
        <div className="silo-tag-suggestions">
          <TagChoices
            membership={membership}
            query={query}
            selected={selected}
            listId={id}
            onChosen={() => {
              setQuery('');
              setMoved(null);
              input.current?.focus();
            }}
          />
        </div>
      )}
      {membership.error && <div role="alert">{membership.error}</div>}
    </fieldset>
  );
}
