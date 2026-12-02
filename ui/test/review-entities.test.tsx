// @vitest-environment jsdom
// Review comment bodies are raw Markdown. A body that arrived with HTML entities (`-&gt;`) must post as `->`,
// and `ab reviews` must store the raw characters.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decodeEntities, postText } from "../src/entities";
import { abDb } from "./ab-db";

const ENCODED = "Calls `$employee-&gt;loadMissing()` when a &lt;row&gt; has &quot;notes&quot; &amp; it&#39;s noted.\n\n```suggestions\n$a-&gt;b();\n```";
const RAW = "Calls `$employee->loadMissing()` when a <row> has \"notes\" & it's noted.\n\n```suggestion\n$a->b();\n```";

describe("review comment entities", () => {
  it("decodes the common entities once", () => {
    expect(postText(ENCODED)).toBe(RAW);
    expect(postText("  ```suggestions\nx\n  ```")).toBe("  ```suggestion\nx\n  ```");
    expect(postText("```suggestion\nx\n```")).toBe("```suggestion\nx\n```");
    expect(decodeEntities("&amp;gt;")).toBe("&gt;");
    expect(decodeEntities("a -> b")).toBe("a -> b");
  });

  it("ab reviews stores raw characters", () => {
    const root = join(process.cwd(), "..");
    const abdb = abDb("ab-entities-");
    abdb.write({ updated_at: "2026-11-10T09:00:00.000Z", decisions: [], glance: { waiting: [], tickets: [], others: [] } });
    try {
      const draft = { repo: "app", pr: 210, verdict: "Comment", comments: [{ id: "c1", severity: "low", title: "a -&gt; b", path: "a.php", line: 66, context: "Story for Eric.", body: ENCODED, status: "pending" }] };
      const r = spawnSync("node", [join(root, "bin/ab.mjs"), "reviews"], { input: JSON.stringify([draft]), encoding: "utf8", env: abdb.env });
      expect(r.status).toBe(0);
      const c = abdb.read().reviews![0].comments[0];
      expect(c.body).toBe(RAW);
      expect(c.title).toBe("a -> b");
    } finally {
      abdb.cleanup();
    }
  });
});
