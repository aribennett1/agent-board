// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPOSER_MAX_LINES,
  fitTextareaHeight,
  GrowingTextarea,
  textareaMaxHeight,
} from "../src/GrowingTextarea";
import { NoteBox } from "../src/ItemExpand";

afterEach(() => cleanup());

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
