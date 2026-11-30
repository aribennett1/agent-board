// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { promoteBareCode } from "../src/bareCode";
import { Markdown } from "../src/markdown";

const PROSE = [
  "Each widget is evaluated via measure($widget, $size), so the total is stale and the save fails even though the stock exists.",
  "Past-date check blocks valid orders (High). Each line is measured via check($stock, $seconds), so the figure is stale.",
  "store() and update() call audit ->log() inside DB::afterCommit, after Helper sync. Same on dev.",
  "src/routes/jobs.php:64: Schedule::command('app:sync-things')->daily().",
  "$total = $items['sum'] ?? $row->sum, and once the fix merges, $row->sum is negative for a refund.",
  "Throw abort(422, $message) in OrderService and OrderWriter",
  "[Label](https://example.test/x#1): lineCount(Row $row, int $n), so the @var local is gone.",
];

describe("prose that mentions code stays prose", () => {
  it.each(PROSE)("%s", (line) => {
    expect(promoteBareCode(line)).toBe(line);
    const { container } = render(<Markdown text={line} />);
    expect(container.querySelector("pre")).toBeNull();
    expect(container.querySelector("p")).not.toBeNull();
  });

  it("a For-you / context paragraph with $var or :: is a <p>, not <pre>", () => {
    const { container } = render(<Markdown text={PROSE[0] + "\n\n" + PROSE[2]} className="md review-context" />);
    expect(container.querySelectorAll("pre")).toHaveLength(0);
    expect(container.querySelectorAll("p")).toHaveLength(2);
  });

  it("list items mentioning code stay prose", () => {
    const { container } = render(<Markdown text={`- ${PROSE[0]}\n- ${PROSE[2]}`} />);
    expect(container.querySelector("pre")).toBeNull();
  });

  it("genuine statements and multi-line code are still promoted", () => {
    expect(promoteBareCode("$x = $a['k'] ?? throw new \\LogicException('missing after validation');")).toMatch(/^```php/);
    expect(promoteBareCode("$total = $price * $qty; // sum the values for all rows")).toMatch(/^```php/);
    const multi = "if ($a) {\n    return $b->c();\n}";
    expect(promoteBareCode(multi)).toBe("```php\n" + multi + "\n```");
  });
});

describe("code blocks wrap instead of scrolling sideways", () => {
  const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
  const CODE = [".md-code", ".md-code code", ".draft-body", ".item-ci pre", ".item-changes pre", ".edit-diff-line"];

  it("one shared rule gives every code-block selector pre-wrap + overflow-wrap:anywhere", () => {
    const shared = rules.find((r) => CODE.every((s) => r.sel.split(",").map((x) => x.trim()).includes(s)));
    expect(shared).toBeDefined();
    expect(shared!.body).toMatch(/white-space:\s*pre-wrap/);
    expect(shared!.body).toMatch(/overflow-wrap:\s*anywhere/);
    expect(shared!.body).toMatch(/overflow-x:\s*visible/);
  });

  it("no other rule re-enables nowrap or horizontal scroll on code-block selectors", () => {
    for (const r of rules) {
      const sels = r.sel.split(",").map((x) => x.trim());
      if (!sels.some((s) => CODE.includes(s))) continue;
      expect(r.body).not.toMatch(/white-space:\s*pre\s*;/);
      expect(r.body).not.toMatch(/overflow(-x)?:\s*(auto|scroll)/);
    }
  });

  it("inline code chips may break", () => {
    expect(rules.some((r) => /(^|,)\s*\.md code\s*(,|$)/.test(r.sel) && /overflow-wrap:\s*anywhere/.test(r.body))).toBe(true);
  });
});
