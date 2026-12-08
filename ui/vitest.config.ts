import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { setupFiles: ["test/setup.ts"], include: ["test/**/*.test.{ts,tsx}"], environment: "node", testTimeout: 30000,
    // Box caps (Dec 8 2026: a stale 48-minute pool of ~6 GB pushed the load to ~160): never watch, at most 2 forked
    // workers, and bounded hooks/teardown so a run ends instead of lingering. Host memory/time caps: eric-skills ops/capped-test.
    watch: false, pool: "forks", poolOptions: { forks: { minForks: 1, maxForks: 2 } }, hookTimeout: 30000, teardownTimeout: 10000,
    // Tests spawn bin/ab.mjs: it must never write the live telemetry.db (src/telemetry.ts also treats VITEST as a test run).
    env: { AB_TELEMETRY_DISABLE: "1" } },
});
