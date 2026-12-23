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
