import './helpers/clean-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REVIEW_COMMANDS, WRAPPED_READ_COMMANDS, reviewToolRefusal } from '../runner/source-guard.mjs';

function makeReviewFixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), 'vs-review-census-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const repo = join(tmp, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const home = join(tmp, 'home');
  mkdirSync(home, { recursive: true });
  const env = { VS_ROLE: 'worker', VS_GIT_READ_ONLY: '1', HOME: home, PATH: '/usr/bin:/bin' };
  const refuse = (command, cwd = repo) => reviewToolRefusal({ kind: 'execute', rawInput: { command } }, cwd, env);
  return { repo, home, refuse };
}

test('idea-2832 census: allowlist membership separates pure wrapped reads from guarded commands', () => {
  for (const cmd of ['cut', 'tr', 'nl', 'comm', 'paste', 'jq']) {
    assert.ok(WRAPPED_READ_COMMANDS.includes(cmd), `expected ${cmd} in WRAPPED_READ_COMMANDS`);
    assert.ok(REVIEW_COMMANDS.includes(cmd), `expected ${cmd} in REVIEW_COMMANDS`);
  }
  for (const cmd of ['sort', 'uniq', 'file', 'tree']) {
    assert.ok(!WRAPPED_READ_COMMANDS.includes(cmd), `expected ${cmd} NOT in WRAPPED_READ_COMMANDS`);
    assert.ok(REVIEW_COMMANDS.includes(cmd), `expected ${cmd} in REVIEW_COMMANDS`);
  }
});

test('idea-2832 census: all 10 read-only census commands pass in normal read-only invocations and pipelines', (t) => {
  const { refuse } = makeReviewFixture(t);
  const allowed = [
    // Pure read-only census commands
    'cut -d: -f1 a.txt',
    "tr -d '\\r'",
    'nl -ba a.txt',
    'comm -23 a.txt b.txt',
    'paste a.txt b.txt',
    "jq '.foo' a.json",
    'git ls-files | xargs cut -d: -f1',
    'git ls-files | xargs nl -ba',
    "find src -name '*.json' -exec jq -r '.name' {} +",
    // Guarded census commands in safe read-only forms
    'sort -rn a.txt',
    'sort -t: -k2,2 -u a.txt',
    'sort -to -k1 a.txt',
    'sort -- --output=a.txt',
    'uniq -c',
    'uniq -c a.txt',
    'uniq -c -',
    'uniq -f 1 a.txt',
    'uniq -cf 1 a.txt',
    'uniq -cf1 a.txt',
    'uniq -s 2 -w 10 a.txt',
    'uniq --skip-fields 1 a.txt',
    'uniq --skip-fields=1 a.txt',
    'uniq --skip-chars 2 --check-chars 5 a.txt',
    'uniq --ch 5 a.txt',
    'uniq -- a.txt',
    'file a.txt',
    'file -bi a.txt',
    'file -mC a.txt',
    'file -- -C',
    'tree -L 2',
    'tree -a -I node_modules src',
    'tree -- -o',
    // Combined census pipelines
    "git log --format='%an' | sort | uniq -c | sort -rn | head -10",
    "cat a.txt | tr 'A-Z' 'a-z' | cut -d, -f1 | sort -u | nl -ba",
    "jq -r '.items[].id' a.json | sort | uniq -d",
  ];
  for (const command of allowed) {
    assert.equal(refuse(command), null, `expected allowed: ${command}`);
  }
});

test('idea-2832 census: write/exec options, positional outputs, dynamic args, wrappers, and redirects are refused', (t) => {
  const { refuse } = makeReviewFixture(t);
  const refused = [
    // sort write/exec escapes
    'sort -o out a.txt',
    'sort -oout a.txt',
    'sort -rno out a.txt',
    'sort -rnoout a.txt',
    'sort a.txt -o out',
    'sort --output=out a.txt',
    'sort --output out a.txt',
    'sort --outp=out a.txt',
    'sort --out=out a.txt',
    'sort --compress-program=sh a.txt',
    'sort --compress-program sh a.txt',
    'sort --comp=sh a.txt',
    'sort $UNSET_OPT a.txt',
    // uniq positional output escapes
    'uniq in out',
    'uniq -c in out',
    'uniq - out',
    'uniq in -',
    'uniq -- in out',
    'uniq -- -c out',
    'uniq -f 1 in out',
    'uniq -cf 1 in out',
    'uniq -cf1 in out',
    'uniq -s 2 -w 10 in out',
    'uniq --skip-fields 1 in out',
    'uniq --skip-fields=1 in out',
    'uniq --skip-chars 2 --check-chars 5 in out',
    'uniq --count in out',
    'uniq --c in out',
    'uniq in -c out',
    'uniq $UNSET_ARG',
    'uniq -- $UNSET_ARG',
    // file write escapes
    'file -C',
    'file -bC',
    'file -C -m my.magic',
    'file --compile',
    'file --comp',
    'file $UNSET_OPT a.txt',
    // tree write escapes
    'tree -o out',
    'tree -oout',
    'tree -ao out',
    'tree -L 2 -o out',
    'tree --output=out',
    'tree --outp=out',
    'tree $UNSET_OPT',
    // Guarded commands refused under xargs / find -exec
    'echo a.txt | xargs sort',
    'echo in out | xargs uniq',
    'echo a.txt | xargs file',
    'echo src | xargs tree',
    'find src -exec sort -o out {} \\;',
    'find src -exec file -C {} \\;',
    // Shell redirects still refused
    'sort -rn a.txt > out.txt',
    'uniq -c a.txt >> out.txt',
    "jq '.foo' a.json > out.json",
    'cut -d: -f1 a.txt > out.txt',
    'tree -L 2 > tree.txt',
  ];
  for (const command of refused) {
    assert.match(refuse(command) ?? '', /vs review read-only/, `expected refused: ${command}`);
  }
});
