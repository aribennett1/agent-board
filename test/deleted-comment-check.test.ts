import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A synthetic gh: logs its args, answers from a rules file (first rule whose `match` is in the args wins).
const dir = mkdtempSync(join(tmpdir(), 'ab-delcheck-'));
const rulesFile = join(dir, 'rules.json');
const logFile = join(dir, 'calls.log');
const fake = join(dir, 'gh');
writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, args.join(' ') + '\\n');
const joined = args.join(' ');
const rules = JSON.parse(fs.readFileSync(${JSON.stringify(rulesFile)}, 'utf8'));
const r = rules.find((x) => joined.includes(x.match));
if (!r) process.exit(0);
if (r.stdout) process.stdout.write(r.stdout);
if (r.stderr) process.stderr.write(r.stderr + '\\n');
process.exit(r.exit ?? 0);
`);
chmodSync(fake, 0o755);
process.env.AB_GH = fake;
process.env.AB_GH_OWNER = 'wrong-owner';
const { reviewCommentExists, reviewCommentCheck, commentRepoOf, myReviewComments } = await import('../bin/gh-enrich.mjs');

type Rule = { match: string; exit?: number; stderr?: string; stdout?: string };
const rules = (r: Rule[]) => writeFileSync(rulesFile, JSON.stringify(r));
const calls = () => readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
beforeEach(() => { writeFileSync(logFile, ''); rules([]); });
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

const URL = 'https://github.com/acme-test/widgets/pull/7#discussion_r123456';
const NOT_FOUND = 'gh: Not Found (HTTP 404)';
const SAML = 'gh: Resource protected by organization SAML enforcement. You must grant your credentials access. (HTTP 403)';
const check = (url = URL) => reviewCommentExists(url, new Map());

test('live comment exists; no owner in the URL is unknown', () => {
  assert.equal(check(), 'exists');
  assert.equal(check('#discussion_r123456'), 'unknown');
  assert.equal(check('https://example.com/x#discussion_r1'), 'unknown');
});

test('URL forms give owner and repo', () => {
  assert.deepEqual(commentRepoOf(URL), { owner: 'acme-test', repo: 'widgets' });
  assert.deepEqual(commentRepoOf('https://github.com/acme-test/widgets/pull/7#issuecomment-9'), { owner: 'acme-test', repo: 'widgets' });
  assert.deepEqual(commentRepoOf('https://api.github.com/repos/acme-test/widgets/pulls/comments/5'), { owner: 'acme-test', repo: 'widgets' });
  assert.equal(commentRepoOf('discussion_r5'), null);
});

test('a 404 on the comment with a readable repo is deleted', () => {
  rules([{ match: 'pulls/comments/123456', exit: 1, stderr: NOT_FOUND }]);
  assert.equal(check(), 'deleted');
  assert.equal(reviewCommentCheck(URL, new Map()).state, 'deleted');
});

test('issue comments are checked too', () => {
  rules([{ match: 'issues/comments/55', exit: 1, stderr: NOT_FOUND }]);
  assert.equal(check('https://github.com/acme-test/widgets/pull/7#issuecomment-55'), 'deleted');
});

for (const [name, repoErr] of [
  ['SSO 403', SAML],
  ['repo 404', NOT_FOUND],
  ['auth 401', 'gh: Bad credentials (HTTP 401)'],
] as const) {
  test(`404 on the comment but the repo check fails (${name}) is unknown`, () => {
    rules([
      { match: 'pulls/comments/', exit: 1, stderr: NOT_FOUND },
      { match: 'api repos/acme-test/widgets', exit: 1, stderr: repoErr },
    ]);
    assert.equal(check(), 'unknown');
  });
}

for (const [name, stderr] of [
  ['SAML 403', SAML],
  ['rate limit 403', 'gh: API rate limit exceeded (HTTP 403)'],
  ['429', 'gh: Too Many Requests (HTTP 429)'],
  ['500', 'gh: Server Error (HTTP 500)'],
  ['502', 'gh: Bad Gateway (HTTP 502)'],
  ['network', 'error connecting to api.github.com'],
  ['empty stderr', ''],
] as const) {
  test(`${name} on the comment is unknown`, () => {
    rules([{ match: 'pulls/comments/', exit: 1, stderr }]);
    assert.equal(check(), 'unknown');
  });
}

test('a comment id containing 404 with a non-404 error is unknown (command line is not matched)', () => {
  rules([{ match: 'pulls/comments/4404040404', exit: 1, stderr: SAML }]);
  assert.equal(check('https://github.com/acme-test/widgets/pull/7#discussion_r4404040404'), 'unknown');
  rules([{ match: 'pulls/comments/4404040404', exit: 1, stderr: '' }]);
  assert.equal(check('https://github.com/acme-test/widgets/pull/7#discussion_r4404040404'), 'unknown');
});

test('the owner comes from the URL, never the default', () => {
  check();
  const c = calls();
  assert.ok(c.length > 0);
  assert.ok(c.every((l) => l.includes('repos/acme-test/widgets')), c.join('\n'));
  assert.ok(!c.some((l) => l.includes('wrong-owner') || l.includes('example-org')));
});

test('the repo check runs at most once per repo per run', () => {
  rules([{ match: 'pulls/comments/', exit: 1, stderr: NOT_FOUND }]);
  const cache = new Map();
  for (const id of [1, 2, 3]) assert.equal(reviewCommentExists(`https://github.com/acme-test/widgets/pull/7#discussion_r${id}`, cache), 'deleted');
  assert.equal(reviewCommentExists('https://github.com/acme-test/gadgets/pull/2#discussion_r9', cache), 'deleted');
  const repoCalls = calls().filter((l) => /^api repos\/acme-test\/(widgets|gadgets) --silent$/.test(l));
  assert.deepEqual(repoCalls.sort(), ['api repos/acme-test/gadgets --silent', 'api repos/acme-test/widgets --silent']);
});

test('a failed repo check is cached too', () => {
  rules([
    { match: 'pulls/comments/', exit: 1, stderr: NOT_FOUND },
    { match: 'api repos/acme-test/widgets --silent', exit: 1, stderr: SAML },
  ]);
  const cache = new Map();
  assert.equal(reviewCommentExists(URL, cache), 'unknown');
  assert.equal(reviewCommentExists('https://github.com/acme-test/widgets/pull/7#discussion_r2', cache), 'unknown');
  assert.equal(calls().filter((l) => l === 'api repos/acme-test/widgets --silent').length, 1);
});

test('listing comments paginates, and deletion is never inferred from a list miss', () => {
  rules([
    { match: 'api user', stdout: 'me\n' },
    { match: '--paginate', stdout: '' },
  ]);
  assert.deepEqual(myReviewComments('widgets', 7), []);
  assert.ok(calls().some((l) => l.includes('--paginate')));
  // The empty list changes nothing: existence is asked per comment id and a live comment still exists.
  assert.equal(check(), 'exists');
});
