# PLAN_REMOTE_EXEC: `vs remote` exec hook on mediapp (idea-1395)

Lane @for (forge-host). Buddy rn-7ed146521093 -> Lead For3 rn-74e1f9b8c93b. Stakes: medium (it runs commands on the owner's Windows PC; no secrets are handled).

## Owner words (11-30, via Hub4)
"a vs hook that allows you to execute on [mediapp] when needed". The owner does not want a second VS server on Windows, just an exec hook. The first user is the Stalker Pkg lane (a game boot smoke test). The owner thinks mediapp's GPU may not run Stalker 2 with graphics.

## Idea
One forge-side command that agents call instead of hand-rolled `ssh devpc` + `powershell -EncodedCommand`. Nothing gets installed on Windows except a scratch dir.

## Decided
- Shape A: a CLI verb, `vs remote <host> [--ps|--sh] [--timeout <s>] [--gui] -- <cmd>`. An MCP tool can wrap it later; that is out of scope here.
- Primitives checked:
  - `vs --help` has no exec/remote verb (only push-guard, pair, host-key).
  - The VS MCP tool list has no remote exec.
  - Reused for the lock: `cli/slot-pool.mjs` (`vs slot run --pool <name> --max <n>`, idea-267) provides the O_EXCL lock, stale takeover and FIFO waiters.
  - Reused for the GUI path: lesson 75e1f0d2 (`schtasks /it`).
  - Reused for transport: the RUNBOOK §"SSH stdio bridge" (`devpc` alias, LAN only).
- For3's pain list drives the blocks:
  - quoting
  - CLIXML noise
  - no stdout/exit capture
  - sshd resets under load (11-27)
  - no lock, so art/bug/release collide
- Never handle secrets:
  - No env passthrough.
  - Output is capped and goes through the existing redaction, if there is a helper; otherwise a token-pattern mask.
  - Never print resolved configs (lesson from the PAT leak).
- idea-761: closed 11-30 (3472aa78). Archived by Buddy.

## G gate (decided 12-01, crunch auto on Buddy lean)
A `--gui` launch asks first with a yes/no card.

- **Normal path:** `vs remote --gui` posts a needs-you yes/no card ("launch <exe> on your screen for <timeout>s? from <agent>"). It waits up to `--approve-wait` (default 15 min) for a yes and exits 77 "not approved" on no or on timeout.
- **Wait primitive:** if the card answer cannot be read or awaited today, For3 picks the smallest root-cause primitive. Otherwise the workaround is an owner-run `vs remote mediapp --gui-allow <dur>` time window. Name the follow-up task that replaces it.
- **Who can post the card:** workers cannot log needs-you (a schedule worker can). Route the card through the server, not the caller's role.

## Plan
| Block | Touches | Clashes with | Kind |
|---|---|---|---|
| 1 Core exec: `vs remote mediapp -- <cmd>`. Host map: `mediapp` -> ssh alias `devpc` (configurable). Default PS mode sends `-NoProfile -NonInteractive -EncodedCommand` (UTF-16LE b64) and strips CLIXML from stderr. `--sh` mode passes the command raw. Returns the real exit code plus stdout/stderr capped (default 64 KB, tail kept). `--timeout` (default 600 s) kills the remote process tree (`taskkill /T /F` via a wrapper PID file). Every call writes one `vs log metric` line (host, agent, mode, exit, secs; no command args beyond the first 80 chars, masked). | new `cli/remote.mjs`, `cli/vs.mjs` (verb + help), tests | `cli/vs.mjs` verb table (other lanes add verbs: rebase late) | Root cause |
| 2 Per-host lock: each call runs inside slot pool `remote-<host>` (max 1 default; `--max` per host in config). `vs remote <host> --status` prints the holder (agent, cmd head, age) so callers see "busy". A `--wait <s>` flag queues instead of failing. | `cli/remote.mjs`, reuse `cli/slot-pool.mjs` (no edits expected) | slot-pool owners (@bug) if an edit is needed | Root cause |
| 3 Reliability + scratch: retry ssh connect only (not the command) on reset or refused, 2x with backoff. Scratch convention `%USERPROFILE%\vs-scratch\<agent-id>\` with a `--scratch` flag that cds there and a weekly 7-day prune (on the next call, not a Windows task). RUNBOOK section "Remote exec on mediapp" replaces the hand-rolled recipes. | `cli/remote.mjs`, `docs/lanes/forge-host/RUNBOOK.md` | none | Root cause |
| 4 GUI mode (waits on G): `--gui` checks `query user` for an active console session (fail fast, "owner not logged in"). It creates a one-shot `schtasks /create /it /rl LIMITED` task running a wrapper that logs exit + output to scratch. `/run`, then wait until the timeout and kill it. Always `schtasks /delete`. Optional `--screenshot <after-s>` saves a PNG to scratch and copies it back to forge. Gate per the G answer. | `cli/remote.mjs`, a small PS wrapper under `scripts/remote/` | none | Root cause |

Order: 1 -> 2 -> 3 (one worker, sequential), review, merge. Then 4 once G is answered.

## Done when
- Block 1-3 done-check, from forge:
  - `vs remote mediapp -- 'exit 7'` returns exit 7.
  - `vs remote mediapp -- 'Write-Output "a b\"c"'` prints `a b"c` with no CLIXML.
  - Two parallel calls: the second shows busy (or queues with `--wait`).
  - A `--timeout 5` call of `Start-Sleep 60` returns as a timeout and leaves no leftover process on mediapp (checked with `Get-Process`).
  - The suite passes (TMPDIR rules as usual) and the Claude or Gemini reviewer PASSes.
- Block 4 done-check, with the owner logged in:
  - `vs remote mediapp --gui --timeout 30 --screenshot 10 -- notepad.exe` opens Notepad on the owner's screen.
  - The PNG lands on forge.
  - Notepad is closed after 30 s.
  - `schtasks /query` shows no leftover task.
  - The Stalker Pkg lead then runs its boot smoke on it (their unit, not ours).

## Out of scope
- Any VS server or agent on Windows.
- An MCP tool wrapper (later idea).
- Hosts other than mediapp (the host map allows them; none are configured).
- Secrets or env passthrough.
- GPU/driver work for Stalker 2 (the Stalker lane's call).
