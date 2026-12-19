# W2-3 revert-all DRILL (One Chat W2 flip gate)

Run 2026-12-19 02:35 UTC (9:35 PM ET 12-18). Plan: `docs/PLAN_ONE_CHAT_W2.md` W2-3 ("drill first: revert-all with live lanes, owner reply survives, workers kept").
Code under test: branch `w2-3-drill` = origin/master `8bb345c8` + `808117b0` (onechat-w2-2-b, rebuilt W2-2), merged clean, no server source changed.
Script: `scripts/w2-3-drill.mjs` (`node scripts/w2-3-drill.mjs --scratch <vs scratch dir> --runs 10`).

**Verdict: PASS.** 10/10 runs, 18/18 checks each, every revert PATCH < 5000 ms (max 26.2 ms).

> Scope of the timing claim: **isolated home, same code, not the live host.** Each run used a fresh `VIBESQUAD_HOME` under
> the managed scratch dir, seeded from a copy of the real `~/.vibesquad/teams.json` (15 Squads; VibeSquad = 41 lanes).
> The live runtime, its teams.json (sha1 `ad3236cc` before and after) and the live runner were never touched or restarted.

## Setup (per run)
- **Registry:** real teams.json copy; VibeSquad `controller: "one-chat"` (project default); lane overrides `release-desk`=classic,
  `perfection`=classic, `bug-chaser`=one-chat, `desk`=one-chat; the rest inherit. Effective: 39/41 one-chat. Probe in another
  project: `efi/ui-lab` = one-chat (must survive a VibeSquad revert).
- **Server:** a forked child imports `server/serve.mjs`'s production `server` (`handle`: auth, origin/host checks, API
  middleware, `handleTeamsPatch`) on a free 127.0.0.1 port, plus `startIdleLaneKick({ runner: sharedRunnerBackend(), rootDir })`
  exactly as serve.mjs wires it, except `tickMs` 200 (production `IDLE_KICK_TICK_MS` = 60 000). Requests carry the owner
  local token (`x-vibesquad-token`). Runner supervision, relay, watchers, schedules: not started.
- **Live lanes / workers:** a fake runner (discovered via `<home>/runner/runner.json`) serves 6 idle leads
  (`vibesquad` hub, `bug-chaser`, `desk`, `boring-mode`, `usage`, `release-desk`) and 8 running workers (`vs.parent` = lead).
  It records every input and every non-GET call other than input (cancel/archive/stop/...).
- **Owner replies:** one stored per live lane through the B7b store (`server/owner-replies.mjs` `withReplyLane().deliver({kind:"chat"})`).
- **One-write proof:** the child counts `fs.renameSync` onto `<home>/teams.json` (the single commit point of `writeRegistryAtomic`).

## Results

| # | Check | Result | Evidence (run 1; runs 2-10 identical) |
|---|---|---|---|
| seed | project default one-chat, 39/41 lanes one-chat, 4 overrides | PASS | `default=one-chat lanes=41 oneChat=39 overrides=bug-chaser/release-desk/perfection/desk` |
| 1 | HTTP PATCH `{op:"revertAllControllers", teamId:"vibesquad", revision}` | PASS | `status=200` |
| 1 | each run < 5000 ms | PASS | 10/10, max 26.2 ms (table below) |
| 2 | every lane effectively classic | PASS | `non-classic=none of 41` |
| 2 | team default classic | PASS | `team.controller=classic` |
| 2 | overrides cleared | PASS | `left=none cleared=bug-chaser,release-desk,perfection,desk` |
| 2 | reverted list = the 39 effective one-chat lanes | PASS | `reverted=39 expected=39` |
| 2 | ONE write, revision bumped once | PASS | `renames=1 rev c28304c6->8f57f793 body.rev=8f57f793` |
| 2 | other project untouched | PASS | `efi/ui-lab=one-chat`, non-VibeSquad teams byte-equal JSON |
| 3 | owner reply delivered after revert (not lost) | PASS | `vibesquad/bug-chaser/desk/boring-mode/usage: delivered+kept+acked` (in the "Classic control restored" re-prime; store still holds the reply, `rejected`=reply seq) |
| 3 | classic-override lane reply untouched, no re-prime | PASS | `release-desk: saved=true primed=false` |
| 3 | exactly one re-prime per reverted live lane | PASS | `dup=none` |
| 3 | workers kept | PASS | `destructive=0 workerInputs=0 serverView=8/8 running=8` (server's own runner-backend roster) |
| 4 | second revert = no-op, no write | PASS | `status=200 reverted=0 cleared=0 renames=0`, bytes equal, same revision |
| 5 | stale `revision` -> conflict, nothing changes | PASS | `status=409 error=teams.json changed renames=0`, bytes equal, default still one-chat |
| 6 | registry fault -> 409 REGISTRY_AMBIGUOUS, nothing changes | PASS | exact dup lane `desk/desk`; case dup `desk/Desk`; other-project team `efi/EFI`: all `409 REGISTRY_AMBIGUOUS renames=0`, bytes equal |

## Raw timings (ms, wall clock, driver `performance.now()` around fetch + body read)

| run | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | min | median | max |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| revert PATCH | 26.2 | 16.0 | 14.1 | 25.2 | 23.0 | 23.3 | 15.1 | 14.6 | 24.1 | 24.3 | **14.1** | **23.2** | **26.2** |
| PATCH -> last lead re-primed (tick 200 ms) | 231.5 | 226.1 | 236.7 | 242.9 | 247.1 | 245.5 | 233.9 | 235.4 | 249.3 | 242.3 | 226.1 | 239.5 | 249.3 |

- The <5 s claim is about the registry rollback (the PATCH). It held with ~190x margin here.
- Re-prime latency is bounded by the idle-kick tick. With the production 60 s tick, expect the "Classic control restored"
  message (carrying the owner reply) up to ~60 s after the revert, not ~0.24 s. The controller is classic immediately either way.

## Sample re-prime (desk, run 1, verbatim head)
```
Classic control restored. Review these checkpoints and existing workers. Do not duplicate running work.
# Context chips (desk, from vs records; capped 6000 chars)

## Latest owner reply (quoted context)
- "OWNER-REPLY desk: ship it after the drill (desk)"

## Active work
- none

## Open workers
- worker wk-desk-1 worker desk [running]
- worker wk-desk-2 worker desk [running]
```

## Notes / not covered
- No bugs found. No server source changed.
- `reverted` also lists removed/done lanes whose effective controller was one-chat (39 includes e.g. `pinned`, `token-checker`).
  Correct per the effective-controller rule; the UI count ("Project back to classic", W2-1) will show 39, more than the lanes the owner sees as active.
- Not exercised: a real runner (workers were simulated), the UI button, `vs controller revert-all` CLI (covered by
  `test/onechat-revert-all.test.mjs`), a revert racing a concurrent registry write, active scheduler work records (covered by tests).
- Raw per-run JSON: `<scratch>/drill-results.json` (scratch `~/.vibesquad/scratch/VibeSquad/w2-3-drill`).
