// @vitest-environment jsdom
// Review comment bodies are raw Markdown. A body that arrived with HTML entities (`-&gt;`) must post as `->`,
// and `ab reviews` must store the raw characters.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../src/data/types";
import { decodeEntities, postText } from "../src/entities";
import { abDb } from "./ab-db";

const ENCODED = "Calls `$employee-&gt;loadMissing()` when a &lt;row&gt; has &quot;notes&quot; &amp; it&#39;s noted.\n\n```suggestions\n$a-&gt;b();\n```";
const RAW = "Calls `$employee->loadMissing()` when a <row> has \"notes\" & it's noted.\n\n```suggestion\n$a->b();\n```";

const HOOK = "/__ab/webhook"; // every send goes through the server route

vi.mock("../src/data/board", () => ({
  board: {
    updated_at: "2026-11-10T09:00:00.000Z",
    decisions: [],
    glance: {
      waiting: [],
      tickets: [],
      others: [{ title: "Rotation notes", author: "sam", who: "Your review requested", link: "https://github.com/example/app/pull/210" }],
    },
    reviews: [
      {
        repo: "app",
        pr: 210,
        verdict: "Comment",
        comments: [{ id: "c1", severity: "low", title: "Hoist -&gt; loop", path: "a.php", line: 66, context: "Story for Eric.", body: ENCODED, status: "pending" }],
      },
    ],
  } satisfies Board,
}));

let posted: Record<string, unknown>[];
beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
  window.location.hash = "#pr/app/210"; // the teammate-PR focus page
  posted = [];
  vi.stubEnv("ACTION_BOARD_WEBHOOK_CONFIGURED", "1");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (url === HOOK) {
        posted.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ status: 200 }), { status: 200 });
      }
      if (url === "/__ab/delivery-log") return new Response(null, { status: 204 });
      throw new Error("no network in tests");
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

async function openComment() {
  const { default: Tabs } = await import("../src/Tabs");
  render(<Tabs />);
  const expand = screen.queryAllByRole("button", { name: "Expand" })[0];
  if (expand && !document.querySelector("[data-comment-id=c1]")) fireEvent.click(expand);
  return document.querySelector<HTMLElement>("[data-comment-id=c1]")!;
}

describe("review comment entities", () => {
  it("decodes the common entities once", () => {
    expect(postText(ENCODED)).toBe(RAW);
    expect(postText("  ```suggestions\nx\n  ```")).toBe("  ```suggestion\nx\n  ```");
    expect(postText("```suggestion\nx\n```")).toBe("```suggestion\nx\n```");
    expect(decodeEntities("&amp;gt;")).toBe("&gt;");
    expect(decodeEntities("a -> b")).toBe("a -> b");
  });

  it("shows and posts raw characters", async () => {
    const comment = await openComment();
    expect(comment.textContent).toContain("$employee->loadMissing()");
    expect(comment.textContent).toContain("$a->b();");
    expect(comment.textContent).not.toMatch(/&(gt|lt|amp|quot|#39);/);

    fireEvent.click(within(comment).getByRole("button", { name: /Post to GitHub/ }));
    await act(async () => {});
    const p = posted.find((x) => x.event === "review.answer")!;
    expect(p.body).toBe(RAW);
    expect(p.edited).toBeUndefined();
  });

  it("posts edited text with raw characters", async () => {
    const comment = await openComment();
    const box = within(comment).getByLabelText("Comment to post") as HTMLTextAreaElement;
    expect(box.value).toBe(RAW);
    fireEvent.change(box, { target: { value: "Use `$a-&gt;b()`\n\n```suggestions\n$a-&gt;b();\n```" } });
    fireEvent.click(within(comment).getByRole("button", { name: /Post to GitHub/ }));
    await act(async () => {});
    const e = posted.filter((x) => x.event === "review.answer").at(-1)!;
    expect(e.text).toBe("Use `$a->b()`\n\n```suggestion\n$a->b();\n```");
    expect(e.edited).toBe(true);
  });

  it("after Post the comment is marked posted and the Post button is gone", async () => {
    const comment = await openComment();
    fireEvent.click(within(comment).getByRole("button", { name: /Post to GitHub/ }));
    await act(async () => {});
    expect(posted.filter((x) => x.event === "review.answer")).toHaveLength(1);
    expect(comment.className).toContain("posted");
    expect(comment.textContent).toMatch(/Sent to assistant to post on GitHub|Posted to GitHub/);
    expect(within(comment).queryByRole("button", { name: /Post to GitHub/ })).toBeNull();
  });

  it("Skip sends a skip answer and marks the comment skipped", async () => {
    const comment = await openComment();
    fireEvent.click(within(comment).getByRole("button", { name: "Skip" }));
    await act(async () => {});
    const e = posted.find((x) => x.event === "review.answer")!;
    expect(e.action).toBe("skip");
    expect(comment.className).toContain("skipped");
    expect(comment.textContent).toContain("Skipped");
    expect(within(comment).queryByRole("button", { name: /Post to GitHub/ })).toBeNull();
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

describe("a finding with no text yet", () => {
  it("decodes and posts as empty text instead of crashing the page (#2161 owner-prefixed review, Dec 16 2026)", () => {
    expect(decodeEntities(undefined)).toBe("");
    expect(postText(undefined)).toBe("");
    expect(postText(null)).toBe("");
  });
});
