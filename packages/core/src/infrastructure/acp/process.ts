import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

export interface AcpProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  stderrLimitBytes?: number;
}

export interface AcpProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export class AcpProcess {
  readonly child: ChildProcess;
  readonly stream: acp.Stream;
  readonly exit: Promise<AcpProcessExit>;
  private stderrText = "";
  private stderrTruncated = false;
  private readonly stderrLimitBytes: number;

  private constructor(child: ChildProcess, stderrLimitBytes: number) {
    this.child = child;
    this.stderrLimitBytes = stderrLimitBytes;
    if (!child.stdin || !child.stdout)
      throw new Error("ACP child process requires piped stdin/stdout");
    const input = Writable.toWeb(child.stdin);
    const output = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
    this.stream = acp.ndJsonStream(input, output);
    child.stderr?.on("data", (chunk: Buffer | string) => this.captureStderr(String(chunk)));
    this.exit = new Promise((resolve) => {
      let settled = false;
      const finish = (value: AcpProcessExit) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      child.once("error", (error) => finish({ code: null, signal: null, error }));
      child.once("exit", (code, signal) => finish({ code, signal }));
    });
  }

  static spawn(options: AcpProcessOptions): AcpProcess {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new AcpProcess(child, options.stderrLimitBytes ?? 64 * 1024);
  }

  get stderr(): { text: string; truncated: boolean } {
    return { text: this.stderrText, truncated: this.stderrTruncated };
  }

  async dispose(timeoutMs = 1500): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.kill("SIGTERM");
    const exited = await Promise.race([
      this.exit.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
    ]);
    if (!exited && this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill("SIGKILL");
      await Promise.race([this.exit, new Promise((resolve) => setTimeout(resolve, 250))]);
    }
  }

  private captureStderr(chunk: string): void {
    const remaining = this.stderrLimitBytes - this.stderrText.length;
    if (remaining > 0) this.stderrText += chunk.slice(0, remaining);
    if (chunk.length > remaining) this.stderrTruncated = true;
  }
}
