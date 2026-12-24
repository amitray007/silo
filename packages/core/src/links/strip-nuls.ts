/** Postgres text and jsonb cannot hold a NUL, so every string in a capture loses it before a write. */
export function stripNuls<T>(value: T): T {
  if (typeof value === 'string') return value.replaceAll('\0', '') as T;
  if (Array.isArray(value)) return value.map(stripNuls) as T;
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, stripNuls(entry)]),
  ) as T;
}
