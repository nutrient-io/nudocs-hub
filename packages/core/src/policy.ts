// Centralized Data-Class Egress & Capability Policy Matrix.
//
// Single authoritative source of truth governing what capabilities, viewers, renditions,
// external vendors, and sharing modes are permitted for each data class (`working`,
// `confidential`, `customer`). Enforced across core services and verified by
// `packages/core/test/security-compliance.test.ts`.

import type { DataClass } from "./services/items.js";

export interface DataClassPolicy {
  readonly dataClass: DataClass;
  /** Whether HTML items may run scripts (interactive mode). Always false for `customer`. */
  readonly allowInteractiveHtml: boolean;
  /** Whether HTML items default to interactive without explicit owner opt-in. */
  readonly defaultInteractiveHtml: boolean;
  /** Whether HTML items may declare bridge capabilities (`state`, `files`, `viewer`, `ai`, `connector:*`). */
  readonly allowBridgeCapabilities: boolean;
  /** Whether bytes may be copied to Nutrient DWS Viewer API. Never true for `customer`. */
  readonly allowDwsViewer: boolean;
  /** Whether bytes may be sent to DWS `/viewer/build` renditions. Never true for `customer`. */
  readonly allowDwsRenditions: boolean;
  /** Whether local hub-side HTML -> Markdown conversion is allowed (zero external egress). */
  readonly allowLocalHtmlMarkdown: boolean;
  /** Whether Nutrient AI Gateway (`ai` bridge capability) is allowed. */
  readonly allowAiGateway: boolean;
  /** Whether internal read-only connectors (`connector:*`) are allowed. */
  readonly allowConnectors: boolean;
  /** Whether external guest links may be created for items in this class. */
  readonly allowGuestLinks: boolean;
  /** Whether comment bodies / quotes may be posted into Slack notification threads. */
  readonly allowSlackCommentBodies: boolean;
}

export const DATA_CLASS_POLICIES: Readonly<Record<DataClass, DataClassPolicy>> = {
  working: {
    dataClass: "working",
    allowInteractiveHtml: true,
    defaultInteractiveHtml: true,
    allowBridgeCapabilities: true,
    allowDwsViewer: true,
    allowDwsRenditions: true,
    allowLocalHtmlMarkdown: true,
    allowAiGateway: true,
    allowConnectors: true,
    allowGuestLinks: true,
    allowSlackCommentBodies: true,
  },
  confidential: {
    dataClass: "confidential",
    allowInteractiveHtml: true,
    defaultInteractiveHtml: false,
    allowBridgeCapabilities: false,
    allowDwsViewer: true,
    allowDwsRenditions: true,
    allowLocalHtmlMarkdown: true,
    allowAiGateway: false,
    allowConnectors: false,
    allowGuestLinks: true,
    allowSlackCommentBodies: false,
  },
  customer: {
    dataClass: "customer",
    allowInteractiveHtml: false,
    defaultInteractiveHtml: false,
    allowBridgeCapabilities: false,
    allowDwsViewer: false,
    allowDwsRenditions: false,
    allowLocalHtmlMarkdown: true,
    allowAiGateway: false,
    allowConnectors: false,
    allowGuestLinks: false,
    allowSlackCommentBodies: false,
  },
} as const;

export function policyForDataClass(dataClass: DataClass): DataClassPolicy {
  return DATA_CLASS_POLICIES[dataClass];
}
