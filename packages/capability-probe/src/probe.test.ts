import { describe, expect, it } from "vite-plus/test";
import { runCapabilityProbe } from "./probe.js";

describe("capability probe", () => {
  it("runs the deterministic mock probe", async () => {
    const report = await runCapabilityProbe({ mock: true });
    expect(report.capabilities.initialize.status).toBe("supported");
    expect(report.capabilities.sessionNew.status).toBe("supported");
    expect(report.redactionNote).toContain("omits environment variable values");
  });
});
