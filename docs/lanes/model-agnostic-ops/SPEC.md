# model-agnostic-ops: rule enforcement spec (block B4 of docs/PLAN_MODEL_AGNOSTIC_1211.md)

Why: a rule that lives only in the injected prompt (`server/hooks/agent-duties.ts` EVERYONE_LAYER / WORKER_PACK / BUDDY_PACK /
HUB_*_RULES, mirrored in `server/profiles.mjs` SHARED_NOTE_PREFIX, `src/profiles.ts`, `docs/profiles/`) is followed by Claude and
skipped by loosely-following ACP providers (opencode, agy, codex). A rule that matters must be a gate every provider reaches.

## The three gate points (what "every provider" means)

| Gate point | Reaches | File |
| --- | --- | --- |
| R17 lead and Buddy source writes (B1) | Registry-selected hooks, ACP edit permissions and PATH shims | `runner/source-guard.mjs` checks visible destinations in main `src/`, `server/` and `runner/`. agy 1.5.30 print mode confirmed `write_file` and `edit_file` with `Path`. Docs and linked worktrees remain editable. Leads can run `git merge` in a clean main tree they own. Arbitrary programs and generated paths can escape these checks. |
| Claude PreToolUse hook (workers) | claude only | `runner/drain-hook.mjs --git-guard`, installed by `runner/adapters/claude.mjs` |
| Worker PATH shim dir | every provider, any shell the agent spawns (not an absolute `/bin/x`, not a rewritten PATH) | `runner/git-shim/{git,mkdir}`, put first on PATH by `applyGitShim` (`runner/git-guard.mjs`) from `runner/runner.mjs agentEnv` |
| ACP `$SHELL` gate (acp-mid-turn-drain-gate) | ACP agents (opencode, custom; NOT agy or codex, see the next two rows) whose provider runs tool commands as `$SHELL -c <cmd>`; only the agent's own top-level command (`VS_SHELL_GATE=1` passes every descendant through) | `runner/shell-shim/bash` -> `runner/shell-gate-check.mjs` -> `shellCommandRefusal`; set by `applyShellGate` (`runner/shell-gate.mjs`) from `runner/adapters/acp.mjs` start (workers, plus every role when the runner has a drain file). Not on PATH; `agentEnv` strips an inherited one |
| agy PreToolUse hook (acp-shell-gate-agy-verify, agy-gate-gaps) | agy only, POSIX only (win32: `agyGateArgs` adds nothing, the hook command is `sh`; agy is ungated there): its `run_command` types into a PTY terminal and never runs `$SHELL -c` (live 12-11, agy 1.5.29: `gate= shell0=bash`, `sleep 45` ran) | `runner/agy-gate/.agents/hooks.json` (one group per matcher: `run_command`, `manage_task`, `send_command_input`, `shell_exec`) -> `runner/agy-hook.mjs` `agyHookDecision` (`agyCommandText`: `CommandLine`; `manage_task` `Action: send_input` `Input`; `send_command_input` `Input`; `shell_exec` `Command`) -> `acpGateRefusal` (`runner/rule-gates.mjs`, the shell gate's own env reader: `VS_SHELL_GATE_DRAIN`, `VS_ROLE`). The ACP adapter adds `--add-dir runner/agy-gate` (`agyGateArgs`) exactly when it installs the `$SHELL` gate. Deny = `{"decision":"deny","reason"}`. Pass (`agyPassOutput`): `run_command` prints `{"decision":"ask"}` (agy asks for every run_command anyway: no extra round trip, live S2/S3); task tools print nothing (agy fails open = no hook; `ask` would add a permission request, live S1 vs S2/S4). `{}` is a deny (live); a crash or missing node (exit 127) prints nothing and fails open (live S3) |
| Grok Build ACP (`grok-sub`, G1 369552b1, live capture 12-17 rn-79d73287881c) | Review/Pre-check only. Shell gate NOT reached: grok 2.0.21 runs `bash` from PATH (`bash -O extglob -c "IFS= builtin read -r -d '' __cursor_command <&5 ..."`, command on fd 5), never `$SHELL`; read-only commands auto-run, writes send `session/request_permission`. PATH git/mkdir shims untested; native hook enforcement unverified; its reads are unprompted (E5 probe before any row goes active) | `runner/adapters/acp.mjs`, 12-19 (idea-2839, @bug 1219C-G): Review/Pre-check run Grok `default` mode (shell on) under the owner's 12-18 posture, behind a read-only gate in two layers. (1) `session/request_permission` -> `reviewToolRefusal` (`runner/source-guard.mjs`), fail closed: only kinds `read`/`search`/`execute` are granted; a missing toolCall or any other kind is denied; an execute command is read from `command`/`CommandLine`/`cmd`/a string `rawInput`/an argv array (`toolCommandText`) and denied when none is readable; edit titles, shell writes inside any checkout and any git off the allowlist are denied. (2) `VS_GIT_READ_ONLY=1` makes the worker git shim send every git call (no fast path) to `readOnlyGitWrite` (`runner/git-guard.mjs`), an allowlist: `READ_ONLY_GIT_SUBS` (status, diff, log, show, rev-parse, ls-files, ls-tree, cat-file, blame, grep, merge-base, describe, rev-list, shortlog, for-each-ref, show-ref, name-rev, ...) plus list/get forms of branch, tag, worktree, config, stash, reflog, remote, symbolic-ref, hash-object (no `-w`); everything else (fetch, reset, checkout, switch, update-ref, plumbing, external `git-<x>`) is refused, as are `-c` keys off a read-only list, `--config-env`, `--exec-path=`, `--output` and `grep -O`; aliases resolve as git does. `GIT_OPTIONAL_LOCKS=0`. Shell writes outside a checkout are a visible-path check only (review L3, accepted under the 12-18 posture). Only the provider's `readOnlyModes` (`ask`) keep the strict path: mandatory confirmed mode (fails closed), every `session/request_permission` denied incl. unknown tool kinds, leave-mode kill. win32 always takes the strict `ask` path (`applyGitShim` is a no-op there, so layer 2 is absent) until a Windows shim exists. Both paths: no MCP servers, login expiry (`~/.grok/auth.json` `cursor::session.expires_at`) checked at start and before every turn, GROK_API_KEY/GROK_TOKEN/VS_GROK_SUB_TOKEN stripped; no Implement, no bestRoles, no active rows; usage meter = `grok usage --json` (G3, subprocess only: no auth token read, login-expiry check reads `cursor::session.expires_at`); dedicated cap key separate from `opencode-xai` (`ROUTE_POOLS` keys `[]`, `quotaMatchers` `["grok-sub"]`; `PROVIDERS.grok` `capPool: GROK_SUB_POOL`, `turnCap: 2`); coordinator profiles exclude grok (`readOnlyWorker`, `coordinator-profiles.mjs`; adapter start accepts only Review/Pre-check workers); rows `grok-4.5`/`4.6`/`4.7` all `trial` with no `bestRoles`; `zdr:false`/`privacyUnverified:true` (live `is_zdr:false`) and the validator refuses a privacy-unverified row as `active`, so no row goes active until the owner's privacy decision (owner card open); no routing chain includes grok-sub yet (G4 pending) |
| codex PreToolUse hook (acp-shell-gate-codex) | codex only (codex 0.177.3 bundled by `@agentclientprotocol/codex-acp` 2.14.1), POSIX only (win32: `codexGateEnv` adds nothing). codex ignores `$SHELL`: it runs each command as a literal `/bin/bash -lc '<cmd>'` (app-server `commandExecution.command`, live 12-12; probe rn-bd8ff2e73408: SHELL=<shim>, `sleep 45` ran 45 s) | the ACP adapter sets `CODEX_CONFIG` (`codexGateEnv`, `runner/codex-hook.mjs`) exactly when it installs the `$SHELL` gate. codex-acp passes its `hooks` table as `codex app-server -c hooks=<toml>` (dist/index.js `prepareCodexStartupConfig`) and every other key into the thread/start, load and fork `config`. One group `PreToolUse` matcher `Bash` -> `NODE_OPTIONS= "${VS_SHELL_GATE_NODE:-node}" runner/codex-hook.mjs` -> `codexHookDecision` (payload `tool_name:"Bash"`, `tool_input.command` = the agent's unwrapped command, live capture) -> `acpGateRefusal`. Trust is scoped to that one hook (r2): hooks from `-c` have source `sessionFlags` and start `untrusted`, and codex skips untrusted hooks (live: hooks/list + a SessionStart probe). The adapter adds `hooks.state."/<session-flags>/config.toml:pre_tool_use:<i>:0".trusted_hash` in the same `-c hooks=` table (`codexHookKey`, `codexHookHash` = codex's sha256 over the sorted-key JSON `{event_name, hooks:[{async, command, timeout, type}], matcher}`, reproduced against 5 hashes codex printed), and never `bypass_hook_trust`. Live: with r1's bypass, a planted `.codex/hooks.json` in a trusted project ran; with the scoped entry it stays `untrusted` and did not run, while ours blocked `sleep 45`. A codex update that changes the hash shape turns our hook untrusted (gate off): `test/codex-hook.test.mjs` asks the installed codex binary (`hooks/list`, throwaway `CODEX_HOME`) and fails then. The owner's `~/.codex/config.toml` (where persisted trust lives) is never written. Deny = `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason"}}` (model sees `Command blocked by PreToolUse hook: <reason>`); pass = no output; a crash warns and exits 0. Fail open, live (r2 M1): a hook that exits non-zero (127, node missing) or outlives its timeout is `status:"failed"` (`hook exited with code 127` / `hook timed out after 2s`) and the command runs; `onFailure` defaults to `continue`, and `onFailure="block"` exists (refuses: `This hook is configured to block continuation on failure`) but is not set, as the shell gate fails open. A non-string `tool_input.command`: an argv array is joined, anything else warns on stderr and passes. Typed input: `write_stdin` fires no PreToolUse (live: 2 calls, 1 hook run), so workers also get `features.unified_exec_tty=false` (removed later only if VS set it: `VS_CODEX_GATE` records what VS added): exec_command loses its tty option and a running session's stdin is closed (`write_stdin failed: stdin is closed for this session`, live). Leads keep TTY sessions (gap below). Live 12-12 (createAcpAdapter, worker, agent-full-access, gpt-6.3-astra): `sleep 45` -> `Command blocked by PreToolUse hook: vs rule-gate R6: refused`, turn done in 7.7 s; `echo ok-gate-pass` ran |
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
| **R6 waiting: no sleep/poll loops** | **gate (B4)** | Claude: `hookRuleRefusal` -> `pollCommandRefusal` (`runner/rule-gates.mjs`): `sleep >= 30s` anywhere, or `sleep >= 3s` inside while/until/for. Hook-only (Claude); loops are scoped to the `while/until/for ... done` body. There is deliberately NO PATH `sleep` shim: it runs for the worker's whole process tree, so it cannot tell an agent's wait from a test's dummy child (it broke proc-groups, git-spawn, worktree-sweep and win-git-runner tests, Review-Opus rn-2e3652ef40f4). ACP (acp-mid-turn-drain-gate): the `$SHELL` gate runs the same `pollCommandRefusal` (via `shellCommandRefusal`) on the command an ACP worker hands its shell, depth 0 only, so a test's `sleep 45` child passes (`test/acp-shell-gate.test.mjs`). ACP gaps: see Workarounds |
| R6 leads/Buddies wait with `vs watch add` | enforceable | the shim and hook are worker-only; extend to leads = put the shim dir on lead PATH too (Overlord wake loops are legitimate; needs the owner's call) |
| R6 workers: no background shell / Monitor then end turn | **gate (partial)** | Runner `_drainRefusesHold` + turn-end park hold; Claude `drain-hook.mjs` refuses `run_in_background` during a drain only. ACP mid-turn (acp-mid-turn-drain-gate): the `$SHELL` gate refuses a command that backgrounds itself (`&`, nohup, setsid, disown: `selfBackgrounds`) while `drain.json` is active (`activeDrain`, the hook's own read), every role; agy gets the same check through its PreToolUse hook (live S1, agy-gate-gaps), win32 excepted. A provider-native async run (agy `WaitMsBeforeAsync`) is still turn-end only: see Workarounds |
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
| HUB LEAD escalation ladder and coordinated restarts | **gate (partial)** | Only the owner or Overlord can request a restart. Run `vs restart request <tip> --needs <Live-Needs tokens>` as soon as a merge needs it. The server drains immediately and fires when ready or at the deadline. Use `--window` only if the owner asks. The server enforces the 100k lead-handoff floor. |
| WORKER: final message is the report, never `vs send` the lead | advice | server forwards the final message; a stray `send` is harmless |
| WORKER: foreground tests, no `run_in_background`/Monitor | **gate (partial)** | see R6 row |

## Converted in B4 (the top three enforceable rules that ACP providers skipped)

1. **R19 scratch** (`mkdir`/clone/copy outside managed roots): most-violated rule (`/tmp/x`, sibling folders); had only a warn-once Claude hook, so ACP got nothing. Now a refusal for both.
2. **R6 sleep/poll waits**: a worker burning turns in `sleep 60` loops is the common ACP failure; Claude's own tool timeout hides it, others do not.
3. **R10 release scripts**: irreversible and outward (publish, signing); enforced in the script itself, so no provider path can skip it. Merge-without-verdict was a candidate and is already provider-neutral through the git hooks (idea-883), so it was not re-done.

Tests: `test/rule-gates.test.mjs` (each rule refused from a claude hook call and from a fake-ACP worker env, plus allowed cases), `test/dir-guard.test.mjs`.
Prompt lines: see "Open" (the shrink to a one-line pointer waits on B1, which owns `server/profiles.mjs`).

## Workarounds and follow-ups (R11)

- **ACP mid-turn drain veto + R6** (shipped in acp-mid-turn-drain-gate): option (b), a `$SHELL` wrapper judged once at depth 0. Why not (a)
  `session/request_permission`: providers ask only when their own policy says so (opencode's bash is allow-by-default, agy auto-runs
  with `allowAutoRunCommands`), and the params carry a title, not a guaranteed `rawInput`, so there is no command to judge on most
  calls. Why not (c) PATH `nohup`/`setsid`/`disown` shims: they act on the whole process tree (the B4 `sleep` shim lesson) and miss
  `cmd &`, which only the shell-string check sees. opencode (verified in its v2.3.2 bundle) runs `$SHELL -c <cmd>` when `$SHELL` is an
  absolute file, else `bash` from PATH. Fail mode: a check that cannot run ALLOWS with a stderr warning (failing closed would refuse
  every command the agent runs); the turn-end `Runner._drainRefusesHold` stays as the backstop. Gaps (named follow-ups, for the lead to queue):
  - `acp-shell-gate-agy-verify` (done): the live probe showed the miss (`echo gate=$VS_SHELL_GATE shell0=$0; sleep 45` -> `gate= shell0=bash`,
    45s, CRLF output: a PTY terminal). agy is now gated by its native PreToolUse hook (row "agy PreToolUse hook" above), verified live: a
    worker's `sleep 45` -> `tool call denied by pre-tool hook: vs rule-gate R6: refused ...`, `echo` still runs through agy's permission
    request.
  - `agy-gate-gaps` (done, live on agy-claude, claude-sonnet-5-5-low, 4 short sessions S1-S4 12-11):
    - Drain veto live (S1, worker, drain.json open): `sleep 5 &` and `nohup sleep 3 > /dev/null 2>&1 &` -> `tool call denied by pre-tool
      hook: VibeSquad is draining for a runtime restart (...): this command backgrounds itself ...`.
    - Input typed into a running command: agy 1.5.29 exposes it as `manage_task {Action: "send_input", Input, TaskId}` (live hook
      payload S1; actions list/kill/status/send_input), not `send_command_input`. Now gated (S4: `bash` sent to the background, then
      send_input `sleep 45` -> `input sent to a running command (manage_task): vs rule-gate R6: refused`, `sleep 3 &` during a drain ->
      the detach refusal, `echo fed-ok` / status / kill pass with no permission request). `send_command_input` {Input} and `shell_exec`
      {Command} (step types in the binary, never offered to the model in an ACP session) are matched defensively, unverified live.
    - L1: agy sends `session/request_permission` for every `run_command` with no hook at all (S2 baseline: 2 commands, 2 requests), and
      `allow` / `ask` / empty / exit 127 all still asked once (S3), so `ask` on run_command costs nothing. On `manage_task` an `ask` adds a
      request the baseline never sends (S1 vs S2), so the task tools pass with no output (S4: 1 request, for the run_command only).
    - L2: missing node -> the hook command exits 127 with no stdout; agy fails open (S3: `echo probe-127` ran, no hook text reached the
      model). Unit test: `test/agy-hook.test.mjs` L2.
  - `acp-shell-gate-codex` (done): codex runs a literal `/bin/bash -lc` and ignores `$SHELL` (probe rn-bd8ff2e73408). It is now gated by its
    native PreToolUse hook (row "codex PreToolUse hook" above), verified live: a worker's `sleep 45` -> `Command blocked by PreToolUse hook:
    vs rule-gate R6: refused ...` (7.7 s turn), `echo` runs. Left: a codex LEAD's input typed into a TTY exec session (`write_stdin`)
    skips the hook, so `x &` typed into an interactive bash during a drain is turn-end only; codex's `exec_command` with a short
    `yield_time_ms` is a provider-native async run (next bullet). The drain veto via the codex hook is unit-tested, not live-tested.
  - Provider-native async/background flags (agy `WaitMsBeforeAsync`, `Blocking:false`) look like a plain foreground command to the
    shell: drain veto stays turn-end only for those (`_drainRefusesHold`). agy: the PreToolUse payload does carry `WaitMsBeforeAsync`
    (live: `{"CommandLine":"cat","WaitMsBeforeAsync":500}`), but every run_command goes to the background once it outlives that wait
    (schema: max 10000 ms; S1: `cat` -> `running as a background task with task id ...`), and whether it will is unknown before it
    runs. Refusing on the flag would refuse every agy command during a drain, so this stays turn-end only (agy-gate-gaps).
  - An agent command that exports `VS_SHELL_GATE=1` into a provider that captures its env, or that runs `/bin/bash -c` itself, skips the
    gate (accident guard, not a sandbox). win32: no gate (POSIX sh shim, same as `runner/git-shim`), and agy is ungated on win32 too
    (`agyGateArgs` skips `--add-dir` there; the hook command is POSIX sh; agy runs hooks with `cmd /c` on Windows).
- Gaps that stay: absolute paths (`/bin/mkdir`), rewritten PATH, provider-native file tools (the same limits as the git shim; accident guard, not a sandbox). win32 has no shims (POSIX sh).

## Capability score proposals and inspection

`@usa` proposes registry score changes in `docs/lanes/usage/MODEL_RESEARCH_<mmdd>.md` using this table. The example reproduces the active Helium Pre-check prior. Cheap Gemini runs use `gemini-helium-medium`, then `gemini-4-hydrogen-low` and `gemini-4-neon-low` for a missing or model-capped choice. A shared Gemini quota cap uses the role’s existing cross-pool chain.

| model | role | score | basis | n | asOf |
| --- | --- | --- | --- | --- | --- |
| `gemini-helium` | `pre-check` | 70 | `web` | 0 | 2026-12-18 |

- Use a registry model ID and a supported role key. The registry stores `{ score, basis, n, asOf }` under `roleScores[role]`. The score is a finite number from 0 through 100, inclusive. Higher scores rank ahead in the comparable candidate set.
- Use `web` with `n = 0` until the candidate and at least two distinct peer models each have at least 20 positively priced matched runs in the same role, stakes and logged tier. Each run needs an attributed first verdict (PASS or FAIL) and merge cost. Match runs and merges one to one. Count only the candidate's matched runs in that exact cell for measured `n`. Never pool across cells or treat aggregate `byProfile` volume as qualification.
- [The December 16 calibration](../usage/MODEL_RESEARCH_1216.md#L13) qualifies only Implement at normal stakes and mid tier. Keep the web priors in `roleScores`. A qualifying row adds `implementNormalMid` with the same four fields and basis `measured`. Its primary `scoreSource` cites the calibration and `webScoreSource` cites the dated public evidence for all its web scores. Direct and hosted models are separate rows. Opus and Haiku lack two qualifying peers and retain web scores.
- `effectiveRoleScore(row, role, candidate)` returns the selected evidence and its matching source. Only `implement` with `stakes=normal`, `tier=mid` and a matching requested tier selects the measurement. Missing stakes or tier, a cross-tier fallback, and static provider chains use the base entry. Older unscoped entries keep their original behavior. Rung, walk and spill comparisons use the same selection. Scores never add eligibility. Carbon has no automatic mid rung. The report's illustrative Tier A walks use unscoped scores, so use Neon's web 86 there.
- Set `asOf` to the evidence date as a valid `YYYY-MM-DD` calendar date. Registry validation warns when `asOf` is more than 30 days old.
- Cite the evidence in the row-level `scoreSource` as an exact, tracked, repo-relative `<path>#L<number>` anchor. The validator accepts the usage lane's `MODEL_RESEARCH_<mmdd>[A-Z].md` series (the letter is optional) and the model-agnostic-ops lane's `GO_BAKEOFF_<mmdd>.md` or `ROLE_FIT_MAP.md`. The one-based line must be a table row with the exact model ID or route ID as a token in its first cell. The Helium example uses `docs/lanes/usage/MODEL_RESEARCH_1218B.md#L32`. Recheck anchors when editing research tables.
- A human with `@mod` reviews the evidence, cohort, scores, and anchors before approving the registry diff. `@mod` applies approved changes manually. Proposals are never auto-applied.

`vs profiles --roles` shows capability ranks for the displayed role and tier at normal stakes. With `--json`, each role's `capabilities[pool]` gives `{ rank, scoreSource }` for the model in `rungs[pool]`. Ranks are one-based positions in the R1 ordering of the displayed rungs. An unscored role/rung has `null` for both fields. Custom provider orders or unknown ladder models have no numeric rank, and scored rungs still cite their source. Actual spawns also account for live modes, quota, Review writer lineage, and other request constraints.

## Global role provider chains (idea-2695)

The owner or Overlord can replace the whole provider list for one role or several roles in one request. Use role keys from `vs profiles --roles --json`. For example, to prefer Claude for both coordinators, run

```sh
vs profiles chain set lead,brainstorm claude antigravity-cli codex
```

Use `--json` for the saved chains and Review coverage warnings. Choose providers and pools supported by the Settings role editor. The server resolves exact aliases such as `openai` to `codex`. Empty lists, unsupported providers, unknown keys and duplicates after canonicalization reject the entire request.

The POST to `/__vibesquad/providers/chain` shares the provider mode authorization, file lock and audit path. It backs up a v1 file before migrating and saves all changes in a single atomic rename. Each selected v2 role keeps its order in `providers`. The `providersExplicit` flag protects custom orders matching historical defaults on reload. Restoring the current registry order clears the flag so future default upgrades apply.

A custom chain takes precedence over capability rank for automatic role spawns and role-based successors. Setting the exact current registry order restores capability ranking for known rungs. Explicit picks and inherited named profiles retain their existing behavior. Modes, tier and Review eligibility, hosted pools, quota and available headroom still affect the result. Inspect the saved order with `vs profiles --roles`. The example leaves Pre-check unchanged.

## Open

- Prompt shrink: R6/R10/R19 text still reads in full in all rule sources (agent-duties.ts, profiles.mjs, src/profiles.ts, `docs/profiles/*`, sync tests `test/r10-rule-sync.test.mjs`, `test/profiles.test.mjs`). Shrinking needs one scripted edit across them; `server/profiles.mjs` is B1's file, so it waits for B1 to land.
