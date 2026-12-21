import { useEffect, useState } from "react";
import { GO_HOME_EVENT } from "./jumpToCard";
import App, { type View } from "./App";
import { hasProject } from "./project";
import { ProjectTab, ProjectTabLabel } from "./ProjectTab";
import { useLiveProject } from "./useLiveBoard";
import { OfflineBanner } from "./OfflineBanner";
import type { Project } from "./data/types";

const BOARD_VIEWS: View[] = ["home", "mine", "planner", "notes"]; // "tickets" is hidden for now; add it back with LINEAR_FEED_ENABLED to restore My tickets.
const views = (project: Project | null): View[] => (project && hasProject(project) ? [...BOARD_VIEWS, "project"] : BOARD_VIEWS);
// Old hashes and the view they open; the URL is rewritten to the new name.
const REDIRECTS: Record<string, View> = { assistant: "home", conversation: "home", tickets: "home", waiting: "home", "": "home", others: "home", "others-prs": "home", reviews: "home", prs: "mine", "my-prs": "mine" };
const FOCUS_KINDS = ["ticket", "mypr", "pr", "waiting", "decision"];

type Route = { view: View; focus?: string };

// The hash picks the section (#home, #project, ...) or one item in focus mode (#ticket/PROJ-12,
// #pr/app/101). No hash or anything unknown is Home. #conversation redirects to Home.
// #tickets and #waiting used to open My tickets, which is hidden for now.
const fromHash = (project: Project | null = null): Route => {
  const h = decodeURIComponent(window.location.hash.slice(1));
  const slash = h.indexOf("/");
  if (slash > 0 && FOCUS_KINDS.includes(h.slice(0, slash)) && h.length > slash + 1) return { view: "focus", focus: h };
  const allowed = views(project);
  // Retired tabs keep their links: Conversation, Dr. Assistant, and the old My tickets routes all open Home; the Others' PRs tab is gone (#others, #others-prs, #reviews open Home: its questions live there); #prs and #my-prs open My PRs.
  const name = REDIRECTS[h] ?? h;
  return { view: allowed.includes(name as View) ? (name as View) : "home" };
};

// The page: a left nav with every section, and the selected one (or one focused item) in the main area. The board
// (App) stays mounted across switches, so open composers, typed text and the live feed survive.
export default function Tabs() {
  const project = useLiveProject();
  const [route, setRoute] = useState<Route>(() => fromHash(project));

  // #project is only known once the feed has the project; re-read the hash when it arrives.
  useEffect(() => {
    if (project && hasProject(project) && window.location.hash === "#project") setRoute(fromHash(project));
  }, [project]);

  useEffect(() => {
    const onHash = () => setRoute(fromHash(project));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [project]);

  // A sidebar notice asking to jump to a card on Home.
  useEffect(() => {
    const onGoHome = () => select("home");
    window.addEventListener(GO_HOME_EVENT, onGoHome);
    return () => window.removeEventListener(GO_HOME_EVENT, onGoHome);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Old hashes (see REDIRECTS) land on their view and the URL follows.
  useEffect(() => {
    const h = decodeURIComponent(window.location.hash.slice(1));
    const to = h && REDIRECTS[h];
    if (to) {
      const { pathname, search } = window.location;
      window.history.replaceState(window.history.state, "", `${pathname}${search}#${to}`);
    }
  }, [route.view, route.focus]);

  const select = (next: View) => {
    setRoute({ view: next });
    const { pathname, search } = window.location;
    window.history.replaceState(window.history.state, "", next === "home" ? pathname + search + "#home" : `#${next}`);
    window.scrollTo?.(0, 0);
  };
  const focus = (f: string) => {
    setRoute({ view: "focus", focus: f });
    window.history.pushState(window.history.state, "", `#${f}`);
    window.scrollTo?.(0, 0);
  };

  return (
    <>
    <OfflineBanner />
    <App
      view={route.view}
      focus={route.focus}
      onSelect={select}
      onFocus={focus}
      project={project && hasProject(project) ? <ProjectTab data={project} /> : undefined}
      projectLabel={project && hasProject(project) ? <ProjectTabLabel data={project} /> : undefined}
    />
    </>
  );
}
