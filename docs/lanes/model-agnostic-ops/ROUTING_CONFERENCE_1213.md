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

## 5. One Buddy, Sonnet leads, no Opus or Neon?

Owner question, Dec 12 at 8:25 PM ET. **Use one front door per Squad, leave specialist Buddies available on demand, and test Sonnet leadership separately. Keep Neon available for independent review while alternatives qualify.** This is a scenario beyond the approved Mod4 changes.

### What could actually be saved?

I used the live Usage JSON with `?since=2026-12-12&until=2026-12-12`. Its `byRole` reports turns and tokens, with no idle/active run split (`server/providers-catalog.mjs:5082-5089`). Provider `agents.byRole` counts recent unfinished runs (`:4217,4461-4464`). For actual counts I joined `listRunnerAgentsLive` (`cli/vs.mjs:805-833`) to per-id runner events, using the same usage and turn_done rules (`server/providers-catalog.mjs:637-652,721-724,743`). Day totals reconcile exactly to `byRole`. Current means unarchived Buddy still holding the role, created before day end. Idle here means zero completed turns that day. All idle rows also had zero usage.

| Scope | Current idle / active | Active including since-retired runs | Turns | Input + output | Consecutive turns changing lane |
|---|---:|---:|---:|---:|---:|
| All Squads | 97 / 16 | 18 | 247 | 100,337,130 | 121 |
| VibeSquad alone | 11 / 9 | 10 | 192 | 79,264,681 | 77 |

The switches are time-ordered Buddy completions, including automated work. They approximate interleaving, not owner message counts. Across Squads, 92.54M Buddy tokens were cache reads. @mod and @rel alone handled 159 of VibeSquad's 192 turns. Centralization leaves that work in place.

| Change, same daily workload | Traffic moved or avoided | Estimated net tokens saved/day |
|---|---|---|
| Remove idle Buddies | 0 tokens | 0 |
| Shared VibeSquad Buddy | Up to 79.26M tokens handled centrally | Budget 0. A 10% reduction in duplicate work saves 7.93M. An extra 20k read on each of 192 turns costs 3.84M before tool calls. |
| Every lead on Sonnet | Of 680.94M lead tokens across Squads, 675.44M were Opus. Beyond Mod4, only 168.64M more move (Hub 60.71M, @bug 73.12M, @rel 34.80M). | ~0 at equal turns and length. 5% extra work on the exceptions costs 8.43M. Sonnet still uses Claude quota. |
| Remove every Opus and Neon variant | Usage `rows` gives 1,453.01M Opus + 36.83M Neon = 1,489.84M/day to replace, including leads and Buddies above | ~0 at parity. A 5% retry overhead adds ~74.5M. Only traffic sent outside Claude relieves its token load at equal length. |

These are one-day sensitivity estimates with cached input included. Do not add overlapping rows or equate token volume with subscription percentage. Measure accepted work, rework, quota burn and response delay alongside tokens.

### A. Shared brainstorming and handoff cadence

- A Buddy per lane keeps parallel conversations, brief history and recipients separate. One shared thread reduces pin clutter and repeated setup but serializes competing questions and can carry decisions into the wrong project. The existing hub Buddy can already start a first Buddy in its own Squad (`server/buddy-restart-auth.mjs:3-5`). Reuse that path. Keep @rel reachable because release handoff explicitly addresses its Buddy (`server/profiles.mjs:50`).
- On each topic switch save the current @lane, decision, open question and plan path. Load only the destination brief. At approval update that lane's SPEC/TASKS, send the plan and exact approval scope to `vs who lead --lane <code>` in the destination Squad, confirm receipt and park undecided items in its inbox. Unqualified `vs who lead` would select the hub. See `server/profiles.mjs:87-96`, `docs/WORKFLOWS.md:20-22`.
- Default Buddy warning/restart thresholds are 80k/150k (`server/token-watch.mjs:24-37`). Keep the shared index under 5k, checkpoint at every decision and refresh at 80k (`server/brainstorm.mjs:367-377`). Assuming 2k retained per turn and 5k initial context, expect a warning around turn 38 and a restart threshold around turn 73. At 192 turns that's two crossings/day without compaction, at 247 three. At 4k retained, VibeSquad alone reaches five. Usage totals include repeated context and cannot predict actual restarts. Split sustained topics back out when simultaneous decisions or repeated reloads delay the owner.

### B. Sonnet for the three exceptions

Pilot one exception at a time after Mod4. Keep the approved ~100k lead handoff target. Start @bug on routine triage, keep Tier A investigation with qualified workers and check reopened bugs. Next try Hub on dispatch with explicit lane and approval records, checking dropped or misdirected work. Try @rel last on a dry run with independent checklist verification. Preserve desk-only authority. A missed release check or approval boundary ends the pilot. Sonnet leadership does not require lowering worker stakes.

### C. Strict exclusion of Opus and every Neon variant

**Current constraint.** Per5 cites `idea-2231` (no GPT reviewer before January) and the Sonnet self-review conflict in `docs/lanes/perfection/SPAWN_LEAKS_1213.md:16-17`. All Codex reviewer entries below are future candidates only, subject to policy clearance and validation. Removing Neon now leaves Sonnet writers waiting for an independent reviewer unless a qualified alternative is approved. Keep Gemini available in the interim.

| Writer / task | Independent reviewer or fallback under exclusion |
|---|---|
| Sonnet or Haiku, normal | Sol-medium after a scored review trial. Go Pro only after its own review trial. No Flash on substantive review. |
| Sol or Astra, normal | Sonnet. Another Codex model has the same lineage. |
| Go DeepSeek, normal | Sonnet, then qualified Sol. Direct and Go DeepSeek share lineage. |
| Tier A security | Prefer Astra-high writer with independently qualified Claude security reviewer. For a qualified Claude writer use Astra-high review after validation. Fable remains extra only. If either side lacks evidence, is capped, or both families wrote the change, hold the merge for independent human review or an explicit model exception. |
| Visual UX, art and cheap checks | Qualify a screenshot-capable replacement before removing both specialist defaults. Haiku or promoted Go Flash can cover text checks. Hold unsupported visual gates. |

**No proven drop-in reviewer today.** Usage `byProfile` shows only three normal Sol reviewer runs with one PASS marker across history. `ROLE_FIT_MAP.md:16-18,34` leaves Codex Review unscored and Go unevaluated. Compare blinded verdicts on previously reviewed changes, including known misses, before granting roles. Never count a different runner as a different maker (`server/provider-registry.mjs:84-87,116-119`). A strict rule must also cover pins, legacy aliases, low-effort Neon, agy Claude, inherited models and missing-profile restart fallbacks (`server/lead-handoff.mjs:627-639`, `server/brainstorm.mjs:968-977`). Test refusal with every eligible reviewer capped. Keep the existing cross-family option until those gates pass.
