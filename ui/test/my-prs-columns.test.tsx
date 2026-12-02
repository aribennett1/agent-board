// @vitest-environment jsdom
// The My PRs columns drag to resize, and the widths are remembered like the sidebar and In flight sizes.
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MyPrs } from "../src/LiveLists";
import type { FeedPr } from "../src/liveLists";
import { clampCol, COL_MAX, COLUMNS, MAIN_COL, COLUMNS_KEY, defaultWidths, gridColumns, loadColumns, minTableWidth } from "../src/columns";

if (typeof window.PointerEvent === "undefined") {
  class PointerEventPolyfill extends MouseEvent {
    pointerId: number;
    pointerType: string;
    isPrimary: boolean;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? "mouse";
      this.isPrimary = init.isPrimary ?? true;
    }
  }
  window.PointerEvent = PointerEventPolyfill as unknown as typeof PointerEvent;
}

const pr = (n: number): FeedPr => ({
  repo: "rows-backend", number: n, title: `Change ${n}`, link: `https://github.com/ROWSHR/rows-backend/pull/${n}`, author: "me", who: "Involves you", state: "ready", ci: "passing",
  my_status: { stage: "ready", blockers: [{ who: "reviewers", label: "Waiting on reviewers" }], stalled: null, unattended: null }, updated_at: new Date().toISOString(),
});
const ok = { fetched_at: "2026-12-02T17:00:00.000Z", github: { ok: true } };
const handle = (label: string) => document.querySelector<HTMLElement>(`[aria-label="Resize the ${label} column"]`)!;
const cols = () => document.querySelector<HTMLElement>(".ghpr-scroll")!.style.getPropertyValue("--ghpr-cols");
const widthOf = (id: string) => Number(cols().split(" ")[COLUMNS.findIndex((c) => c.id === id)].replace("px", ""));
const pointer = (el: HTMLElement, name: "pointerdown" | "pointermove" | "pointerup", x: number) =>
  act(() => { el.dispatchEvent(new PointerEvent(name, { pointerId: 1, pointerType: "mouse", button: 0, clientX: x, bubbles: true })); });

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  document.body.style.userSelect = "";
  document.body.style.cursor = "";
});

describe("column widths model", () => {
  it("clamps to each column's minimum and the shared maximum; a saved value outside that is clamped on load; junk falls back to the defaults", () => {
    expect(clampCol("tier", 1)).toBe(COLUMNS.find((c) => c.id === "tier")!.min);
    expect(clampCol("tier", 9999)).toBe(COL_MAX);
    expect(clampCol("tier", Number.NaN)).toBe(84);
    window.localStorage.setItem(COLUMNS_KEY, JSON.stringify({ tier: 9999, ci: 3, qa: "wide" }));
    expect(loadColumns(window.localStorage)).toMatchObject({ tier: COL_MAX, ci: COLUMNS.find((c) => c.id === "ci")!.min, qa: 50 });
    window.localStorage.setItem(COLUMNS_KEY, "not json");
    expect(loadColumns(window.localStorage)).toEqual(defaultWidths());
  });

  it("Comments is wide enough for its label: the default is the new width and a saved narrower one is clamped up", () => {
    const c = COLUMNS.find((x) => x.id === "comments")!;
    expect(defaultWidths().comments).toBe(90);
    window.localStorage.setItem(COLUMNS_KEY, JSON.stringify({ comments: 76 }));
    expect(loadColumns(window.localStorage).comments).toBe(c.min);
    expect(c.min).toBeGreaterThan(76);
  });

  it("the grid lists every column in order and the table's minimum width grows with the widths", () => {
    expect(gridColumns(defaultWidths()).split(" ")).toHaveLength(COLUMNS.length);
    expect(minTableWidth({ ...defaultWidths(), tier: 220 })).toBe(minTableWidth(defaultWidths()) + 136);
  });
});

describe("resizing the My PRs columns", () => {
  it("has a handle on every column's right edge, the PR column's too", () => {
    render(<MyPrs items={[pr(1)]} meta={ok} />);
    expect(document.querySelectorAll(".ghpr-head .col-resize")).toHaveLength(COLUMNS.length + 1);
    expect(handle("PR")).toBeTruthy();
    expect(handle("Tier").getAttribute("role")).toBe("separator");
  });

  it("dragging a handle widens that column, in every group at once, and remembers it on release", () => {
    const eric = { ...pr(2), my_status: { ...pr(2).my_status!, blockers: [{ who: "eric" as const, label: "Answer: x" }] } };
    render(<MyPrs items={[pr(1), eric]} meta={ok} />);
    expect(widthOf("tier")).toBe(84);
    const h = handle("Tier");
    pointer(h, "pointerdown", 500);
    pointer(h, "pointermove", 580);
    expect(widthOf("tier")).toBe(164);
    expect(window.localStorage.getItem(COLUMNS_KEY)).toBeNull(); // saved on release, not on every move
    pointer(h, "pointerup", 580);
    expect(JSON.parse(window.localStorage.getItem(COLUMNS_KEY)!).tier).toBe(164);
    expect(document.querySelectorAll(".ghpr-head")).toHaveLength(2);
    cleanup();
    render(<MyPrs items={[pr(1)]} meta={ok} />);
    expect(widthOf("tier")).toBe(164);
  });

  it("dragging the PR handle widens the PR column and the table's minimum, and remembers it", () => {
    render(<MyPrs items={[pr(1)]} meta={ok} />);
    const el = () => document.querySelector<HTMLElement>(".ghpr-scroll")!.style;
    const num = (v: string) => Number(el().getPropertyValue(v).replace("px", ""));
    const [main, min] = [num("--ghpr-main"), num("--ghpr-min")];
    expect(main).toBe(MAIN_COL.width);
    const h = handle("PR");
    pointer(h, "pointerdown", 300);
    pointer(h, "pointermove", 360);
    pointer(h, "pointerup", 360);
    expect(num("--ghpr-main") - main).toBe(60);
    expect(num("--ghpr-min") - min).toBe(60);
    expect(JSON.parse(window.localStorage.getItem(COLUMNS_KEY)!).pr).toBe(main + 60);
  });

  it("will not shrink a column below its minimum", () => {
    render(<MyPrs items={[pr(1)]} meta={ok} />);
    const h = handle("CI");
    pointer(h, "pointerdown", 500);
    pointer(h, "pointermove", 0);
    pointer(h, "pointerup", 0);
    expect(widthOf("ci")).toBe(COLUMNS.find((c) => c.id === "ci")!.min);
  });

  it("double-click resets one column; the arrow keys nudge it and save", () => {
    window.localStorage.setItem(COLUMNS_KEY, JSON.stringify({ tier: 300, ci: 100 }));
    render(<MyPrs items={[pr(1)]} meta={ok} />);
    expect([widthOf("tier"), widthOf("ci")]).toEqual([300, 100]);
    fireEvent.doubleClick(handle("Tier"));
    expect([widthOf("tier"), widthOf("ci")]).toEqual([84, 100]);
    fireEvent.keyDown(handle("CI"), { key: "ArrowRight" });
    expect(widthOf("ci")).toBe(112);
    fireEvent.keyDown(handle("CI"), { key: "ArrowLeft" });
    fireEvent.keyDown(handle("CI"), { key: "ArrowLeft" });
    expect(widthOf("ci")).toBe(88);
    expect(JSON.parse(window.localStorage.getItem(COLUMNS_KEY)!)).toMatchObject({ tier: 84, ci: 88 });
  });

  it("the table scrolls sideways instead of squeezing the PR column: its minimum width follows the widths", () => {
    render(<MyPrs items={[pr(1)]} meta={ok} />);
    const before = Number(document.querySelector<HTMLElement>(".ghpr-scroll")!.style.getPropertyValue("--ghpr-min").replace("px", ""));
    const h = handle("Waiting on");
    pointer(h, "pointerdown", 100);
    pointer(h, "pointermove", 220);
    pointer(h, "pointerup", 220);
    const after = Number(document.querySelector<HTMLElement>(".ghpr-scroll")!.style.getPropertyValue("--ghpr-min").replace("px", ""));
    expect(after - before).toBe(120);
  });
});
