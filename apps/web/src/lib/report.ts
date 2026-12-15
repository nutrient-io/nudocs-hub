// The sanitiser's report (packages/sandbox prepareArtifactHtml), in a short line of words.

import type { DataClass, RenderMode, SanitiseReport } from "../api/types";
import { plural } from "./format";

const REMOVED: [keyof SanitiseReport, string, string?][] = [
  ["scripts", "script"],
  ["eventHandlers", "event handler"],
  ["links", "external resource link"],
  ["metaHttpEquiv", "meta refresh or header", "meta refreshes or headers"],
  ["base", "base address", "base addresses"],
  ["frames", "frame"],
  ["plugins", "embedded plugin"],
  ["pings", "link ping"],
  ["hrefAnimations", "animated link"],
];

function list(parts: string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * "Removed 2 scripts and 1 event handler. Web links open in a new tab." or null when the
 * sanitiser changed nothing (or the page rendered interactive, where the report is all zero).
 */
export function describeReport(report: SanitiseReport | null | undefined): string | null {
  if (!report) return null;
  const removed = REMOVED.flatMap(([key, one, many]) => {
    const n = report[key] ?? 0;
    return n > 0 ? [plural(n, one, many)] : [];
  });
  const sentences: string[] = [];
  if (removed.length > 0) sentences.push(`Removed ${list(removed)}.`);
  if (report.neutralisedLinks > 0) sentences.push("Web links open in a new tab.");
  return sentences.length > 0 ? sentences.join(" ") : null;
}

/** The plain-words line saying which render mode is in effect, and why. */
export function describeMode(mode: RenderMode, dataClass: DataClass, optIn: boolean): string {
  if (mode === "interactive") {
    if (dataClass === "confidential" && optIn) {
      return "Interactive view: the owner allowed scripts for this confidential item. They run in an isolated sandbox.";
    }
    return "Interactive view: scripts run in an isolated sandbox.";
  }
  if (dataClass === "customer") return "Static view: scripts are always turned off for customer data.";
  return "Static view: scripts are turned off for confidential items.";
}
