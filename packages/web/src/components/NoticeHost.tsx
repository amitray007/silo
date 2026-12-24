import { useEffect } from 'react';
import { clearNotice, useNotice } from '../lib/notices';

const NOTICE_MS = 5000;

/** The app-wide message for failures that no component on screen can report. */
export function NoticeHost() {
  const notice = useNotice();
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(clearNotice, NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => clearNotice, []);
  return notice ? (
    <div className="silo-toast" role="alert">
      {notice.message}
    </div>
  ) : null;
}
