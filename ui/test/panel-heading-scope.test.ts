// Panel section headings (small grey capitals) style only a panel's own <h3>, never a card title inside a panel,
// e.g. a card's header on its own page (#decision/<id>), which sits in .panel.focus-body.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const CSS = readFileSync(join(__dirname, "../src/styles.css"), "utf8");

describe("panel heading styles", () => {
  it("target only a panel's direct <h3>", () => {
    expect(CSS).not.toMatch(/\.panel\s+h3/);
    expect(CSS).toMatch(/\.panel > h3/);
  });
});
