// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardNotification, Decision } from "../src/data/types";

vi.mock("../src/jumpToCard", () => ({ jumpToCard: vi.fn(() => Promise.resolve(true)), GO_HOME_EVENT: "agent-board:go-home" }));
import { jumpToCard } from "../src/jumpToCard";
import { Notifications } from "../src/Notifications";

const card = (id: string) => ({ id, title: id, question: "?", options: [], card_ref: null, created_at: "2026-12-23T20:00:00.000Z" }) as unknown as Decision;
const note = (extra: Partial<BoardNotification>): BoardNotification => ({
  id: 1, bot: "QA", text: "", next_update: null, link: null, title: null,
  created_at: "2026-12-23T20:07:09.775Z", cleared_at: null, ...extra,
});

afterEach(() => { cleanup(); vi.mocked(jumpToCard).mockClear(); });

describe("Notifications: card ids link to their card", () => {
  const qa = "Test notification from QA: Joel's remote punch email PR [#2684](https://github.com/ROWSHR/rows-backend/pull/2684) is ready for your look at 1fecc72.";
  it("the About card ref line jumps to and expands the card", () => {
    render(<Notifications items={[note({ text: qa, title: qa, link: "qa-pr-2684-ready-1fecc72" })]} decisions={[card("qa-pr-2684-ready-1fecc72")]} />);
    const ref = document.querySelector<HTMLElement>(".notice-link")!;
    expect(ref.textContent).toBe("About card qa-pr-2684-ready-1fecc72");
    const btn = ref.querySelector("button")!;
    fireEvent.click(btn);
    expect(jumpToCard).toHaveBeenCalledWith("qa-pr-2684-ready-1fecc72");
    // Clicking the link does not collapse the notice.
    expect(document.querySelector(".notice-content")!.classList.contains("open")).toBe(true);
  });
  it("a card id written in the text becomes a link; other words and refs that are not cards do not", () => {
    const text = "Answered on planner-rows-6569-intake. Not a card: made-up-card-id, nor xplanner-rows-6569-intake.";
    render(<Notifications items={[note({ text, link: "ticket:ROWS-2780" })]} decisions={[card("planner-rows-6569-intake")]} />);
    const links = [...document.querySelectorAll<HTMLElement>(".notice-content button.notice-card-link")];
    expect(links.map((b) => b.textContent)).toEqual(["planner-rows-6569-intake"]);
    fireEvent.click(links[0]);
    expect(jumpToCard).toHaveBeenCalledWith("planner-rows-6569-intake");
    expect(document.querySelector(".notice-link button")).toBeNull();
    expect(document.querySelector(".notice-link")!.textContent).toBe("About card ticket:ROWS-2780");
  });
  it("a card id inside an existing markdown link is left as it is", () => {
    const text = "See [planner-rows-6569-intake](https://example.com/x) now.";
    render(<Notifications items={[note({ text })]} decisions={[card("planner-rows-6569-intake")]} />);
    expect(document.querySelector(".notice-content button.notice-card-link")).toBeNull();
    expect(document.querySelector(".notice-content a")!.textContent).toBe("planner-rows-6569-intake");
  });
});

// Dec 24 2026 (Eric, "No link"): QA's notification linked pr:rows-backend/2718 and the feed showed "About card pr:rows-backend/2718" as plain text.
describe("Notifications: a PR ref link jumps to that PR's open card", () => {
  const PR = "https://github.com/ROWSHR/rows-backend/pull/2718";
  const qaCard = (id: string, at = "2026-12-24T21:10:00.000Z") =>
    ({ ...card(id), created_at: at, card_ref: PR, glance: { pr: { repo: "ROWSHR/rows-backend", number: 2718, link: PR } } }) as unknown as Decision;

  it("pr:<repo>/<n> links the PR's open card, labelled #<n>", () => {
    render(<Notifications items={[note({ text: "Ready for your look.", link: "pr:rows-backend/2718" })]} decisions={[card("planner-other"), qaCard("qa-pr-2718-drafts")]} />);
    const ref = document.querySelector<HTMLElement>(".notice-link")!;
    expect(ref.textContent).toBe("About PR #2718");
    fireEvent.click(ref.querySelector("button")!);
    expect(jumpToCard).toHaveBeenCalledWith("qa-pr-2718-drafts");
    expect(document.querySelector(".notice-content")!.classList.contains("open")).toBe(true);
  });

  it("mypr: refs and cards known only by their id resolve too; the newest open card wins", () => {
    const older = { ...card("qa-pr-2718-ready-aaa1111"), created_at: "2026-12-24T19:00:00.000Z" } as Decision;
    const newer = { ...card("qa-pr-2718-ready-bbb2222"), created_at: "2026-12-24T21:00:00.000Z" } as Decision;
    render(<Notifications items={[note({ link: "mypr:rows-backend/2718", text: "x" })]} decisions={[older, newer, card("qa-pr-27180-ready")]} />);
    expect(document.querySelector(".notice-link")!.textContent).toBe("About PR #2718");
    fireEvent.click(document.querySelector(".notice-link button")!);
    expect(jumpToCard).toHaveBeenCalledWith("qa-pr-2718-ready-bbb2222");
  });

  it("an answered card does not count; with no open card the ref links the GitHub PR", () => {
    const answered = { ...qaCard("qa-pr-2718-drafts"), answer: { option_id: "yes", answer_label: "Yes", answered_at: "2026-12-24T21:20:00.000Z" } } as unknown as Decision;
    render(<Notifications items={[note({ link: "pr:rows-backend/2718", text: "x" })]} decisions={[answered]} />);
    const ref = document.querySelector<HTMLElement>(".notice-link")!;
    expect(ref.querySelector("button")).toBeNull();
    expect(ref.textContent).toBe("About PR #2718");
    const a = ref.querySelector("a")!;
    expect(a.getAttribute("href")).toBe(PR);
    expect(a.getAttribute("target")).toBe("_blank");
  });

  it("a PR on another repo does not match", () => {
    render(<Notifications items={[note({ link: "pr:rows-frontend/2718", text: "x" })]} decisions={[qaCard("qa-pr-2718-drafts")]} />);
    expect(document.querySelector(".notice-link button")).toBeNull();
    expect(document.querySelector(".notice-link a")!.getAttribute("href")).toBe("https://github.com/ROWSHR/rows-frontend/pull/2718");
  });
});
