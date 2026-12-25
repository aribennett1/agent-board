// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CardShell } from "../src/CardShell";
import { COLLAPSE_STORAGE_KEY } from "../src/collapse";
import { Conversation } from "../src/Conversation";
import { DecisionCard } from "../src/DecisionCard";
import { ReviewDrafts } from "../src/ReviewDrafts";
import { buildTopics } from "../src/topics";
import type { Board, Decision, ReviewDraft } from "../src/data/types";

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

const shell = (props: Partial<Parameters<typeof CardShell>[0]> = {}) =>
  render(
    <CardShell
      id="s1"
      className="card"
      data-decision-id="s1"
      label="card Ship it"
      header={
        <>
          <span className="bot-pill">QA</span>
          <span className="t">Ship it</span>
          <span className="group">Your turn</span>
        </>
      }
      {...props}
    >
      <p>BODY-TEXT</p>
    </CardShell>,
  );

const decision: Decision = {
  id: "merge-42",
  title: "Merge PR 42",
  raised_by: "QA",
  card_ref: null,
  question: "Merge now or wait?",
  what_happens_after: "The assistant merges it.",
  options: [
    { id: "merge", label: "Merge now" },
    { id: "wait", label: "Wait" },
  ],
  created_at: "2026-11-10T09:00:00.000Z",
};

describe("CardShell", () => {
  it("the chevron collapses to the header line and expands again", () => {
    shell();
    const card = document.querySelector('[data-decision-id="s1"]')!;
    expect(card.tagName).toBe("ARTICLE");
    expect(screen.getByText("BODY-TEXT")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Collapse card Ship it" }));
    expect(screen.queryByText("BODY-TEXT")).toBeNull();
    expect(card.classList.contains("is-collapsed")).toBe(true);
    expect(card.textContent).toBe("QAShip itYour turn");
    expect(card.querySelector(".card-shell-head > .collapse-chevron:first-child")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Expand card Ship it" }));
    expect(screen.getByText("BODY-TEXT")).toBeTruthy();
    expect(card.classList.contains("is-collapsed")).toBe(false);
  });

  it("keeps the collapsed state in localStorage across a remount", () => {
    shell();
    fireEvent.click(screen.getByRole("button", { name: /Collapse/ }));
    expect(JSON.parse(window.localStorage.getItem(COLLAPSE_STORAGE_KEY)!)["card:s1"]).toBe(true);
    cleanup();
    shell();
    expect(screen.queryByText("BODY-TEXT")).toBeNull();
  });

  it("defaultCollapsed starts collapsed until toggled", () => {
    shell({ defaultCollapsed: true });
    expect(screen.queryByText("BODY-TEXT")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Expand/ }));
    expect(screen.getByText("BODY-TEXT")).toBeTruthy();
  });
});

describe("nested CardShell", () => {
  const nestedShell = (innerTitle: string, extra?: ReactNode) =>
    render(
      <CardShell id="outer" data-topic="t1" label="Ship it" title={<span className="t">Ship it</span>} titleText="Ship it">
        <CardShell
          id="inner"
          data-decision-id="inner"
          label={`card ${innerTitle}`}
          title={<h3 className="card-title" id="t-inner"><span className="bot-pill">QA</span> {innerTitle}</h3>}
          titleText={innerTitle}
          header={extra}
          articleProps={({ titleShown }) => ({ "aria-labelledby": titleShown ? "t-inner q-inner" : "q-inner" })}
        >
          <p id="q-inner">INNER-BODY</p>
        </CardShell>
      </CardShell>,
    );

  it("has one chevron in total and shows the title once; the outer chevron folds the whole thing", () => {
    nestedShell(" ship  IT! ", <span className="chip">CHIP</span>);
    expect(document.querySelectorAll(".collapse-chevron")).toHaveLength(1);
    expect(screen.getAllByText(/ship\s+it/i)).toHaveLength(1);
    expect(document.querySelector(".bot-pill")).toBeNull();
    const inner = document.querySelector<HTMLElement>('[data-decision-id="inner"]')!;
    expect(inner.tagName).toBe("ARTICLE");
    expect(inner.classList.contains("is-nested")).toBe(true);
    // Other header extras stay; aria-labelledby points only at what is on the page.
    expect(inner.querySelector(".card-shell-head")!.textContent).toBe("CHIP");
    expect(inner.getAttribute("aria-labelledby")).toBe("q-inner");
    expect(document.getElementById("q-inner")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Collapse Ship it" }));
    expect(screen.queryByText("INNER-BODY")).toBeNull();
  });

  it("ignores a stored collapsed state and keeps a title that differs from the outer one", () => {
    window.localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify({ "card:inner": true }));
    nestedShell("Rerun CI");
    expect(screen.getByText("INNER-BODY")).toBeTruthy();
    expect(document.querySelectorAll(".collapse-chevron")).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "QA Rerun CI" })).toBeTruthy();
    expect(document.querySelector('[data-decision-id="inner"]')!.getAttribute("aria-labelledby")).toBe("t-inner q-inner");
  });

  it("Home: a topic card around its DecisionCard shows one chevron and the title once", () => {
    const board = {
      decisions: [{ ...decision, id: "qa-7", title: "CI rerun", question: "Rerun CI?" }],
    } as unknown as Pick<Board, "decisions" | "details" | "asks" | "ticket_summaries">;
    const topics = buildTopics(board, { "decision:qa-7": { label: "CI rerun" } }, () => true);
    expect(topics[0].label).toBe("CI rerun");
    const noop = async () => true;
    render(<Conversation topics={topics} onOpen={() => {}} onAnswerThread={noop} onAnswerPlan={noop} onAnswerDecision={() => {}} chrome={{}} />);
    const topic = document.querySelector<HTMLElement>('[data-topic="decision:qa-7"]')!;
    const card = topic.querySelector<HTMLElement>('[data-decision-id="qa-7"]')!;
    expect(card).toBeTruthy();
    expect(topic.querySelectorAll(".collapse-chevron")).toHaveLength(1);
    // The title is in the topic header only, not again in the decision card inside it.
    expect(topic.querySelector(":scope > .card-shell-head")!.textContent).toContain("CI rerun");
    expect(card.textContent).not.toContain("CI rerun");
    expect(card.querySelector(".bot-pill")).toBeNull();
    expect(card.querySelector(".card-title")).toBeNull();
    expect(card.getAttribute("aria-labelledby")).toBe("q-qa-7");
    expect(document.getElementById("q-qa-7")?.textContent).toBe("Rerun CI?");
  });
});

describe("every card kind renders its chevron through CardShell", () => {
  it("DecisionCard: header is bot pill + title; collapsed hides the body and stays labelled", () => {
    render(<DecisionCard decision={decision} index={1} onAnswer={vi.fn()} />);
    const card = document.querySelector<HTMLElement>('[data-decision-id="merge-42"]')!;
    expect(card.classList.contains("card-shell")).toBe(true);
    expect(card.getAttribute("aria-labelledby")).toBe("t-merge-42 q-merge-42");
    expect(document.getElementById("q-merge-42")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Collapse card Merge PR 42" }));
    expect(screen.queryByRole("button", { name: "Merge now" })).toBeNull();
    expect(card.querySelector(".card-shell-head")!.textContent).toMatch(/QA\s*Merge PR 42/);
    expect(card.getAttribute("aria-labelledby")).toBe("t-merge-42");
    expect(document.getElementById("t-merge-42")).toBeTruthy();
    cleanup();
    render(<DecisionCard decision={decision} index={1} onAnswer={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Merge now" })).toBeNull();
  });

  it("DecisionCard with no title shows the question cut short only while collapsed, and the question once expanded", () => {
    const question = `Should we ${"really ".repeat(30)}merge?`;
    render(<DecisionCard decision={{ ...decision, title: undefined, question }} index={1} onAnswer={vi.fn()} />);
    const card = document.querySelector<HTMLElement>('[data-decision-id="merge-42"]')!;
    // Expanded: the header keeps the bot pill (and the card's id), the question is on the card exactly once (the body's full question).
    expect(card.querySelector(".card-shell-head")!.textContent).toBe("QAmerge-42");
    expect(card.querySelector(".card-shell-head .card-id")!.textContent).toBe("merge-42");
    expect(screen.getAllByText(question)).toHaveLength(1);
    expect(card.textContent!.split("Should we").length - 1).toBe(1);
    expect(card.getAttribute("aria-labelledby")).toBe("q-merge-42");
    fireEvent.click(screen.getByRole("button", { name: /^Collapse card Should we really/ }));
    const head = card.querySelector(".card-shell-head .card-head-question")!;
    expect(head.textContent).toMatch(/^QA Should we really/);
    expect(head.textContent).toMatch(/…$/);
    expect(head.textContent!.length).toBeLessThan(question.length);
    expect(screen.queryByText(question)).toBeNull();
    expect(document.getElementById(card.getAttribute("aria-labelledby")!)).toBe(head);
  });

  it("the Superseded banner sits under the header row and stays visible when collapsed", () => {
    render(<DecisionCard decision={{ ...decision, superseded_by: "merge-43" }} index={1} onAnswer={vi.fn()} />);
    const card = document.querySelector<HTMLElement>('[data-decision-id="merge-42"]')!;
    const banner = () => card.querySelector(":scope > .card-shell-head + .superseded-banner[role=status]");
    expect(banner()).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Collapse card Merge PR 42" }));
    expect(screen.queryByRole("button", { name: "Merge now" })).toBeNull();
    expect(banner()?.textContent).toMatch(/^Superseded/);
  });

  it("the Slack draft card collapses through the same shell", () => {
    const slack = { ...decision, id: "slack-1", title: "Reply to Sam", slack: { channel: "#eng", text: "DRAFT-TEXT" } } as Decision;
    render(<DecisionCard decision={slack} index={1} onAnswer={vi.fn()} />);
    expect(screen.getByText(/DRAFT-TEXT/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Collapse card Reply to Sam" }));
    expect(screen.queryByText(/DRAFT-TEXT/)).toBeNull();
  });

  it("topic card: header keeps bot pill, title and ball; collapsed hides the your-turn section", () => {
    const board = {
      decisions: [{ ...decision, id: "qa-7", title: "CI rerun", question: "Rerun CI?" }],
    } as Pick<Board, "decisions" | "details" | "asks" | "ticket_summaries">;
    const topics = buildTopics(board, {}, () => true);
    const noop = async () => true;
    render(<Conversation topics={topics} onOpen={() => {}} onAnswerThread={noop} onAnswerPlan={noop} onAnswerDecision={() => {}} />);
    const topic = document.querySelector<HTMLElement>('[data-topic="decision:qa-7"]')!;
    expect(topic.classList.contains("card-shell")).toBe(true);
    const chevron = topic.querySelector<HTMLButtonElement>(":scope > .card-shell-head > .collapse-chevron")!;
    expect(topic.querySelector(".your-turn")).toBeTruthy();
    fireEvent.click(chevron);
    expect(topic.querySelector(".your-turn")).toBeNull();
    const head = topic.querySelector(".card-shell-head")!;
    expect(head.querySelector(".bot-pill")?.textContent).toBe("QA");
    expect(head.querySelector(".topic-title")?.textContent).toBe(topics[0].label);
    expect(head.querySelector(".ball")?.textContent).toBe("Your turn");
  });

  it("review comment: settled starts collapsed, open expanded, both through CardShell", () => {
    const draft = {
      repo: "r",
      pr: 1,
      verdict: "ok",
      comments: [
        { id: "a", severity: "low", title: "Typo", path: "a.ts", line: 1, body: "SETTLED-BODY", status: "posted" },
        { id: "b", severity: "high", title: "Bug", path: "b.ts", line: 2, body: "OPEN-BODY", status: "pending" },
      ],
    } as ReviewDraft;
    render(<ReviewDrafts draft={draft} locals={{}} onReview={vi.fn(async () => true)} />);
    const a = document.querySelector('[data-comment-id="a"]')!;
    expect(a.classList.contains("card-shell")).toBe(true);
    expect(a.classList.contains("is-collapsed")).toBe(true);
    expect(a.querySelector(".card-shell-head")!.textContent).toMatch(/low.*a\.ts:1.*Typo/);
    expect(screen.queryByText("SETTLED-BODY")).toBeNull();
    expect(screen.getByText("OPEN-BODY")).toBeTruthy();
    expect(document.querySelector('[data-comment-id="b"] .card-shell-head .collapse-chevron')).toBeTruthy();
  });
});
