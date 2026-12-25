export {
  type Actor,
  type AgentPrincipal,
  type EffectiveRole,
  effectiveRole,
  type Principal,
  ROLES,
  type Role,
  resolveActor,
  SCOPES,
  type Scope,
  scopeCap,
  type UserPrincipal,
} from "./access.js";
export * from "./aigateway/index.js";
export { AUDIT_ACTIONS, type AuditAction } from "./audit.js";
export * from "./blobstore/index.js";
export {
  type CommentAnchor,
  type HtmlCommentAnchor,
  isCommentAnchor,
  type LegacyHtmlCommentAnchor,
  MAX_ANCHOR_CONTEXT_CHARS,
  MAX_ANCHOR_EXACT_CHARS,
  parseCommentAnchor,
  type TextCommentAnchor,
  type TextQuote,
} from "./comment-anchor.js";
export * from "./connectors/index.js";
export {
  connect,
  type Db,
  type DbHandle,
  MIGRATIONS_FOLDER,
  migrateDatabase,
  type QueryLogger,
} from "./db/client.js";
export * as schema from "./db/schema.js";
export * from "./errors.js";
export { newId, normalizeId } from "./ids.js";
export { DATA_CLASS_POLICIES, type DataClassPolicy, policyForDataClass } from "./policy.js";
export * from "./renditions/dws-build.js";
export {
  HTML_MARKDOWN_MAX_OUTPUT_BYTES,
  HTML_MARKDOWN_PRODUCER,
  HTML_MARKDOWN_PRODUCER_VERSION,
  type HtmlMarkdownOptions,
  HtmlMarkdownProducer,
  htmlToMarkdown,
} from "./renditions/html-markdown.js";
export * from "./renditions/routes.js";
export * from "./renditions/types.js";
export {
  type AiCapabilityLimits,
  createAiBridgeModule,
  DEFAULT_AI_CAPABILITY_LIMITS,
} from "./services/ai-capability.js";
export {
  RECORDED_STATE_MAX_BYTES,
  type RecordResult,
  recordAnnotationState,
} from "./services/annotation-states.js";
export * from "./services/approvals.js";
export * from "./services/auditlog.js";
export {
  type AnyBridgeMethod,
  BRIDGE_HUB_ERROR_CODES,
  BridgeAccessDenied,
  type BridgeCallInput,
  BridgeDeadlineError,
  BridgeError,
  type BridgeExternalCallInput,
  type BridgeExternalMethod,
  type BridgeExternalResult,
  type BridgeHubCode,
  type BridgeMethod,
  type BridgeModule,
  type BridgeRender,
  type BridgeScope,
  isExternalBridgeMethod,
  readBridgeRender,
  runBridgeMethod,
  runExternalBridgeMethod,
  type StateLimits,
  servedCapabilities,
  type ViewerIdentity,
  writeBridgeDenial,
} from "./services/bridge.js";
export { BRIDGE_MODULES } from "./services/bridge-modules.js";
export {
  CAPABILITIES_ROLE,
  type CapabilityApprovalChange,
  type CapabilityApprovalPolicy,
  type CapabilityApprovalResult,
  declaredCapabilities,
  listCapabilityApprovals,
  MAX_CAPABILITIES,
  normalizeCapabilities,
  setCapabilityApprovals,
} from "./services/capabilities.js";
export * from "./services/collections.js";
export * from "./services/comments.js";
export type { CollectionRef, CoreDeps, CoreHooks, ItemReviewSummary, ItemView } from "./services/common.js";
export {
  type AnnotationStateSource,
  type AnnotationSummary,
  COMPARE_LIST_LIMIT,
  COMPARE_TEXT_LIMIT,
  compareVersions,
  diffAnnotationStates,
  type VersionComparison,
} from "./services/compare.js";
export {
  connectorBridgeModules,
  GITHUB_ISSUES_DEFAULT_LIMIT,
  GITHUB_PULLS_DEFAULT_LIMIT,
  GITHUB_RUNS_DEFAULT_LIMIT,
  githubBridgeModule,
  LINEAR_ISSUES_DEFAULT_LIMIT,
  LINEAR_TEAMS_DEFAULT_LIMIT,
  linearBridgeModule,
} from "./services/connector-capability.js";
export {
  decodeCursor,
  decodeSortCursor,
  encodeCursor,
  encodeSortCursor,
  ITEM_SORT_KEYS,
  type ItemSortKey,
  MAX_PAGE_SIZE,
  SORT_DIRS,
  type SortDir,
} from "./services/cursor.js";
export * from "./services/dashboard.js";
export * from "./services/device-login.js";
export {
  createOrg,
  createUser,
  type DirectoryPerson,
  type Org,
  searchOrgUsers,
  type User,
} from "./services/directory.js";
export {
  FEATURE_FLAG_KEYS,
  type FeatureFlagKey,
  type FeatureFlagMap,
  type FeatureFlagOverrides,
  getOrgFeatureOverrides,
  isFeatureFlagKey,
  resolveFeatureFlags,
  setOrgFeatureFlag,
} from "./services/feature-flags.js";
export {
  type AddArtifactFileAdmissionOptions,
  type AddArtifactFileAdmissionResult,
  type AddArtifactFileInput,
  type ArtifactFileBytes,
  type ArtifactFileGateFacts,
  type ArtifactFileLimits,
  type ArtifactFileListResult,
  type ArtifactFileView,
  addArtifactFile,
  checkAddArtifactFileAdmission,
  DEFAULT_FILES_LIMITS,
  type DeleteArtifactFileResult,
  decodeArtifactFileCursor,
  deleteArtifactFile,
  encodeArtifactFileCursor,
  FILES_LIST_DEFAULT,
  FILES_LIST_MAX,
  filesBridgeModule,
  type GetArtifactFileOptions,
  getArtifactFile,
  type ListArtifactFilesOptions,
  listArtifactFiles,
  validateArtifactFileMediaType,
  validateArtifactFileName,
} from "./services/files.js";
export * from "./services/guests.js";
export * from "./services/identity.js";
export * from "./services/items.js";
export {
  InvalidPublishUploadToken,
  isUpdateUploadToken,
  type PublishUploadAuthMode,
  type PublishUploadIntent,
  type PublishUploadPolicy,
  preparePublishUpload,
  prepareUpdateUpload,
  readPublishUpload,
  readUpdateUpload,
  type UpdateUploadIntent,
} from "./services/publish-uploads.js";
export * from "./services/purge.js";
export * from "./services/rendermode.js";
export {
  assertCurrentAccess,
  assertCurrentToken,
  type CachedRenditionOptions,
  type CachedRenditionResult,
  getOrBuildGuestRendition,
  getOrBuildRendition,
  RENDITION_LEASE_MS,
  RENDITION_REJECTED_RETRY_MS,
  RENDITION_RETRY_BASE_MS,
  RENDITION_RETRY_MAX_MS,
  RENDITION_WAIT_MS,
  type RenditionOptions,
  type RenditionResult,
  readCachedRendition,
  recordItemGet,
  recordRenditionRead,
} from "./services/renditions.js";
export * from "./services/sharing.js";
export * from "./services/slack-audience.js";
export * from "./services/slack-posts.js";
export * from "./services/slack-queue.js";
export {
  type ArtifactStateEntry,
  type ArtifactStateListOptions,
  type ArtifactStateListResult,
  DEFAULT_STATE_LIMITS,
  type DeleteArtifactStateInput,
  deleteArtifactState,
  getArtifactState,
  listArtifactState,
  type SetArtifactStateInput,
  STATE_INCR_MAX,
  STATE_LIST_MAX,
  STATE_MAX_DEPTH,
  setArtifactState,
  stateBridgeModule,
} from "./services/state.js";
export * from "./services/template-submissions.js";
export * from "./services/tokens.js";
export { waitForSettlingUploads } from "./services/uploads.js";
export { viewerBridgeModule } from "./services/viewer-capability.js";
export {
  countUnknownDocuments,
  DEFAULT_MAX_VIEWER_DOCUMENTS,
  DEFAULT_UNKNOWN_DOCUMENT_MIN_AGE_MS,
  formatViewerPurgeRun,
  type OpenedViewerDocument,
  type OpenViewerDocumentOptions,
  openViewerDocument,
  purgeViewerDocuments,
  reconcileViewerDocuments,
  retireAbandonedUploads,
  VIEWER_DOCUMENT_LEASE_MS,
  VIEWER_DOCUMENT_WAIT_MS,
  VIEWER_SESSION_PROTECT_MARGIN_MS,
  VIEWER_UPLOAD_REJECTED_RETRY_MS,
  type ViewerDocumentOptions,
  type ViewerPurgeOptions,
  type ViewerPurgeResult,
  type ViewerReconcileOptions,
  type ViewerReconcileResult,
} from "./services/viewer-documents.js";
export {
  canonicalJson,
  DEFAULT_MAX_WORKING_COPIES,
  discardWorkingCopy,
  findRecordedWorkingCopySave,
  formatWorkingCopyMaintenance,
  formatWorkingCopyRekeySweep,
  getWorkingCopyStatus,
  instantStateSha256,
  isWorkingCopyStore,
  maintainWorkingCopies,
  type OpenedWorkingCopy,
  type OpenWorkingCopyOptions,
  openWorkingCopy,
  purgeEndedWorkingCopies,
  rekeyWorkingCopies,
  type SavedWorkingCopy,
  type SaveWorkingCopyInput,
  saveWorkingCopy,
  sweepWorkingCopyRekeys,
  WORKING_COPY_EXPORT_ATTEMPTS,
  WORKING_COPY_LEASE_MS,
  WORKING_COPY_REKEY_ATTEMPTS,
  WORKING_COPY_REKEY_REQUEST_WAIT_MS,
  WORKING_COPY_SAVE_DEADLINE_MS,
  WORKING_COPY_SAVE_LEASE_MS,
  type WorkingCopyMaintenanceResult,
  type WorkingCopyOptions,
  type WorkingCopyRekeySweepResult,
  type WorkingCopyStatus,
  type WorkingCopyView,
  waitForBackgroundRekeys,
} from "./services/working-copies.js";
export * from "./slack/client.js";
export * from "./slack/signature.js";
export { stripTrailingSlashes } from "./url.js";
export * from "./viewerstore/dws.js";
export * from "./viewerstore/types.js";
