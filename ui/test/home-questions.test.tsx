// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../src/data/types";
import { isHomeQuestion } from "../src/cardLifecycle";

// Synthetic board: one real question, one statement, two Engineer PR-comment placeholders (one still typed as a question).
const card = (id: string, extra: object = {}) => ({
  id, card_ref: null, question: `Question ${id}?`, what_happens_after: "Something happens.",
  options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }], created_at: "2026-11-10T09:00:00.000Z", ...extra,
});

vi.mock("../src/data/board", () => ({
  board: {
    updated_at: "2026-11-10T09:00:00.000Z",
    decisions: [
      card("real"),
      card("fyi", { kind: "statement" }),
      card("engineer-prc-7-111", { kind: "statement", raised_by: "Engineer" }),
      card("engineer-prc-7-222", { raised_by: "Engineer" }),
    ],
    glance: { waiting: [], tickets: [] },
  } satisfies Board,
}));

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("no network in tests"))));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Home lists real questions only", () => {
  it("the shared predicate drops statements and engineer-prc-* placeholders", () => {
    expect(isHomeQuestion(card("real"))).toBe(true);
    expect(isHomeQuestion(card("x", { kind: "statement" }))).toBe(false);
    expect(isHomeQuestion(card("engineer-prc-7-222"))).toBe(false);
  });

  it("the count line and the cards ignore them; the data is untouched", async () => {
    const { default: Tabs } = await import("../src/Tabs");
    render(<Tabs />);
    expect(screen.getByRole("status").textContent).toBe("You have 1 thing to answer across 1 topic.");
    const shown = [...document.querySelectorAll("[data-decision-id]")].map((e) => e.getAttribute("data-decision-id"));
    expect(shown).toContain("real");
    expect(shown.some((id) => id?.startsWith("engineer-prc-") || id === "fyi")).toBe(false);
  });
});
