import { describe, expect, it } from "vite-plus/test";
import extension from "./index.js";

describe("pi extension", () => {
  it("exports an extension factory", () => {
    expect(typeof extension).toBe("function");
  });
});
