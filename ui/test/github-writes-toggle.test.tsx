// @vitest-environment jsdom
// GitHub writes chip is a pause toggle (Eric, Dec 16 2026 3:36 PM ET "Can you update the UI to be a toggle?";
// 3:39 PM ET "On is paused, off is not paused. Orange when paused.").
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GithubWritesChip } from "../src/GithubWritesChip";

type W = { on: boolean; allow: string[]; held: number };
function mockServer(start: W) {
  let state = start;
  const posts: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") { const b = JSON.parse(String(init.body)); posts.push(b); state = { ...state, on: b.on, held: b.on ? 0 : state.held }; }
    return new Response(JSON.stringify(state), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  return posts;
}
const NAME = "Pause GitHub writes";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Pause GitHub writes toggle", () => {
  it("paused: the switch is on, the chip is the orange one, with the held count beside it", async () => {
    mockServer({ on: false, allow: [], held: 4 });
    render(<GithubWritesChip pollMs={60000} />);
    const sw = await screen.findByRole("switch", { name: NAME });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe("4 held");
    expect(sw.closest(".gh-writes-chip")?.className).toContain("ghw-off");
  });

  it("orange only when paused: the styles put the orange on ghw-off (paused), never on ghw-on", () => {
    const css = readFileSync(process.cwd() + "/src/styles.css", "utf8");
    expect(css).toMatch(/\.gh-writes-chip\.ghw-off \{[^}]*#b45309/);
    expect(css).not.toMatch(/\.gh-writes-chip\.ghw-on \{[^}]*#b45309/);
  });

  it("asks before un-pausing, and does nothing when Eric cancels", async () => {
    const posts = mockServer({ on: false, allow: [], held: 2 });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<GithubWritesChip pollMs={60000} />);
    fireEvent.click(await screen.findByRole("switch", { name: NAME }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(posts).toEqual([]);
    confirm.mockReturnValue(true);
    await act(async () => { fireEvent.click(screen.getByRole("switch")); });
    expect(posts).toEqual([{ on: true }]);
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("status").textContent).toBe("off");
  });

  it("pauses at once with no confirm", async () => {
    const posts = mockServer({ on: true, allow: [], held: 0 });
    const confirm = vi.spyOn(window, "confirm");
    render(<GithubWritesChip pollMs={60000} />);
    const sw = await screen.findByRole("switch", { name: NAME });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    await act(async () => { fireEvent.click(sw); });
    expect(confirm).not.toHaveBeenCalled();
    expect(posts).toEqual([{ on: false }]);
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
  });
});
