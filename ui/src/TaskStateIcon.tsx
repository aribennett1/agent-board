import type { TaskState } from "./data/types";

// The six task-state icons, shared by the table rows and the key pop-up. 14px; the colours are semantic, not themed.
export const STATE_LABEL: Record<TaskState, string> = {
  you: "Waiting on you",
  working: "Working",
  ci: "Waiting on CI",
  reviewer: "Waiting on a reviewer or base PR",
  stuck: "Stuck: no reply past the backstop",
  done: "Done",
};
export const STATE_ORDER: TaskState[] = ["you", "working", "ci", "reviewer", "stuck", "done"];

const SHAPES: Record<TaskState, React.ReactNode> = {
  you: <><circle cx="7" cy="4.6" r="2.15" stroke="#e3b341" strokeWidth="1.35" /><path d="M3.1 11.6c.55-2.35 2.05-3.45 3.9-3.45s3.35 1.1 3.9 3.45" stroke="#e3b341" strokeWidth="1.35" strokeLinecap="round" /></>,
  working: <><circle cx="7" cy="7" r="5" stroke="#2f7a46" strokeWidth="1.5" opacity=".28" /><path d="M7 2a5 5 0 0 1 0 10" stroke="#6cc58c" strokeWidth="1.85" strokeLinecap="round" /></>,
  ci: <><circle cx="7" cy="7" r="5.15" stroke="#e3b341" strokeWidth="1.35" /><path d="M7 4.05v3.2l2.4 1.4" stroke="#e3b341" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" /></>,
  reviewer: <><rect x="4" y="3" width="2.1" height="8" rx="0.6" fill="#a0a9b6" /><rect x="7.9" y="3" width="2.1" height="8" rx="0.6" fill="#a0a9b6" /></>,
  stuck: <><path d="M7 1.7 13.1 12.4H.9L7 1.7Z" fill="#f85149" /><rect x="6.35" y="5.2" width="1.3" height="3.5" rx="0.4" fill="#2c1517" /><rect x="6.35" y="9.6" width="1.3" height="1.3" rx="0.4" fill="#2c1517" /></>,
  done: <><circle cx="7" cy="7" r="5.15" stroke="#3fb950" strokeWidth="1.35" /><path d="M4.3 7.15 6.2 9.1 9.8 5.1" stroke="#3fb950" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></>,
};

export function TaskStateIcon({ state, label = STATE_LABEL[state] }: { state: TaskState; label?: string }) {
  return (
    <svg className="ico" viewBox="0 0 14 14" fill="none" role="img" aria-label={label}>
      <title>{label}</title>
      {SHAPES[state]}
    </svg>
  );
}
