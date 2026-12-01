// Structural slice of Blocker (src/my-pr-status.ts), so the server and the UI can both import this file.
type Blocker = { who: "eric" | "product" | "qa" | "ci" | "base" | "engineer" | "reviewers"; label: string; link?: string };

/** "You", "Engineer", "Reviewers: a, b", "CI", "Product", "QA", "#n to merge". */
export function waitPhrase(b: Blocker, reviewers: string[] = []): string {
  switch (b.who) {
    case "eric": return "You";
    case "engineer": return "Engineer";
    case "reviewers": return reviewers.length ? `Reviewers: ${reviewers.join(", ")}` : "Reviewers";
    case "ci": return "CI";
    case "product": return "Product";
    case "qa": return "QA";
    case "base": {
      const n = /#(\d+)/.exec(b.label)?.[1] ?? /\/pull\/(\d+)/.exec(b.link ?? "")?.[1];
      return n ? `#${n} to merge` : "Base PR to merge";
    }
  }
}
