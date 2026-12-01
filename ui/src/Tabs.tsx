import { useEffect, useState } from "react";
import App, { type View } from "./App";
import { hasProject } from "./project";
import { ProjectTab, ProjectTabLabel } from "./ProjectTab";
import { useLiveProject } from "./useLiveBoard";
import { OfflineBanner } from "./OfflineBanner";
import type { Project } from "./data/types";
import { isOldPrsHash, loadPrsToggle, prsSideOfHash, savePrsToggle } from "./prsTab";

const BOARD_VIEWS: View[] = ["home", "mine", "planner", "others"]; // "tickets" is hidden for now; add it back with LINEAR_FEED_ENABLED to restore My tickets.
const views = (project: Project | null): View[] => (project && hasProject(project) ? [...BOARD_VIEWS, "project"] : BOARD_VIEWS);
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
  // My PRs and Others' PRs share one PRs tab: #prs opens the last toggle choice; old #mine/#my-prs/#others/#others-prs/#reviews links pick the side.
  const side = prsSideOfHash(h);
  if (side) return { view: side };
  // Retired tabs keep their links: Conversation, Dr. Assistant, and the old My tickets routes all open Home; Reviews is part of Others' PRs; #notifications is the sidebar feed.
  const name = h === "assistant" || h === "conversation" || h === "tickets" || h === "waiting" || h === "" ? "home" : h;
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

  // Old Conversation / My tickets hashes land on Home and the URL follows. Old My PRs / Others' PRs links
  // land on the PRs tab with that side picked (and remembered), and the URL becomes #prs.
  useEffect(() => {
    const h = decodeURIComponent(window.location.hash.slice(1));
    const { pathname, search } = window.location;
    if (h === "conversation" || h === "tickets" || h === "waiting") {
      window.history.replaceState(window.history.state, "", `${pathname}${search}#home`);
    } else if (isOldPrsHash(h) && (route.view === "mine" || route.view === "others")) {
      savePrsToggle(route.view);
      window.history.replaceState(window.history.state, "", `${pathname}${search}#prs`);
    }
  }, [route.view, route.focus]);

  const select = (picked: View) => {
    // The PRs entry reopens the last toggle choice; picking a side (the toggle) remembers it.
    const next: View = picked === "prs" ? loadPrsToggle() : picked;
    if (next === "mine" || next === "others") savePrsToggle(next);
    const sameTab = (route.view === "mine" || route.view === "others") && (next === "mine" || next === "others");
    setRoute({ view: next });
    const { pathname, search } = window.location;
    const hash = next === "mine" || next === "others" ? "prs" : next;
    window.history.replaceState(window.history.state, "", next === "home" ? pathname + search + "#home" : `#${hash}`);
    if (!sameTab) window.scrollTo?.(0, 0);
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
