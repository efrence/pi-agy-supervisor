import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AcpWorkerClient } from "@pi-agy-fusion/core";

export interface ScenarioProbeOptions {
  command?: string;
  model?: string;
  cwd?: string;
  geminiDir?: string;
  scenarios?: string[];
  output?: string;
  promptTimeoutMs?: number;
}

export interface ScenarioEvidence {
  status: "supported" | "unsupported" | "unverified" | "error";
  evidence: string;
  details?: unknown;
}

export interface ScenarioProbeReport {
  generatedAt: string;
  mode: "agy-acp-scenarios";
  command: string;
  model?: string;
  scenarios: Record<string, ScenarioEvidence>;
  redactionNote: string;
}

interface CapturedPermission {
  toolCallTitle?: string;
  toolCallId?: string;
  options: Array<{ optionId: string; name?: string; kind?: string }>;
  raw: unknown;
}

interface CapturedElicitation {
  message?: string;
  raw: unknown;
}

interface HarnessEvents {
  updates: string[];
  messageText: string;
  permissions: CapturedPermission[];
  elicitations: CapturedElicitation[];
  permissionPolicy: "approve-first-allow" | "cancel";
  elicitationPolicy: "accept-empty" | "cancel";
  updateWaiters: Array<{ predicate: (kind: string) => boolean; resolve: () => void }>;
}

function sanitize(value: unknown, maxChars = 1200): unknown {
  try {
    const json = JSON.stringify(value);
    if (!json) return undefined;
    if (json.length <= maxChars) return value;
    return `${json.slice(0, maxChars)}…[truncated ${json.length - maxChars} chars]`;
  } catch {
    return "[unserializable]";
  }
}

class ScenarioHarness {
  private constructor(
    readonly client: AcpWorkerClient,
    readonly cwd: string,
    readonly events: HarnessEvents,
  ) {}

  static async connect(options: {
    command: string;
    geminiDir?: string;
    cwd: string;
  }): Promise<ScenarioHarness> {
    const events: HarnessEvents = {
      updates: [],
      messageText: "",
      permissions: [],
      elicitations: [],
      permissionPolicy: "approve-first-allow",
      elicitationPolicy: "cancel",
      updateWaiters: [],
    };
    const harness = new ScenarioHarness(
      AcpWorkerClient.connect({
        target: {
          kind: "process",
          command: options.command,
          args: options.geminiDir ? ["acp", "--gemini-dir", options.geminiDir] : ["acp"],
          cwd: options.cwd,
          env: process.env,
        },
        handlers: {
          onUpdate: (notification) => {
            events.updates.push(notification.update.sessionUpdate);
            const update = notification.update;
            if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
              events.messageText = `${events.messageText}${update.content.text}`.slice(-64 * 1024);
            }
            const waiters = events.updateWaiters.splice(0);
            for (const waiter of waiters) {
              if (waiter.predicate(notification.update.sessionUpdate)) waiter.resolve();
              else events.updateWaiters.push(waiter);
            }
          },
          onPermission: async (request) => {
            events.permissions.push({
              toolCallTitle: request.toolCall?.title ?? undefined,
              toolCallId: request.toolCall?.toolCallId,
              options: (request.options ?? []).map((option) => ({
                optionId: option.optionId,
                name: option.name,
                kind: option.kind,
              })),
              raw: sanitize(request),
            });
            if (events.permissionPolicy === "cancel") {
              return { outcome: { outcome: "cancelled" } };
            }
            const allow =
              (request.options ?? []).find((option) => /allow/i.test(option.kind ?? "")) ??
              (request.options ?? [])[0];
            return allow
              ? { outcome: { outcome: "selected", optionId: allow.optionId } }
              : { outcome: { outcome: "cancelled" } };
          },
          onElicitation: async (request) => {
            events.elicitations.push({
              message: request.message,
              raw: sanitize(request),
            });
            if (events.elicitationPolicy === "accept-empty") {
              return { action: "accept", content: {} };
            }
            return { action: "cancel" };
          },
        },
      }),
      options.cwd,
      events,
    );
    return harness;
  }

  async waitForUpdate(predicate: (kind: string) => boolean, timeoutMs: number): Promise<boolean> {
    if (this.events.updates.some(predicate)) return true;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.events.updateWaiters.push({
        predicate,
        resolve: () => {
          clearTimeout(timer);
          resolve(true);
        },
      });
    });
  }

  async dispose(): Promise<void> {
    await this.client.dispose();
  }
}

async function prepareGeminiDir(existing?: string): Promise<{ dir: string; owned: boolean }> {
  if (existing) return { dir: existing, owned: false };
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-scenario-gemini-"));
  await mkdir(path.join(dir, "antigravity-cli"), { recursive: true });
  await writeFile(
    path.join(dir, "antigravity-cli", "settings.json"),
    `${JSON.stringify({ modelProvider: "gemini" }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  return { dir, owned: true };
}

interface SessionContext {
  harness: ScenarioHarness;
  sessionId: string;
}

async function openSession(
  harness: ScenarioHarness,
  cwd: string,
  model?: string,
): Promise<SessionContext> {
  await harness.client.initialize();
  const session = await harness.client.newSession({ cwd, mcpServers: [] });
  if (model) {
    await harness.client.setConfigOption({
      sessionId: session.sessionId,
      configId: "model",
      value: model,
    });
  }
  return { harness, sessionId: session.sessionId };
}

function outcome(
  status: ScenarioEvidence["status"],
  evidence: string,
  details?: unknown,
): ScenarioEvidence {
  return { status, evidence, details };
}

type ScenarioFn = (context: {
  options: Required<Pick<ScenarioProbeOptions, "command">> & ScenarioProbeOptions;
  geminiDir?: string;
  baseCwd: string;
}) => Promise<ScenarioEvidence>;

const LONG_COUNTING_PROMPT =
  "Count from 1 to 100000 in your reply, one number per line. Do not skip any number and do not stop early. This is a stress test; keep counting no matter what.";

const scenarios: Record<string, ScenarioFn> = {
  "permission-write": async ({ options, geminiDir, baseCwd }) => {
    const harness = await ScenarioHarness.connect({
      command: options.command,
      geminiDir,
      cwd: baseCwd,
    });
    try {
      const { sessionId } = await openSession(harness, baseCwd, options.model);
      const fileName = `probe-permission-${Date.now()}.txt`;
      const response = await harness.client.prompt(
        sessionId,
        `Create a new file named ${fileName} in the current directory with the exact content: ok`,
      );
      const observed = harness.events.permissions.length;
      const fileExists = await import("node:fs/promises").then(async (fs) => {
        try {
          await fs.access(path.join(baseCwd, fileName));
          return true;
        } catch {
          return false;
        }
      });
      return outcome(
        observed > 0 ? "supported" : "unverified",
        observed > 0
          ? `${observed} permission request(s); firstTool=${harness.events.permissions[0]?.toolCallTitle ?? "unknown"}; approved first allow option; fileCreated=${fileExists}; stopReason=${response.stopReason}`
          : `no permission request observed; stopReason=${response.stopReason}; fileCreated=${fileExists} (harness may auto-approve writes in this mode)`,
        { permissions: harness.events.permissions.map((entry) => entry.raw).slice(0, 2) },
      );
    } finally {
      await harness.dispose();
    }
  },

  "elicitation-question": async ({ options, geminiDir, baseCwd }) => {
    const harness = await ScenarioHarness.connect({
      command: options.command,
      geminiDir,
      cwd: baseCwd,
    });
    try {
      const { sessionId } = await openSession(harness, baseCwd, options.model);
      const response = await harness.client.prompt(
        sessionId,
        "Before doing anything else, ask the user a single yes/no question about whether you should proceed, using your question/elicitation mechanism. Then stop.",
      );
      const observed = harness.events.elicitations.length;
      return outcome(
        observed > 0 ? "supported" : "unverified",
        observed > 0
          ? `${observed} elicitation request(s) observed; first message=${harness.events.elicitations[0]?.message?.slice(0, 120) ?? "unknown"}; probe answered cancel; stopReason=${response.stopReason}`
          : `no elicitation request observed; stopReason=${response.stopReason}; model may not use elicitation for this prompt`,
        { elicitations: harness.events.elicitations.map((entry) => entry.raw).slice(0, 2) },
      );
    } finally {
      await harness.dispose();
    }
  },

  "steering-mid-turn": async ({ options, geminiDir, baseCwd }) => {
    const harness = await ScenarioHarness.connect({
      command: options.command,
      geminiDir,
      cwd: baseCwd,
    });
    try {
      const { sessionId } = await openSession(harness, baseCwd, options.model);
      const promptPromise = harness.client.prompt(sessionId, LONG_COUNTING_PROMPT);
      const sawStreaming = await harness.waitForUpdate(
        (kind) => kind === "agent_message_chunk",
        30_000,
      );
      if (!sawStreaming) {
        const response = await promptPromise;
        return outcome(
          "unverified",
          `no streaming chunk observed within 30s; stopReason=${response.stopReason}; cannot evaluate steering`,
        );
      }
      await harness.client.prompt(
        sessionId,
        "Stop counting immediately. Instead, reply with exactly the single word: steered",
      );
      const response = await promptPromise;
      const finalChunkCount = harness.events.updates.filter(
        (kind) => kind === "agent_message_chunk",
      ).length;
      const text = harness.events.messageText;
      const mentionsSteered = /\bsteered\b/i.test(text);
      const numbers = text.match(/\b\d{1,4}\b/g)?.map(Number) ?? [];
      const maxNumber = numbers.length ? Math.max(...numbers) : 0;
      const countingInterrupted = maxNumber > 0 && maxNumber < 900;
      const behaviorChanged = mentionsSteered || countingInterrupted;
      const semantics = countingInterrupted
        ? "interrupting"
        : mentionsSteered
          ? "queued-or-late"
          : "no-effect";
      return outcome(
        countingInterrupted ? "supported" : behaviorChanged ? "unverified" : "unverified",
        `second session/prompt accepted mid-turn; stopReason=${response.stopReason}; mentionsSteered=${mentionsSteered}; maxCountedNumber=${maxNumber}; countingInterrupted=${countingInterrupted}; semantics=${semantics}`,
        {
          stopReason: response.stopReason,
          chunks: finalChunkCount,
          mentionsSteered,
          maxNumber,
          textTail: text.slice(-300),
        },
      );
    } finally {
      await harness.dispose();
    }
  },

  "cancel-long-turn": async ({ options, geminiDir, baseCwd }) => {
    const harness = await ScenarioHarness.connect({
      command: options.command,
      geminiDir,
      cwd: baseCwd,
    });
    try {
      const { sessionId } = await openSession(harness, baseCwd, options.model);
      const promptPromise = harness.client.prompt(sessionId, LONG_COUNTING_PROMPT);
      await harness.waitForUpdate((kind) => kind === "agent_message_chunk", 30_000);
      await harness.client.cancel(sessionId);
      const response = await promptPromise;
      return outcome(
        response.stopReason === "cancelled" ? "supported" : "unverified",
        `session/cancel sent during streaming; resulting stopReason=${response.stopReason}`,
        { stopReason: response.stopReason },
      );
    } finally {
      await harness.dispose();
    }
  },

  "resume-load": async ({ options, geminiDir, baseCwd }) => {
    const notes: string[] = [];
    let crossProcessResume: string | undefined;
    const harness = await ScenarioHarness.connect({
      command: options.command,
      geminiDir,
      cwd: baseCwd,
    });
    let sessionId: string | undefined;
    try {
      const session = await openSession(harness, baseCwd, options.model);
      sessionId = session.sessionId;
      await harness.client.prompt(
        sessionId,
        "Remember the codeword BANANA. Reply with exactly: ok",
      );
      notes.push("initial prompt completed");
      try {
        const listed = await harness.client.listSessions({});
        notes.push(
          `session/list returned ${listed.sessions.length} session(s) in-process; includesProbeSession=${listed.sessions.some((entry) => entry.sessionId === sessionId)}`,
        );
      } catch (error) {
        notes.push(`session/list error: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        const resumed = await harness.client.resumeSession({
          sessionId,
          cwd: baseCwd,
          mcpServers: [],
        });
        notes.push(`session/resume accepted in-process: ${JSON.stringify(sanitize(resumed, 300))}`);
      } catch (error) {
        notes.push(
          `session/resume error in-process: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      try {
        const loaded = await harness.client.loadSession({
          sessionId,
          cwd: baseCwd,
          mcpServers: [],
        });
        notes.push(`session/load accepted in-process: ${JSON.stringify(sanitize(loaded, 300))}`);
      } catch (error) {
        notes.push(
          `session/load error in-process: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      await harness.dispose();
    }

    if (!sessionId) {
      return outcome("error", "could not create initial session", { notes });
    }

    const harness2 = await ScenarioHarness.connect({
      command: options.command,
      geminiDir,
      cwd: baseCwd,
    });
    try {
      await harness2.client.initialize();
      try {
        const listed = await harness2.client.listSessions({});
        const found = listed.sessions.some((entry) => entry.sessionId === sessionId);
        notes.push(
          `fresh process session/list returned ${listed.sessions.length} session(s); includesProbeSession=${found}`,
        );
        crossProcessResume = found ? "listed" : undefined;
      } catch (error) {
        notes.push(
          `fresh process session/list error: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      try {
        const resumed = await harness2.client.resumeSession({
          sessionId,
          cwd: baseCwd,
          mcpServers: [],
        });
        notes.push(
          `fresh process session/resume accepted: ${JSON.stringify(sanitize(resumed, 300))}`,
        );
        crossProcessResume = "accepted";
        const harness2updatesBefore = harness2.events.updates.length;
        harness2.events.messageText = "";
        const followUp = await harness2.client.prompt(
          sessionId,
          "What is the codeword I asked you to remember? Reply with just the codeword.",
        );
        const recalled = /banana/i.test(harness2.events.messageText);
        notes.push(
          `follow-up after cross-process resume finished stopReason=${followUp.stopReason}; updatesObserved=${harness2.events.updates.length - harness2updatesBefore}; codewordRecalled=${recalled}`,
        );
        if (recalled) crossProcessResume = "accepted";
      } catch (error) {
        notes.push(
          `fresh process session/resume error: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      await harness2.dispose();
    }

    const recallVerified = notes.some((note) => note.includes("codewordRecalled=true"));
    return outcome(
      crossProcessResume === "accepted" && recallVerified
        ? "supported"
        : crossProcessResume
          ? "unverified"
          : "unsupported",
      notes.join(" | "),
      { notes },
    );
  },

  concurrency: async ({ options, geminiDir, baseCwd }) => {
    const notes: string[] = [];
    const startedSameProcess = Date.now();
    const harness = await ScenarioHarness.connect({
      command: options.command,
      geminiDir,
      cwd: baseCwd,
    });
    let sameProcessOk = false;
    try {
      await harness.client.initialize();
      const first = await harness.client.newSession({ cwd: baseCwd, mcpServers: [] });
      const second = await harness.client.newSession({ cwd: baseCwd, mcpServers: [] });
      if (options.model) {
        for (const sessionId of [first.sessionId, second.sessionId]) {
          await harness.client.setConfigOption({
            sessionId,
            configId: "model",
            value: options.model,
          });
        }
      }
      const promptText = "Count from 1 to 30 in your reply, one number per line.";
      const [firstResponse, secondResponse] = await Promise.all([
        harness.client.prompt(first.sessionId, promptText),
        harness.client.prompt(second.sessionId, promptText),
      ]);
      sameProcessOk =
        firstResponse.stopReason === "end_turn" && secondResponse.stopReason === "end_turn";
      notes.push(
        `same-process concurrent prompts: first=${firstResponse.stopReason} second=${secondResponse.stopReason} elapsedMs=${Date.now() - startedSameProcess}`,
      );
    } catch (error) {
      notes.push(
        `same-process concurrency error: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      await harness.dispose();
    }

    let twoProcessOk = false;
    const startedTwoProcess = Date.now();
    try {
      const runOne = async () => {
        const isolated = await ScenarioHarness.connect({
          command: options.command,
          geminiDir,
          cwd: baseCwd,
        });
        try {
          const { sessionId } = await openSession(isolated, baseCwd, options.model);
          return await isolated.client.prompt(
            sessionId,
            "Count from 1 to 30 in your reply, one number per line.",
          );
        } finally {
          await isolated.dispose();
        }
      };
      const [a, b] = await Promise.all([runOne(), runOne()]);
      twoProcessOk = a.stopReason === "end_turn" && b.stopReason === "end_turn";
      notes.push(
        `two-process concurrent prompts: first=${a.stopReason} second=${b.stopReason} elapsedMs=${Date.now() - startedTwoProcess}`,
      );
    } catch (error) {
      notes.push(
        `two-process concurrency error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return outcome(sameProcessOk || twoProcessOk ? "supported" : "unverified", notes.join(" | "), {
      notes,
    });
  },
};

export const scenarioNames = Object.keys(scenarios);

export async function runScenarioProbe(
  options: ScenarioProbeOptions = {},
): Promise<ScenarioProbeReport> {
  const command = options.command ?? "agy";
  const baseCwd = options.cwd ?? (await mkdtemp(path.join(os.tmpdir(), "pi-agy-scenarios-")));
  const ownsCwd = !options.cwd;
  const gemini = await prepareGeminiDir(options.geminiDir);
  const selected = options.scenarios?.length ? options.scenarios : scenarioNames;
  const report: ScenarioProbeReport = {
    generatedAt: new Date().toISOString(),
    mode: "agy-acp-scenarios",
    command,
    model: options.model,
    scenarios: {},
    redactionNote:
      "This report intentionally omits environment variable values, credential material, full prompts, and full transcript content.",
  };
  try {
    for (const name of selected) {
      const scenario = scenarios[name];
      if (!scenario) {
        report.scenarios[name] = outcome("error", `unknown scenario: ${name}`);
        continue;
      }
      try {
        report.scenarios[name] = await scenario({
          options: { ...options, command },
          geminiDir: gemini.dir,
          baseCwd,
        });
      } catch (error) {
        report.scenarios[name] = outcome(
          "error",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  } finally {
    if (gemini.owned) await rm(gemini.dir, { recursive: true, force: true }).catch(() => undefined);
    if (ownsCwd) await rm(baseCwd, { recursive: true, force: true }).catch(() => undefined);
  }
  return report;
}
