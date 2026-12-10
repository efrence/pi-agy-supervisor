import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { legacyEnvFile, resolveStateDir, STATE_DIR_NAME } from "./state-dir.js";

const saved = { STATE: process.env.PI_AGY_STATE_DIR, ENV_FILE: process.env.PI_AGY_ENV_FILE };
afterEach(() => {
  for (const [key, value] of [
    ["PI_AGY_STATE_DIR", saved.STATE],
    ["PI_AGY_ENV_FILE", saved.ENV_FILE],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("resolveStateDir", () => {
  it("defaults to the standalone .pi-agy-supervisor directory", () => {
    delete process.env.PI_AGY_STATE_DIR;
    expect(resolveStateDir("/project")).toBe(path.join("/project", STATE_DIR_NAME));
    expect(STATE_DIR_NAME).toBe(".pi-agy-supervisor");
    expect(resolveStateDir("/project")).not.toContain(".pi-agy-fusion");
  });

  it("honors PI_AGY_STATE_DIR", () => {
    process.env.PI_AGY_STATE_DIR = "/custom/state";
    expect(resolveStateDir("/project")).toBe(path.resolve("/custom/state"));
  });
});

describe("legacyEnvFile", () => {
  it("reads the pre-existing machine-global env file location", () => {
    delete process.env.PI_AGY_ENV_FILE;
    expect(legacyEnvFile("/home/operator")).toBe(
      path.join("/home/operator", ".pi-agy-fusion", "env"),
    );
    expect(legacyEnvFile()).toBe(path.join(os.homedir(), ".pi-agy-fusion", "env"));
  });

  it("honors PI_AGY_ENV_FILE", () => {
    process.env.PI_AGY_ENV_FILE = "/etc/agy/env";
    expect(legacyEnvFile("/home/operator")).toBe(path.resolve("/etc/agy/env"));
  });
});
