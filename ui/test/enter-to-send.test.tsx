// @vitest-environment jsdom
// Keyboard sending for the two free-text boxes: the Message your assistant composer and a decision card's own-answer
// field. Both are growing textareas. Enter adds a newline. Cmd+Enter or Ctrl+Enter takes the same path as the button:
// one POST, same payload shape, newlines kept.
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../src/data/types";
import { STORAGE_KEY } from "../src/delivery";

const HOOK = "/__ab/webhook"; // every send goes through the server route

const decision = (id: string, extra: object = {}) => ({
  id,
  card_ref: "PROJ-1",
  question: "Same question?",
  what_happens_after: "Something happens.",
  options: [
    { id: "yes", label: "Yes" },
    { id: "no", label: "No" },
  ],
  created_at: "2026-11-10T09:00:00.000Z",
  ...extra,
});

vi.mock("../src/data/board", () => ({
  board: {
    updated_at: "2026-11-10T09:00:00.000Z",
    decisions: [decision("s1"), decision("s2"), decision("m1", { multiSelect: true }), decision("m2", { multiSelect: true })],
    glance: {
      waiting: [
        { title: "Item A", who: "ops" },
        { title: "Item B", who: "ops" },
      ],
      tickets: [],
    },
  } satisfies Board,
}));

let posted: Record<string, unknown>[];

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
  posted = [];
  vi.stubEnv("ACTION_BOARD_WEBHOOK_CONFIGURED", "1");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (url === HOOK) {
        posted.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ status: 200 }), { status: 200 });
      }
      if (url === "/__ab/delivery-log") return new Response(null, { status: 204 });
      throw new Error("no network in tests");
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function renderApp() {
  const { default: App } = await import("../src/App");
  render(<App />);
}

// fireEvent returns false when a handler called preventDefault, i.e. the browser would not insert a newline.
const key = (el: HTMLElement, init: KeyboardEventInit & { keyCode?: number } = {}) => {
  let notPrevented = true;
  act(() => void (notPrevented = fireEvent.keyDown(el, { key: "Enter", code: "Enter", ...init })));
  return notPrevented;
};
const flush = () => act(async () => {});
// Drops the fields that differ between two sends of the same thing.
const shape = (p: Record<string, unknown>, ...drop: string[]) => Object.fromEntries(Object.entries(p).filter(([k]) => !drop.includes(k)));

describe("Message your assistant composer: keyboard", () => {
  const item = (title: string) => [...document.querySelectorAll<HTMLElement>("[data-item-section=waiting]")].find((e) => e.textContent!.includes(title))!;
  const open = (title: string) => {
    const w = within(item(title));
    fireEvent.click(w.getByRole("button", { name: /^Message your assistant about/ }));
    return { field: w.getByRole("textbox") as HTMLTextAreaElement, w };
  };

  it("shows the keyboard hint, tied to the field", async () => {
    await renderApp();
    const { field } = open("Item A");
    const hint = document.getElementById(field.getAttribute("aria-describedby")!)!;
    expect(hint.textContent).toBe("Enter for a new line, Cmd+Enter or Ctrl+Enter to send");
    expect(hint.className).toBe("hint");
  });

  it("the composer is a wrapping growing textarea", async () => {
    await renderApp();
    const { field } = open("Item A");
    expect(field.tagName).toBe("TEXTAREA");
    expect(field.wrap).not.toBe("off");
    expect(field.className.split(/\s+/)).toEqual(expect.arrayContaining(["growing-input", "composer-input"]));
    expect(field.rows).toBe(3);
  });

  it("Cmd+Enter and Ctrl+Enter send once, with the same payload shape as the Send button, newlines kept", async () => {
    await renderApp();
    const a = open("Item A");
    fireEvent.change(a.field, { target: { value: "  first line\nsecond line  " } });
    await act(async () => fireEvent.click(a.w.getByRole("button", { name: "Send to assistant" })));
    await flush();
    expect(posted).toHaveLength(1);

    const b = open("Item B");
    fireEvent.change(b.field, { target: { value: "  first line\nsecond line  " } });
    expect(key(b.field, { metaKey: true })).toBe(false);
    // A second chord after the first sends nothing more.
    key(b.field, { ctrlKey: true });
    await flush();
    expect(posted).toHaveLength(2);

    const [viaButton, viaEnter] = posted;
    expect(Object.keys(viaEnter)).toEqual(Object.keys(viaButton));
    expect(viaEnter.text).toBe("first line\nsecond line");
    expect(viaEnter.message_id).not.toBe(viaButton.message_id);
    expect(shape(viaEnter, "message_id", "sent_at", "item_id", "item_title")).toEqual(shape(viaButton, "message_id", "sent_at", "item_id", "item_title"));
    expect(viaEnter.item_title).toBe("Item B");
  });

  it("Cmd+Enter twice in a row before delivery delivers once (the composer locks on the first)", async () => {
    await renderApp();
    const { field } = open("Item A");
    fireEvent.change(field, { target: { value: "once" } });
    key(field, { metaKey: true });
    expect(field.readOnly).toBe(true);
    key(field, { metaKey: true });
    await flush();
    expect(posted).toHaveLength(1);
  });

  it("plain Enter, Shift+Enter and Alt+Enter leave the newline to the browser and do not send", async () => {
    await renderApp();
    const { field } = open("Item A");
    fireEvent.change(field, { target: { value: "line one" } });
    expect(key(field)).toBe(true);
    expect(key(field, { shiftKey: true })).toBe(true);
    expect(key(field, { altKey: true })).toBe(true);
    await flush();
    expect(posted).toHaveLength(0);
    expect(field.value).toBe("line one");
  });

  it("does not send while an IME is composing", async () => {
    await renderApp();
    const { field } = open("Item A");
    fireEvent.change(field, { target: { value: "にほん" } });
    expect(key(field, { isComposing: true })).toBe(true);
    expect(key(field, { keyCode: 229 })).toBe(true);
    expect(key(field, { isComposing: true, metaKey: true })).toBe(true);
    await flush();
    expect(posted).toHaveLength(0);
    expect(field.value).toBe("にほん");
  });

  it("Cmd+Enter on empty or whitespace-only text does nothing", async () => {
    await renderApp();
    const { field } = open("Item A");
    expect(key(field, { metaKey: true })).toBe(false);
    fireEvent.change(field, { target: { value: "  \n\t " } });
    expect(key(field, { ctrlKey: true })).toBe(false);
    await flush();
    expect(posted).toHaveLength(0);
    expect(field.value).toBe("  \n\t ");
    expect(field.readOnly).toBe(false);
  });
});

describe("Decision card own answer: keyboard", () => {
  const card = (id: string) => within(document.querySelector<HTMLElement>(`[data-decision-id="${id}"]`)!);
  const input = (id: string) => card(id).getByRole("textbox", { name: "Your own answer" }) as HTMLTextAreaElement;

  it("the own-answer field is a wrapping growing textarea", async () => {
    await renderApp();
    const field = input("s1");
    expect(field.tagName).toBe("TEXTAREA");
    expect(field.wrap).not.toBe("off");
    expect(field.className.split(/\s+/)).toEqual(expect.arrayContaining(["growing-input", "custom-input"]));
  });

  it("Cmd+Enter sends once, with the same payload as Send to assistant, newlines kept", async () => {
    await renderApp();
    fireEvent.change(input("s1"), { target: { value: "  Ask Sage\nthen wait  " } });
    await act(async () => fireEvent.click(card("s1").getByRole("button", { name: "Send to assistant" })));
    fireEvent.change(input("s2"), { target: { value: "  Ask Sage\nthen wait  " } });
    const field = input("s2");
    expect(key(field, { metaKey: true })).toBe(false);
    // The card is gone after the first send; a repeat on the detached field sends nothing more.
    key(field, { ctrlKey: true });
    await flush();

    expect(posted).toHaveLength(2);
    const [viaButton, viaEnter] = posted;
    expect(Object.keys(viaEnter)).toEqual(Object.keys(viaButton));
    expect(viaEnter).toMatchObject({ decision_id: "s2", answer: "custom", answer_label: "Ask Sage\nthen wait", custom_text: "Ask Sage\nthen wait" });
    expect(shape(viaEnter, "decision_id", "answered_at")).toEqual(shape(viaButton, "decision_id", "answered_at"));
  });

  it("on a multi-select card, Cmd+Enter sends the custom text exactly as Send to assistant does, ignoring picked options", async () => {
    await renderApp();
    for (const id of ["m1", "m2"]) {
      fireEvent.click(card(id).getByRole("button", { name: "Yes" }));
      fireEvent.change(input(id), { target: { value: "Both later\nnot now" } });
    }
    await act(async () => fireEvent.click(within(input("m1").closest("form") as HTMLElement).getByRole("button", { name: "Send to assistant" })));
    key(input("m2"), { ctrlKey: true });
    await flush();

    expect(posted).toHaveLength(2);
    const [viaButton, viaEnter] = posted;
    expect(viaEnter).toMatchObject({ decision_id: "m2", answer: "custom", custom_text: "Both later\nnot now" });
    expect(shape(viaEnter, "decision_id", "answered_at")).toEqual(shape(viaButton, "decision_id", "answered_at"));
  });

  it("plain Enter, Shift+Enter or Alt+Enter do not send", async () => {
    await renderApp();
    const field = input("s1");
    fireEvent.change(field, { target: { value: "Ask Sage" } });
    expect(key(field)).toBe(true);
    for (const mod of ["shiftKey", "altKey"]) expect(key(field, { [mod]: true })).toBe(true);
    await flush();
    expect(posted).toHaveLength(0);
    expect(field.value).toBe("Ask Sage");
    expect(document.querySelector('[data-decision-id="s1"]')).not.toBeNull();
  });

  it("does not send while an IME is composing", async () => {
    await renderApp();
    const field = input("s1");
    fireEvent.change(field, { target: { value: "にほん" } });
    key(field, { isComposing: true });
    key(field, { keyCode: 229 });
    key(field, { isComposing: true, metaKey: true });
    await flush();
    expect(posted).toHaveLength(0);
    expect(document.querySelector('[data-decision-id="s1"]')).not.toBeNull();
  });

  it("Cmd+Enter on empty or whitespace-only text does nothing", async () => {
    await renderApp();
    const field = input("s1");
    key(field, { metaKey: true });
    fireEvent.change(field, { target: { value: "   \t " } });
    key(field, { ctrlKey: true });
    await flush();
    expect(posted).toHaveLength(0);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(document.querySelector('[data-decision-id="s1"]')).not.toBeNull();
  });
});
