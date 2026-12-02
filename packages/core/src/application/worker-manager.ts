import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { AcpWorkerClient, type AcpClientTarget } from "../infrastructure/acp/index.js";
import { errorInfo, isoNow, jsonClone, newId, safeUrlHost } from "../shared/json.js";
import { WorkerStore } from "../infrastructure/persistence/index.js";
import {
  activeWorkerStatuses,
  defaultAgyEnvPassthrough,
  type AgyLaunchOptions,
  type PendingWorkerRequest,
  type SpawnWorkerInput,
  type WorkerCapabilities,
  type WorkerEvent,
  type WorkerLaunchMetadata,
  type WorkerRecord,
  type WorkerStatus,
  type WorkerWorkspace,
} from "../domain/worker/types.js";
import { GitWorktreeManager } from "../infrastructure/workspace/index.js";

export type WorkerClientFactory = (
  target: AcpClientTarget,
  handlers: Parameters<typeof AcpWorkerClient.connect>[0]["handlers"],
) => AcpWorkerClient;

export interface WorkerManagerOptions {
  store: WorkerStore;
  worktreeManager?: GitWorktreeManager;
  clientFactory?: WorkerClientFactory;
  maxConcurrentWorkers?: number;
}

interface WorkerRuntime {
  workerId: string;
  runtimeId: string;
  client?: AcpWorkerClient;
  acpSessionId?: string;
  configOptions?: acp.SessionConfigOption[];
  cancelRequested: boolean;
  completing: boolean;
  outputText: string;
  steerPromises: Set<Promise<acp.PromptResponse>>;
}

interface PendingResolver {
  workerId: string;
  runtimeId: string;
  kind: PendingWorkerRequest["kind"];
  resolve: (response: acp.RequestPermissionResponse | acp.CreateElicitationResponse) => void;
}

type EventListener = (event: WorkerEvent) => void;

const terminalStatuses: ReadonlySet<WorkerStatus> = new Set(["completed", "failed", "cancelled"]);

export class WorkerManager {
  readonly store: WorkerStore;
  private readonly worktreeManager: GitWorktreeManager;
  private readonly clientFactory: WorkerClientFactory;
  private readonly maxConcurrentWorkers: number;
  private readonly runtimes = new Map<string, WorkerRuntime>();
  private readonly queuedWorkerIds: string[] = [];
  private readonly pendingResolvers = new Map<string, PendingResolver>();
  private readonly launchConfigs = new Map<
    string,
    { env?: Record<string, string | undefined>; settings?: Record<string, unknown> }
  >();
  private readonly listeners = new Set<EventListener>();
  private readonly startPromises = new Map<string, Promise<void>>();
  private shuttingDown = false;
  private readonly unsubscribeStore: () => void;

  constructor(options: WorkerManagerOptions) {
    this.store = options.store;
    this.worktreeManager = options.worktreeManager ?? new GitWorktreeManager();
    this.maxConcurrentWorkers = options.maxConcurrentWorkers ?? 4;
    this.clientFactory =
      options.clientFactory ??
      ((target, handlers) => AcpWorkerClient.connect({ target, handlers }));
    this.unsubscribeStore = this.store.onEvent((event) => {
      for (const listener of this.listeners) listener(event);
    });
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async spawnWorker(input: SpawnWorkerInput): Promise<WorkerRecord> {
    assertNonSecretSettings(input.launch?.settings);
    const launch = normalizeLaunch(input.launch);
    const workspace: WorkerWorkspace = {
      type: input.workspacePolicy ?? "git-worktree",
      path: path.resolve(input.cwd ?? input.repoRoot ?? process.cwd()),
      repoRoot: input.repoRoot ? path.resolve(input.repoRoot) : undefined,
      baseRef: input.baseRef,
    };
    const record = await this.store.registerWorker({
      prompt: input.prompt,
      title: input.title,
      taskId: input.taskId,
      parentTaskId: input.parentTaskId,
      piSessionId: input.piSessionId,
      workspace,
      launch,
      metadata: input.metadata,
    });
    const env = { ...input.launch?.env };
    if (input.launch?.geminiBaseUrl) env.GOOGLE_GEMINI_BASE_URL = input.launch.geminiBaseUrl;
    this.launchConfigs.set(record.workerId, {
      env,
      settings: input.launch?.settings,
    });
    this.queuedWorkerIds.push(record.workerId);
    void this.pumpQueue();
    return record;
  }

  listWorkers(
    filter: { status?: WorkerStatus | WorkerStatus[]; activeOnly?: boolean } = {},
  ): WorkerRecord[] {
    return this.store.listWorkers(filter);
  }

  getWorker(workerId: string): WorkerRecord | undefined {
    return this.store.getWorker(workerId);
  }

  workerActivity(workerId: string, options: { sinceSequence?: number; limit?: number } = {}) {
    const events = this.store.getEvents(workerId, options);
    const worker = this.store.getWorker(workerId);
    return {
      workerId,
      events,
      latestSequence: worker?.eventSequence ?? 0,
      truncated: events.length === (options.limit ?? 100),
    };
  }

  async steerWorker(workerId: string, text: string): Promise<void> {
    const runtime = this.requireRuntime(workerId);
    if (!runtime.client || !runtime.acpSessionId)
      throw new Error(`worker ${workerId} has no live ACP session`);
    const worker = this.requireWorker(workerId);
    if (
      !activeWorkerStatuses.has(worker.status) ||
      worker.status === "queued" ||
      worker.status === "starting"
    ) {
      throw new Error(`worker ${workerId} cannot be steered while ${worker.status}`);
    }
    const promise = runtime.client.prompt(runtime.acpSessionId, text);
    runtime.steerPromises.add(promise);
    await this.store.recordEvent(workerId, "worker_steered", { text });
    promise.then(
      async () => {
        runtime.steerPromises.delete(promise);
        await this.patchCapabilities(workerId, { steering: "supported" });
      },
      async (error) => {
        runtime.steerPromises.delete(promise);
        await this.store.recordEvent(workerId, "worker_steer_failed", { error: errorInfo(error) });
      },
    );
  }

  async cancelWorker(workerId: string): Promise<void> {
    this.requireWorker(workerId);
    const queueIndex = this.queuedWorkerIds.indexOf(workerId);
    if (queueIndex >= 0) {
      this.queuedWorkerIds.splice(queueIndex, 1);
      await this.store.recordEvent(workerId, "worker_cancelled", {
        reason: "cancelled while queued",
      });
      return;
    }
    const runtime = this.runtimes.get(workerId);
    if (!runtime?.client || !runtime.acpSessionId)
      throw new Error(`worker ${workerId} has no live ACP session to cancel`);
    runtime.cancelRequested = true;
    await runtime.client.cancel(runtime.acpSessionId);
    await this.store.recordEvent(workerId, "worker_cancel_sent", {});
    await this.patchCapabilities(workerId, { cancellation: "supported" });
  }

  async respondPermission(workerId: string, requestId: string, optionId: string): Promise<void> {
    const worker = this.requireWorker(workerId);
    const pending = worker.pendingRequests.find(
      (request) => request.requestId === requestId && request.kind === "permission",
    );
    if (!pending || pending.state !== "open")
      throw new Error(`permission request ${requestId} is not open for worker ${workerId}`);
    if (
      pending.options?.length &&
      !pending.options.some((option) => option.optionId === optionId)
    ) {
      throw new Error(`permission option ${optionId} was not offered for request ${requestId}`);
    }
    const response: acp.RequestPermissionResponse = { outcome: { outcome: "selected", optionId } };
    await this.resolvePending(workerId, requestId, response, "answered");
  }

  async cancelPermission(workerId: string, requestId: string): Promise<void> {
    const response: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
    await this.resolvePending(workerId, requestId, response, "cancelled");
  }

  async respondElicitation(
    workerId: string,
    requestId: string,
    response: acp.CreateElicitationResponse,
  ): Promise<void> {
    await this.resolvePending(workerId, requestId, response, "answered");
  }

  async reconcile(): Promise<void> {
    for (const worker of this.store.listWorkers({ activeOnly: true })) {
      const runtime = this.runtimes.get(worker.workerId);
      if (runtime?.client && !runtime.completing) continue;
      if (worker.status === "queued" && this.queuedWorkerIds.includes(worker.workerId)) continue;
      await this.invalidateOpenRequests(worker.workerId, "supervisor restarted or runtime lost");
      await this.store.markDisconnected(
        worker.workerId,
        "supervisor restarted or runtime lost; live execution state is unknown",
      );
      await this.store.recordEvent(worker.workerId, "worker_reconciled", {});
    }
  }

  async waitForWorker(workerId: string, timeoutMs = 10_000): Promise<WorkerRecord> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const worker = this.requireWorker(workerId);
      if (terminalStatuses.has(worker.status) || worker.status === "disconnected") return worker;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for worker ${workerId}`);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const runtime of this.runtimes.values()) {
      runtime.completing = true;
      await runtime.client?.dispose();
    }
    await Promise.allSettled(this.startPromises.values());
    this.unsubscribeStore();
  }

  private async pumpQueue(): Promise<void> {
    if (this.shuttingDown) return;
    const activeCount = [...this.runtimes.values()].filter((runtime) => !runtime.completing).length;
    let slots = this.maxConcurrentWorkers - activeCount;
    while (slots > 0 && this.queuedWorkerIds.length > 0) {
      const workerId = this.queuedWorkerIds.shift();
      if (!workerId) break;
      slots -= 1;
      const startPromise = (async () => {
        try {
          await this.startWorker(workerId);
        } catch (error) {
          await this.failWorker(workerId, error);
        } finally {
          this.startPromises.delete(workerId);
        }
      })();
      this.startPromises.set(workerId, startPromise);
    }
  }

  private async startWorker(workerId: string): Promise<void> {
    const worker = this.requireWorker(workerId);
    const runtime: WorkerRuntime = {
      workerId,
      runtimeId: newId("run"),
      cancelRequested: false,
      completing: false,
      outputText: "",
      steerPromises: new Set(),
    };
    this.runtimes.set(workerId, runtime);
    await this.store.patchWorker(workerId, { runtimeId: runtime.runtimeId });
    await this.store.setStatus(workerId, "starting", "worker selected from queue");

    try {
      const workspace = await this.prepareWorkspace(worker);
      await this.store.patchWorker(workerId, { workspace });
      const preparedLaunch = await this.prepareLaunch(worker);
      if (preparedLaunch !== worker.launch)
        await this.store.patchWorker(workerId, { launch: preparedLaunch });
      const env = { ...process.env, ...this.launchConfigs.get(workerId)?.env };
      const target: AcpClientTarget = {
        kind: "process",
        command: preparedLaunch.command,
        args: preparedLaunch.args,
        cwd: workspace.path,
        env,
      };
      const client = this.clientFactory(target, {
        onUpdate: (notification) => void this.handleUpdate(runtime, notification),
        onPermission: (request) => this.handlePermission(runtime, request),
        onElicitation: (request) => this.handleElicitation(runtime, request),
        onClosed: () => void this.handleConnectionClosed(runtime),
      });
      runtime.client = client;
      const initialize = await client.initialize();
      await this.store.recordEvent(workerId, "acp_initialized", { response: initialize });
      await this.patchCapabilities(workerId, capabilitiesFromInitialize(initialize));

      const session = await client.newSession({
        cwd: workspace.path,
        mcpServers: [],
        additionalDirectories: undefined,
      });
      runtime.acpSessionId = session.sessionId;
      await this.store.recordEvent(workerId, "acp_session_started", {
        acpSessionId: session.sessionId,
        modes: session.modes,
        configOptions: session.configOptions,
        response: session,
      });

      runtime.configOptions = session.configOptions ?? undefined;
      for (const [category, requested] of [
        ["model", worker.launch.model],
        ["mode", worker.launch.mode],
      ] as const) {
        if (requested)
          await this.applySessionConfigOption(
            workerId,
            client,
            session.sessionId,
            session.configOptions ?? undefined,
            category,
            requested,
          );
      }

      const promptPromise = client.prompt(session.sessionId, worker.prompt);
      const response = await promptPromise;
      runtime.completing = true;
      await this.store.recordEvent(workerId, "acp_prompt_finished", { response });
      if (response.stopReason === "cancelled" || runtime.cancelRequested) {
        await this.store.recordEvent(workerId, "worker_cancelled", {
          stopReason: response.stopReason,
        });
      } else if (response.stopReason === "end_turn") {
        await this.store.recordEvent(workerId, "worker_completed", {
          result: {
            stopReason: response.stopReason,
            text: runtime.outputText,
            completedAt: isoNow(),
          },
        });
      } else {
        await this.store.recordEvent(workerId, "worker_failed", {
          error: {
            message: `worker stopped with ${response.stopReason}`,
            code: response.stopReason,
            at: isoNow(),
          },
        });
      }
    } catch (error) {
      if (runtime.cancelRequested)
        await this.store.recordEvent(workerId, "worker_cancelled", { reason: "cancelled" });
      else await this.failWorker(workerId, error);
    } finally {
      runtime.completing = true;
      await this.invalidateOpenRequests(workerId, "worker runtime finished");
      await runtime.client?.dispose();
      await this.store.recordEvent(workerId, "worker_runtime_closed", {}).catch(() => undefined);
      this.runtimes.delete(workerId);
      this.launchConfigs.delete(workerId);
      void this.pumpQueue();
    }
  }

  private async prepareLaunch(worker: WorkerRecord): Promise<WorkerLaunchMetadata> {
    const config = this.launchConfigs.get(worker.workerId);
    const geminiDir = config?.settings
      ? path.join(this.store.directory, "gemini", worker.workerId)
      : worker.launch.geminiDir;
    if (!geminiDir) return worker.launch;
    if (config?.settings) {
      const settingsDir = path.join(geminiDir, "antigravity-cli");
      await mkdir(settingsDir, { recursive: true });
      const settingsJson = `${JSON.stringify(jsonClone(config.settings), null, 2)}\n`;
      await writeFile(path.join(settingsDir, "settings.json"), settingsJson, {
        encoding: "utf8",
        mode: 0o600,
      });
    }
    const args = [...worker.launch.args];
    const acpIndex = args.indexOf("acp");
    const insertAt = acpIndex >= 0 ? acpIndex + 1 : args.length;
    if (!args.includes("--gemini-dir")) args.splice(insertAt, 0, "--gemini-dir", geminiDir);
    return { ...worker.launch, args, geminiDir };
  }

  private async prepareWorkspace(worker: WorkerRecord): Promise<WorkerWorkspace> {
    if (worker.workspace.type !== "git-worktree") return worker.workspace;
    return this.worktreeManager.prepare({
      workerId: worker.workerId,
      repoRoot: worker.workspace.repoRoot ?? worker.workspace.path,
      baseRef: worker.workspace.baseRef,
    });
  }

  private async handleUpdate(
    runtime: WorkerRuntime,
    notification: acp.SessionNotification,
  ): Promise<void> {
    const update = notification.update;
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      runtime.outputText = `${runtime.outputText}${update.content.text}`.slice(-128 * 1024);
    }
    await this.store
      .appendAcpUpdate(runtime.workerId, jsonClone(notification))
      .catch(() => undefined);
  }

  private handlePermission(
    runtime: WorkerRuntime,
    request: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    const requestId = newId("req");
    const summary = request.toolCall.title ?? request.toolCall.toolCallId;
    const promise = new Promise<acp.RequestPermissionResponse>((resolve) => {
      this.pendingResolvers.set(pendingKey(runtime.workerId, requestId), {
        workerId: runtime.workerId,
        runtimeId: runtime.runtimeId,
        kind: "permission",
        resolve: resolve as PendingResolver["resolve"],
      });
    });
    void this.store.openRequest(runtime.workerId, {
      requestId,
      workerId: runtime.workerId,
      runtimeId: runtime.runtimeId,
      acpSessionId: runtime.acpSessionId,
      kind: "permission",
      summary,
      options: request.options.map((option) => ({
        optionId: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
      details: jsonClone(request),
    });
    return promise;
  }

  private handleElicitation(
    runtime: WorkerRuntime,
    request: acp.CreateElicitationRequest,
  ): Promise<acp.CreateElicitationResponse> {
    const requestId = newId("req");
    const promise = new Promise<acp.CreateElicitationResponse>((resolve) => {
      this.pendingResolvers.set(pendingKey(runtime.workerId, requestId), {
        workerId: runtime.workerId,
        runtimeId: runtime.runtimeId,
        kind: "elicitation",
        resolve: resolve as PendingResolver["resolve"],
      });
    });
    void this.store.openRequest(runtime.workerId, {
      requestId,
      workerId: runtime.workerId,
      runtimeId: runtime.runtimeId,
      acpSessionId: runtime.acpSessionId,
      kind: "elicitation",
      summary: request.message,
      details: jsonClone(request),
    });
    return promise;
  }

  private async resolvePending(
    workerId: string,
    requestId: string,
    response: acp.RequestPermissionResponse | acp.CreateElicitationResponse,
    state: "answered" | "cancelled",
  ): Promise<void> {
    const key = pendingKey(workerId, requestId);
    const resolver = this.pendingResolvers.get(key);
    const runtime = this.runtimes.get(workerId);
    if (!resolver || !runtime || resolver.runtimeId !== runtime.runtimeId)
      throw new Error(`request ${requestId} is stale and must not be answered`);
    await this.store.closeRequest(workerId, requestId, state, jsonClone(response));
    this.pendingResolvers.delete(key);
    resolver.resolve(response);
    await this.patchCapabilities(
      workerId,
      resolver.kind === "permission"
        ? { permissionRequests: "supported" }
        : { questions: "supported" },
    );
  }

  private async invalidateOpenRequests(workerId: string, reason: string): Promise<void> {
    const worker = this.store.getWorker(workerId);
    if (!worker) return;
    for (const pending of worker.pendingRequests.filter((request) => request.state === "open")) {
      const key = pendingKey(workerId, pending.requestId);
      const resolver = this.pendingResolvers.get(key);
      const response =
        pending.kind === "permission"
          ? { outcome: { outcome: "cancelled" } }
          : { action: "cancel" };
      await this.store
        .closeRequest(workerId, pending.requestId, "invalidated", response, reason)
        .catch(() => undefined);
      this.pendingResolvers.delete(key);
      resolver?.resolve(response as acp.RequestPermissionResponse);
    }
  }

  private async handleConnectionClosed(runtime: WorkerRuntime): Promise<void> {
    if (runtime.completing) return;
    const worker = this.store.getWorker(runtime.workerId);
    if (!worker || !activeWorkerStatuses.has(worker.status)) return;
    await this.invalidateOpenRequests(runtime.workerId, "ACP connection closed");
    await this.store.markDisconnected(runtime.workerId, "ACP connection closed unexpectedly");
  }

  /** Validate and apply a session config option over the ACP control plane. */
  private async applySessionConfigOption(
    workerId: string,
    client: AcpWorkerClient,
    acpSessionId: string,
    configOptions: acp.SessionConfigOption[] | undefined,
    category: string,
    value: string,
  ): Promise<void> {
    const option = configOptions?.find(
      (item) => item.category === category || item.id === category,
    );
    if (!option)
      throw new Error(
        `requested ${category} ${value}, but the ACP agent did not advertise a ${category} config option`,
      );
    const values = option.type === "select" ? flattenConfigValues(option.options) : [];
    if (values.length > 0 && !values.includes(value)) {
      throw new Error(
        `requested ${category} ${value} is not one of the advertised ACP values: ${values.join(", ")}`,
      );
    }
    if (option.type === "boolean") return;
    const configured = await client.setConfigOption({
      sessionId: acpSessionId,
      configId: option.id,
      value,
    });
    await this.store.recordEvent(workerId, "acp_config_applied", {
      configId: option.id,
      value,
      response: configured,
    });
  }

  /**
   * Change the session permission mode on a live worker. This travels over the
   * ACP control plane (session/set_config_option), not the prompt queue, so it
   * applies without waiting for the current turn — including while the worker
   * is blocked on a permission request.
   */
  async setSessionMode(workerId: string, mode: string): Promise<void> {
    const runtime = this.runtimes.get(workerId);
    if (!runtime?.client || !runtime.acpSessionId)
      throw new Error(`worker ${workerId} has no live ACP session in this supervisor process`);
    await this.applySessionConfigOption(
      workerId,
      runtime.client,
      runtime.acpSessionId,
      runtime.configOptions,
      "mode",
      mode,
    );
  }

  private async failWorker(workerId: string, error: unknown): Promise<void> {
    const info = errorInfo(error);
    await this.store
      .recordEvent(workerId, "worker_failed", { error: { ...info, at: isoNow() } })
      .catch(() => undefined);
  }

  private async patchCapabilities(
    workerId: string,
    patch: Partial<WorkerCapabilities>,
  ): Promise<void> {
    const worker = this.store.getWorker(workerId);
    if (!worker) return;
    await this.store
      .patchWorker(workerId, { capabilities: { ...worker.capabilities, ...patch } })
      .catch(() => undefined);
  }

  private requireRuntime(workerId: string): WorkerRuntime {
    const runtime = this.runtimes.get(workerId);
    if (!runtime) throw new Error(`worker ${workerId} has no live runtime`);
    return runtime;
  }

  private requireWorker(workerId: string): WorkerRecord {
    const worker = this.store.getWorker(workerId);
    if (!worker) throw new Error(`unknown worker: ${workerId}`);
    return worker;
  }
}

function pendingKey(workerId: string, requestId: string): string {
  return `${workerId}:${requestId}`;
}

function assertNonSecretSettings(settings: Record<string, unknown> | undefined): void {
  if (!settings) return;
  const forbidden = /api[-_]?key|secret|token|password|credential/i;
  const visit = (value: unknown, pathParts: string[]): string | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    for (const [key, child] of Object.entries(value)) {
      const path = [...pathParts, key].join(".");
      if (forbidden.test(key)) return path;
      const nested = visit(child, [...pathParts, key]);
      if (nested) return nested;
    }
    return undefined;
  };
  const key = visit(settings, []);
  if (key)
    throw new Error(
      `setting ${key} looks secret-bearing; provide credentials through the process environment instead`,
    );
}

function normalizeLaunch(input: AgyLaunchOptions = {}): WorkerLaunchMetadata {
  const command = input.command ?? "agy";
  const featureArgs: string[] = [];
  if (input.agent) featureArgs.push("--agent", input.agent);
  if (input.sandbox) featureArgs.push("--sandbox");
  if (input.dangerouslySkipPermissions) featureArgs.push("--dangerously-skip-permissions");
  if (input.processPerSession) featureArgs.push("--process-per-session");
  if (input.additionalDirectories)
    for (const directory of input.additionalDirectories) featureArgs.push("--add-dir", directory);
  const args = ["acp", ...featureArgs, ...(input.args ?? [])];
  const envPassthrough = [...defaultAgyEnvPassthrough, ...(input.envPassthrough ?? [])];
  const env = { ...process.env, ...input.env };
  return {
    command,
    args,
    model: input.model,
    mode: input.mode,
    envPassthrough: [...new Set(envPassthrough)],
    envKeys: Object.keys(input.env ?? {}).sort(),
    settingsKeys: Object.keys(input.settings ?? {}).sort(),
    geminiDir: input.geminiDir ? path.resolve(input.geminiDir) : undefined,
    geminiBaseUrlHost: safeUrlHost(input.geminiBaseUrl ?? env.GOOGLE_GEMINI_BASE_URL),
    hasGeminiApiKey: Boolean(env.GEMINI_API_KEY),
    upstream: input.upstream ? jsonClone(input.upstream) : undefined,
  };
}

function flattenConfigValues(options: acp.SessionConfigSelectOptions | undefined): string[] {
  if (!options) return [];
  return options.flatMap((option) =>
    "options" in option ? option.options.map((item) => item.value) : [option.value],
  );
}

function capabilitiesFromInitialize(response: acp.InitializeResponse): Partial<WorkerCapabilities> {
  const session = response.agentCapabilities?.sessionCapabilities;
  return {
    resume: session?.resume ? "supported" : "unsupported",
    close: session?.close ? "supported" : "unsupported",
    load: response.agentCapabilities?.loadSession ? "supported" : "unsupported",
    list: session?.list ? "supported" : "unsupported",
    cancellation: "supported",
  };
}
