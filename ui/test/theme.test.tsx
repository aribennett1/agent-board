// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeToggle } from "../src/ThemeToggle";
import { initTheme, THEME_KEY } from "../src/theme";

beforeEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  document.head.innerHTML = '<meta name="theme-color" content="#ffffff">';
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("no network in tests"))));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const color = () => document.querySelector('meta[name="theme-color"]')!.getAttribute("content");

describe("theme toggle", () => {
  it("sits left of the Action Board title in the left nav", async () => {
    const { default: Tabs } = await import("../src/Tabs");
    render(<Tabs />);
    const brand = document.querySelector(".sidenav-brand")!;
    const btn = screen.getByRole("button", { name: "Switch to dark mode" });
    expect(brand.contains(btn)).toBe(true);
    expect(brand.firstElementChild).toBe(btn);
    expect(brand.textContent).toContain("Action Board");
  });

  it("switches data-theme, saves the choice, and updates the theme-color meta", () => {
    initTheme();
    render(<ThemeToggle />);
    expect(document.documentElement.dataset.theme).toBe("light");
    fireEvent.click(screen.getByRole("button", { name: "Switch to dark mode" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(window.localStorage.getItem(THEME_KEY)).toBe("dark");
    expect(color()).not.toBe("#ffffff");
    const back = screen.getByRole("button", { name: "Switch to light mode" });
    expect(back.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(back);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(window.localStorage.getItem(THEME_KEY)).toBe("light");
    expect(color()).toBe("#ffffff");
  });

  it("applies the saved theme on load, and starts light when nothing is saved", () => {
    expect(initTheme()).toBe("light");
    window.localStorage.setItem(THEME_KEY, "dark");
    expect(initTheme()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    render(<ThemeToggle />);
    expect(screen.getByRole("button", { name: "Switch to light mode" }).getAttribute("aria-pressed")).toBe("true");
  });
});
