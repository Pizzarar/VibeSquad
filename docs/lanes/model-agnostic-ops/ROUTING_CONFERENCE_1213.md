# Routing conference · 12-13 · @mod

**Keep the direct DeepSeek cap.** Go is a different subscription. The largest immediate opportunity is enforcing the approved normal Review policy at the final model selection. Then give Sol and Go real work through the existing registry promotion process.

## 1. Wonky-check

Evidence at `94dbf385`. Live checks on Dec 12 around 8:06 PM ET and after the 8:08 PM ET restart. Paths below are repo-relative. Usage means `GET /__vibesquad/providers/usage` on the local runner. Dates in backticks are UTC data keys.

### What actually ran

- Usage `rows`, direct Claude, sum of input including cached reads plus output. On `2026-12-12` Opus took 1,453M of 2,060M tokens (70.5%). Including the next partial bucket at first read gives 1,538M of 2,158M (71.3%). This measures traffic, not billed tokens or quota consumption.
- Sum of Claude `rows.agents` ranged from 140–313/day Nov 28–Dec 5. Dec 6–12 yielded 1,846 / 65 / 3 / 1 / 331 / 1,227 / 754. Spikes, with deep troughs. Counts are distinct within model × lane × day only (`server/providers-catalog.mjs:4573-4578`). @per owns spawn volume.
- Independent check across all Squad logs, filtering `teams/*/log.jsonl` to `ts[:10] == "2026-12-12"` and text starting `route-agent:`, last record per id (`server/hooks/agent-duties.ts:3619`). 874 routes, 780 normal, 46 mechanical, 38 security, **10 invariant**. 183 Opus picks, including **90 normal Review** (67 override, 23 ladder, all stamped mid), 10 mechanical Review and 40 normal UX Review. All 22 GPT picks and the one Go pick were overrides. Route creation and daily token activity have different denominators.
- Per5 found 18 of 30 sampled invariant Implement labels unjustified (see #3 below). The spawn rule reserves invariant for state machines, locks and migrations (`server/profiles.mjs:77`). Even this read-only conference got invariant (`rn-a71277072a2c`). Yet invariant alone cannot explain this day's Opus load. Unfiltered Usage `byProfile` shows 705 invariant Opus implementers versus 500 normal Opus leads and 241 normal Buddies across history. That aggregation has no day filter (`server/providers-catalog.mjs:4785-4795`). Inspect the change at risk before relabeling. Keep genuine Tier A work protected.

**Companion audit.** Per5, `docs/lanes/perfection/SPAWN_LEAKS_1213.md:5-13` (main checkout, code at `94dbf385`), separates the run-count spike (#5 Haiku digest fallback, `server/hooks/agent-duties.ts:4203`) from the largest token costs (#1 normal Opus overrides and UX tier, #2 Painter image context, #3 invariant overlabelling). Use its ranked fixes and estimates. Its #1 overlaps unit 2 below. Its #5 would reduce the traffic available to shift in unit 4.

### Why the pools disappear

1. `vs profiles` agrees with `server/provider-registry.mjs:297-318`. Lead, Buddy, Planner, Implement and Painter start on Claude. Review, Pre-check and Art Director start on Gemini. UX only has Claude and Gemini. Hidden Work Order starts on direct OpenCode. Mechanical reorders existing families. **No role names Codex or Go.** The ladder has neither rung (`server/stakes-ladder.mjs:100-131`). A model-only hint also needs a known rung (`server/spawn-route.mjs:249-258`).
2. `vs cap list` still shows both `opencode` and `deepseek` as “cli cap” from Nov 25 at 7:11 PM ET (Nov 26 UTC). These are aliases, deliberate caps protected by `server/credit-guard.mjs:58-65`. Usage `providers[opencode].subAccounts` showed direct DeepSeek capped with credit −$0.06 and Go OK. Direct API rows are owner-off yet still back the static ladder (`server/provider-registry.mjs:242-247`). Clearing those caps could expose direct billing. It cannot select Go.
3. `spawnFamily("opencode","opencode-go/deepseek-v4.1-flash")` returned `opencode-go` via prefix before lineage (`server/provider-registry.mjs:291,592-599`, `test/opencode-go-pool.test.mjs:45-58`). `isProviderDisabled` returned false for opencode, opencode-go and codex. Go and GPT-6 are explicit trials with empty bestRoles (registry lines 192–193, 245–247). The local planning docs in the main checkout confirm the gate. `docs/PLAN_OPENCODE_GO_1212.md:25` deferred the ladder. `docs/PLAN_MODEL_REGISTRY_1212.md:9,20-21,34,42` replaces S5 with active-only R2 routing after S4, requiring S3 evidence and a reviewed row change for promotion. Today's static omission implements that outcome for these two pools. Status alone does not yet enforce it for all models.
4. `vs profiles` shows global Lead/Buddy Opus-high defaults, also top UX/Painter (`server/role-route.mjs:39,49,104,133`). This does not prove every running lane uses Opus. Worker mid/top walks insert agy-claude before direct Claude, except direct-only paths (`:407-412`). That shared Claude/GPT pool is quota-capped at 87%. Gemini is separate. With only the two observed capped families, `resolveRoute` for Implement returned Sonnet normal and Opus invariant, both “failover”. A live soft limit can still redirect them.
5. Direct Claude weekly was 83%. Gemini 5h/weekly moved from 43/11% to 61/17% between reads. The soft default is 70%, interruptible work bypasses it, and the first eligible provider wins even if another has more room. If all are soft, first under hard wins (`server/provider-failover.mjs:15-42,752-780`, `server/role-route.mjs:417-466`). Go participates in hard checks, while the base soft/unknown lists omit both Go and Codex unless supplied as extras (`server/spawn-route.mjs:54,106-152,555-556`). Adding chain entries alone would leave holes.
6. Usage `routing.failoverTotals` showed 2,796 events over seven days, 2,532 ordinary and 229 soft labeled Antigravity → Claude, 18 all-capped. The origin is inferred for Claude (`server/providers-catalog.mjs:4276,4304-4322`). Do not count these as proven Gemini exhaustion. On Dec 12, 374 normal Pre-check failovers picked Haiku. Ten Tier A Implement failovers picked Opus (e.g. `rn-ccfc47d96362`).
7. **Review can leave mid without changing the tier label.** After writer exclusion and remaining caps, cross-line selection tries the requested rung then top before other alternatives. A Sonnet writer can therefore get Opus (`server/spawn-route.mjs:298-308,384-396,409-417`, `server/role-route.mjs:494-505`). Example `rn-8751e7fcb7b5` logged `model=claude-opus-5-5 reason=skip-writer-family:claude tier=mid` (effort omitted). Override labels alone cannot establish an intentional Opus pin. Legacy names replay separate hops (`server/role-route.mjs:393-401,476-484`). Check all three paths in Mod4's tests.
8. Adjacent policies matter. The review rule derives eligible lines from registry role data (`server/review-rule.mjs:34-65`). Idle kick only suppresses pending Gemini spot-check work when capped (`server/idle-lane-kick.mjs:151-160,200-205`). Neither adds a provider to the walk.

### Usage has three different signals

| Pool | Observed on day key `2026-12-12` | Why it looks idle |
|---|---|---|
| Codex | 22.46M tokens across 23 agent buckets, $0 spend, no limit rows | No Codex window producer alongside Claude/Gemini and Go (`runner/limits.mjs:1-6,584-590`). Quota error detection produces a cap (`server/backend/runner-backend.mjs:710,765`). Usage renders “no limit data yet” and an empty spend chart (`src/UsageDashboard.tsx:297,322`). |
| OpenCode Go | Flash 31,452 tokens, one bucket. 5h, weekly and monthly limits each reported 0% used | Flat plan. Polls exist (`runner/limits.mjs:690-746`). Look under OpenCode → Go. The capped parent and zero spend obscure a healthy subaccount (`server/providers-catalog.mjs:4364-4387,4518-4519`, `src/UsageDashboard.tsx:267,297`). |

Reproduced a pricing defect. ACP selects bracketed effort and prices the active id (`runner/adapters/acp.mjs:178,445,546-550`). `priceFor("gpt-6.2-sol")` returned a price, while `gpt-6.2-sol[medium]` and `gpt-6.3-astra[high]` returned null. Normalization strips dash suffixes only (`runner/adapters/pricing.mjs:26-29,67-70,93-108`). This breaks the estimated-cost fallback. Estimates cannot establish subscription headroom.

## 2. Proposed routing model

1. Keep role profiles for duties, modes and review independence (`docs/WORKFLOWS.md:11-12`).
2. Use stakes to set the required capability and a spending ceiling.
3. Use registry rows to restrict eligible models by role and pool.
4. Use fresh quota to choose among qualified alternatives.
5. This avoids multiplying profiles and makes a mid → Opus exception visible.

Target after promotion. L/M/H indicate relative routing budgets, not comparable prices. Go is flat-plan. Dash means ineligible. Gemini = Neon. Codex Sol = 6.2 medium, Astra = 6.3 high. Go Flash = V4.1, Pro = V4.

| Stakes × role | Direct Claude | Gemini | Codex | Go DeepSeek | First choice |
|---|---|---|---|---|---|
| Mechanical text, Pre-check, scoped edits | Haiku L | Low L | — | Flash L | Flash for text, Gemini for visual |
| Normal Planner / text audit | Sonnet M | Medium M | — | Pro M | Gemini, Pro for bounded audits |
| Normal Implement / fixes | Sonnet M | Medium M | Sol L | Pro M | Sol, then best eligible M |
| Mechanical / normal Review | Sonnet M | Medium M | — | — | Different writer family, wait if blocked |
| Tier A invariant / security Implement or Planner | Opus H | High H | Astra H | — | Astra for code, Gemini for qualified plans |
| Tier A Review | Opus H | High H | — | — | Independent family, optional Fable H extra security pass only |
| Normal Lead / Buddy | Sonnet M | Medium M | — | — | Mod4 policy, hub pair, @bug and @rel retain Opus H |
| Normal UX Review / Painter | Opus H | High H | — | — | Preserve specialist gates |
| Normal Art Director | Sonnet M | Medium M | — | — | Gemini |

`ROLE_FIT_MAP.md:12-18,34` reports Sol 3/3 clean at estimated $0.51 total, Astra 3/3 with one fix at an overstated $9.92, Fable 1/3 as writer. Go fit and Codex planning remain unproven. Promote cells independently. Keep trial cells explicit until reviewed. Preserve agy-claude as a separately metered Claude option with the same writer lineage.

**Spill rule.** Filter by active role, stakes, modality, writer independence, disabled settings and hard caps. Keep healthy first choices. On pressure or failure, choose the eligible non-Opus pool with greatest minimum margin across its live windows (hard threshold minus used %, time-valid rows per `server/limits-read.mjs:117-131`). Prefer below-soft, break ties by cost then role order. Reserve a slot per dispatch to avoid simultaneous pileups. Unknown never means 100% free. Allow one concurrent Codex canary per approved role until a real reading exists, stop on cap/error. Opus only where authorized after qualified alternatives, except the approved standing roles and specialist defaults. Queue if none qualify. Log source pool, exclusions, chosen pool, requested tier and actual model.

## 3. Ordered fix units

Illustrative displacement per day at Dec 12 traffic. Includes cache reads. No claim of net token savings. Recompute after Mod4 and @per, avoid summing overlapping scenarios.

| Order / size | Touches and verification target | Mod4 overlap | Expected impact per day |
|---|---|---|---|
| 1 S | @mod + Usage. Normalize known effort variants in `runner/adapters/pricing.mjs`, test in `test/codex-model-list.test.mjs`. Show tokens alongside cost and separate Go status in `src/UsageDashboard.tsx`, `src/usageHelpers.ts`. | None | 0 moved, expose ~22M Codex tokens even with no price |
| 2 M | Mod4 acceptance cases only. Enforce normal Review ceiling after pins, legacy and cross-line fallback in `server/spawn-route.mjs`, `server/hooks/agent-duties.ts`, `test/spawn-route-hook.test.mjs`. Keep specialist and Tier A exceptions. | Direct, fold into existing unit including Sonnet leadership and ~100k handoff | 45 of 90 reviews × 3.44M historical Opus normal reviewer tokens/run ≈155M off Opus. Leadership additional, unquantified |
| 3 L | Existing registry R2. Generate active role chains and rungs in `server/{provider-registry,stakes-ladder,role-route,review-rule}.mjs`. Exclude off and trial, preserve Go prefixes, cap aliases and independent review. | Rebase after Mod4 role defaults | 0 until promotion, closes direct API exposure |
| 4 M | @mod S3/S4 evidence and reviewed registry diffs. Sol normal first, Flash text next, then Pro and Astra by role. Compare rework, pass rate and tokens per accepted unit with matched controls. | Registry data only | 20 of 101 normal Sonnet writes × 4.43M historical tokens/run ≈89M Claude displaced. 100 of 374 Haiku checks × 119M/394 ≈30M more. Pro/Astra unbudgeted pending evidence |
| 5 L | Share pool enumeration and spill ranking in `server/{provider-failover,spawn-route,role-route,roles-api,providers-catalog}.mjs` and agent-duties. Exercise stale, missing, all-capped, disabled, retry and handoff paths. | Shared resolver, land last | Each extra two eligible invariant writes diverted × 8.98M historical Opus tokens/run ≈18M off Opus, zero if blocked |

Historical rates from Usage `byProfile.tokensPerRun`. Haiku proxy uses all day buckets. Compare matched cohorts after rollout and revert a promotion on worse first-pass quality or a cap breach.

Verification from repo root after implementation, with test temp under `~/.cache/vs-test-tmp`.

```sh
export VS_TEST_TMPDIR="$HOME/.cache/vs-test-tmp" TMPDIR="$HOME/.cache/vs-test-tmp"
node --test test/{codex-model-list,model-registry-rows,provider-registry,opencode-go-pool,provider-failover,role-route,stakes-ladder,spawn-route-hook,review-rule}.test.mjs
vs profiles
vs cap list
```

Expect zero failures, only promoted pools in automatic chains, direct API absent, manual caps preserved. Compare Usage rows and route-agent picks over one full day. Require zero unapproved normal Review Opus picks and zero same-writer substitutions.

## 4. Owner decisions

- **Direct DeepSeek** — Keep both November aliases capped (recommended), or separately authorize direct API funding and reactivation. Go needs neither.
- **Codex** — Approve staged Sol normal Implement then Astra Tier A code after evidence and row review (recommended), or retain explicit trials.
- **Go** — Approve Flash text first and Pro only after separate fit evidence (recommended), or retain explicit trials.
- **Quota policy** — Adopt headroom spill with one concurrent unknown-quota canary per approved Codex role (recommended), or keep fixed ordering and manual Codex picks.
- **Blocked normal Review** — Wait for an independent Gemini or Sonnet reviewer (recommended), or require an explicit owner exception for Opus.

## 5. One council room per Squad, chaired by RiffBot

**Dec 12, 8:35 PM ET clarification.** Make each Squad's RiffBot its only persistent Buddy, on any suitable model. Keep feature lanes, their leads and their parallel execution. The owner is asking about Opus and Neon as Buddies only. Worker, independent Review and security routes stay intact. Per5's GPT review restriction (`idea-2231`, `docs/lanes/perfection/SPAWN_LEAKS_1213.md:16-17`) is unaffected.

**Dec 12, 8:45 PM ET recommendation.** Make the council the single brainstorm surface. Use one room per Squad with one persistent RiffBot and temporary guests. This takes VibeSquad from 20 resident Buddies to one while keeping multiple perspectives available. Preserve old chats and lane briefs. The room serializes owner conversations, so keep worker results with leads. The open idea is in the main checkout's `docs/brainstorm/conference.md:16-17` (Conference Buddy `rn-864ed0abd078`). This is a proposal, not a live room.

### Who gets a seat?

- **Default to one.** RiffBot answers routine questions, records decisions and handles handoffs alone. A fixed three-seat panel repeats context even on “send it.” Let the owner choose Solo, Auto or named guests. Start on Solo. With Auto enabled, the room controller applies the following rules to the chair's recommendation. Show the selected models, reason and expected extra tokens before dispatch. Guests cannot invite others.
- **Two for a real tradeoff.** Invite one independent specialist for one turn, e.g. Gemini for visual judgment or Sol for implementation feasibility on an explicit trial. **Three maximum** for a consequential, disputed cross-lane or Tier A design, with separate feasibility and failure-mode questions. Guests answer independently, then the chair synthesizes once. Allow another round only on owner request. Discussion never satisfies independent Review.
- **Choose by fit, then headroom.** Prefer distinct model families, exclude disabled, capped and unqualified seats, then use section 2's pool ranking. Skip optional guests under pressure. Require an explicit pick for trial or unknown-quota guests. If a named seat is unavailable, show the gap and keep the chair available. No automatic premium substitution. Today's Buddy rules require owner-requested worker participation (`server/profiles.mjs:94`), so ship manual invitations before automatic seating.

**Cost per riff.** Illustrative single-call text turn with 80k chair input and 500 output. Give each guest 4k total input including setup and at most 500 output, then include its answer in the chair's one response. Solo costs 80.5k tokens, two seats 85.5k (+6%), three 90.5k (+12%). Three full-history seats would cost ~242.5k. A guest reading 4k uncached tokens and writing 500 costs an estimated $0.0195 on Neon or $0.013 on Sol before synthesis (`runner/adapters/pricing.mjs:13,26`). These are price-table estimates. Measure actual setup, cache and tool usage. If the adapter cannot fit that packet, show its real cost. A separate 80k synthesis wake would erase the advantage.

**Smallest useful build.** Add “Ask a second model” to RiffBot's existing thread. The owner picks a guest and previews the lane, question and selected context. Show both answers with distinct faces and model labels. Run the guest read-only once, with no tools, delivery rights or persistent lane session. On timeout show the missing answer and let the chair finish. Keep disagreement visible. Test this with one guest before building Auto, multi-round debate or retiring any lane Buddy.

**Graduate once.** The chair records alternatives, dissent, decision, destination and done-checks. Only owner approval turns that into a plan. Follow the delivery steps below for an existing lane. For new work reuse the confirmed spin-off card (`src/Timeline.tsx:461-468`) with `startBuddies: false` (`src/pinActions.ts:769-790`), then request the lead from the Overlord. For a separate project create a Squad only on confirmation and transfer the approved brief to its own room. Leave unrelated transcript history behind.

### Wake cost and savings

I used the live Usage JSON with `?since=2026-12-12&until=2026-12-12`. Its `byRole` reports turns and tokens, with no idle/active run split (`server/providers-catalog.mjs:5082-5089`). Provider `agents.byRole` counts recent unfinished runs (`:4217,4461-4464`). For actual counts I joined `listRunnerAgentsLive` (`cli/vs.mjs:805-833`) to per-id runner events, using the same usage and turn_done rules (`server/providers-catalog.mjs:637-652,721-724,743`). Day totals reconcile exactly to `byRole`. Current means unarchived Buddy still holding the role, created before day end. Idle here means zero completed turns that day. All idle rows also had zero usage.

| Scope | Current idle / active | Active including since-retired runs | Turns | Input + output | Consecutive turns changing lane |
|---|---:|---:|---:|---:|---:|
| All Squads | 97 / 16 | 18 | 247 | 100,337,130 | 121 |
| VibeSquad alone | 11 / 9 | 10 | 192 | 79,264,681 | 77 |

The 77 switches count consecutive completions in different lanes, including automated work. They approximate how often one thread might change subject. @mod and @rel accounted for 159 of the 192 turns. No usage arose from the 11 idle sessions. Across Squads, 92.54M of the 100.34M tokens were cache reads.

**The saving comes from shorter wakes.** I summed the first positive `usage.inputTokens` between consecutive `turn_done` boundaries per Buddy on the same day. All 192 VibeSquad turns had a sample, median 104,026, 142 above 80k, total 19.69M. This measures the first call including cached input. Subsequent tool calls, output and restart overhead remain outside this estimate.

| Mean first input after consolidation | Daily first inputs at 192 turns | Change vs 19.69M |
|---|---:|---:|
| 60k | 11.52M | 8.17M saved |
| 80k | 15.36M | 4.33M saved |
| 138k | 26.50M | 6.80M extra |

`vs who brainstorm` returned RiffBot idle at 138k (`rn-cf9d78d4bd37`). Start the pilot with a fresh brief. Simply forwarding every wake to that existing thread risks increasing traffic. Break-even before overhead is ~102.6k per first input. At 80k, an extra 5k read per switch costs ~0.39M/day. One 5k guest increment on 20% of 192 turns costs ~0.19M/day, leaving ~3.75M/day of the modeled first-call saving before restart overhead. Count actual total Buddy **and lead** traffic to catch work displaced onto leads.

### Plan delivery and context cadence

1. **Intake.** Keep one visible target chip per idea with Squad, @lane and decision or plan ref. When the owner changes topic, save the outgoing decision and pending question, then load only the target lane's brief and relevant SPEC/TASKS entries. Keep unsorted ideas in the hub's Unsplit threads. Split multi-lane work into linked plans with explicit ownership.
2. **Design.** Change both hub instructions first. RiffBot currently sorts and delegates design, is forbidden to write plans, and sends follow-ups to Team Buddies (`server/hooks/agent-duties.ts:545-553`, `server/brainstorm.mjs:278-282`). Give it the existing Buddy planning duties (`server/profiles.mjs:87-96`). Keep lead creation with the Overlord. A new pin already creates a lane and brief without spawning a Buddy (`cli/vs.mjs:1853,2290`).
3. **Dispatch.** On approval resolve `vs who lead --lane <code>` in the selected Squad. Send the current lead the approval quote and ET time, decision ref, destination plan path, next step and limits. For NONE or CONFLICT, hold the card for the Overlord to resolve. Use the lane inbox for parked items. The lane lead acknowledges receipt and owns execution. A bare `vs who lead` targets the hub here.
4. **Record once.** MCP send auto-logs a plan only for the Buddy's own lane lead (`server/mcp/tools.mjs:348-357,779-789`). Have the receiving lead record the destination handoff until same-Squad routing can attribute it directly. Deduplicate retries by destination and plan, including lead succession (`server/brainstorm.mjs:258-260`). Return only decisions and blockers to RiffBot.
5. **Refresh.** Keep the hub index under 5k and checkpoint each decision. At 80k save open threads, pending approvals, recipient IDs and acknowledgements. For the pilot rotate at the next clean topic boundary after that warning. Defaults warn at 80k and attempt compaction or restart at 150k (`server/token-watch.mjs:24-37,180-216,260`). At an assumed 2k retained per turn from a 5k boot, that means ~38 turns per early rotation, about five per 192-turn day, versus ~73 turns and two hard-limit crossings otherwise. At 4k retained the early cadence doubles. Never rotate mid-reply. Resume from the index and current lane, without replaying delivered approvals.

### What breaks if lane Buddies simply disappear?

| Surface | Current behavior and required change |
|---|---|
| Restart, spin-up and permissions | `vs buddy restart --lane <code>` can start a missing Buddy (`server/mcp/tools.mjs:1088-1092,1154-1160`). Under one-Buddy mode return the hub link with that lane selected. Never let a feature lead restart the shared agent through this alias. Require explicit hub restart by an authorized caller. Guard the server start/restart paths, topic creation and desktop/phone spin-up too (`server/brainstorm.mjs:578-597`, `src/PhoneCockpit.tsx:442-443`). |
| Briefs and completion | Retain `docs/brainstorm/<lane>.md` as topic memory. Scope lookups to the Squad, check slug collisions and leave the generated roster alone. Hub boot omits the lane completion prompt (`server/brainstorm.mjs:367-375`). Move “looks done” proposals to the lane lead, preserving owner confirmation. |
| Riff links and pins | `vs:riff @lane` calls `openBuddy(laneId)` and selects Active Buddy or Bugs (`src/DecisionCard.tsx:59-61`, `src/PhoneCockpit.tsx:217-242`). Preserve old links. Resolve their lane inside the current Squad and open RiffBot with the target and source decision visible. Keep the Bugs operations tab separate. A click must neither spawn nor approve. Show lane work status instead of a missing-Buddy indicator (`src/pins.ts:106-118`). |
| Release Desk | The release handoff explicitly addresses @rel's Buddy (`server/profiles.mjs:50`). Before retiring it, move receipt to a verified desk-owned endpoint with acknowledgement and update the rule. RiffBot gains no release authority. Keep the current recipient until the replacement passes a dry run. |

**Pilot check.** Compare Solo against one guest on decision changes, owner wait and actual tokens. Verify a guest timeout cannot dispatch a plan. Replay two interleaved approvals, a missing lead, a duplicate send, a restart with an unanswered idea, a legacy riff link and a release handoff dry run. Require one Buddy, one acknowledgement per approved plan, no wrong-lane sends and no lost questions. Compare two matched days of tokens per delivered plan, handoff delay and owner corrections. Restore lane routing from retained briefs if delivery regresses.

### Separate earlier question about Sonnet leads

All-Squad lead traffic was 680.94M tokens/day, 675.44M on Opus. Beyond Mod4 the three exceptions would move 168.64M more (Hub 60.71M, @bug 73.12M, @rel 34.80M). Expect ~0 net tokens saved at equal length. Sonnet still consumes Claude quota. This change is independent of Buddy count.

Pilot one exception at a time after Mod4. Keep the approved ~100k lead handoff target. Start @bug on routine triage, keep Tier A investigation with qualified workers and check reopened bugs. Next try Hub on dispatch with explicit lane and approval records, checking dropped or misdirected work. Try @rel last on a dry run with independent checklist verification. Preserve desk-only authority. A missed release check or approval boundary ends the pilot. Sonnet leadership does not require lowering worker stakes.
