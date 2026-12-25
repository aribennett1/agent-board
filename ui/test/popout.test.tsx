// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Decision } from "../src/data/types";
import { DecisionCard } from "../src/DecisionCard";
import { NoteBox } from "../src/ItemExpand";
import { clampPosition, dockPopOut, initialPosition, poppedHolder } from "../src/popout";

afterEach(() => {
  dockPopOut();
  cleanup();

});

function Cards({ onSend }: { onSend?: (card: string, text: string) => Promise<boolean> }) {
  const [, force] = useState(0);
  return (
    <div>
      <button type="button" onClick={() => force((n) => n + 1)}>refresh</button>
      {["ROWS-1 plan", "ROWS-2 plan"].map((title) => (
        <article className="card" key={title}>
          <h3 className="card-title">{title}</h3>
          <NoteBox label={`Reply to ${title}`} button="Send to assistant" onSend={(t) => onSend?.(title, t) ?? Promise.resolve(true)} />
        </article>
      ))}
    </div>
  );
}

const panel = () => document.querySelector<HTMLElement>(".popout-panel");

describe("pop-out position", () => {
  it("clamps so the header stays on screen", () => {
    const view = { w: 1000, h: 800 };
    const size = { w: 400, h: 200 };
    expect(clampPosition({ x: -500, y: -50 }, size, view)).toEqual({ x: 0, y: 0 });
    expect(clampPosition({ x: 5000, y: 5000 }, size, view)).toEqual({ x: 880, y: 764 });
    expect(clampPosition({ x: 300, y: 200 }, size, view)).toEqual({ x: 300, y: 200 });
  });
  it("opens near the box's place on the card", () => {
    expect(initialPosition({ left: 120, top: 300 }, { w: 400, h: 200 }, { w: 1000, h: 800 })).toEqual({ x: 120, y: 300 });
  });
});

describe("pop-out reply box", () => {
  it("puts a Pop out button on each reply box, and pops the box out with its mic, send button and card title", () => {
    render(<Cards />);
    const buttons = screen.getAllByRole("button", { name: "Pop out" });
    expect(buttons).toHaveLength(2);
    const field = screen.getByRole("textbox", { name: "Reply to ROWS-1 plan" }) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "my draft" } });
    fireEvent.click(buttons[0]);
    const p = panel()!;
    expect(p.classList.contains("is-open")).toBe(true);
    expect(p.querySelector(".popout-title")!.textContent).toBe("ROWS-1 plan");
    expect(p.contains(field)).toBe(true);
    expect(field.value).toBe("my draft");
    expect(p.querySelector(".mic-btn, textarea")).not.toBeNull();
    expect(p.textContent).toContain("Send to assistant");
    expect(screen.getByText(/Reply box popped out/)).toBeTruthy();
  });

  it("keeps the draft and the same field across board refreshes, and docks back with the text", () => {
    render(<Cards />);
    const field = screen.getByRole("textbox", { name: "Reply to ROWS-1 plan" }) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "half typed" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Pop out" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "refresh" }));
    fireEvent.click(screen.getByRole("button", { name: "refresh" }));
    expect(panel()!.contains(field)).toBe(true);
    expect(poppedHolder()!.contains(field)).toBe(true);
    fireEvent.change(field, { target: { value: "half typed and more" } });
    fireEvent.click(panel()!.querySelector(".popout-dock")!);
    expect(panel()!.classList.contains("is-open")).toBe(false);
    const card = screen.getByRole("textbox", { name: "Reply to ROWS-1 plan" }) as HTMLTextAreaElement;
    expect(card).toBe(field);
    expect(card.value).toBe("half typed and more");
    expect(card.closest("article")!.querySelector(".card-title")!.textContent).toBe("ROWS-1 plan");
  });

  it("only one box floats at a time: popping out another docks the first and keeps its draft", () => {
    render(<Cards />);
    const a = screen.getByRole("textbox", { name: "Reply to ROWS-1 plan" }) as HTMLTextAreaElement;
    const b = screen.getByRole("textbox", { name: "Reply to ROWS-2 plan" }) as HTMLTextAreaElement;
    fireEvent.change(a, { target: { value: "draft A" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Pop out" })[0]);
    fireEvent.click(screen.getAllByRole("button", { name: "Pop out" }).find((x) => !panel()!.contains(x))!);
    expect(document.querySelectorAll(".popout-panel")).toHaveLength(1);
    expect(panel()!.contains(b)).toBe(true);
    expect(panel()!.contains(a)).toBe(false);
    expect(a.value).toBe("draft A");
    expect(a.closest("article")!.querySelector(".card-title")!.textContent).toBe("ROWS-1 plan");
  });

  it("sends through the card's own handler and docks after a successful send", async () => {
    const sent: [string, string][] = [];
    render(<Cards onSend={async (c, t) => { sent.push([c, t]); return true; }} />);
    const b = screen.getByRole("textbox", { name: "Reply to ROWS-2 plan" }) as HTMLTextAreaElement;
    fireEvent.click(screen.getAllByRole("button", { name: "Pop out" })[1]);
    fireEvent.change(b, { target: { value: "answer from the floating box" } });
    fireEvent.click([...panel()!.querySelectorAll("button")].find((x) => x.textContent === "Send to assistant")!);
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toEqual([["ROWS-2 plan", "answer from the floating box"]]);
    expect(panel()!.classList.contains("is-open")).toBe(false);
  });

  it("stays popped out when the send fails, keeping the text", async () => {
    render(<Cards onSend={async () => false} />);
    const b = screen.getByRole("textbox", { name: "Reply to ROWS-2 plan" }) as HTMLTextAreaElement;
    fireEvent.click(screen.getAllByRole("button", { name: "Pop out" })[1]);
    fireEvent.change(b, { target: { value: "keep me" } });
    fireEvent.click([...panel()!.querySelectorAll("button")].find((x) => x.textContent === "Send to assistant")!);
    await new Promise((r) => setTimeout(r, 20));
    expect(panel()!.classList.contains("is-open")).toBe(true);
    expect(b.value).toBe("keep me");
  });

  it("docks when its card goes away", () => {
    const { unmount } = render(<Cards />);
    fireEvent.click(screen.getAllByRole("button", { name: "Pop out" })[0]);
    expect(panel()!.classList.contains("is-open")).toBe(true);
    unmount();
    expect(panel()!.classList.contains("is-open")).toBe(false);
  });
});

// Eric, Dec 25 2026: popped out, the field fills the whole panel and the buttons sit in one row under it. jsdom does
// not lay out flex boxes, so this checks the structure (buttons after the field, in .popout-actions) and the CSS rules.
const CSS = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
function rule(selector: string): string {
  const out: string[] = [];
  for (const m of CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (m[1].split(",").map((s) => s.trim()).includes(selector)) out.push(m[2]);
  }
  return out.join(";").replace(/\s+/g, " ");
}

const decision = (): Decision => ({
  id: "home-shift",
  card_ref: null,
  context: "A shift was called out today.",
  question: "Home today: flag a called-out shift",
  what_happens_after: "Planner flags it.",
  options: [],
  raised_by: "Planner",
  created_at: "2026-12-25T09:00:00.000Z",
});

describe("popped-out layout: field fills the panel, buttons in a row underneath", () => {
  it("puts the decision card's send button and bot picker after the field in a right-aligned row, only while popped out", () => {
    const { container } = render(<DecisionCard decision={decision()} index={1} onAnswer={vi.fn()} enableSendTo />);
    const field = screen.getByRole("textbox", { name: "Your own answer" }) as HTMLTextAreaElement;
    const form = field.closest<HTMLElement>("form.custom")!;
    const send = within(form).getByRole("button", { name: "Send to Planner" });
    const picker = form.querySelector("select.recipient-picker")!;
    const actions = send.closest(".popout-actions")!;
    expect(actions).not.toBeNull();
    expect(actions.contains(picker)).toBe(true);
    // Order: field first, then the row; send button before the picker (same left-to-right order as on the card).
    expect(field.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(send.compareDocumentPosition(picker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Docked: no popped-out state, the box stays on the card.
    const holder = form.closest(".popout-holder")!;
    expect(holder.classList.contains("is-popped")).toBe(false);
    expect(container.contains(form)).toBe(true);

    fireEvent.click(within(form).getByRole("button", { name: "Pop out" }));
    expect(holder.classList.contains("is-popped")).toBe(true);
    expect(panel()!.contains(form)).toBe(true);
    expect(panel()!.querySelector(".popout-holder.is-popped > form.custom > .mic-wrap > textarea")).toBe(field);
    expect(panel()!.querySelector(".popout-holder.is-popped > form.custom > .popout-actions > button")).toBe(send);

    dockPopOut();
    expect(holder.classList.contains("is-popped")).toBe(false);
    expect(container.contains(form)).toBe(true);
  });

  it("styles: docked row unchanged, popped-out box is a column with a growing field and a right-aligned button row", () => {
    // Docked, the wrapper is layout-transparent, so the buttons stay in the card's row.
    expect(rule(".popout-actions")).toMatch(/display: contents/);
    expect(rule(".custom")).toMatch(/display: flex/);
    // Popped out: the box is a column that fills the panel.
    const box = rule(".popout-holder.is-popped > *");
    expect(box).toMatch(/display: flex/);
    expect(box).toMatch(/flex-direction: column/);
    expect(box).toMatch(/flex: 1 1 auto/);
    expect(box).toMatch(/width: 100%/);
    // The field (and its mic wrapper) take all the width and the room left above the buttons.
    expect(rule(".popout-holder.is-popped .mic-wrap.inline")).toMatch(/max-width: none/);
    expect(rule(".popout-holder.is-popped .mic-wrap.inline")).toMatch(/flex: 1 1 auto/);
    expect(rule(".popout-holder.is-popped textarea")).toMatch(/flex: 1 0 auto/);
    expect(rule(".popout-holder.is-popped textarea")).toMatch(/width: 100%/);
    // One row of buttons under the field, right-aligned, for every kind of box.
    for (const row of [".popout-actions", ".composer-actions", ".note-actions", ".draft-actions"]) {
      const r = rule(`.popout-holder.is-popped ${row}`);
      expect(r, row).toMatch(/display: flex/);
      expect(r, row).toMatch(/justify-content: flex-end/);
      expect(r, row).toMatch(/flex: none/);
    }
    // Every popped-out rule is scoped to the popped-out holder, so docked boxes look exactly as before.
    for (const m of CSS.matchAll(/([^{}]+)\{/g)) {
      const sel = m[1].trim();
      if (/is-popped/.test(sel) && !/is-popped-slot/.test(sel)) {
        for (const s of sel.split(",")) expect(s.trim()).toMatch(/^\.popout-holder\.is-popped\b/);
      }
    }
  });

  it("the ticket note and Slack revise boxes also put their Send button in the row under the field", () => {
    const tickets = readFileSync(resolve(process.cwd(), "src/LiveLists.tsx"), "utf8");
    expect(tickets).toMatch(/<form className="ticket-note"[\s\S]*?<GrowingTextarea[\s\S]*?<div className="popout-actions">\s*<button type="submit"/);
    const slack = readFileSync(resolve(process.cwd(), "src/SlackDraft.tsx"), "utf8");
    expect(slack).toMatch(/className="custom slack-revise"[\s\S]*?<GrowingTextarea[\s\S]*?<div className="popout-actions">\s*<button type="submit"/);
  });
});
