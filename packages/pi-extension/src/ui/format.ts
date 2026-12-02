import type { WorkerStatus } from "../../vendor/core.mjs";

export function elapsedLabel(iso: string, now = Date.now()): string {
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "?";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
  const days = Math.floor(hours / 24);
  return `${days}d${String(hours % 24).padStart(2, "0")}h`;
}

export type StatusGlyph = {
  glyph: string;
  tone: "accent" | "success" | "error" | "warning" | "dim";
};

export function statusGlyph(status: WorkerStatus): StatusGlyph {
  switch (status) {
    case "running":
      return { glyph: "●", tone: "accent" };
    case "queued":
      return { glyph: "◌", tone: "dim" };
    case "starting":
      return { glyph: "◐", tone: "accent" };
    case "waiting_permission":
      return { glyph: "!", tone: "warning" };
    case "waiting_input":
      return { glyph: "?", tone: "warning" };
    case "completed":
      return { glyph: "✓", tone: "success" };
    case "failed":
      return { glyph: "✗", tone: "error" };
    case "cancelled":
      return { glyph: "⊘", tone: "dim" };
    case "disconnected":
      return { glyph: "⚡", tone: "error" };
    default:
      return { glyph: "○", tone: "dim" };
  }
}

export function truncatePlain(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…";
  return `${text.slice(0, maxChars - 1)}…`;
}

export function capPayload(text: string, maxChars: number): { text: string; elided: number } {
  if (text.length <= maxChars) return { text, elided: 0 };
  return { text: text.slice(0, maxChars), elided: text.length - maxChars };
}
