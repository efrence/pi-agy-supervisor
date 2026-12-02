import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AcpWorkerClient,
  createSimulatedAcpAgent,
  type AcpClientTarget,
} from "@pi-agy-fusion/core";

export interface CapabilityProbeOptions {
  mock?: boolean;
  command?: string;
  cwd?: string;
  output?: string;
  geminiDir?: string;
}

export interface CapabilityEvidence {
  status: "supported" | "unsupported" | "unverified" | "error";
  evidence: string;
}

export interface CapabilityProbeReport {
  generatedAt: string;
  mode: "mock" | "agy-acp";
  command?: string;
  cwd: string;
  protocolVersion?: number;
  agentInfo?: unknown;
  authMethods?: unknown[];
  capabilities: Record<string, CapabilityEvidence>;
  redactionNote: string;
}

export async function runCapabilityProbe(
  options: CapabilityProbeOptions = {},
): Promise<CapabilityProbeReport> {
  const cwd = options.cwd ?? (await mkdtemp(path.join(os.tmpdir(), "pi-agy-capability-probe-")));
  const ownsCwd = !options.cwd;
  const updates: string[] = [];
  const permissionRequests: unknown[] = [];
  const elicitations: unknown[] = [];
  let target: AcpClientTarget;
  if (options.mock) {
    target = { kind: "agent", agent: createSimulatedAcpAgent({ chunks: ["probe-ok"] }).app };
  } else {
    target = {
      kind: "process",
      command: options.command ?? "agy",
      args: options.geminiDir ? ["acp", "--gemini-dir", options.geminiDir] : ["acp"],
      cwd,
      env: process.env,
    };
  }
  const client = AcpWorkerClient.connect({
    target,
    handlers: {
      onUpdate: (notification) => updates.push(notification.update.sessionUpdate),
      onPermission: async (request) => {
        permissionRequests.push(request);
        return { outcome: { outcome: "cancelled" } };
      },
      onElicitation: async (request) => {
        elicitations.push(request);
        return { action: "cancel" };
      },
    },
  });

  const capabilities: Record<string, CapabilityEvidence> = {};
  const report: CapabilityProbeReport = {
    generatedAt: new Date().toISOString(),
    mode: options.mock ? "mock" : "agy-acp",
    command: options.mock ? undefined : (options.command ?? "agy"),
    cwd,
    capabilities,
    redactionNote:
      "This report intentionally omits environment variable values, credential material, full prompts, and full transcript content.",
  };

  try {
    try {
      const initialize = await client.initialize();
      report.protocolVersion = initialize.protocolVersion;
      report.agentInfo = initialize.agentInfo;
      report.authMethods = initialize.authMethods;
      capabilities.initialize = {
        status: "supported",
        evidence: `protocolVersion=${initialize.protocolVersion}`,
      };
    } catch (error) {
      capabilities.initialize = { status: "error", evidence: message(error) };
      return report;
    }

    let sessionId: string | undefined;
    try {
      const session = await client.newSession({ cwd, mcpServers: [] });
      sessionId = session.sessionId;
      capabilities.sessionNew = {
        status: "supported",
        evidence: `sessionId=${session.sessionId}; configOptions=${session.configOptions?.length ?? 0}`,
      };
    } catch (error) {
      capabilities.sessionNew = { status: "error", evidence: message(error) };
      return report;
    }

    try {
      const response = await client.prompt(sessionId, "Reply with exactly: probe-ok");
      capabilities.prompt = {
        status: "supported",
        evidence: `stopReason=${response.stopReason}; updateKinds=${countUnique(updates)}`,
      };
      capabilities.streamingUpdates =
        updates.length > 0
          ? {
              status: "supported",
              evidence: `${updates.length} session/update notifications observed`,
            }
          : {
              status: "unverified",
              evidence: "prompt completed but no streamed update was observed",
            };
    } catch (error) {
      capabilities.prompt = { status: "error", evidence: message(error) };
    }

    try {
      const second = await client.newSession({ cwd, mcpServers: [] });
      const promptPromise = client.prompt(
        second.sessionId,
        "Count slowly from 1 to 1000, one number per line.",
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      await client.cancel(second.sessionId);
      const response = await promptPromise;
      capabilities.cancellation = {
        status: response.stopReason === "cancelled" ? "supported" : "unverified",
        evidence: `session/cancel accepted; resulting stopReason=${response.stopReason}`,
      };
    } catch (error) {
      capabilities.cancellation = { status: "error", evidence: message(error) };
    }

    try {
      const listed = await client.listSessions({});
      capabilities.sessionList = {
        status: "supported",
        evidence: `${listed.sessions.length} sessions returned`,
      };
    } catch (error) {
      capabilities.sessionList =
        error instanceof Error &&
        /method not found|not implemented|unsupported/i.test(error.message)
          ? { status: "unsupported", evidence: error.message }
          : { status: "unverified", evidence: message(error) };
    }

    capabilities.permissionRequests = permissionRequests.length
      ? {
          status: "supported",
          evidence: `${permissionRequests.length} client permission requests observed`,
        }
      : {
          status: "unverified",
          evidence: "no permission request was triggered by the simple probe",
        };
    capabilities.elicitation = elicitations.length
      ? { status: "supported", evidence: `${elicitations.length} elicitation requests observed` }
      : {
          status: "unverified",
          evidence: "no question/elicitation was triggered by the simple probe",
        };
    capabilities.steering = {
      status: "unverified",
      evidence:
        "requires a controlled long-running model turn; not inferred from session/prompt acceptance",
    };
    capabilities.resumeOrLoad = {
      status: "unverified",
      evidence: "must be validated against real harness persistence semantics",
    };
    return report;
  } finally {
    await client.dispose();
    if (ownsCwd) await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function writeCapabilityReport(
  report: CapabilityProbeReport,
  output: string,
): Promise<void> {
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

function countUnique(values: string[]): number {
  return new Set(values).size;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
