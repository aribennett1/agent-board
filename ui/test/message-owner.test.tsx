// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASSISTANT_NAME } from "../src/config";
import { MessageAssistant } from "../src/MessageAssistant";
import { prRowOwner } from "../src/raisedBy";

const pr = (n: number) => `https://github.com/acme/app/pull/${n}`;
const other = (n: number, who: string) => ({ title: `Add feature ${n}`, author: "dev-a", who, repo: "app", number: n, state: "ready", ci: "none", link: pr(n) });

vi.mock("../src/data/board", () => ({
  board: {
    updated_at: "2026-11-27T09:00:00.000Z",
    decisions: [],
    // 30: a review request with a QA draft; 31: a review request QA has not drafted yet; 40: someone else's PR, no draft.
    reviews: [{ repo: "app", pr: 30, verdict: "1 to post", comments: [{ id: "c1", severity: "low", path: "a.php", line: 1, body: "Rename.", status: "pending" }] }],
    glance: {
      waiting: [{ title: "Vendor reply on the banner", who: "ops" }],
      tickets: [{ id: "PROJ-5067", title: "Align weeks to the Friday cutoff", status: "In Progress", link: "https://example.com/tickets/PROJ-5067" }],
      others: [other(30, "Your review requested"), other(31, "Your review requested"), other(40, "Mentioned")],
    },
  },
}));

const posted: any[] = [];
beforeEach(() => {
  vi.resetModules();
  posted.length = 0;
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.stubEnv("ACTION_BOARD_WEBHOOK_CONFIGURED", "1");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url === "/__ab/webhook") {
      posted.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ status: 200 }), { status: 200 });
    }
    if (url === "/__ab/delivery-log") return new Response(null, { status: 204 });
    throw new Error("no network in tests");
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("who owns a PR row", () => {
  it("is QA for a row with a review draft or a review request, and nobody otherwise", () => {
    expect(prRowOwner({ hasReviewDraft: true, who: "Mentioned" })).toBe("QA");
    expect(prRowOwner({ who: "Your review requested" })).toBe("QA");
    expect(prRowOwner({ who: "Re-review requested" })).toBe("QA");
    expect(prRowOwner({ who: "Mentioned" })).toBeUndefined();
    expect(prRowOwner({})).toBeUndefined();
  });
});

describe("MessageAssistant bot prop", () => {
  const item = { item_id: "app/30", item_section: "others", item_title: "Add feature 30" } as const;
  it("names the bot on the button, label and status line; defaults to the global assistant", () => {
    const props = { item, draft: undefined, webhookConfigured: true, onOpen: vi.fn(), onText: vi.fn(), onClose: vi.fn(), onSend: vi.fn() };
    const { rerender } = render(<MessageAssistant {...props} bot="QA" latest={{ payload: { sent_at: "2026-11-27T09:00:00.000Z" }, status: "delivered", attempts: 1 } as any} />);
    const btn = screen.getByRole("button", { name: "Message QA about Add feature 30" });
    expect(btn.textContent).toBe("Message QA");
    expect(screen.getByText(/^Sent to QA/)).toBeTruthy();
    rerender(<MessageAssistant {...props} latest={undefined} />);
    expect(screen.getByRole("button", { name: `Message ${ASSISTANT_NAME} about Add feature 30` }).textContent).toBe(`Message ${ASSISTANT_NAME}`);
  });
});

describe("Message owner on glance rows", () => {
  it("the glance lists say Message QA on review PRs and the global assistant on waiting, ticket and other PR rows", async () => {
    const { default: App } = await import("../src/App");
    render(<App />);
    const root = (section: string, id: string) => [...document.querySelectorAll<HTMLElement>(`[data-item-section="${section}"]`)].find((e) => e.dataset.itemId === id)!;
    const label = (el: HTMLElement) => within(el).getByRole("button", { name: /^Message / }).textContent;
    expect(label(root("others", pr(30)))).toBe("Message QA");
    expect(label(root("others", pr(31)))).toBe("Message QA");
    expect(label(root("others", pr(40)))).toBe(`Message ${ASSISTANT_NAME}`);
    expect(label(root("waiting", "waiting:vendor-reply-on-the-banner"))).toBe(`Message ${ASSISTANT_NAME}`);
    expect(label(root("tickets", "PROJ-5067"))).toBe(`Message ${ASSISTANT_NAME}`);
  });
});
