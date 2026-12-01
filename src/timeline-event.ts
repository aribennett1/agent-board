// The shape of one PR timeline event (src/pr-timeline.ts builds them, ui/src/GhPrRow.tsx draws them). No imports, so the UI can use it.
export type TimelineKind = 'opened' | 'ready' | 'draft' | 'review' | 'comment' | 'reply' | 'commit' | 'force-push' | 'ci' | 'label';
export type TimelineEvent = { at: string; kind: TimelineKind; who?: string; text: string; url?: string };
