# codex-hook win32 skips (PLAN_INBOX_1212D D2, idea-2433)

The stable 0.4.1 Windows gate (@rel, at `bc550d42`) showed 5 new win32 skips in `test/codex-hook.test.mjs` (list: `~/.vibesquad/scratch/VibeSquad/rel-041-wingate/skips-new.txt`). All 5 tests were added with the codex PreToolUse hook on 12-12: `77801c71` (r1) and `ec1cd12a` (r2, M1 + trust scoping). Each one was POSIX-only from the start. They are "new" because the hook did not exist at 0.4.0.

## Verdict: all 5 are BY-DESIGN. No guard runs on win32 and fails open there; the guard is not installed on win32 at all.

Product path that proves it:
- `runner/adapters/acp.mjs:256`: the only install site, `codexGateEnv(env, { gate, worker })` for codex.
- `runner/codex-hook.mjs:97`: `if (platform === 'win32' || !env) return env;`. On win32 there is no `CODEX_CONFIG` hook, no `hooks.state` trust entry, no `unified_exec_tty=false`, and no `VS_CODEX_GATE`.
- `runner/shell-gate.mjs:53`: same early return in `applyShellGate`, so `VS_SHELL_GATE_DRAIN` / `VS_SHELL_GATE_NODE` (which the hook reads) are never set on win32.
- `runner/codex-hook.mjs:65`: the hook command is POSIX sh (`NODE_OPTIONS= "${VS_SHELL_GATE_NODE:-node}" '<path>'`). codex would not run it as written under a Windows shell.
- Documented scope: `docs/lanes/model-agnostic-ops/SPEC.md:15` ("POSIX only (win32: `codexGateEnv` adds nothing)"), plus `:105-107` (win32: no shell gate, agy ungated too). The same design covers agy (`runner/agy-hook.mjs:65`), whose `L2` and adapter skips are the agy twins of skips 1 and 2.

| # | skip | test file:line | added in | verdict | evidence | action |
|---|------|----------------|----------|---------|----------|--------|
| 1 | M1: node missing -> injected hook command exits 127, no stdout | `test/codex-hook.test.mjs:160` | `ec1cd12a` (r2 M1) | BY-DESIGN | It runs the injected hook through `/bin/sh -c`. On win32 nothing is injected (`codex-hook.mjs:97`), so there is no hook whose missing-node behavior could matter | Skip reason now explicit (`POSIX_ONLY`, `:27`) |
| 2 | adapter: codex gets the hook exactly when the shell gate is on | `test/codex-hook.test.mjs:243` | `77801c71` | BY-DESIGN, now **runs on win32** | The adapter calls `codexGateEnv` (`acp.mjs:256`), which is a no-op on win32 | **Ported:** no skip. On win32 it asserts `CODEX_CONFIG` is absent for a codex worker, a lead with a drain file, a lead without one, and opencode. That pins the by-design claim, so a half-port (a POSIX hook injected on Windows) fails the gate |
| 3 | codex itself: session-flag hook trusted; planted `.codex/hooks.json` untrusted | `test/codex-hook.test.mjs:203` (`BIN` at `:202`) | `ec1cd12a` (r2 M2) | BY-DESIGN | `BIN = posix ? codexBin() : null`. It asks codex's `hooks/list` about the hook we inject, and win32 injects none. The old reason ("no codex binary installed") was wrong on win32 | Skip reason fixed: `POSIX_ONLY \|\| (!BIN && "no codex binary…")` |
| 4 | hook command: crash (bad stdin) fails open with a warning | `test/codex-hook.test.mjs:99` | `77801c71` | BY-DESIGN | It runs `codexHookCommand()` via `/bin/sh -c`, a POSIX command that is never installed on win32 | Skip reason now explicit |
| 5 | hook command: denies worker `sleep 45` + drain-time bg shell, passes echo | `test/codex-hook.test.mjs:81` | `77801c71` | BY-DESIGN | It runs the injected command under the env `applyShellGate` builds. Both are no-ops on win32 (`shell-gate.mjs:53`, `codex-hook.mjs:97`). The decision itself is platform-independent and runs on win32 in "pure" (`:60`) and "parity" (`:74`) | Skip reason now explicit |

## Known gap (not a regression, not a 0.4.1 blocker)

On win32, a codex agent (like agy, and every ACP agent that relies on the `$SHELL` gate) has no mid-turn R6/drain command gate. Only the turn-end runner checks apply (SPEC.md:37). This was true before 12-12: at 0.4.0 codex was ungated on every platform. Closing it would mean a Windows hook command (codex's hook shell on win32 needs a live probe) plus a win32 drain/node env. That is new feature work for @mod (acp-shell-gate), and it is queued as a follow-up rather than done here.

## Test counts (`4c6b55ab`)

Linux (this worktree, `node --test`, per file):
- codex-hook 10 tests: 10 pass, 0 skip
- agy-hook 6: 6/0
- acp-shell-gate 6: 6/0
- rule-gates 5: 5/0

Windows (mediapp, scratch clone `%USERPROFILE%\vs-scratch\VibeSquad\bug-1212d\repo`, `npm ci`, `node --test --test-reporter=tap`):
- codex-hook 10 tests: 6 pass, 4 skip (was 5 pass / 5 skip at `bc550d42`). Each skip prints `win32 by design: codexGateEnv installs no hook (POSIX sh command, no shell gate on win32)`.
- agy-hook 6: 3 pass, 3 skip (unchanged, out of scope)
- acp-shell-gate 6: 1 pass, 5 skip (unchanged)
- rule-gates 5: 2 pass, 3 skip (unchanged)
- 0 fail anywhere.
