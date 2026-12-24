import { useSyncExternalStore } from 'react';

/** The one failure message on screen. A new object per failure restarts its timer. */
type Notice = { message: string };

let current: Notice | null = null;
const listeners = new Set<() => void>();

function publish(next: Notice | null) {
  current = next;
  for (const listener of listeners) listener();
}

export const raiseNotice = (message: string) => publish({ message });
export const clearNotice = () => publish(null);

export function useNotice() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
}
