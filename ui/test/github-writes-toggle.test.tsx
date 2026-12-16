// @vitest-environment jsdom
// GitHub writes chip is a toggle (Eric, Dec 16 2026 3:36 PM ET: "Can you update the UI to be a toggle?").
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

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("GitHub writes toggle", () => {
  it("is a labeled switch showing paused with the held count", async () => {
    mockServer({ on: false, allow: [], held: 4 });
    render(<GithubWritesChip pollMs={60000} />);
    const sw = await screen.findByRole("switch", { name: "GitHub writes" });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("status").textContent).toBe("paused · 4 held");
  });

  it("asks before switching on, and does nothing when Eric cancels", async () => {
    const posts = mockServer({ on: false, allow: [], held: 2 });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<GithubWritesChip pollMs={60000} />);
    fireEvent.click(await screen.findByRole("switch", { name: "GitHub writes" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(posts).toEqual([]);
    confirm.mockReturnValue(true);
    await act(async () => { fireEvent.click(screen.getByRole("switch")); });
    expect(posts).toEqual([{ on: true }]);
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe("on");
  });

  it("pauses at once with no confirm", async () => {
    const posts = mockServer({ on: true, allow: [], held: 0 });
    const confirm = vi.spyOn(window, "confirm");
    render(<GithubWritesChip pollMs={60000} />);
    const sw = await screen.findByRole("switch", { name: "GitHub writes" });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    await act(async () => { fireEvent.click(sw); });
    expect(confirm).not.toHaveBeenCalled();
    expect(posts).toEqual([{ on: false }]);
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
  });
});
