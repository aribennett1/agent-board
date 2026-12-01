// Finds where a review comment's anchored code went when the PR head moved. Pure: the caller fetches both file versions.
// Only an exact block match is trusted: the same range, one occurrence, or the strictly nearest of several. Anything else is 'changed'.

export type Relocation = { kind: 'same' } | { kind: 'moved'; start: number; end: number } | { kind: 'changed'; why: string };

const MIN_CHARS = 12; // fewer non-whitespace characters than this is too weak to find again
const lines = (t: string) => t.replace(/\r\n/g, '\n').split('\n');
const same = (a: string[], b: string[]) => a.length === b.length && a.every((l, i) => l.trimEnd() === b[i].trimEnd());
const changed = (why: string): Relocation => ({ kind: 'changed', why });

/** start/end: the 1-based inclusive original range in oldText; the result's range is in newText. */
export function relocateAnchor({ oldText, newText, start, end }: { oldText: string; newText: string; start: number; end: number }): Relocation {
  const old = lines(oldText), now = lines(newText);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > old.length) return changed('the original lines are not in the file');
  const block = old.slice(start - 1, end);
  if (block.every((l) => !l.trim()) || block.join('').replace(/\s/g, '').length < MIN_CHARS) return changed('the anchored code is too short to find again');
  if (same(block, now.slice(start - 1, end))) return { kind: 'same' };
  const hits: number[] = [];
  for (let i = 0; i + block.length <= now.length; i++) if (same(block, now.slice(i, i + block.length))) hits.push(i + 1);
  if (!hits.length) return changed('the anchored code is no longer in the file');
  const dist = hits.map((h) => Math.abs(h - start)), best = Math.min(...dist);
  if (dist.filter((d) => d === best).length > 1) return changed('the anchored code appears in several equally near places');
  const at = hits[dist.indexOf(best)];
  return { kind: 'moved', start: at, end: at + block.length - 1 };
}
