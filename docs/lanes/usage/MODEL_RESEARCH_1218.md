# Model research run #4 · 2026-12-18 · xAI via OpenCode xAI key

Inbox idea-2707..2713 (seven `xai/*` ids) and idea-2714 (drift note: the OpenCode xAI key was added 12-17). Docs-only. Proposed registry diffs below are for @mod to apply, and this file does not edit the registry. Format follows MODEL_RESEARCH_1216.md. Outside lookups carried model names only. Web evidence accessed 2026-12-18.

## Drift note (idea-2714)

The 12-17 key adds a new provider route, `opencode` with `provider=opencode-xai`, whose models are `xai/<id>`. The registry only knows the Go-hosted row `opencode-go/grok-4.7` (`server/provider-registry.mjs:615`, status `off`). 1213B judged that row not needed because of the Go cap ($15/mo, 169 req/5h), AA 46, TB 4.0 26–37.6%, token bloat and ZDR=false. A direct xAI key removes the Go cap but not the quality or token findings. Consequence: the seven ids are new rows with no price ref, and `pricing` lookups for them will miss until a `priceRef` is added (see the gaps list).

## Live VS stats

Usage export (`/__vibesquad/providers/usage-export?format=json`) could not be fetched from the worker shell (empty response at 127.0.0.1:4180, no auth available), so no export timestamp exists for this run. Per the no-hand-count rule, the `byProfile` figures are **not available**. As a fallback, agent JSONL (`~/.vibesquad/runner/agents`) was scanned for `created` events with `model=xai/*` (scan 2026-12-18):

- **1 run**: `rn-87c88ac9f19c`, `xai/grok-4.7`, provider `opencode`, route override `provider=opencode-xai`, profile Pre-check, kind pre-check, stakes normal, created 2026-12-17T16:16:47Z, cwd `hub26-land`. 1 `turn_done`, `costUsd` 1.328236. It is a billing test (title "Hub26 · grok billing test"). It has no merged unit, no review and no verdict.
- **0 runs** for the other six ids (`grok-4.20-0309-non-reasoning`, `-reasoning`, `grok-4.20-multi-agent-0309`, `grok-4.3`, `grok-4.5`, `grok-4.6`). They appear in the JSONL only as entries in the session model list.

n=1 and no verdict, so nothing here qualifies for a measured score. All pairs are `basis=web, n=0`.

## Public evidence and price reference

Price order: $ per million input / cache read / output, API list (xAI direct). Context in tokens. "Over 200K" means a higher tier applies above 200K input tokens.

| Model | Maker | Provider / pool | Evidence date | Public result, intended use, limits | API price reference |
| --- | --- | --- | --- | --- | --- |
| `xai/grok-4.20-0309-non-reasoning` | xAI | opencode / opencode-xai | 2026-04-07 | xAI docs describe a fast non-reasoning model (low hallucination and instruction following, no numeric benchmarks). Google Cloud lists 2M context against xAI's 1M, so use 1M. Bulk and low-latency text. No published coding score, so Implement is unsupported. [xAI docs](https://docs.x.ai/developers/models/grok-4.20-0309-non-reasoning), [Vertex listing](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/partner-models/grok/grok-4-20) | $1.25 / $0.20 / $2.50, tiered over 200K [xAI docs](https://docs.x.ai/developers/models/grok-4.20-0309-non-reasoning) |
| `xai/grok-4.20-0309-reasoning` | xAI | opencode / opencode-xai | 2026-04-14 | Reasoning sibling of the above, same price and 1M context. No published coding or agent benchmark found. Superseded by 4.3 and later by the xAI line. [xAI docs](https://docs.x.ai/docs/models/grok-4.20-0309-reasoning) | $1.25 / $0.20 / $2.50 [xAI docs](https://docs.x.ai/docs/models/grok-4.20-0309-reasoning) |
| `xai/grok-4.20-multi-agent-0309` | xAI | opencode / opencode-xai | 2026-04-14 | Parallel multi-agent deep-research variant. Same price. Rate limits are lower (9 req/s, 2.5M tok/min vs 37 req/s, 10M tok/min). Built for research, not agentic code edits inside our runner. Skip. [xAI docs](https://docs.x.ai/developers/models/grok-4.20-multi-agent-0309) | $1.25 / $0.20 / $2.50 [xAI docs](https://docs.x.ai/developers/models/grok-4.20-multi-agent-0309) |
| `xai/grok-4.3` | xAI | opencode / opencode-xai | 2026-04-30 | Artificial Analysis Intelligence Index 53, GPQA Diamond 91.4% (Vals). 1M context. Release date varies by source (Apr 17, Apr 30, May). Cheapest of the set per token. No published coding-agent score. [Docs](https://docs.x.ai/developers/models/grok-4.3), [AA](https://artificialanalysis.ai/models/releases/grok-4-3) | $1.25 / $0.20 / $2.50, tiered over 200K [xAI docs](https://docs.x.ai/developers/models/grok-4.3) |
| `xai/grok-4.5` | SpaceXAI (xAI) | opencode / opencode-xai | 2026-07-08 | AA Intelligence Index 54. Terminal-Bench 2.1 83.3%, SWE-Bench Pro 64.7%, DeepSWE 1.1 53% (neutral harness). AA Coding Agent Index 76 in Grok Build. About 16k output tokens per SWE-Bench Pro task, 4.2x fewer than Opus 4.8 max. Hallucination rate 54% on AA-Omniscience, up from 25%. AA now marks it deprecated by 4.6. Terminal-Bench 2.1 is an old version. [AA article](https://www.artificialanalysis.ai/articles/grok-4-5-brings-spacexai-to-the-the-intelligence-frontier), [xAI](https://x.ai/news/grok-4-5) | $2 / $0.30 / $6, at 200K+ context the whole request bills $4 / $0.60 / $12 ([xAI models](https://docs.grok.com/docs/models) Text API table, corrects the earlier $0.50 cached read) [InfoWorld](https://www.infoworld.com/article/4194895/spacexai-launches-grok-4-5-touts-lower-coding-task-costs-than-ai-rivals.html) |
| `xai/grok-4.6` | SpaceXAI (xAI) | opencode / opencode-xai | 2026-08-12 | Terminal-Bench 3.0 26% (up from 15.7%), APEX-SWE 56.4%, DeepSWE 1.1 65.9%. 500K context, price doubles over 200K. Pricing is from secondary sources and was not verified on xAI's own page. [VentureBeat](https://venturebeat.com/ai/spacexai-debuts-grok-4-6-overtaking-kimi-k3s-performance-and-matching-gpt-5-6-sol-for-worlds-third-best-on-artificial-analysis/), [xAI](https://x.ai/news/grok-4-6) | $2 / $0.50 / $6 (secondary), over 200K 2x [Appwrite](https://appwrite.io/blog/post/whats-new-in-grok-46-from-500k-context-to-pricing) |
| `xai/grok-4.7` | SpaceXAI (xAI) | opencode / opencode-xai (also Go: `opencode-go/grok-4.7`) | 2026-09-16 | AA Intelligence Index 46 (xhigh). Terminal-Bench 4.0: vendor harness 38.0%, AA independent 26%. AA Coding Agent Index 56 (+9 over 4.6). About 81k output tokens per Index task at xhigh vs 36k for Grok 4.6 High. 500K context. Heavy token use offsets the low list price (AA: $3.74/task xhigh, $2.73 high). [AA](https://artificialanalysis.ai/models/grok-4-7), [VentureBeat](https://venturebeat.com/ai/grok-4-7-pairs-coding-gains-with-the-same-affordable-pricing-but-high-token-consumption-threatens-real-world-roi), [The Decoder](https://the-decoder.com/xai-launches-grok-4-7-at-bargain-prices-but-benchmarks-reveal-a-wide-gap-to-claude-and-gpt-6/) | $2 / $0.50 / $6, over 200K $4 / $1 / $12 [TechRepublic](https://www.techrepublic.com/article/news-spacexai-grok-4-7-pricing-token-use/) |

Benchmark versions differ across rows (Terminal-Bench 2.1, 3.0 and 4.0) and are not comparable. The Grok 4.7 Terminal-Bench 4.0 figure of 26% is far below Opus 5.5 66.4% and Sonnet 5.5 70.6% on the same version (1216 table). Direct-key access removes the Go rate cap and keeps ZDR unknown for the xAI route.

## Web prior scoring

Same rubric as MODEL_RESEARCH_1216.md (C, P, V, E from 0 to 4, weights per role, `score = round(50 + 20 × confidence × (weighted mean − 2))`). Only the roles whose evidence exists are scored. Roles with no direct evidence for that model are not scored. 4.20 variants and multi-agent have no coding or agent evidence, so they get no Implement, Review or Pre-check score.

| Model | C | P | V | E | Basis |
| --- | --- | --- | --- | --- | --- |
| `xai/grok-4.3` | 2 | 3 | 2 | 4 | AA 53, no coding-agent score, lowest price |
| `xai/grok-4.5` | 3 | 3 | 2 | 4 | AA 54, TB 2.1 83.3%, SWE-Pro 64.7%, 4x fewer tokens |
| `xai/grok-4.6` | 3 | 3 | 2 | 3 | TB 3.0 26%, DeepSWE 65.9%, price unverified |
| `xai/grok-4.7` | 3 | 2 | 2 | 2 | TB 4.0 26–38%, AA 46, 81k tokens per task |

| model | role | score | basis | n | asOf |
| --- | --- | --- | --- | --- | --- |
| `xai/grok-4.3` | `pre-check` | 70 | web | 0 | 2026-04-30 |
| `xai/grok-4.3` | `planner` | 54 | web | 0 | 2026-04-30 |
| `xai/grok-4.5` | `implement` | 63 | web | 0 | 2026-07-08 |
| `xai/grok-4.5` | `pre-check` | 71 | web | 0 | 2026-07-08 |
| `xai/grok-4.5` | `review` | 56 | web | 0 | 2026-07-08 |
| `xai/grok-4.6` | `implement` | 63 | web | 0 | 2026-08-12 |
| `xai/grok-4.6` | `pre-check` | 66 | web | 0 | 2026-08-12 |
| `xai/grok-4.7` | `implement` | 58 | web | 0 | 2026-09-16 |
| `xai/grok-4.7` | `pre-check` | 56 | web | 0 | 2026-09-16 |
| `xai/grok-4.7` | `review` | 52 | web | 0 | 2026-09-16 |
| `grok-sub/grok-4.7` | `review` | 52 | web | 0 | 2026-09-16 |

The Grok Build 4.7 Review prior reuses the same model's web-based Review estimate. The subscription cohort has zero measured Review outcomes in this research.

These scores are 5 to 25 points under the leaders in the 1216 Implement table (Neon 87, Sonnet 82, Kimi 83, Sol 70). Pre-check at 70/71 matches the existing cheap rung (Hydrogen 70, DeepSeek Flash 69). Not enough evidence for lead, brainstorm, ux-review or art roles.

## Verdicts

| Model | Verdict | Reason |
| --- | --- | --- |
| `xai/grok-4.20-0309-non-reasoning` | skip (off) | No coding or agent evidence. Cheap, but 4.3 is the same price and newer. |
| `xai/grok-4.20-0309-reasoning` | skip (off) | Superseded by 4.3, same price, no coding score. |
| `xai/grok-4.20-multi-agent-0309` | skip (off) | Deep-research product with lower rate limits. No fit for a runner role. |
| `xai/grok-4.3` | watch | Cheapest rung. Pre-check candidate only if a measured trial beats Hydrogen. No agent evidence. |
| `xai/grok-4.5` | watch | Best value of the set: fewest tokens, TB 2.1 83.3%, AA Coding Agent Index 76. Hallucination rate 54% argues against Review. Deprecated by 4.6 per AA. A bounded Pre-check trial is the only cheap way to learn more. |
| `xai/grok-4.6` | watch | Between 4.5 and 4.7, with unverified pricing. No reason to pick it over 4.5 yet. |
| `xai/grok-4.7` | off, not needed | Matches the 1213B call. A direct key lifts the Go cap but not TB 4.0 26–38%, AA 46 or 81k tokens per task. The one VS run cost $1.33 for a plan-mode billing test. |

None replaces a current tier. Gemini Hydrogen, Sonnet and Neon stay ahead on measured evidence. Subscription note: xAI direct billing is pay-per-token, so no pool allowance applies. Any decision to fund the key goes to the owner through Hub, not from @usa.

## Proposed registry diffs (for @mod, not applied)

```
xai/grok-4.20-0309-non-reasoning: {status: off,   bestRoles: [], retireDate: null}
xai/grok-4.20-0309-reasoning:     {status: off,   bestRoles: [], retireDate: null, replacedBy: xai/grok-4.3}
xai/grok-4.20-multi-agent-0309:   {status: off,   bestRoles: [], retireDate: null}
xai/grok-4.3:                     {status: watch, bestRoles: [], retireDate: null}
xai/grok-4.5:                     {status: watch, bestRoles: [{role: pre-check, stakes: cheap, thinking: low}], retireDate: null, replacedBy: xai/grok-4.6}
xai/grok-4.6:                     {status: watch, bestRoles: [], retireDate: null}
xai/grok-4.7:                     {status: off,   bestRoles: [], retireDate: null}
opencode-go/grok-4.7:             unchanged (off)
```

@mod's validator refused `replacedBy` xai/grok-4.20-0309-reasoning -> xai/grok-4.3 and xai/grok-4.5 -> xai/grok-4.6, and the grok-4.5 `bestRoles` entry, because the targets are `watch` status. They wait until a trial promotes the targets.

Prior-decision citations: 1213B recorded `opencode-go/grok-4.7` as not needed (line 83). Status `watch` rows get no automatic routing. `bestRoles` is empty except for Grok 4.5 Pre-check, which only matters if @mod wants a trial rung. Workaround lines for drift: none, because no current id is gone or retiring.

## pricing gaps

All seven `xai/*` ids lack a `priceRef`. Rates for the table above: 4.20 family and 4.3 at $1.25 / $0.20 / $2.50. 4.5 at $2 / $0.30 / $6 (200K+: $4 / $0.60 / $12 for the whole request; docs.grok.com/docs/models). 4.6 and 4.7 at $2 / $0.50 / $6 (over 200K $4 / $1 / $12 for 4.7, 2x for 4.6). Verify 4.6 on xAI's own page before adding.

## Not done

- Usage export timestamp and `byProfile` rows (endpoint unreachable from the worker shell). Re-run the stats once a trial has priced runs.
- xAI's own pricing page for 4.5 and 4.6 was not fetched. Their rates come from secondary reports.
- Grok Build / Grok 4.20 benchmark cards were not read directly.
