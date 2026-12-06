# perf-1206e · E1 profile: why the desktop client freezes while typing under load

Plan: docs/PLAN_INBOX_1206E.md block E1. Date 2026-12-06. Verdict: **client-side, not the server/SSE.** No E2 started.

## Method
- Harness (committed): `scripts/perf/vite.perf.config.mjs` (unminified, sourcemapped build, `react-dom/profiling` alias, output under ~/.cache/bug-1206e-work/dist), `scripts/perf/proxy.mjs` (serves that build, proxies `/__vibesquad` + `/api` to the live server :4180), `scripts/perf/typing-trace.mjs` (headless Chromium 158, 1600x1000), `scripts/perf/analyze.mjs` (summary + sourcemapped CPU profile).
- Live server, live load: roster of ~1175 agents in the client (about 90 live), Escape From Idle > Bugs Brainstorm drawer open. `?perf=1`. 30s idle (no input) then ~34s typing into the composer (a key every ~90ms, about 10 keys/s, never Enter, field cleared after). Two runs; the load differed between runs (run 2 had about 2.3x the agent events).
- Captured per phase: PerformanceObserver longtask + long-animation-frame (LoAF) + event timing, CDP CPU profile (200us), React DevTools-hook commit walk (per-component render count and self time, profiling build), SSE message count/size by kind, fetch count/bytes, keydown-to-next-frame.
- The profiling build is unminified and a bit slower than prod; treat ms as upper-leaning but the ranking and the burst shape as real. The owner's WebView2 on mainpc was not measured.

## Baseline numbers
| | run 1 idle | run 1 typing | run 2 idle | run 2 typing |
|---|---|---|---|---|
| window | 30.3s | 34.6s | 30.3s | 34.0s |
| longtask n / max / total | 32 / 2699 / 8952ms | 30 / 4311 / 9241ms | 19 / 6137 / 18797ms | 20 / 9837 / 15836ms |
| longtasks >200ms / >100ms | 6 / 20 | 3 / 11 | 7 / 12 | 4 / 9 |
| main thread busy (CPU profile) | 32.7% | 40.1% | 64.2% | 56.2% |
| keystroke-to-paint p50 / p95 / max | n/a | 15.1 / 26.2 / 4338ms | n/a | 13.7 / 21.9 / 165ms |
| slow input events (>16ms), max | 0 | 837, 2056ms | 0 | 617, 9872ms |
| SSE msgs/s, bytes/30s, max frame | 13, 274KB, 1.9KB | 9.7, 254KB, 1.9KB | 30, 777KB, 2.0KB | 23, 643KB, 2.0KB |
| React commits/s, total, max | 7.3, 4165ms, 43ms | 20.1, 4810ms, 99ms | 14.6, 8463ms, 87ms | 22.1, 7536ms, 83ms |
| LoAF render phase total | 4.6ms | 5.7ms | 4.1ms | 1.9ms |

- **The composer itself is cheap.** When the main thread is free, keydown to next frame is p50 14-15ms, p95 22-26ms. The freeze is the keystroke queuing behind a long task: max key latency 4.3s (run 1), event-timing max 9.9s (run 2).
- **Every long task is `EventSource.onmessage`.** LoAF attributes 9.0s of 9.1s (run 1 idle) and 18.8s of 18.9s (run 2 idle) to `EventSource.onmessage` (src/runnerBridge.ts:278); style/layout/paint (render phase) is under 6ms. Idle and typing look the same: typing does not cause it, typing just can't be handled while it runs.
- **Bursts, not a steady load.** The server sends the SSE events in batches (run 1: about 43 `timeline` events + 1 `agent` event arriving in the same millisecond, every 7-30s; run 2: 306-380 `agent` events per 30s). Chromium runs the listener chain with no yield, and each event ends in a synchronous React commit, so a batch of N events is one long task of about N x 25-50ms (44 events: 2.0-2.7s; 100+ events: 4.3s+).
- Per roster `agent` event cost is 27-37ms of main thread (cur.onmessage inclusive 4859ms / 133 agent events, run 1 idle; 8369ms / 306, run 2 typing). Each event commits about 105-117 components.
- WS/server side is not the bottleneck: SSE frames are at most 2KB, 10-30 msgs/s, 0.25-0.8MB per 30s; loop lag is already clean. Plan "Open" condition does not trigger; E2 can proceed on the client.

## Ranked long-task sources (CPU profile, inclusive, sourcemapped; ms over the ~30s window, run 1 idle / run 2 typing)
All sit under the roster-event path `onMessage` (src/runnerBridge.ts:290) -> `applyRoster` (src/paseo.ts:130) -> listeners -> sync React render, so the same ms are not additive (the three renderers below overlap the 4.8s / 8.3s total).
1. **`derived()` in src/ui.tsx:258 called from src/WorkingBar.tsx:13 (hook at src/ui.tsx:276): 3944 / 6817ms.** It calls `resolve(agents)` (src/teams.ts:503-504 -> `resolveAgentIdentity` src/identity.ts:393, `lookupLane` src/identity.ts:218) for every one of the ~1175 agents, then `buildTeamViews` (src/teams.ts:1002; per-lane `members.filter(matchesLane)` at :1037/:1051, 1461/3268ms). Recomputed from scratch on every agent event; about 25-30ms each.
2. **`WorkersTab` src/BoringContextPanel.tsx:59 (`resolve(agents)` at :62): 1695 / 2944ms** (self time 1771 / 3085ms). Does its own full `resolve(agents)` again per event, and `usePaseo()` makes it re-render on every roster change although it needs one lane's workers.
3. **`CommandPaletteHost` src/CommandPalette.tsx:756, the useMemo at :846-859: 1257 / about 1300-2300ms** (self 1308-2648ms). Rebuilds all palette items on every roster change while the palette is closed.
4. `applyRoster` itself src/paseo.ts:130-150: 835 / about 780ms self. Copies the 1175-entry Map and rescans `state.agents` on every event.
5. `BoringApp` src/BoringAde.tsx:451 (`boringSidebarModel` :259, `renderProject` :1274): 573 / about 590ms.
Minor: `MarkdownRenderer` src/Timeline.tsx:411 re-renders about 12 times per keystroke (13.1/key, 160ms over the run) and `Stamp` 23-25/key: the open Timeline (about 27 TimelineItems) re-renders on each composer keystroke (per-key commits touch `WorkersTab`, `AgentDrawer`, `Timeline` once each), low cost today (about 1ms/key) but wasted.
Not yet attributed: one `/__vibesquad/providers/usage` response is 5.2MB (1.25-3.7s fetch) and landed in the typing phase in both runs; the run 1 4.3s task and run 2 9.8s task are near it. Unproven; E2 should check whether parsing/setting it blocks.

## Per keystroke / per message re-renders (profiling hook, run 2 typing)
- Per keystroke: about 2.3 commits (429 key-driven commits / 183 keys), including `WorkersTab` x1.2, `AgentDrawer` x1.2, `Timeline` x1.2, `MarkdownRenderer` x13, `Stamp` x25, `TimelineItem` x27, `ToolRunRow` x9.5. The composer's own state change re-renders the drawer subtree plus every visible timeline row.
- Per roster `agent` event: one commit of about 105-117 components: `App`, `BoringApp`, `BoringInbox`, `CommandPaletteHost`, `WorkersTab`, `AgentDrawer`, `Timeline`, plus all timeline rows (`MarkdownRenderer`, `Stamp`, `ToolRunRow`, per-event totals above).

## Suggested E2 order (not started)
1. Coalesce roster events: apply a batch of SSE events in one `applyRoster` + one commit per frame (queue in runnerBridge onMessage, flush in requestAnimationFrame or a microtask drain) so a 44-event batch is one commit, not 44.
2. Make `resolve(agents)` incremental: cache `resolveAgentIdentity` per agent object identity (changed agent only); share one result between WorkingBar, WorkersTab, BoringApp.
3. Don't build palette items while closed (CommandPaletteHost); give WorkersTab a lane-scoped selector instead of the whole roster.
4. Memoize timeline rows / isolate the composer state so a keystroke doesn't re-render `Timeline`.
Target remains the plan's: keystroke-to-paint p95 < 50ms and no longtask >200ms under the same load.

Raw runs: ~/.cache/bug-1206e-work/full1 and full2 (perf.json, summary.json, cpu-*.cpuprofile).

## E2 fix (2026-12-06): before / after
Same harness, live server, same drawer and typing driver. Each run below was built from its commit and run back to back. Load differs between runs (SSE `agent` events per 30s shown), so compare at similar load: base vs s3 is the fair pair.

| run (commit) | phase | agent ev | longtask n / max / total | >200 / >100 | key-to-paint p50 / p95 / max | event-timing max | commits n / total / max |
|---|---|---|---|---|---|---|---|
| base (75581222) | idle | 214 | 29 / 2325 / 12385ms | 6 / 11 | n/a | n/a | 283 / 5808 / 94ms |
| base | typing | 156 | 20 / 4599 / 8836ms | 3 / 7 | 15.3 / 25.1 / 4625ms | 4544ms | 636 / 4488 / 43ms |
| s1 coalesce (011221c4) | idle | 71 | 43 / 164 / 3122ms | 0 / 3 | n/a | n/a | 104 / 1770 / 131ms |
| s1 | typing | 34 | 44 / 133 / 3693ms | 0 / 6 | 20.6 / 31.8 / 161ms | 136ms | 612 / 2546 / 68ms |
| s2 identity cache (ff574735) | idle | 71 | 4 / 68 / 220ms | 0 / 0 | n/a | n/a | 65 / 694 / 39ms |
| s2 | typing | 23 | 2 / 51 / 101ms | 0 / 0 | 15.1 / 21.8 / 48.7ms | 72ms | 615 / 1079 / 26ms |
| **s3 palette closed (0ec9669d)** | idle | 129 | **0 / 0 / 0ms** | 0 / 0 | n/a | n/a | 97 / 564 / 12ms |
| **s3** | typing | 85 | **6 / 74 / 341ms** | **0 / 0** | **19.8 / 30.1 / 98ms** | 80ms | 626 / 1525 / 20ms |

Target (key p95 < 50ms, no longtask > 200ms) met at s3; step 4 (Timeline re-render per keystroke) was not needed and not touched.

Render self time per component (profiling hook, idle phase): WorkersTab 2446ms -> 3.3ms, CommandPaletteHost 1805ms -> 5.6ms, BoringApp 807ms -> 298ms. Per-keystroke Timeline rows (MarkdownRenderer, Stamp) still re-render (step 4, about 1ms/key, left as is).

What changed:
1. src/runnerBridge.ts: roster events reduce in arrival order into the bridge's own map (in place, no 1175-entry copy per event) and publish once per animation frame (100ms timer fallback for hidden windows). Snapshots, connected/disconnected, and re-adding an agent a pending remove archives flush first, so the end state matches one-by-one. src/paseo.ts sameAgent checks identity before JSON.stringify.
2. src/teams.ts resolve(): resolveAgentIdentity cached per agent object; reused only while TEAMS is the same array and every parent the parent-chain fallback looked up is still the same object.
3. src/CommandPalette.tsx builds no items while the palette is closed; src/BoringContextPanel.tsx (WorkersTab + rail badge) reads one lane through `useLaneMembers` (src/ui.tsx) on the shared derived() result instead of usePaseo + its own resolve.

## Roster census (live snapshot, 2026-12-06)
First SSE `roster` snapshot: 1197 agents, 2.0MB. status idle 1151 / initializing 24 / running 12 / closed 10. archivedAt set: 0. role former-lead: 128. Not running and not updated for >1 day: 658, >7 days: 356, >30 days: 0.
All of them sit in state.agents and reach every hot path (derived() resolve + buildTeamViews, palette `all`, applyRoster scans). After E2 an unchanged one costs a cache lookup per publish, not a resolve, but the 2MB snapshot, the map scans and the per-lane filters still scale with them. Server-side trimming (former-lead / idle >7d out of the live roster) is a separate card; not done here.
