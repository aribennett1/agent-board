// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../src/data/types";
import { isHomeQuestion } from "../src/cardLifecycle";

// Synthetic board: one real question, one statement, one Engineer handling placeholder, and one re-raised engineer-prc question.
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
  it("the shared predicate drops statements and handling placeholders, not re-raised engineer-prc questions", () => {
    expect(isHomeQuestion(card("real"))).toBe(true);
    expect(isHomeQuestion(card("x", { kind: "statement" }))).toBe(false);
    expect(isHomeQuestion(card("engineer-prc-7-111", { kind: "statement" }))).toBe(false);
    expect(isHomeQuestion(card("engineer-prc-7-222"))).toBe(true);
  });

  it("the count line and the cards include re-raised questions and hide placeholders; the data is untouched", async () => {
    const { default: Tabs } = await import("../src/Tabs");
    render(<Tabs />);
    expect(screen.getByRole("status").textContent).toBe("You have 2 things to answer across 2 topics.");
    const shown = [...document.querySelectorAll("[data-decision-id]")].map((e) => e.getAttribute("data-decision-id"));
    expect(shown).toContain("real");
    expect(shown).toContain("engineer-prc-7-222");
    expect(shown).not.toContain("engineer-prc-7-111");
    expect(shown).not.toContain("fyi");
  });
});
