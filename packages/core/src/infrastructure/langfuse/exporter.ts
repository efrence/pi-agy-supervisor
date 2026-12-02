import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { WorkerEvent, WorkerEventType } from "../../domain/worker/types.js";
import type { WorkerStore } from "../persistence/worker-store.js";
import { errorInfo, isoNow } from "../../shared/json.js";
import { redactPayload } from "./redaction.js";
import {
  defaultLangfuseExporterConfig,
  type FetchLike,
  type LangfuseExporterConfig,
  type LangfuseExporterStats,
  type OtelAttribute,
  type OtelSpan,
  type PendingSpan,
} from "./types.js";

/** Journal event types that feed the export pipeline. */
const EXPORTED: ReadonlySet<WorkerEventType> = new Set([
  "worker_registered",
  "worker_started",
  "acp_session_started",
  "worker_steered",
  "worker_completed",
  "worker_failed",
  "worker_cancelled",
  "worker_disconnected",
  "acp_update",
  "acp_request_opened",
  "acp_request_closed",
]);

function hex(input: string, length: number): string {
  return createHash("sha256").update(input).digest("hex").slice(0, length);
}

function nanos(iso: string): string {
  return (BigInt(Date.parse(iso)) * 1_000_000n).toString();
}

function str(value: string): { stringValue: string } {
  return { stringValue: value };
}

function truncate(value: string | undefined, maxChars: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length > maxChars ? `${value.slice(0, maxChars)}…[truncated]` : value;
}

interface WorkerTraceState {
  traceId: string;
  rootSpanId: string;
  rootStartNanos?: string;
  rootClosed: boolean;
  title?: string;
  taskId?: string;
  openTools: Map<string, { startNanos: string; title?: string; input?: unknown }>;
}

/** Deterministic, idempotent-best-effort exporter from the worker journal to
 * Langfuse via OTLP/HTTP.
 *
 * OTel spans cannot be upserted, so spans are buffered locally and emitted
 * exactly once when they finish: tool calls export when they complete, the
 * worker root span exports when the worker reaches a terminal state. This
 * satisfies the "short completed operations export incrementally" rule
 * without relying on one long-running span for live activity.
 *
 * IDs are sha256-derived hex of stable keys, so replaying the journal after a
 * restart reproduces identical span ids; checkpoints suppress re-emission of
 * already-acked spans. Residual duplicates are only possible if the process
 * dies after a successful POST but before the checkpoint write — documented
 * at-least-once behavior.
 */
export class LangfuseExporter {
  private readonly config: LangfuseExporterConfig;
  private readonly store: WorkerStore;
  private readonly fetchImpl: FetchLike;
  private readonly checkpointPath: string;
  private queue: PendingSpan[] = [];
  private checkpoints: Record<string, number> = {};
  private trackers = new Map<string, WorkerTraceState>();
  private timer?: ReturnType<typeof setInterval>;
  private flushing = false;
  private backoffMs = 0;
  private unsubscribe?: () => void;
  private counters = { sent: 0, dropped: 0, failed: 0, retries: 0 };
  private lastError?: string;
  private lastSuccessAt?: string;

  constructor(options: {
    store: WorkerStore;
    config?: Partial<LangfuseExporterConfig>;
    fetchImpl?: FetchLike;
    stateDir?: string;
  }) {
    this.store = options.store;
    this.config = { ...defaultLangfuseExporterConfig, ...options.config };
    this.fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchLike);
    const dir = options.stateDir ?? this.store.directory;
    mkdirSync(dir, { recursive: true });
    this.checkpointPath = join(dir, "langfuse-checkpoints.json");
    if (existsSync(this.checkpointPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.checkpointPath, "utf8")) as {
          checkpoints?: Record<string, number>;
        };
        this.checkpoints = parsed.checkpoints ?? {};
      } catch {
        this.checkpoints = {};
      }
    }
  }

  get enabled(): boolean {
    return this.config.enabled && Boolean(this.config.publicKey) && Boolean(this.config.secretKey);
  }

  /** Start exporting: replay the durable journal to rebuild span state and
   * re-emit anything past the checkpoints, then subscribe to live events. */
  start(): void {
    if (!this.enabled || this.unsubscribe) return;
    const journalPath = join(this.store.directory, "events.jsonl");
    if (existsSync(journalPath)) {
      try {
        for (const line of readFileSync(journalPath, "utf8").split("\n")) {
          if (!line.trim()) continue;
          this.processEvent(JSON.parse(line) as WorkerEvent);
        }
      } catch (error) {
        this.lastError = `journal replay: ${errorInfo(error).message}`;
      }
    }
    this.unsubscribe = this.store.onEvent((event) => this.processEvent(event));
    this.timer = setInterval(() => void this.flush(), this.config.flushIntervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.flush();
  }

  stats(): LangfuseExporterStats {
    return {
      enabled: this.enabled,
      queued: this.queue.length,
      ...this.counters,
      lastError: this.lastError,
      lastSuccessAt: this.lastSuccessAt,
      checkpoints: { ...this.checkpoints },
    };
  }

  /** Process one journal event through the span state machine. Events at or
   * below the worker's checkpoint rebuild state but never re-enqueue spans. */
  private processEvent(event: WorkerEvent): void {
    if (!EXPORTED.has(event.type)) return;
    const checkpointed = event.sequence <= (this.checkpoints[event.workerId] ?? 0);
    const tracker = this.trackerFor(event.workerId);
    const data = event.data as Record<string, unknown>;

    switch (event.type) {
      case "worker_registered": {
        const record = (data.record ?? data) as Record<string, unknown>;
        tracker.title = (record.title as string) ?? (data.title as string);
        tracker.taskId = (record.taskId as string) ?? (data.taskId as string);
        tracker.rootStartNanos ??= nanos(event.timestamp);
        break;
      }
      case "worker_started":
      case "acp_session_started":
        tracker.rootStartNanos ??= nanos(event.timestamp);
        break;
      case "acp_update":
        this.processAcpUpdate(event, tracker, checkpointed);
        break;
      case "worker_steered":
      case "acp_request_opened":
      case "acp_request_closed": {
        const name =
          event.type === "worker_steered"
            ? "steer"
            : event.type === "acp_request_opened"
              ? `request-opened:${typeof (data.request as Record<string, unknown> | undefined)?.kind === "string" ? ((data.request as Record<string, unknown>).kind as string) : "unknown"}`
              : "request-closed";
        this.enqueueEventSpan(event, tracker, name, data, checkpointed);
        break;
      }
      case "worker_completed":
      case "worker_failed":
      case "worker_cancelled":
      case "worker_disconnected": {
        // Close dangling tool spans first so nothing leaks open forever.
        for (const [toolCallId, open] of tracker.openTools) {
          this.finishToolSpan(event, tracker, toolCallId, open, undefined, checkpointed);
        }
        tracker.openTools.clear();
        if (!tracker.rootClosed) {
          tracker.rootClosed = true;
          const failed = event.type === "worker_failed" || event.type === "worker_disconnected";
          const attrs: OtelAttribute[] = [
            { key: "langfuse.trace.name", value: str(tracker.title ?? "antigravity worker") },
            {
              key: "langfuse.observation.input",
              value: str(this.exportPayload((data.result ?? data.prompt) as never) ?? ""),
            },
            { key: "worker.id", value: str(event.workerId) },
          ];
          if (tracker.taskId) attrs.push({ key: "task.id", value: str(tracker.taskId) });
          const output = this.exportPayload(data.result as never);
          if (output) attrs.push({ key: "langfuse.observation.output", value: str(output) });
          const span: OtelSpan = {
            traceId: tracker.traceId,
            spanId: tracker.rootSpanId,
            name: tracker.title ?? "worker",
            kind: 1,
            startTimeUnixNano: tracker.rootStartNanos ?? nanos(event.timestamp),
            endTimeUnixNano: nanos(event.timestamp),
            attributes: attrs,
            status: {
              code: failed ? 2 : 1,
              message: truncate((data.error as string) ?? (data.stopReason as string), 500),
            },
          };
          this.enqueue({ span, workerId: event.workerId, sequence: event.sequence }, checkpointed);
        }
        break;
      }
      default:
        break;
    }
  }

  private processAcpUpdate(
    event: WorkerEvent,
    tracker: WorkerTraceState,
    checkpointed: boolean,
  ): void {
    const data = event.data as {
      update?: { sessionUpdate?: string; toolCallId?: string; title?: string; status?: string };
      notification?: {
        update?: { sessionUpdate?: string; toolCallId?: string; title?: string; status?: string };
      };
    };
    const update = data.update ?? data.notification?.update;
    if (!update) return;
    if (update.sessionUpdate === "tool_call" && update.toolCallId) {
      if (!tracker.openTools.has(update.toolCallId)) {
        tracker.openTools.set(update.toolCallId, {
          startNanos: nanos(event.timestamp),
          title: truncate(update.title, 200),
          input: update,
        });
      }
      return;
    }
    if (update.sessionUpdate === "tool_call_update" && update.toolCallId) {
      const status = update.status;
      if (status === "completed" || status === "failed") {
        const open = tracker.openTools.get(update.toolCallId) ?? {
          startNanos: nanos(event.timestamp),
          title: undefined,
          input: undefined,
        };
        tracker.openTools.delete(update.toolCallId);
        this.finishToolSpan(event, tracker, update.toolCallId, open, update, checkpointed);
      }
      return;
    }
    if (update.sessionUpdate === "plan" || update.sessionUpdate === "plan_update") {
      this.enqueueEventSpan(event, tracker, "plan", update, checkpointed);
    }
  }

  private finishToolSpan(
    event: WorkerEvent,
    tracker: WorkerTraceState,
    toolCallId: string,
    open: { startNanos: string; title?: string; input?: unknown },
    closing: unknown,
    checkpointed: boolean,
  ): void {
    const failed = (closing as { status?: string } | undefined)?.status === "failed";
    const attrs: OtelAttribute[] = [
      { key: "langfuse.observation.type", value: str("span") },
      { key: "tool.call_id", value: str(toolCallId) },
    ];
    const input = this.exportPayload(open.input as never);
    if (input) attrs.push({ key: "langfuse.observation.input", value: str(input) });
    const output = this.exportPayload(closing as never);
    if (output) attrs.push({ key: "langfuse.observation.output", value: str(output) });
    if (failed) attrs.push({ key: "langfuse.observation.level", value: str("ERROR") });
    const span: OtelSpan = {
      traceId: tracker.traceId,
      spanId: hex(`tool:${toolCallId}`, 16),
      parentSpanId: tracker.rootSpanId,
      name: open.title ?? "tool call",
      kind: 1,
      startTimeUnixNano: open.startNanos,
      endTimeUnixNano: nanos(event.timestamp),
      attributes: attrs,
      status: { code: failed ? 2 : 1 },
    };
    this.enqueue({ span, workerId: event.workerId, sequence: event.sequence }, checkpointed);
  }

  private enqueueEventSpan(
    event: WorkerEvent,
    tracker: WorkerTraceState,
    name: string,
    input: unknown,
    checkpointed: boolean,
  ): void {
    const at = nanos(event.timestamp);
    const attrs: OtelAttribute[] = [{ key: "langfuse.observation.type", value: str("event") }];
    const payload = this.exportPayload(input as never);
    if (payload) attrs.push({ key: "langfuse.observation.input", value: str(payload) });
    const span: OtelSpan = {
      traceId: tracker.traceId,
      spanId: hex(`evt:${event.eventId}`, 16),
      parentSpanId: tracker.rootSpanId,
      name,
      kind: 1,
      startTimeUnixNano: at,
      endTimeUnixNano: at,
      attributes: attrs,
      status: { code: 1 },
    };
    this.enqueue({ span, workerId: event.workerId, sequence: event.sequence }, checkpointed);
  }

  private exportPayload(value: unknown): string | undefined {
    if (!this.config.exportPayloads || value === undefined) return undefined;
    return JSON.stringify(redactPayload(value, this.config.maxPayloadChars));
  }

  private trackerFor(workerId: string): WorkerTraceState {
    let tracker = this.trackers.get(workerId);
    if (!tracker) {
      tracker = {
        traceId: hex(`worker:${workerId}`, 32),
        rootSpanId: hex(`root:${workerId}`, 16),
        rootClosed: false,
        openTools: new Map(),
      };
      this.trackers.set(workerId, tracker);
    }
    return tracker;
  }

  private enqueue(pending: PendingSpan, suppressed: boolean): void {
    if (suppressed) return;
    if (this.queue.length >= this.config.maxQueueSize) {
      this.queue.shift();
      this.counters.dropped += 1;
    }
    this.queue.push(pending);
  }

  /** Flush one batch. Errors are captured internally — the exporter never
   * propagates failures into worker control flow. */
  async flush(): Promise<void> {
    if (this.flushing || this.queue.length === 0) return;
    if (this.backoffMs > 0) {
      this.backoffMs = Math.max(0, this.backoffMs - this.config.flushIntervalMs);
      this.counters.retries += 1;
      return;
    }
    this.flushing = true;
    const batch = this.queue.slice(0, this.config.maxBatchSize);
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
      let response: { ok: boolean; status: number };
      try {
        response = await this.fetchImpl(`${this.config.host}/api/public/otel/v1/traces`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Basic ${Buffer.from(`${this.config.publicKey}:${this.config.secretKey}`).toString("base64")}`,
          },
          body: JSON.stringify({
            resourceSpans: [
              {
                resource: {
                  attributes: [
                    { key: "service.name", value: { stringValue: "pi-agy-fusion" } },
                    { key: "service.version", value: { stringValue: "0.1.0" } },
                  ],
                },
                scopeSpans: [
                  {
                    scope: { name: "pi-agy-fusion" },
                    spans: batch.map((entry) => entry.span),
                  },
                ],
              },
            ],
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }
      if (!response.ok) throw new Error(`langfuse otel ingestion HTTP ${response.status}`);
      this.queue = this.queue.slice(batch.length);
      this.counters.sent += batch.length;
      this.lastSuccessAt = isoNow();
      this.lastError = undefined;
      this.advanceCheckpoints(batch);
    } catch (error) {
      this.counters.failed += 1;
      this.lastError = errorInfo(error).message;
      this.backoffMs = Math.min(60_000, Math.max(1000, this.backoffMs * 2 || 1000));
    } finally {
      this.flushing = false;
    }
  }

  private advanceCheckpoints(batch: PendingSpan[]): void {
    let changed = false;
    for (const entry of batch) {
      const current = this.checkpoints[entry.workerId] ?? 0;
      if (entry.sequence > current) {
        this.checkpoints[entry.workerId] = entry.sequence;
        changed = true;
      }
    }
    if (!changed) return;
    const tmp = `${this.checkpointPath}.tmp`;
    writeFileSync(tmp, JSON.stringify({ checkpoints: this.checkpoints, updatedAt: isoNow() }));
    renameSync(tmp, this.checkpointPath);
  }
}
