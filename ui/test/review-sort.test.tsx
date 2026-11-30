// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadReviewSort, REVIEW_SORT_KEY, saveReviewSort, sortReviews } from "../src/reviewSort";

const pr = (n: number) => `https://github.com/acme/app/pull/${n}`;
const card = (n: number) => ({
  id: `qa-${n}`,
  title: `QA question ${n}`,
  card_ref: null,
  context: "The service needs a decision from you on this point today.",
  question: `Decide ${n}?`,
  what_happens_after: "QA continues.",
  options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
  created_at: "2026-11-26T17:00:00.000Z",
  glance: { pr: { repo: "acme/app", number: n, link: pr(n) } },
});
// An open draft comment makes the row Needs you, so it is listed without opening "In progress".
const draft = (n: number) => ({ repo: "app", pr: n, verdict: "1 to post", comments: [{ id: "c1", severity: "low", path: "a.php", line: 1, body: "Rename.", status: "pending" }] });
const other = (n: number, author: string, who = "Your review requested") => ({ title: `Add feature ${n}`, author, who, repo: "app", number: n, state: "ready", ci: "none", link: pr(n) });

vi.mock("../src/data/board", () => ({
  board: {
    updated_at: "2026-11-27T09:00:00.000Z",
    // 99 has no entry in the PR list, so its author is unknown.
    decisions: [30, 12, 99, 21].map(card),
    reviews: [30, 12, 21].map(draft),
    glance: { waiting: [], tickets: [], others: [other(30, "dev-b"), other(12, "dev-a"), other(21, "Dev-A"), other(8, "dev-b", "Mentioned"), other(5, "dev-c", "Mentioned"), other(3, "", "Mentioned")] },
  },
}));

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.stubEnv("ACTION_BOARD_WEBHOOK_CONFIGURED", "");
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("no network in tests"))));
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// Document order of the PR numbers and developer headings inside a container.
const flow = (root: Element, rowSel: string, rowRe: RegExp) =>
  [...root.querySelectorAll(`.author-head, ${rowSel}`)]
    .map((el) => (el.classList.contains("author-head") ? `# ${el.textContent}` : el.textContent?.match(rowRe)?.[1]))
    .filter((x): x is string => Boolean(x));
const qaCards = () => flow(document.querySelector('[data-bot-section="QA"]')!, "[data-topic]", /QA question (\d+)/);
const table = () => flow(screen.getByRole("heading", { name: /Reviews waiting for your yes/ }).closest("section")!, "li", /Add feature (\d+)/);
const pick = (name: string) => fireEvent.click(screen.getAllByRole("button", { name })[0]);

describe("sortReviews", () => {
  it("sorts by number, or groups by author A-Z ignoring case, missing author under Unknown", () => {
    const items = [{ n: 3, a: "b" }, { n: 1, a: "B" }, { n: 2, a: "a" }, { n: 4 }];
    const key = (x: { n: number; a?: string }) => ({ number: x.n, author: x.a });
    expect(sortReviews(items, "pr", key)).toEqual([{ items: [items[1], items[2], items[0], items[3]] }]);
    expect(sortReviews(items, "dev", key).map((g) => [g.heading, g.items.map((x) => x.n)])).toEqual([["a", [2]], ["B", [1, 3]], ["Unknown", [4]]]);
  });
});

describe("review questions sort and group by developer or PR number", () => {
  it("defaults to PR number in both places", async () => {
    const { default: Tabs } = await import("../src/Tabs");
    render(<Tabs />);
    expect(qaCards()).toEqual(["12", "21", "30", "99"]);
    expect(table()).toEqual(["12", "21", "30"]);
    expect(document.querySelector(".author-head")).toBeNull();
  });

  it("groups by developer on Home cards and the Reviews table, and remembers the choice", async () => {
    const { default: Tabs } = await import("../src/Tabs");
    const { unmount } = render(<Tabs />);
    pick("By developer");
    expect(window.localStorage.getItem(REVIEW_SORT_KEY)).toBe("dev");
    expect(qaCards()).toEqual(["# dev-a", "12", "21", "# dev-b", "30", "# Unknown", "99"]);
    expect(table()).toEqual(["# dev-a", "12", "21", "# dev-b", "30"]);
    expect(within(document.querySelector(".review-sort")!).getByRole("button", { name: "By developer" }).getAttribute("aria-pressed")).toBe("true");
    unmount();

    render(<Tabs />);
    expect(qaCards()).toEqual(["# dev-a", "12", "21", "# dev-b", "30", "# Unknown", "99"]);
    pick("By PR number");
    expect(window.localStorage.getItem(REVIEW_SORT_KEY)).toBe("pr");
    expect(qaCards()).toEqual(["12", "21", "30", "99"]);
  });

  it("falls back to PR number when localStorage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    expect(loadReviewSort()).toBe("pr");
    expect(() => saveReviewSort("dev")).not.toThrow();
    vi.restoreAllMocks();
  });

  it("sorts the Others' PRs tab inside its categories, or by developer, with the same shared choice", async () => {
    window.history.replaceState(null, "", "/#reviews");
    const { default: Tabs } = await import("../src/Tabs");
    render(<Tabs />);
    const others = () => {
      const root = document.querySelector(".view.live")!;
      return [...root.querySelectorAll("section.live-group")].map((g) => [g.getAttribute("aria-label"), ...[...g.querySelectorAll("li.live-row")].map((li) => li.querySelector("a")?.getAttribute("href")?.match(/pull\/(\d+)/)?.[1])]);
    };
    expect(others()).toEqual([["Your review requested", "12", "21", "30"], ["You're involved", "3", "5", "8"]]);
    pick("By developer");
    expect(window.localStorage.getItem(REVIEW_SORT_KEY)).toBe("dev");
    expect(others()).toEqual([["dev-a", "12", "21"], ["dev-b", "8", "30"], ["dev-c", "5"], ["Unknown", "3"]]);
    pick("By PR number");
    expect(others()[0]).toEqual(["Your review requested", "12", "21", "30"]);
  });
});
