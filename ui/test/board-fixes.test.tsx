// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "../src/Conversation";
import { DecisionCard } from "../src/DecisionCard";
import { NoteBox } from "../src/ItemExpand";
import type { Board, Decision } from "../src/data/types";
import { buildTopics } from "../src/topics";
import { abDb, dbEnv, readDoc } from "./ab-db";

const AB_MJS = path.resolve(__dirname, "../../bin/ab.mjs");

function makeTempBoard() {
  const db = abDb("ab-fix-test-");
  return { dir: db.dir, boardFile: db.path };
}

function runAb(boardFile: string, args: string[]) {
  if ((args[0] === "raise" || args[0] === "assistant") && !args.includes("--bot")) {
    args = [args[0], "--bot", "Planner", ...args.slice(1)];
  }
  try {
    const out = execFileSync(process.execPath, [AB_MJS, ...args], {
      env: dbEnv(boardFile),
      encoding: "utf8",
    });
    return { code: 0, out, err: "" };
  } catch (e: unknown) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? 1, out: err.stdout ?? "", err: err.stderr ?? "" };
  }
}


afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("Post/approve/thumb-up cards show comment and exact reply", () => {
  it("renders answers_comment quote, metadata, link, and exact post_text above options in DecisionCard", () => {
    const card: Decision = {
      id: "pr205-null-shift-reply",
      card_ref: "PR #205",
      title: "Bugbot pushback on 205: null shift IDs",
      question: "Post this exact reply on Bugbot's thread on #205?",
      what_happens_after: "The assistant posts the reply.",
      answers_comment: {
        author: "cursor[bot]",
        repo: "example/app",
        pr: 205,
        path: "app/Http/Requests/EmployeeApp/StoreTimeOffRequestRequest.php",
        line: 167,
        severity: "High",
        url: "https://github.com/example/app/pull/205#discussion_r4696970871",
        body: "### Null shift IDs fail distinct\n\nTwo unscheduled entries both omit or null the shift id.",
      },
      post_text: "`distinct` is not an implicit rule.\n\nWhat do you think?",
      options: [
        { id: "post", label: "Post it" },
        { id: "skip", label: "Don't post" },
      ],
      created_at: "2026-11-25T15:00:00.000Z",
    };

    const { container } = render(<DecisionCard decision={card} index={1} onAnswer={vi.fn()} />);
    expect(screen.getByText(/StoreTimeOffRequestRequest\.php:167/)).toBeTruthy();
    expect(container.querySelector(".severity-chip")?.textContent).toBe("High");
    expect(screen.getByText(/Two unscheduled entries both omit or null the shift id\./)).toBeTruthy();
    expect(screen.getByText(/What do you think\?/)).toBeTruthy();
    const link = screen.getByRole("link", { name: /View on GitHub/i }) as HTMLAnchorElement;
    expect(link.href).toBe("https://github.com/example/app/pull/205#discussion_r4696970871");

    const block = container.querySelector(".post-approval-block")!;
    const options = container.querySelector(".options")!;
    expect(block.compareDocumentPosition(options) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("renders 'No text gets posted — only a 👍 reaction.' when post_text is null", () => {
    const card: Decision = {
      id: "pr207-thumbs-up",
      card_ref: "PR #207",
      question: "Put a 👍 on Bugbot's #207 comment?",
      what_happens_after: "Adds 👍.",
      answers_comment: {
        author: "cursor[bot]",
        pr: 207,
        path: "app/Services/PayrollService.php",
        line: 42,
        url: "https://github.com/example/app/pull/207#discussion_r123",
        body: "Looks wrong.",
      },
      post_text: null,
      options: [
        { id: "yes", label: "Put 👍" },
        { id: "no", label: "Skip" },
      ],
      created_at: "2026-11-25T15:00:00.000Z",
    };

    render(<DecisionCard decision={card} index={1} onAnswer={vi.fn()} />);
    expect(screen.getByText(/No text gets posted — only a 👍 reaction\./)).toBeTruthy();
  });

  it("forwards answers_comment and post_text through buildTopics into Conversation", () => {
    const board: Board = {
      updated_at: "2026-11-25T15:50:00.000Z",
      glance: { waiting: [], tickets: [], others: [], mine: [] },
      decisions: [],
      details: {
        "decision:pr205-null-shift-distinct": {
          thread: [
            {
              at: "2026-11-25T15:50:00.000Z",
              from: "bot",
              text: "Draft reply",
              question: {
                id: "q-null-shift",
                text: "Post this exact reply on Bugbot's thread on #205?",
                context: "Check before posting.",
                answers_comment: {
                  author: "cursor[bot]",
                  repo: "example/app",
                  pr: 205,
                  path: "app/Http/Requests/EmployeeApp/StoreTimeOffRequestRequest.php",
                  line: 167,
                  severity: "High",
                  url: "https://github.com/example/app/pull/205#discussion_r4696970871",
                  body: "Two unscheduled entries both omit or null the shift id."
                },
                post_text: "Laravel skips distinct (Validator::isNotNullIfMarkedAsNullable).",
                options: [{ id: "post", label: "Post it" }, { id: "skip", label: "Don't post" }]
              }
            }
          ]
        }
      },
      asks: []
    };
    const topics = buildTopics(
      board,
      {
        "decision:pr205-null-shift-distinct": {
          label: "Bugbot pushback on 205: null shift IDs",
        },
      },
      () => false,
    );
    const topic = topics.find((t) => t.key === "decision:pr205-null-shift-distinct");
    expect(topic).toBeTruthy();
    expect(topic!.open.length).toBeGreaterThan(0);

    render(
      <Conversation
        topics={[topic!]}
        onOpen={vi.fn()}
        onAnswerDecision={vi.fn()}
        onAnswerThread={vi.fn(async () => true)}
        onAnswerPlan={vi.fn(async () => true)}
      />,
    );
    expect(screen.getByText(/StoreTimeOffRequestRequest\.php:167/)).toBeTruthy();
    expect(screen.getByText(/Two unscheduled entries both omit or null the shift id/)).toBeTruthy();
    expect(screen.getByText(/Validator::isNotNullIfMarkedAsNullable/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /View on GitHub/i })).toBeTruthy();
  });
});

describe("Already decided banner and exact SHA on push cards", () => {
  it("renders You already decided X banner when priorDecision is set", () => {
    const card: Decision = {
      id: "repeat-q",
      card_ref: "PR #205",
      question: "Check shift again?",
      what_happens_after: "Sends answer.",
      options: [
        { id: "yes", label: "Yes" },
        { id: "no", label: "No" },
      ],
      created_at: "2026-11-25T15:00:00.000Z",
    };
    render(
      <DecisionCard
        decision={card}
        index={1}
        onAnswer={vi.fn()}
        priorDecision={{ answer: "Yes, re-check after locking", source: "Q2", at: "2026-11-25T14:00:00.000Z" }}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("You already decided Yes, re-check after locking");
  });

  it("shows the earlier card's markdown title as text, not raw markdown (#2103 stuck card, Dec 10 2026)", () => {
    const card: Decision = {
      id: "repeat-md", card_ref: null, question: "Again?", what_happens_after: "Sends answer.",
      options: [{ id: "yes", label: "Yes" }], created_at: "2026-12-10T15:00:00.000Z",
    };
    render(
      <DecisionCard
        decision={card}
        index={1}
        onAnswer={vi.fn()}
        priorDecision={{ answer: "Re-wake it now", source: "Engineer has not acted: [#2103](https://github.com/ROWSHR/rows-backend/pull/2103) review 6161859054", at: "2026-12-03T15:34:45.164Z" }}
      />,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("(Engineer has not acted: #2103 review 6161859054)");
    expect(status.textContent).not.toContain("](");
  });

  it("marks the earlier pick on the options instead of showing them as unanswered", () => {
    const card: Decision = {
      id: "repeat-stuck", card_ref: null, question: "How should Engineer's stuck item be handled?", what_happens_after: "Re-wakes it.",
      options: [{ id: "rewake", label: "Re-wake it now" }, { id: "handle", label: "I'll handle it" }],
      created_at: "2026-12-04T17:14:00.000Z",
    };
    render(<DecisionCard decision={card} index={1} onAnswer={vi.fn()} priorDecision={{ answer: "Re-wake it now", source: "earlier card" }} />);
    expect(screen.getByRole("status").textContent).toContain("Answer again only if something changed");
    const pick = screen.getByRole("button", { name: /Re-wake it now/ });
    expect(pick.getAttribute("aria-current")).toBe("true");
    expect(pick.textContent).toContain("your earlier answer");
    expect(screen.getByRole("button", { name: /I'll handle it/ }).getAttribute("aria-current")).toBeNull();
  });

  it("renders exact commit SHA on push cards", () => {
    const sha = "cc8d1e0884241ee04eca28db2c414888cf082c9a";
    const card: Decision = {
      id: "push-208",
      card_ref: "PR #208",
      title: "Push #208?",
      question: "Push #208 now?",
      what_happens_after: "Pushes branch.",
      sha,
      options: [
        { id: "push", label: "Push it" },
        { id: "hold", label: "Hold" },
      ],
      created_at: "2026-11-25T15:00:00.000Z",
    };
    render(<DecisionCard decision={card} index={1} onAnswer={vi.fn()} />);
    expect(screen.getByText(sha)).toBeTruthy();
  });
});

describe("NoteBox keeps typed text on failure and retries", () => {
  it("preserves text on 'Could not send', keeps localStorage draft, and succeeds on Try again", async () => {
    const onSend = vi
      .fn<(t: string) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    render(<NoteBox draftKey="test-q1b" label="Your answer" button="Send to assistant" onSend={onSend} />);
    const input = screen.getByLabelText("Your answer") as HTMLTextAreaElement;
    const text = "Ya, I'm wondering why would we not use the existing code?";
    fireEvent.change(input, { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "Send to assistant" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not send, try again"));
    expect(input.value).toBe(text);
    expect(window.localStorage.getItem("action-board:note-draft:test-q1b")).toBe(text);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend).toHaveBeenLastCalledWith(text);
    expect(input.value).toBe("");
    expect(window.localStorage.getItem("action-board:note-draft:test-q1b")).toBeNull();
  });
});

describe("ab.mjs structural rules", () => {
  it("rejects GitHub post/reply/approve/👍 raise without answers_comment and post_text, and accepts when provided", () => {
    const { dir, boardFile } = makeTempBoard();
    try {
      const bad = runAb(boardFile, [
        "raise",
        JSON.stringify({
          id: "planner-test-post-missing",
          title: "Post on #9999?",
          context: "The time off PR has a Bugbot comment on the validation rule. Checking if you want to post a reply.",
          question: "Post this exact reply on Bugbot's thread on #9999?",
          what_happens_after: "I post the reply on GitHub.",

          group: "app#9999",
          card_ref: "https://github.com/ROWSHR/app/pull/9999",
          priority: "medium",
          options: [
            { id: "post", label: "Post it" },
            { id: "skip", label: "Skip" },
          ],
        }),
      ]);
      expect(bad.code).toBe(2);
      expect(bad.err).toMatch(/answers_comment/);

      const badNoPostText = runAb(boardFile, [
        "raise",
        JSON.stringify({
          id: "planner-test-post-missing-text",
          title: "Post on #9999?",
          context: "The time off PR has a Bugbot comment on the validation rule. Checking if you want to post a reply.",
          question: "Post this exact reply on Bugbot's thread on #9999?",
          what_happens_after: "I post the reply on GitHub.",

          group: "app#9999",
          card_ref: "https://github.com/ROWSHR/app/pull/9999",
          priority: "medium",
          answers_comment: {
            author: "cursor[bot]",
            pr: 9999,
            url: "https://github.com/example/app/pull/9999#discussion_r1",
            body: "Bug here.",
          },
          options: [
            { id: "post", label: "Post it" },
            { id: "skip", label: "Skip" },
          ],
        }),
      ]);
      expect(badNoPostText.code).toBe(2);
      expect(badNoPostText.err).toMatch(/post_text/);

      const good = runAb(boardFile, [
        "raise",
        JSON.stringify({
          id: "planner-test-post-ok",
          title: "Post on #9999?",
          context: "The time off PR has a Bugbot comment on the validation rule. Checking if you want to post a reply.",
          question: "Post this exact reply on Bugbot's thread on #9999?",
          what_happens_after: "I post the reply on GitHub.",

          group: "app#9999",
          card_ref: "https://github.com/ROWSHR/app/pull/9999",
          priority: "medium",
          answers_comment: {
            author: "cursor[bot]",
            pr: 9999,
            path: "app/Foo.php",
            line: 10,
            severity: "High",
            url: "https://github.com/example/app/pull/9999#discussion_r1",
            body: "Bug here.",
          },
          post_text: "Fixed in next commit.",
          options: [
            { id: "post", label: "Post it" },
            { id: "skip", label: "Skip" },
          ],
        }),
      ]);
      expect(good.code).toBe(0);

      const goodThumb = runAb(boardFile, [
        "raise",
        JSON.stringify({
          id: "planner-test-thumb-ok",
          title: "👍 Bugbot on #9999?",
          context: "The time off PR has a Bugbot comment we agree with. Checking if you want to add a thumbs up.",
          question: "Put 👍 on Bugbot's thread on #9999?",
          what_happens_after: "I add a thumbs up on the thread.",

          group: "app#9999",
          card_ref: "https://github.com/ROWSHR/app/pull/9999",
          priority: "medium",
          answers_comment: {
            author: "cursor[bot]",
            pr: 9999,
            url: "https://github.com/example/app/pull/9999#discussion_r2",
            body: "Good catch.",
          },
          post_text: null,
          options: [
            { id: "yes", label: "Put 👍" },
            { id: "no", label: "Skip" },
          ],
        }),
      ]);
      expect(goodThumb.code).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supersedes earlier open question on decision thread instead of duplicating, and enforces/supersedes SHA on push cards", () => {
    const { dir, boardFile } = makeTempBoard();
    try {
      const r1 = runAb(boardFile, [
        "reply",
        "decision:time-off-approval-plan",
        "Follow-up on Q97",
        "--question",
        "Q97: Keep this?",
        "--context",
        "Checking Q4 again.",
        "--option",
        "Yes",
        "--option",
        "No",
      ]);
      expect(r1.code).toBe(0);
      const b1 = readDoc(boardFile);
      const openQ4 = (b1.details?.["decision:time-off-approval-plan"]?.thread ?? []).filter(
        (t) => t.question && /^Q97\b/.test(t.question.text) && !t.question.superseded_by,
      );
      expect(openQ4.length).toBe(1);

      const badPush = runAb(boardFile, [
        "raise",
        JSON.stringify({
          id: "planner-test-push-no-sha",
          group: "app#9998",
          card_ref: "https://github.com/ROWSHR/app/pull/9998",
          priority: "medium",
          title: "Payroll fix (#9998): push branch",
          context: "Ready to push the payroll fix branch. Waiting for your go-ahead.",
          question: "Push #9998 now?",
          what_happens_after: "I push the branch to GitHub.",
          options: [
            { id: "push", label: "Push" },
            { id: "wait", label: "Wait" },
          ],
        }),
      ]);
      expect(badPush.code).toBe(2);
      expect(badPush.err).toMatch(/sha/i);

      const sha1 = "1111111111111111111111111111111111111111";
      const sha2 = "2222222222222222222222222222222222222222";
      expect(
        runAb(boardFile, [
          "raise",
          JSON.stringify({
            id: "planner-test-push-1",
            group: "app#9998",
          card_ref: "https://github.com/ROWSHR/app/pull/9998",
          priority: "medium",
            title: "Payroll fix (#9998): push branch",
            context: "Ready to push the payroll fix branch. Waiting for your go-ahead.",
            question: "Push #9998 now?",
            what_happens_after: "I push the branch to GitHub.",
            sha: sha1,
            options: [
              { id: "push", label: "Push" },
              { id: "wait", label: "Wait" },
            ],
          }),
        ]).code,
      ).toBe(0);

      expect(
        runAb(boardFile, [
          "raise",
          JSON.stringify({
            id: "planner-test-push-2",
            group: "app#9998",
          card_ref: "https://github.com/ROWSHR/app/pull/9998",
          priority: "medium",
            title: "Payroll fix (#9998): push branch",
            context: "New commit is ready on the payroll fix branch. Waiting for your go-ahead.",
            question: "Push #9998 now?",
            what_happens_after: "I push the branch to GitHub.",
            sha: sha2,
            options: [
              { id: "push", label: "Push" },
              { id: "wait", label: "Wait" },
            ],
          }),
        ]).code,
      ).toBe(0);

      const b2 = readDoc(boardFile);
      const p1 = b2.decisions.find((d) => d.id === "planner-test-push-1");
      const p2 = b2.decisions.find((d) => d.id === "planner-test-push-2");
      expect(p1?.superseded_by).toBe("planner-test-push-2");
      expect(p2?.superseded_by).toBeUndefined();
      expect(p2?.sha).toBe(sha2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("Review card options post_text and raw ticket inline lint rules", () => {
  it("renders per-finding review comments with severity, file:line, summary, and Will post block", () => {
    const reviewCard: Decision = {
      id: "pr201-test",
      card_ref: "https://github.com/example/app/pull/201",
      title: "ops review of #201",
      question: "Should ops post each of these comments?",
      what_happens_after: "Each answer goes to ops with the PR, finding number, and file:line.",
      options: [],
      post_comments: [
        {
          n: 1,
          label: "#1 (High) Foo.php:177",
          severity: "High",
          path: "app/Services/Foo.php",
          line: 177,
          summary: "Overtime codes fold into OT",
          body: "Exact comment text for #1.",
        },
      ],
      created_at: "2026-11-25T16:00:00.000Z",
    };
    render(<DecisionCard decision={reviewCard} index={1} onAnswer={vi.fn()} />);
    expect(screen.getByText(/app\/Services\/Foo\.php:177/)).toBeTruthy();
    expect(screen.getByText("Overtime codes fold into OT")).toBeTruthy();
    expect(screen.getByText("Will post")).toBeTruthy();
    expect(screen.getByText("Exact comment text for #1.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Post" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Don't post" })).toBeTruthy();
    expect(screen.queryByText("Post none")).toBeNull();
  });

  it("rejects old multi-select review cards and inline raw ticket markdown", () => {
    const { dir, boardFile } = makeTempBoard();
    try {
      const missingOptPostText = runAb(boardFile, [
        "raise",
        JSON.stringify({
          id: "planner-test-review-missing-post-text",
          group: "app#9997",
          card_ref: "https://github.com/ROWSHR/app/pull/9997",
          priority: "medium",
          title: "ops review of #9997",
          context: "ops reviewed PR #9997 and found two issues on the export.",
          question: "Which comments should ops post?",
          what_happens_after: "ops posts the comments you picked.",
          multiSelect: true,
          options: [
            { id: "f1", label: "#1 Foo.php:10" },
            { id: "none", label: "Post none" },
          ],
        }),
      ]);
      expect(missingOptPostText.code).toBe(2);
      expect(missingOptPostText.err).toMatch(/per-finding|multiSelect|Post none|post_comments/i);

      const rawInline = runAb(boardFile, [
        "raise",
        JSON.stringify({
          id: "planner-test-raw-ticket-inline",
          title: "Fix time off request",
          context: "## PROJ-2512: Endpoints for viewing\n\n- **Ticket:** [PROJ-2512](https://linear.app/acme/issue/PROJ-2512)",
          question: "Proceed?",
          what_happens_after: "Work on the ticket continues from here.",
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        }),
      ]);
      expect(rawInline.code).toBe(2);
      expect(rawInline.err).toMatch(/raw ticket markdown/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
