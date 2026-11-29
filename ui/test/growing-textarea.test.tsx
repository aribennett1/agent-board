// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPOSER_MAX_LINES,
  fitTextareaHeight,
  GrowingTextarea,
  textareaMaxHeight,
} from "../src/GrowingTextarea";
import { NoteBox } from "../src/ItemExpand";
import type { Recognition } from "../src/MicButton";

const w = window as unknown as { webkitSpeechRecognition?: unknown; SpeechRecognition?: unknown };
afterEach(() => {
  cleanup();
  delete w.webkitSpeechRecognition;
  delete w.SpeechRecognition;
});

class FakeRecognition implements Recognition {
  static last: FakeRecognition | null = null;
  continuous = false;
  interimResults = false;
  lang = "";
  onresult: Recognition["onresult"] = null;
  onend: Recognition["onend"] = null;
  onerror: Recognition["onerror"] = null;
  start = vi.fn();
  stop = vi.fn(() => this.onend?.());
  abort = vi.fn();
  constructor() {
    FakeRecognition.last = this;
  }
  hear(transcript: string) {
    const result = Object.assign([{ transcript }], { isFinal: true });
    this.onresult?.({ resultIndex: 0, results: [result] as never });
  }
}

function Controlled({ initial = "", onSubmit }: { initial?: string; onSubmit?: () => void }) {
  const [text, setText] = useState(initial);
  return <GrowingTextarea value={text} onChange={setText} onSubmit={onSubmit} aria-label="Answer" placeholder="Say it" autoFocus />;
}

const metrics = { lineHeight: 20, paddingY: 20, borderY: 2, boxSizing: "border-box" };

describe("fitTextareaHeight", () => {
  it("grows to the content height and caps at 12 lines, then scrolls", () => {
    expect(COMPOSER_MAX_LINES).toBe(12);
    expect(textareaMaxHeight(metrics, 12)).toBe(262);

    const el = document.createElement("textarea");
    document.body.append(el);
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 80 });
    fitTextareaHeight(el, 12, metrics);
    expect(el.style.height).toBe("80px");
    expect(el.style.maxHeight).toBe("262px");
    expect(el.style.overflowY).toBe("hidden");

    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 800 });
    fitTextareaHeight(el, 12, metrics);
    expect(el.style.height).toBe("262px");
    expect(el.style.overflowY).toBe("auto");
    el.remove();
  });
});

describe("GrowingTextarea", () => {
  const key = (el: HTMLElement, init: KeyboardEventInit & { keyCode?: number } = {}) => {
    let notPrevented = true;
    act(() => void (notPrevented = fireEvent.keyDown(el, { key: "Enter", code: "Enter", ...init })));
    return notPrevented;
  };

  it("wraps text and leaves Enter to insert a newline", () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    render(<GrowingTextarea value="hello" onChange={onChange} onSubmit={onSubmit} aria-label="Answer" />);
    const field = screen.getByRole("textbox", { name: "Answer" }) as HTMLTextAreaElement;
    expect(field.tagName).toBe("TEXTAREA");
    expect(field.wrap).not.toBe("off");
    expect(field.className.split(/\s+/)).toContain("growing-input");
    expect(key(field)).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("Cmd+Enter and Ctrl+Enter call onSubmit, and IME Enter does not", () => {
    const onSubmit = vi.fn();
    render(<GrowingTextarea value="hello" onChange={() => {}} onSubmit={onSubmit} aria-label="Answer" />);
    const field = screen.getByRole("textbox", { name: "Answer" });
    expect(key(field, { metaKey: true })).toBe(false);
    expect(key(field, { ctrlKey: true })).toBe(false);
    expect(onSubmit).toHaveBeenCalledTimes(2);
    onSubmit.mockClear();
    expect(key(field, { isComposing: true, metaKey: true })).toBe(true);
    expect(key(field, { keyCode: 229, ctrlKey: true })).toBe(true);
    expect(key(field, { shiftKey: true })).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("GrowingTextarea as the board's one text field", () => {
  it("grows with its text: height follows the content on every change", () => {
    const heights = [40, 120];
    const proto = HTMLTextAreaElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
    Object.defineProperty(proto, "scrollHeight", { configurable: true, get: () => heights[0] });
    try {
      render(<Controlled initial="one line" />);
      const field = screen.getByRole("textbox", { name: "Answer" }) as HTMLTextAreaElement;
      expect(field.style.height).toBe("40px");
      expect(field.style.maxHeight).not.toBe("");
      heights.shift();
      fireEvent.change(field, { target: { value: "one\ntwo\nthree\nfour\nfive" } });
      expect(field.style.height).toBe("120px");
      expect(field.style.overflowY).toBe("hidden"); // under the 12-line cap: no scrollbar
    } finally {
      if (desc) Object.defineProperty(proto, "scrollHeight", desc);
      else delete (proto as unknown as Record<string, unknown>).scrollHeight;
    }
  });

  it("keeps placeholder and autofocus", () => {
    render(<Controlled />);
    const field = screen.getByRole("textbox", { name: "Answer" }) as HTMLTextAreaElement;
    expect(field.placeholder).toBe("Say it");
    expect(document.activeElement).toBe(field);
  });

  it("shows the mic in the field when the browser supports speech recognition", () => {
    w.webkitSpeechRecognition = FakeRecognition;
    render(<Controlled />);
    const field = screen.getByRole("textbox", { name: "Answer" });
    const wrap = field.closest(".mic-wrap") as HTMLElement;
    expect(wrap).toBeTruthy();
    expect(wrap.querySelector("button.mic-btn")).toBe(screen.getByRole("button", { name: "Voice typing" }));
  });

  it("hides the mic button when the browser has no speech recognition", () => {
    render(<Controlled />);
    expect(screen.getByRole("textbox", { name: "Answer" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /voice typing/i })).toBeNull();
    expect(document.querySelector(".mic-btn")).toBeNull();
  });

  it("dictation appends into the box and never submits", () => {
    w.webkitSpeechRecognition = FakeRecognition;
    const onSubmit = vi.fn();
    render(<Controlled initial="Ship it" onSubmit={onSubmit} />);
    const field = screen.getByRole("textbox", { name: "Answer" }) as HTMLTextAreaElement;
    field.blur();
    fireEvent.click(screen.getByRole("button", { name: "Voice typing" }));
    act(() => FakeRecognition.last!.hear("after the tests pass"));
    expect(field.value).toBe("Ship it after the tests pass");
    fireEvent.click(screen.getByRole("button", { name: "Stop voice typing" }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("Cmd+Enter / Ctrl+Enter submit, Enter alone does not, and no onSubmit means Cmd+Enter is left alone", () => {
    const onSubmit = vi.fn();
    render(<Controlled initial="hi" onSubmit={onSubmit} />);
    const field = screen.getByRole("textbox", { name: "Answer" });
    expect(fireEvent.keyDown(field, { key: "Enter" })).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Enter", metaKey: true });
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    cleanup();
    render(<GrowingTextarea value="x" onChange={() => {}} aria-label="Plain" />);
    expect(fireEvent.keyDown(screen.getByRole("textbox", { name: "Plain" }), { key: "Enter", metaKey: true })).toBe(true);
  });

  it("mic={false} renders the bare textarea", () => {
    w.webkitSpeechRecognition = FakeRecognition;
    render(<GrowingTextarea value="" onChange={() => {}} mic={false} aria-label="Bare" />);
    expect(screen.getByRole("textbox", { name: "Bare" }).closest(".mic-wrap")).toBeNull();
    expect(screen.queryByRole("button", { name: "Voice typing" })).toBeNull();
  });
});

describe("NoteBox", () => {
  it("Cmd+Enter sends the typed text with newlines kept", async () => {
    const onSend = vi.fn(async () => true);
    render(<NoteBox label="Your answer" onSend={onSend} />);
    const field = screen.getByRole("textbox", { name: "Your answer" }) as HTMLTextAreaElement;
    expect(field.className.split(/\s+/)).toEqual(expect.arrayContaining(["growing-input", "note-input"]));
    fireEvent.change(field, { target: { value: "line one\nline two" } });
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter", code: "Enter", metaKey: true });
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("line one\nline two");
  });

  it("plain Enter does not send", async () => {
    const onSend = vi.fn(async () => true);
    render(<NoteBox label="Your answer" onSend={onSend} />);
    const field = screen.getByRole("textbox", { name: "Your answer" });
    fireEvent.change(field, { target: { value: "keep this" } });
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter", code: "Enter" });
    });
    expect(onSend).not.toHaveBeenCalled();
  });
});
