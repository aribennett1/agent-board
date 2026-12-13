import { test, expect } from "vitest";
import { phpCheckProgressStep, type PhpCheckJob } from "../src/phpCheck";
import { workStages } from "../src/workStages";
// Incremental php-check on the WorkBox (t1304u): the stage, its files and elapsed time, test progress, retry scope and reused results all ride the
// existing step words (no new pill); the php-check row head shows occupied/configured slots; a car tooltip splits queue wait from run time.
const now = Date.parse("2026-12-13T19:00:30Z");
test("progress step words: stage, files, elapsed, tests done, retry and reused", () => {
  expect(phpCheckProgressStep({ stage: "pint", stage_started_at: "2026-12-13T19:00:26Z", selected: { pint: 3 }, reused: {} }, now)).toBe("Pint 3 files 4s");
  expect(phpCheckProgressStep({ stage: "phpstan", stage_started_at: "2026-12-13T19:00:18Z", selected: { phpstan: 1 }, reused: { pint: 2, phpstan: 2 } }, now)).toBe("PHPStan 1 file 12s · 4 reused");
  expect(phpCheckProgressStep({ stage: "tests", stage_started_at: "2026-12-13T19:00:12Z", selected: { tests: 4 }, tests_done: 2, tests_total: 4, retry_failed: 1, reused: { tests: 3 } }, now))
    .toBe("Pest 2/4 files 18s · retrying 1 file failed · 3 reused");
  expect(phpCheckProgressStep({ stage: "done", stage_started_at: null }, now)).toBeNull();
  expect(phpCheckProgressStep(null, now)).toBeNull();
});
test("WorkBox php-check row: occupied/configured slots in the head; tooltip splits queue wait from run time", () => {
  const job: PhpCheckJob = { id: 7, status: "running", key: "#2441", pr: 2441, ticket: null, branch: "b", bot: "Engineer", since: "2026-12-13T18:59:30Z",
    created_at: "2026-12-13T18:56:30Z", started_at: "2026-12-13T18:59:30Z", step: "Pest 2/4 files 18s", position: null };
  const [st] = workStages([], [job], now, [], { configured: 4, occupied: 2 });
  expect(st.label).toBe("php-check 2/4 slots");
  expect(st.items[0].detail).toContain("Pest 2/4 files 18s");
  expect(st.items[0].title).toContain("waited 3m, running 1m");
  expect(workStages([], [job], now)[0].label).toBe("php-check");
});
