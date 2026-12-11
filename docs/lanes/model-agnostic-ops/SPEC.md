# model-agnostic-ops: rule enforcement spec (block B4 of docs/PLAN_MODEL_AGNOSTIC_1211.md)

Why: a rule that lives only in the injected prompt (`server/hooks/agent-duties.ts` EVERYONE_LAYER / WORKER_PACK / BUDDY_PACK /
HUB_*_RULES, mirrored in `server/profiles.mjs` SHARED_NOTE_PREFIX, `src/profiles.ts`, `docs/profiles/`) is followed by Claude and
skipped by loosely-following ACP providers (opencode, agy, codex). A rule that matters must be a gate every provider reaches.

## The three gate points (what "every provider" means)

| Gate point | Reaches | File |
| --- | --- | --- |
| Claude PreToolUse hook (workers) | claude only | `runner/drain-hook.mjs --git-guard`, installed by `runner/adapters/claude.mjs` |
| Worker PATH shim dir | every provider, any shell the agent spawns (not an absolute `/bin/x`, not a rewritten PATH) | `runner/git-shim/{git,mkdir}`, put first on PATH by `applyGitShim` (`runner/git-guard.mjs`) from `runner/runner.mjs agentEnv` |
| The guarded script/CLI/server refuses by itself | every provider, no bypass short of editing the tool | `cli/vs.mjs` (role checks), `server/release.mjs`, `scripts/sign-windows.mjs`, `.githooks/*` + `server/push-guard.mjs` |

New in B4: the shared pure checks in `runner/rule-gates.mjs` (called by the hook AND by the shims through
`runner/cmd-guard-check.mjs`, so the two paths cannot drift) and `server/release-gate.mjs` (R10).

## Inventory

`gate` = enforced today (file named). `enforceable` = a gate is possible, sketch given. `advice` = judgment or style, stays prompt-only.

| Rule | Status | Gate / sketch |
| --- | --- | --- |
| lead lookup (`vs who lead`) | advice | a lookup habit; `vs who` is the primitive |
| needs-you ask with one `--alt` per option | enforceable | `cli/vs.mjs` needs-you parse (:688): refuse a `--lean`/`--decides` ask whose text lists "A, B or C" with fewer `--alt`s; heuristic, low value |
| workers have no `vs log` verb (WORKER_PACK 1) | **gate** | `cli/vs.mjs:748` (worker may write only done/blocker/metric) + the server's role check on the agent token |
| `vs log --since-me` catch-up | advice | |
| R1 cap shell output | enforceable | PATH shim `head`-style cap is intrusive; a hook-side warning on unbounded `cat`/`grep -r` was rejected: false positives. Stays advice |
| R2/R7 re-check git state before commit/push/merge, fetch at most hourly | advice | cost rule; the commit/merge/push themselves are gated (see R17, merge verdict) |
| R3 images: no re-reads, right-sized screenshots | advice | provider tool layer |
| R4 large files: grep first, offset/limit | advice | provider tool layer (Claude Read already caps) |
| **R6 waiting: no sleep/poll loops** | **gate (B4)** | Claude: `hookRuleRefusal` -> `pollCommandRefusal` (`runner/rule-gates.mjs`): `sleep >= 30s` anywhere, or `sleep >= 3s` inside while/until/for. Hook-only (Claude); loops are scoped to the `while/until/for ... done` body. There is deliberately NO PATH `sleep` shim: it runs for the worker's whole process tree, so it cannot tell an agent's wait from a test's dummy child (it broke proc-groups, git-spawn, worktree-sweep and win-git-runner tests, Review-Opus rn-2e3652ef40f4). ACP R6 coverage moves to follow-up task `acp-mid-turn-drain-gate` (top-level agent commands only) |
| R6 leads/Buddies wait with `vs watch add` | enforceable | the shim and hook are worker-only; extend to leads = put the shim dir on lead PATH too (Overlord wake loops are legitimate; needs the owner's call) |
| R6 workers: no background shell / Monitor then end turn | **gate (partial)** | Runner `_drainRefusesHold` + turn-end park hold; Claude `drain-hook.mjs` refuses `run_in_background` during a drain only. ACP mid-turn: workaround below |
| R8 worktrees via `vs worktree create`, `@lane` handles | **gate (partial)** | `server/team-worktrees.mjs` sanctuary; loose dirs refused by R19 gate. `git worktree add` by hand in a sibling folder: enforceable by judging `git worktree add <path>` in `runner/git-guard.mjs` (out of scope: "no new git gate") |
| R9 owner shorthand decoding, queue split | advice | |
| **R10 releases: only the Release Desk** | **gate (B4)** | `server/release-gate.mjs` `releaseRefusal`, called first in `server/release.mjs` and `scripts/sign-windows.mjs` (not `--check`): any agent (`VS_AGENT_ID` set, every provider) outside lane `release-desk` exits 3. Tag/publish by raw `git tag`/`gh release`: `server/push-guard.mjs` tag guard + `test/release-tag-guard.test.mjs` cover tags; `gh release create` is not gated (enforceable: PATH shim for `gh`) |
| R11 small fixes in-unit, queue the rest, workarounds need a follow-up | advice | plan lint exists for plans ("a workaround with no follow-up is not ready", BRAINSTORM_PACK) but is a prompt rule too; enforceable: `vs spec write` refuses a block marked Workaround with no follow-up |
| R12 owner principles escalate to Overlord | advice | |
| R13 act on your lean | advice | |
| R14 already-covered check | advice | |
| R15 owner times in US Eastern | enforceable | lint on `vs log needs-you`/decision text for bare `UTC`/`Z` times; low value, advice for now |
| R16 cite, don't rehash | advice | |
| **R17 main checkout is shared (git writes)** | **gate (idea-888, no new gate)** | `runner/git-guard.mjs` (Claude hook) + `runner/git-shim/git` -> `runner/git-guard-check.mjs` (every provider). Merge needs a passing verdict: `.githooks/pre-merge-commit`, `.githooks/pre-commit`, `.githooks/pre-push` -> `server/push-guard.mjs` + `server/verdict.mjs` (idea-883). Lane tag on merge subject: `server/push-guard.mjs` (idea-452). All git hooks: provider-neutral |
| R18 relay owner go-signals in 3 lines | advice | |
| **R19 scratch dirs** | **gate (B4)** | Claude: `hookRuleRefusal` -> `scratchCommandRefusal` (mkdir / `git clone` / `cp -r` / New-Item targets via `dirsCreatedBy`, judged by `isManagedDir`, `runner/dir-guard.mjs`; was warn-once, now a refusal). Any provider: PATH shim `runner/git-shim/mkdir` -> `mkdirArgvRefusal` (fast path: relative targets from inside `~/.vibesquad/`). The PATH shim's mkdir (not the Claude hook, which stays strict) also allows the XDG roots (`XDG_{CONFIG,CACHE,DATA,STATE}_HOME`, defaults `~/.config`, `~/.cache`, `~/.local/share|state`; an override that is relative, `/`, `$HOME` or outside `$HOME` is ignored) and `node_modules` beside a `package.json` (`isToolStateDir`). ACP gap: `cp -r`, `git clone`, file writes via the provider's own tools and `mktemp -d` are not seen |
| Attribution (Community Accolades) | enforceable | `test/credits-attribution.test.mjs` is a repo test; a commit-msg hook for "inspired by" without a "Thanks to" line is possible, noisy |
| BUDDY: read the brief first, never implement, plan table, ping format | advice | `vs spec` / plan lint partly; Buddies have no shell write gate |
| BUDDY: lead at budget -> `handoff_lead`, never raw archive | **gate** | server refuses a raw archive of a healthy lead (`vs lead handoff` floor, 100k tokens) |
| BUDDY: only the owner's click completes a Team | **gate** | server accepts completion only from the UI action |
| HUB: no `docs/PLAN_*.md`, no feature-lane Lead | enforceable | server spawn path could refuse a hub Buddy's `spawn_worker role=lead` for a non-hub lane; `vs spawn` already refuses Buddy/digest spawns by agents (`runner/runner.mjs` DIGEST_SPAWN_LABELS) |
| HUB LEAD: escalation ladder, restart windows, `--urgent` | **gate (partial)** | `vs restart` is owner/Overlord-only (server); lead-handoff floor 100k (server); restart windows (`vs restart request`) |
| WORKER: final message is the report, never `vs send` the lead | advice | server forwards the final message; a stray `send` is harmless |
| WORKER: foreground tests, no `run_in_background`/Monitor | **gate (partial)** | see R6 row |

## Converted in B4 (the top three enforceable rules that ACP providers skipped)

1. **R19 scratch** (`mkdir`/clone/copy outside managed roots): most-violated rule (`/tmp/x`, sibling folders); had only a warn-once Claude hook, so ACP got nothing. Now a refusal for both.
2. **R6 sleep/poll waits**: a worker burning turns in `sleep 60` loops is the common ACP failure; Claude's own tool timeout hides it, others do not.
3. **R10 release scripts**: irreversible and outward (publish, signing); enforced in the script itself, so no provider path can skip it. Merge-without-verdict was a candidate and is already provider-neutral through the git hooks (idea-883), so it was not re-done.

Tests: `test/rule-gates.test.mjs` (each rule refused from a claude hook call and from a fake-ACP worker env, plus allowed cases), `test/dir-guard.test.mjs`.
Prompt lines: see "Open" (the shrink to a one-line pointer waits on B1, which owns `server/profiles.mjs`).

## Workarounds and follow-ups (R11)

- **ACP mid-turn drain veto** (`runner/adapters/acp.mjs` ~:440 note): ACP has no PreToolUse equivalent, so a restart drain is enforced only at turn end (`Runner._drainRefusesHold`). The same gap blocks hook-side `run_in_background` and loop detection for ACP. Follow-up queued: `vs task set acp-mid-turn-drain-gate` in `docs/lanes/model-agnostic-ops/TASKS.json` ("ACP mid-turn drain via git-shim-style PATH gate for background shells"; there is no `vs task add`) (a PATH shim for `nohup`/`setsid`/`disown` plus a shell-wrapper `$SHELL` shim that sees `&`, reading `drain.json` like `runner/drain-hook.mjs`).
- R6 sleep/poll waits from ACP agents: no gate (no PATH `sleep` shim, see the R6 row). Same follow-up task `acp-mid-turn-drain-gate`, top-level agent commands only.
- Gaps that stay: absolute paths (`/bin/mkdir`), rewritten PATH, provider-native file tools (the same limits as the git shim; accident guard, not a sandbox). win32 has no shims (POSIX sh).

## Open

- Prompt shrink: R6/R10/R19 text still reads in full in all rule sources (agent-duties.ts, profiles.mjs, src/profiles.ts, `docs/profiles/*`, sync tests `test/r10-rule-sync.test.mjs`, `test/profiles.test.mjs`). Shrinking needs one scripted edit across them; `server/profiles.mjs` is B1's file, so it waits for B1 to land.
