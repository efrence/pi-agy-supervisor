import {
  type Component,
  type Focusable,
  Input,
  type KeyId,
  type TUI,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { PendingWorkerRequest, WorkerEvent, WorkerRecord } from "../../vendor/core.mjs";
import { buildContentLines, type ContentLine, type ContentRole } from "./content.js";
import { elapsedLabel, statusGlyph } from "./format.js";

/** Structural subset of pi's keybinding manager the viewer relies on. */
export interface ViewerKeybindings {
  matches(data: string, keybinding: string): boolean;
}

export interface ViewerTheme {
  fg(token: string, text: string): string;
  bold(text: string): string;
}

export interface WorkerViewerActions {
  getWorker(): WorkerRecord | undefined;
  getEvents(limit?: number): WorkerEvent[];
  subscribe(listener: (event: WorkerEvent) => void): () => void;
  steer(text: string): Promise<void>;
  cancel(): Promise<void>;
  respondPermission(requestId: string, optionId: string): Promise<void>;
  cancelPermission(requestId: string): Promise<void>;
  respondElicitation(requestId: string, response: unknown): Promise<void>;
}

const VIEWPORT_HEIGHT_PCT = 70;
const MIN_VIEWPORT = 3;
const REDRAW_THROTTLE_MS = 150;

type ViewerMode =
  | { kind: "normal" }
  | { kind: "compose"; input: Input }
  | {
      kind: "respond";
      request: PendingWorkerRequest;
      fieldIndex: number;
      answers: Record<string, unknown>;
      input?: Input;
    };

interface ElicitationField {
  key: string;
  title: string;
  choices?: Array<{ value: string; label: string }>;
  required: boolean;
}

function parseElicitationFields(request: PendingWorkerRequest): ElicitationField[] {
  const details = request.details as {
    requestedSchema?: { properties?: Record<string, unknown>; required?: string[] };
  };
  const properties = details?.requestedSchema?.properties;
  if (!properties) return [];
  const required = new Set(details?.requestedSchema?.required ?? []);
  const fields: ElicitationField[] = [];
  for (const [key, value] of Object.entries(properties)) {
    const schema = value as {
      title?: string;
      type?: string;
      oneOf?: Array<{ const?: string; title?: string }>;
    };
    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      fields.push({
        key,
        title: schema.title ?? key,
        choices: schema.oneOf.map((choice) => ({
          value: String(choice.const ?? ""),
          label: choice.title ?? String(choice.const ?? ""),
        })),
        required: required.has(key),
      });
    } else {
      fields.push({
        key,
        title: schema.title ?? key,
        required: required.has(key),
      });
    }
  }
  return fields;
}

function roleColor(role: ContentRole): string {
  switch (role) {
    case "agent":
      return "text";
    case "user":
      return "accent";
    case "thought":
      return "dim";
    case "tool":
      return "accent";
    case "toolDone":
      return "success";
    case "toolFailed":
      return "error";
    case "error":
      return "error";
    case "request":
      return "warning";
    case "usage":
      return "dim";
    default:
      return "dim";
  }
}

export class WorkerViewer implements Component, Focusable {
  focused = false;
  private scrollOffset = 0;
  private autoScroll = true;
  private mode: ViewerMode = { kind: "normal" };
  private stopArmed = false;
  private closed = false;
  private readonly unsubscribe: () => void;
  private lastRedraw = 0;
  private redrawPending = false;
  private cachedWidth: number | undefined;
  private cachedSequence = -1;
  private cachedLines: string[] | undefined;
  private lastError: string | undefined;

  constructor(
    private readonly tui: TUI,
    private readonly theme: ViewerTheme,
    private readonly keybindings: ViewerKeybindings | undefined,
    private readonly actions: WorkerViewerActions,
    private readonly done: (result: undefined) => void,
  ) {
    this.unsubscribe = actions.subscribe(() => this.scheduleRedraw());
  }

  private scheduleRedraw(): void {
    this.cachedSequence = -1;
    const now = Date.now();
    if (now - this.lastRedraw >= REDRAW_THROTTLE_MS) {
      this.lastRedraw = now;
      if (!this.closed) this.tui.requestRender();
      return;
    }
    if (this.redrawPending) return;
    this.redrawPending = true;
    setTimeout(() => {
      this.redrawPending = false;
      this.lastRedraw = Date.now();
      if (!this.closed) this.tui.requestRender();
    }, REDRAW_THROTTLE_MS);
  }

  private key(data: string, id: string, fallback: KeyId): boolean {
    return this.keybindings ? this.keybindings.matches(data, id) : matchesKey(data, fallback);
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.cachedSequence = -1;
  }

  private latestSequence(): number {
    const worker = this.actions.getWorker();
    return worker?.eventSequence ?? 0;
  }

  /** Logical content lines wrapped for the width, cached by width+journal version. */
  private wrappedLines(width: number): string[] {
    const sequence = this.latestSequence();
    if (this.cachedLines && this.cachedWidth === width && this.cachedSequence === sequence) {
      return this.cachedLines;
    }
    const events = this.actions.getEvents(500);
    const logical = buildContentLines(events);
    const inner = Math.max(8, width - 4);
    const wrapped: string[] = [];
    for (const line of logical) {
      if (line.text.length === 0) {
        wrapped.push("");
        continue;
      }
      const segments = wrapTextWithAnsi(this.styleRole(line), inner);
      for (const segment of segments) wrapped.push(segment);
    }
    this.cachedWidth = width;
    this.cachedSequence = sequence;
    this.cachedLines = wrapped;
    return wrapped;
  }

  private styleRole(line: ContentLine): string {
    const color = roleColor(line.role);
    if (color === "text") return line.text;
    return this.theme.fg(color, line.text);
  }

  private chromeLines(): number {
    let lines = 6; // top border, header, separator, separator, footer, bottom border
    if (this.mode.kind === "compose") lines += 1;
    if (this.mode.kind === "respond") lines += this.respondLines();
    const worker = this.actions.getWorker();
    const open = worker?.pendingRequests.filter((request) => request.state === "open") ?? [];
    if (open.length > 0 && this.mode.kind !== "respond") lines += 1;
    if (this.lastError) lines += 1;
    return lines;
  }

  private viewportHeight(): number {
    const maxRows = Math.floor((this.tui.terminal.rows * VIEWPORT_HEIGHT_PCT) / 100);
    return Math.max(MIN_VIEWPORT, maxRows - this.chromeLines());
  }

  private respondLines(): number {
    if (this.mode.kind !== "respond") return 0;
    const request = this.mode.request;
    if (request.kind === "permission") {
      return 2 + (request.options?.length ?? 0);
    }
    const fields = parseElicitationFields(request);
    return 3 + Math.min(fields.length, 5);
  }

  private canSteer(worker: WorkerRecord | undefined): boolean {
    return (
      !!worker &&
      (worker.status === "running" ||
        worker.status === "waiting_permission" ||
        worker.status === "waiting_input")
    );
  }

  handleInput(data: string): void {
    if (this.closed) return;

    if (this.mode.kind === "compose") {
      this.mode.input.handleInput(data);
      this.tui.requestRender();
      return;
    }

    if (this.mode.kind === "respond") {
      this.handleRespondInput(data);
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "ctrl+c")) {
      this.close();
      return;
    }

    const worker = this.actions.getWorker();

    if ((matchesKey(data, "enter") || matchesKey(data, "s")) && this.canSteer(worker)) {
      this.stopArmed = false;
      const input = new Input({ prompt: "steer> " });
      input.onSubmit = (value) => {
        const text = value.trim();
        this.mode = { kind: "normal" };
        if (text) {
          this.actions.steer(text).catch((error: unknown) => {
            this.lastError = error instanceof Error ? error.message : String(error);
          });
        }
        this.tui.requestRender();
      };
      input.onEscape = () => {
        this.mode = { kind: "normal" };
        this.tui.requestRender();
      };
      this.mode = { kind: "compose", input };
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, "p")) {
      const open = worker?.pendingRequests.find((request) => request.state === "open");
      if (open) {
        this.stopArmed = false;
        this.mode = { kind: "respond", request: open, fieldIndex: 0, answers: {} };
        this.tui.requestRender();
      }
      return;
    }

    if (matchesKey(data, "x")) {
      if (worker && this.canSteer(worker)) {
        if (this.stopArmed) {
          this.stopArmed = false;
          this.actions.cancel().catch((error: unknown) => {
            this.lastError = error instanceof Error ? error.message : String(error);
          });
        } else {
          this.stopArmed = true;
        }
        this.tui.requestRender();
        return;
      }
    }
    if (this.stopArmed) this.stopArmed = false;

    const width = this.cachedWidth ?? 80;
    const totalLines = this.wrappedLines(width).length;
    const viewportHeight = this.viewportHeight();
    const maxScroll = Math.max(0, totalLines - viewportHeight);

    if (this.key(data, "tui.select.up", "up") || matchesKey(data, "k")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (this.key(data, "tui.select.down", "down") || matchesKey(data, "j")) {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + 1);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (this.key(data, "tui.select.pageUp", "pageUp") || matchesKey(data, "shift+up")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - viewportHeight);
      this.autoScroll = false;
    } else if (
      this.key(data, "tui.select.pageDown", "pageDown") ||
      matchesKey(data, "shift+down")
    ) {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + viewportHeight);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (matchesKey(data, "home") || matchesKey(data, "g")) {
      this.scrollOffset = 0;
      this.autoScroll = false;
    } else if (matchesKey(data, "end") || matchesKey(data, "shift+g")) {
      this.scrollOffset = maxScroll;
      this.autoScroll = true;
    } else {
      return;
    }
    this.tui.requestRender();
  }

  private handleRespondInput(data: string): void {
    if (this.mode.kind !== "respond") return;
    const mode = this.mode;

    if (matchesKey(data, "escape")) {
      this.mode = { kind: "normal" };
      return;
    }

    if (mode.input) {
      mode.input.handleInput(data);
      return;
    }

    const fail = (error: unknown) => {
      this.lastError = error instanceof Error ? error.message : String(error);
    };

    if (mode.request.kind === "permission") {
      const options = mode.request.options ?? [];
      const cancel = () => {
        this.actions.cancelPermission(mode.request.requestId).catch(fail);
        this.mode = { kind: "normal" };
      };
      if (matchesKey(data, "c")) {
        cancel();
        return;
      }
      const digit = data.length === 1 ? Number.parseInt(data, 10) : Number.NaN;
      if (!Number.isNaN(digit) && digit >= 1 && digit <= options.length) {
        const option = options[digit - 1];
        if (option) {
          this.actions.respondPermission(mode.request.requestId, option.optionId).catch(fail);
          this.mode = { kind: "normal" };
        }
        return;
      }
      if (matchesKey(data, "enter") && options.length === 1 && options[0]) {
        this.actions.respondPermission(mode.request.requestId, options[0].optionId).catch(fail);
        this.mode = { kind: "normal" };
      }
      return;
    }

    // Elicitation flow: iterate fields, then submit accept.
    if (matchesKey(data, "d")) {
      this.actions.respondElicitation(mode.request.requestId, { action: "decline" }).catch(fail);
      this.mode = { kind: "normal" };
      return;
    }
    if (matchesKey(data, "c")) {
      this.actions.respondElicitation(mode.request.requestId, { action: "cancel" }).catch(fail);
      this.mode = { kind: "normal" };
      return;
    }

    const fields = parseElicitationFields(mode.request);
    const field = fields[mode.fieldIndex];
    if (!field) {
      this.actions
        .respondElicitation(mode.request.requestId, { action: "accept", content: mode.answers })
        .catch(fail);
      this.mode = { kind: "normal" };
      return;
    }

    if (field.choices) {
      const digit = data.length === 1 ? Number.parseInt(data, 10) : Number.NaN;
      if (!Number.isNaN(digit) && digit >= 1 && digit <= field.choices.length) {
        const choice = field.choices[digit - 1];
        if (choice) {
          mode.answers[field.key] = choice.value;
          mode.fieldIndex += 1;
        }
        return;
      }
      if (matchesKey(data, "enter") && !field.required) {
        mode.fieldIndex += 1;
      }
      return;
    }

    // Free-form field: open the input composer.
    const input = new Input({ prompt: `${field.title}: ` });
    input.onSubmit = (value) => {
      const text = value.trim();
      if (text) mode.answers[field.key] = text;
      mode.input = undefined;
      mode.fieldIndex += 1;
      this.handleRespondInput("");
      this.tui.requestRender();
    };
    input.onEscape = () => {
      mode.input = undefined;
      mode.fieldIndex += 1;
      this.tui.requestRender();
    };
    mode.input = input;
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.done(undefined);
  }

  render(width: number): string[] {
    const theme = this.theme;
    if (width < 12) return [];
    const innerW = width - 4;
    this.cachedWidth = width;

    const pad = (s: string, len: number) => {
      const vis = visibleWidth(s);
      return s + " ".repeat(Math.max(0, len - vis));
    };
    const row = (content: string): string =>
      `${theme.fg("border", "│")} ${truncateToWidth(pad(content, innerW), innerW, "…", true)} ${theme.fg("border", "│")}`;
    const hrTop = theme.fg("border", `╭${"─".repeat(width - 2)}╮`);
    const hrBot = theme.fg("border", `╰${"─".repeat(width - 2)}╯`);
    const hrMid = row(theme.fg("dim", "─".repeat(innerW)));

    const worker = this.actions.getWorker();
    const lines: string[] = [hrTop];

    // Header
    const glyph = worker ? statusGlyph(worker.status) : { glyph: "?", tone: "dim" as const };
    const title = worker?.title ?? worker?.prompt.slice(0, 60) ?? "unknown worker";
    const elapsed = worker ? elapsedLabel(worker.createdAt) : "";
    const header = `${theme.fg(glyph.tone, glyph.glyph)} ${theme.bold(title)} ${theme.fg("dim", "·")} ${worker?.status ?? "unknown"} ${elapsed} ${theme.fg("dim", worker?.workerId ?? "")}`;
    lines.push(row(header));
    lines.push(hrMid);

    // Content viewport
    const content = this.wrappedLines(width);
    const viewportHeight = this.viewportHeight();
    const maxScroll = Math.max(0, content.length - viewportHeight);
    if (this.autoScroll) this.scrollOffset = maxScroll;
    const start = Math.min(this.scrollOffset, maxScroll);
    const visible = content.slice(start, start + viewportHeight);
    for (let index = 0; index < viewportHeight; index += 1) {
      lines.push(row(visible[index] ?? ""));
    }
    lines.push(hrMid);

    // Pending request banner or respond panel
    const open = worker?.pendingRequests.filter((request) => request.state === "open") ?? [];
    if (this.mode.kind === "respond") {
      for (const line of this.renderRespond(innerW)) lines.push(row(line));
    } else if (open.length > 0) {
      const first = open[0];
      lines.push(
        row(
          `${theme.fg("warning", `! ${open.length} pending request${open.length === 1 ? "" : "s"}`)} — ${first?.kind === "elicitation" ? "question" : "permission"}: ${first?.summary ?? ""} ${theme.fg("dim", "· p respond")}`,
        ),
      );
    }

    // Error line
    if (this.lastError) {
      lines.push(row(theme.fg("error", `error: ${this.lastError}`)));
    }

    // Composer or footer
    if (this.mode.kind === "compose") {
      this.mode.input.focused = this.focused;
      lines.push(row(this.mode.input.render(innerW)[0] ?? ""));
    }

    const hints: string[] = [];
    if (this.canSteer(worker)) hints.push("Enter steer");
    if (worker && this.canSteer(worker)) {
      hints.push(this.stopArmed ? theme.fg("error", "x again to CANCEL") : "x cancel");
    }
    if (open.length > 0) hints.push("p respond");
    hints.push("j/k scroll · g/G ends · q close");
    lines.push(row(theme.fg("dim", hints.join(" · "))));
    lines.push(hrBot);
    return lines;
  }

  private renderRespond(innerW: number): string[] {
    if (this.mode.kind !== "respond") return [];
    const theme = this.theme;
    const request = this.mode.request;
    const lines: string[] = [];
    if (request.kind === "permission") {
      lines.push(theme.fg("warning", `permission: ${request.summary}`));
      const options = request.options ?? [];
      options.forEach((option, index) => {
        lines.push(`  ${index + 1} ${option.name ?? option.optionId}`);
      });
      lines.push(theme.fg("dim", "press number to select · c cancel permission · Esc back"));
      return lines.map((line) => truncateToWidth(line, innerW, "…", true));
    }

    const fields = parseElicitationFields(request);
    const mode = this.mode;
    lines.push(theme.fg("warning", `question: ${request.summary}`));
    const field = fields[mode.fieldIndex];
    if (mode.input) {
      mode.input.focused = this.focused;
      lines.push(mode.input.render(innerW - 2)[0] ?? "");
    } else if (field) {
      lines.push(`  ${field.title}${field.required ? "" : " (optional)"}`);
      if (field.choices) {
        field.choices.forEach((choice, index) => {
          lines.push(`    ${index + 1} ${choice.label}`);
        });
        lines.push(
          theme.fg("dim", "press number to answer · Enter skip · d decline · c cancel · Esc back"),
        );
      }
    } else {
      lines.push(theme.fg("dim", "submitting…"));
    }
    if (!mode.input && !field?.choices) {
      lines.push(theme.fg("dim", "type answer + Enter · Esc skip field · d decline · c cancel"));
    }
    return lines.map((line) => truncateToWidth(line, innerW, "…", true));
  }
}

export function createWorkerViewer(options: {
  tui: TUI;
  theme: ViewerTheme;
  keybindings?: ViewerKeybindings;
  actions: WorkerViewerActions;
  done: (result: undefined) => void;
}): WorkerViewer {
  return new WorkerViewer(
    options.tui,
    options.theme,
    options.keybindings,
    options.actions,
    options.done,
  );
}
