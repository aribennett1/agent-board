// Light/dark theme: saved in localStorage, applied as data-theme on <html>. index.html runs the same read before first paint.
export type Theme = "light" | "dark";
export const THEME_KEY = "ab-theme";
const META_COLOR: Record<Theme, string> = { light: "#ffffff", dark: "#111418" };

export function readTheme(): Theme {
  try {
    return localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", META_COLOR[theme]);
}

export function saveTheme(theme: Theme): void {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Storage blocked: the choice lasts for this page only.
  }
}

/** Apply the saved theme; returns it. */
export function initTheme(): Theme {
  const theme = readTheme();
  applyTheme(theme);
  return theme;
}
