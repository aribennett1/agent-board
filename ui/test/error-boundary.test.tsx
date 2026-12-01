// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "../src/ErrorBoundary";
import { GlanceHeader, glanceTicketOf } from "../src/GlanceHeader";
import { RichText, inline, Markdown } from "../src/markdown";

afterEach(cleanup);

function Boom(): never {
  throw new Error("boom");
}

describe("ErrorBoundary", () => {
  it("shows a fallback for the failing item and still renders its siblings", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <div>
        <p>shown before</p>
        <ErrorBoundary name="bad-item">
          <Boom />
        </ErrorBoundary>
        <p>shown after</p>
      </div>,
    );
    expect(screen.getByRole("alert").textContent).toBe("This item could not be shown.");
    expect(screen.getByText("shown before")).toBeTruthy();
    expect(screen.getByText("shown after")).toBeTruthy();
    spy.mockRestore();
  });
});

describe("GlanceHeader", () => {
  it("unwraps a nested glance.ticket and does not throw when summary is missing", () => {
    const { container } = render(
      <GlanceHeader
        glance={{
          ticket: { ticket: { id: "ROWS-4410", summary: "Approved time off shows on the timecard" } } as any,
          asking: "Whether the PTO chip should hide.",
          outcomes: [{ id: "post", happens: "Reply posted on the thread" }],
        }}
      />,
    );
    expect(container.textContent).toContain("ROWS-4410");
    expect(container.textContent).toContain("Approved time off shows on the timecard");
    expect(glanceTicketOf({ ticket: { id: "ROWS-4410", summary: "Approved time off shows on the timecard" } })?.id).toBe("ROWS-4410");

    const empty = render(<GlanceHeader glance={{ ticket: { id: "ROWS-1" } as any, asking: "x", outcomes: [{ id: "a", happens: "y" }] }} />);
    expect(empty.container.querySelector(".glance")).toBeNull();
  });
});

describe("markdown is null-safe", () => {
  it("does not throw on undefined text", () => {
    expect(inline(undefined)).toEqual([]);
    expect(inline(null)).toEqual([]);
    const { container } = render(
      <>
        <RichText text={undefined} />
        <Markdown text={undefined} />
      </>,
    );
    expect(container.textContent).toBe("");
  });
});
