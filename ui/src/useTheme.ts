import { useEffect, useState } from "react";
import type { Theme } from "./theme";

const current = (): Theme => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");

/** Current theme, live: follows data-theme on <html> (flipped by ThemeToggle). */
export function useTheme(): Theme {
  const [theme, setTheme] = useState<Theme>(current);
  useEffect(() => {
    const el = document.documentElement;
    const sync = () => setTheme(current());
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(el, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, []);
  return theme;
}
