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

test('idea-2832 census: allowlist membership separates pure wrapped reads from guarded commands and excludes jq/tree', () => {
  for (const cmd of ['cut', 'tr', 'nl', 'comm', 'paste']) {
    assert.ok(WRAPPED_READ_COMMANDS.includes(cmd), `expected ${cmd} in WRAPPED_READ_COMMANDS`);
    assert.ok(REVIEW_COMMANDS.includes(cmd), `expected ${cmd} in REVIEW_COMMANDS`);
  }
  for (const cmd of ['sort', 'uniq', 'file']) {
    assert.ok(!WRAPPED_READ_COMMANDS.includes(cmd), `expected ${cmd} NOT in WRAPPED_READ_COMMANDS`);
    assert.ok(REVIEW_COMMANDS.includes(cmd), `expected ${cmd} in REVIEW_COMMANDS`);
  }
  // r1 H1 (tree -R writes 00Tree.html; absent on host) and H4 (jq $ENV secret exposure): excluded from both lists.
  for (const cmd of ['jq', 'tree']) {
    assert.ok(!WRAPPED_READ_COMMANDS.includes(cmd), `expected ${cmd} NOT in WRAPPED_READ_COMMANDS`);
    assert.ok(!REVIEW_COMMANDS.includes(cmd), `expected ${cmd} NOT in REVIEW_COMMANDS`);
  }
});

test('idea-2832 census: all 8 read-only census commands pass in normal read-only invocations and pipelines', (t) => {
  const { refuse } = makeReviewFixture(t);
  const allowed = [
    // Pure read-only census commands
    'cut -d: -f1 a.txt',
    "tr -d '\\r'",
    'nl -ba a.txt',
    'comm -23 a.txt b.txt',
    'paste a.txt b.txt',
    'git ls-files | xargs cut -d: -f1',
    'git ls-files | xargs nl -ba',
    // Guarded census commands in safe read-only forms
    'sort -rn a.txt',
    'sort -t: -k2,2 -u a.txt',
    'sort -to -k1 a.txt',
    'sort -tT -k1 a.txt',
    'sort -- --output=a.txt',
    'sort -- -T /tmp',
    'sort -- *.txt',
    'sort -rn -- *.txt',
    "sort 'a*.txt'",
    'sort "a?.txt"',
    'sort a\\*.txt',
    'uniq -c',
    'cat a.txt | uniq -c',
    'uniq -c a.txt',
    "uniq 'a*.txt'",
    'uniq "a?.txt"',
    'uniq a\\*.txt',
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
    'file -mz a.txt',
    'file -mp a.txt',
    'file -Fp a.txt',
    'file -- -C',
    'file -- -z',
    'file -- -p',
    'file --print0 a.txt',
    'file -- *.txt',
    'file -bi -- *.txt',
    "file 'a*.txt'",
    // Safe grep/diff with real end-of-options `--`
    'grep -e -- -- a.txt',
    'grep -e -O a.txt',
    'grep foo -- *.js',
    'diff -F -- -- a.txt b.txt',
    'diff -u -- *.txt',
    'diff --unified -- -a -b',
    'diff --context -- -a -b',
    'diff --unified -- -l a',
    'diff --unified -- --output=out a',
    // Safe find -exec with literal args or globs after `--`
    'find . -exec grep foo -- {} +',
    'find . -exec grep -n foo {} +',
    "find . -exec grep '*' {} +",
    'find . -exec diff -u -- * {} \\;',
    // Combined census pipelines
    "git log --format='%an' | sort | uniq -c | sort -rn | head -10",
    "cat a.txt | tr 'A-Z' 'a-z' | cut -d, -f1 | sort -u | nl -ba",
  ];
  for (const command of allowed) {
    assert.equal(refuse(command), null, `expected allowed: ${command}`);
  }
});

test('idea-2832 census: write/exec options, positional outputs, globs, consumed --, dynamic args, wrappers, and redirects are refused', (t) => {
  const { refuse } = makeReviewFixture(t);
  const refused = [
    // r1 H4 (jq) and H1 (tree) removed from allowlist
    "jq '.foo' a.json",
    "jq -n 'env'",
    "find src -name '*.json' -exec jq -r '.name' {} +",
    'tree -L 2',
    'tree -R -H . src',
    // sort write/exec/tempdir escapes (incl. r1 M2: -T / --temporary-directory)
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
    'sort -T /tmp a.txt',
    'sort -T/tmp a.txt',
    'sort -nT /tmp a.txt',
    'sort -nT/tmp a.txt',
    'sort --temporary-directory=/tmp a.txt',
    'sort --temporary-directory /tmp a.txt',
    'sort --temp=/tmp a.txt',
    'sort --t=/tmp a.txt',
    'sort $UNSET_OPT a.txt',
    // r2 H1: unquoted globs before `--` can expand to options
    'sort *.txt',
    'sort -n *.txt',
    'sort a?.txt',
    'sort [ab].txt',
    'sort -t * a.txt',
    'sort -t* a.txt',
    "sort 'a'*.txt",
    'file *.txt',
    'file -i *.txt',
    'file a?.txt',
    'file -F * a.txt',
    'grep foo *.js',
    'grep -n foo a?.js',
    'diff -u *.txt',
    'echo a | xargs grep *.txt --',
    // uniq positional output & unquoted glob escapes (incl. r1 H2)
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
    'uniq *.txt',
    'uniq a?.txt',
    'uniq [ab].txt',
    'uniq -c *.txt',
    'uniq -- *.txt',
    "uniq 'a'*.txt",
    'uniq $UNSET_ARG',
    'uniq -- $UNSET_ARG',
    // file write & external decompressor escapes (incl. r1 M1: -z/-Z/--uncompress/--uncompress-noreport)
    'file -C',
    'file -bC',
    'file -C -m my.magic',
    'file --compile',
    'file --comp',
    'file -z a.txt',
    'file -Z a.txt',
    'file -iz a.txt',
    'file -iZ a.txt',
    'file --uncompress a.txt',
    'file --uncomp a.txt',
    'file --uncompress-noreport a.txt',
    'file --uncompress-n a.txt',
    // r2 M1: file -p / --preserve-date mutates access timestamps via utimes
    'file -p a.txt',
    'file -ip a.txt',
    'file -bp a.txt',
    'file -F -- -p a.txt',
    'file --preserve-date a.txt',
    'file --pres a.txt',
    'file --pre a.txt',
    'file $UNSET_OPT a.txt',
    // r1 H3: `--` consumed as preceding option's value must NOT terminate option scan
    'sort -t -- -o out.txt a',
    'sort -nt -- -o out.txt a',
    'sort --field-separator -- -o out.txt a',
    'sort -k -- -T /tmp a',
    'file -F -- -C a',
    'file -F -- -z a',
    'file --separator -- --compile a',
    'grep -e -- --filter=sh a',
    'grep -ie -- -O a',
    'grep --regexp -- --filter=sh a',
    'diff -F -- --output=out a',
    'diff --show-function-line -- --output=out a',
    'diff --unified --output=out a',
    'diff --context --output=out a',
    'diff --unified -l a b',
    'uniq -f -- a b',
    'echo a | xargs grep -e --',
    'find src -exec grep -e -- --filter=sh {} +',
    // r3 H1: find -exec / -execdir / -ok / -okdir must preserve glob token metadata for wrapped grep/diff
    'find . -exec grep * {} +',
    'find . -exec diff * {} \\;',
    'find . -execdir grep * {} +',
    'find . -ok grep * {} \\;',
    'find . -okdir diff * {} \\;',
    'find . -exec grep -e -- * {} +',
    'find . -exec grep foo {} + -exec diff * {} \\;',
    // Guarded commands refused under xargs / find -exec
    'echo a.txt | xargs sort',
    'echo in out | xargs uniq',
    'echo a.txt | xargs file',
    'find src -exec sort -o out {} \\;',
    'find src -exec file -C {} \\;',
    // Shell redirects still refused
    'sort -rn a.txt > out.txt',
    'uniq -c a.txt >> out.txt',
    'cut -d: -f1 a.txt > out.txt',
  ];
  for (const command of refused) {
    assert.match(refuse(command) ?? '', /vs review read-only/, `expected refused: ${command}`);
  }
});
