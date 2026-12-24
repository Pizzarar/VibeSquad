# Release record: VibeSquad v0.4.1-beta.1 (beta, Windows only)

| Field | Value |
| --- | --- |
| Version | 0.4.1-beta.1 |
| Channel | beta (prerelease, not Latest; rolling `beta` tag, title `VibeSquad Beta (0.4.1-beta.1)`) |
| Frozen commit | `6232b4b8` (version bump + record on `a34dbe47`, branch `release/vibesquad-0.4.1-beta.1`); built and tested commit = `b4bab11d6c981534fd1bf0e1667a2d0956243c80` (`6232b4b8` plus the H1 fix `b4bab11d`); this record is docs-only on top |
| Release commits | `6232b4b8` (version bump, record), `b4bab11d` (H1 fix, cherry-pick of `9c961780`; master merge `a2992080`), then this record commit |
| Requester | Release Desk lead Rele2 (rn-471f1a4cd13c; took over from Rele7 rn-8a7d68a8714e) |
| Approval | `docs/PLAN_RELEASE_041_BETA.md` R4; Release Desk Buddy rn-c4f69f0dff65 gate rulings (conditional 26-fail waiver, idea-2385 Known issue, H1 fix + re-audit) |
| Release URL | https://github.com/Pizzarar/VibeSquad/releases/tag/beta |
| Range | `v0.4.0..b4bab11d` (v0.4.0 = `fa4fa8cf`): 622 commits, 149 merges on the first-parent line, 1496 files changed; this record commit is docs-only on top |

Windows only. No Authenticode (owner waiver carried over from 0.4.0; `NO-AUTHENTICODE` marker present). Updater-signed with minisign. `latest.json` is Windows-only. No Android APK is built.

Version bumped in `package.json`, `package-lock.json` (2 entries), `src-tauri/tauri.conf.json`, `src-tauri/tauri.android.conf.json`, `src-tauri/Cargo.toml` and the `vibesquad-desktop` entry of `src-tauri/Cargo.lock`. Cargo.lock changed only on that version line, so no `licenses:refresh-cargo` was needed.

## Changes since v0.4.0
Changelog verified against the full first-parent merge subjects of `fa4fa8cf..b4bab11d`. Per-lane merge counts (149): @bug 64, @usa 22, @mod 21, @ui-bois 9, @per 7, @rel 6, @wik 5, @for 4, @pto 3, @desk 3, @and 3, @storybook 2. The 6 @rel merges and part of the @bug/@pto merges are master syncs of work that already shipped in 0.4.0 (Rust path remap, auto-update test fix, build-desktop Path fix, tmp-preflight and mesh-tls-chain Windows test fixes, storybook-marks race fix); those are not listed below.

**Behaviour changes to know about**
- `vs remote` has no built-in hosts: hosts come from `~/.vibesquad/remote-hosts.json`, and the server disk alarm probes only hosts marked `"diskAlarm": true` (H1 fix `b4bab11d`; no config means no probe). `vs remote` is new since 0.4.0, so this is not a change for 0.4.0 users.
- When Gemini and opencode are both capped, a Review that would wait now runs on Claude (`claude-cross`, idea-2217, owner rule 12-11): a Claude reviewer may review Claude-written work only when its model differs from every Claude writer on the delta, else the same model as a binding self-review; a Gemini spot-check card follows.
- The idle nudge tells workers to WIP-commit and never push (idea-2037). (The worker push guard itself is not in this range.)
- `providers.disabled` (Claude-off switch): a disabled provider is skipped like a capped one in every chain walk and role pick; lead handoff and Buddy restart follow the role chain; owner-only API and settings toggle.
- Quiet-hours spawn gate (`runner.quietHours`, default 04:00Z-12:00Z, expires 2026-12-17T13:00Z; efi, owner, hub, handoff and Buddy restart exempt; idea-2153).
- Test lock dir, test temp and Playwright browser temp moved off `/tmp` (lock dir to `~/.cache/vibesquad-test-lock` with a legacy cutover mirror; test temp from `os.tmpdir()`; snap Chromium `TMPDIR` under `~/snap/chromium/common`). Rule R19 (scratch placement) is in the agent rules.

**Idle terminals and desktop (@bug PLAN_INBOX_1212B)**
- Idle terminals no longer die at 120 s: the pooled reqwest client in `src-tauri/src/main.rs` uses `read_timeout(120s)` instead of a total `.timeout(120s)` (commit `2350e8f4`; ships only in the new desktop binary).
- Terminal stream resume: `/stream?since=<n>` resumes with only the missed output, data events carry `n`, `event: gap` when the cursor scrolled out (`5ff56ba0`). Terminal panes resume on the same id with 0.5/1/2/4/8 s backoff; "lost" shows only on 404, "some output was lost" only on a gap (`3fe2219d`). The server half also takes effect on a server restart.
- Input lag fixed: roster SSE events coalesce per frame, per-agent identity cache, lazy palette, lane-scoped WorkersTab.
- Breadcrumb gives up Squad crumb width before lane crumbs and carries a full-label tooltip; Crunch pill names the Squad on the Decision Desk and Usage pages.
- Context menu restores focus after a right-click blur and after any item pick (unless the action moved focus).
- Model picker lists only the provider's models plus one effort control; needs-you list caps at about 4 cards then scrolls.
- Decision Desk sends answers in chunks of up to 25 and keeps failed chunks staged; per-recipient bundled send, "Note to all", asked-by-N-lanes chip, wider dedupe, `vs log decision --closes`.
- Blinking Main marker sprite in the Normal-mode Main project pin.
- Storybook: Flagged desk with Gemini-judged narrative suggestions (Notes only, per-contract Adopt); tab and sheet navigation goes into browser history (Back restores tab, sheet, arc, scroll).
- Sample Coins label follows the adapter (VSPlaytest).

**Usage and routing (@usa, @per, @bug)**
- Usage tabs Overview | Providers | Routing | Quality | Cost | Lanes with a sticky bar and `usageTab` URL key.
- Overview: one box per provider with a worst-window status chip and % left bars per quota window, nested sub-accounts; Providers tab with detail, Roles (7d) and a spend sparkline (`?usageProvider=`).
- Routing tab: role x provider grid (7 d), failover and cap log with 7 d totals, writer x reviewer matrix.
- Cap refusals and review waits say why a provider is capped (binding quota window with percentage, or manual cap) and when it resets; `vs cap list` shows quota caps.
- Idle-lane kicker reads live quota caps and the lane's own home, and skips triage-parked cards.
- KPIs over units merged since the last review (small-sample tag under 5); Clean-Run Floor books only overhead; spawn storms count only failed-spawn bursts; compact-step retry labels; bucket 5 counts a repeated ask once per lane, agent, question and UTC day; usage review dedupes findings against open, parked and recently handed-off cards.

**Providers and models (@mod)**
- Provider/family registry as data; review routing by family registry; `claude-cross` generalizes to every family; Tier A reviewer must be on the family's Tier A lines.
- OpenCode Go is its own pool and cap key; Go limit text caps opencode-go only; Go 403 = balance fault.
- Codex day-1 via ACP: one probe/launch command (`codex-acp` bin, else offline npx), gpt-5 / mini / nano pricing, picker reads `~/.codex/models_cache.json`.
- Qwen and Llama families (opencode-qwen / opencode-llama pools, local Ollama route, list-price estimates); `providers.custom` entries with command/args get an ACP adapter (built-ins win).
- Gemini 4 Carbon priced with dated tiers; malformed price tiers only unprice that model; agy dropped `gemini-3.8-flash`, so the cheap tier, digest, Pre-check and Scout moved to `gemini-4-neon-low` (workaround, final pick queued).
- agy gated by its native PreToolUse hook (includes `manage_task` send_input); ACP `$SHELL` gate judges only the top-level command. Both are POSIX only (not installed on Windows, by design).
- Review pins hold past the soft quota line and refuse loudly at a hard cap; implementer arms rebalanced (Sonnet 1 / Neon 0 / Carbon 2); digest spawns by role.

**Lanes, Squads, runner and CLI**
- Per-lane Crunch: lane menu Inherit/On/Off, row mark when a lane differs, effective Crunch at spawn; the Crunch toggle wakes trimmed agents and OFF skips idle ones.
- Auto-start the first Buddy on Squad create; hub Buddy may start a lane's first Buddy only.
- Restart: close notices wake only prompted or drained leads once; `needs=build` builds the requested tip in a detached cache worktree, never the main checkout; a running turn mid push/merge/PR is listed as critical in runner `/health` and gets a bounded grace (180 s).
- A writer worker whose cwd is a main checkout is refused at spawn; `vs worktree create` fetches and branches from `origin/<default>`; managed scratch (`vs scratch create | list | root`); drain refusal tells leads to arm `vs watch add --restart`; `vs handoff` warns it only writes the packet.
- Secrets masked in runner held work, reap, detached and tool commands; expired TLS certificate errors are transient; agent spawns go through the VS server (runner refuses agent-only credentials on `POST /agents`).
- Review writer recovers pre-fork own commits from the reflog; the review guard counts only runs that wrote the branch.
- Remote: `vs remote <host> -- <cmd>` exec hook; `vs remote --gui` asks for owner approval first and builds `schtasks` dates from the host locale; `vs remote --build-clone` refuses before any git command unless the clone is safe; disk alarm watches inodes and probes configured hosts at most every 30 min.
- Relay (@and): browser relay client over Funnel (`/pair` link, pinned-key token rule); zero-knowledge WebSocket relay with host proof-of-possession; a saved token is dropped only on a host-confirmed invalid result.

**Windows and release tooling**
- Git wrapper timeout is a clean exit (253 plus sentinel) with a fail-closed tree-kill backstop; `defaultGit` timeout kills the process group (POSIX) or the child tree (Windows).
- Updater key password fails closed with "credential unreadable" when Credential Manager cannot be read (idea-1232); lowercase release record filename (idea-1377).
- Deterministic `THIRD-PARTY-LICENSES.txt` across Linux and Windows with `licenses:refresh-cargo` (idea-1234); privacy scan covers UTF-16LE and case folding, build-desktop logs no absolute paths and its taskkill is scoped to this checkout (idea-1240, 1245); home-path gate over all shipped files (idea-1241).
- agy scratch home is owner-only on win32 (icacls, fail closed); git-guard normalizes MSYS `/c/` cwds.

**Tests and docs**
- Default `npm test` and typecheck include `server/hooks/*.test.ts`, with a guard that every test file is matched by a suite glob; legacy-name ratchet caps per file; load-only timing flakes wait on observed state.
- Wiki and docs refresh (v0.4.0 refresh, Normal-mode Overview, Linux host Setup, demo screenshots).

## Credits
- Implemented Codex ACP adapter — Thanks to codex-acp by Zed Industries
- @bug lane (leads Bug13 / Bug14): PLAN_INBOX_1212B T1+T2 (builder rn-fbeee2d5c3ea), review Review-Sonnet PASS 0/0/1 at `02349fcf` (rn-ac1298aeca62); 64 merges.
- @usa 22, @mod 21, @ui-bois 9, @per 7, @rel 6, @wik 5, @for 4, @pto 3, @desk 3, @and 3, @storybook 2 merges (lane leads credited in their merge messages).
- Release Desk: lead Rele2 (rn-471f1a4cd13c), who took over from Rele7 (rn-8a7d68a8714e). H1 fix writer Opus (rn-547f82ff043d), review Review-Sonnet (rn-04f3e480f37a).
- `CREDITS.md` carries the codex-acp line (audit M1 asked for the credit in this record).

## Tests
**Windows full suite at `b4bab11d`**, with the built exe present (stamp 2026-12-12T19:24:16Z; suite 14:26 to 14:33 local on the Windows build box; tree clean before and after). `suite_exit=1` from the 26 known fails:
```
ℹ tests 7995
ℹ pass 7890
ℹ fail 26
ℹ skipped 79
```
The fail list is identical to the 26 at `6232b4b8` (0 new, 0 gone) and the 79 skips are identical to the first run. `auto-update` ran and passed (no `:136` "VibeSquad.exe not built" skip); `lan-pair-choice` ran and passed. 0 skips match secrets / sign / relay / auth / updater.

**Linux at `b4bab11d`:** full suite `ℹ tests 7995 / ℹ pass 7968 / ℹ fail 0 / ℹ skipped 27`. Release-path list (SPEC.md): `ℹ tests 169 / ℹ pass 168 / ℹ fail 0 / ℹ skipped 1` (the one skip is `auto-update:136`, exe-only, which ran on Windows). H1 + release-path on master merge `a2992080`: 239/238/0/1.

**Ruling (Buddy, beta only):** ship with the 26 Windows fails tabled, no refreeze. The one product bug (review-writer, idea-2385) is a Known issue. Stable 0.4.1 needs 0 Windows fails.

### Windows fails (26, census rn-8512048383a0)
Class: T = test-only (guard behaved correctly or the fixture is POSIX/host dependent), P = product bug. Tracked as idea-2385 (P) and idea-2386..2395 (the T rows, grouped by file; the per-test mapping is in the census).

| # | test file:line | title | cause | class | idea |
| --- | --- | --- | --- | --- | --- |
| 1 | agy-hook.test.mjs:45 | worker sleep / poll loops; bg during drain | `applyShellGate` returns early on win32, so the drain env is never set; agy gate is POSIX-only by design | T | 2386..2395 |
| 2 | agy-hook.test.mjs:143 | manage_task send_input / shell_exec judged like a command | same as #1 | T | " |
| 3 | custom-provider-adapters.test.mjs:124 | custom probe: PATH resolve / hint / catalog | test does not inject `resolveNpx`; real npx beside node.exe hits the throwing exec stub | T | " |
| 4 | dir-guard.test.mjs:25 | mkdir / git clone / cp -r targets found | raw `C:\` temp paths unquoted in bash command strings; backslashes eaten | T | " |
| 5 | dir-guard.test.mjs:57 | symlink inside managed root judged by target | same unquoted-backslash cause (the junction guard assert before it passed) | T | " |
| 6 | dir-guard.test.mjs:71 | refuses only unmanaged dirs | same as #5 | T | " |
| 7 | dir-guard.test.mjs:78 | hook: worker refused exit 2 | same as #5 | T | " |
| 8 | git-guard.test.mjs:339 | win32 MSYS cwd resolves like C:\ form | `gitArgvViolation` called without `scratchRoots`, so the temp-dir MAIN fixture is exempted; fix is `scratchRoots: []` at :358. Confirmed test-only by rn-7bcf36b19811 | T | " |
| 9 | managed-scratch-fixes.test.mjs:45 | H2 scratchDirt unreadable dir keeps dir | `chmod 000` has no effect on NTFS | T | " |
| 10 | managed-scratch-fixes.test.mjs:182 | M1 scratchRepoRootFor | expects POSIX `/r/Game`, got `C:\r\Game` | T | " |
| 11 | managed-scratch-fixes.test.mjs:251 | L3 case collisions on remote host | NTFS is case-insensitive; the fixture cannot create the colliding state | T | " |
| 12 | providers-catalog.test.mjs:4242 | probe: codex iff codex-acp resolves | same as #3 | T | " |
| 13 | providers-catalog.test.mjs:4254 | probe codex: bin / npx cached / not cached / bare | same as #3 | T | " |
| 14 | quiet-hours.test.mjs:280 | handoff/restart not gated in window | suite ran from a main checkout, so the R17 main-checkout spawn refusal fired before the quiet-hours gate | T | " |
| 15 | review-writer-evidence.test.mjs:522 | M1 only /dev/null\|stdout\|stderr safe redirect; file tools under /tmp or ~/.cache may write | **PRODUCT**: `SCRATCH_PATH_RE` (`server/review-writer.mjs:459`) is POSIX-only but is tested against `path.resolve` output, which is backslashed on win32 | P | 2385 |
| 16 | review-writer-evidence.test.mjs:773 | toolCallMayWrite Claude + ACP | same as #15 | P | 2385 |
| 17 | sign-windows.test.mjs:201 | build runs --check first, then --config overlay | test passes `env:{}` so it reads the real Credential Manager, unreadable over SSH (win32 1312); fail-closed by design (idea-1232) | T | " |
| 18 | sign-windows.test.mjs:211 | failed --check stops build; --unsigned skips | same as #17 | T | " |
| 19 | worktree-pnpm-1801.test.mjs:66 | sweep removal deletes real node_modules | test shells out to `ln -s` (ENOENT) | T | " |
| 20 | worktree-sanctuary.test.mjs:501 | idea-1376 create bases on origin/<default> | CRLF vs LF only (git autocrlf) | T | " |
| 21 | worktree-sanctuary.test.mjs:645 | idea-1376 existing branch untouched | CRLF vs LF only | T | " |
| 22 | worktree-stale-origin-head-2037.test.mjs:23 | diverged origin/HEAD, main on another remote -> main wins | test hardcodes `/usr/bin/git` (ENOENT) | T | " |
| 23 | worktree-stale-origin-head-2037.test.mjs:57 | normal origin/HEAD -> master | same as #22 | T | " |
| 24 | worktree-stale-origin-head-2037.test.mjs:78 | unpushed feature checkout resolves to master | same as #22 | T | " |
| 25 | worktree-stale-origin-head-2037.test.mjs:102 | origin default dev + unpushed feature -> origin/dev | same as #22 | T | " |
| 26 | worktree-stale-origin-head-2037.test.mjs:102 | same, stray origin/master present | same as #22 | T | " |

Rows 22-26: the idea-2001 base-ref resolution is not exercised on win32 by this suite.

### Skips (79, identical to the first run)
`[SEC]` = guard/hook/shim related, POSIX-only by design, not new in 0.4.1: on Windows only the Claude hook path guards workers, and these gates are not exercised in this suite.

| Test file (lines) | Count | Reason | Flag |
| --- | --- | --- | --- |
| `acp-shell-gate.test.mjs` 52, 59, 69, 80, 97 | 5 | `!posix` (ACP shell gate) | [SEC] |
| `agy-hook.test.mjs` 70, 131, 168 | 3 | `!posix` (agy hook) | [SEC] |
| `git-shim.test.mjs` 51, 80, 97, 110, 124, 144, 158, 204, 223, 245, 272, 287, 302, 323, 370, 387, 399, 420 | 18 | `!posix` (git PATH shim: main-checkout writes, alias smuggling F1-F5) | [SEC] |
| `rule-gates.test.mjs` 47, 81, 86 | 3 | `!posix` (R19 / R6 PATH gate) | [SEC] |
| `runner-reap-tree.test.mjs` 446, 484 | 2 | linux only | env/POSIX |
| `git-spawn.test.mjs:130` | 1 | SIGTERM can't be ignored on win32 | env/POSIX |
| `lock-dir-cutover.test.mjs` 59, 98, 118, 130, 150, 165, 190, 202, 215, 230, 268, 284, 309, 326, 338, 359 | 16 | POSIX lock dir | env/POSIX |
| `run-tests-lock.test.mjs:482`, `watch-sets.test.mjs:512`, `runner-limits.test.mjs:368` | 3 | POSIX owner/mode | env/POSIX |
| `managed-scratch.test.mjs:216` | 1 | symlinks need privileges | env |
| `proc-groups.test.mjs` 418, 431, 442 | 3 | POSIX process groups | env/POSIX |
| `win-git-runner-1393.test.mjs:413`, `worktree-sweep-1043-1059.test.mjs:267` | 2 | POSIX signal / process-group (win32 covered by idea-1393 / 1219 tests) | env/POSIX |
| `worktree-pnpm-1801.test.mjs` 98, 118 | 2 | skip (fake pnpm / process group) | env |
| `test-tmp-preflight.test.mjs` 31, 74, 88, 112 | 4 | skip (root / win32) | env/POSIX; Windows junction equivalent idea-1225 |
| `runner-adapters.test.mjs` (opencode, antigravity-cli, codex) | 3 | `VS_SMOKE=1` live provider smokes | opt-in |
| `ui-overlap.test.mjs` 28, 34, 40, 47, 54, 61 | 6 | `UI_OVERLAP=1` | opt-in |
| `usage-providers.test.mjs` 263, 523; `usage-routing.test.mjs` 300, 409 | 4 | screenshot dirs not set | opt-in |
| `storybook-marks.test.mjs` 16, 379 | 2 | python3 missing on the build box | env |
| `storybook-review.test.mjs:498` | 1 | needs a snapshot file | env |

0 skips in release.mjs, release-audit, push-guard, relay, auth, secrets, sign, auto-update, lan-pair-choice.

## Build
Built (`build_exit=0`, 14:24 to 14:26 local) and signed (`sign_exit=0`) on the Windows build box over SSH from a clean tree at HEAD `b4bab11d6c981534fd1bf0e1667a2d0956243c80`, via `server/release.mjs` build then sign (beta channel, no Authenticode). Build stamp: `{"commit":"b4bab11d6c981534fd1bf0e1667a2d0956243c80","builtAt":"2026-12-12T19:24:16.121Z"}`. Pre-build, post-build and post-sign status all 0 bytes (tree clean).
```
[build:desktop] stamped runtime with commit b4bab11
[build:desktop] remapping 8 host path prefixes (home, repo, rustup, cargo) via --config build.rustflags
[build:desktop] host-path scan of the app binary: 0 hits
HOSTSCAN2-ci VibeSquad.exe bytes=18330112 home_bs=0/0 home_fs=0/0 home_dbl_bs=0/0 users_user=0/0 users_user_fs=0/0 user_bare=0/0 (utf8/utf16le) total=0
```
Authenticode waived by the owner (`NO-AUTHENTICODE` marker present); updater-signed with minisign only. minisign verify of setup.exe: ok; negative control (1 bit flipped) rejected. `latest.json`: Windows-only platform entry.

The first build at `6232b4b8` (setup.exe sha256 starting `137535f9`, ending `6c9a`) was **not shipped**: artifact audit #1 found H1 (below), the fix `b4bab11d` was cherry-picked and everything was rebuilt and re-tested.

## Artifacts (SHA-256)
| File | SHA-256 | Bytes |
| --- | --- | --- |
| VibeSquad-setup.exe | `c6e5eda58e78ed36d7a7dce9dd320f3782ca8152e04fe284199ec10daaa914cc` | 35747471 |
| VibeSquad-setup.exe.sig | `38ba6e6a0c0c38186b383e5245ffd72f5f60b89553e7fbc5a2afb7e03f89d05c` | 456 |
| latest.json | `7d58b3d346c490cb825146214075a93111d73c677934e508c1ddf5b5e29a78f4` | 2266 |
| THIRD-PARTY-LICENSES.txt | `5f0a6323f0c992dfe225dcfa3b5b1b20a051205411596b681a6eb17ab0bba473` | 106405 |
| NO-AUTHENTICODE (marker, not published) | `8c1c3f6a4e24034b9b1a25b512bf8f0cac8bcfe5c26fd5ad5c6e08ba5b02bb40` | 87 |

`THIRD-PARTY-LICENSES.txt` equals the committed file (baseline sha at `1c5d63cf`).

## Reviews
| Review | Scope | Verdict line | Commit |
| --- | --- | --- | --- |
| rn-6879695eeb04 | Tier A delta `fa4fa8cf..a34dbe47` | `PASS 0/0/3 a34dbe47` (Lows idea-2381) | `a34dbe47` |
| rn-7bcf36b19811 | git-guard:339 Windows failure | CONFIRMED test-only | |
| rn-8512048383a0 | Windows suite census | census of the 26 fails + 79 skips | `6232b4b8` |
| rn-234f57b14a48 | artifact audit #1 | `FAIL 1/1/2 6232b4b8` (H1 High, M1 Medium, L1+L2 Low) | `6232b4b8` |
| rn-04f3e480f37a | Tier A review of H1 fix (writer Opus rn-547f82ff043d) | raw `PASS 0/0/0/2 9c961780`, re-emitted `PASS 0/0/2 9c961780`; `vs verdict` PASS; Lows idea-2407 | `9c961780` (= `b4bab11d` on the release branch) |

**Stale-verdict ruling (Buddy).** The Tier A delta review ran at `a34dbe47`; the freeze commit is `6232b4b8`. `git diff --stat a34dbe47..6232b4b8`:
```
 docs/releases/vibesquad-0.4.1-beta.1.md | 47 +++++++++++++++++++++++++++++++++
 package-lock.json                       |  4 +--
 package.json                            |  2 +-
 src-tauri/Cargo.lock                    |  2 +-
 src-tauri/Cargo.toml                    |  2 +-
 src-tauri/tauri.android.conf.json       |  2 +-
 src-tauri/tauri.conf.json               |  2 +-
 7 files changed, 54 insertions(+), 7 deletions(-)
```
That is 6 version-string files plus this record, so the `a34dbe47` PASS covers the code and no re-review was run. Gemini and opencode were capped, so the Claude-on-Claude reviews used a model no writer used.

## Audit B1-B9
**Artifact audit #1 at `6232b4b8` (rn-234f57b14a48): `FAIL 1/1/2 6232b4b8`.** H1 High (default-on SSH probe to the owner's hardcoded host), M1 Medium (record range and missing codex-acp credit), L1, L2. Those artifacts were superseded and never shipped. H1 was fixed by `9c961780` (= `b4bab11d` on the release branch); fix review rn-04f3e480f37a `PASS 0/0/2 9c961780`.

**Final artifact re-audit at `b4bab11d` (re-audit #2, rn-234f57b14a48, Opus, non-builder): `PASS 0/0/3 b4bab11d`.** `vs verdict` PASS on `release/vibesquad-0.4.1-beta.1` tip `b4bab11d`.

| # | Check | Result |
| --- | --- | --- |
| B1-B8 | secrets, artifact privacy, telemetry, network exposure, dependencies, permissions, update/signing integrity, provenance | PASS |
| B9 | credits and licenses | PASS with this record: M1 codex-acp credit (`CREDITS.md:49`) plus the lane credits are in Credits above |

- **Gate 1, privacy:** `<host-A>`, `<host-B>`, `<host-C>`, the Linux host home basename, `<user>` and the owner email: 0 hits, UTF-8 and UTF-16LE, case-insensitive, across the whole NSIS payload (3,440 blocks plus the uninstaller).
- **Gate 2, network:** no default-on outbound probe to unconfigured hosts; the disk-alarm remote probe runs only for hosts with `"diskAlarm": true`.
- **Lows:** L1 gitleaks and cargo-audit absent on the audit host, and L2 `latest.json` notes taken from the stale `COMMUNITY_ACCOLADES_020` (both idea-2402); L3 `how-it-works.html` loads CDN scripts without SRI, pre-existing in v0.4.0 (idea-2413).

## Findings
- **H1 High (fixed in `b4bab11d`):** default-on SSH probe to the owner's hardcoded host: `cli/remote.mjs` `DEFAULT_HOSTS` and `server/disk-alarm.mjs`, new since 0.4.0 (`3e04e0c0`, `3efeffe1`). Fix `9c961780`: no built-in hosts, the probe runs only for hosts in `remote-hosts.json` with `"diskAlarm": true`; Tier A review PASS (above). Rebuilt and re-tested at `b4bab11d`.
- **M1 Medium (fixed by this record):** the record understated the range and omitted the codex-acp credit; both are now in the table and Credits.
- **L1 Low:** gitleaks and cargo-audit are not installed on the audit host. **L2 Low:** `latest.json` notes were stale (idea-2402; both still open). **L3 Low (re-audit #2):** `how-it-works.html` CDN scripts without SRI, pre-existing in v0.4.0 (idea-2413).
- Open Lows: idea-2381 (Tier A delta), idea-2407 (H1 fix), idea-2402, idea-2413.
- Critical: none.

## Known issues
- On a Windows-hosted server, the reviewer write-check misses file-tool writes through a `.cache` junction into the reviewer's worktree (`server/review-writer.mjs:459` path regex is POSIX-only), so such a write goes unflagged (fail-open). New since 0.4.0 (`74c5acc9`). Narrow: needs a deliberate junction; review integrity, not a user boundary. Blocks stable 0.4.1. (idea-2385)
- Windows test suite: 26 test-portability fails tabled (idea-2386..2395); stable needs 0.
- Not Authenticode-signed; SmartScreen may warn.

## Publish
Channel beta, prerelease, NOT Latest; `v0.4.0` stays Latest. Rolling `beta` tag, release title `VibeSquad Beta (0.4.1-beta.1)`.

- Published: 2026-12-12T20:07:20Z (assets updatedAt) from a clean Linux worktree detached at `b4bab11d`, by the Desk lead (idea-2037).
- Tag / commit: `refs/tags/beta` = `b4bab11d6c981534fd1bf0e1667a2d0956243c80` (`git ls-remote`; was `fa4fa8cf`). `refs/tags/v0.4.0` still `fa4fa8cf`. The release object `targetCommitish` reads `master` (metadata only; the tag pins the commit).
- Command and exit: `node server/release.mjs publish --channel beta --version 0.4.1-beta.1 --commit b4bab11d6c981534fd1bf0e1667a2d0956243c80 --requester owner --approval "PLAN_RELEASE_041_BETA R4"`, exit 0 (`Published beta with 4 asset(s).`).
- GitHub asset digests vs the Artifacts table: fresh `gh release download beta` = audit for all 4: setup.exe `c6e5eda58e78ed36d7a7dce9dd320f3782ca8152e04fe284199ec10daaa914cc` (35,747,471 B), `.sig` `38ba6e6a0c0c38186b383e5245ffd72f5f60b89553e7fbc5a2afb7e03f89d05c`, `latest.json` `7d58b3d346c490cb825146214075a93111d73c677934e508c1ddf5b5e29a78f4` (version `0.4.1-beta.1`, `windows-x86_64` only, url `.../releases/download/beta/VibeSquad-setup.exe`, signature = `.sig`), licenses `5f0a6323f0c992dfe225dcfa3b5b1b20a051205411596b681a6eb17ab0bba473`.
- Release state: `isPrerelease` true, `isDraft` false, title `VibeSquad Beta (0.4.1-beta.1)`; `releases/latest` = `v0.4.0`; stable `v0.4.0` `latest.json` `ccea3d57c679966870cc2d933b8f28743dfb1c7a2a7b18dd5e6a3552066c2955` before and after (unchanged).
- Old `VibeSquad.apk` asset (2026-11-06, from an earlier beta) left on the rolling beta release untouched (no-touch rule for old assets); this `latest.json` does not advertise it.

- Published: 2026-12-12T20:07Z (about; from the Release Desk record 568e5e7a, not the GitHub date, because the rolling `beta` release keeps its first date. Added 2026-12-24)
