import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { defaultAgyEnvPassthrough } from "../../domain/worker/types.js";
import { WorkerStore } from "./worker-store.js";

const launch = {
  command: "agy",
  args: ["acp"],
  envPassthrough: [...defaultAgyEnvPassthrough],
  envKeys: [],
  settingsKeys: [],
  hasGeminiApiKey: false,
};

let directories: string[] = [];
afterEach(async () => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
  directories = [];
});

async function tempStore() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "worker-store-test-"));
  directories.push(directory);
  const store = new WorkerStore({ directory });
  await store.init();
  return { store, directory };
}

describe("WorkerStore", () => {
  it("assigns monotonic per-worker sequences and replays the journal", async () => {
    const { store, directory } = await tempStore();
    const worker = await store.registerWorker({
      prompt: "test",
      workspace: { type: "existing", path: "/tmp" },
      launch,
    });
    expect(worker.eventSequence).toBe(1);
    await store.setStatus(worker.workerId, "starting");
    await store.setStatus(worker.workerId, "running");
    const events = store.getEvents(worker.workerId);
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3]);
    await store.close();

    const restored = new WorkerStore({ directory });
    const report = await restored.init();
    expect(report.invalidLines).toBe(0);
    const restoredWorker = restored.getWorker(worker.workerId);
    expect(restoredWorker?.status).toBe("running");
    expect(restoredWorker?.eventSequence).toBe(3);
  });

  it("writes events as append-only jsonl before snapshot recovery", async () => {
    const { store, directory } = await tempStore();
    const worker = await store.registerWorker({
      prompt: "test",
      workspace: { type: "existing", path: "/tmp" },
      launch,
    });
    await store.close();
    const raw = await readFile(path.join(directory, "events.jsonl"), "utf8");
    expect(raw.trim().split("\n")).toHaveLength(1);
    expect(raw).toContain(worker.workerId);
  });
});
