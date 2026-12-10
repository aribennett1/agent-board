// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MyPrs } from "../src/LiveLists";
import { counts, groupMine, type FeedPr, type FeedThread } from "../src/liveLists";
import { waitPhrase } from "../src/GhPrRow";
import type { MyPrStatus } from "../../src/my-pr-status";

afterEach(cleanup);

const status = (extra: Partial<MyPrStatus> = {}): MyPrStatus => ({ stage: "ready", blockers: [{ who: "reviewers", label: "Waiting on reviewers" }], stalled: null, unattended: null, ...extra });
const pr = (n: number, my_status: MyPrStatus, extra: Partial<FeedPr> = {}): FeedPr => ({
  repo: "widgets", number: n, title: `Change ${n}`, link: `https://github.com/acme/widgets/pull/${n}`, author: "me", who: "Involves you",
  state: "ready", ci: "passing", my_status, updated_at: new Date().toISOString(), ...extra,
});
const expand = (n: number) => { const row = document.querySelector<HTMLElement>(`[data-pr="widgets/${n}"]`)!; fireEvent.click(within(row).getByRole("button", { name: "Expand" })); return row; };
const ok = { fetched_at: "2026-11-30T17:00:00.000Z", github: { ok: true } };

const reviewers = pr(1, status());
const ci = pr(2, status({ blockers: [{ who: "ci", label: "contract-tests failing" }, { who: "engineer", label: "3 review comments to deal with" }, { who: "base", label: "Stacked on #2014 (not merged)", link: "https://github.com/acme/widgets/pull/2014" }] }), { ci: "failing" });
const eric = pr(3, status({ stage: "draft", blockers: [{ who: "eric", label: "Answer: Push the fix?", link: "#decision/push-ok" }, { who: "ci", label: "lint failing" }, { who: "product", label: "Waiting on a Slack reply", link: "https://acme.slack.com/p1" }, { who: "engineer", label: "Merge conflicts with the base branch" }] }), { state: "draft" });

describe("My PRs: who is it waiting on", () => {
  it("groups waiting on you first, then everything that needs someone, then reviewers only", () => {
    expect(groupMine([reviewers, ci, eric]).map((g) => [g.title, g.items.map((p) => p.number)])).toEqual([["Waiting on you", [3]], ["Needs someone", [2]], ["Waiting on reviewers", [1]]]);
  });

  it("the tab count is waiting on you plus needs someone, not the reviewers-only ones", () => {
    expect(counts({ tickets: [], mine: [reviewers, ci, eric] })).toMatchObject({ mine: 3, mineNeeds: 2, mineEric: 1 });
  });

  it("a PR waiting on you is highlighted and links its card; blockers are an ordered list, no chips, stepper or counts", () => {
    render(<MyPrs items={[reviewers, ci, eric]} meta={ok} />);
    const row = expand(3);
    expect(row.className).toContain("wait-row-eric");
    expect(row.closest("section")?.getAttribute("aria-label")).toBe("Waiting on you");
    const list = Array.from(row.querySelectorAll(".mypr-block ol li"));
    expect(list.map((li) => li.textContent)).toEqual(["Answer: Push the fix?", "lint failing", "Waiting on a Slack reply", "Merge conflicts with the base branch"]);
    expect(within(row).getByRole("link", { name: "Answer: Push the fix?" }).getAttribute("href")).toBe("#decision/push-ok");
    expect(within(row).getByRole("link", { name: "Waiting on a Slack reply" }).getAttribute("href")).toBe("https://acme.slack.com/p1");
    expect(row.querySelector(".stage-strip, .wait-chip, .wait-note, .ci-chip, .diff")).toBeNull();
    expect(row.textContent).not.toMatch(/comments\b.*files|\d+ files|\d+ reviews|note may be out of date|Engineer:/);
    expect(row.querySelector(".mypr-wait")?.textContent).toBe("You");
  });

  it("columns: state icon, labels, approved faces, changes requested, comments, waiting on", () => {
    const p = pr(20, status({ blockers: [{ who: "reviewers", label: "Ready, reviewers asked: al, bo" }] }), {
      labels: [{ name: "backend", color: "0e8a16" }], approved_by: ["cy", "di", "ed", "fy", "gi"], other_requested: ["al", "bo"],
      change_requests: [{ by: "ann", gist: "Rename the thing", url: "https://github.com/r/1" }, { by: "ed", gist: "" }],
      threads: [], comments: 4,
    });
    render(<MyPrs items={[p]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/20"]')!;
    const col = (k: string) => row.querySelector<HTMLElement>(`[data-col="${k}"]`)!;
    expect(row.querySelector(".ghpr-state title")?.textContent).toBe("Open");
    expect(row.querySelector(".lbl")?.textContent).toBe("backend");
    const faces = Array.from(col("approved").querySelectorAll(".rev-face"));
    expect(faces.map((f) => f.querySelector("img")?.getAttribute("alt"))).toEqual(["ann", "ed", "cy"]);
    expect(faces.map((f) => [f.getAttribute("data-ring"), f.getAttribute("data-review")])).toEqual([["wait", "changes"], ["wait", "changes"], [null, "approved"]]);
    expect(faces[0].querySelector("img")?.getAttribute("src")).toBe("https://github.com/ann.png?size=40");
    expect(faces[0].querySelector("img")?.getAttribute("loading")).toBe("lazy");
    expect(faces[0].getAttribute("title")).toBe("ann · requested changes · waiting on them to re-review");
    expect(col("approved").querySelector(".ghpr-more")?.textContent).toBe("+3");
    expect(col("changes").textContent).toBe("✕2 asked");
    expect(col("comments").textContent).toBe("4");
    expect(col("waiting").textContent).toBe("Reviewers: al, bo");
    expect(within(row).getByRole("link", { name: "Change 20" }).getAttribute("href")).toContain("/pull/20");
  });

  it("a draft gets the draft icon; an approved PR keeps the open icon", () => {
    render(<MyPrs items={[eric, pr(21, status(), { state: "approved", approved_by: ["cy"] })]} meta={ok} />);
    expect(document.querySelector('[data-pr="widgets/3"] .ghpr-state')?.getAttribute("class")).toContain("draft");
    expect(document.querySelector('[data-pr="widgets/3"] .ghpr-state title')?.textContent).toBe("Draft");
    expect(document.querySelector('[data-pr="widgets/21"] .ghpr-state title')?.textContent).toBe("Open");
  });

  it("comments column highlights the unanswered threads", () => {
    const t = (id: string, extra: Partial<FeedThread> = {}): FeedThread => ({ id, author: `u${id}`, path: "a", url: `https://github.com/c/${id}`, at: "x", gist: `gist ${id}`, resolved: false, reply: null, ...extra });
    render(<MyPrs items={[pr(24, status(), { comments: 13, threads: [t("1"), t("2"), t("3", { resolved: true })] }), pr(25, status(), { comments: 2, threads: [t("4", { resolved: true })] })]} meta={ok} />);
    const col = (n: number) => document.querySelector<HTMLElement>(`[data-pr="widgets/${n}"] [data-col="comments"]`)!;
    expect(col(24).textContent).toBe("132 open");
    expect(col(24).querySelector(".ghpr-open")?.textContent).toBe("2 open");
    expect(col(25).querySelector(".ghpr-open")).toBeNull();
  });

  it("expanded: a comments table of Who, Comment, Our reply?, Reply with changes requested on top and +N more", () => {
    const t = (id: string, extra: Partial<FeedThread> = {}): FeedThread => ({ id, author: `u${id}`, path: "a", url: `https://github.com/c/${id}`, at: "x", gist: `gist ${id}`, resolved: false, reply: null, ...extra });
    const threads = [
      t("1"), t("2"), t("3"), t("4"),
      t("7", { reply: { gist: "fixed it", at: "y", url: "https://github.com/c/r7" } }),
      t("8", { resolved: true }), t("9"),
    ];
    render(<MyPrs items={[pr(22, status(), { threads, change_requests: [{ by: "ann", gist: "Rename it", url: "https://github.com/r/1" }] })]} meta={ok} />);
    const row = expand(22);
    const tbl = row.querySelector<HTMLTableElement>("table.ghpr-ctbl")!;
    expect(Array.from(tbl.querySelectorAll("th")).map((h) => h.textContent)).toEqual(["Who", "Comment", "Our reply?", "Reply"]);
    const rows = () => Array.from(tbl.querySelectorAll("tbody tr")).map((r) => Array.from(r.children).map((c) => c.textContent));
    expect(rows()).toHaveLength(6);
    expect(rows()[0]).toEqual(["ann", "Rename it", "Changes requested", "—"]);
    expect(rows()[1]).toEqual(["u1", "gist 1", "No", "—"]);
    expect(tbl.querySelector("td.st-no")?.textContent).toBe("No");
    expect(within(tbl).getByRole("link", { name: "gist 1" }).getAttribute("href")).toBe("https://github.com/c/1");
    fireEvent.click(within(row).getByRole("button", { name: "+2 more" }));
    expect(rows()).toHaveLength(8);
    expect(rows()[5]).toEqual(["u9", "gist 9", "No", "—"]);
    expect(rows()[6]).toEqual(["u7", "gist 7", "Yes", "reply"]);
    expect(rows()[7]).toEqual(["u8", "gist 8", "Resolved", "—"]);
    expect(within(tbl).getByRole("link", { name: "reply" }).getAttribute("href")).toBe("https://github.com/c/r7");
  });

  it("expanded with no threads says so", () => {
    render(<MyPrs items={[pr(26, status())]} meta={ok} />);
    expect(expand(26).querySelector(".ghpr-none")?.textContent).toBe("No review threads");
  });

  it("a row from an older feed without the new fields shows dashes", () => {
    render(<MyPrs items={[pr(23, status())]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/23"]')!;
    expect(row.querySelector('[data-col="approved"]')).toBeNull();
    expect(row.querySelector('[data-col="approvals"]')?.textContent).toBe("·");
    expect(row.querySelector('[data-col="tier"]')?.textContent).toBe("No gate yet");
  });

  it("waiting on maps who to a short phrase", () => {
    const b = (who: any, label = "x", link?: string) => ({ who, label, link });
    expect([waitPhrase(b("eric")), waitPhrase(b("engineer")), waitPhrase(b("ci")), waitPhrase(b("product")), waitPhrase(b("qa"))]).toEqual(["You", "Engineer", "CI", "Product", "QA"]);
    expect(waitPhrase(b("reviewers"), ["a", "b"])).toBe("Reviewers: a, b");
    expect(waitPhrase(b("base", "Behind #2014 (not merged)"))).toBe("#2014 to merge");
    expect(waitPhrase(b("base", "Stacked", "https://github.com/acme/widgets/pull/77"))).toBe("#77 to merge");
  });

  it("the first non-contradicted blocker is who it waits on, linked when it has a link", () => {
    render(<MyPrs items={[ci]} meta={ok} />);
    const row = expand(2);
    expect(row.querySelector(".mypr-wait")?.textContent).toBe("CI");
    const base = within(row).getByRole("link", { name: "Stacked on #2014 (not merged)" });
    expect(base.getAttribute("href")).toBe("https://github.com/acme/widgets/pull/2014");
    expect(base.getAttribute("target")).toBe("_blank");
  });

  it("drops note-only contradicted blockers from the blocking list", () => {
    const noted = pr(6, status({ blockers: [{ who: "ci", label: "lint failing" }, { who: "qa", label: "Waiting on QA", from_note: true }, { who: "reviewers", label: "Note says waiting on reviewers", contradicted: true }] }));
    render(<MyPrs items={[noted]} meta={ok} />);
    const row = expand(6);
    expect(Array.from(row.querySelectorAll(".mypr-block ol li")).map((li) => li.textContent)).toEqual(["lint failing", "Waiting on QA"]);
  });

  it("flags a stalled PR and an unattended one", () => {
    const stalled = pr(4, status({ blockers: [{ who: "engineer", label: "Merge conflicts with the base branch" }], stalled: { since: new Date(Date.now() - 2 * 86_400_000).toISOString() } }));
    const u = pr(12, status({ stage: "draft", blockers: [{ who: "product", label: "Waiting on product" }], unattended: { reason: "Only waiting on product's Slack reply (via #A), and no bot is scheduled to follow up." } }), { state: "draft" });
    render(<MyPrs items={[stalled, u]} meta={ok} />);
    expand(12);
    expect(within(expand(4)).getByText("Stalled: nothing for 2d")).toBeTruthy();
    expect(document.querySelector('[data-pr="widgets/12"] .wait-stalled')?.textContent).toBe("Nothing will move this. Only waiting on product's Slack reply (via #A), and no bot is scheduled to follow up.");
  });

  it("a PR waiting only on reviewers looks quiet", () => {
    render(<MyPrs items={[reviewers]} meta={ok} />);
    expect(document.querySelector('[data-pr="widgets/1"]')?.className).toContain("wait-row-calm");
  });

  it("one header row of column names per list", () => {
    render(<MyPrs items={[reviewers, eric]} meta={ok} />);
    expect(document.querySelectorAll(".ghpr-head")).toHaveLength(2);
    expect(Array.from(document.querySelector(".ghpr-head")!.children).map((c) => c.textContent?.replace(/\s+/g, " ").trim())).toEqual(["", "", "PR?", "Comments", "Tier", "Approvals", "Named", "Changes", "Cally", "Bugbot", "Security", "Other", "CI", "Merge", "Waiting on", "Updated"]);
    expect(document.querySelectorAll('.ghpr-head [aria-label="What do the My PRs columns mean?"]').length).toBe(2);
  });

  it("the Timeline is collapsed until opened, then loads once and lists events in ET", async () => {
    const events = [{ at: "2026-11-30T01:28:00Z", kind: "opened", who: "me", text: "Opened", url: "https://github.com/x" }, { at: "2026-11-30T02:00:00Z", kind: "review", who: "ann", text: "approved" }];
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ link: "x", events }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<MyPrs items={[pr(30, status())]} meta={ok} />);
    const row = expand(30);
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(within(row).getByRole("button", { name: "Expand timeline" }));
    await waitFor(() => expect(row.querySelectorAll(".mypr-timeline li")).toHaveLength(2));
    expect((fetchMock.mock.calls as unknown as string[][])[0][0]).toContain("/__ab/pr-timeline?link=" + encodeURIComponent("https://github.com/acme/widgets/pull/30"));
    expect(row.querySelector(".mypr-timeline li")?.textContent).toBe("Sun 8:28 PM ET me Opened");
    vi.unstubAllGlobals();
  });

  it("a timeline error is shown quietly", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "gh: HTTP 504" }), { status: 502 })));
    render(<MyPrs items={[pr(31, status())]} meta={ok} />);
    const row = expand(31);
    fireEvent.click(within(row).getByRole("button", { name: "Expand timeline" }));
    await waitFor(() => expect(row.querySelector(".mypr-timeline p")?.textContent).toBe("Could not load the timeline (gh: HTTP 504)."));
    vi.unstubAllGlobals();
  });
});

describe("My PRs: stage, QA line and CI queue", () => {
  const draftPr = (n: number, st: Partial<MyPrStatus>, extra: Partial<FeedPr> = {}) => pr(n, status({ stage: "draft", ...st }), { state: "draft", ...extra });

  it("shows the stage as a word: Draft for a draft, Ready for review otherwise", () => {
    render(<MyPrs items={[draftPr(30, {}), pr(31, status())]} meta={ok} />);
    expect(document.querySelector('[data-pr="widgets/30"] .ghpr-stage')?.textContent).toBe("Draft");
    expect(document.querySelector('[data-pr="widgets/31"] .ghpr-stage')?.textContent).toBe("Ready for review");
  });

  it("shows the QA line: passed at a short sha, findings, or no review", () => {
    const q = (qa: MyPrStatus["qa"]) => draftPr(32, { qa, blockers: [{ who: "qa", label: "QA passed at abc1234: QA marks it ready" }] });
    const { unmount } = render(<MyPrs items={[q({ state: "passed", sha: "abc1234", label: "QA passed at abc1234" })]} meta={ok} />);
    const chip = document.querySelector('[data-pr="widgets/32"] .ghpr-qa')!;
    expect([chip.textContent, chip.className]).toEqual(["QA passed at abc1234", "ghpr-qa qa-passed"]);
    expect(document.querySelector('[data-pr="widgets/32"] .mypr-wait')?.textContent).toBe("QA");
    unmount();
    render(<MyPrs items={[q({ state: "findings", sha: "abc1234", label: "QA found issues at abc1234" })]} meta={ok} />);
    expect(document.querySelector('[data-pr="widgets/32"] .ghpr-qa')?.className).toContain("qa-findings");
    cleanup();
    render(<MyPrs items={[pr(33, status())]} meta={ok} />);
    expect(document.querySelector('[data-pr="widgets/33"] .ghpr-qa')).toBeNull();
  });

  it("CI shows how long a check has been queued instead of a bare pending dot", () => {
    const since = new Date(Date.now() - 160 * 60_000).toISOString();
    render(<MyPrs items={[draftPr(34, { blockers: [{ who: "ci", label: "CI queued 2h 40m" }] }, { ci: "pending", checks: { passed: 2, failed: 0, pending: 1, failing: [], queued: 1, queued_since: since } })]} meta={ok} />);
    const ci = document.querySelector('[data-pr="widgets/34"] .ghpr-ci')!;
    expect(ci.textContent).toBe("● 2/3 · queued 2h 40m");
    expect(document.querySelector('[data-pr="widgets/34"] .mypr-wait')?.textContent).toBe("CI");
  });
});

