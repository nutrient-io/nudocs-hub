import type { CommentAnchor, HtmlCommentAnchor, PassageRange, TextQuote } from "@artifact-hub/sandbox/client";
import type { CommentAnchors } from "../api/types";

type Pin = CommentAnchors["anchors"][number];
export type PagePin = Pin | (Omit<Pin, "anchor"> & { anchor: PassageRange; version_number: number });
export type PassageStatus = "matched" | "ambiguous" | "orphaned";
type Snapshot = { text: string; revision: number };

const squash = (s: string) => s.replace(/\s+/g, " ");
const wordAtStart = /^[\p{L}\p{M}\p{N}_]/u;
const wordAtEnd = /[\p{L}\p{M}\p{N}_]$/u;

/** Compare locations only AFTER a unique quote match. A path cannot decide between duplicates.
 * Inserting inline markup inside the original element doesn't by itself mean the passage moved. */
export function passagePlacement(origin?: CommentAnchor, current?: HtmlCommentAnchor) {
  if (origin?.kind !== "html" || !origin.tag || !current?.tag) return undefined;
  return origin.id === current.id && origin.path.every((part, i) => part === current.path[i])
    ? "exact"
    : "moved";
}

/** A unique, unchanged passage anywhere on this page. Never break ties with the old DOM path.
 * Snapshot line breaks are block boundaries, not whitespace to match across. */
export function locatePassage(page: Snapshot, quote: TextQuote): PassageRange | "ambiguous" | "orphaned" {
  const exact = squash(quote.exact).trim();
  const before = squash(quote.prefix ?? "");
  const after = squash(quote.suffix ?? "");
  if (!exact) return "orphaned";
  const needle = before + exact + after;
  const at = page.text.indexOf(needle);
  if (at < 0) return "orphaned";
  if (page.text.indexOf(needle, at + 1) >= 0) return "ambiguous";
  const start = at + before.length;
  const end = start + exact.length;
  // Don't carry a bare word or number into a longer one ("12" becoming "120" or "12.5").
  // Allow for a sign, two normalized spaces and a currency symbol of up to two UTF-16 units.
  const left = page.text.slice(Math.max(0, start - 5), start);
  const right = page.text.slice(end, end + 5);
  if (!before && wordAtStart.test(exact) && wordAtEnd.test(left)) return "orphaned";
  if (!after && wordAtEnd.test(exact) && wordAtStart.test(right)) return "orphaned";
  if (!before.trim() && /^\d/.test(exact) && /\d[.,]$/.test(left)) return "orphaned";
  if (!after && /\d$/.test(exact) && /^[.,]\d/.test(right)) return "orphaned";
  // A sign outside the saved context can change the amount even when the currency symbol
  // is inside the quote or its prefix. Spaces here must never cross a block boundary.
  if (/^(?:\p{Sc} ?)?\d/u.test(exact)) {
    const sign = /([-−(]) ?(?:\p{Sc} ?)?$/u.exec(left);
    if (sign && sign[0].length > before.length) {
      if (sign[1] !== "(") return "orphaned";
      if (/^(?:\p{Sc} ?)?\d[\d., ]*(?:%|\p{Sc})?$/u.test(exact) && /^ ?(?:\p{Sc} ?)?\)/u.test(right)) {
        return "orphaned";
      }
    }
  }
  return { kind: "passage", start, end, revision: page.revision };
}

export function pagePins(data: CommentAnchors | undefined, snapshot: Snapshot | null) {
  const pins: PagePin[] = [...(data?.anchors ?? [])];
  const statuses = new Map<string, PassageStatus>();
  if (snapshot && data?.earlier) {
    for (const candidate of data.earlier) {
      const quote = candidate.anchor.text;
      if (!quote) continue;
      const match = locatePassage(snapshot, quote);
      if (typeof match === "string") {
        statuses.set(candidate.thread_id, match);
        continue;
      }
      statuses.set(candidate.thread_id, "matched");
      pins.push({ ...candidate, anchor: match });
    }
  }
  return { pins, statuses };
}
