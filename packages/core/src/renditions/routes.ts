// Which producer makes a rendition, and which data classes it may be given. The hub keeps an
// ordered list of routes (apps/hub/src/renditions.ts); the first whose producer supports the
// item kind and rendition kind serves it. Order matters: the local HTML producer comes before
// any vendor's, so HTML never leaves the hub.

import type { DataClass } from "../services/items.js";
import type { RenditionKind, RenditionProducer, RenditionSourceKind } from "./types.js";

export interface RenditionRoute {
  producer: RenditionProducer;
  /** Passed to getOrBuildRendition as `dataClasses`: the classes whose bytes this producer may receive. */
  dataClasses: readonly DataClass[];
}

/** The first route whose producer makes `kind` from `itemKind`, or null. */
export function pickRenditionRoute(
  routes: readonly RenditionRoute[],
  itemKind: RenditionSourceKind,
  kind: RenditionKind,
): RenditionRoute | null {
  return routes.find((r) => r.producer.supports(itemKind, kind)) ?? null;
}
