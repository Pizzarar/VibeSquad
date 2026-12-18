import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEarnedTrust } from "../../server/earned-trust.mjs";

const start = Date.parse("2026-12-01T00:00:00Z");
export const at = n => start + n * 1000;
export const jsonl = entries => entries.map(e => JSON.stringify(e)).join("\n") + "\n";

// Private repo with real immutable ranges. Nothing relies on a current branch,
// the developer's registry or an existing worktree for the unit.
export function earnedTrustFixture(t) {
  const home = mkdtempSync(join(tmpdir(), "earned-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "Example");
  const agents = join(home, "runner", "agents"), archive = agents + "-archive";
  for (const dir of [root, agents, archive, join(home, "teams", "squad")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [{ id: "squad", paths: [root] }] }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "-qm", "base", "--allow-empty");
  let seq = 0;
  function change(...files) {
    const base = git("rev-parse", "HEAD");
    for (const file of files) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), String(++seq));
    }
    git("add", ".");
    git("commit", "-qm", "unit");
    return { base, tip: git("rev-parse", "HEAD") };
  }
  function reverted(file) {
    const { base } = change(file);
    git("revert", "--no-edit", "HEAD");
    const { tip } = change("src/cards/list.ts");
    return { base, tip };
  }
  const normal = change("src/cards/list.ts");
  function spawn(n, profile, opts = {}) {
    const { branch = "unit-" + n, ts = at(n), lane = "ui", stakes = "normal", range = normal,
      model = "gpt-6.3-astra", provider = "codex", labels = {}, reply = "PASS 0/0/0 " + range.tip } = opts;
    const id = "rn-" + (++seq);
    const stamped = profile === "Review" && !opts.noStamp ? {
      "vs.review-branch": branch, "vs.review-tip": range.tip,
      "vs.review-base": range.base, "vs.review-writers": "codex",
    } : {};
    const events = [{ type: "created", ts, provider, model, cwd: join(home, "worktrees", "Example", branch),
      meta: { profile, team: "squad", lane, role: "worker", labels: { stakes, ...stamped, ...labels } },
      systemPrompt: opts.systemPrompt }];
    if (opts.switchModel) events.push({ type: "meta", ts, patch: { model: opts.switchModel } });
    for (const text of [reply, ...(opts.replies ?? [])]) {
      if (!text) continue;
      events.push({ type: "input", text: "check", ts }, { type: "output", text: text.slice(0, 9), ts },
        { type: "output", text: text.slice(9), ts }, { type: "turn_done", stopReason: "end_turn", ts });
    }
    const file = join(opts.archive ? archive : agents, id + ".jsonl");
    writeFileSync(file, jsonl(events));
    if (opts.duplicate) copyFileSync(file, join(archive, id + ".jsonl"));
    return id;
  }
  const write = (n, opts) => spawn(n, "Implement", { ts: at(n) - 50, reply: "", ...opts });
  const review = (n, opts) => spawn(n, "Review", { provider: "claude", model: "claude-opus-5-5", ...opts });
  const unit = (n, opts, writer) => { write(n, writer); return review(n, opts); };
  const series = (count, offset = 0) => { for (let n = 1; n <= count; n++) unit(offset + n); };
  return { home, agents, normal, git, change, reverted, spawn, write, review, unit, series, read: () => readEarnedTrust(home, { fresh: true }) };
}
