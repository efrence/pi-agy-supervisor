import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { WorkerStore } from "../persistence/worker-store.js";
import { LangfuseExporter } from "./exporter.js";
import { redactPayload } from "./redaction.js";
import type { FetchLike, LangfuseExporterConfig, OtelSpan } from "./types.js";

function makeConfig(overrides: Partial<LangfuseExporterConfig> = {}): LangfuseExporterConfig {
  return {
    enabled: true,
    host: "https://langfuse.test",
    publicKey: "pk-test",
    secretKey: "sk-test",
    exportPayloads: true,
    maxPayloadChars: 100,
    flushIntervalMs: 10,
    maxBatchSize: 10,
    maxQueueSize: 20,
    requestTimeoutMs: 1000,
    ...overrides,
  };
}

function spans(body: string): OtelSpan[] {
  const parsed = JSON.parse(body) as {
    resourceSpans: Array<{ scopeSpans: Array<{ spans: OtelSpan[] }> }>;
  };
  return parsed.resourceSpans[0].scopeSpans[0].spans;
}

function collector() {
  const batches: OtelSpan[][] = [];
  let failures = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    if (!url.endsWith("/api/public/otel/v1/traces")) throw new Error(`unexpected url ${url}`);
    if (failures > 0) {
      failures -= 1;
      return { ok: false, status: 503 };
    }
    batches.push(spans(init.body));
    return { ok: true, status: 200 };
  };
  return { fetchImpl, batches, failNext: (n: number) => (failures = n) };
}

async function makeHarness(configOverrides: Partial<LangfuseExporterConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lfx-test-"));
  const store = new WorkerStore({ directory: join(dir, "workers") });
  await store.init();
  const net = collector();
  const exporter = new LangfuseExporter({
    store,
    config: makeConfig(configOverrides),
    fetchImpl: net.fetchImpl,
    stateDir: dir,
  });
  return { dir, store, exporter, net };
}

async function registerWorker(store: WorkerStore): Promise<string> {
  const record = await store.registerWorker({
    taskId: "t1",
    prompt: "implement the feature",
    title: "test worker",
    workspace: { kind: "shared" },
    launch: { command: "agy", args: ["acp"], cwd: "/tmp" },
  } as never);
  return record.workerId;
}

describe("redactPayload", () => {
  it("truncates long strings and redacts sensitive keys", () => {
    const out = redactPayload(
      { text: "x".repeat(500), secretKey: "abc", nested: { password: "hunter2" } },
      100,
    ) as Record<string, unknown>;
    expect((out.text as string).length).toBeLessThan(120);
    expect(out.secretKey).toBe("[redacted]");
    expect((out.nested as Record<string, unknown>).password).toBe("[redacted]");
  });
});

describe("LangfuseExporter", () => {
  it("is disabled without keys even when enabled=true", async () => {
    const { exporter } = await makeHarness({ publicKey: "", secretKey: "" });
    expect(exporter.enabled).toBe(false);
    exporter.start();
    expect(exporter.stats().queued).toBe(0);
  });

  it("emits finished OTLP spans for a full worker lifecycle", async () => {
    const { store, exporter, net } = await makeHarness();
    exporter.start();
    const wid = await registerWorker(store);
    await store.recordEvent(wid, "worker_started", {});
    await store.appendAcpUpdate(wid, {
      update: { sessionUpdate: "tool_call", toolCallId: "tc1", title: "write_file" },
    });
    await store.appendAcpUpdate(wid, {
      update: { sessionUpdate: "tool_call_update", toolCallId: "tc1", status: "completed" },
    });
    await store.recordEvent(wid, "worker_steered", { text: "go on" });
    await store.recordEvent(wid, "worker_completed", { stopReason: "end_turn", result: "done" });
    await exporter.flush();

    const all = net.batches.flat();
    const toolSpan = all.find((s) => s.name === "write_file");
    expect(toolSpan).toBeDefined();
    expect(toolSpan?.endTimeUnixNano).toBeDefined();
    expect(toolSpan?.parentSpanId).toBeDefined();
    // Tool span finishes before/at the time its closing event was journaled.
    expect(BigInt(toolSpan?.endTimeUnixNano ?? "0")).toBeGreaterThanOrEqual(
      BigInt(toolSpan?.startTimeUnixNano ?? "1"),
    );

    const steerSpan = all.find((s) => s.name === "steer");
    expect(steerSpan).toBeDefined();
    expect(steerSpan?.startTimeUnixNano).toBe(steerSpan?.endTimeUnixNano);

    const rootSpan = all.find((s) => s.name === "test worker");
    expect(rootSpan).toBeDefined();
    expect(rootSpan?.parentSpanId).toBeUndefined();
    expect(rootSpan?.status?.code).toBe(1);
    expect(rootSpan?.attributes.some((a) => a.key === "langfuse.trace.name")).toBe(true);
    // All spans share one trace id.
    expect(new Set(all.map((s) => s.traceId)).size).toBe(1);
    // Ids are valid OTel hex lengths.
    expect(rootSpan?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(rootSpan?.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(exporter.stats().checkpoints[wid]).toBeGreaterThan(0);
    await exporter.stop();
  });

  it("does not emit in-progress spans — tools export only when finished", async () => {
    const { store, exporter, net } = await makeHarness();
    exporter.start();
    const wid = await registerWorker(store);
    await store.appendAcpUpdate(wid, {
      update: { sessionUpdate: "tool_call", toolCallId: "tc-open", title: "still_running" },
    });
    await exporter.flush();
    expect(net.batches.flat().find((s) => s.name === "still_running")).toBeUndefined();
    // When the worker terminates, dangling tool spans are closed and exported.
    await store.recordEvent(wid, "worker_failed", { error: "crash" });
    await exporter.flush();
    const all = net.batches.flat();
    expect(all.find((s) => s.name === "still_running")).toBeDefined();
    const root = all.find((s) => s.parentSpanId === undefined);
    expect(root?.status?.code).toBe(2);
    await exporter.stop();
  });

  it("message chunks are not exported", async () => {
    const { store, exporter, net } = await makeHarness();
    exporter.start();
    const wid = await registerWorker(store);
    await store.appendAcpUpdate(wid, {
      update: { sessionUpdate: "agent_message_chunk", content: { text: "hi" } },
    });
    await exporter.flush();
    expect(net.batches.flat().length).toBe(0);
    await exporter.stop();
  });

  it("retries failed batches without dropping or advancing checkpoints", async () => {
    const { store, exporter, net } = await makeHarness();
    exporter.start();
    net.failNext(1);
    const wid = await registerWorker(store);
    await store.recordEvent(wid, "worker_completed", { stopReason: "end_turn" });
    await exporter.flush();
    expect(exporter.stats().failed).toBe(1);
    expect(exporter.stats().checkpoints[wid] ?? 0).toBe(0);
    for (let i = 0; i < 120 && net.batches.length === 0; i++) await exporter.flush();
    expect(net.batches.length).toBe(1);
    expect(exporter.stats().checkpoints[wid]).toBeGreaterThan(0);
    await exporter.stop();
  });

  it("bounds the queue and counts drops", async () => {
    const { store, exporter } = await makeHarness({ maxQueueSize: 4, maxBatchSize: 1 });
    exporter.start();
    const wid = await registerWorker(store);
    for (let i = 0; i < 10; i++) {
      await store.recordEvent(wid, "worker_steered", { text: `s${i}` });
    }
    const stats = exporter.stats();
    expect(stats.queued).toBeLessThanOrEqual(4);
    expect(stats.dropped).toBeGreaterThan(0);
    await exporter.stop();
  });

  it("replay after restart suppresses already-acked spans", async () => {
    const first = await makeHarness();
    const wid = await registerWorker(first.store);
    first.exporter.start();
    await first.store.recordEvent(wid, "worker_completed", { stopReason: "end_turn" });
    await first.exporter.flush();
    expect(first.net.batches.flat().length).toBeGreaterThan(0);
    await first.exporter.stop();

    const net2 = collector();
    const exporter2 = new LangfuseExporter({
      store: first.store,
      config: makeConfig(),
      fetchImpl: net2.fetchImpl,
      stateDir: first.dir,
    });
    exporter2.start();
    await exporter2.flush();
    expect(net2.batches.flat().length).toBe(0);
    await exporter2.stop();
    expect(existsSync(join(first.dir, "langfuse-checkpoints.json"))).toBe(true);
    const checkpoint = JSON.parse(
      readFileSync(join(first.dir, "langfuse-checkpoints.json"), "utf8"),
    );
    expect(checkpoint.checkpoints[wid]).toBeGreaterThan(0);
  });

  it("never throws into subscriber paths when export fails", async () => {
    const failing: FetchLike = async () => {
      throw new Error("network down");
    };
    const dir = mkdtempSync(join(tmpdir(), "lfx-fail-"));
    const store = new WorkerStore({ directory: join(dir, "workers") });
    await store.init();
    const exporter = new LangfuseExporter({
      store,
      config: makeConfig(),
      fetchImpl: failing,
      stateDir: dir,
    });
    exporter.start();
    const wid = await registerWorker(store);
    await store.recordEvent(wid, "worker_steered", { text: "x" });
    await exporter.flush();
    expect(exporter.stats().lastError).toContain("network down");
    expect(exporter.stats().failed).toBe(1);
    await exporter.stop();
  });
});
