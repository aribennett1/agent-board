// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardNotification, Decision } from "../src/data/types";
import { Notifications, openSlackNotices } from "../src/Notifications";
import { memoryStore, setSharedOutbox, createOutbox, type OutboxItem } from "../src/outbox";

vi.mock("../src/jumpToCard", () => ({ jumpToCard: vi.fn(() => Promise.resolve(true)) }));
import { jumpToCard } from "../src/jumpToCard";

const note = (id: number): BoardNotification => ({
  id, bot: "Planner", text: `Update ${id}`, next_update: null, link: null, title: null,
  created_at: `2026-12-21T17:0${id}:00.000Z`, cleared_at: null,
});

const slack = (id: string, extra: Partial<Decision> = {}): Decision => ({
  id, kind: "slack_draft", title: `Slack message ${id}`, card_ref: null, question: "Send this?",
  what_happens_after: "", options: [], raised_by: "QA", created_at: "2026-12-21T16:00:00.000Z",
  slack: { channel_id: "C1", channel: "#rowsone-product", text: `Draft text for ${id}\nsecond line` },
  ...extra,
});

const plainCard = (id: string): Decision => ({
  id, question: "Plain?", what_happens_after: "", options: [{ id: "y", label: "Yes" }], card_ref: null, created_at: "2026-12-21T16:00:00.000Z",
});

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: true, json: async () => ({}) })));
});
afterEach(() => {
  cleanup();
  setSharedOutbox(null);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const feed = () => screen.getByRole("region", { name: "Notifications" });
const order = () => [...feed().querySelectorAll("li")].map((li) => li.getAttribute("data-slack-notice-id") ?? `n${li.getAttribute("data-notice-id")}`);

describe("Pinned Slack draft notifications", () => {
  it("renders open slack_draft cards pinned at the top, above normal notices, with channel, preview and no X", () => {
    render(<Notifications items={[note(1), note(2)]} decisions={[plainCard("p"), slack("s1")]} />);
    expect(order()).toEqual(["s1", "n1", "n2"]);
    const row = feed().querySelector<HTMLElement>('[data-slack-notice-id="s1"]')!;
    expect(row.textContent).toContain("#rowsone-product");
    expect(row.textContent).toContain("Draft text for s1 second line");
    expect(row.textContent).toContain("QA");
    expect(within(row).getByRole("button", { name: "Jump to card →" })).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "Clear notification" })).toBeNull();
    expect(within(feed()).getByText("3")).toBeTruthy();
  });

  it("shows the Notifications section with the Slack notice even when there are 0 regular notices", () => {
    render(<Notifications items={[]} decisions={[slack("s1")]} />);
    expect(order()).toEqual(["s1"]);
    expect(screen.queryByText("No notifications yet.")).toBeNull();
    expect(within(feed()).queryByRole("button", { name: "Dismiss all" })).toBeNull();
  });

  it("answered, declined or noted Slack drafts disappear automatically", () => {
    const answered = slack("sent", { answer: { answer: "send", answer_label: "Sent", answered_at: "2026-12-21T17:00:00.000Z" } as Decision["answer"] });
    const { rerender } = render(<Notifications items={[]} decisions={[slack("s1"), answered]} localRecords={{}} />);
    expect(order()).toEqual(["s1"]);
    // Answered in this browser (Send to Slack / Don't send) before the board records it.
    rerender(<Notifications items={[]} decisions={[slack("s1")]} localRecords={{ s1: { answer: "decline" } }} />);
    expect(screen.queryByText("No notifications yet.")).toBeTruthy();
  });

  it("a Slack draft whose answer is queued or sent in the shared outbox is not shown; a failed one stays", async () => {
    const item = (state: OutboxItem["state"], key = "s1"): OutboxItem => ({
      id: `o-${key}`, seq: 1, kind: "answer", key, label: "", payload: {}, clicked_at: "", state, attempts: 1, last_http: null, last_at: null,
    });
    expect(openSlackNotices([slack("s1")], {}, [item("queued")])).toEqual([]);
    expect(openSlackNotices([slack("s1")], {}, [item("sent")])).toEqual([]);
    expect(openSlackNotices([slack("s1")], {}, [item("failed")]).map((s) => s.id)).toEqual(["s1"]);
    expect(openSlackNotices([slack("s1")], {}, [item("queued", "other")]).map((s) => s.id)).toEqual(["s1"]);
  });

  it("a revise note that was sent hides the notice only until the bot re-raises the same card id", () => {
    const revise = (state: OutboxItem["state"]): OutboxItem => ({
      id: "o-rev", seq: 1, kind: "revise", key: "planner-rows-7070-product-slack", label: "", payload: {},
      clicked_at: "2026-12-21T18:00:00.000Z", state, attempts: 1, last_http: 200, last_at: "2026-12-21T18:00:01.000Z",
    });
    const id = "planner-rows-7070-product-slack";
    const ids = (d: Decision, item: OutboxItem, local: Record<string, unknown> = {}) => openSlackNotices([d], local, [item]).map((s) => s.id);
    const before = slack(id, { updated_at: "2026-12-21T16:00:00.000Z" });
    const reraised = slack(id, { updated_at: "2026-12-21T18:10:00.000Z", reraised_at: "2026-12-21T18:10:00.000Z" } as Partial<Decision>);
    const olderRaise = slack(id, { updated_at: "2026-12-21T17:00:00.000Z", reraised_at: "2026-12-21T17:00:00.000Z" } as Partial<Decision>);
    // Sent, card not re-raised since: hidden.
    expect(ids(before, revise("sent"))).toEqual([]);
    // Sent, then the bot re-raised the same id: the pinned notice is back (also with this browser's older local revise note).
    expect(ids(reraised, revise("sent"))).toEqual([id]);
    expect(ids(reraised, revise("sent"), { [id]: { at: "2026-12-21T18:00:00.000Z" } })).toEqual([id]);
    // An earlier re-raise (before his note) does not bring it back.
    expect(ids(olderRaise, revise("sent"))).toEqual([]);
    // Still queued: hidden even if the card already carries a newer re-raise.
    expect(ids(reraised, revise("queued"))).toEqual([]);
    expect(ids(before, revise("queued"))).toEqual([]);
    // Older cards without reraised_at: updated_at decides.
    expect(ids(slack(id, { updated_at: "2026-12-21T18:10:00.000Z" }), revise("sent"))).toEqual([id]);
    // Unknown outbox time: stays hidden.
    expect(ids(reraised, { ...revise("sent"), clicked_at: "", last_at: null })).toEqual([]);
    // The re-raised card rendered in the Notifications list.
    render(<Notifications items={[]} decisions={[reraised]} />);
    expect(order()).toEqual([id]);
  });

  it("clicking the notice or its Jump to card button jumps to the card, with 0 regular notices too", () => {
    render(<Notifications items={[]} decisions={[slack("s1")]} />);
    fireEvent.click(screen.getByRole("link", { name: "Slack draft for #rowsone-product: jump to card" }));
    expect(jumpToCard).toHaveBeenLastCalledWith("s1");
    fireEvent.click(screen.getByRole("button", { name: "Jump to card →" }));
    expect(jumpToCard).toHaveBeenCalledTimes(2);
  });

  it("Dismiss all clears regular notices without hiding open Slack draft notices", async () => {
    render(<Notifications items={[note(1), note(2)]} decisions={[slack("s1")]} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss all" }));
    });
    expect(order()).toEqual(["s1"]);
  });
});

describe("Jump to a Slack draft card", () => {
  it("switches back to Home from Notes, unfolds the collapsed bot section and card, and highlights the card", async () => {
    const { jumpToCard } = await vi.importActual<typeof import("../src/jumpToCard")>("../src/jumpToCard");
    window.history.replaceState(null, "", "/#notes");
    document.body.innerHTML = "";
    const home = document.createElement("div");
    // Home mounts only once the hash is back on home.
    const mount = () => {
      if (home.isConnected) return;
      window.location.hash = "#home";
      home.className = "view convo";
      home.innerHTML = `<section class="bot-section" data-bot-section="QA">
        <button type="button" class="bot-section-head" aria-expanded="false"></button></section>`;
      const head = home.querySelector<HTMLButtonElement>(".bot-section-head")!;
      head.addEventListener("click", () => {
        head.setAttribute("aria-expanded", "true");
        const body = document.createElement("div");
        body.innerHTML = `<article class="card-shell card is-collapsed" data-decision-id="s1"><button type="button" class="collapse-chevron" aria-expanded="false"></button></article>`;
        const art = body.firstElementChild as HTMLElement;
        art.querySelector("button")!.addEventListener("click", () => art.classList.remove("is-collapsed"));
        home.querySelector("section")!.appendChild(art);
      });
      document.body.appendChild(home);
    };
    window.addEventListener("agent-board:go-home", mount);
    const scrolled = vi.fn();
    window.scrollBy = scrolled as unknown as typeof window.scrollBy;
    let ok = false;
    await act(async () => {
      ok = await jumpToCard("s1");
    });
    window.removeEventListener("agent-board:go-home", mount);
    expect(ok).toBe(true);
    expect(window.location.hash).toBe("#home");
    const card = document.querySelector<HTMLElement>('[data-decision-id="s1"]')!;
    expect(card.classList.contains("is-collapsed")).toBe(false);
    expect(card.hasAttribute("data-jump-highlight")).toBe(true);
    expect(scrolled).toHaveBeenCalled();
  });
});
