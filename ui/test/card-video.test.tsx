// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Decision, ThreadEntry } from "../src/data/types";
import { DecisionCard, isCardVideo } from "../src/DecisionCard";
import { Thread } from "../src/Thread";

const d = (extra: Partial<Decision> = {}): Decision => ({
  id: "planner-video-card",
  card_ref: null,
  context: "Planner recorded a short walkthrough of the login email timing question.",
  question: "Does this explainer cover the login email timing?",
  what_happens_after: "Planner uses the answer on the ticket.",
  options: [
    { id: "yes", label: "Yes" },
    { id: "no", label: "No" },
  ],
  created_at: "2026-11-28T19:40:00.000Z",
  ...extra,
});

afterEach(cleanup);

describe("card video", () => {
  it("renders a video tag at card width when the card has a /replies mp4", () => {
    const { container } = render(
      <DecisionCard decision={d({ video: "/replies/planner-video-card-1.mp4" })} index={1} onAnswer={vi.fn()} />,
    );
    const video = container.querySelector("video.card-video") as HTMLVideoElement | null;
    expect(video).not.toBeNull();
    expect(video!.getAttribute("src")).toBe("/replies/planner-video-card-1.mp4");
    expect(video!.hasAttribute("controls")).toBe(true);
    expect(video!.getAttribute("preload")).toBe("metadata");
    expect(video!.hasAttribute("playsinline") || (video as any).playsInline === true).toBe(true);
    expect(container.querySelector("video.card-video")!.closest("figure")!.className).toBe("card-video-wrap");
  });

  it("does not render a video for a missing field or an outside URL", () => {
    const { container: a } = render(<DecisionCard decision={d()} index={1} onAnswer={vi.fn()} />);
    expect(a.querySelector("video")).toBeNull();
    const { container: b } = render(
      <DecisionCard decision={d({ video: "https://evil.example/clip.mp4" })} index={1} onAnswer={vi.fn()} />,
    );
    expect(b.querySelector("video")).toBeNull();
    expect(isCardVideo("/replies/ok.mp4")).toBe(true);
    expect(isCardVideo("/replies/../ok.mp4")).toBe(false);
    expect(isCardVideo("/replies/ok.webm")).toBe(false);
  });

  it("renders a video in a reply thread when the entry has a /replies mp4", () => {
    const entry: ThreadEntry = {
      at: "2026-11-28T19:41:00.000Z",
      from: "bot",
      text: "Here is the walkthrough.",
      video: "/replies/decision-planner-video-card-1.mp4",
    };
    const { container } = render(<Thread itemKey="decision:planner-video-card" thread={[entry]} onSend={async () => true} />);
    const video = container.querySelector("video.thread-video");
    expect(video).not.toBeNull();
    expect(video!.getAttribute("src")).toBe("/replies/decision-planner-video-card-1.mp4");
    expect(video!.hasAttribute("controls")).toBe(true);
    expect(video!.getAttribute("preload")).toBe("metadata");
  });
});
