// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BotPosts } from "../src/BotPosts";
import { noticeTime } from "../src/Notifications";
import type { BotPostInfo } from "../src/data/types";

const now = new Date("2026-11-26T20:00:00.000Z");
afterEach(cleanup);

const items: BotPostInfo[] = [
  { bot: "Planner", kind: "card", id: "planner-a", title: "Checkout image compression", at: "2026-11-26T18:00:00.000Z", link: "#decision/planner-a" },
  { bot: "QA", kind: "notice", id: "7", title: "Checked the page", at: "2026-11-26T17:30:00.000Z", link: null },
];

describe("BotPosts (Last post)", () => {
  it("renders one row per bot with time, and a card title as a link", () => {
    const { container } = render(<BotPosts items={items} now={now} />);
    expect(screen.getByRole("region", { name: "Last post" })).toBeTruthy();
    expect(container.querySelectorAll(".last-post")).toHaveLength(2);
    expect(screen.getByText("Planner")).toBeTruthy();
    expect(screen.getByText(noticeTime(items[0].at, now))).toBeTruthy();
    expect(screen.getByRole("link", { name: "Checkout image compression" }).getAttribute("href")).toBe("#decision/planner-a");
    expect(screen.getByText("Checked the page").closest("a")).toBeNull();
  });
  it("hides the whole section when no bot has posted", () => {
    const { container } = render(<BotPosts items={[]} now={now} />);
    expect(container.innerHTML).toBe("");
  });
});
