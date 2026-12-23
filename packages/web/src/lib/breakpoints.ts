import { useSyncExternalStore } from 'react';

/** Keep the CSS width modes in layout.css aligned with these boundaries. */
export const layoutMedia = {
  phone: '(max-width: 640px)',
  /** Below this a feed post's Save and Archive do not fit the reader head. */
  narrowReaderHead: '(max-width: 389px)',
  sidebar: '(min-width: 641px)',
  fullWindowReader: '(max-width: 1023px)',
} as const;

export function useMediaQuery(query: string) {
  return useSyncExternalStore(
    (notify) => {
      const media = matchMedia(query);
      media.addEventListener('change', notify);
      return () => media.removeEventListener('change', notify);
    },
    () => matchMedia(query).matches,
    () => false,
  );
}
