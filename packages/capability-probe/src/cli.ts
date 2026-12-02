#!/usr/bin/env node
import { writeCapabilityReport, runCapabilityProbe } from "./probe.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] ?? "probe";
  if (command !== "probe") {
    console.error(
      "usage: pi-agy-capability-probe probe [--mock] [--command agy] [--cwd DIR] [--gemini-dir DIR] [--output FILE]",
    );
    process.exitCode = 2;
    return;
  }
  const options: Parameters<typeof runCapabilityProbe>[0] = {};
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--mock") options.mock = true;
    else if (arg === "--command") options.command = args[++index];
    else if (arg === "--cwd") options.cwd = args[++index];
    else if (arg === "--gemini-dir") options.geminiDir = args[++index];
    else if (arg === "--output") options.output = args[++index];
    else {
      console.error(`unknown argument: ${arg}`);
      process.exitCode = 2;
      return;
    }
  }
  const report = await runCapabilityProbe(options);
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (options.output) await writeCapabilityReport(report, options.output);
  process.stdout.write(json);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
