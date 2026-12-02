import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  AcpWorkerClient,
  createSimulatedAcpAgent,
  type SimulatedAcpScenario,
} from "../infrastructure/acp/index.js";
import { WorkerStore } from "../infrastructure/persistence/index.js";
import { GitWorktreeManager } from "../infrastructure/workspace/index.js";
import { WorkerManager, type WorkerClientFactory } from "./worker-manager.js";

const exec = promisify(execFile);
let directories: string[] = [];
let stores: WorkerStore[] = [];
afterEach(async () => {
  for (const store of stores) await store.close().catch(() => undefined);
  stores = [];
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
  directories = [];
});

async function setup(scenario: SimulatedAcpScenario) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "worker-manager-test-"));
  directories.push(directory);
  const store = new WorkerStore({ directory });
  stores.push(store);
  await store.init();
  const simulated = createSimulatedAcpAgent(scenario);
  const clientFactory: WorkerClientFactory = (_target, handlers) =>
    AcpWorkerClient.connect({ target: { kind: "agent", agent: simulated.app }, handlers });
  const manager = new WorkerManager({ store, clientFactory, maxConcurrentWorkers: 1 });
  return { manager, simulated, directory };
}

async function waitForStatus(
  manager: WorkerManager,
  workerId: string,
  status: string,
  timeoutMs = 3000,
) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const worker = manager.getWorker(workerId);
    if (worker?.status === status) return worker;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`worker did not reach ${status}`);
}

describe("WorkerManager", () => {
  it("runs a worker to completion and journals ACP updates", async () => {
    const { manager } = await setup({ chunks: ["hello", " world"], promptDelayMs: 1 });
    const worker = await manager.spawnWorker({
      prompt: "say hello",
      cwd: "/tmp",
      workspacePolicy: "existing",
    });
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.status).toBe("completed");
    expect(final.result?.text).toBe("hello world");
    expect(final.acpSessionId).toBe("sim-session-1");
    const activity = manager.workerActivity(worker.workerId);
    expect(activity.events.some((event) => event.type === "acp_update")).toBe(true);
    await manager.shutdown();
  });

  it("keeps permission requests pending until the supervisor answers", async () => {
    const { manager, simulated } = await setup({
      requestPermission: true,
      chunks: ["before"],
      promptDelayMs: 1,
    });
    const worker = await manager.spawnWorker({
      prompt: "write",
      cwd: "/tmp",
      workspacePolicy: "existing",
    });
    const waiting = await waitForStatus(manager, worker.workerId, "waiting_permission");
    const pending = waiting.pendingRequests.find(
      (request) => request.state === "open" && request.kind === "permission",
    );
    expect(pending).toBeDefined();
    expect(simulated.state.permissionRequests).toHaveLength(1);
    await manager.respondPermission(worker.workerId, pending!.requestId, "allow");
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.status).toBe("completed");
    expect(final.pendingRequests[0]?.state).toBe("answered");
    await manager.shutdown();
  });

  it("cancels a running prompt through session/cancel", async () => {
    const { manager, simulated } = await setup({
      neverFinish: true,
      promptDelayMs: 10,
      chunks: [],
    });
    const worker = await manager.spawnWorker({
      prompt: "long",
      cwd: "/tmp",
      workspacePolicy: "existing",
    });
    await waitForStatus(manager, worker.workerId, "running");
    await manager.cancelWorker(worker.workerId);
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.status).toBe("cancelled");
    expect(simulated.state.cancellations).toContain("sim-session-1");
    await manager.shutdown();
  });

  it("sends steering as an additional session/prompt without replacing cancellation control", async () => {
    const { manager, simulated } = await setup({
      neverFinish: true,
      promptDelayMs: 10,
      chunks: [],
    });
    const worker = await manager.spawnWorker({
      prompt: "initial",
      cwd: "/tmp",
      workspacePolicy: "existing",
    });
    await waitForStatus(manager, worker.workerId, "running");
    await manager.steerWorker(worker.workerId, "adjust course");
    await waitForCondition(() => simulated.state.prompts.length === 2);
    expect(simulated.state.prompts[1]?.text).toBe("adjust course");
    await manager.cancelWorker(worker.workerId);
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.status).toBe("cancelled");
    await manager.shutdown();
  });

  it("runs two workers with independent sessions and outcomes", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "worker-manager-two-test-"));
    directories.push(directory);
    const store = new WorkerStore({ directory });
    stores.push(store);
    await store.init();
    const simulated = createSimulatedAcpAgent({ chunks: ["done"], promptDelayMs: 1 });
    const clientFactory: WorkerClientFactory = (_target, handlers) =>
      AcpWorkerClient.connect({ target: { kind: "agent", agent: simulated.app }, handlers });
    const manager = new WorkerManager({ store, clientFactory, maxConcurrentWorkers: 2 });
    const first = await manager.spawnWorker({
      prompt: "first",
      cwd: "/tmp",
      workspacePolicy: "existing",
    });
    const second = await manager.spawnWorker({
      prompt: "second",
      cwd: "/tmp",
      workspacePolicy: "existing",
    });
    const [firstFinal, secondFinal] = await Promise.all([
      manager.waitForWorker(first.workerId, 3000),
      manager.waitForWorker(second.workerId, 3000),
    ]);
    expect(firstFinal.status).toBe("completed");
    expect(secondFinal.status).toBe("completed");
    expect(firstFinal.acpSessionId).not.toBe(secondFinal.acpSessionId);
    expect(simulated.state.prompts.map((prompt) => prompt.text).sort()).toEqual([
      "first",
      "second",
    ]);
    await manager.shutdown();
  });

  it("applies a requested harness model through session config options", async () => {
    const { manager, simulated } = await setup({ chunks: ["ok"], promptDelayMs: 1 });
    const worker = await manager.spawnWorker({
      prompt: "model",
      cwd: "/tmp",
      workspacePolicy: "existing",
      launch: { model: "sim-model" },
    });
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.status).toBe("completed");
    expect(simulated.state.configValues).toContainEqual({
      sessionId: "sim-session-1",
      configId: "model",
      value: "sim-model",
    });
    await manager.shutdown();
  });

  it("materializes session-scoped agy settings in an isolated gemini directory", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "worker-manager-settings-test-"));
    directories.push(directory);
    const store = new WorkerStore({ directory });
    stores.push(store);
    await store.init();
    const simulated = createSimulatedAcpAgent({ chunks: ["ok"] });
    let capturedArgs: string[] = [];
    const clientFactory: WorkerClientFactory = (target, handlers) => {
      if (target.kind === "process") capturedArgs = target.args;
      return AcpWorkerClient.connect({ target: { kind: "agent", agent: simulated.app }, handlers });
    };
    const manager = new WorkerManager({ store, clientFactory });
    const worker = await manager.spawnWorker({
      prompt: "settings",
      cwd: "/tmp",
      workspacePolicy: "existing",
      launch: { settings: { modelProvider: "gemini" } },
    });
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.status).toBe("completed");
    expect(capturedArgs).toContain("--gemini-dir");
    expect(final.launch.settingsKeys).toEqual(["modelProvider"]);
    expect(final.launch.geminiDir).toContain(worker.workerId);
    await manager.shutdown();
  });

  it("uses an isolated git worktree by default", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "worker-manager-default-worktree-"));
    const repo = await mkdtemp(path.join(os.tmpdir(), "worker-manager-repo-"));
    const worktreeRoot = await mkdtemp(path.join(os.tmpdir(), "worker-manager-worktrees-"));
    directories.push(directory, repo, worktreeRoot);
    await exec("git", ["-C", repo, "init"]);
    await exec("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    await exec("git", ["-C", repo, "config", "user.name", "Test"]);
    await writeFile(path.join(repo, "README.md"), "test\n");
    await exec("git", ["-C", repo, "add", "README.md"]);
    await exec("git", ["-C", repo, "commit", "-m", "initial"]);
    const store = new WorkerStore({ directory });
    stores.push(store);
    await store.init();
    const simulated = createSimulatedAcpAgent({ chunks: ["ok"], promptDelayMs: 1 });
    const clientFactory: WorkerClientFactory = (_target, handlers) =>
      AcpWorkerClient.connect({ target: { kind: "agent", agent: simulated.app }, handlers });
    const manager = new WorkerManager({
      store,
      clientFactory,
      maxConcurrentWorkers: 1,
      worktreeManager: new GitWorktreeManager({ worktreeRoot }),
    });
    const worker = await manager.spawnWorker({ prompt: "default workspace", cwd: repo });
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.status).toBe("completed");
    expect(final.workspace.type).toBe("git-worktree");
    expect(final.workspace.branch).toBe(`pi-agy/${worker.workerId}`);
    expect(final.workspace.path).toBe(path.join(worktreeRoot, worker.workerId));
    await manager.shutdown();
  });

  it("rejects secret-looking keys in materialized settings", async () => {
    const { manager } = await setup({ chunks: ["ok"] });
    await expect(
      manager.spawnWorker({
        prompt: "settings",
        cwd: "/tmp",
        workspacePolicy: "existing",
        launch: { settings: { apiKey: "must-not-be-written" } },
      }),
    ).rejects.toThrow(/secret-bearing/);
    await manager.shutdown();
  });

  it("passes an explicitly configured gemini directory to agy acp", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "worker-manager-gemini-dir-test-"));
    directories.push(directory);
    const store = new WorkerStore({ directory });
    stores.push(store);
    await store.init();
    const simulated = createSimulatedAcpAgent({ chunks: ["ok"] });
    let capturedArgs: string[] = [];
    const clientFactory: WorkerClientFactory = (target, handlers) => {
      if (target.kind === "process") capturedArgs = target.args;
      return AcpWorkerClient.connect({ target: { kind: "agent", agent: simulated.app }, handlers });
    };
    const manager = new WorkerManager({ store, clientFactory });
    const geminiDir = path.join(directory, "prepared-gemini");
    const worker = await manager.spawnWorker({
      prompt: "settings",
      cwd: "/tmp",
      workspacePolicy: "existing",
      launch: { geminiDir },
    });
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.status).toBe("completed");
    expect(capturedArgs).toEqual(
      expect.arrayContaining(["acp", "--gemini-dir", path.resolve(geminiDir)]),
    );
    await manager.shutdown();
  });

  it("reconciliation invalidates stale requests and marks active journal workers disconnected", async () => {
    const { manager, simulated } = await setup({
      requestPermission: true,
      chunks: [],
      promptDelayMs: 1,
    });
    const worker = await manager.spawnWorker({
      prompt: "write",
      cwd: "/tmp",
      workspacePolicy: "existing",
    });
    await waitForStatus(manager, worker.workerId, "waiting_permission");
    expect(simulated.state.permissionRequests).toHaveLength(1);
    // Simulate supervisor restart: a new manager sees the journal but no runtime.
    const store = manager.store;
    const restarted = new WorkerManager({ store, maxConcurrentWorkers: 1 });
    await restarted.reconcile();
    const reconciled = restarted.getWorker(worker.workerId);
    expect(reconciled?.status).toBe("disconnected");
    expect(reconciled?.pendingRequests.every((request) => request.state !== "open")).toBe(true);
    await manager.shutdown();
  });
});

async function waitForCondition(predicate: () => boolean, timeoutMs = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition timed out");
}
