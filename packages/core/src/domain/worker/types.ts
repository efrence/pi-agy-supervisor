export const workerStatuses = [
  "queued",
  "starting",
  "running",
  "waiting_permission",
  "waiting_input",
  "completed",
  "failed",
  "cancelled",
  "disconnected",
] as const;

export type WorkerStatus = (typeof workerStatuses)[number];

export const activeWorkerStatuses: ReadonlySet<WorkerStatus> = new Set([
  "queued",
  "starting",
  "running",
  "waiting_permission",
  "waiting_input",
]);

export type CapabilityState = "supported" | "unsupported" | "unverified";

export interface WorkerCapabilities {
  steering: CapabilityState;
  cancellation: CapabilityState;
  continueSession: CapabilityState;
  resume: CapabilityState;
  close: CapabilityState;
  load: CapabilityState;
  list: CapabilityState;
  questions: CapabilityState;
  permissionRequests: CapabilityState;
}

export const unverifiedCapabilities = (): WorkerCapabilities => ({
  steering: "unverified",
  cancellation: "unverified",
  continueSession: "unverified",
  resume: "unverified",
  close: "unverified",
  load: "unverified",
  list: "unverified",
  questions: "unverified",
  permissionRequests: "unverified",
});

export type WorkspaceType = "existing" | "git-worktree";

export interface WorkerWorkspace {
  type: WorkspaceType;
  path: string;
  repoRoot?: string;
  branch?: string;
  baseRef?: string;
}

export interface WorkerErrorInfo {
  message: string;
  code?: string | number;
  retryable?: boolean;
  details?: unknown;
  at: string;
}

export interface WorkerResultInfo {
  stopReason?: string;
  text?: string;
  completedAt: string;
}

export interface WorkerArtifactRef {
  type: "file" | "diff" | "artifact" | "terminal" | "other";
  path?: string;
  label?: string;
  metadata?: unknown;
}

export type PendingRequestKind = "permission" | "elicitation";
export type PendingRequestState = "open" | "answered" | "cancelled" | "invalidated";

export interface PermissionOptionSummary {
  optionId: string;
  name: string;
  kind?: string;
}

export interface PendingWorkerRequest {
  requestId: string;
  workerId: string;
  runtimeId?: string;
  acpSessionId?: string;
  kind: PendingRequestKind;
  state: PendingRequestState;
  summary: string;
  createdAt: string;
  updatedAt: string;
  options?: PermissionOptionSummary[];
  details: unknown;
  response?: unknown;
  invalidationReason?: string;
}

export interface UpstreamModelMetadata {
  provider?: string;
  model?: string;
  endpoint?: string;
}

/**
 * Launch options for the official Antigravity ACP harness.
 *
 * Authentication is deliberately not modelled as a required mode. In the normal
 * case agy reuses its cached credentials. A Gemini-compatible endpoint (Google,
 * CLIProxyAPI, or a corporate gateway) is only an endpoint/environment override.
 * Secret values in `env` are used for the child process but are never journaled.
 */
export interface AgyLaunchOptions {
  command?: string;
  args?: string[];
  agent?: string;
  model?: string;
  /** ACP session mode config value (e.g. an accept-edits mode), applied before the first prompt. */
  mode?: string;
  sandbox?: boolean;
  dangerouslySkipPermissions?: boolean;
  processPerSession?: boolean;
  additionalDirectories?: string[];
  envPassthrough?: string[];
  env?: Record<string, string | undefined>;
  geminiDir?: string;
  geminiBaseUrl?: string;
  settings?: Record<string, unknown>;
  upstream?: UpstreamModelMetadata;
}

export const defaultAgyEnvPassthrough = ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"] as const;

export interface WorkerLaunchMetadata {
  command: string;
  args: string[];
  model?: string;
  mode?: string;
  envPassthrough: string[];
  envKeys: string[];
  settingsKeys: string[];
  geminiDir?: string;
  geminiBaseUrlHost?: string;
  hasGeminiApiKey: boolean;
  upstream?: UpstreamModelMetadata;
}

export interface WorkerRecord {
  workerId: string;
  runtimeId?: string;
  taskId: string;
  parentTaskId?: string;
  piSessionId?: string;
  acpSessionId?: string;
  traceId?: string;
  workerObservationId?: string;
  title?: string;
  prompt: string;
  workspace: WorkerWorkspace;
  status: WorkerStatus;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  eventSequence: number;
  pendingRequests: PendingWorkerRequest[];
  capabilities: WorkerCapabilities;
  launch: WorkerLaunchMetadata;
  result?: WorkerResultInfo;
  error?: WorkerErrorInfo;
  artifacts: WorkerArtifactRef[];
  metadata?: Record<string, unknown>;
}

export const workerEventTypes = [
  "worker_registered",
  "worker_status_changed",
  "worker_patch",
  "worker_queued",
  "worker_started",
  "acp_initialized",
  "acp_config_applied",
  "acp_session_started",
  "acp_update",
  "acp_prompt_finished",
  "acp_request_opened",
  "acp_request_closed",
  "worker_steered",
  "worker_steer_failed",
  "worker_cancel_sent",
  "worker_completed",
  "worker_failed",
  "worker_cancelled",
  "worker_disconnected",
  "worker_reconciled",
  "worker_runtime_closed",
] as const;

export type WorkerEventType = (typeof workerEventTypes)[number];

export interface WorkerEvent<Type extends WorkerEventType = WorkerEventType, Data = unknown> {
  eventId: string;
  workerId: string;
  sequence: number;
  timestamp: string;
  type: Type;
  data: Data;
}

export interface WorkerSnapshot {
  version: 1;
  generatedAt: string;
  workers: WorkerRecord[];
}

export interface WorkerRegistrationInput {
  prompt: string;
  title?: string;
  taskId?: string;
  parentTaskId?: string;
  piSessionId?: string;
  workspace: WorkerWorkspace;
  launch: WorkerLaunchMetadata;
  metadata?: Record<string, unknown>;
}

export interface SpawnWorkerInput {
  prompt: string;
  title?: string;
  taskId?: string;
  parentTaskId?: string;
  piSessionId?: string;
  cwd?: string;
  repoRoot?: string;
  workspacePolicy?: WorkspaceType;
  baseRef?: string;
  launch?: AgyLaunchOptions;
  metadata?: Record<string, unknown>;
}

export interface WorkerActivityPage {
  workerId: string;
  events: WorkerEvent[];
  latestSequence: number;
  truncated: boolean;
}

export interface AcpSessionStartedData {
  acpSessionId: string;
  modes?: unknown;
  configOptions?: unknown;
  response?: unknown;
}

export interface AcpInitializedData {
  response: unknown;
}

export interface AcpUpdateData {
  notification: unknown;
  update: unknown;
}

export interface AcpPromptFinishedData {
  response: unknown;
}

export interface AcpRequestOpenedData {
  request: PendingWorkerRequest;
}

export interface AcpRequestClosedData {
  requestId: string;
  state: PendingRequestState;
  response?: unknown;
  invalidationReason?: string;
}

export interface WorkerSteeredData {
  text: string;
}

export interface WorkerStatusChangedData {
  from?: WorkerStatus;
  to: WorkerStatus;
  reason?: string;
}

export type PermissionResponder = (response: unknown) => void;
export type ElicitationResponder = (response: unknown) => void;
