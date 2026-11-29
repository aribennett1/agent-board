// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  BOT_DOT_COLORS,
  BOT_DOT_ORDER,
  badgeTitle,
  faviconSvg,
  useNeedsYouBadge,
  waitingFaviconBots,
} from "../src/needsYouBadge";
import { isClarifying } from "../src/topics";

afterEach(() => cleanup());

function Badge({ bots }: { bots: Array<string | undefined> }) {
  useNeedsYouBadge(bots);
  return <span>ok</span>;
}

function fills(svg: string): string[] {
  return [...svg.matchAll(/<(?:path|circle)[^>]*fill="(#[0-9A-Fa-f]+)"/g)].map((m) => m[1]);
}

describe("isClarifying", () => {
  it("treats a follow-up that contains a question as clarifying, even if it does not end with ?", () => {
    expect(isClarifying("This PR already exists. what are you changing in the existing PR? doesn't it already work that way")).toBe(true);
    expect(isClarifying("Yes, push")).toBe(false);
    expect(isClarifying("See https://github.com/example/app/pull/205")).toBe(false);
  });
});

describe("waiting favicon bots", () => {
  it("keeps the fixed order, drops bots with nothing waiting, and treats an unknown author as Grok Bot", () => {
    expect(BOT_DOT_ORDER).toEqual(["Grok Bot", "Engineer", "Planner", "QA", "dr eggbot"]);
    expect(BOT_DOT_COLORS).toEqual({
      "Grok Bot": "#FFFFFF",
      Engineer: "#3B82F6",
      Planner: "#4DB6A0",
      QA: "#F0A040",
      "dr eggbot": "#E8484A",
    });
    expect(waitingFaviconBots([])).toEqual([]);
    expect(waitingFaviconBots(["QA", "Grok Bot", "QA", "Engineer"])).toEqual(["Grok Bot", "Engineer", "QA"]);
    expect(waitingFaviconBots(["dr eggbot", "Planner"])).toEqual(["Planner", "dr eggbot"]);
    expect(waitingFaviconBots([undefined, "mystery"])).toEqual(["Grok Bot"]);
  });
});

describe("favicon pie", () => {
  it("draws a solid black-bordered dot for one bot and equal clockwise slices from the top for several", () => {
    const one = faviconSvg(["QA"]);
    expect(fills(one)).toEqual(["#F0A040"]);
    expect(one).toContain('<circle cx="22.5" cy="9.5" r="9" fill="#F0A040" stroke="#000"');
    expect(one).not.toContain("A9 ");

    const two = faviconSvg(["Engineer", "Grok Bot"]);
    expect(fills(two)).toEqual(["#FFFFFF", "#3B82F6"]);
    // First slice starts at 12 o'clock (22.5, 0.5) and sweeps through the right half to (22.5, 18.5).
    expect(two).toContain(`M22.5 9.5L22.5 0.5A9 9 0 0 1 22.5 18.5Z" fill="#FFFFFF"`);
    expect(two).toContain(`M22.5 9.5L22.5 18.5A9 9 0 0 1 22.5 0.5Z" fill="#3B82F6"`);
    expect(two).toContain('stroke="#000"');

    const five = faviconSvg(["dr eggbot", "QA", "Planner", "Engineer", "Grok Bot"]);
    expect(fills(five)).toEqual(["#FFFFFF", "#3B82F6", "#4DB6A0", "#F0A040", "#E8484A"]);
    expect(five).toContain('stroke="#000"');
  });
});

describe("needs-you tab badge", () => {
  it("puts a pie favicon and a dot in the title when something needs the owner, and restores them when nothing does", () => {
    document.head.innerHTML = '<link rel="icon" href="/favicon.svg">';
    document.title = "Action Board";
    const { rerender } = render(<Badge bots={["Engineer", "Grok Bot"]} />);
    expect(document.title).toBe(badgeTitle.needs);
    const href = (document.querySelector("link[rel='icon']") as HTMLLinkElement).getAttribute("href") ?? "";
    expect(href.startsWith("data:image/svg+xml")).toBe(true);
    const svg = decodeURIComponent(href.replace(/^data:image\/svg\+xml,/, ""));
    expect(fills(svg)).toEqual(["#FFFFFF", "#3B82F6"]);
    rerender(<Badge bots={[]} />);
    expect(document.title).toBe(badgeTitle.base);
    expect((document.querySelector("link[rel='icon']") as HTMLLinkElement).getAttribute("href")).toBe(badgeTitle.baseIcon);
  });
});
