// Dark-mode variant of a (sanitized) bot SVG: pure string transforms, no DOM, no React.
// Colors in fill/stroke/stop-color/color/flood-color (attributes and inline style) are remapped in HSL;
// everything else in the markup is left byte-for-byte alone. Text with no fill of its own is handled by CSS
// (`:root[data-theme="dark"] .card-svg text:not([fill])` in styles.css).

type RGBA = { r: number; g: number; b: number; a: number };
type Role = "text" | "fill" | "stroke";

/** Dark card surface (--surface in dark) and border (--border in dark). */
export const DARK_SURFACE = "#181d24";
export const DARK_BORDER = "#2d3540";

const NAMED: Record<string, string> = {
  white: "#ffffff", black: "#000000", silver: "#c0c0c0", gray: "#808080", grey: "#808080", red: "#ff0000",
  maroon: "#800000", yellow: "#ffff00", olive: "#808000", lime: "#00ff00", green: "#008000", aqua: "#00ffff",
  cyan: "#00ffff", teal: "#008080", blue: "#0000ff", navy: "#000080", fuchsia: "#ff00ff", magenta: "#ff00ff",
  purple: "#800080", orange: "#ffa500", pink: "#ffc0cb", brown: "#a52a2a", gold: "#ffd700", beige: "#f5f5dc",
  ivory: "#fffff0", lavender: "#e6e6fa", lightblue: "#add8e6", lightgreen: "#90ee90", lightgray: "#d3d3d3",
  lightgrey: "#d3d3d3", lightyellow: "#ffffe0", lightpink: "#ffb6c1", lightcyan: "#e0ffff", darkgray: "#a9a9a9",
  darkgrey: "#a9a9a9", darkblue: "#00008b", darkgreen: "#006400", darkred: "#8b0000", whitesmoke: "#f5f5f5",
  gainsboro: "#dcdcdc", aliceblue: "#f0f8ff", mintcream: "#f5fffa", honeydew: "#f0fff0", linen: "#faf0e6",
  snow: "#fffafa", skyblue: "#87ceeb", steelblue: "#4682b4", tomato: "#ff6347", coral: "#ff7f50",
  salmon: "#fa8072", crimson: "#dc143c", indigo: "#4b0082", violet: "#ee82ee", khaki: "#f0e68c",
  slategray: "#708090", slategrey: "#708090", dimgray: "#696969", dimgrey: "#696969", royalblue: "#4169e1",
  dodgerblue: "#1e90ff", forestgreen: "#228b22", seagreen: "#2e8b57", firebrick: "#b22222", orangered: "#ff4500",
  midnightblue: "#191970", darkslategray: "#2f4f4f", darkslategrey: "#2f4f4f", darkorange: "#ff8c00",
  turquoise: "#40e0d0", wheat: "#f5deb3", peachpuff: "#ffdab9", mistyrose: "#ffe4e1", lemonchiffon: "#fffacd",
};

export function parseColor(input: string): RGBA | null {
  let v = input.trim().toLowerCase();
  if (NAMED[v]) v = NAMED[v];
  let m = /^#([0-9a-f]{3,8})$/.exec(v);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = h.replace(/./g, (c) => c + c);
    if (h.length !== 6 && h.length !== 8) return null;
    return {
      r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  m = /^rgba?\(\s*([^)]+)\)$/.exec(v);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3 || parts.length > 4) return null;
    const ch = (s: string) => (s.endsWith("%") ? (parseFloat(s) / 100) * 255 : parseFloat(s));
    const [r, g, b] = parts.slice(0, 3).map(ch);
    const a = parts[3] === undefined ? 1 : parts[3].endsWith("%") ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
    if ([r, g, b, a].some((n) => !Number.isFinite(n))) return null;
    const c = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
    return { r: c(r), g: c(g), b: c(b), a: Math.max(0, Math.min(1, a)) };
  }
  return null;
}

export function rgbToHsl({ r, g, b }: RGBA): [number, number, number] {
  const R = r / 255, G = g / 255, B = b / 255;
  const max = Math.max(R, G, B), min = Math.min(R, G, B), d = max - min;
  const l = (max + min) / 2;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return [h, s, l];
}

export function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return { r: Math.round((r + m) * 255), g: Math.round((g + m) * 255), b: Math.round((b + m) * 255) };
}

const hex2 = (n: number) => n.toString(16).padStart(2, "0");
function toHex(c: { r: number; g: number; b: number }, a: number): string {
  return `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}${a < 1 ? hex2(Math.round(a * 255)) : ""}`;
}
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** Map one color for dark mode. `role`: text/color, fill (shapes, gradient stops, flood), or stroke. */
export function darkenColor(value: string, role: Role): string {
  const rgba = parseColor(value);
  if (!rgba) return value;
  const [h, s, l] = rgbToHsl(rgba);
  const out = (hh: number, ss: number, ll: number) => toHex(hslToRgb(hh, ss, ll), rgba.a);
  const grayish = s < 0.15;
  if (role === "text") {
    if (l <= 0.35) return out(h, s, clamp(1 - l, 0.88, 0.96)); // dark text -> light, same hue
    if (l < 0.55 && !grayish) return out(h, s, clamp(l + 0.25, 0.62, 0.72)); // colored labels (dark red "no") -> brighter, same hue
    return value; // white / pale / light-mid text already reads on dark
  }
  if (l >= 0.75) {
    if (role === "stroke") {
      // pale borders -> subtle dark border, keeping hue
      return grayish ? toHex(parseColor(DARK_BORDER)!, rgba.a) : out(h, clamp(s * 0.5, 0.2, 0.45), 0.34);
    }
    if (grayish) return toHex(parseColor(DARK_SURFACE)!, rgba.a); // white / pale gray -> card surface
    return out(h, clamp(s * 0.5, 0.2, 0.45), 0.26 - 0.08 * ((l - 0.75) / 0.25)); // pastel -> dark tint, same hue
  }
  if (role === "stroke") {
    if (l <= 0.35) return out(h, s, clamp(1 - l, 0.7, 0.9)); // dark outlines -> light
    return l < 0.55 ? out(h, s, l + 0.08) : value; // accents: tiny nudge up
  }
  return value; // mid/dark fills (colored boxes, dark headers) already work on a dark surface
}

const PROPS = "fill|stroke|stop-color|color|flood-color";
const SKIP = /^(none|transparent|currentcolor|inherit|initial|unset|context-fill|context-stroke|url\(.*)$/i;
const TEXT_TAGS = new Set(["text", "tspan", "textpath"]);

function roleFor(prop: string, tag: string): Role {
  if (prop === "color") return "text";
  if (prop === "stroke") return "stroke";
  if (prop === "fill" && TEXT_TAGS.has(tag)) return "text";
  return "fill";
}

function mapValue(raw: string, prop: string, tag: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*(?:!important)?\s*)$/i.exec(raw)!;
  if (!m[2] || SKIP.test(m[2])) return raw;
  return m[1] + darkenColor(m[2], roleFor(prop, tag)) + m[3];
}

const ATTR_RE = new RegExp(`(\\s)(${PROPS})(\\s*=\\s*)("([^"]*)"|'([^']*)')`, "gi");
const STYLE_ATTR_RE = /(\s)(style)(\s*=\s*)("([^"]*)"|'([^']*)')/gi;
const DECL_RE = new RegExp(`(^|;)(\\s*)(${PROPS})(\\s*:)([^;]*)`, "gi");

function darkenTag(tag: string, attrs: string): string {
  const t = tag.toLowerCase();
  const withStyle = attrs.replace(STYLE_ATTR_RE, (_all, ws, name, eq, quoted, dq, sq) => {
    const q = quoted[0];
    const css = (dq ?? sq) as string;
    const next = css.replace(DECL_RE, (_d, pre, sp, prop, colon, val) => pre + sp + prop + colon + mapValue(val, prop.toLowerCase(), t));
    return ws + name + eq + q + next + q;
  });
  return withStyle.replace(ATTR_RE, (_all, ws, prop, eq, quoted, dq, sq) => {
    const q = quoted[0];
    return ws + prop + eq + q + mapValue((dq ?? sq) as string, prop.toLowerCase(), t) + q;
  });
}

/** Dark-mode rewrite of an SVG string. Pure; non-color markup is untouched. */
export function darkenSvg(svg: string): string {
  return svg.replace(/<([a-zA-Z][\w:-]*)([^<>]*)>/g, (all, tag: string, attrs: string) => {
    if (!attrs) return all;
    const next = darkenTag(tag, attrs);
    return next === attrs ? all : `<${tag}${next}>`;
  });
}
