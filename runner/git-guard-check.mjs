// The worker git shim's check (idea-888): runner/git-shim/git runs `node git-guard-check.mjs <git argv>` in git's cwd and
// env for argv that may be a write. Exit 0 = run the real git; exit 77 = refused (the reason is on stderr). Any other exit
// (an import error, a crash) is refused by the shim too, so a broken check never lets a write through.
// Read-only workers (VS_GIT_READ_ONLY=1): on exit 0 stdout carries readOnlyGitPlan's plan, which the shim evals before it
// execs git (no plan: refused).
import { GIT_READ_ONLY_ENV, gitArgvViolation, gitGuardRefusalText, isWorkerAgent, readOnlyGitPlan, readOnlyGitRefusalText, readOnlyGitWrite } from './git-guard.mjs';

// VS_GIT_REAL: the real git the shim found (alias lookups must not depend on PATH order); the shim always sets it.
const git = process.env.VS_GIT_REAL || 'git';
const env = { ...process.env };
delete env.VS_GIT_REAL; // judge (and look aliases up in) the env the real git will get
// The pre-commit hook also runs outside the shims. Workers never finish
// merges in main, even when calling Git directly.
const hook = process.argv[2] === '--pre-commit';
// idea-2839: a read-only worker (Grok Review/Pre-check, ACP adapter sets VS_GIT_READ_ONLY=1) gets no git write in any repo,
// and its reads run with every helper switched off (1219C-G grok r2).
let readOnly = false;
if (env[GIT_READ_ONLY_ENV] === '1') {
  if (hook) readOnly = readOnlyGitWrite(['commit'], { cwd: process.cwd(), env, git });
  else {
    const r = readOnlyGitPlan(process.argv.slice(2), { cwd: process.cwd(), env, git });
    if (r.label) readOnly = r.label;
    else process.stdout.write(r.plan);
  }
}
const v = readOnly || env[GIT_READ_ONLY_ENV] === '1' ? null : gitArgvViolation(hook ? ['commit'] : process.argv.slice(2), {
  cwd: process.cwd(), env, git, allowMergeCommit: hook && !isWorkerAgent({}, env),
});
if (readOnly) {
  process.stderr.write(`${readOnlyGitRefusalText(readOnly)}\n`);
  process.exitCode = 77;
} else if (v) {
  process.stderr.write(`${gitGuardRefusalText(v)}\n`);
  process.exitCode = 77;
}
