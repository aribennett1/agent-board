// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CardSvg } from "../src/DecisionCard";
import { sanitizeSvg } from "../src/sanitizeSvg";
import { darkenSvg, parseColor, rgbToHsl } from "../src/svgTheme";

const hsl = (c: string) => rgbToHsl(parseColor(c)!);
const hueDiff = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
const fillOf = (svg: string, tag = "rect") => new RegExp(`<${tag}[^>]*?fill="([^"]+)"`).exec(svg)![1];

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
});

describe("darkenSvg", () => {
  for (const [name, c] of [["blue", "#dbeafe"], ["yellow", "#fef3c7"], ["red", "#fee2e2"]]) {
    it(`light ${name} fill becomes a dark tint of the same hue`, () => {
      const out = fillOf(darkenSvg(`<svg><rect fill="${c}"/></svg>`));
      const [h0] = hsl(c), [h1, s1, l1] = hsl(out);
      expect(hueDiff(h0, h1)).toBeLessThan(5);
      expect(l1).toBeLessThan(0.3);
      expect(l1).toBeGreaterThan(0.15);
      expect(s1).toBeGreaterThan(0.15);
    });
  }

  it("white and pale gray backgrounds become the dark surface", () => {
    for (const c of ["white", "#fff", "#ffffff", "#f3f4f6", "rgb(255,255,255)"]) {
      expect(fillOf(darkenSvg(`<svg><rect fill="${c}"/></svg>`))).toBe("#181d24");
    }
  });

  it("dark text becomes light; light text stays", () => {
    const l = (c: string) => hsl(fillOf(darkenSvg(`<svg><text fill="${c}">a</text></svg>`), "text"))[2];
    expect(l("#1f2937")).toBeGreaterThan(0.85);
    expect(l("black")).toBeGreaterThan(0.85);
    expect(darkenSvg(`<svg><text fill="#fff">a</text></svg>`)).toBe(`<svg><text fill="#fff">a</text></svg>`);
  });

  it("colored mid-dark labels get brighter but keep their hue", () => {
    for (const c of ["#b91c1c", "#15803d"]) {
      const out = hsl(fillOf(darkenSvg(`<svg><text fill="${c}">no</text></svg>`), "text"));
      expect(hueDiff(out[0], hsl(c)[0])).toBeLessThan(4);
      expect(out[2]).toBeGreaterThan(0.6);
    }
  });

  it("dark fills (colored headers) stay dark", () => {
    expect(darkenSvg(`<svg><rect fill="#1e3a8a"/></svg>`)).toBe(`<svg><rect fill="#1e3a8a"/></svg>`);
  });

  it("accent strokes keep their hue", () => {
    for (const c of ["#ef4444", "#f59e0b", "#22c55e", "#3b82f6"]) {
      const out = darkenSvg(`<svg><rect stroke="${c}"/></svg>`).match(/stroke="([^"]+)"/)![1];
      expect(hueDiff(hsl(c)[0], hsl(out)[0])).toBeLessThan(4);
      expect(hsl(out)[2]).toBeGreaterThanOrEqual(hsl(c)[2] - 0.01);
      expect(hsl(out)[2] - hsl(c)[2]).toBeLessThan(0.12);
    }
  });

  it("converts inline style colors", () => {
    const out = darkenSvg(`<svg><rect style="fill:#fef3c7;stroke:#f59e0b;stroke-width:2"/><text style="fill: #1f2937 !important; font-size:12px">x</text></svg>`);
    const style = /<rect style="([^"]+)"/.exec(out)![1];
    expect(hsl(/fill:(#\w+)/.exec(style)![1])[2]).toBeLessThan(0.3);
    expect(style).toContain("stroke-width:2");
    expect(out).toMatch(/<text style="fill: #[0-9a-f]{6} !important; font-size:12px">/);
    expect(hsl(/<text style="fill: (#\w+)/.exec(out)![1])[2]).toBeGreaterThan(0.85);
  });

  it("leaves none / url / currentColor / transparent alone", () => {
    const src = `<svg><rect fill="none" stroke="currentColor"/><rect fill="url(#g)" stroke="transparent" style="fill:url(#g);stroke:none"/></svg>`;
    expect(darkenSvg(src)).toBe(src);
  });

  it("handles rgb(), rgba() and named colors", () => {
    expect(hsl(fillOf(darkenSvg(`<svg><rect fill="rgb(219, 234, 254)"/></svg>`)))[2]).toBeLessThan(0.3);
    expect(fillOf(darkenSvg(`<svg><rect fill="lightblue"/></svg>`))).not.toBe("lightblue");
    expect(hsl(fillOf(darkenSvg(`<svg><text fill="navy">x</text></svg>`), "text"))[2]).toBeGreaterThan(0.85);
    expect(fillOf(darkenSvg(`<svg><rect fill="rgba(255,255,255,0.5)"/></svg>`))).toBe("#181d2480");
  });

  it("changes nothing but colors", () => {
    const src = `<svg viewBox="0 0 10 10" width="100"><g id="a" opacity="0.5"><rect x="1" y="2" fill="#dbeafe" data-fill="#fff"/><text x="3" font-size="9">hi #fff fill="white"</text></g></svg>`;
    const out = darkenSvg(src);
    expect(out.replace(/#[0-9a-f]{6}/g, "#")).toBe(src.replace(/#dbeafe/, "#"));
    expect(out).toContain('data-fill="#fff"');
  });

  it("is stable on a second pass for text/fills", () => {
    const once = darkenSvg(`<svg><rect fill="#dbeafe"/><text fill="#111">a</text></svg>`);
    expect(darkenSvg(once)).toBe(once);
  });
});

describe("CardSvg theming", () => {
  const raw = `<svg viewBox="0 0 10 10"><rect fill="#dbeafe" stroke="#3b82f6"></rect></svg>`;

  it("light mode renders exactly the sanitized svg; dark follows the toggle live", async () => {
    const { container } = render(<CardSvg src={raw} />);
    const box = container.querySelector(".card-svg")!;
    expect(box.innerHTML).toBe(sanitizeSvg(raw));
    act(() => {
      document.documentElement.dataset.theme = "dark";
    });
    await waitFor(() => expect(box.innerHTML).not.toContain("#dbeafe"));
    expect(hsl(fillOf(box.innerHTML))[2]).toBeLessThan(0.3);
    act(() => {
      document.documentElement.dataset.theme = "light";
    });
    await waitFor(() => expect(box.innerHTML).toBe(sanitizeSvg(raw)));
  });

  it("starts dark when the page is already dark", () => {
    document.documentElement.dataset.theme = "dark";
    const { container } = render(<CardSvg src={raw} />);
    expect(container.querySelector(".card-svg")!.innerHTML).not.toContain("#dbeafe");
  });
});
