import { describe, expect, it } from "vitest";
import { clampInflight, INFLIGHT_DEFAULT, INFLIGHT_KEY, loadInflight, maxInflight, saveInflight } from "../src/inflightHeight";

const memory = (init: Record<string, string> = {}) => {
  const store = { ...init };
  return { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, store };
};

describe("maxInflight / clampInflight", () => {
  it("is the content height when it fits, else what the viewport leaves", () => {
    expect(maxInflight(100, 1000, 50)).toBe(100);
    expect(maxInflight(900, 1000, 50)).toBe(1000 - 50 - 8 - 80);
    expect(maxInflight(0, 1000, 50)).toBe(1000 - 50 - 8 - 80);
    expect(maxInflight(500, 100, 50)).toBe(0);
  });
  it("clamps to 0..max and tolerates non-finite input", () => {
    expect(clampInflight(-5, 300)).toBe(0);
    expect(clampInflight(999, 300)).toBe(300);
    expect(clampInflight(120.4, 300)).toBe(120);
    expect(clampInflight(Number.NaN, 1000)).toBe(INFLIGHT_DEFAULT);
  });
});

describe("inflight persistence", () => {
  it("round-trips {height, last}", () => {
    const s = memory();
    saveInflight({ height: 0, last: 200 }, s);
    expect(loadInflight(s)).toEqual({ height: 0, last: 200 });
  });
  it("treats a legacy bare number as both", () => {
    expect(loadInflight(memory({ [INFLIGHT_KEY]: "180" }))).toEqual({ height: 180, last: 180 });
  });
  it("tolerates missing, invalid, and partial values", () => {
    const none = { height: null, last: null };
    expect(loadInflight(memory())).toEqual(none);
    expect(loadInflight(memory({ [INFLIGHT_KEY]: "nope" }))).toEqual(none);
    expect(loadInflight(memory({ [INFLIGHT_KEY]: "-4" }))).toEqual(none);
    expect(loadInflight(memory({ [INFLIGHT_KEY]: '{"height":"x","last":90}' }))).toEqual({ height: null, last: 90 });
    expect(loadInflight({ getItem: () => { throw new Error("blocked"); } })).toEqual(none);
  });
});
