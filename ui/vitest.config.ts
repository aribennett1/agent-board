import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { setupFiles: ["test/setup.ts"], include: ["test/**/*.test.{ts,tsx}"], environment: "node", testTimeout: 30000,
    // Tests spawn bin/ab.mjs: it must never write the live telemetry.db (src/telemetry.ts also treats VITEST as a test run).
    env: { AB_TELEMETRY_DISABLE: "1" } },
});
