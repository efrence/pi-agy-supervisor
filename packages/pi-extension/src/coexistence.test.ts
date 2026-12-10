import { describe, expect, it } from "vite-plus/test";
import {
  baseCommandName,
  declaredCommandBaseNames,
  detectPeerSupervisor,
  registeredToolName,
  resolveToolPrefix,
  shouldClaimAlias,
} from "./coexistence.js";

describe("baseCommandName", () => {
  it("strips pi's duplicate suffix", () => {
    expect(baseCommandName("workers")).toBe("workers");
    expect(baseCommandName("agy-workers:2")).toBe("agy-workers");
  });
});

describe("detectPeerSupervisor", () => {
  it("is false when only this extension's commands are declared", () => {
    const commands = [{ name: "agy-workers" }, { name: "agy-worker" }];
    expect(detectPeerSupervisor(commands, [])).toBe(false);
  });

  it("is true for any other *-workers command, regardless of harness name", () => {
    for (const name of ["other-workers", "some-future-workers"]) {
      expect(detectPeerSupervisor([{ name: "agy-workers" }, { name }], [])).toBe(true);
    }
  });

  it("ignores the generic bare `workers` alias", () => {
    // A bare `workers` command may be our own alias; it is not peer evidence.
    expect(detectPeerSupervisor([{ name: "agy-workers" }, { name: "workers" }], [])).toBe(false);
  });

  it("detects a statically-registered foreign worker_spawn tool", () => {
    expect(detectPeerSupervisor([{ name: "agy-workers" }], [{ name: "worker_spawn" }])).toBe(true);
  });

  it("is robust to a suffixed duplicate of our own command", () => {
    expect(detectPeerSupervisor([{ name: "agy-workers:1" }, { name: "agy-worker" }], [])).toBe(
      false,
    );
  });
});

describe("tool naming", () => {
  it("is unprefixed alone and agy_-prefixed in coinstallation", () => {
    expect(resolveToolPrefix(false)).toBe("");
    expect(resolveToolPrefix(true)).toBe("agy_");
    expect(registeredToolName("", "worker_spawn")).toBe("worker_spawn");
    expect(registeredToolName("agy_", "worker_spawn")).toBe("agy_worker_spawn");
    expect(registeredToolName("agy_", "langfuse_export_status")).toBe("agy_langfuse_export_status");
  });
});

describe("alias claims", () => {
  it("claims an alias only when no plugin declares it, even when suffixed", () => {
    expect(shouldClaimAlias(new Set(["agy-workers", "agy-worker"]), "workers")).toBe(true);
    expect(shouldClaimAlias(declaredCommandBaseNames([{ name: "workers:1" }]), "workers")).toBe(
      false,
    );
    expect(shouldClaimAlias(declaredCommandBaseNames([{ name: "workers:2" }]), "workers")).toBe(
      false,
    );
  });
});
