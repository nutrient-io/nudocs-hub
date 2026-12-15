import { formatRelativeTime, formatTime } from "../lib/format";

/** A time in the viewer's locale; the exact time (with zone) on hover. */
export function Time({
  iso,
  fallback = "—",
  relative = false,
}: {
  iso: string | null | undefined;
  fallback?: string;
  relative?: boolean;
}) {
  if (relative) {
    const t = formatRelativeTime(iso);
    if (!t || !iso) return <span>{fallback}</span>;
    return (
      <time dateTime={iso} title={t.exact}>
        {t.relative}
      </time>
    );
  }
  const t = formatTime(iso);
  if (!t || !iso) return <span>{fallback}</span>;
  return (
    <time dateTime={iso} title={t.exact}>
      {t.short}
    </time>
  );
}
