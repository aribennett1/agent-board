// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Decision, ThreadEntry } from "../src/data/types";
import { CardVideo, DecisionCard } from "../src/DecisionCard";
import { NoteBox } from "../src/ItemExpand";
import { dockPopOut, poppedHolder } from "../src/popout";
import { Thread } from "../src/Thread";

// Pop-out icon beside every video on a card (Eric, Dec 25 2026 10:19 AM ET).

afterEach(() => {
  dockPopOut();
  cleanup();
});

const VIDEO = "/replies/planner-video-card-1.mp4";
const d = (extra: Partial<Decision> = {}): Decision => ({
  id: "planner-video-card",
  card_ref: null,
  context: "Planner recorded a short walkthrough of the login email timing question.",
  question: "Does this explainer cover the login email timing?",
  what_happens_after: "Planner uses the answer on the ticket.",
  options: [
    { id: "yes", label: "Yes" },
    { id: "no", label: "No" },
  ],
  created_at: "2026-11-28T19:40:00.000Z",
  ...extra,
});

const panel = () => document.querySelector<HTMLElement>(".popout-panel");
const videoButton = (root: HTMLElement) => root.querySelector<HTMLButtonElement>(".video-popout-frame > .video-popout-btn");

describe("pop-out icon beside a card's video", () => {
  it("sits beside the video, pops out that card's reply box into the shared panel, and docks back", () => {
    const { container } = render(<DecisionCard decision={d({ video: VIDEO })} index={1} onAnswer={vi.fn()} />);
    const btn = videoButton(container)!;
    expect(btn).not.toBeNull();
    expect(btn.getAttribute("aria-label")).toBe("Pop out reply box");
    expect(btn.hidden).toBe(false);
    expect(btn.parentElement!.querySelector("video.card-video")).not.toBeNull();
    // Same icon as the one by the mic.
    const mic = container.querySelector<HTMLButtonElement>(".popout-holder .popout-btn")!;
    expect(btn.querySelector("svg")!.innerHTML).toBe(mic.querySelector("svg")!.innerHTML);

    const holder = container.querySelector<HTMLElement>(".popout-holder")!;
    const field = within(holder).getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "half typed" } });
    fireEvent.click(btn);
    const p = panel()!;
    expect(p.classList.contains("is-open")).toBe(true);
    expect(poppedHolder()).toBe(holder);
    expect(holder.classList.contains("is-popped")).toBe(true);
    expect(p.contains(field)).toBe(true);
    expect(field.value).toBe("half typed");
    expect(document.querySelectorAll(".popout-panel")).toHaveLength(1);
    // While popped out the icon beside the video hides, like the one by the mic.
    expect(btn.hidden).toBe(true);

    fireEvent.click(within(p).getByRole("button", { name: "Dock" }));
    expect(poppedHolder()).toBeNull();
    expect(holder.classList.contains("is-popped")).toBe(false);
    expect(container.contains(field)).toBe(true);
    expect(field.value).toBe("half typed");
    expect(btn.hidden).toBe(false);
  });

  it("the mic-side icon and the video-side icon open the same box", () => {
    const { container } = render(<DecisionCard decision={d({ video: VIDEO })} index={1} onAnswer={vi.fn()} />);
    const holder = container.querySelector<HTMLElement>(".popout-holder")!;
    fireEvent.click(within(holder).getByRole("button", { name: "Pop out" }));
    expect(poppedHolder()).toBe(holder);
    expect(videoButton(container)!.hidden).toBe(true);
    act(() => dockPopOut());
    expect(videoButton(container)!.hidden).toBe(false);
  });

  it("picks the card's main reply box (the last one) when the card has several, and does not toggle the card", () => {
    const onToggle = vi.fn();
    const { container } = render(
      <article className="card" onClick={onToggle}>
        <h3 className="card-title">ROWS-9 plan</h3>
        <CardVideo src={VIDEO} />
        <NoteBox label="Finding note" button="Send" onSend={() => Promise.resolve(true)} />
        <NoteBox label="Reply to ROWS-9" button="Send to assistant" onSend={() => Promise.resolve(true)} />
      </article>,
    );
    fireEvent.click(videoButton(container)!);
    expect(onToggle).not.toHaveBeenCalled();
    expect(panel()!.contains(screen.getByRole("textbox", { name: "Reply to ROWS-9" }))).toBe(true);
    expect(panel()!.contains(screen.getByRole("textbox", { name: "Finding note" }))).toBe(false);
  });

  it("shows no icon beside a video on a card without a reply box", () => {
    const { container } = render(
      <article className="card">
        <CardVideo src={VIDEO} />
        <p className="panel-empty">Answered: Yes</p>
      </article>,
    );
    expect(container.querySelector("video.card-video")).not.toBeNull();
    expect(videoButton(container)!.hidden).toBe(true);
    expect(screen.queryByRole("button", { name: "Pop out reply box" })).toBeNull();
  });

  it("a thread video pops out the card's reply box under the thread", () => {
    const thread: ThreadEntry[] = [{ at: "2026-12-25T15:00:00.000Z", text: "Here is the walkthrough.", video: VIDEO } as ThreadEntry];
    const { container } = render(
      <article className="card">
        <Thread itemKey="ticket:ROWS-9" thread={thread} onSend={() => Promise.resolve(true)} />
        <NoteBox label="Reply to ROWS-9" button="Send to assistant" onSend={() => Promise.resolve(true)} />
      </article>,
    );
    const btn = videoButton(container)!;
    expect(btn.parentElement!.querySelector("video.thread-video")).not.toBeNull();
    expect(btn.hidden).toBe(false);
    fireEvent.click(btn);
    expect(panel()!.contains(screen.getByRole("textbox", { name: "Reply to ROWS-9" }))).toBe(true);
  });

  it("styles: top-right corner of the video, hidden attribute wins over the button's display", () => {
    const css = readFileSync(resolve(__dirname, "../src/styles.css"), "utf8");
    expect(css).toMatch(/\.video-popout-frame\s*\{\s*position:\s*relative;/);
    expect(css).toMatch(/\.popout-btn\.video-popout-btn\s*\{\s*top:\s*6px;\s*right:\s*6px;\s*bottom:\s*auto;/);
    expect(css).toMatch(/\.popout-btn\.video-popout-btn\[hidden\]\s*\{\s*display:\s*none;/);
  });
});
