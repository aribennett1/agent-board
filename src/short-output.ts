// Short by default (Eric, Dec 14 2026, 10:09 PM ET: "Build it", on per-item fresh sessions with a board brief): ab help, rules, schema
// and activity printed their whole text into a bot's context each time (about 4.5 MB on Dec 14 2026: help 45 KB a call, activity --json up to
// 348 KB). Each now prints a short form; --full prints everything, the way it did before. --json (machine output) is unchanged except for
// activity, whose rows are capped like its text.

/** The --full flag every short-by-default command takes. */
export const FULL_FLAG = '--full';
const INDEX_LINE_MAX = 110;

/**
 * The pointer every short form ends with (cost audit Dec 29 2026: after the Dec 26 help pass, fresh subagents followed "--full prints
 * everything" to 15 KB of rules and 71 KB of help, 92 times in two days, and every later step re-read it). It names the one-command form
 * first and says what --full costs.
 */
export const FULL_COSTS = 'every later step re-reads what you print, so prefer ab help <cmd> (one command, 1-2 KB) over --full';

/**
 * The help index: every indented line of the help header that starts with "ab <cmd>", trimmed and clipped to 110 chars, under a
 * one-line lead that names ab help <cmd> first and says what --full costs (FULL_COSTS).
 *
 * @example
 * ```ts
 * import { helpIndex } from './short-output.ts'
 * const out = helpIndex(['  ab say --ref KEY "text"   posts a note', 'not a command'])
 * assert.match(out, /^ab commands \(one line each\)\. ab help <cmd> prints one command in full; ab help --full prints all of them \(about 70 KB\); every later step/)
 * assert.ok(out.endsWith('\n  ab say --ref KEY "text"   posts a note'))
 * ```
 */
export function helpIndex(head: string[]): string {
  const cmds = head.filter((l) => /^\s+ab [\w-]/.test(l)).map((l) => {
    const t = l.trim();
    return t.length > INDEX_LINE_MAX ? t.slice(0, INDEX_LINE_MAX - 1).trimEnd() + '…' : t;
  });
  return ['ab commands (one line each). ab help <cmd> prints one command in full; ab help --full prints all of them (about 70 KB); ' + FULL_COSTS + '.', '', ...cmds.map((c) => '  ' + c)].join('\n');
}

/**
 * The synopsis of one command: the first header line of its "ab <cmd>" (or "ab <cmd>|<alias>") section (what ab help <cmd> starts with), trimmed and clipped to
 * 200 chars; null when the header has no such section. The brief prints these for the commands it names, so a fresh subagent has the
 * flags without a lookup.
 *
 * @example
 * ```ts
 * import { helpSynopsis } from './short-output.ts'
 * const head = ['  ab say --bot B --text "..." [--ref KEY]   a statement, no answer', '      more lines', '  ab sayx --y', '  ab push-card|ready-push --pr N']
 * assert.equal(helpSynopsis(head, 'say'), 'ab say --bot B --text "..." [--ref KEY]   a statement, no answer')
 * assert.equal(helpSynopsis(head, 'push-card'), 'ab push-card|ready-push --pr N')
 * assert.equal(helpSynopsis(head, 'nope'), null)
 * ```
 */
export function helpSynopsis(head: string[], cmd: string): string | null {
  const want = new RegExp('^\\s+ab ' + cmd.replace(/[^\w-]/g, '') + '(?:[\\s|]|$)');
  const line = head.find((l) => want.test(l));
  if (!line) return null;
  const t = line.trim().replace(/\s{4,}/g, '   ');
  return t.length > 200 ? t.slice(0, 199).trimEnd() + '…' : t;
}

const PARA_CLIP = 320;

/**
 * A markdown note as its title and, for each "## " section, the heading and its first paragraph (lines joined, clipped to 320 chars),
 * ending with "(Short form. ab help <cmd> prints the rules of one command; <fullCommand> prints every rule; <FULL_COSTS>.)".
 *
 * @example
 * ```ts
 * import { markdownSummary } from './short-output.ts'
 * const out = markdownSummary('# Rules\n\n## One\n\nFirst para.\nmore\n\nSecond.', 'ab rules --full')
 * assert.equal(out, '# Rules\n\n## One\nFirst para. more\n\n(Short form. ab help <cmd> prints the rules of one command; ab rules --full prints every rule; every later step re-reads what you print, so prefer ab help <cmd> (one command, 1-2 KB) over --full.)\n')
 * ```
 */
export function markdownSummary(md: string, fullCommand: string): string {
  const lines = md.split('\n');
  const out: string[] = [];
  const title = lines.find((l) => /^# /.test(l));
  if (title) out.push(title);
  for (let i = 0; i < lines.length; i++) {
    if (!/^## /.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && !lines[j].trim()) j++;
    const para: string[] = [];
    while (j < lines.length && lines[j].trim() && !/^#/.test(lines[j])) para.push(lines[j++].trim());
    const p = para.join(' ');
    out.push('', lines[i], p.length > PARA_CLIP ? p.slice(0, PARA_CLIP - 1).trimEnd() + '…' : p);
  }
  out.push('', '(Short form. ab help <cmd> prints the rules of one command; ' + fullCommand + ' prints every rule; ' + FULL_COSTS + '.)');
  return out.join('\n') + '\n';
}

/**
 * The "## <heading>" section of a markdown note whose heading names ab <cmd> (as in "## `ab reply`"), with its heading and a
 * "(From ab rules.)" tail; null when none does. The tail no longer points at --full: this is already the one command asked for.
 *
 * @example
 * ```ts
 * import { markdownSection } from './short-output.ts'
 * const md = '# T\n## `ab reply`\nbody\n## other\nx'
 * assert.equal(markdownSection(md, 'reply'), '## `ab reply`\nbody\n\n(From ab rules.)')
 * assert.equal(markdownSection(md, 'say'), null)
 * ```
 */
export function markdownSection(md: string, cmd: string): string | null {
  const lines = md.split('\n');
  const want = new RegExp('^## .*\\bab ' + cmd.replace(/[^\w-]/g, '') + '\\b');
  const start = lines.findIndex((l) => want.test(l));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^## /.test(lines[end])) end++;
  return lines.slice(start, end).join('\n').trim() + '\n\n(From ab rules.)';
}

/** ab activity: rows and text per row by default, and the ceilings without --full. */
export const ACTIVITY = { limit: 15, maxLimit: 50, text: 160, jsonText: 300 } as const;
