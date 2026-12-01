import { describe, expect, it } from "vitest";

describe("test runs never write the live telemetry.db", () => {
  it("vitest turns telemetry off for the bin/ab.mjs children the tests spawn", () => {
    expect(process.env.AB_TELEMETRY_DISABLE).toBe("1");
  });
});
