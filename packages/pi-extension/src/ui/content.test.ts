import { describe, expect, it } from "vite-plus/test";
import type { WorkerEvent } from "../../vendor/core.mjs";
import { buildContentLines } from "./content.js";
import { elapsedLabel, statusGlyph, truncatePlain } from "./format.js";

let sequence = 0;
function event(type: WorkerEvent["type"], data: unknown): WorkerEvent {
  sequence += 1;
  return {
    eventId: `evt-${sequence}`,
    workerId: "wrk-test",
    sequence,
    timestamp: new Date(sequence * 1000).toISOString(),
    type,
    data,
  };
}

function acpUpdate(update: unknown): WorkerEvent {
  return event("acp_update", { notification: { update }, update });
}

describe("buildContentLines", () => {
  it("groups consecutive agent message chunks into one text block", () => {
    sequence = 0;
    const lines = buildContentLines([
      acpUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "hello " },
      }),
      acpUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } }),
    ]);
    const agentLines = lines.filter((line) => line.role === "agent");
    expect(agentLines).toHaveLength(1);
    expect(agentLines[0]?.text).toBe("hello world");
  });

  it("splits messages when messageId changes", () => {
    sequence = 0;
    const lines = buildContentLines([
      acpUpdate({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "first" },
      }),
      acpUpdate({
        sessionUpdate: "agent_message_chunk",
        messageId: "m2",
        content: { type: "text", text: "second" },
      }),
    ]);
    const agentLines = lines.filter((line) => line.role === "agent");
    expect(agentLines.map((line) => line.text)).toEqual(["first", "second"]);
  });

  it("renders tool calls with their latest status in chronological position", () => {
    sequence = 0;
    const lines = buildContentLines([
      acpUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "writing" },
      }),
      acpUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        title: "File out.txt",
        kind: "edit",
        status: "pending",
      }),
      acpUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "done writing" },
      }),
      acpUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" }),
    ]);
    const texts = lines.map((line) => line.text);
    const writeIndex = texts.indexOf("writing");
    const toolIndex = texts.findIndex((line) => line.includes("File out.txt"));
    const doneIndex = texts.indexOf("done writing");
    expect(writeIndex).toBeLessThan(toolIndex);
    expect(toolIndex).toBeLessThan(doneIndex);
    expect(lines[toolIndex]?.text.startsWith("✓")).toBe(true);
    expect(lines[toolIndex]?.role).toBe("toolDone");
  });

  it("renders diff content of tool calls with file paths", () => {
    sequence = 0;
    const lines = buildContentLines([
      acpUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        title: "write_file",
        kind: "edit",
        status: "in_progress",
        content: [{ type: "diff", path: "/tmp/x.txt", newText: "ok" }],
      }),
    ]);
    expect(lines.some((line) => line.text.includes("+ /tmp/x.txt (new)"))).toBe(true);
  });

  it("marks failed tool calls distinctly", () => {
    sequence = 0;
    const lines = buildContentLines([
      acpUpdate({ sessionUpdate: "tool_call", toolCallId: "c", title: "bash", status: "pending" }),
      acpUpdate({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "failed" }),
    ]);
    const tool = lines.find((line) => line.role === "toolFailed");
    expect(tool?.text.startsWith("✗")).toBe(true);
  });

  it("renders usage updates with context occupancy, not invented counts", () => {
    sequence = 0;
    const lines = buildContentLines([
      acpUpdate({ sessionUpdate: "usage_update", used: 1200, size: 1000000 }),
    ]);
    const usage = lines.find((line) => line.role === "usage");
    expect(usage?.text).toBe("usage: context 1200/1000000 tokens");
  });

  it("renders lifecycle events as system lines", () => {
    sequence = 0;
    const lines = buildContentLines([
      event("worker_registered", {}),
      event("worker_status_changed", { to: "running" }),
      event("worker_completed", { result: { stopReason: "end_turn" } }),
    ]);
    expect(lines.map((line) => line.role)).toEqual(["system", "system", "system"]);
    expect(lines[2]?.text).toContain("completed");
  });

  it("renders permission requests as request lines", () => {
    sequence = 0;
    const lines = buildContentLines([
      event("acp_request_opened", {
        request: { kind: "permission", summary: "File out.txt", requestId: "req-1" },
      }),
    ]);
    const request = lines.find((line) => line.role === "request");
    expect(request?.text).toContain("permission requested: File out.txt");
  });

  it("caps oversized payloads with an elision note", () => {
    sequence = 0;
    const big = "x".repeat(9000);
    const lines = buildContentLines(
      [acpUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: big } })],
      { maxPayloadChars: 100 },
    );
    const note = lines.find((line) => line.role === "dim" && line.text.includes("truncated"));
    expect(note).toBeDefined();
    const total = lines
      .filter((line) => line.role === "agent")
      .map((line) => line.text)
      .join("").length;
    expect(total).toBeLessThanOrEqual(100);
  });

  it("renders steering events as user lines", () => {
    sequence = 0;
    const lines = buildContentLines([event("worker_steered", { text: "stop that" })]);
    expect(lines[0]?.text).toBe("steering sent: stop that");
    expect(lines[0]?.role).toBe("user");
  });
});

describe("format helpers", () => {
  it("formats elapsed time compactly", () => {
    const now = Date.parse("2026-12-02T00:10:00.000Z");
    expect(elapsedLabel("2026-12-02T00:09:30.000Z", now)).toBe("30s");
    expect(elapsedLabel("2026-12-02T00:07:00.000Z", now)).toBe("3m00s");
    expect(elapsedLabel("2026-12-01T22:00:00.000Z", now)).toBe("2h10m");
    expect(elapsedLabel("2026-11-30T00:00:00.000Z", now)).toBe("2d00h");
  });

  it("maps worker statuses to distinct glyphs", () => {
    expect(statusGlyph("running").glyph).toBe("●");
    expect(statusGlyph("waiting_permission").glyph).toBe("!");
    expect(statusGlyph("waiting_input").glyph).toBe("?");
    expect(statusGlyph("completed").glyph).toBe("✓");
    expect(statusGlyph("failed").glyph).toBe("✗");
    expect(statusGlyph("disconnected").glyph).toBe("⚡");
  });

  it("truncates plain text with ellipsis", () => {
    expect(truncatePlain("hello world", 8)).toBe("hello w…");
    expect(truncatePlain("hi", 8)).toBe("hi");
  });
});
