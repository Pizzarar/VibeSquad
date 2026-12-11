// The worker PATH gate's check for non-git commands (B4, docs/lanes/model-agnostic-ops/SPEC.md): runner/git-shim/{mkdir,sleep} run
// `node cmd-guard-check.mjs <mkdir|sleep> <argv...>` in the command's cwd and env. Exit 0 = run the real command; exit 77 = refused
// (the reason is on stderr); any other exit (an import error, a crash) is refused by the shim too: it fails closed.
import { argvRuleRefusal } from './rule-gates.mjs';

const [cmd, ...args] = process.argv.slice(2);
const why = argvRuleRefusal(cmd, args, { cwd: process.cwd(), env: process.env });
if (why) {
  process.stderr.write(`${why}\n`);
  process.exitCode = 77;
}
