import { useMutationState } from '@tanstack/react-query';
import { useEffect } from 'react';
import { clearNotice, useNotice } from '../lib/notices';

const NOTICE_MS = 5000;

/** A write held until the network returns. A scoped write can also pause to wait its turn. */
function useWaitingForConnection() {
  return (
    useMutationState({
      filters: { predicate: ({ state, options }) => state.isPaused && !options.scope },
    }).length > 0
  );
}

/** The app-wide message for failures and held writes that no component on screen can report. */
export function NoticeHost() {
  const notice = useNotice();
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(clearNotice, NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => clearNotice, []);
  const waiting = useWaitingForConnection();
  if (notice) {
    return (
      <div className="silo-toast" role="alert">
        {notice.message}
      </div>
    );
  }
  return waiting ? (
    <div className="silo-toast" role="status">
      Waiting for connection
    </div>
  ) : null;
}
