import { describe, expect, it } from "vite-plus/test";
import type { WorkerRecord } from "../../vendor/core.mjs";
import { rosterVisibleWorkers } from "./roster.js";

function worker(status: string, piSessionId?: string): WorkerRecord {
  return { workerId: `w_${status}_${piSessionId ?? "none"}`, status, piSessionId } as WorkerRecord;
}

describe("rosterVisibleWorkers", () => {
  const workers = [
    worker("running", "session-old"),
    worker("failed", "session-old"),
    worker("completed", "session-old"),
    worker("cancelled", "session-old"),
    worker("disconnected", "session-old"),
    worker("failed", "session-current"),
    worker("completed", "session-current"),
  ];

  it("hides terminal workers from other sessions but keeps live and disconnected ones", () => {
    const visible = rosterVisibleWorkers(workers, "session-current");
    const statuses = visible.map((w) => `${w.status}`);
    expect(statuses).toEqual(["running", "disconnected", "failed", "completed"]);
  });

  it("shows everything without a session context", () => {
    expect(rosterVisibleWorkers(workers, undefined)).toHaveLength(workers.length);
  });

  it("active workers from other sessions stay visible (reconciliation)", () => {
    const visible = rosterVisibleWorkers([worker("running", "session-old")], "session-current");
    expect(visible).toHaveLength(1);
  });
});
