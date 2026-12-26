// JSON shapes of the hub API this app reads (apps/hub/README.md, "Routes" and "JSON for the
// web app"). Only the fields the app uses are typed.

import type { CommentAnchor } from "@artifact-hub/sandbox/client";

export type Kind = "html" | "pdf" | "docx" | "xlsx";
export type DataClass = "working" | "confidential" | "customer";
export type Role = "viewer" | "commenter" | "editor" | "owner";
export type GrantableRole = "viewer" | "commenter" | "editor";
export type RenderMode = "static" | "interactive";
export type Scope = "read" | "comment" | "publish" | "share";

export interface Person {
  email: string;
  name: string;
}

export interface User extends Person {
  id: string;
}

export type Me =
  | { type: "user"; user: User }
  | {
      type: "agent";
      agent: { id: string; kind: string; name: string };
      scopes: Scope[];
      token_id: string;
      acts_for: User | null;
    };

export type ViewerStatus =
  | { status: "ready"; provider?: "dws" }
  | { status: "not_configured"; missing: string[] }
  | { status: "not_implemented"; message: string };

export interface HubConfig {
  /** Local draft editor and four-file handoff. Older servers do not expose these routes. */
  template_drafts?: boolean;
  template_catalog?: boolean;
  licensed_templates?: boolean;
  /** Running hub version and commit SHA; absent on older hubs. */
  version?: string;
  git_sha?: string;
  auth_mode: "dev" | "cloudflare-access" | "oidc";
  app_origin: string;
  org_name?: string;
  brand_name?: string;
  mcp_oauth_url?: string;
  /** Whether MCP agent authentication is currently active on this Hub (per-channel on Cloudflare Access, or effective agent_tokens in dev/OIDC). */
  mcp_available?: boolean;
  /** Whether CLI agent authentication is currently active on this Hub (per-channel on Cloudflare Access, or effective agent_tokens in dev/OIDC). */
  cli_available?: boolean;
  allowed_email_domains: string[];
  sign_out_url: string | null;
  limits: { max_upload_bytes: number; max_html_bytes: number; max_artifact_file_bytes?: number };
  viewers: Record<Kind, ViewerStatus>;
  /** Non-secret readiness of external read-only connectors; absent on older hubs. */
  connectors?: {
    linear: { status: "ready" | "not_configured" };
    github?: { status: "ready" | "not_configured" };
  };
  /** Whether the share dialog can search people by name (Slack directory or Postgres org users). */
  people_search?: boolean;
  /** Whether this hub mounts `/api/public/install-hub.sh` and `/api/public/release-cli/*`. */
  cli_downloads_hosted?: boolean;
  /** Whether `ALLOW_CUSTOMER_DATA_CLASS=1` is enabled for static `customer` artifacts. */
  allow_customer_data_class?: boolean;
  /** Data classes that support server-side inline PDF snapshots for external guest links. */
  guest_previews?: {
    docx: DataClass[];
    xlsx: DataClass[];
  };
  /** Whether the hub can serve the `ai` bridge capability, and its allowed model aliases. */
  ai?: { status: "ready" | "not_configured"; models: string[] };
  /** Active Hub feature flags + org admin toggleable flags (non-secret booleans). */
  features?: {
    presence: boolean;
    html_wait_controls: boolean;
    dws_upgrade_cta?: boolean;
    guest_links?: boolean;
    connectors?: boolean;
    ai_bridge?: boolean;
    self_host_onboarding?: boolean;
    agent_tokens?: boolean;
  };
}

/** One active human viewer/editor reported by GET/POST /api/items/:id/presence. */
export interface PresenceViewer {
  userId: string;
  name: string;
  email: string;
  role: Role;
  mode: "viewing" | "editing";
  lastSeenAt: string;
}

export interface PresenceResponse {
  item_id: string;
  viewers: PresenceViewer[];
}

/** One person the share dialog suggests. `name` may be "". Both are plain text. */
export interface PersonSuggestion {
  email: string;
  name: string;
  /** Immutable Hub user ID when resolved to a verified/bound Hub account. */
  user_id?: string;
}

export interface RenderState {
  mode: RenderMode;
  interactive_opt_in: boolean;
  can_opt_in: boolean;
}

export interface CollectionRef {
  id: string;
  name: string;
}

export interface Collection extends CollectionRef {
  description: string | null;
  item_count: number;
  created_by_user_id: string;
  created_at: string;
}

export type ItemScope = "all" | "owned" | "shared" | "review";
export type ItemSortKey = "updated_at" | "title" | "kind";
export type SortDir = "asc" | "desc";

export interface ItemListFilter {
  q?: string;
  kind?: Kind | "";
  data_class?: DataClass | "";
  collection_id?: string;
  scope?: ItemScope;
  sort?: ItemSortKey;
  dir?: SortDir;
  include?: "summary";
}

export interface ItemReviewSummary {
  pending_approval_for_me: boolean;
  pending_approvals: number;
  approved_approvals: number;
  changes_requested_approvals: number;
  waiting_threads_for_me: number;
}

export interface Item {
  id: string;
  kind: Kind;
  title: string;
  owner_user_id: string;
  owner: Person;
  data_class: DataClass;
  link: { mode: "restricted" | "organisation"; role: GrantableRole | null };
  current_version_id: string;
  current_version_number: number;
  created_at: string;
  updated_at: string;
  role: Role;
  url: string;
  render?: RenderState;
  /** Thread counts: on `GET /api/items/:id` and opt-in `?include=summary` list responses. */
  comments?: CommentCounts;
  /** Review & approval status summary: on opt-in `?include=summary` list responses and `/api/dashboard`. */
  review?: ItemReviewSummary;
  /** Page access: only on `GET /api/items/:id` of an html item. */
  capabilities?: ItemCapabilities;
  /** Flat collections this item belongs to. */
  collections?: CollectionRef[];
  /** True when the current version already has a cached PNG cover rendition. */
  has_cover?: boolean;
}

export interface CommentCounts {
  threads: number;
  open_threads: number;
}

export interface Comment {
  id: string;
  /** Per item, from 1, shared by threads and replies. */
  number: number;
  thread_id: string;
  /** Untrusted text from a person or an agent; null once deleted. Render as text only. */
  body: string | null;
  deleted: boolean;
  /** The person (also for a delegated agent's comment); null for a service agent. */
  author: Person | null;
  agent: { id: string; name: string } | null;
  created_at: string;
  deleted_at: string | null;
  edited_at?: string | null;
  can_edit?: boolean;
  mine: boolean;
  /** The caller may delete it now (its author, or the item's owner). */
  can_delete: boolean;
  /** The thread's first comment: the thread's quote belongs to it, and deleting it removes the quote too. */
  starts_thread: boolean;
}

export interface Thread {
  id: string;
  item_id: string;
  can_delete?: boolean;
  revision?: number;
  /** The version the thread was started on. */
  version_id: string;
  version_number: number;
  /** Its version is not the item's current one (the server's view; the UI compares with the version shown). */
  outdated: boolean;
  quote: string | null;
  anchor?: CommentAnchor;
  created_at: string;
  resolved: { at: string; by: Person | null; agent: { id: string; name: string } | null } | null;
  /** An explicit reopen nobody has replied to or resolved since; null otherwise. */
  reopened: {
    /** The reopen's number, from the same sequence as comment numbers. */
    number: number;
    at: string;
    by: Person | null;
    agent: { id: string; name: string } | null;
  } | null;
  comments: Comment[];
  /** How many of its oldest comments this answer left out (an earlier list page carried them). */
  omitted_comments?: number;
  /** How many of its newest comments this list page left out: the next page goes on inside it. */
  more_comments?: number;
}

export interface CommentList {
  threads: Thread[];
  next_cursor: string | null;
  role: Role;
  /** The caller may start threads, reply, resolve and reopen (from its rank on the server). */
  can_comment: boolean;
  /** A `wait` cursor (an agent's `since`); the app does not use it. Not the paging cursor. */
  wait_cursor: string;
  /** The item's activity marker as of this list (read before the threads). */
  activity?: CommentActivity;
}

export interface CommentAnchors {
  can_comment: boolean;
  /** Candidates only. Historical anchors must never be passed to the current artifact. */
  earlier?: (CommentAnchors["anchors"][number] & { version_number: number })[];
  anchors: {
    thread_id: string;
    anchor: CommentAnchor;
    /** Who started the thread; an agent's thread has `agent` (and its person, when delegated). */
    author?: { email: string; name: string } | null;
    agent?: { id: string; name: string } | null;
  }[];
}

/**
 * Numbers only, never text: what the Comments tab polls (unaudited) to know whether to list
 * again (audited). Every change a list can show moves at least one of them.
 */
export interface CommentActivity {
  threads: number;
  open_threads: number;
  /** The item's highest number, of a comment or an explicit reopen. */
  latest_number: number;
  deleted_comments: number;
  revision?: number;
  /** The caller's own role: what this page may do follows from it (absent from older hubs). */
  role?: Role;
}

export interface Version {
  id: string;
  item_id: string;
  number: number;
  author: Person;
  agent: { id: string; name: string } | null;
  message: string | null;
  created_at: string;
  size: number | null;
  sha256: string | null;
}

export interface SanitiseReport {
  scripts: number;
  links: number;
  metaHttpEquiv: number;
  base: number;
  frames: number;
  plugins: number;
  eventHandlers: number;
  pings: number;
  neutralisedLinks: number;
  hrefAnimations: number;
}

/**
 * A read-only DWS Viewer session for one PDF, Excel or Word version, for this person only. The
 * token is a credential: keep it in memory for the viewer, never in storage, logs, URLs or the
 * query cache.
 */
export interface ViewerSession {
  kind: "pdf" | "xlsx" | "docx";
  item_id: string;
  version_id: string;
  session: { token: string };
  expires_at: string;
}

/** One mark in a comparison. Every string is plain text from the document, cut to 200 characters. */
export interface ComparedAnnotation {
  name: string;
  type: string;
  page_index: number | null;
  creator_name: string | null;
  text: string | null;
}

/**
 * Where a version's markup came from. `working_copy`: recorded when "Edit markup" was opened on
 * it. `not_recorded`: never recorded. `unavailable`: the PDF viewer's copy could not be read just
 * now (asking again may work).
 */
export type AnnotationStateSource = "saved" | "working_copy" | "viewer_copy" | "not_recorded" | "unavailable";

/** What changed in a PDF's markup between two versions. */
export interface VersionComparison {
  item_id: string;
  from: { version_id: string; number: number; source: AnnotationStateSource };
  to: { version_id: string; number: number; source: AnnotationStateSource };
  comparable: boolean;
  added: ComparedAnnotation[];
  removed: ComparedAnnotation[];
  changed: (ComparedAnnotation & { fields: string[] })[];
  unchanged: number;
  /**
   * Of `unchanged`, marks with no name that were matched by their content: the two versions'
   * markup was read from two uploads of the PDF, which give such marks different ids. Absent from
   * an older hub.
   */
  matched_by_content?: number;
  /** Values as text (cut to 200 characters); null when the field had none. */
  form_fields: { name: string; from: string | null; to: string | null }[];
  omitted: number;
}

/** An item's PDF working copy: markup in progress, shared by its editors. */
export interface WorkingCopy {
  id: string;
  base_version_id: string;
  base_version_number: number;
  current_version_id: string;
  current_version_number: number;
  /** The item's current version is not the base: a version was published since. */
  stale: boolean;
  created_at: string;
  created_by_user_id: string | null;
  last_saved_at: string | null;
  saves: number;
}

/** GET /api/items/:id/working-copy: the working copy as the hub records it (no DWS call). */
export interface WorkingCopyStatus {
  /** The live copy, or null when there is no markup in progress. */
  working_copy: WorkingCopy | null;
  started_by: Person | null;
  last_opened_at: string | null;
  /** The copy the request named: still live, or why it ended (`discarded`, `item_deleted`, ...). */
  asked: {
    id: string;
    live: boolean;
    end_reason: string | null;
    /** With `save_id`: whether this person's save of that copy with that id recorded. */
    save?: { save_id: string; recorded: { version_id: string; number: number } | null };
  } | null;
}

/** An edit session on the working copy. The token is a credential, as for ViewerSession. */
export interface EditSession {
  item_id: string;
  created: boolean;
  working_copy: WorkingCopy;
  session: { token: string };
  /** Sent back when this session is renewed. */
  session_ref: string;
  /** This session was recorded as a renewal. */
  renewal: boolean;
  expires_at: string;
}

export interface Render {
  mode: RenderMode;
  html: string;
  content_origin: string;
  shim_path: string;
  report: SanitiseReport;
  version_id: string;
  item_id: string;
  comment_anchors_supported?: boolean;
  // ---- The bridge (step 5) ----
  /** The effective capabilities this render was given (the page's `hub.capabilities`). */
  capabilities: string[];
  /**
   * The id of this render's audit row, sent with every bridge call of the mount. It stays
   * in the app page: never in the HTML, the shim or a message.
   */
  render_id: string;
  // ---- end bridge ----
}

export interface Grant {
  principal:
    | { type: "user"; id: string; email: string; name: string; signed_in: boolean }
    | { type: "agent"; id: string; name: string }
    | { type: "org"; id: string };
  role: GrantableRole;
  created_at: string;
}

export interface Sharing {
  item_id: string;
  owner: { user_id: string; email: string; name: string };
  link: { mode: "restricted" | "organisation"; role: GrantableRole | null };
  grants: Grant[];
}

export type AuditSubject =
  | { type: "user"; id: string; email: string; name: string }
  | { type: "agent"; id: string; name: string }
  | { type: "org" }
  | null;

export interface AuditEvent {
  id: string;
  at: string;
  action: string;
  outcome: "allowed" | "denied";
  reason: string | null;
  actor: Person | null;
  agent: { id: string; name: string } | null;
  version_id: string | null;
  detail: Record<string, unknown>;
  /** Added in slice 4c: who a sharing event was about. */
  subject?: AuditSubject;
}

// ---- Page access (step 3): `capabilities` of `get`, and the approval route ----

/** Where a declared capability stands, as the hub's capabilityStatus decided it. */
export type CapabilityStatus = "effective" | "not_approved" | "not_effective";

/**
 * `capabilities` of `GET /api/items/:id` on an html item. It describes the item's current
 * version (`version_id`), whichever version a page displays. `declared`: what that version asks
 * for; `approved`: every grant the item has, also for a name the version does not ask for;
 * `status`: one entry per declared name; `can_approve`: the owner, signed in in person. Lists
 * sorted. Names are plain text.
 */
export interface ItemCapabilities {
  version_id: string | null;
  declared: string[];
  approved: string[];
  effective: string[];
  status: Record<string, CapabilityStatus>;
  can_approve: boolean;
}

/** `PUT /api/items/:id/capabilities`: what this request changed, and every grant after it. */
export interface CapabilityChangeResult {
  item_id: string;
  changes: { approved: string[]; revoked: string[] };
  approved: string[];
}

// ---- Stored files (Hub Files tab) ----

/** One file saved by an HTML page (`files` capability). Never carries uploader identity. */
export interface ArtifactFile {
  id: string;
  name: string;
  media_type: string;
  size: number;
  created_at: string;
}

export interface ArtifactFileList {
  files: ArtifactFile[];
  next_cursor: string | null;
}

export type ApprovalStatus = "pending" | "approved" | "changes_requested" | "cancelled";
export type ApprovalDecision = "approved" | "changes_requested";

export interface Approval {
  id: string;
  item_id: string;
  version_id: string;
  version_number: number;
  outdated: boolean;
  status: ApprovalStatus;
  can_reapprove_for_guests?: boolean;
  note: string | null;
  reviewer: { id: string; email: string; name: string };
  requested_by: { email: string; name: string } | null;
  requested_by_agent: { id: string; name: string } | null;
  created_at: string;
  decided_at: string | null;
}

export interface ApprovalSummary {
  version_id: string | null;
  pending: number;
  approved: number;
  changes_requested: number;
  prior_approved?: number;
  pending_for_me?: boolean;
  /** Strictly monotonic item-level approval write counter from the hub. */
  revision?: number;
}

export interface ApprovalList {
  item_id: string;
  version_alerts_muted?: boolean;
  approvals: Approval[];
  summary: ApprovalSummary;
}

/** Scoped per-item external guest invitation (owner view). */
export interface GuestInvite {
  id: string;
  item_id: string;
  pinned_version_id?: string;
  pinned_version_number?: number;
  can_resume?: boolean;
  email: string;
  display_name: string;
  allow_download: boolean;
  watermark_text: string | null;
  status: "active" | "expired" | "revoked" | "paused";
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
  last_accessed_at: string | null;
}

/** Org-level feature flag overrides + effective values (`GET/PUT /api/org/features`). */
export interface OrgFeaturesResponse {
  can_review_templates?: boolean;
  template_review_enabled?: boolean;
  defaults: Record<string, boolean>;
  overrides: Record<string, boolean>;
  effective: Record<string, boolean>;
  can_manage?: boolean;
}

/** Personal / delegated agent bearer token view (`GET /api/tokens`). */
export interface AgentToken {
  id: string;
  name: string;
  agent_id: string;
  kind: "delegated" | "service";
  scopes: Scope[];
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

export interface CreatedTokenResponse {
  token: string;
  id: string;
  agent_id: string;
  kind: "delegated" | "service";
  scopes: Scope[];
  expires_at: string | null;
}

export interface DeviceCodeInfo {
  id: string;
  user_code: string;
  name: string;
  scopes: Scope[];
  status: "pending" | "approved" | "denied" | "consumed" | "expired";
  expires_at: string;
}

/** Sign-In Home Dashboard summary (`GET /api/dashboard`). Metadata only. */
export interface DashboardWaitingThread {
  thread_id: string;
  version_number: number;
  comment_count: number;
  latest_at: string;
  latest_author: Person | null;
  latest_agent: { id: string; name: string } | null;
  reopened: boolean;
}

export interface DashboardPendingApproval {
  id: string;
  version_id: string;
  version_number: number;
  requested_by: Person | null;
  created_at: string;
}

export interface DashboardReviewEntry {
  item: Item;
  version_alert_count: number;
  version_alerts: {
    version_id: string;
    version_number: number;
    approved_version_number: number;
    message: string | null;
  }[];
  pending_approval: DashboardPendingApproval | null;
  waiting_threads: DashboardWaitingThread[];
  waiting_thread_count: number;
  unapproved_capabilities: number;
  latest_activity_at: string;
}

export interface DashboardCounts {
  review_items: number;
  pending_approvals: number;
  waiting_threads: number;
  unapproved_capabilities: number;
}

export interface DashboardSummary {
  counts: DashboardCounts;
  review_items: DashboardReviewEntry[];
  recent_items: Item[];
}
