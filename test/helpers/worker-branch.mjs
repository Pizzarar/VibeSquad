import { execFileSync } from "node:child_process";

// origin/master is ahead of landed and behind the checked-out unit. No remote.
export function workerRepo(cwd) {
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", ...args,
  ], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "unit");
  git("commit", "--allow-empty", "-m", "landed");
  git("branch", "landed");
  git("commit", "--allow-empty", "-m", "base");
  git("update-ref", "refs/remotes/origin/master", "HEAD");
  git("commit", "--allow-empty", "-m", "outstanding");
  git("branch", "master"); // local master is not the source of truth
  return git;
}
