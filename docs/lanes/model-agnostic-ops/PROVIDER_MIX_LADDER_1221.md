# PROVIDER_MIX_LADDER_1221: Gemini main, Claude/GPT swap (block P1, evidence only)

Plan: `docs/PLAN_PROVIDER_MIX_LADDER_1221.md` (P1). Docs only: no registry, chain-set or `providers.disabled` change.
Owner 12-21 final: "We aren't subbing to grok that's final. Gemini main provider with swap between Claude n gpt".
Owner correction 12-21 ~7:25 PM ET: "grok isnt gone we jsut arent resubbing". Grok stays usable (review-only, manual-only, idea-3084)
until the sub lapses; it stays in ladders/review chains until then, and only the lapse is planned. Not in the swap pool.
The grok-sub cap set by the lead 12-21 23:59Z stays until the owner decides on clearing it.

Sources. `BK` = `LEAD_BAKEOFF_1219.md` (commit d102d5f2, idea-2906). `RFM` = `ROLE_FIT_MAP.md`. `LADDER` = `vs profiles --roles --json`,
read 12-21. `SPILL` = live route log lines in `~/.vibesquad/logs/vibesquad--model-agnostic-ops.jsonl`, 2026-12-21T23:52-23:59Z.
`R56` = `PLAN_OPUS56_RESOLVER_1221.md` on branch `mod-56-resolver`.

## 1. Read this first: what the evidence does and does not show

1. **A Neon-high Lead was never a bake-off arm.** Arms were A = Opus 5.5 (`bk-a-t1b`, `bk-a-t2`), B = Hydrogen medium (`bk-b-*`),
   C = Hydrogen high (`bk-c-*`), D = Helium high (`bk-d-*`) (BK Sec.1). The only Neon Lead data in the bake-off is a 19-turn
   failover tail on `bk-a-t1b` (`rn-26a29c29108f`, 6.7M tokens, $2.84, no merge; BK Sec.4). That is a handoff, not an arm. **Caveat (Mod28 r1 `rn-c5b9955d0c33` L1):** that 19-turn sample ran at medium effort, so any
   Neon-**high** cost or turn projection built on it (Sec.5) is an extrapolation, not a measurement.
   **The Lead/Brainstorm flip to Gemini (Neon/high) is unproven.** The rung the ladder would use has no bake-off score.
2. Only 2 of 8 lanes merged anything, both Hydrogen on T2: `bk-b-t2` 3 units, 120/130 hidden tests, $26.40 lane cost, Lead
   `rn-d2d14456a8d5` 63 turns 24.7M tokens $3.80; `bk-c-t2` 2 units, 116/130, $50.17, Lead `rn-bef4e0d508dd` (BK Sec.1, Sec.4).
   Opus arms `bk-a-t1b` / `bk-a-t2` were "Stopped (no merge)" ($128.56 / $101.17, Leads `rn-61fb68f75e4c` 138t, `rn-498826230850` 157t).
   Stopped is not failed: the doc gives no cause, so it does not rank Opus below Hydrogen.
3. Zero first-try Tier A Review PASS in 18 units (BK Sec.1). Every Review was `gpt-6.2-sol` high (378 runs, 12 PASS / 348 FAIL /
   18 unparsed, BK Sec.2). So the bake-off scores the whole stack under a harsh reviewer, not Lead quality in isolation.
4. Hydrogen medium (3 units merged, `bk-b-t2`) beat Hydrogen high (2 units merged, `bk-c-t2`) and Helium on cost and merges, and Helium's cache hit was 82.8-83.8% vs 96.3-97.7% (BK Sec.3-4).
   RFM rates Hydrogen "don't (default)" as Lead (owner idea-3109 moved the default to Opus -> Sol -> Neon).
5. Neon's own Lead evidence is thin: RFM Neon row, 27 Lead runs at $6.58/run, "quality proxy unmeasured (Scorecard T#7)".
6. **Hub47's Claude "0/mo tier" Lead comparison exists but does not resolve the tier.** Pre-checks `rn-141e4e37b257` and
   `rn-359684312f00` were dispatched by decision `rn-21509a273a4d` at 2026-12-21T03:40:46Z (10:40 PM ET 12-20). Their result is the
   `@usage` done entry at `~/.vibesquad/logs/vibesquad--usage.jsonl` line 1221 (2026-12-21T03:42:26Z, 10:42 PM ET 12-20, agent
   `rn-d9aacf9a0fc5`): "claude $20 lead comparison to Hub44: not viable at current lead load (~189% weekly cap/7d before levers);
   prices unsourced, need owner plan fees". Read it as two separate things. (a) **189%** is `rn-359684312f00`'s Lead workload against
   the **current** Claude weekly cap (7 days, before levers), not against a $20 plan. (b) Its **$20/mo scenario** projects about
   **945-1,890%** of that cap (the 189% x a 5-10x tier ratio, so the $20 ceiling is 1/5 to 1/10 of today's), judged not viable.
   `rn-141e4e37b257` leaves the $20 ceiling **unverified**: plan limits and prices are unsourced. The log carries no run-id refs, only
   that summary; the two Pre-check transcripts were not re-read. The owner's "0/mo" tier is not covered: its scope and any limit stay
   **unresolved/unmeasured** (Buddy: do not re-dispatch). Treat Claude as a swap pool, not off.

## 2. Per-role table

Columns: current ladder (**displayed provider order** = the order `vs profiles` shows, LADDER; **not** the try order) | proposed first rung |
Claude/GPT swap order | swap trigger | evidence | still unmeasured.
**Routing order = rank among eligible rungs.** When registry ordering applies, `role-route.mjs:461` (`rankRoleWalk`, gated by
`useScores`) reranks the eligible candidates by registry rank (capability rank from `vs profiles`, MODEL_RESEARCH_1216 L88/L83/L86,
plus headroom), so the displayed order is a starting list and the rank among eligible rungs decides what is tried. **Eligibility** =
trial/off status or a cap removes a rung from both. Every "order" below means displayed order; "Gemini-first" means first in the
displayed order unless it says "by rank". Examples where displayed order and rank differ: Implement has Go Kimi (`kimi-k3.1-pro`,
registry status `active`, `provider-registry.mjs:806`, default effort since it offers low/high/max/default, never medium) at rank 2
ahead of Claude at rank 3, although Claude is 2nd and Kimi 3rd displayed. Pre-check is Go-first displayed but Gemini-first by rank,
so it is the exception to "Gemini-first". Work Order has a 4th provider, opencode-go, displayed with no rung or rank (per Mod28 r2/r3
`rn-c5b9955d0c33`; not re-verified against LADDER), added to its row below.
Swap triggers: **cap** = provider usage at or above the quota line. The default line is 95% (`QUOTA_FAILOVER_THRESHOLD`,
`provider-failover.mjs:56`, R56 rule 6); agy-claude trips at 85% (`AGY_CLAUDE_FAILOVER_THRESHOLD`, `:73`); the 99% line
(`PIN_AND_REVIEW_QUOTA_THRESHOLD`, `:57`, `quotaHardLine` `:790`) has two separate branches. Explicit picks get it only for non-pool
families at the default threshold. Review/UX Review get it from the family's configured review reset window (`REVIEW_QUOTA_RESET_MS`), checked
separately, without those two conditions. Or status exhausted.
**spill** = B5 headroom spill; **stakes** = Tier A independence (Sec.3).

| Role | Current ladder (order) | Proposed first rung | Claude/GPT swap order | Swap trigger | Evidence | Still unmeasured |
| --- | --- | --- | --- | --- | --- | --- |
| **Lead** | claude `opus-5-5/high` > antigravity `gemini-4-neon/high` > codex `gpt-6.2-sol/high` | **`gemini-4-neon/high`** (PROVISIONAL: gated on P2; today's order stays until then) | Claude Opus 5.5 (5.6 on top, Sec.4), then Sol/high. Lean: Claude first while "0/mo tier" is unresolved | cap on Gemini; spill (SPILL: antigravity 97% excluded -> claude); Tier A lane stakes keep an independent reviewer | BK Sec.1/Sec.4 (Hydrogen medium the only full 3/3 merger, Hydrogen high merged 2 units; Opus arms stopped, `rn-61fb68f75e4c`, `rn-498826230850`); RFM Neon row (27 runs, $6.58/run); owner idea-3109 (Opus > Sol > Neon default) | Neon-high as Lead: no arm. Opus vs Hydrogen cause of stop. Claude 0/mo tier scope (Sec.1 item 6). Sol as Lead: no Lead evidence (RFM Sol row `ROLE_FIT_MAP.md:20` scores game/VS use only) |
| **Brainstorm** | claude `opus-5-5/high` > antigravity `gemini-4-neon/high` > codex `gpt-6.3-astra/high` | **`gemini-4-neon/high`** (PROVISIONAL: follows the Lead decision, **not tested by P2**; basis unmeasured) | Claude Opus 5.5, then Astra/high | cap; spill; no stakes tie. **Decision basis: not P2.** P2 tests Lead only; Brainstorm rides Lead's gate by policy choice (same rung, same pool), with no Brainstorm-specific measurement | RFM Neon "use" Planning/Buddy: 20 Buddy runs $4.82/run; Opus Buddy 238 runs $2.12/run (Hub/@bug/@rel); Routing Conf Sec.2/5 default non-Claude Buddy | Buddy quality head-to-head Neon vs Opus (**unmeasured**); Astra Buddy: no RFM Buddy evidence |
| **Planner** | agy `neon` > agy-claude `sonnet-5-5-medium` > claude `sonnet-5-5/medium` > codex `sol/medium` | unchanged (`gemini-4-neon`) | Sonnet 5.5 (agy-claude, then claude), then Sol/medium | cap (SPILL 23:59:38Z `rn-cd73af1548b5`: agy 97%, agy-claude exhausted -> claude sonnet) | RFM Sonnet row (20 Planner runs, $0.79/run), Neon row (1 thin Planner run, $0.81) | Planner verdict quality (thin: 1 and 20 runs) |
| **Work Order** (hidden) | agy `neon` > claude `sonnet-5-5/medium` > codex `sol/medium` > opencode-go (4th provider; no rung or rank displayed) | unchanged | Sonnet, then Sol | cap; spill | `vs profiles` capability rank: agy 1, claude 2, codex 3 (MODEL_RESEARCH_1216 L88/L83/L86) | Per-run work-order quality: rank only, no run data |
| **Implement** | agy `hydrogen-medium/medium` > claude `sonnet-5-5/medium` > opencode-go `kimi-k3.1-pro` > codex `sol/medium` | unchanged (`gemini-4-hydrogen-medium`) | Sonnet 5.5, then Sol/medium (Go Kimi `active`, default effort, rank 2 ahead of Claude rank 3 but 3rd displayed; see Sec.2 intro) | cap; spill (SPILL `rn-f196fde69385`: agy 97% + Go 100% -> claude sonnet medium, reason=failover); Tier A tops: Opus/Astra | BK Sec.3 (Sonnet medium $0.46/run vs high $1.06/run); `bk-b-t2` Hydrogen medium merged 3/3; RFM Sol "use (default)" 3/3 first-try PASS ($0.51 for 3 units, A1/A5) | Hydrogen-medium Implement first-try rate on normal VS work; Kimi: 0 VS runs (RFM Kimi row `ROLE_FIT_MAP.md:34`) |
| **Review** | agy `neon` > agy-claude `sonnet-5-5-medium` > claude `sonnet-5-5/medium` > Go `kimi-k3.1-pro` > codex `sol/medium` > grok-sub `grok-4.7/medium` | unchanged (`gemini-4-neon`) for normal; **Tier A needs a non-Gemini reviewer** (Sec.3) | Sol (Codex) or Claude Opus for Tier A; Sonnet for normal | stakes (Tier A + Gemini writer); cap | BK Sec.2 (Sol high: 378 runs, 12/348/18, $224.92; r6+ = 82.4% of tokens); RFM Neon row (1,782 reviews, 75% PASS, 4.2% overturned) | Neon Tier A recall on seeded bugs; Grok manual-only until idea-3084 |
| **UX Review** | agy `neon` > agy-claude `sonnet` > claude `sonnet` > codex `sol/medium` | unchanged | Sonnet 5.5, then Sol/medium; Tier A UX Review first rung Opus 5.6 (R56 table) | cap; stakes | RFM Neon row (5 thin UX Review runs, $1.15/run); RFM Opus row (252 UX Review runs, $1.60/run) | Visual-quality comparison Neon vs Claude |
| **Pre-check** | Go `deepseek-v4.1-flash/low` > agy `hydrogen-low` > codex `sol/low` > claude `haiku-5-5/low` | unchanged | Sol/low, then Haiku | cap/peak (SPILL: Go 100%); cheap-tier workaround on carbon-low is still open (TASKS `cheap-tier-final-pick`) | BK Sec.3 (Haiku Pre-check: 50 runs, 32/1/17, $0.005/run, 5.2M tokens, `bk-d-t1`) | Go/Hydrogen-low Pre-check hit rate: not measured (only Haiku data cited). Final cheap pick (routing study S4/S5) |
| **Art Director** | agy `neon` > claude `sonnet-5-5/medium` > codex `sol/medium` | unchanged | Sonnet, then Sol | cap | RFM Neon (43 Director runs $0.32/run), Sonnet (50 runs $0.13/run) | Director on Sol: not measured (no RFM Director data) |
| **Art Painter** | agy `neon` > claude `sonnet-5-5/medium` > codex `sol/medium` | unchanged | Claude first: RFM keeps the Painter on Opus (195 runs, $2.82/run) and the spatial pin sends Opus 5.6 (R56 table: art roles any stakes) | cap; spatial pin | RFM Opus row, Neon row ("not scored" Painter, A4 pending) | Neon Painter: not scored (RFM). Sol Painter: not measured |
| **digest** (not a `vs profiles` role) | cheap tier (Gemini carbon-low workaround, unit `mod-flash-gone`) | unchanged | Haiku 5.5 | cap | RFM Haiku row (2,324 digests, $0.006/run; 1213B) | Final cheap-tier pick (TASKS `cheap-tier-final-pick`) |

Rows other than Lead/Brainstorm already put Gemini first **by provider order** (plan "Current ladder"), so the real delta is two roles.
Pre-check is the exception: Go first displayed (Gemini hydrogen-low 2nd), Gemini first only by rank. Work Order (Go 4th) and Implement (Go 3rd) display Go behind Gemini; Implement ranks Kimi 2nd.

## 3. Tier A independence (hard rule, unchanged)

Gemini-written Tier A work needs a **Claude or Codex reviewer** (never Gemini; the P3 done-check requires a route preview showing
an independent family exists). Gemini-reviewed Gemini work is not independent. Practical effect of Gemini-main:
every Gemini-written Tier A unit draws on Codex (Sol/Astra) or Claude review headroom. In the bake-off the Tier A review pool
was 100% Sol (BK Sec.2), so Codex headroom is the first thing a Gemini-main mix spends. Sol/Opus are fine Tier A reviewers
(owner 12-18, memory `sol-ok-for-tier-a-review`). Grok is not a Tier A reviewer here (manual-only).

## 4. Opus 5.6 launch rule sits on top of the Claude rungs

`R56` (branch `mod-56-resolver`, not merged at writing): routing **never** picks 5.6, the registry keeps `claude-opus-5-5` as the top
claude rung (R56 A1), and one pure resolver `opus56Launch` swaps 5.5 -> 5.6 at the launch choke points only when every input is
healthy (active row, advertised, no cap, usage < 95%, no explicit pin, Tier A review guard). Fit table: Lead and Brainstorm any
stakes; Planner/Implement/Review/UX Review Tier A only; Art Director/Painter any stakes; Pre-check/digest never. UI-phase exception: normal-stakes Implement spawns that carry label `vs.ui-phase=1` pin Opus 5.6 high on **direct Claude**
(idea-3138 fu2, `ROLE_FIT_MAP.md:31`), subject to the resolver checks above (healthy inputs, no cap); other normal Implement stays Sonnet.
Consequence for this table: any "claude `opus-5-5`" rung above means "5.5, upgraded to 5.6 at launch when healthy". P3 must not
touch rung order in a way that breaks R56's `OPUS_56_RE` invariant (R56 A1) and should land after or beside it. Agy-claude is untouched by R56.

## 5. P2 lean: run one Neon-high Lead arm on the frozen spec, T2 only

**Cap status:** Gemini main pool (antigravity-cli) at 97% weekly until 2026-12-26 22:32Z (5:32 PM ET); P2 launches at that reset, and only after a passing boot probe. Until then failover lands per role on eligible rungs under role quota rules, not a blanket Claude/GPT swap: Implement/Planner/UX Review/Review -> `claude sonnet-5-5`, Pre-check -> `codex sol` (these destinations are Mod34 `rn-22ee0c841e25` **resolver dry-run examples**: 0 of 123 routes to antigravity-cli in 2h; the same run notes a Claude-writer Review and a live UX Review (Claude lineage) landed on `codex sol`, so Review/UX Review do not always go to Claude). (Ref: `vs cap list`, 12-22 00:05Z.)

**Lean: yes, run it, T2 only (single lane `bk-*-t2` shape). P2 tests Lead only, not Brainstorm.** Reasons: P3's Lead/Brainstorm flip has no data on Neon, T2 is the
only task that produced merges (BK Sec.1), and the cost is small next to a wrong flip. Use the BK recommendations: compact/rotate the
Lead near 80 turns and hard-escalate Tier A Review at r6 (BK Sec.5 items 1-2), or one runaway Review loop (BK: 79 reviews on one unit,
`bk-c-t1 M1`) will dominate the arm's cost and hide the Lead signal.

Cost, from the nearest completed arms (BK Sec.1/Sec.4): a T2 lane used 109.4M tokens / $26.40 (Hydrogen medium, `bk-b-t2`) to 176.2M tokens /
$50.17 (Hydrogen high, `bk-c-t2`). Neon price per token: `rn-26a29c29108f` $2.84 for 6.7M tokens (one 19-turn run, medium effort, see Sec.1 item 1), vs Hydrogen medium
$0.16/M (BK Sec.3).
**Direct P2 cost = $33.07-$60.47.** Method (exact, no rounded $/M): replace each T2 lane's Lead cost with Lead tokens x ($2.84 / 6.7M).
`bk-b-t2`: 24.7M x $2.84 / 6.7M = $10.47 replaces Lead $3.80 (`rn-d2d14456a8d5`), so $26.40 - $3.80 + $10.47 = **$33.07**. `bk-c-t2`:
59.4M x $2.84 / 6.7M = $25.18 replaces Lead $14.88 (`rn-bef4e0d508dd`), so $50.17 - $14.88 + $25.18 = **$60.47** (BK Sec.4 rows).
Lead alone is about $10.47-25.18.
**$35-70 is a planning range with a $70 ceiling**, not a measurement: it raises both endpoints of the exact $33.07-$60.47 (to cover the
single-run Neon price, the unmeasured Neon-high turn count, and a possible Review loop, BK `bk-c-t1 M1`). Tokens: 110-180M total for the
lane (BK Sec.1), of which the Lead is 24.7M-59.4M.
Gemini pool share: the 887M in the BK header is Gemini tokens **consumed since the 12-19 reset** (BK line 10: 365.2M of it on `bk-*`),
**not a measured weekly ceiling**; no weekly cap figure is established here. So the arm's roughly 25-60M Gemini-pool tokens are 3-7% of
what was consumed in that window, and the share of any real cap is unknown. The remainder falls on Claude Sonnet Implement and Codex Sol
Review. All figures are estimates from other arms. Pass bar suggestion: merge >= 3/3 T2 units at >= 120/130 hidden tests with Lead <= ~25M
tokens and under 80 turns, i.e. match `bk-b-t2` (`rn-d2d14456a8d5`).
If it misses, keep Claude first for Lead/Brainstorm (today's displayed order) and Gemini as the swap, which needs no registry change.

## 6. Still unmeasured (consolidated)

- Neon-high Lead quality and cost per merged unit (P2 covers Lead only).
- Claude "0/mo tier" scope. Hub47's comparison: 189% is the Lead workload vs the current weekly cap; the $20/mo scenario projects about 945-1,890%, with the $20 ceiling unverified (unsourced limits and prices) (Sec.1 item 6).
- Brainstorm on Neon-high: no measurement; P2 does not cover it.
- Cause of the Opus arms' stops, so no Opus-vs-Gemini ranking is claimed.
- Sol and Astra as Lead (no Lead evidence, `ROLE_FIT_MAP.md:20-21`); Neon/Hydrogen Painter and Pre-check hit rate on Go and Hydrogen-low.
- Post-Jan-1 weekly headroom by pool; every number above predates the Jan 1 change and the Codex/Gemini weekly resets.
- No registry, chain or `providers.disabled` change is made or proposed here; P3/P4 stay gated on P2 and owner action.
