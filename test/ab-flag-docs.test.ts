// ab flag docs: every --flag each `ab` command accepts is in that command's section of the bin/ab.mjs header, and no section
// documents a flag its command does not accept. Uses the shared eric-skills helper (ops/docblock/cli_flags.py, the same code the
// pre-commit hook uses, configured by .docblock.json): command_report() gives each command's accepted flags (dispatch branches
// unioned and narrowed, plus `Flags parsed elsewhere (cmd):` header lines) and its "undocumented" / "not_accepted" flags.
// command_report counts every flag in a section, so a flag named after `ab <another command>` (or another program) on the same
// line is read here with documented_flags() and not held against this command. A command with no header section is checked
// against its `ab rules` section instead (docs/BOT-RULES.md, from src/bot-rules.ts), which is what `ab help <cmd>` prints for it.
// What the checker cannot see is listed in KNOWN_CHECKER_LIMITS below; an entry that no longer matches a problem fails the test.
// Run alone: npm test -- test/ab-flag-docs.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { rulesMarkdown } from '../src/bot-rules.ts';

const ROOT = join(import.meta.dirname, '..');
const DOCBLOCK_DIR = process.env.DOCBLOCK_DIR ?? '/workspace/eric-skills/ops/docblock';

type Kind = 'undocumented' | 'not_accepted';
type Problem = { command: string; flag: string; kind: Kind; message: string };

// Flags the docs get right but the checker misreads. One entry per (command, flag, kind), no wildcards; each must still match
// a problem the checker reports, so a fixed checker or a removed flag makes the test fail until the entry goes.
const KNOWN_CHECKER_LIMITS: { command: string; flag: string; kind: Kind; reason: string }[] = [
  { command: 'raise', flag: '--changed', kind: 'not_accepted', reason: 'read through the ["--changed", "--force-card"] array (planChanged)' },
  { command: 'raise', flag: '--force-card', kind: 'not_accepted', reason: 'read through the ["--changed", "--force-card"] array (planChanged)' },
  { command: 'help', flag: '--full', kind: 'not_accepted', reason: 'read through the FULL_FLAG constant (src/short-output.ts)' },
  { command: 'activity', flag: '--full', kind: 'not_accepted', reason: 'read through the FULL_FLAG constant (src/short-output.ts)' },
  { command: 'rules', flag: '--full', kind: 'not_accepted', reason: 'read through the FULL_FLAG constant (src/short-output.ts)' },
  { command: 'qa-record', flag: '--fail', kind: 'not_accepted', reason: 'read through the ["--pass", "--fail"] array (shortVerdict)' },
  { command: 'qa-escape', flag: '--pass', kind: 'undocumented', reason: 'shared qa-record branch: only qa-record reads it (shortVerdict is set for qa-record only)' },
  { command: 'qa-escape', flag: '--note', kind: 'undocumented', reason: 'shared qa-record branch: read only when shortVerdict is set, which is qa-record only' },
  { command: 'qa-finding', flag: '--pass', kind: 'undocumented', reason: 'shared qa-record branch: only qa-record reads it (shortVerdict is set for qa-record only)' },
  { command: 'qa-finding', flag: '--note', kind: 'undocumented', reason: 'shared qa-record branch: read only when shortVerdict is set, which is qa-record only' },
];

const PY = `
import json, re, sys
sys.path.insert(0, sys.argv[1])
from cli_flags import command_report, documented_flags, header_sections, header_text
cfg = json.loads(sys.argv[2])
rules = json.loads(sys.stdin.read())
path, var, prefix = cfg["file"], cfg.get("var", "cmd"), cfg.get("prefix", "")
text = open(path, encoding="utf-8").read()
report = command_report(text, var, prefix, path)
secs = header_sections(header_text(path, text), prefix)
probs = []
def add(name, flag, kind, msg):
    probs.append({"command": name, "flag": flag, "kind": kind, "message": msg})
for name, r in report.items():
    label = (prefix + name).strip()
    if not r["documented"]:
        sec = rules.get(name)
        if sec is None:
            for f in r["flags"]:
                add(name, f, "undocumented", f"{label} (line {r['line']}): no header section or ab rules section, but it accepts {f}")
            continue
        named = set(re.findall(r"(?<![\\w-])(--[a-z][\\w-]*)", sec))
        for f in r["flags"]:
            if f not in named:
                add(name, f, "undocumented", f"{label}: {f} is accepted (branch at line {r['line']}) but not in its ab rules section")
        continue
    for f in r["undocumented"]:
        add(name, f, "undocumented", f"{label}: {f} is accepted (branch at line {r['line']}) but not in its header section")
    doc = re.sub(r"(?<![\\w/-])" + re.escape(prefix) + re.escape(name) + r"(?![\\w:.-])", "SELF", secs[name])
    _ours, other = documented_flags(doc, "")
    for f in r["not_accepted"]:
        if f not in other:
            add(name, f, "not_accepted", f"{label}: {f} is in its header section but the command does not accept it")
print(json.dumps({"commands": len(report), "problems": probs}))
`;

/** {command: section text} of the "## `ab <command>`" sections of the ab rules note (the fallback ab help uses). */
function rulesSections(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of rulesMarkdown().split(/^(?=## )/m)) {
    const m = /^## .*?\bab ([\w-]+)/.exec(part);
    if (m) out[m[1]] = part;
  }
  return out;
}

const config = JSON.parse(readFileSync(join(ROOT, '.docblock.json'), 'utf8')) as { cli_commands: { file: string }[] };
const same = (p: Problem, k: (typeof KNOWN_CHECKER_LIMITS)[number]) => p.command === k.command && p.flag === k.flag && p.kind === k.kind;

for (const cli of config.cli_commands) {
  test(`${cli.file}: each command's flags match its header section`, () => {
    assert.ok(existsSync(join(DOCBLOCK_DIR, 'cli_flags.py')), `the docblock helper is missing: ${DOCBLOCK_DIR} (set DOCBLOCK_DIR)`);
    const r = spawnSync('python3', ['-c', PY, DOCBLOCK_DIR, JSON.stringify(cli)], {
      cwd: ROOT, encoding: 'utf8', timeout: 60_000, input: JSON.stringify(rulesSections()),
    });
    assert.equal(r.status, 0, r.stderr);
    const { commands, problems } = JSON.parse(r.stdout) as { commands: number; problems: Problem[] };
    assert.ok(commands > 20, `only ${commands} commands found in ${cli.file}: the dispatch scan is broken`);
    const real = problems.filter((p) => !KNOWN_CHECKER_LIMITS.some((k) => same(p, k))).map((p) => p.message);
    assert.deepEqual(real, [], real.join('\n'));
    const stale = KNOWN_CHECKER_LIMITS.filter((k) => !problems.some((p) => same(p, k)));
    assert.deepEqual(stale, [], 'KNOWN_CHECKER_LIMITS entries that match no problem any more (remove them):\n' + stale.map((k) => `${k.command} ${k.flag} ${k.kind}`).join('\n'));
  });
}

test('KNOWN_CHECKER_LIMITS has one entry per (command, flag, kind), each with a reason', () => {
  const keys = KNOWN_CHECKER_LIMITS.map((k) => `${k.command} ${k.flag} ${k.kind}`);
  assert.equal(new Set(keys).size, keys.length, 'duplicate entries');
  for (const k of KNOWN_CHECKER_LIMITS) {
    assert.match(k.flag, /^--[a-z][\w-]*$/, `${k.command}: a flag, not a pattern: ${k.flag}`);
    assert.ok(k.reason.trim().length > 10, `${k.command} ${k.flag}: give a reason`);
  }
});
