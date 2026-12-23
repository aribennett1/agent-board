// Jump from a notice in the sidebar (a pinned Slack draft, or a card id named in a notice) to its card on Home: switch back
// to Home when another view (Notes, My PRs, ...) or a focused item is open, unfold only the bot section / group / QA row /
// topic that holds the card, scroll it into view under the pinned In flight band, and pulse it so the eye lands on it.
//
// Dec 23 2026 (Eric): a QA drafts card (qa-pr-2654-drafts) renders as one row per finding, with no data-decision-id, so the
// old blanket search never found it and left every collapsed section open (Planner popped open instead). Home now tells us
// where each card lives, we open just that path, and anything we opened is folded back if the card still is not there.

export const GO_HOME_EVENT = "agent-board:go-home";

/** Where a card sits on Home: its bot section, the topic that holds it (data-topic), and that topic's group. */
export type CardPlace = { section: string; topic: string; group: "you" | "progress" | "done" };
type Locator = (id: string) => CardPlace | undefined;

// Home (Conversation) registers this while it is mounted; it knows from its own state which topic holds which card.
let locator: Locator | null = null;
export function setCardLocator(fn: Locator): () => void {
  locator = fn;
  return () => {
    if (locator === fn) locator = null;
  };
}

// Tabs owns the current view, so ask it to switch (a hash rewrite alone does not re-render it).
const goHome = () => window.dispatchEvent(new CustomEvent(GO_HOME_EVENT));

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const attrIs = (sel: string, attr: string, value: string, root: ParentNode = document) =>
  [...root.querySelectorAll<HTMLElement>(sel)].find((el) => el.getAttribute(attr) === value) ?? null;

// A plain card carries data-decision-id. A review card with drafted comments (QA drafts) is one row per finding
// (data-question-uid "decision:<id>#f<n>"), so the topic around those rows stands for the card.
export function findCard(id: string): HTMLElement | null {
  const direct = attrIs("[data-decision-id]", "data-decision-id", id);
  if (direct) return direct;
  const uid = `decision:${id}`;
  const q = [...document.querySelectorAll<HTMLElement>("[data-question-uid]")].find((el) => {
    const v = el.getAttribute("data-question-uid") ?? "";
    return v === uid || v.startsWith(uid + "#");
  });
  return q ? (q.closest<HTMLElement>("[data-topic]") ?? q) : null;
}

// Opens one fold through its own toggle (keeps React state and the remembered fold state in step) and remembers it, so a
// miss can fold it back.
function open(btn: HTMLButtonElement | null | undefined, opened: HTMLButtonElement[]): boolean {
  if (!btn || btn.getAttribute("aria-expanded") !== "false") return false;
  btn.click();
  opened.push(btn);
  return true;
}

function restore(opened: HTMLButtonElement[]) {
  for (const b of [...opened].reverse()) if (b.isConnected && b.getAttribute("aria-expanded") === "true") b.click();
  opened.length = 0;
}

// Collapsed CardShells between the card and the page (a folded topic, the card itself).
async function unfoldAround(card: HTMLElement, id: string, opened: HTMLButtonElement[]): Promise<HTMLElement> {
  let any = false;
  for (let el: HTMLElement | null = card; el; el = el.parentElement)
    if (el.classList.contains("card-shell") && el.classList.contains("is-collapsed")) any = open(el.querySelector<HTMLButtonElement>(".collapse-chevron"), opened) || any;
  if (any) await wait(20);
  return findCard(id) ?? card;
}

// The path Home named: bot section, In progress / Done group, then the topic (a QA row's chevron or a folded topic card).
async function unfoldPlace(place: CardPlace, opened: HTMLButtonElement[]): Promise<void> {
  const section = attrIs("[data-bot-section]", "data-bot-section", place.section);
  if (!section) return;
  if (open(section.querySelector<HTMLButtonElement>(".bot-section-head"), opened)) await wait(20);
  if (place.group !== "you" && open(attrIs(".topic-group", "data-group", place.group, section)?.querySelector<HTMLButtonElement>(".group-toggle"), opened)) await wait(20);
  const topic = attrIs("[data-topic]", "data-topic", place.topic, section);
  if (!topic) return;
  const chevron = topic.classList.contains("qa-item")
    ? topic.querySelector<HTMLButtonElement>(".qa-row .collapse-chevron")
    : topic.classList.contains("is-collapsed") ? topic.querySelector<HTMLButtonElement>(".collapse-chevron") : null;
  if (open(chevron, opened)) await wait(20);
}

// No locator (Home not built from topics, e.g. a bare page): try each kind of fold in turn; a miss is folded back by the caller.
async function unfoldAll(opened: HTMLButtonElement[]): Promise<void> {
  const steps = ['.bot-section-head[aria-expanded="false"]', '.group-toggle[aria-expanded="false"]', '.qa-item .collapse-chevron[aria-expanded="false"]', '.card-shell.is-collapsed[data-topic] .collapse-chevron[aria-expanded="false"]'];
  for (const sel of steps) {
    let any = false;
    for (const b of document.querySelectorAll<HTMLButtonElement>(sel)) any = open(b, opened) || any;
    if (any) await wait(20);
  }
}

export async function jumpToCard(id: string): Promise<boolean> {
  // Home is up and does not hold this card (cleared, or never on the board): stay where he is.
  if (locator && document.querySelector(".convo") && !locator(id) && !findCard(id)) return false;
  goHome();
  let card: HTMLElement | null = null;
  const opened: HTMLButtonElement[] = [];
  // Home may still be mounting after the view switch.
  for (let i = 0; i < 40 && !card; i++) {
    await wait(25);
    if (!document.querySelector(".convo")) continue;
    card = findCard(id);
    if (card) break;
    if (locator) {
      const place = locator(id);
      if (!place) break;
      await unfoldPlace(place, opened);
    } else if (!opened.length) await unfoldAll(opened);
    card = findCard(id);
  }
  if (!card) {
    restore(opened);
    return false;
  }
  card = await unfoldAround(card, id, opened);
  const band = document.querySelector(".inflight")?.getBoundingClientRect().bottom ?? 0;
  const top = card.getBoundingClientRect().top;
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (typeof window.scrollBy === "function") window.scrollBy({ top: top - Math.max(0, band) - 12, behavior: (reduce ? "instant" : "smooth") as ScrollBehavior });
  // A data attribute, not a class: React rewrites className on re-render and would drop an added class. Unfolding can
  // also remount the card a moment later, so the pulse is re-applied to the card as it is on the page for its duration.
  for (const el of document.querySelectorAll("[data-jump-highlight]")) el.removeAttribute("data-jump-highlight");
  const until = Date.now() + 2400;
  const pulse = () => {
    const el = findCard(id) ?? card;
    if (el && !el.hasAttribute("data-jump-highlight")) el.setAttribute("data-jump-highlight", "true");
    if (Date.now() < until) window.setTimeout(pulse, 100);
    else for (const x of document.querySelectorAll("[data-jump-highlight]")) x.removeAttribute("data-jump-highlight");
  };
  pulse();
  return true;
}
