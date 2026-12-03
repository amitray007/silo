// Refuses anything that is not a loopback, explicitly named, disposable benchmark database.

const DATABASE_NAME = /^silo_perf_[a-z0-9_]{1,40}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Returns { name, host, port } or throws. Never reads the environment. */
export function assertDisposableUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('database URL is not a valid URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('database URL must use postgres://');
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`database host "${url.hostname}" is not loopback (localhost, 127.0.0.1, ::1)`);
  }
  if (raw.includes('?') || raw.includes('#'))
    throw new Error('database URL must not include a query string or fragment');
  const name = decodeURIComponent(url.pathname.slice(1));
  if (!DATABASE_NAME.test(name)) {
    throw new Error(`database name "${name}" must match ${DATABASE_NAME} (disposable only)`);
  }
  return { name, host: url.hostname, port: url.port || '5432' };
}

/** The same server's maintenance database, for `seed --create`. */
export function adminUrl(raw) {
  const url = new URL(raw);
  url.pathname = '/postgres';
  return url.toString();
}
