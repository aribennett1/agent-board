import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readGithubWrites, setGithubWrites, githubWritesView } from '../src/github-writes.ts';
import { open } from '../src/db.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'ghw-'));

test('switch file: missing is on, a typo is off, exceptions parsed', () => {
  const d = dir();
  assert.deepEqual(readGithubWrites(join(d, 'none.env')), { on: true, allow: [], file: join(d, 'none.env') });
  const f = join(d, 'g.env');
  writeFileSync(f, '# c\nGITHUB_WRITES=of\nGITHUB_WRITES_ALLOW=br/x, #2551\n');
  assert.equal(readGithubWrites(f).on, false);
  assert.deepEqual(readGithubWrites(f).allow, ['br/x', '2551']);
});

test('setGithubWrites flips only the switch line, keeps comments and exceptions, and logs who did it', () => {
  const d = dir(), f = join(d, 'g.env');
  writeFileSync(f, '# Eric\nGITHUB_WRITES=off\nGITHUB_WRITES_ALLOW=2551\n');
  const db = open(':memory:');
  const v = setGithubWrites(db, true, { by: 'Eric (board chip)', file: f });
  assert.equal(v.on, true);
  assert.equal(readFileSync(f, 'utf8'), '# Eric\nGITHUB_WRITES=on\nGITHUB_WRITES_ALLOW=2551\n');
  const row = db.prepare("SELECT kind, text FROM activity_log ORDER BY id DESC LIMIT 1").get() as { kind: string; text: string };
  assert.equal(row.kind, 'github_writes.on');
  assert.match(row.text, /Eric \(board chip\)/);
  setGithubWrites(db, false, { by: 'Grok Bot for Eric', said: 'pause it', file: f });
  assert.equal(readGithubWrites(f).on, false);
  assert.deepEqual(githubWritesView(db, f), { on: false, allow: ['2551'], file: f, held: 0 });
  const nf = join(d, 'new.env');
  setGithubWrites(null, false, { by: 'x', file: nf });
  assert.equal(readFileSync(nf, 'utf8'), 'GITHUB_WRITES=off\n');
});
