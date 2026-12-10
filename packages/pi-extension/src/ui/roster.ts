import {
  type Component,
  type KeyId,
  type TUI,
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { type WorkerManager, type WorkerRecord, activeWorkerStatuses } from "../../vendor/core.mjs";
import { elapsedLabel, statusGlyph, truncatePlain } from "./format.js";
import type { ViewerKeybindings, ViewerTheme } from "./worker-viewer.js";

const WIDGET_ID = "pi-agy-workers";
const MAX_WIDGET_ROWS = 5;
const REFRESH_THROTTLE_MS = 500;
const TICK_MS = 15_000;

export interface RosterWidgetOptions {
  manager: WorkerManager;
  setWidget: (id: string, lines: string[] | undefined) => void;
  /** "auto" shows when active workers exist; "always" pins it; "never" hides it. */
  mode?: () => "auto" | "always" | "never";
  /** Current pi session id — terminal workers from other sessions are hidden. */
  sessionId?: () => string | undefined;
}

const terminalStatuses: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** Roster visibility rule: workers that may still represent live or anomalous
 * processes (active states plus disconnected) are always shown — they are
 * actionable regardless of which session spawned them. Terminal workers are
 * historical noise once their supervising session ends, so they are shown
 * only while their own pi session is the current one. With no session context
 * (tests, scripts) nothing is filtered out. */
export function rosterVisibleWorkers(
  workers: WorkerRecord[],
  currentSessionId?: string,
): WorkerRecord[] {
  if (!currentSessionId) return workers;
  return workers.filter(
    (worker) => !terminalStatuses.has(worker.status) || worker.piSessionId === currentSessionId,
  );
}

export function rosterLines(manager: WorkerManager, width = 72, sessionId?: string): string[] {
  const workers = rosterVisibleWorkers(manager.listWorkers(), sessionId);
  const active = workers.filter((worker) => activeWorkerStatuses.has(worker.status));
  const now = Date.now();
  const rows: string[] = [];
  const openRequests = workers.reduce(
    (count, worker) =>
      count + worker.pendingRequests.filter((request) => request.state === "open").length,
    0,
  );
  rows.push(
    truncatePlain(
      `agy workers: ${active.length} active · ${workers.length} total${openRequests > 0 ? ` · !${openRequests} pending` : ""} · /agy-workers`,
      width,
    ),
  );
  const shown = workers.slice(-MAX_WIDGET_ROWS);
  for (const worker of shown) {
    const glyph = statusGlyph(worker.status);
    const label = truncatePlain(worker.title ?? worker.prompt.replaceAll("\n", " "), 34);
    rows.push(
      truncatePlain(
        `${glyph.glyph} ${label} · ${worker.status} ${elapsedLabel(worker.lastActivityAt, now)}`,
        width,
      ),
    );
  }
  if (workers.length > shown.length) {
    rows.push(`… ${workers.length - shown.length} more`);
  }
  return rows;
}

/**
 * Keeps the persistent roster widget in sync with worker state. Refreshes are
 * event-driven with a slow tick so elapsed times do not go stale; throttled so
 * streaming bursts do not redraw constantly.
 */
export class RosterWidget {
  private readonly unsubscribe: () => void;
  private readonly tick: ReturnType<typeof setInterval>;
  private lastRefresh = 0;
  private pending = false;
  private visible = false;

  constructor(private readonly options: RosterWidgetOptions) {
    this.unsubscribe = options.manager.onEvent(() => this.refresh());
    this.tick = setInterval(() => this.refresh(), TICK_MS);
    this.tick.unref?.();
    this.refresh();
  }

  refresh(): void {
    const now = Date.now();
    if (now - this.lastRefresh < REFRESH_THROTTLE_MS) {
      if (this.pending) return;
      this.pending = true;
      setTimeout(() => {
        this.pending = false;
        this.refreshNow();
      }, REFRESH_THROTTLE_MS);
      return;
    }
    this.refreshNow();
  }

  private refreshNow(): void {
    this.lastRefresh = Date.now();
    const mode = this.options.mode?.() ?? "auto";
    if (mode === "never") {
      this.hide();
      return;
    }
    const workers = this.options.manager.listWorkers();
    const active = workers.filter((worker) => activeWorkerStatuses.has(worker.status));
    if (mode === "auto" && active.length === 0 && workers.length === 0) {
      this.hide();
      return;
    }
    this.visible = true;
    this.options.setWidget(
      WIDGET_ID,
      rosterLines(this.options.manager, 72, this.options.sessionId?.()),
    );
  }

  private hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.options.setWidget(WIDGET_ID, undefined);
  }

  dispose(): void {
    clearInterval(this.tick);
    this.unsubscribe();
    this.hide();
  }
}

export type RosterPick =
  | { action: "view"; workerId: string }
  | { action: "cancel"; workerId: string }
  | { action: "close" };

/** Interactive worker picker used by the /agy-workers command. */
export class RosterOverlay implements Component {
  private selectedIndex = 0;
  private closed = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly tui: TUI,
    private readonly theme: ViewerTheme,
    private readonly keybindings: ViewerKeybindings | undefined,
    private readonly manager: WorkerManager,
    private readonly done: (result: RosterPick | undefined) => void,
    private readonly sessionId?: () => string | undefined,
    /** Overlay header. `/agy-workers` keeps "Antigravity workers"; the generic
     * `/workers` alias shows "Workers" to avoid claiming a backend name. */
    private readonly title: string = "Antigravity workers",
  ) {
    this.unsubscribe = manager.onEvent(() => {
      if (!this.closed) this.tui.requestRender();
    });
  }

  private key(data: string, id: string, fallback: KeyId): boolean {
    return this.keybindings ? this.keybindings.matches(data, id) : matchesKey(data, fallback);
  }

  private workers(): WorkerRecord[] {
    return rosterVisibleWorkers(this.manager.listWorkers(), this.sessionId?.());
  }

  invalidate(): void {}

  handleInput(data: string): void {
    if (this.closed) return;
    const workers = this.workers();

    if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "ctrl+c")) {
      this.close({ action: "close" });
      return;
    }
    if (workers.length === 0) return;

    if (this.key(data, "tui.select.up", "up") || matchesKey(data, "k")) {
      this.selectedIndex = (this.selectedIndex - 1 + workers.length) % workers.length;
    } else if (this.key(data, "tui.select.down", "down") || matchesKey(data, "j")) {
      this.selectedIndex = (this.selectedIndex + 1) % workers.length;
    } else if (matchesKey(data, "enter")) {
      const worker = workers[this.selectedIndex];
      if (worker) this.close({ action: "view", workerId: worker.workerId });
      return;
    } else {
      return;
    }
    this.tui.requestRender();
  }

  private close(result: RosterPick): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.done(result);
  }

  render(width: number): string[] {
    const theme = this.theme;
    if (width < 12) return [];
    const innerW = width - 4;
    const pad = (s: string, len: number) => s + " ".repeat(Math.max(0, len - visibleWidth(s)));
    const row = (content: string): string =>
      `${theme.fg("border", "│")} ${truncateToWidth(pad(content, innerW), innerW, "…", true)} ${theme.fg("border", "│")}`;
    const hrTop = theme.fg("border", `╭${"─".repeat(width - 2)}╮`);
    const hrBot = theme.fg("border", `╰${"─".repeat(width - 2)}╯`);
    const hrMid = row(theme.fg("dim", "─".repeat(innerW)));

    const workers = this.workers();
    const lines: string[] = [hrTop, row(theme.bold(this.title)), hrMid];
    if (workers.length === 0) {
      lines.push(row(theme.fg("dim", "no workers recorded")));
    }
    const now = Date.now();
    const maxRows = Math.max(3, Math.floor((this.tui.terminal.rows * 60) / 100) - 7);
    const start = Math.max(
      0,
      Math.min(this.selectedIndex - Math.floor(maxRows / 2), workers.length - maxRows),
    );
    const visible = workers.slice(start, start + maxRows);
    visible.forEach((worker, index) => {
      const selected = start + index === this.selectedIndex;
      const glyph = statusGlyph(worker.status);
      const label = truncatePlain(worker.title ?? worker.prompt.replaceAll("\n", " "), 34);
      const open = worker.pendingRequests.filter((request) => request.state === "open").length;
      const marker = open > 0 ? ` !${open}` : "";
      const text = `${selected ? "›" : " "} ${glyph.glyph} ${label} ${theme.fg("dim", "·")} ${worker.status}${marker} ${theme.fg("dim", elapsedLabel(worker.lastActivityAt, now))}`;
      lines.push(row(selected ? theme.fg("accent", text) : text));
    });
    if (workers.length > visible.length) {
      lines.push(row(theme.fg("dim", `… ${workers.length - visible.length} more (j/k scroll)`)));
    }
    lines.push(hrMid);
    lines.push(row(theme.fg("dim", "Enter open · j/k move · q close")));
    lines.push(hrBot);
    return lines;
  }
}
