// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadReviewSort, REVIEW_SORT_KEY, sortReviews } from "../src/reviewSort";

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

const nums = (root: Element, rowSel: string, rowRe: RegExp) =>
  [...root.querySelectorAll(rowSel)].map((el) => el.textContent?.match(rowRe)?.[1]).filter((x): x is string => Boolean(x));
const qaSection = () => document.querySelector('[data-bot-section="QA"]')!;
const qaCards = () => nums(qaSection(), ".qa-item", /QA question (\d+)/);
const rowCells = (n: number) => [...[...qaSection().querySelectorAll(".qa-row")].find((r) => r.textContent?.includes(`QA question ${n}`))!.children].map((c) => c.textContent);
const table = () => nums(screen.getByRole("heading", { name: /Reviews waiting for your yes/ }).closest("section")!, "li", /Add feature (\d+)/);
const sortBtn = (key: "Developer" | "PR") => within(qaSection().querySelector(".qa-head")!).getByRole("button", { name: key === "PR" ? /Sort by PR number/ : /Sort by developer/ });
const stored = () => JSON.parse(window.localStorage.getItem(REVIEW_SORT_KEY)!);
const others = () => {
  const root = document.querySelector(".view.live")!;
  return [...root.querySelectorAll("section.live-group")].map((g) => [g.getAttribute("aria-label"), ...[...g.querySelectorAll("li.live-row")].map((li) => li.querySelector("a")?.getAttribute("href")?.match(/pull\/(\d+)/)?.[1])]);
};
const home = async () => {
  const { default: Tabs } = await import("../src/Tabs");
  return render(<Tabs />);
};

describe("sortReviews", () => {
  const items = [{ n: 3, a: "b" }, { n: 1, a: "B" }, { n: 2, a: "a" }, { n: 4 }];
  const key = (x: { n: number; a?: string }) => ({ number: x.n, author: x.a });
  const order = (key2: "dev" | "pr", dir: "asc" | "desc") => sortReviews(items, { key: key2, dir }, key).map((x) => x.n);
  it("sorts by developer ignoring case, ties by PR ascending, missing author as Unknown; desc reverses the primary key", () => {
    expect(order("dev", "asc")).toEqual([2, 1, 3, 4]);
    expect(order("dev", "desc")).toEqual([4, 1, 3, 2]);
    expect(order("pr", "asc")).toEqual([1, 2, 3, 4]);
    expect(order("pr", "desc")).toEqual([4, 3, 2, 1]);
  });
  it("falls back to PR ascending on old or garbage stored values", () => {
    for (const v of ["dev", "pr", "{", "null", '{"key":"x","dir":"asc"}', '{"key":"dev","dir":"up"}']) {
      window.localStorage.setItem(REVIEW_SORT_KEY, v);
      expect(loadReviewSort()).toEqual({ key: "pr", dir: "asc" });
    }
  });
});

describe("review sort labels", () => {
  it("is one panel: header cells QA, Developer, PR, N open, and rows with title, developer, #PR, status in the same columns", async () => {
    await home();
    expect(qaCards()).toEqual(["12", "21", "30", "99"]);
    expect(table()).toEqual(["12", "21", "30"]);
    const head = qaSection().querySelector(".qa-head")!;
    expect([...head.children].map((c) => c.textContent)).toEqual(["QA", "Developer", "PR▲", "4 open"]);
    expect(sortBtn("PR").getAttribute("aria-pressed")).toBe("true");
    expect(sortBtn("Developer").textContent).toBe("Developer");
    expect(qaSection().querySelectorAll(".qa-panel").length).toBe(1);
    expect(qaSection().querySelectorAll(".qa-item .card-shell").length).toBe(0);
    expect(rowCells(12)).toEqual(["QA question 12", "dev-a", "#12", "1 · Your turn"]);
    expect(rowCells(21)[1]).toBe("Dev-A");
    expect(rowCells(99)).toEqual(["QA question 99", "Unknown", "#99", "1 · Your turn"]);
    expect(qaSection().querySelector(".topic-title")!.textContent).toBe("QA question 12");
  });

  it("expands a row's chevron to show the card body inline, and collapses it again", async () => {
    await home();
    const item = () => qaSection().querySelector('.qa-item[data-topic]')!;
    const chev = () => within(item().querySelector(".qa-row")!).getByRole("button", { name: /(Expand|Collapse) QA question 12/ });
    expect(chev().getAttribute("aria-expanded")).toBe("false");
    expect(item().querySelector(".your-turn")).toBeNull();
    fireEvent.click(chev());
    expect(chev().getAttribute("aria-expanded")).toBe("true");
    expect(item().querySelector(".your-turn")).not.toBeNull();
    fireEvent.click(chev());
    expect(item().querySelector(".your-turn")).toBeNull();
  });

  it("sorts Home QA cards and the Reviews table by developer and PR, asc then desc", async () => {
    await home();
    fireEvent.click(sortBtn("Developer"));
    expect(stored()).toEqual({ key: "dev", dir: "asc" });
    expect(qaCards()).toEqual(["12", "21", "30", "99"]);
    expect(table()).toEqual(["12", "21", "30"]);
    expect(sortBtn("Developer").textContent).toBe("Developer▲");
    expect(sortBtn("PR").textContent).toBe("PR");
    fireEvent.click(sortBtn("Developer"));
    expect(stored()).toEqual({ key: "dev", dir: "desc" });
    expect(qaCards()).toEqual(["99", "30", "12", "21"]);
    expect(table()).toEqual(["30", "12", "21"]);
    expect(sortBtn("Developer").textContent).toBe("Developer▼");
    fireEvent.click(sortBtn("PR"));
    fireEvent.click(sortBtn("PR"));
    expect(stored()).toEqual({ key: "pr", dir: "desc" });
    expect(qaCards()).toEqual(["99", "30", "21", "12"]);
    expect(table()).toEqual(["30", "21", "12"]);
  });

  it("does not collapse the section when a label is clicked", async () => {
    await home();
    fireEvent.click(sortBtn("Developer"));
    expect(qaSection().querySelector(".bot-section-head")!.getAttribute("aria-expanded")).toBe("true");
    expect(qaCards().length).toBe(4);
    fireEvent.click(qaSection().querySelector(".bot-section-head")!);
    expect(qaCards().length).toBe(0);
  });

  it("remembers the choice across a remount", async () => {
    const { unmount } = await home();
    fireEvent.click(sortBtn("PR"));
    unmount();
    await home();
    expect(qaCards()).toEqual(["99", "30", "21", "12"]);
    expect(sortBtn("PR").textContent).toBe("PR▼");
  });

  it("sorts the Others' PRs tab inside its categories with the same shared choice", async () => {
    window.history.replaceState(null, "", "/#reviews");
    await home();
    expect(others()).toEqual([["Your review requested", "12", "21", "30"], ["You're involved", "3", "5", "8"]]);
    const label = (n: RegExp) => screen.getByRole("button", { name: n });
    fireEvent.click(label(/Sort by PR number/));
    expect(others()).toEqual([["Your review requested", "30", "21", "12"], ["You're involved", "8", "5", "3"]]);
    fireEvent.click(label(/Sort by developer/));
    expect(others()).toEqual([["Your review requested", "12", "21", "30"], ["You're involved", "8", "5", "3"]]);
    fireEvent.click(label(/Sort by developer/));
    expect(others()).toEqual([["Your review requested", "30", "12", "21"], ["You're involved", "3", "5", "8"]]);
  });
});
