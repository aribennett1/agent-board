// Jump from a pinned Slack draft notice in the sidebar to its card on Home: switch back to Home when another view
// (Notes, My PRs, ...) or a focused item is open, unfold any collapsed bot section / QA row / topic / card around it,
// scroll it into view under the pinned In flight band, and pulse it so the eye lands on it.

export const GO_HOME_EVENT = "agent-board:go-home";

// Tabs owns the current view, so ask it to switch (a hash rewrite alone does not re-render it).
const goHome = () => window.dispatchEvent(new CustomEvent(GO_HOME_EVENT));

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const findCard = (id: string) =>
  [...document.querySelectorAll<HTMLElement>("[data-decision-id]")].find((el) => el.getAttribute("data-decision-id") === id) ?? null;

// A collapsed CardShell drops its body, so a folded topic hides the card inside it, a collapsed bot section drops its
// cards, and a folded QA row renders its card only once opened. Each opens through its own toggle button, which keeps
// React state and the remembered fold state in step.
async function unfold(id: string, clicked: WeakSet<Element>): Promise<HTMLElement | null> {
  let card = findCard(id);
  if (!card) {
    const heads = [...document.querySelectorAll<HTMLButtonElement>('.bot-section-head[aria-expanded="false"]')];
    for (const h of heads) if (!clicked.has(h)) { clicked.add(h); h.click(); }
    if (heads.length) await wait(20);
    card = findCard(id);
  }
  if (!card) {
    const rows = [...document.querySelectorAll<HTMLButtonElement>('.qa-item .collapse-chevron[aria-expanded="false"]')];
    for (const r of rows) if (!clicked.has(r)) { clicked.add(r); r.click(); }
    if (rows.length) await wait(20);
    card = findCard(id);
  }
  if (!card) {
    const topics = [...document.querySelectorAll<HTMLElement>(".card-shell.is-collapsed[data-topic]")];
    for (const t of topics) { const c = t.querySelector<HTMLButtonElement>(".collapse-chevron"); if (c && !clicked.has(c)) { clicked.add(c); c.click(); } }
    if (topics.length) await wait(20);
    card = findCard(id);
  }
  if (!card) return null;
  const folded: HTMLElement[] = [];
  for (let el: HTMLElement | null = card; el; el = el.parentElement) if (el.classList.contains("card-shell") && el.classList.contains("is-collapsed")) folded.push(el);
  for (const el of folded) { const c = el.querySelector<HTMLButtonElement>(".collapse-chevron"); if (c && !clicked.has(c)) { clicked.add(c); c.click(); } }
  if (folded.length) await wait(20);
  return findCard(id) ?? card;
}


export async function jumpToCard(id: string): Promise<boolean> {
  goHome();
  let card: HTMLElement | null = null;
  const clicked = new WeakSet<Element>();
  // Home may still be mounting after the view switch.
  for (let i = 0; i < 40 && !card; i++) {
    await wait(25);
    if (!document.querySelector(".convo")) continue;
    card = await unfold(id, clicked);
  }
  if (!card) return false;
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


