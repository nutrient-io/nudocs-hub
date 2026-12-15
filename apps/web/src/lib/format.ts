// Display helpers. Times use the viewer's own locale (the browser default), not a fixed one.

const shortFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const exactFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "full",
  timeStyle: "long",
});
const sameYearDateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const otherYearDateFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
});

export function formatTime(iso: string | null | undefined): { short: string; exact: string } | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return { short: shortFormat.format(d), exact: exactFormat.format(d) };
}

export function formatRelativeTime(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): { relative: string; exact: string } | null {
  if (!iso) return null;
  const d = new Date(iso);
  const ts = d.getTime();
  if (Number.isNaN(ts)) return null;

  const exact = exactFormat.format(d);
  const diffMs = nowMs - ts;

  if (diffMs >= -60_000 && diffMs < 60_000) {
    return { relative: "just now", exact };
  }
  if (diffMs >= 60_000 && diffMs < 3_600_000) {
    return { relative: `${Math.floor(diffMs / 60_000)}m ago`, exact };
  }
  if (diffMs >= 3_600_000 && diffMs < 86_400_000) {
    return { relative: `${Math.floor(diffMs / 3_600_000)}h ago`, exact };
  }
  if (diffMs >= 86_400_000 && diffMs < 7 * 86_400_000) {
    return { relative: `${Math.floor(diffMs / 86_400_000)}d ago`, exact };
  }

  const nowYear = new Date(nowMs).getFullYear();
  const formatted =
    d.getFullYear() === nowYear ? sameYearDateFormat.format(d) : otherYearDateFormat.format(d);
  return { relative: formatted, exact };
}

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export const KIND_LABEL = { html: "HTML", pdf: "PDF", docx: "Word", xlsx: "Excel" } as const;

export const DATA_CLASS_LABEL = {
  working: "Working",
  confidential: "Confidential",
  customer: "Customer data",
} as const;

export const ROLE_LABEL = {
  owner: "Owner",
  editor: "Editor",
  commenter: "Commenter",
  viewer: "Viewer",
} as const;

/** "1 script", "2 scripts". */
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
