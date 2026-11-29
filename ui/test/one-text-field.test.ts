// Every text box on the board goes through the one shared field (GrowingTextarea: grows, wraps, mic, Cmd/Ctrl+Enter).
// Fails on a raw <textarea> or text-type <input> (no type, or text/search/email/url/tel/password) anywhere in ui/src
// outside GrowingTextarea.tsx. Non-text inputs (checkbox, radio, range, file, hidden, ...) are fine.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "../src");
const SHARED = "GrowingTextarea.tsx";
const TEXT_TYPES = new Set(["text", "search", "email", "url", "tel", "password"]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p);
    return /\.(tsx?|jsx?)$/.test(name) ? [p] : [];
  });
}

// The raw text fields in one source file, as "file:line <tag".
function rawTextFields(file: string, src: string): string[] {
  const hits: string[] = [];
  const at = (i: number) => `${file}:${src.slice(0, i).split("\n").length}`;
  for (const m of src.matchAll(/<textarea\b/g)) hits.push(`${at(m.index!)} <textarea`);
  for (const m of src.matchAll(/createElement\(\s*["'`](textarea|input)["'`]/g)) hits.push(`${at(m.index!)} createElement(${m[1]})`);
  // An <input ...> tag up to its closing ">" that isn't inside a {...} expression; good enough for JSX attributes.
  for (const m of src.matchAll(/<input\b((?:[^>{]|\{[^}]*\})*)>/g)) {
    const type = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*["'`]([^"'`]*)["'`]\s*\})/.exec(m[1]);
    const dynamic = !type && /\btype\s*=\s*\{/.test(m[1]);
    const t = type ? (type[1] ?? type[2] ?? type[3]).toLowerCase() : undefined;
    if (dynamic || t === undefined || TEXT_TYPES.has(t)) hits.push(`${at(m.index!)} <input type=${t ?? (dynamic ? "{dynamic}" : "none")}`);
  }
  return hits;
}

describe("one shared text field", () => {
  it("has no raw <textarea> or text <input> in ui/src outside GrowingTextarea.tsx", () => {
    const hits = files(SRC)
      .filter((p) => relative(SRC, p) !== SHARED)
      .flatMap((p) => rawTextFields(relative(SRC, p), readFileSync(p, "utf8")));
    expect(hits).toEqual([]);
  });

  it("catches the shapes it guards against and lets non-text inputs through", () => {
    const src = [
      `<textarea value={a} />`,
      `<input value={b} />`,
      `<input type="search" />`,
      `<input type='password' />`,
      `<input type={"email"} onChange={(e) => f(e.target.value)} />`,
      `<input type={kind} />`,
      `document.createElement("textarea")`,
      `<input type="checkbox" checked={c} onChange={() => {}} />`,
      `<input type="range" min={0} max={1} />`,
      `<input type="file" />`,
      `<input type="hidden" />`,
    ].join("\n");
    expect(rawTextFields("x.tsx", src).map((h) => h.replace(/^x\.tsx:\d+ /, ""))).toEqual([
      "<textarea",
      "createElement(textarea)",
      "<input type=none",
      "<input type=search",
      "<input type=password",
      "<input type=email",
      "<input type={dynamic}",
    ]);
  });

  it("the shared field itself still renders a textarea", () => {
    expect(readFileSync(join(SRC, SHARED), "utf8")).toMatch(/<textarea\b/);
  });
});
