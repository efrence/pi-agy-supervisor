import type { WorkerEvent } from "../../vendor/core.mjs";
import { capPayload } from "./format.js";

export type ContentRole =
  | "agent"
  | "user"
  | "thought"
  | "tool"
  | "toolDone"
  | "toolFailed"
  | "system"
  | "error"
  | "request"
  | "usage"
  | "dim";

export interface ContentLine {
  text: string;
  role: ContentRole;
  sequence: number;
}

export interface BuildContentOptions {
  /** cap applied to one logical payload (message text, diff body, result body). default 8000 */
  maxPayloadChars?: number;
}

interface ToolState {
  toolCallId: string;
  title: string;
  kind?: string;
  name?: string;
  status?: string;
  sequence: number;
  content?: unknown;
  locations?: string[];
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function truncateMiddle(text: string, maxChars: number): { text: string; elided: number } {
  return capPayload(text, maxChars);
}

function pushCapped(
  lines: ContentLine[],
  text: string,
  role: ContentRole,
  sequence: number,
  maxChars: number,
): void {
  const { text: capped, elided } = truncateMiddle(text, maxChars);
  for (const line of capped.split("\n")) {
    lines.push({ text: line, role, sequence });
  }
  if (elided > 0) {
    lines.push({
      text: `… (truncated, ${elided} more characters)`,
      role: "dim",
      sequence,
    });
  }
}

function contentBlockText(content: unknown): string | undefined {
  const block = asObject(content);
  if (!block) return undefined;
  if (block.type === "text") return asString(block.text) ?? "";
  if (block.type === "image") return "[image]";
  if (block.type === "audio") return "[audio]";
  if (block.type === "resource") {
    const resource = asObject(block.resource);
    return `[resource ${asString(resource?.uri) ?? "unknown"}]`;
  }
  if (block.type === "resource_link") return `[resource ${asString(block.uri) ?? "unknown"}]`;
  return `[${asString(block.type) ?? "content"}]`;
}

function renderDiff(entry: Record<string, unknown>): string[] {
  const path = asString(entry.path) ?? "unknown path";
  const newText = asString(entry.newText);
  const oldText = asString(entry.oldText);
  const lines: string[] = [];
  if (oldText !== undefined && newText !== undefined) {
    lines.push(`~ ${path}`);
  } else if (newText !== undefined) {
    lines.push(`+ ${path} (new)`);
  } else {
    lines.push(`~ ${path}`);
  }
  return lines;
}

function renderToolContent(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const lines: string[] = [];
  for (const entry of content) {
    const item = asObject(entry);
    if (!item) continue;
    if (item.type === "diff") {
      lines.push(...renderDiff(item));
    } else if (item.type === "content") {
      const nested = asObject(item.content);
      const text = nested ? contentBlockText(nested) : undefined;
      if (text) {
        const { text: capped, elided } = capPayload(text, 4000);
        lines.push(...capped.split("\n").slice(0, 12));
        if (elided > 0) lines.push(`… (truncated, ${elided} more characters)`);
      }
    } else if (item.type === "terminal") {
      lines.push(`[terminal ${asString(item.terminalId) ?? ""}]`.trim());
    }
  }
  return lines;
}

/**
 * Convert journal events for one worker into logical viewer lines.
 *
 * Logical lines are width-independent; wrapping happens at render time. The
 * builder reprocesses the whole bounded event list on each invalidation, so
 * in-progress tool blocks reflect their latest status in place rather than
 * relying on append-only closing entries.
 */
export function buildContentLines(
  events: WorkerEvent[],
  options: BuildContentOptions = {},
): ContentLine[] {
  const maxChars = options.maxPayloadChars ?? 8000;
  const lines: ContentLine[] = [];

  let messageBuffer = "";
  let messageRole: ContentRole | undefined;
  let messageSequence = 0;
  let messageId: string | undefined;

  const flushMessage = () => {
    if (!messageRole) return;
    pushCapped(lines, messageBuffer.replace(/\n+$/, ""), messageRole, messageSequence, maxChars);
    messageBuffer = "";
    messageRole = undefined;
    messageId = undefined;
  };

  // Pass 1: fold tool_call_update events into their originating tool block so
  // each tool renders once, in chronological position, with its latest status.
  const toolStates = new Map<string, ToolState>();
  for (const event of events) {
    if (event.type !== "acp_update") continue;
    const data = asObject(event.data);
    const update = asObject(data?.update);
    const kind = asString(update?.sessionUpdate);
    if (kind === "tool_call") {
      const toolCallId = asString(update?.toolCallId) ?? `unknown-${event.sequence}`;
      const locations = Array.isArray(update?.locations)
        ? update.locations
            .map((entry) => asString(asObject(entry)?.path))
            .filter((entry): entry is string => Boolean(entry))
        : undefined;
      toolStates.set(toolCallId, {
        toolCallId,
        title: asString(update?.title) ?? "",
        kind: asString(update?.kind),
        name: asString(asObject(update?.rawInput)?.name) ?? asString(update?.name),
        status: asString(update?.status) ?? "pending",
        sequence: event.sequence,
        content: update?.content,
        locations,
      });
    } else if (kind === "tool_call_update") {
      const toolCallId = asString(update?.toolCallId);
      if (!toolCallId) continue;
      const existing = toolStates.get(toolCallId);
      if (existing) {
        const status = asString(update?.status);
        if (status) existing.status = status;
        if (update?.content) existing.content = update.content;
        const title = asString(update?.title);
        if (title) existing.title = title;
      } else {
        toolStates.set(toolCallId, {
          toolCallId,
          title: asString(update?.title) ?? "",
          status: asString(update?.status),
          sequence: event.sequence,
          content: update?.content,
        });
      }
    }
  }

  const flushTool = (tool: ToolState) => {
    const glyph =
      tool.status === "completed"
        ? "✓"
        : tool.status === "failed"
          ? "✗"
          : tool.status === "in_progress"
            ? "◐"
            : "◌";
    const role: ContentRole =
      tool.status === "completed" ? "toolDone" : tool.status === "failed" ? "toolFailed" : "tool";
    const header = `${glyph} ${tool.kind ? `${tool.kind}: ` : ""}${tool.title || tool.name || tool.toolCallId}`;
    lines.push({ text: header, role, sequence: tool.sequence });
    if (tool.content) {
      for (const line of renderToolContent(tool.content)) {
        lines.push({ text: `  ${line}`, role: "dim", sequence: tool.sequence });
      }
    }
    if (tool.locations?.length) {
      for (const location of tool.locations.slice(0, 5)) {
        lines.push({ text: `  → ${location}`, role: "dim", sequence: tool.sequence });
      }
    }
  };

  for (const event of events) {
    const data = asObject(event.data);

    if (event.type === "acp_update") {
      const update = asObject(data?.update);
      const kind = asString(update?.sessionUpdate);

      if (
        kind === "agent_message_chunk" ||
        kind === "user_message_chunk" ||
        kind === "agent_thought_chunk"
      ) {
        const chunkMessageId = asString(update?.messageId) ?? undefined;
        const role: ContentRole =
          kind === "agent_message_chunk"
            ? "agent"
            : kind === "user_message_chunk"
              ? "user"
              : "thought";
        const text = contentBlockText(update?.content) ?? "";
        const sameMessage =
          messageRole === role &&
          (chunkMessageId === undefined || messageId === undefined || chunkMessageId === messageId);
        if (!sameMessage) flushMessage();
        if (!messageRole) {
          messageRole = role;
          messageSequence = event.sequence;
          messageId = chunkMessageId;
        }
        messageBuffer = `${messageBuffer}${text}`;
        continue;
      }

      flushMessage();

      if (kind === "tool_call") {
        const toolCallId = asString(update?.toolCallId) ?? `unknown-${event.sequence}`;
        const tool = toolStates.get(toolCallId);
        if (tool) flushTool(tool);
        continue;
      }

      if (kind === "tool_call_update") {
        continue;
      }

      if (kind === "plan") {
        const entries = Array.isArray(update?.entries) ? update.entries : [];
        lines.push({ text: "plan:", role: "system", sequence: event.sequence });
        for (const entry of entries.slice(0, 12)) {
          const item = asObject(entry);
          lines.push({
            text: `  [${asString(item?.status) ?? "?"}] ${asString(item?.content) ?? ""}`,
            role: "dim",
            sequence: event.sequence,
          });
        }
        continue;
      }

      if (kind === "usage_update") {
        // ACP UsageUpdate carries context occupancy (used/size) and optional
        // cumulative cost, not per-turn input/output token counts.
        const used = typeof update?.used === "number" ? update.used : undefined;
        const size = typeof update?.size === "number" ? update.size : undefined;
        const cost = asObject(update?.cost);
        const parts = [
          used !== undefined && size !== undefined
            ? `context ${used}/${size} tokens`
            : used !== undefined
              ? `context ${used} tokens`
              : undefined,
          cost && typeof cost.amount === "number"
            ? `cost ${cost.amount} ${asString(cost.currency) ?? ""}`.trim()
            : undefined,
        ]
          .filter(Boolean)
          .join(" · ");
        if (parts) lines.push({ text: `usage: ${parts}`, role: "usage", sequence: event.sequence });
        continue;
      }

      if (
        kind === "config_option_update" ||
        kind === "available_commands_update" ||
        kind === "session_info_update"
      ) {
        continue;
      }

      if (kind === "notice") {
        const notice = asString(update?.message) ?? asString(update?.title);
        if (notice)
          lines.push({ text: `notice: ${notice}`, role: "system", sequence: event.sequence });
        continue;
      }

      continue;
    }

    flushMessage();

    switch (event.type) {
      case "worker_registered":
        lines.push({ text: "worker registered", role: "system", sequence: event.sequence });
        break;
      case "worker_status_changed": {
        const to = asString(data?.to) ?? "unknown";
        const reason = asString(data?.reason);
        lines.push({
          text: `status → ${to}${reason ? ` (${reason})` : ""}`,
          role: "system",
          sequence: event.sequence,
        });
        break;
      }
      case "acp_session_started":
        lines.push({ text: "ACP session started", role: "system", sequence: event.sequence });
        break;
      case "acp_prompt_finished": {
        const response = asObject(data?.response);
        lines.push({
          text: `prompt finished (stopReason=${asString(response?.stopReason) ?? "unknown"})`,
          role: "system",
          sequence: event.sequence,
        });
        break;
      }
      case "acp_request_opened": {
        const request = asObject(data?.request);
        const kindLabel = asString(request?.kind) === "elicitation" ? "question" : "permission";
        lines.push({
          text: `⚠ ${kindLabel} requested: ${asString(request?.summary) ?? ""}`,
          role: "request",
          sequence: event.sequence,
        });
        break;
      }
      case "acp_request_closed": {
        const state = asString(data?.state) ?? "closed";
        lines.push({
          text: `request ${asString(data?.requestId) ?? ""} ${state}`,
          role: "dim",
          sequence: event.sequence,
        });
        break;
      }
      case "worker_steered": {
        lines.push({
          text: `steering sent: ${asString(data?.text) ?? ""}`,
          role: "user",
          sequence: event.sequence,
        });
        break;
      }
      case "worker_steer_failed":
        lines.push({ text: "steering failed", role: "error", sequence: event.sequence });
        break;
      case "worker_cancel_sent":
        lines.push({ text: "cancellation sent", role: "system", sequence: event.sequence });
        break;
      case "worker_completed":
        lines.push({ text: "✓ worker completed", role: "system", sequence: event.sequence });
        break;
      case "worker_failed": {
        const error = asObject(data?.error);
        lines.push({
          text: `✗ worker failed: ${asString(error?.message) ?? "unknown error"}`,
          role: "error",
          sequence: event.sequence,
        });
        break;
      }
      case "worker_cancelled":
        lines.push({ text: "⊘ worker cancelled", role: "system", sequence: event.sequence });
        break;
      case "worker_disconnected":
        lines.push({
          text: `⚡ disconnected: ${asString(data?.reason) ?? "runtime lost"}`,
          role: "error",
          sequence: event.sequence,
        });
        break;
      case "worker_reconciled":
        lines.push({
          text: "reconciled after restart; live state unknown",
          role: "dim",
          sequence: event.sequence,
        });
        break;
      case "worker_runtime_closed":
        lines.push({ text: "runtime closed", role: "dim", sequence: event.sequence });
        break;
      default:
        break;
    }
  }

  flushMessage();

  return lines;
}
