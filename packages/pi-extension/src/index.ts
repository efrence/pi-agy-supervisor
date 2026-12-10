import { notificationDedupeKey } from "./notify-dedupe.js";
import {
  AGY_WORKER_COMMAND,
  AGY_WORKERS_COMMAND,
  COLLECT_CHANNEL,
  declaredCommandBaseNames,
  detectPeerSupervisor,
  GENERIC_WORKER_COMMAND,
  GENERIC_WORKERS_COMMAND,
  registeredToolName,
  resolveToolPrefix,
  shouldClaimAlias,
  type ToolPrefix,
} from "./coexistence.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  LangfuseExporter,
  WorkerManager,
  WorkerStore,
  activeWorkerStatuses,
  type SpawnWorkerInput,
  type WorkerEvent,
  type WorkerRecord,
} from "../vendor/core.mjs";
import { Type } from "typebox";
import { RosterOverlay, RosterWidget, type RosterPick } from "./ui/roster.js";
import { legacyEnvFile, resolveStateDir } from "./state-dir.js";
import { WorkerViewer, type ViewerTheme } from "./ui/worker-viewer.js";

/** Generic roster provider contract shared with peer supervisors:
 * `pi:worker-roster:collect:v1` is emitted with a synchronous `provide`. */
interface RosterRow {
  workerId: string;
  backend: string;
  piSessionId?: string;
  status: WorkerRecord["status"];
  label: string;
  lastActivityAt: string;
  openRequests: number;
}

interface RosterProvider {
  list(): RosterRow[];
  subscribe(refresh: () => void): () => void;
  open(workerId: string): Promise<void>;
}

interface RuntimeState {
  manager?: WorkerManager;
  store?: WorkerStore;
  init?: Promise<WorkerManager>;
  unsubscribe?: () => void;
  ctx?: ExtensionContext;
  inactivityTimer?: ReturnType<typeof setInterval>;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  rosterWidget?: RosterWidget;
  exporter?: LangfuseExporter;
  /** Resolved in the first session_start: alone -> "", coinstalled -> "agy_". */
  toolPrefix?: ToolPrefix;
  /** Generic `/workers` and `/worker` aliases are claimed at most once. */
  aliasesRegistered?: boolean;
}

const state: RuntimeState = {};

function text(text: string, details?: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

function compactWorker(worker: WorkerRecord) {
  return {
    workerId: worker.workerId,
    backend: "agy",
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
    `backend: agy`,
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

/** Parse a dotenv-style file: KEY=VALUE lines, optional quotes, `#` comments.
 * Values are never logged or journaled — they are worker credentials. */
function parseEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  const out: Record<string, string> = {};
  for (const rawLine of readFileSync(filePath, "utf8").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[match[1]] = value;
  }
  return out;
}

/** Default environment applied to every spawned worker. Resolution order,
 * lowest to highest priority: machine-global env file, project env file, process env
 * (inherited by the manager), explicit per-spawn launch.env. The file fills
 * gaps only: anything already present in pi's own environment (e.g. exported
 * in the shell) always wins over file values.
 *
 * The env file is configuration, not journal state, so it intentionally stays
 * at the legacy `~/.pi-agy-fusion/env` location. Supervisor state itself lives
 * in the standalone `.pi-agy-supervisor/` directory. */
function workerEnvFileDefaults(ctx: ExtensionContext): Record<string, string> {
  const merged = {
    ...parseEnvFile(legacyEnvFile()),
    ...parseEnvFile(path.join(ctx.cwd, ".pi-agy-fusion", "env")),
  };
  for (const key of Object.keys(merged)) {
    if (process.env[key] !== undefined) delete merged[key];
  }
  return merged;
}

function langfuseConfigFromEnv(): {
  enabled: boolean;
  host: string;
  publicKey: string;
  secretKey: string;
  exportPayloads: boolean;
} {
  const truthy = (value: string | undefined) =>
    value === "1" || value === "true" || value === "yes";
  return {
    enabled: truthy(process.env.PI_AGY_LANGFUSE_ENABLED),
    host:
      process.env.LANGFUSE_BASE_URL ?? process.env.LANGFUSE_HOST ?? "https://cloud.langfuse.com",
    publicKey: process.env.LANGFUSE_PUBLIC_KEY ?? "",
    secretKey: process.env.LANGFUSE_SECRET_KEY ?? "",
    // Payloads (prompt text, tool content) only export when explicitly allowed.
    exportPayloads: truthy(process.env.PI_AGY_LANGFUSE_EXPORT_PAYLOADS),
  };
}

async function ensureManager(ctx: ExtensionContext): Promise<WorkerManager> {
  if (state.manager) return state.manager;
  state.init ??= (async () => {
    const directory = resolveStateDir(ctx.cwd);
    const store = new WorkerStore({ directory });
    await store.init();
    const manager = new WorkerManager({
      store,
      maxConcurrentWorkers: configuredMaxConcurrentWorkers(),
    });
    state.store = store;
    state.manager = manager;
    // Langfuse export is opt-in and fully decoupled from worker control flow:
    // it subscribes to the journal, never blocks or fails worker operations.
    if (!state.exporter) {
      const exporter = new LangfuseExporter({
        store,
        config: langfuseConfigFromEnv(),
        stateDir: directory,
      });
      if (exporter.enabled) exporter.start();
      state.exporter = exporter;
    }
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
/** Per-worker timestamp of the last activity-progress wake; throttles event-driven wakeups. */
const progressWakeAt = new Map<string, number>();

/** The `worker_*` tool base name, prefixed when coinstalled (`agy_worker_*`).
 * Also used inside notification text so the supervisor is told the exact tool
 * names available in this session. */
function workerTool(base: string): string {
  return registeredToolName(state.toolPrefix ?? "", base);
}

async function notifyImportant(
  pi: ExtensionAPI,
  ctx: ExtensionContext | undefined,
  workerId: string,
  type: string,
  data: unknown,
): Promise<void> {
  const immediateTypes = [
    "worker_completed",
    "worker_failed",
    "worker_cancelled",
    "acp_request_opened",
    "worker_disconnected",
    "worker_started",
  ];
  if (!ctx || (!immediateTypes.includes(type) && type !== "acp_update")) return;

  // Event-driven progress wakeups: acp_update fires per stream chunk, far too
  // often to wake on directly. Meaningful session updates (plans, tool calls)
  // wake the supervisor at most once per throttle window per worker — the
  // worker "doing something" then wakes the supervisor within seconds instead
  // of the heartbeat interval, while token cost stays bounded.
  if (type === "acp_update") {
    const sessionUpdate =
      typeof data === "object" && data !== null && "update" in data
        ? (data as { update?: { sessionUpdate?: string } }).update?.sessionUpdate
        : undefined;
    if (sessionUpdate !== "plan" && sessionUpdate !== "tool_call") return;
    const throttleMs = Number.parseInt(process.env.PI_AGY_PROGRESS_THROTTLE_MS ?? "", 10) || 90_000;
    const lastWake = progressWakeAt.get(workerId) ?? 0;
    if (Date.now() - lastWake < throttleMs) return;
    progressWakeAt.set(workerId, Date.now());
  }
  const key = notificationDedupeKey(workerId, type, data);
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
    message = `<worker-notification>\n<type>${request?.kind === "elicitation" ? "input_requested" : "permission_requested"}</type>\n<worker_id>${workerId}</worker_id>\n<label>${escapeXml(label)}</label>\n<request_id>${request?.requestId ?? "unknown"}</request_id>\n<next_action>Use ${workerTool("worker_status")} or ${workerTool("worker_respond")} for this specific request.</next_action>\n</worker-notification>`;
    ctx.ui.notify(
      `Antigravity worker ${label} is waiting: ${request?.summary ?? "request"}`,
      "warning",
    );
  } else if (type === "acp_update") {
    message = `<worker-notification>\n<type>progress</type>\n<worker_id>${workerId}</worker_id>\n<label>${escapeXml(label)}</label>\n<next_action>The worker is actively producing plans or tool calls. Inspect briefly with ${workerTool("worker_status")} only if useful; act on problems, otherwise end your turn quietly without messaging the user.</next_action>\n</worker-notification>`;
  } else {
    const status = type.replace("worker_", "");
    message = `<worker-notification>\n<type>${status}</type>\n<worker_id>${workerId}</worker_id>\n<label>${escapeXml(label)}</label>\n<next_action>Use ${workerTool("worker_result")} for the final outcome or ${workerTool("worker_activity")} for bounded details.</next_action>\n</worker-notification>`;
    ctx.ui.notify(
      `Antigravity worker ${label}: ${status}`,
      type === "worker_failed" || type === "worker_disconnected" ? "error" : "info",
    );
  }
  try {
    pi.sendMessage(
      { customType: "pi-agy-worker-notification", content: message, display: false },
      { triggerTurn: true, deliverAs: "followUp" },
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

/**
 * Supervisor heartbeat: while any worker is active, wake the supervisor at a
 * low cadence with a compact roster summary. This is scheduler-driven (pi's
 * timer), not model-driven polling: each wake is one small turn in which the
 * supervisor decides whether to report progress, steer, or stay quiet.
 * Interval is configurable via PI_AGY_HEARTBEAT_MS (default 4 minutes);
 * set to 0 to disable.
 */
function startHeartbeat(_ctx: ExtensionContext): void {
  if (state.heartbeatTimer) return;
  const rawInterval = Number.parseInt(process.env.PI_AGY_HEARTBEAT_MS ?? "", 10);
  const intervalMs = Number.isFinite(rawInterval) ? rawInterval : 4 * 60 * 1000;
  if (intervalMs <= 0) return;
  state.heartbeatTimer = setInterval(() => {
    const manager = state.manager;
    if (!manager) return;
    const active = manager.listWorkers({ activeOnly: true });
    if (active.length === 0) return;
    const lines = active
      .map((worker) => {
        const ageMs = Date.now() - Date.parse(worker.lastActivityAt);
        const minutes = Number.isFinite(ageMs) ? Math.max(0, Math.round(ageMs / 60000)) : 0;
        return `<worker id="${worker.workerId}" status="${worker.status}" minutes_active="${minutes}">${escapeXml((worker.title ?? worker.prompt.slice(0, 80)).trim())}</worker>`;
      })
      .join("\n");
    try {
      piRef.sendMessage(
        {
          customType: "pi-agy-worker-notification",
          content: `<worker-notification>\n<type>heartbeat</type>\n<active_workers>${active.length}</active_workers>\n${lines}\n<next_action>Active workers still running. Inspect with ${workerTool("worker_status")} only if useful; report meaningful progress or act on problems, otherwise end your turn quietly without messaging the user.</next_action>\n</worker-notification>`,
          display: false,
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } catch {
      // Hosts without custom-message scheduling simply skip heartbeats.
    }
  }, intervalMs);
  state.heartbeatTimer.unref?.();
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
            content: `<worker-notification>\n<type>inactivity_suspected</type>\n<worker_id>${worker.workerId}</worker_id>\n<quiet_ms>${ageMs}</quiet_ms>\n<next_action>Use ${workerTool("worker_status")}; do not treat quietness as proof of failure.</next_action>\n</worker-notification>`,
            display: false,
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      } catch {
        // UI notification remains available in hosts without scheduled custom messages.
      }
    }
  }, 30_000);
  state.inactivityTimer.unref?.();
}

function rosterRows(manager: WorkerManager): RosterRow[] {
  return manager.listWorkers().map((worker) => ({
    workerId: worker.workerId,
    backend: "agy" as const,
    piSessionId: worker.piSessionId,
    status: worker.status,
    label: worker.title ?? worker.prompt.replaceAll("\n", " "),
    lastActivityAt: worker.lastActivityAt,
    openRequests: worker.pendingRequests.filter((request) => request.state === "open").length,
  }));
}

/** Roster → viewer loop shared by `/agy-workers` and the generic `/workers`
 * alias. The generic alias uses a neutral title so it does not claim a
 * backend name when this supervisor is the sole host. */
async function runRoster(ctx: ExtensionContext, title: string): Promise<void> {
  const manager = await ensureManager(ctx);
  if (ctx.mode !== "tui") {
    const workers = manager.listWorkers();
    const body = workers.length
      ? workers
          .map(
            (worker) =>
              `${worker.workerId}  ${worker.status.padEnd(18)}  ${worker.title ?? worker.prompt.slice(0, 60)}`,
          )
          .join("\n")
      : "No Antigravity workers recorded.";
    piRef.sendMessage(
      { customType: "pi-agy-worker-roster", content: body, display: true },
      { triggerTurn: false },
    );
    return;
  }
  for (;;) {
    const pick = await ctx.ui.custom<RosterPick | undefined>(
      (tui, theme, keybindings, done) =>
        new RosterOverlay(
          tui,
          asViewerTheme(theme),
          keybindings,
          manager,
          done,
          () => ctx.sessionManager.getSessionId?.(),
          title,
        ),
      { overlay: true, overlayOptions: { anchor: "center", width: "80%", maxHeight: "60%" } },
    );
    if (!pick || pick.action === "close") return;
    if (pick.action === "view") {
      await openWorkerViewer(ctx, manager, pick.workerId);
    }
  }
}

/** Viewer for one worker. `commandName` feeds inline usage/error hints so the
 * `/agy-worker` and generic `/worker` aliases report themselves accurately. */
async function runWorkerViewer(
  ctx: ExtensionContext,
  commandName: string,
  args: string,
): Promise<void> {
  const manager = await ensureManager(ctx);
  const workerId = args.trim();
  if (!workerId) {
    ctx.ui.notify(`usage: /${commandName} <workerId>`, "error");
    return;
  }
  if (!manager.getWorker(workerId)) {
    ctx.ui.notify(`unknown worker: ${workerId}`, "error");
    return;
  }
  if (ctx.mode !== "tui") {
    ctx.ui.notify(`/${commandName} requires interactive mode`, "error");
    return;
  }
  await openWorkerViewer(ctx, manager, workerId);
}

export default function piAgyFusion(pi: ExtensionAPI): void {
  piRef = pi;

  pi.on("session_start", async (_event, ctx) => {
    state.ctx = ctx;
    if (state.toolPrefix === undefined) {
      // Every supervisor declares its backend-specific commands at load time,
      // so by session_start all plugins are loaded regardless of order. Any
      // foreign `*-workers` command (or a static `worker_spawn` tool) means we
      // prefix our tools so the names can never collide.
      const peerPresent = detectPeerSupervisor(pi.getCommands(), pi.getAllTools());
      state.toolPrefix = resolveToolPrefix(peerPresent);
      registerWorkerTools(pi, state.toolPrefix);
    }
    if (!state.aliasesRegistered) {
      state.aliasesRegistered = true;
      registerGenericAliases(pi);
    }
    const manager = await ensureManager(ctx);
    startInactivityMonitor(ctx);
    startHeartbeat(ctx);
    state.rosterWidget?.dispose();
    state.rosterWidget = new RosterWidget({
      manager,
      sessionId: () => state.ctx?.sessionManager.getSessionId?.(),
      setWidget: (id, lines) => {
        try {
          ctx.ui.setWidget(id, lines);
        } catch {
          // Widgets are unavailable outside interactive mode.
        }
      },
    });
  });

  pi.on("session_shutdown", async () => {
    state.unsubscribe?.();
    state.rosterWidget?.dispose();
    state.rosterWidget = undefined;
    if (state.inactivityTimer) clearInterval(state.inactivityTimer);
    state.inactivityTimer = undefined;
    if (state.heartbeatTimer) clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = undefined;
    await state.exporter?.stop().catch(() => {});
    state.exporter = undefined;
    await state.manager?.shutdown();
    state.manager = undefined;
    state.store = undefined;
    state.init = undefined;
  });

  // Advertise this supervisor's workers to peer rosters. The provision is
  // synchronous so the generic `/workers` command in any host — ours or a
  // peer's — collects rows in one pass and each row opens in its owner.
  pi.events.on(COLLECT_CHANNEL, (provide: unknown) => {
    if (typeof provide !== "function") return;
    const manager = state.manager;
    if (!manager) return;
    const provider: RosterProvider = {
      list: () => rosterRows(manager),
      subscribe: (refresh) => manager.onEvent(() => refresh()),
      open: async (workerId) => {
        const ctx = state.ctx;
        if (!ctx) throw new Error("agy supervisor context unavailable");
        const worker = manager.getWorker(workerId);
        if (!worker) throw new Error(`unknown worker: ${workerId}`);
        if (ctx.mode !== "tui") throw new Error("worker viewer requires interactive mode");
        await openWorkerViewer(ctx, manager, workerId);
      },
    };
    (provide as (source: RosterProvider) => void)(provider);
  });

  // Only the permanent, backend-specific commands are registered statically.
  // Tool names and the generic aliases are decided at session_start, once all
  // plugins are loaded. Every backend command uses its full name, so load order
  // never matters.
  registerRosterCommand(pi, AGY_WORKERS_COMMAND, "Antigravity workers");
  registerViewerCommand(pi, AGY_WORKER_COMMAND);
}

function registerRosterCommand(pi: ExtensionAPI, name: string, title: string): void {
  pi.registerCommand(name, {
    description: "Interactive Antigravity worker roster (activity viewer, steering, requests)",
    handler: async (args, ctx) => {
      if (name !== GENERIC_WORKERS_COMMAND) return runRoster(ctx, title);
      const sources: RosterProvider[] = [];
      pi.events.emit(COLLECT_CHANNEL, (source: RosterProvider) => sources.push(source));
      const filter = args.trim().toLowerCase();
      if (!filter && sources.length === 1) return runRoster(ctx, title);
      for (;;) {
        const rows = sources.flatMap((source) =>
          source
            .list()
            .filter((row) => !filter || row.backend === filter)
            .map((row) => ({ row, source })),
        );
        const labels = rows.map(
          ({ row }, i) =>
            `${i + 1}. [${row.backend}] ${row.workerId}  ${row.status}  ${row.label.slice(0, 60)}`,
        );
        if (ctx.mode !== "tui" || !rows.length) {
          pi.sendMessage(
            {
              customType: "pi-agy-worker-roster",
              content: labels.join("\n") || "No workers recorded.",
              display: true,
            },
            { triggerTurn: false },
          );
          return;
        }
        const selected = await ctx.ui.select("Workers", labels);
        if (!selected) return;
        const entry = rows[labels.indexOf(selected)];
        if (entry) await entry.source.open(entry.row.workerId);
      }
    },
  });
}

function registerViewerCommand(pi: ExtensionAPI, name: string): void {
  pi.registerCommand(name, {
    description: `Open the live activity viewer for one worker: /${name} <workerId>`,
    handler: async (args, ctx) => runWorkerViewer(ctx, name, args),
  });
}

/**
 * Standalone aliases `/workers` and `/worker`. Claimed only when no plugin has
 * already declared those names (even as a suffixed `workers:N`); a peer host
 * that owns the generic roster keeps it, and this extension still contributes
 * rows through the collect contract.
 */
function registerGenericAliases(pi: ExtensionAPI): void {
  const claimed = declaredCommandBaseNames(pi.getCommands());
  if (shouldClaimAlias(claimed, GENERIC_WORKERS_COMMAND)) {
    registerRosterCommand(pi, GENERIC_WORKERS_COMMAND, "Workers");
  }
  if (shouldClaimAlias(claimed, GENERIC_WORKER_COMMAND)) {
    registerViewerCommand(pi, GENERIC_WORKER_COMMAND);
  }
}

/** Registers the supervisor tools under `prefix` ("" alone, "agy_" alongside
 * another supervisor). Called once, after the first session_start. */
function registerWorkerTools(pi: ExtensionAPI, prefix: ToolPrefix): void {
  const name = (base: string) => registeredToolName(prefix, base);

  pi.registerTool(
    defineTool({
      name: name("worker_spawn"),
      label: "Spawn Antigravity Worker",
      description:
        "Start or enqueue an independent worker in the official Antigravity agy ACP harness. Returns promptly with a stable worker ID; worker activity is not automatically inserted into supervisor context.",
      promptSnippet: "Delegate implementation work to an independent Antigravity worker",
      promptGuidelines: [
        `Use ${name("worker_spawn")} for independent implementation tasks that benefit from the Antigravity harness.`,
        `Use ${name("worker_result")} or bounded ${name("worker_activity")} for this worker.`,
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
        mode: Type.Optional(
          Type.String({
            description:
              "ACP session mode config value applied before the first prompt (e.g. an accept-edits style mode advertised by agy). Use for trusted autonomous tasks to avoid per-tool permission round-trips. Validated against the values agy advertises.",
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
            mode: params.mode,
            geminiDir: params.geminiDir,
            geminiBaseUrl: params.geminiBaseUrl,
            // modelProvider: "gemini" is required for agy to use the
            // gemini-compatible endpoint at all — without it session/new fails
            // with "Authentication required" even when the API key is present.
            // Explicit caller settings always win.
            settings: {
              modelProvider: "gemini",
              ...(params.settings as Record<string, unknown> | undefined),
            },
            env: workerEnvFileDefaults(ctx),
            upstream:
              params.upstreamProvider || params.upstreamModel
                ? { provider: params.upstreamProvider, model: params.upstreamModel }
                : undefined,
          },
        };
        const worker = await manager.spawnWorker(input);
        return text(
          `Worker queued or started.\n${formatWorker(worker)}\n\nUse ${name("worker_status")}, ${name("worker_result")}, or bounded ${name("worker_activity")} with this workerId.`,
          compactWorker(worker),
        );
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: name("worker_set_mode"),
      label: "Set Worker Session Mode",
      description:
        "Change the permission mode of a live worker session (e.g. to an accept-edits style mode advertised by agy). This uses the ACP control plane (session/set_config_option), not the prompt queue: it applies immediately without waiting for the current turn, even while the worker is blocked on a permission request.",
      promptSnippet: "Change a worker's permission mode without interrupting it",
      promptGuidelines: [
        "Prefer worker_set_mode over steering when the goal is to reduce permission round-trips; steering queues behind the current turn, mode changes do not.",
        "Check the worker's acp_session_started journal event or error messages for the exact mode values agy advertises before retrying with a corrected value.",
      ],
      parameters: Type.Object({
        worker_id: Type.String({ description: "Worker identifier." }),
        mode: Type.String({
          description:
            "Mode value to apply; must be one of the values agy advertises for the mode config option.",
        }),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await ensureManager(ctx);
        await manager.setSessionMode(params.worker_id, params.mode);
        return text(
          `Mode change applied to ${params.worker_id}: ${params.mode}. Control-plane change; no prompt was queued.`,
          { workerId: params.worker_id, mode: params.mode },
        );
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: name("worker_list"),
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
      name: name("worker_status"),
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
      name: name("worker_result"),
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
      name: name("worker_activity"),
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
      name: name("worker_steer"),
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
      name: name("worker_cancel"),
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
      name: name("worker_respond"),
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

  pi.registerTool(
    defineTool({
      name: name("worker_trace"),
      label: "Query Worker Trace",
      description:
        "Query Langfuse observations for a worker trace. Returns a bounded summary — never raw payloads. Requires Langfuse export to be enabled.",
      promptSnippet: "Query the Langfuse trace summary for one worker",
      parameters: Type.Object({
        workerId: Type.String({
          description: "Worker id; the OTel trace id derives deterministically from it.",
        }),
      }),
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        await ensureManager(ctx);
        const exporter = state.exporter;
        const cfg = langfuseConfigFromEnv();
        if (!exporter?.enabled) {
          return text(
            "Langfuse export is disabled. Set PI_AGY_LANGFUSE_ENABLED=true plus LANGFUSE_PUBLIC_KEY/LANGFUSE_SECRET_KEY in the environment.",
          );
        }
        try {
          const auth = Buffer.from(`${cfg.publicKey}:${cfg.secretKey}`).toString("base64");
          // Langfuse Cloud removed the v3 trace endpoints on 2026-11-16: query
          // v2 observations filtered by the deterministic OTel trace id, which
          // is sha256("worker:<workerId>") truncated to 32 hex chars.
          const traceHex = createHash("sha256")
            .update(`worker:${params.workerId}`)
            .digest("hex")
            .slice(0, 32);
          const end = new Date(Date.now() + 60_000).toISOString();
          const start = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 10_000);
          let response: Response;
          try {
            response = await fetch(
              `${cfg.host}/api/public/v2/observations?fields=core,basic&fromStartTime=${encodeURIComponent(start)}&toStartTime=${encodeURIComponent(end)}&traceId=${traceHex}`,
              { headers: { authorization: `Basic ${auth}` }, signal: controller.signal },
            );
          } finally {
            clearTimeout(timeout);
          }
          if (!response.ok) {
            return text(`Langfuse query failed: HTTP ${response.status}`);
          }
          const payload = (await response.json()) as {
            data?: Array<{
              type?: string;
              name?: string;
              level?: string;
              startTime?: string;
              endTime?: string;
              parentObservationId?: string;
            }>;
          };
          const observations = payload.data ?? [];
          const stats = exporter.stats();
          if (observations.length === 0) {
            return text(
              `No Langfuse observations for ${params.workerId} (trace ${traceHex}) yet.\nexport queue: ${stats.queued} pending, ${stats.failed} failed — export may lag or be failing.`,
            );
          }
          const errors = observations.filter((o) => o.level === "ERROR").length;
          const root = observations.find((o) => !o.parentObservationId);
          return text(
            [
              `trace id: ${traceHex}`,
              `observations: ${observations.length} (${errors} errors)`,
              root
                ? `root: ${root.name ?? "?"} (${root.startTime ?? "?"} → ${root.endTime ?? "open"})`
                : "root span not yet exported",
              ...observations
                .slice(0, 15)
                .map(
                  (o) =>
                    `  - ${o.type ?? "?"} ${o.name ?? "?"}${o.level === "ERROR" ? " [ERROR]" : ""}`,
                ),
              `export health: ${stats.queued} queued, ${stats.dropped} dropped, ${stats.failed} failed`,
            ].join("\n"),
            { traceId: traceHex, observations: observations.length, errors } as never,
          );
        } catch (error) {
          return text(
            `Langfuse query error: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: name("langfuse_export_status"),
      label: "Langfuse Export Status",
      description: "Report Langfuse exporter health: queue depth, drops, failures, checkpoints.",
      promptSnippet: "Report Langfuse exporter health",
      parameters: Type.Object({}),
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
        await ensureManager(ctx);
        const exporter = state.exporter;
        if (!exporter) return text("Langfuse exporter not initialized.");
        const stats = exporter.stats();
        return text(JSON.stringify(stats, null, 2), stats as never);
      },
    }),
  );
}

function asViewerTheme(theme: unknown): ViewerTheme {
  const themed = theme as {
    fg?: (token: string, text: string) => string;
    bold?: (text: string) => string;
  };
  return {
    fg: (token, text) => {
      try {
        return themed.fg?.(token as never, text) ?? text;
      } catch {
        return text;
      }
    },
    bold: (text) => themed.bold?.(text) ?? text,
  };
}

async function openWorkerViewer(
  ctx: ExtensionContext,
  manager: WorkerManager,
  workerId: string,
): Promise<void> {
  await ctx.ui.custom<undefined>(
    (tui, theme, keybindings, done) =>
      new WorkerViewer(
        tui,
        asViewerTheme(theme),
        keybindings,
        {
          getWorker: () => manager.getWorker(workerId),
          getEvents: (limit) => manager.workerActivity(workerId, { limit: limit ?? 500 }).events,
          subscribe: (listener) =>
            manager.onEvent((event: WorkerEvent) => {
              if (event.workerId === workerId) listener(event);
            }),
          steer: (text) => manager.steerWorker(workerId, text),
          cancel: () => manager.cancelWorker(workerId),
          respondPermission: (requestId, optionId) =>
            manager.respondPermission(workerId, requestId, optionId),
          cancelPermission: (requestId) => manager.cancelPermission(workerId, requestId),
          respondElicitation: (requestId, response) =>
            manager.respondElicitation(workerId, requestId, response as never),
        },
        done,
      ),
    {
      overlay: true,
      overlayOptions: { anchor: "center", width: "90%", maxHeight: "70%" },
    },
  );
}
