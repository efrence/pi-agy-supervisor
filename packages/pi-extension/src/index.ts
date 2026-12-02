import path from "node:path";
import {
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  WorkerManager,
  WorkerStore,
  activeWorkerStatuses,
  type SpawnWorkerInput,
  type WorkerRecord,
} from "@pi-agy-fusion/core";
import { Type } from "typebox";

interface RuntimeState {
  manager?: WorkerManager;
  store?: WorkerStore;
  init?: Promise<WorkerManager>;
  unsubscribe?: () => void;
  ctx?: ExtensionContext;
  inactivityTimer?: ReturnType<typeof setInterval>;
}

const state: RuntimeState = {};

function text(text: string, details?: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

function compactWorker(worker: WorkerRecord) {
  return {
    workerId: worker.workerId,
    taskId: worker.taskId,
    title: worker.title,
    status: worker.status,
    workspace: worker.workspace.path,
    branch: worker.workspace.branch,
    acpSessionId: worker.acpSessionId,
    lastActivityAt: worker.lastActivityAt,
    eventSequence: worker.eventSequence,
    pendingRequests: worker.pendingRequests
      .filter((request) => request.state === "open")
      .map((request) => ({
        requestId: request.requestId,
        kind: request.kind,
        summary: request.summary,
        options: request.options,
      })),
    capabilities: worker.capabilities,
    error: worker.error?.message,
    result: worker.result
      ? {
          stopReason: worker.result.stopReason,
          text: worker.result.text,
          completedAt: worker.result.completedAt,
        }
      : undefined,
  };
}

function formatWorker(worker: WorkerRecord): string {
  const pending = worker.pendingRequests.filter((request) => request.state === "open");
  return [
    `workerId: ${worker.workerId}`,
    `status: ${worker.status}`,
    worker.title ? `title: ${worker.title}` : undefined,
    `workspace: ${worker.workspace.path}`,
    worker.workspace.branch ? `branch: ${worker.workspace.branch}` : undefined,
    worker.acpSessionId ? `acpSessionId: ${worker.acpSessionId}` : undefined,
    `lastActivityAt: ${worker.lastActivityAt}`,
    pending.length
      ? `pending: ${pending.map((request) => `${request.kind}:${request.requestId}:${request.summary}`).join("; ")}`
      : undefined,
    worker.error ? `error: ${worker.error.message}` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
}

async function ensureManager(ctx: ExtensionContext): Promise<WorkerManager> {
  if (state.manager) return state.manager;
  state.init ??= (async () => {
    const directory = path.join(ctx.cwd, ".pi-agy-fusion");
    const store = new WorkerStore({ directory });
    await store.init();
    const manager = new WorkerManager({
      store,
      maxConcurrentWorkers: configuredMaxConcurrentWorkers(),
    });
    state.store = store;
    state.manager = manager;
    await manager.reconcile();
    state.unsubscribe = manager.onEvent((event) => {
      void notifyImportant(piRef, state.ctx, event.workerId, event.type, event.data);
    });
    return manager;
  })();
  return state.init;
}

let piRef: ExtensionAPI;
const notified = new Set<string>();

async function notifyImportant(
  pi: ExtensionAPI,
  ctx: ExtensionContext | undefined,
  workerId: string,
  type: string,
  data: unknown,
): Promise<void> {
  if (
    !ctx ||
    ![
      "worker_completed",
      "worker_failed",
      "worker_cancelled",
      "acp_request_opened",
      "worker_disconnected",
    ].includes(type)
  )
    return;
  const key = `${workerId}:${type}:${JSON.stringify(data).slice(0, 160)}`;
  if (notified.has(key)) return;
  notified.add(key);
  const manager = state.manager;
  const worker = manager?.getWorker(workerId);
  const label = worker?.title ?? worker?.prompt.slice(0, 80) ?? workerId;
  let message: string;
  if (type === "acp_request_opened") {
    const eventRequestId =
      typeof data === "object" && data !== null && "request" in data
        ? (data as { request?: { requestId?: string } }).request?.requestId
        : undefined;
    const request = worker?.pendingRequests.find(
      (item) => item.state === "open" && (!eventRequestId || item.requestId === eventRequestId),
    );
    message = `<worker-notification>\n<type>${request?.kind === "elicitation" ? "input_requested" : "permission_requested"}</type>\n<worker_id>${workerId}</worker_id>\n<label>${escapeXml(label)}</label>\n<request_id>${request?.requestId ?? "unknown"}</request_id>\n<next_action>Use worker_status or worker_respond for this specific request.</next_action>\n</worker-notification>`;
    ctx.ui.notify(
      `Antigravity worker ${label} is waiting: ${request?.summary ?? "request"}`,
      "warning",
    );
  } else {
    const status = type.replace("worker_", "");
    message = `<worker-notification>\n<type>${status}</type>\n<worker_id>${workerId}</worker_id>\n<label>${escapeXml(label)}</label>\n<next_action>Use worker_result for the final outcome or worker_activity for bounded details.</next_action>\n</worker-notification>`;
    ctx.ui.notify(
      `Antigravity worker ${label}: ${status}`,
      type === "worker_failed" || type === "worker_disconnected" ? "error" : "info",
    );
  }
  try {
    pi.sendMessage(
      { customType: "pi-agy-worker-notification", content: message, display: false },
      { triggerTurn: true, deliverAs: "nextTurn" },
    );
  } catch {
    // Hosts without custom-message scheduling still receive the UI notification.
  }
}

function configuredMaxConcurrentWorkers(): number | undefined {
  const raw = process.env.PI_AGY_MAX_CONCURRENT_WORKERS;
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function boundedEvents(events: unknown[], limit: number): unknown[] {
  return events.slice(-Math.max(1, Math.min(limit, 100)));
}

function startInactivityMonitor(ctx: ExtensionContext): void {
  if (state.inactivityTimer) return;
  const thresholdMs = 5 * 60 * 1000;
  state.inactivityTimer = setInterval(() => {
    const manager = state.manager;
    if (!manager) return;
    for (const worker of manager.listWorkers({ activeOnly: true })) {
      const ageMs = Date.now() - Date.parse(worker.lastActivityAt);
      if (!Number.isFinite(ageMs) || ageMs < thresholdMs) continue;
      const key = `inactivity:${worker.workerId}:${worker.lastActivityAt}`;
      if (notified.has(key)) continue;
      notified.add(key);
      ctx.ui.notify(
        `Antigravity worker ${worker.title ?? worker.workerId} has been quiet for ${Math.round(ageMs / 60000)}m; this is only suspected inactivity, not failure.`,
        "warning",
      );
      try {
        piRef.sendMessage(
          {
            customType: "pi-agy-worker-notification",
            content: `<worker-notification>\n<type>inactivity_suspected</type>\n<worker_id>${worker.workerId}</worker_id>\n<quiet_ms>${ageMs}</quiet_ms>\n<next_action>Use worker_status; do not treat quietness as proof of failure.</next_action>\n</worker-notification>`,
            display: false,
          },
          { triggerTurn: true, deliverAs: "nextTurn" },
        );
      } catch {
        // UI notification remains available in hosts without scheduled custom messages.
      }
    }
  }, 30_000);
  state.inactivityTimer.unref?.();
}

export default function piAgyFusion(pi: ExtensionAPI): void {
  piRef = pi;

  pi.on("session_start", async (_event, ctx) => {
    state.ctx = ctx;
    await ensureManager(ctx);
    startInactivityMonitor(ctx);
  });

  pi.on("session_shutdown", async () => {
    state.unsubscribe?.();
    if (state.inactivityTimer) clearInterval(state.inactivityTimer);
    state.inactivityTimer = undefined;
    await state.manager?.shutdown();
    state.manager = undefined;
    state.store = undefined;
    state.init = undefined;
  });

  pi.registerTool(
    defineTool({
      name: "worker_spawn",
      label: "Spawn Antigravity Worker",
      description:
        "Start or enqueue an independent worker in the official Antigravity agy ACP harness. Returns promptly with a stable worker ID; worker activity is not automatically inserted into supervisor context.",
      promptSnippet: "Delegate implementation work to an independent Antigravity worker",
      promptGuidelines: [
        "Use worker_spawn for independent implementation tasks that benefit from the Antigravity harness.",
        "Do not assume worker output is visible after spawning; use worker_result or bounded worker_activity explicitly.",
        "When multiple workers edit the same repository, prefer workspacePolicy git-worktree unless tasks are truly read-only or non-overlapping.",
      ],
      parameters: Type.Object({
        prompt: Type.String({ description: "Complete task prompt for the worker." }),
        title: Type.Optional(Type.String({ description: "Short human-readable label." })),
        taskId: Type.Optional(
          Type.String({ description: "Optional stable task identity; generated when omitted." }),
        ),
        parentTaskId: Type.Optional(
          Type.String({ description: "Optional parent task identity for delegated work." }),
        ),
        cwd: Type.Optional(
          Type.String({
            description:
              "Working directory for existing-directory workers. Defaults to the supervisor cwd.",
          }),
        ),
        repoRoot: Type.Optional(
          Type.String({ description: "Git repository root used when allocating a worktree." }),
        ),
        workspacePolicy: Type.Optional(
          Type.Union([Type.Literal("existing"), Type.Literal("git-worktree")], {
            description: "Use existing cwd or allocate a new git worktree. Default git-worktree.",
          }),
        ),
        baseRef: Type.Optional(
          Type.String({ description: "Git base ref for a new worktree. Default HEAD." }),
        ),
        model: Type.Optional(
          Type.String({
            description: "Harness-visible model selector passed to agy, if supported.",
          }),
        ),
        command: Type.Optional(
          Type.String({ description: "Antigravity executable command. Default agy." }),
        ),
        geminiDir: Type.Optional(
          Type.String({
            description: "Existing isolated Antigravity Gemini directory to pass as --gemini-dir.",
          }),
        ),
        geminiBaseUrl: Type.Optional(
          Type.String({
            description:
              "Gemini-compatible endpoint root, without /v1beta, exposed to this worker process.",
          }),
        ),
        settings: Type.Optional(
          Type.Record(Type.String(), Type.Unknown(), {
            description:
              "Non-secret Antigravity settings materialized in an isolated per-worker Gemini directory.",
          }),
        ),
        upstreamProvider: Type.Optional(
          Type.String({
            description: "Optional non-secret telemetry metadata about the upstream provider.",
          }),
        ),
        upstreamModel: Type.Optional(
          Type.String({
            description: "Optional non-secret telemetry metadata about the upstream model.",
          }),
        ),
      }),
      annotations: { openWorldHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await ensureManager(ctx);
        const input: SpawnWorkerInput = {
          prompt: params.prompt,
          title: params.title,
          taskId: params.taskId,
          parentTaskId: params.parentTaskId,
          cwd: params.cwd ? path.resolve(ctx.cwd, params.cwd) : ctx.cwd,
          repoRoot: params.repoRoot ? path.resolve(ctx.cwd, params.repoRoot) : undefined,
          workspacePolicy: params.workspacePolicy,
          baseRef: params.baseRef,
          piSessionId: ctx.sessionManager.getSessionId?.(),
          launch: {
            command: params.command,
            model: params.model,
            geminiDir: params.geminiDir,
            geminiBaseUrl: params.geminiBaseUrl,
            settings: params.settings,
            upstream:
              params.upstreamProvider || params.upstreamModel
                ? { provider: params.upstreamProvider, model: params.upstreamModel }
                : undefined,
          },
        };
        const worker = await manager.spawnWorker(input);
        return text(
          `Worker queued or started.\n${formatWorker(worker)}\n\nUse worker_status, worker_result, or bounded worker_activity with this workerId.`,
          compactWorker(worker),
        );
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_list",
      label: "List Antigravity Workers",
      description:
        "List compact local worker states and open pending-input flags without returning worker transcripts.",
      promptSnippet: "List compact Antigravity worker states",
      parameters: Type.Object({
        activeOnly: Type.Optional(Type.Boolean({ description: "Only return active workers." })),
      }),
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await ensureManager(ctx);
        const workers = manager.listWorkers({ activeOnly: params.activeOnly }).map(compactWorker);
        return text(JSON.stringify(workers, null, 2), { workers });
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_status",
      label: "Antigravity Worker Status",
      description:
        "Inspect one worker's state, capabilities, and pending requests without returning its full transcript.",
      promptSnippet: "Inspect one Antigravity worker state",
      parameters: Type.Object({ worker_id: Type.String() }),
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await ensureManager(ctx);
        const worker = manager.getWorker(params.worker_id);
        if (!worker) return text(`Unknown worker: ${params.worker_id}`);
        return text(formatWorker(worker), compactWorker(worker));
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_result",
      label: "Antigravity Worker Result",
      description:
        "Return a worker's final outcome and artifact/workspace references. Running workers return state only, not transcript details.",
      promptSnippet: "Retrieve the final outcome of an Antigravity worker",
      parameters: Type.Object({ worker_id: Type.String() }),
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await ensureManager(ctx);
        const worker = manager.getWorker(params.worker_id);
        if (!worker) return text(`Unknown worker: ${params.worker_id}`);
        if (activeWorkerStatuses.has(worker.status))
          return text(
            `Worker is still ${worker.status}.\n${formatWorker(worker)}`,
            compactWorker(worker),
          );
        return text(JSON.stringify(compactWorker(worker), null, 2), compactWorker(worker));
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_activity",
      label: "Antigravity Worker Activity",
      description:
        "Retrieve bounded recent local journal events for one worker. This explicitly enters supervisor context; use small limits and filters.",
      promptSnippet: "Read bounded recent activity for an Antigravity worker",
      parameters: Type.Object({
        worker_id: Type.String(),
        since_sequence: Type.Optional(
          Type.Number({ description: "Return events after this journal sequence." }),
        ),
        limit: Type.Optional(
          Type.Number({ description: "Maximum events, capped at 100. Default 20." }),
        ),
      }),
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await ensureManager(ctx);
        const limit = Math.max(1, Math.min(params.limit ?? 20, 100));
        const activity = manager.workerActivity(params.worker_id, {
          sinceSequence: params.since_sequence,
          limit,
        });
        const events = boundedEvents(activity.events, limit);
        return text(
          JSON.stringify(
            { workerId: params.worker_id, latestSequence: activity.latestSequence, events },
            null,
            2,
          ),
          { workerId: params.worker_id, latestSequence: activity.latestSequence, events },
        );
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_steer",
      label: "Steer Antigravity Worker",
      description:
        "Send an additional instruction to a running worker using ACP session/prompt steering semantics. This does not pause execution or guarantee interruption timing.",
      promptSnippet: "Send a steering instruction to a running Antigravity worker",
      parameters: Type.Object({ worker_id: Type.String(), text: Type.String() }),
      annotations: { openWorldHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await ensureManager(ctx);
        await manager.steerWorker(params.worker_id, params.text);
        return text(`Steering prompt sent to worker ${params.worker_id}.`);
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_cancel",
      label: "Cancel Antigravity Worker",
      description:
        "Cancel the worker's current ACP turn. Cancellation does not delete the recorded conversation or workspace; continuation semantics depend on validated harness capabilities.",
      promptSnippet: "Cancel an Antigravity worker turn",
      parameters: Type.Object({ worker_id: Type.String() }),
      annotations: { destructiveHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await ensureManager(ctx);
        await manager.cancelWorker(params.worker_id);
        return text(`Cancellation sent for worker ${params.worker_id}.`);
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_respond",
      label: "Respond to Antigravity Worker Request",
      description:
        "Resolve a specific currently open worker permission or input request. Stale, cancelled, answered, or invalidated requests are rejected.",
      promptSnippet: "Resolve a pending Antigravity worker permission or input request",
      parameters: Type.Object({
        worker_id: Type.String(),
        request_id: Type.String(),
        permission_option_id: Type.Optional(
          Type.String({ description: "For permission requests, one offered optionId." }),
        ),
        cancel_permission: Type.Optional(
          Type.Boolean({
            description: "For permission requests, cancel instead of selecting an option.",
          }),
        ),
        elicitation_action: Type.Optional(
          Type.Union([Type.Literal("accept"), Type.Literal("decline"), Type.Literal("cancel")]),
        ),
        elicitation_content: Type.Optional(
          Type.Record(Type.String(), Type.Unknown(), {
            description: "Form content for an accepted elicitation.",
          }),
        ),
      }),
      annotations: { destructiveHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await ensureManager(ctx);
        const worker = manager.getWorker(params.worker_id);
        const request = worker?.pendingRequests.find(
          (item) => item.requestId === params.request_id,
        );
        if (!worker || !request)
          return text(
            `Unknown or stale request ${params.request_id} for worker ${params.worker_id}.`,
          );
        if (request.kind === "permission") {
          if (params.cancel_permission)
            await manager.cancelPermission(params.worker_id, params.request_id);
          else if (params.permission_option_id)
            await manager.respondPermission(
              params.worker_id,
              params.request_id,
              params.permission_option_id,
            );
          else
            return text(
              "permission_option_id or cancel_permission is required for a permission request.",
            );
        } else {
          const action =
            params.elicitation_action ?? (params.elicitation_content ? "accept" : "cancel");
          await manager.respondElicitation(
            params.worker_id,
            params.request_id,
            action === "accept" ? { action, content: params.elicitation_content } : { action },
          );
        }
        return text(`Request ${params.request_id} resolved for worker ${params.worker_id}.`);
      },
    }),
  );

  pi.registerCommand("agy-workers", {
    description: "Show compact Antigravity worker roster",
    handler: async (_args, ctx) => {
      const manager = await ensureManager(ctx);
      const workers = manager.listWorkers();
      const body = workers.length
        ? workers
            .map(
              (worker) =>
                `${worker.workerId}  ${worker.status.padEnd(18)}  ${worker.title ?? worker.prompt.slice(0, 60)}`,
            )
            .join("\n")
        : "No Antigravity workers recorded.";
      pi.sendMessage(
        { customType: "pi-agy-worker-roster", content: body, display: true },
        { triggerTurn: false },
      );
    },
  });
}
