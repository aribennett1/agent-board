import { useEffect } from "react";
import { isBoardBot, type BoardBot } from "./raisedBy";

const BASE_TITLE = "Action Board";
const NEEDS_TITLE = "● Action Board";
const BASE_ICON = "/favicon.svg";

// One pie in the top-right, about 55-60% of the 32×32 icon; it may overlap the edges.
const CX = 22.5;
const CY = 9.5;
const R = 9;
const RING = 2;
const DIVIDER = 1.5;

// Clockwise from 12 o'clock. Only bots with a card waiting appear, up to these five.
export const BOT_DOT_ORDER: BoardBot[] = ["Grok Bot", "Engineer", "Planner", "QA", "dr eggbot"];

export const BOT_DOT_COLORS: Record<BoardBot, string> = {
  "Grok Bot": "#FFFFFF",
  Engineer: "#3B82F6",
  Planner: "#4DB6A0",
  QA: "#F0A040",
  "dr eggbot": "#E8484A",
};

const BASE_MARKUP = `<rect width="32" height="32" rx="7" fill="#2f4a6d"/>
  <g fill="none" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
    <path d="M7 10.5l2 2 3.5-4"/>
    <path d="M7 19.5l2 2 3.5-4"/>
    <path d="M16 10.5h9M16 19.5h9"/>
  </g>
  <path d="M7 26h18" stroke="#ffffff" stroke-opacity=".45" stroke-width="2.4" stroke-linecap="round"/>`;

function iconLink(): HTMLLinkElement | null {
  return document.querySelector("link[rel='icon']");
}

function num(n: number): string {
  return String(Math.round(n * 1000) / 1000);
}

function point(deg: number): [string, string] {
  const a = ((-90 + deg) * Math.PI) / 180;
  return [num(CX + R * Math.cos(a)), num(CY + R * Math.sin(a))];
}

// Equal pie slices clockwise from 12 o'clock, in one badge. One bot is a solid dot.
function badgeMarkup(bots: BoardBot[]): string {
  if (bots.length === 0) return "";
  if (bots.length === 1) {
    return `<circle cx="${CX}" cy="${CY}" r="${R}" fill="${BOT_DOT_COLORS[bots[0]]}" stroke="#000" stroke-width="${RING}"/>`;
  }
  const sweep = 360 / bots.length;
  const slices = bots.map((bot, i) => {
    const start = i * sweep;
    const end = (i + 1) * sweep;
    const [x1, y1] = point(start);
    const [x2, y2] = point(end);
    const large = sweep > 180 ? 1 : 0;
    return `<path d="M${CX} ${CY}L${x1} ${y1}A${R} ${R} 0 ${large} 1 ${x2} ${y2}Z" fill="${BOT_DOT_COLORS[bot]}"/>`;
  });
  const lines = bots.map((_, i) => {
    const [x, y] = point(i * sweep);
    return `<line x1="${CX}" y1="${CY}" x2="${x}" y2="${y}" stroke="#000" stroke-width="${DIVIDER}" stroke-linecap="butt"/>`;
  });
  const ring = `<circle cx="${CX}" cy="${CY}" r="${R}" fill="none" stroke="#000" stroke-width="${RING}"/>`;
  return `${slices.join("")}${lines.join("")}${ring}`;
}

// Unique waiting bots in the fixed favicon order. Unknown authors count as Grok Bot.
export function waitingFaviconBots(bots: ReadonlyArray<BoardBot | string | undefined>): BoardBot[] {
  const present = new Set<BoardBot>();
  for (const bot of bots) present.add(isBoardBot(bot) ? bot : "Grok Bot");
  return BOT_DOT_ORDER.filter((b) => present.has(b));
}

export function faviconSvg(bots: ReadonlyArray<BoardBot | string | undefined>): string {
  const ordered = waitingFaviconBots(bots);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${BASE_MARKUP}${badgeMarkup(ordered)}</svg>`;
}

export function faviconDataUrl(bots: ReadonlyArray<BoardBot | string | undefined>): string {
  return `data:image/svg+xml,${encodeURIComponent(faviconSvg(bots))}`;
}

// Draw the favicon pie and tab title from the same live board data the rest of the app uses.
export function useNeedsYouBadge(bots: ReadonlyArray<BoardBot | string | undefined>) {
  const key = waitingFaviconBots(bots).join(",");
  useEffect(() => {
    const icon = iconLink();
    if (key) {
      if (icon) icon.href = faviconDataUrl(key.split(","));
      document.title = NEEDS_TITLE;
    } else {
      if (icon) icon.href = BASE_ICON;
      document.title = BASE_TITLE;
    }
  }, [key]);
}

export const badgeTitle = { base: BASE_TITLE, needs: NEEDS_TITLE, baseIcon: BASE_ICON };
