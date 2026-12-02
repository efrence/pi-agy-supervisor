import { describe, expect, it } from "vite-plus/test";
import { notificationDedupeKey } from "./notify-dedupe.js";

describe("notificationDedupeKey", () => {
  it("distinguishes two permission requests for the same file by requestId", () => {
    const shared = {
      kind: "permission",
      summary: `Write file ${"/very/long/project/path/".repeat(3)}src/output.md`,
      toolName: "write",
    };
    const first = { request: { ...shared, requestId: "req_aaa" } };
    const second = { request: { ...shared, requestId: "req_bbb" } };
    expect(notificationDedupeKey("w1", "acp_request_opened", first)).not.toBe(
      notificationDedupeKey("w1", "acp_request_opened", second),
    );
  });

  it("absorbs re-emission of the same request", () => {
    const data = { request: { kind: "permission", requestId: "req_aaa", summary: "s" } };
    expect(notificationDedupeKey("w1", "acp_request_opened", data)).toBe(
      notificationDedupeKey("w1", "acp_request_opened", data),
    );
  });

  it("keys request events independently of payload key order or truncation", () => {
    const a = { request: { requestId: "req_x", kind: "permission", summary: "a".repeat(500) } };
    const b = { request: { requestId: "req_y", kind: "permission", summary: "a".repeat(500) } };
    const keyA = notificationDedupeKey("w1", "acp_request_opened", a);
    const keyB = notificationDedupeKey("w1", "acp_request_opened", b);
    expect(keyA).toContain("req_x");
    expect(keyA).not.toBe(keyB);
  });

  it("falls back to full data for lifecycle events, absorbing exact re-emission", () => {
    const data = { error: "process exited", exitCode: 1 };
    expect(notificationDedupeKey("w1", "worker_failed", data)).toBe(
      notificationDedupeKey("w1", "worker_failed", data),
    );
  });

  it("distinguishes lifecycle events whose payloads differ", () => {
    expect(notificationDedupeKey("w1", "worker_failed", { error: "a" })).not.toBe(
      notificationDedupeKey("w1", "worker_failed", { error: "b" }),
    );
  });
});
