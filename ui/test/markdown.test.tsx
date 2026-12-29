// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Markdown, RichText, hasFence, hasTable, inline } from "../src/markdown";
import { ContextBody } from "../src/contextBody";

const PHP = `\`\`\`php
$code = DeductionPayCode::query()->lockForUpdate()->findOrFail($id);
if (($validated['amount'] ?? $code->amount) === null) {
    throw ValidationException::withMessages(['amount' => 'An amount is required for this deduction code.']);
}
\`\`\``;

describe("hasFence", () => {
  it("detects fenced blocks and ignores inline backticks", () => {
    expect(hasFence(PHP)).toBe(true);
    expect(hasFence("See `Foo::bar()` for the check.")).toBe(false);
    expect(hasFence("Intro\n```sql\nSELECT 1;\n```")).toBe(true);
  });
});

describe("Markdown fenced code", () => {
  it("renders a php fence as a pre/code block with Dark+ highlighting", () => {
    const { container } = render(<Markdown text={PHP} />);
    const pre = container.querySelector("pre.md-code");
    expect(pre).not.toBeNull();
    expect(pre!.getAttribute("data-lang")).toBe("php");
    expect(pre!.querySelector(".md-code-lang")!.textContent).toBe("php");
    const code = pre!.querySelector("code.language-php")!;
    expect(code.textContent).toContain("DeductionPayCode::query()->lockForUpdate()");
    expect(code.textContent).toContain("ValidationException::withMessages");
    expect(code.querySelector(".hljs-variable")!.textContent).toBe("$code");
    expect(code.querySelector(".hljs-keyword")).not.toBeNull();
    expect(container.querySelector("p")).toBeNull();
  });

  it("keeps a fence nested in a list item as a code block, not flattened inline code", () => {
    const text = `- After the locked re-read, run the same required checks.\n  \`\`\`php\n  $code = DeductionPayCode::query()->lockForUpdate()->findOrFail($id);\n  \`\`\``;
    const { container } = render(<Markdown text={text} />);
    const li = container.querySelector("li")!;
    expect(li.querySelector("pre.md-code")).not.toBeNull();
    expect(li.querySelector("pre.md-code")!.textContent).toContain("lockForUpdate");
    expect(li.textContent).not.toMatch(/^php\s+\$code/);
    // The language tag is a label, not a flattened "php $code = ..." prefix.
    expect(li.querySelector("code")!.textContent!.trim().startsWith("$code")).toBe(true);
  });

  it("treats a list item that is itself a fence as a code block", () => {
    const text = `- \`\`\`php\n$code = DeductionPayCode::query()->lockForUpdate()->findOrFail($id);\n\`\`\``;
    const { container } = render(<Markdown text={text} />);
    expect(container.querySelector("li pre.md-code code")!.textContent).toContain("lockForUpdate");
    expect(container.querySelector("li pre.md-code")!.getAttribute("data-lang")).toBe("php");
  });

  it("escapes tags in code so they render as text, not elements", () => {
    const text = "```js\nconst x = \"<script>alert(1)</script>\";\n```";
    const { container } = render(<Markdown text={text} />);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("pre.md-code")!.textContent).toContain("<script>alert(1)</script>");
  });

  it("leaves an unknown language unhighlighted, still in a code block", () => {
    const { container } = render(<Markdown text={"```xyz\nfoo bar\n```"} />);
    const code = container.querySelector("pre.md-code code")!;
    expect(code.textContent).toBe("foo bar");
    expect(code.querySelector("span")).toBeNull();
  });

  it("renders inline code as a monospace code element, not a pre block", () => {
    const { container } = render(<Markdown text={"Use `lockForUpdate()` on the row."} />);
    expect(container.querySelector("pre")).toBeNull();
    const code = container.querySelector("p code")!;
    expect(code.textContent).toBe("lockForUpdate()");
  });
});

describe("RichText", () => {
  it("uses a code block for a fenced details item and inline for a plain sentence", () => {
    const fenced = render(<RichText text={PHP} k="a" />);
    expect(fenced.container.querySelector("pre.md-code")).not.toBeNull();
    expect(fenced.container.querySelector("pre.md-code code")!.textContent).toContain("lockForUpdate");
    const plain = render(<RichText text="A lock only lasts for the length of a database transaction." k="b" />);
    expect(plain.container.querySelector("pre")).toBeNull();
    expect(plain.container.textContent).toBe("A lock only lasts for the length of a database transaction.");
    expect(inline("just text", "x").join("")).toBe("just text");
  });
});

describe("unfenced code detection", () => {
  it("renders an unfenced PHP bullet as a highlighted block", () => {
    const text = `- $code = DeductionPayCode::query()->lockForUpdate()->findOrFail($id);`;
    const { container } = render(<RichText text={text} k="php-bullet" />);
    const pre = container.querySelector("pre.md-code");
    expect(pre).not.toBeNull();
    expect(pre!.querySelector("code")!.textContent).toContain("DeductionPayCode::query()->lockForUpdate()");
    expect(pre!.querySelector(".hljs-variable")!.textContent).toBe("$code");
    expect(container.textContent).not.toMatch(/^php\s+\$code/);
  });

  it("renders a bare multi-line dump as a highlighted block", () => {
    const dump = `$code = DeductionPayCode::query()->lockForUpdate()->findOrFail($id);
if (($validated['amount'] ?? $code->amount) === null) {
    throw ValidationException::withMessages(['amount' => 'An amount is required for this deduction code.']);
}`;
    const { container } = render(<RichText text={dump} k="dump" />);
    const pre = container.querySelector("pre.md-code");
    expect(pre).not.toBeNull();
    expect(pre!.querySelector("code")!.textContent).toContain("ValidationException::withMessages");
    expect(pre!.querySelector(".hljs-variable")).not.toBeNull();
    expect(pre!.querySelector(".hljs-keyword")).not.toBeNull();
  });

  it("leaves ticket links, times, and arrows as prose", () => {
    const text = "See [#1838](https://linear.app/rows/issue/1838) at 9:00 am → the next step, then go on.";
    const { container } = render(<RichText text={text} k="prose" />);
    expect(container.querySelector("pre")).toBeNull();
    expect(container.textContent).toContain("9:00 am");
    expect(container.textContent).toContain("→");
  });

  it("leaves a sentence that only mentions a Class::method as prose", () => {
    const text = "See Foo::bar() for the check after the earlier copy.";
    const { container } = render(<Markdown text={text} />);
    expect(container.querySelector("pre")).toBeNull();
    expect(container.querySelector("p")!.textContent).toBe("See Foo::bar() for the check after the earlier copy.");
  });
});

describe("inline code spans in prose", () => {
  it("keeps prose with $var and :: only inside inline spans as a paragraph", () => {
    const text = "This filters `orders` on `owner_id` and then reads `owner_id` back, so it can only return `$owner->id` or null.";
    const { container } = render(<Markdown text={text} />);
    expect(container.querySelector("pre")).toBeNull();
    expect(container.querySelector("p")!.querySelectorAll("code").length).toBe(4);
    const t2 = "Then it calls ``Foo::bar()`` and `{}` here.";
    const r2 = render(<Markdown text={t2} />);
    expect(r2.container.querySelector("pre")).toBeNull();
    expect(r2.container.querySelectorAll("p code").length).toBe(2);
  });

  it("keeps a paragraph after a real php fence as prose", () => {
    const text = "```php\n$a = 1;\n```\n\nThis then returns `$a->b` and calls `Foo::bar()` for the check.";
    const { container } = render(<Markdown text={text} />);
    expect(container.querySelectorAll("pre").length).toBe(1);
    expect(container.querySelector("p")!.textContent).toMatch(/^This then returns/);
  });

  it("still promotes a bare code line", () => {
    const { container } = render(<Markdown text={"$x = $repo->find(1);"} />);
    expect(container.querySelector("pre")).not.toBeNull();
  });
});

// Eric, Dec 14 2026: the #1838 decision card's who-wants table showed as one line of raw pipes.
const TABLE_CONTEXT = "**Bottom line:** product doesn't agree yet.\n\n| Who | Wants |\n|---|---|\n| Noah, Asli | Cancel the request |\n| Brachie | Don't cancel unless there's an exact overlap |\n\n[Slack thread](https://example.slack.com/x)";

describe("tables in card text", () => {
  it("detects a pipe table only with its separator row", () => {
    expect(hasTable(TABLE_CONTEXT)).toBe(true);
    expect(hasTable("a | b | c")).toBe(false);
    expect(hasTable("| just | one row |")).toBe(false);
  });

  it("renders a card context table as a table, with the text around it", () => {
    const { container } = render(<ContextBody text={TABLE_CONTEXT} />);
    const rows = [...container.querySelectorAll("table.md-table tr")].map((r) => [...r.children].map((c) => c.textContent));
    expect(rows).toEqual([
      ["Who", "Wants"],
      ["Noah, Asli", "Cancel the request"],
      ["Brachie", "Don't cancel unless there's an exact overlap"],
    ]);
    expect(container.textContent).not.toContain("|---|");
    expect(container.querySelector("strong")!.textContent).toBe("Bottom line:");
    expect(container.querySelector("a")!.textContent).toBe("Slack thread");
  });

  it("renders a table in RichText as a table", () => {
    const { container } = render(<RichText text={"Options:\n\n| A | B |\n|---|---|\n| 1 | 2 |"} />);
    expect(container.querySelectorAll("table.md-table td")).toHaveLength(2);
  });
});

// GB-335 follow-up, Dec 29 2026: Eric's per-bullet Notes edit used GFM ~~strikethrough~~ and showed literal tildes.
describe("GFM strikethrough", () => {
  const html = (text: string) => render(<p>{inline(text)}</p>).container.querySelector("p")!;
  const dels = (el: Element) => [...el.querySelectorAll("del")].map((d) => d.textContent);

  it("strikes at the start and in the middle of a line", () => {
    const start = html("~~gone~~ then kept");
    expect(dels(start)).toEqual(["gone"]);
    expect(start.textContent).toBe("gone then kept");
    const mid = html("keep ~~drop this~~ and keep");
    expect(dels(mid)).toEqual(["drop this"]);
    expect(mid.textContent).toBe("keep drop this and keep");
    expect(dels(html("a ~~one~~ b ~~two~~ c"))).toEqual(["one", "two"]);
  });

  it("strikes inside bold and inside link text", () => {
    const bold = html("**~~old title~~ new title**");
    expect(bold.querySelector("strong > del")!.textContent).toBe("old title");
    expect(bold.querySelector("strong")!.textContent).toBe("old title new title");
    const link = html("[~~ROWS-1~~ ROWS-2](https://x/2)");
    const a = link.querySelector("a.card-link")!;
    expect(a.getAttribute("href")).toBe("https://x/2");
    expect(a.querySelector("del")!.textContent).toBe("ROWS-1");
  });

  it("keeps bold, italic, links and code nested inside a strikethrough", () => {
    const el = html("~~**bold** and *it* and [link](https://x/l) and `a~b` and https://x/bare~~");
    const del = el.querySelector("del")!;
    expect(del.querySelector("strong")!.textContent).toBe("bold");
    expect(del.querySelector("em")!.textContent).toBe("it");
    expect(del.querySelector('a[href="https://x/l"]')!.textContent).toBe("link");
    expect(del.querySelector("code")!.textContent).toBe("a~b");
    expect(del.querySelector('a[href="https://x/bare"]')).not.toBeNull();
    expect(el.textContent).not.toContain("~~");
  });

  it("leaves literal tildes alone: inline code, ~5, ~/foo, unmatched ~~ and escaped \\~~", () => {
    const code = html("run `git log ~~x~~` now");
    expect(code.querySelector("del")).toBeNull();
    expect(code.querySelector("code")!.textContent).toBe("git log ~~x~~");
    for (const text of ["about ~5 minutes", "edit ~/foo/bar.txt", "cost ~5 to ~10", "an unmatched ~~ pair", "~~ spaced ~~", "\\~~text~~"]) {
      const el = html(text);
      expect(el.querySelector("del"), text).toBeNull();
      expect(el.textContent, text).toBe(text);
    }
  });

  it("leaves tildes in a fenced code block literal", () => {
    const { container } = render(<Markdown text={"Before ~~struck~~\n\n```\necho ~~not struck~~ ~/foo\n```"} />);
    expect(dels(container)).toEqual(["struck"]);
    const pre = container.querySelector("pre")!;
    expect(pre.querySelector("del")).toBeNull();
    expect(pre.textContent).toContain("echo ~~not struck~~ ~/foo");
  });

  it("renders in a Markdown list item and RichText", () => {
    expect(dels(render(<Markdown text={"- ~~done~~ item\n- open item"} />).container)).toEqual(["done"]);
    expect(dels(render(<RichText text={"Was ~~Friday~~ Monday."} />).container)).toEqual(["Friday"]);
  });
});
