// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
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
