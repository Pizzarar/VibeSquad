# Role capability score proposal · 2026-12-16

idea-2653 / usa-115. Scope is all 16 active registry models at worktree base `3b9110e1`, using the @mod R2 contract from `2d2c4d48` and [the roleScores spec](../model-agnostic-ops/SPEC.md). The scored set is 97 supported model–role pairs across 15 models. A supported role is an exact or wildcard `bestRoles` fit for a registry `ROLE_KEYS` entry. The manual-only `gpt-5.4` row is active with empty `bestRoles`, so it gets neither a score nor a source anchor. Actual routing also considers stakes, effort, pool, quota, writer lineage and mode.

## Run attribution and export reconciliation

- The scratch inputs are `census.md` (rn-30e6a8df2d34), `priors.md` (rn-e23325a94fba), `usage-export.json`, and the replay scripts `scan-runner.mjs` and `reconcile-evidence.mjs` under the managed unit scratch directory. The public evidence table and scoring inputs below reproduce the sourced prior. The locally measured rows use the independent replay and stricter join below.
- The usage export snapshot is 2026-12-16T20:13:45.942Z (3:13:45 PM ET). The census completed at 2026-12-16T20:20:07.720Z (3:20:07 PM ET). It deduplicated live and archived agent JSONL by agent ID. The export had 150 `byProfile` buckets, 25,703 runs and $19,037.11. The scan had 25,705 runs and $19,039.83. The live scan/export drift is **2 runs / $2.72** (0.014% of spend).
- I regrouped both snapshots by provider, export-normalized model and stakes, summing export runs and USD over profiles and job kinds. Of 56 overlapping groups, 52 matched at $0.001 tolerance. Scan minus export for the four differing groups was Sol [medium] normal (+2 / +$0.720842), Opus Tier A security (+1 / +$0.674448), Astra [medium] normal (0 / +$0.678566), and Sol [high] normal (0 / +$0.645507). The bare Sol normal group was export-only (1 / $0). Aggregate parity checks model and spend attribution. The export has no priced-run field.
- The run replay uses the created provider and session model when present, with model ID/route ID and effort-suffix normalization within that provider. It reads the exact `role=` key in the run's `vs.route` creation/metadata labels. Export `role` and `jobKind` describe organizational or workload buckets. Positive per-run cost is the sum of valid nonnegative `turn_done.costUsd` deltas, counting the full new total when the cumulative counter drops. Zero-cost and missing-cost runs are outside the priced count.
- **1,440 active-model runs** are excluded for missing exact route-role labels (1,405 priced, $2,964.03). The census also keeps legacy `agy` provider rows separate and excludes unsupported role pairs. There are 12,794 supported-pair runs, 12,302 priced. Of 97 supported pairs, 25 reach the scan threshold. The export's merged records cover 2,848 units, 1,550 with an implementer agent ID. The broader census join had 267 unmapped share rows and includes fractional attribution. Its first-try and cost figures are context for threshold screening.

## Matched cohort and Implement calibration

Replay the scan through the export timestamp, keeping per-agent provider, normalized model, exact route role and priced cost. Join exported merges by `implementerAgentId` and require agreement on provider and export-normalized model, a supported `implement` role, and the run worktree basename matching the unit. Keep one positive-priced run per merge and one merge per run, with a recorded first verdict of PASS or FAIL. Require positive exported merge cost and agreement with replayed cost within $0.000001. Drop shared and multi-implementer rows, role anomalies, unpriced rows and missing verdicts. The cost is recorded runner USD across the attributed run, which can be a plan or API cost estimate. The stakes replay (`reconcile-stakes.mjs` in managed scratch) retains the original join and adds each matched run's stakes and logged `vs.route tier=`. Replayed stakes agreed with export stakes on every matched row. Totals and exclusions matched the 7735c8c9 replay.

For the common Implement score scale, start from each model's web prior W. In each exact stakes/tier cell, require ≥20 matched runs for the model and ≥20 each for at least two other models. Compute utility U = `0.80 × (PASS / n) + 0.20 ÷ (1 + (USD / n) ÷ 5)`. Reference R is the unweighted mean of qualifying peer utilities within that cell, excluding the model itself so high-volume models do not dominate the reference. Only normal/mid qualifies. Apply `delta = clamp(20 × (U − R) × n/(n+50), −5, +5)` and `score = round(W + delta)` with halves up. The $5 cost scale, 80/20 quality/cost split, 20-point conversion, 50-run shrinkage and ±5-point bounds are proposal parameters. The single observed cell supplies the measured `n` and dates the empirical adjustment. Other models use W with web `n=0`.

| Model | Normal/mid PASS | Priced n | USD per merge | U | Peer R | Shrinkage | Delta | Web W → score |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `gemini-4-neon` | 55/64 | 64 | 1.474680 | 0.841948 | 0.752320 | 0.561404 | +1.006351 | 86 → 87 |
| `claude-sonnet-5-5` | 171/277 | 277 | 0.668905 | 0.670264 | 0.838162 | 0.847095 | -2.844510 | 85 → 82 |
| `gemini-4-carbon` | 35/40 | 40 | 2.441825 | 0.834376 | 0.756106 | 0.444444 | +0.695732 | 68 → 69 |

Tier A security/top and invariant/top have a qualifying sample only for Opus. Mechanical/cheap has a qualifying sample only for Haiku. Opus and Haiku therefore keep their web priors. Sole-cell calibration has no evidence about relative performance in the other cells. Even within normal/mid, work size, lane, runner and effort, reviewer mix, and routed task difficulty remain uncontrolled. The join omits unmerged attempts and shared implementer work. A lower cost or higher PASS rate in this sample cannot establish a causal model advantage.

| Model | Stakes / logged tier | Matched priced n | First-try PASS | PASS rate |
| --- | --- | ---: | ---: | ---: |
| `gemini-4-neon` | `mechanical/cheap` | 12 | 11/12 | 91.7% |
| `gemini-4-neon` | `normal/mid` | 64 | 55/64 | 85.9% |
| `gemini-4-neon` | `tierA-invariant/top` | 9 | 5/9 | 55.6% |
| `gemini-4-neon` | `tierA-security/top` | 1 | 1/1 | 100.0% |
| `claude-sonnet-5-5` | `mechanical/cheap` | 6 | 6/6 | 100.0% |
| `claude-sonnet-5-5` | `normal/mid` | 277 | 171/277 | 61.7% |
| `claude-sonnet-5-5` | `tierA-invariant/top` | 1 | 1/1 | 100.0% |
| `claude-sonnet-5-5` | `tierA-security/top` | 1 | 1/1 | 100.0% |
| `gemini-4-carbon` | `normal/mid` | 40 | 35/40 | 87.5% |
| `claude-opus-5-5` | `mechanical/cheap` | 1 | 1/1 | 100.0% |
| `claude-opus-5-5` | `normal/mid` | 4 | 3/4 | 75.0% |
| `claude-opus-5-5` | `tierA-invariant/top` | 72 | 52/72 | 72.2% |
| `claude-opus-5-5` | `tierA-security/top` | 33 | 18/33 | 54.5% |
| `claude-haiku-5-5` | `mechanical/cheap` | 22 | 17/22 | 77.3% |

The strata table covers models with at least 20 matched runs. Within those models, unlisted stakes/tier cells have zero matched runs. Outside that scope, `gpt-6.3-astra` had one matched `tierA-invariant/top` run (1/1 first-try PASS, $20.034632). The threshold census below gives the full one-to-one audit counts. Only the qualifying comparison cell contributes to a measured score.

| Model | Role | Scan priced | Matched priced n | First-try PASS | Matched cost USD | USD per merge | Disposition |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `claude-opus-5-5` | `lead` | 307 | 0 | — | — | — | Web. Sparse attribution to a non-Implement role gives no defensible role outcome cohort. |
| `claude-opus-5-5` | `brainstorm` | 149 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `claude-opus-5-5` | `implement` | 831 | 110 | 74/110 | 295.080431 | 2.682549 | Web. Only one model qualifies in the relevant stakes/tier cell. |
| `claude-opus-5-5` | `review` | 709 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `claude-opus-5-5` | `ux-review` | 187 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `claude-opus-5-5` | `pre-check` | 32 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `claude-opus-5-5` | `art-painter` | 95 | 0 | — | — | — | Web. Sparse attribution to a non-Implement role gives no defensible role outcome cohort. |
| `claude-sonnet-5-5` | `planner` | 21 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `claude-sonnet-5-5` | `implement` | 1627 | 285 | 179/285 | 189.336573 | 0.664339 | Measured in normal/mid |
| `claude-sonnet-5-5` | `review` | 765 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `claude-sonnet-5-5` | `ux-review` | 30 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `claude-sonnet-5-5` | `art-director` | 50 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `claude-haiku-5-5` | `implement` | 322 | 22 | 17/22 | 0.605109 | 0.027505 | Web. Only one model qualifies in the relevant stakes/tier cell. |
| `claude-haiku-5-5` | `review` | 84 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `claude-haiku-5-5` | `pre-check` | 2245 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `gpt-6.2-sol` | `implement` | 277 | 0 | — | — | — | Web. All 9 attributed explicit-verdict merges in the single-implementer join lack positive matched cost. |
| `gpt-6.3-astra` | `implement` | 91 | 1 | 1/1 | 20.034632 | 20.034632 | Web. One merge passed the full cohort join. |
| `gemini-4-neon` | `lead` | 89 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `gemini-4-neon` | `brainstorm` | 31 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `gemini-4-neon` | `implement` | 507 | 86 | 72/86 | 122.731470 | 1.427110 | Measured in normal/mid |
| `gemini-4-neon` | `review` | 2056 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `gemini-4-neon` | `ux-review` | 42 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `gemini-4-neon` | `pre-check` | 1498 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `gemini-4-neon` | `art-director` | 44 | 0 | — | — | — | Web. No attributed merged-unit quality/cost cohort for this exact role. |
| `gemini-4-carbon` | `implement` | 141 | 40 | 35/40 | 97.672990 | 2.441825 | Measured in normal/mid |

Every supported pair outside this threshold table had fewer than 20 priced runs in the exact census and keeps its sourced web prior with `n=0`. That includes Hydrogen Review (16 priced) and the Antigravity Claude and OpenCode Go cohorts (zero priced in the census). Threshold pairs with inadequate matched evidence also keep their web priors with `n=0`.

## Public evidence and price reference

Public evidence accessed 2026-12-16. Price order is dollars per million input / cache read / output. Vendor rates are API list equivalents. Claude and Codex use their staged plan pools, Antigravity uses the Gemini or shared Claude route, and OpenCode Go uses its subscription allowance. Pool membership describes subscription routing, with individual entitlements unverified. Kimi’s figure is a staged estimate pending primary rate confirmation. MiniMax’s page labels the quoted prices a 50% discount from list. OpenCode [Go documentation](https://opencode.ai/docs/go/) describes pricing and rolling limits. The staged December 13 and 15 research records Go monthly allowance equivalents of $100 DeepSeek, $60 Kimi, $200 GLM, $60 GLM Flash and $60 MiniMax. The catalog is a dated rate observation. Earlier DeepSeek-only telemetry had sub-percent meter resolution and cannot isolate per-model burn in the current mixed export. See MODEL_RESEARCH_1213B.md and MODEL_RESEARCH_1215.md for historical allowance estimates and assumptions. [Go catalog](https://opencode.ai/inference/go/v1/models). No quota or price enters the scores as measured data.

| Model | Maker | Staged provider / pool | Evidence date | Public result, intended use and limits | API price reference |
| --- | --- | --- | --- | --- | --- |
| `claude-opus-5-5` | Anthropic | claude / claude | 2026-09-22 | Anthropic reports Terminal-Bench 4.0 66.4% at xhigh, CursorBench 4.0 57.8%, and AutomationBench 40.0%. Long-horizon coding and judgment. Registry high is below benchmark xhigh. Vision supports critique, with no direct art-production evidence. [Public source](https://www.anthropic.com/claude-opus-5-5). | $4 / $0.20 / $20 [Price reference](https://platform.claude.com/docs/en/about-claude/pricing) |
| `claude-sonnet-5-5` | Anthropic | claude / claude | 2026-09-28 | Anthropic reports Terminal-Bench 4.0 70.6% and CursorBench 4.0 55.5%. The headline is a max-effort result. Published medium-effort evidence is directional. Balanced coding and screenshot interpretation. [Public source](https://www.anthropic.com/claude-sonnet-5-5). | $2 / $0.10 / $10 [Price reference](https://platform.claude.com/docs/en/about-claude/pricing) |
| `claude-haiku-5-5` | Anthropic | claude / claude | 2026-10-07 | Terminal-Bench 4.0 39.2%. Anthropic positions it for extraction, summarization, and narrow tasks. The headline does not establish low-effort performance on complex coding. [Public source](https://www.anthropic.com/claude-haiku-5-5). | $0.10 / $0.01 / $0.50 up to 100k input, $0.50 / $0.05 / $2.50 above [Price reference](https://platform.claude.com/docs/en/about-claude/pricing) |
| `gpt-5.4` | OpenAI | codex / codex | 2026-03-05 | OpenAI reports SWE-Bench Pro Public 57.7% and Terminal-Bench 2.0 75.1%. Older benchmark version. Manual-only with empty bestRoles. [Public source](https://openai.com/index/introducing-gpt-5-4/). | $2.50 / $0.25 / $15 standard context [Price reference](https://developers.openai.com/api/docs/models/gpt-5.4) |
| `gpt-6.2-sol` | OpenAI | codex / codex | 2026-12-14 | DeepSeek’s comparison reports Terminal-Bench 4.1 61.5% and SWE-sweep 11.6%. OpenAI’s November 17 launch reports GDPval v2 +5.3 points over 6.1 Sol. Everyday multi-step work. Review accuracy and low-effort transfer are unverified. [Public source](https://openai.com/index/introducing-gpt-6-2-astra-sol/). [DeepSeek comparative data](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214). | $2 / $0.10 / $10 standard context [Price reference](https://developers.openai.com/api/docs/models/gpt-6.2-sol) |
| `gpt-6.3-astra` | OpenAI | codex / codex | 2026-12-11 | OpenAI reports Terminal-Bench 4.1 67.3%, FrontierCode-AA 2.0 48.4%, and Vals Index v2.3 71.7%. Complex engineering and professional work. A coding score cannot validate review precision or Tier A correctness. [Public source](https://openai.com/index/introducing-gpt-6-3-astra/). | $8 / $0.40 / $40 standard context [Price reference](https://developers.openai.com/api/docs/models/gpt-6.3-astra) |
| `gemini-4-neon` | Google DeepMind | antigravity-cli / antigravity-cli | 2026-11-18 | Google reports Terminal-Bench 4.1 adjusted 65.2%, Agents’ Last Exam v1.1 75.8%, and SWE-sweep 39.0% on provider harness versus 12.8% on Mini-SWE. Multimodal reasoning and long workflows. Large harness effect. [Public source](https://deepmind.google/models/model-cards/gemini-4-neon/). | $3 / $0.15 / $15 standard tier [Price reference](https://aistudio.google.com/docs/pricing) |
| `gemini-4-carbon` | Google DeepMind | antigravity-cli / antigravity-cli | 2026-11-10 | Terminal-Bench 4.0 (AA) 65.2%, FrontierSWE 2 61.2%, SWE-sweep 9.6%. Developer agents and repository work. Rung is normal Implement only. Benchmark data measured in October. [Public source](https://deepmind.google/models/model-cards/gemini-4-carbon/). | $4 / $0.20 / $20 standard tier [Price reference](https://aistudio.google.com/docs/pricing) |
| `gemini-4-hydrogen` | Google DeepMind | antigravity-cli / antigravity-cli | 2026-11-12 | Terminal-Bench 4.1 adjusted 57.0%, Agents’ Last Exam v1.1 71.6%, AutomationBench-AA 76.1%. Fast multimodal tier and Flash successor. Public score does not establish the Antigravity low-effort route. [Public source](https://deepmind.google/models/model-cards/gemini-4-hydrogen/). | $1.50 / $0.075 / $7.50 standard tier [Price reference](https://aistudio.google.com/docs/pricing) |
| `claude-opus-5-5-high` | Anthropic via Antigravity | antigravity-cli / agy-claude | 2026-09-22 | Uses Opus 5.5 upstream benchmark values. High-suffix route has no separate public benchmark. Base lineage is shared with direct Opus, and wrapper-specific behavior is unknown. [Public source](https://www.anthropic.com/claude-opus-5-5). | $4 / $0.20 / $20 upstream equivalent [Price reference](https://platform.claude.com/docs/en/about-claude/pricing) |
| `claude-sonnet-5-5-medium` | Anthropic via Antigravity | antigravity-cli / agy-claude | 2026-09-28 | Uses Sonnet 5.5 upstream benchmark values. Medium-suffix route has no separate public benchmark. Base lineage is shared with direct Sonnet, and wrapper-specific behavior is unknown. [Public source](https://www.anthropic.com/claude-sonnet-5-5). | $2 / $0.10 / $10 upstream equivalent [Price reference](https://platform.claude.com/docs/en/about-claude/pricing) |
| `opencode-go/deepseek-v4.1-flash` | DeepSeek | opencode / opencode-go | 2026-12-14 | 1214 card reports Terminal-Bench 4.1 61.1, SWE-sweep 13.1 and 1M context. September base card reports DeepSWE v1.1 74.2. The December 15 Go catalog research identifies standard Flash as 1214. Exact low-effort performance is unverified. Useful low-cost text checks. [Public source](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash). [1214 model card](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214). | $0.15 / $0.003 / $0.60 upstream off-peak, $0.30 / $0.006 / $1.20 peak [Price reference](https://api-docs.deepseek.com/quick_start/pricing/) |
| `opencode-go/kimi-k3.1-pro` | Moonshot AI | opencode / opencode-go | 2026-10-23 | Moonshot reports Terminal-Bench 4.0 65.7% and 1M context with native vision. Standard Pro and Highspeed are distinct. Go execution and Review precision are unverified. [Public source](https://www.kimi.ai/blog/kimi-k3-1-pro). | $2 / $0.20 / $10 staged upstream estimate [Price reference](https://platform.kimi.ai/docs/pricing/chat) |
| `opencode-go/glm-5.3` | Z.ai | opencode / opencode-go | 2026-08-14 | Z.ai reports DeepSWE v1.1 66.9 and Terminal-Bench 3.0 28.3. Complex coding and long-horizon agents. Terminal-Bench version differs from newer results. Exact routed context unverified. [Public source](https://docs.z.ai/guides/llm/glm-5.3). | $1.40 / $0.26 / $4.40 upstream [Price reference](https://docs.z.ai/guides/overview/pricing) |
| `opencode-go/glm-5.3-flash` | Z.ai | opencode / opencode-go | 2026-08-26 | Z.ai reports DeepSWE v1.1 63.4 and AutomationBench 48.8. Multimodal low-cost tier. Ox Alpha was a preview alias. FlashX is separately priced. Public figures are not a low-effort Go calibration. [Public source](https://docs.z.ai/guides/llm/glm-5.3-flash). | $0.15 / $0.03 / $0.50 upstream [Price reference](https://docs.z.ai/guides/overview/pricing) |
| `opencode-go/minimax-m3` | MiniMax | opencode / opencode-go | 2026-06-01 | MiniMax reports SWE-Bench Pro 59.0%, Terminal-Bench 2.1 66.0%, and 1M context. Multimodal coding. Vendor harness and older recipe limit comparison. M3.1 Flash and M4 are different models. [Public source](https://www.minimax.io/blog/minimax-m3). | $0.30 / $0.06 / $1.20 upstream promotional standard tier [Price reference](https://platform.minimax.io/docs/guides/pricing-paygo) |

Hydrogen maps to `gemini-4-hydrogen-low` for routing. The registry’s `gemini-4-neon-low` fallback is a separate model. Carbon is the registered Argon successor. Base Claude and Antigravity suffixes share research but have separate registry rows and usage cohorts. Kimi Highspeed, DeepSeek dated snapshots and GLM FlashX should stay separate when evaluating route evidence. Published context is 1M for the three Claude 5.5 models, 1.05M for the three GPT models, and up to 1M for the three Gemini models on their public endpoints. The five Go makers’ model cards or pricing docs also list approximately 1M for the corresponding upstream model. Exact runner limits can differ by endpoint, tier and snapshot. [Claude model overview](https://platform.claude.com/docs/en/models/overview).

## Web prior scoring

Score = round(50 + 20 × confidence multiplier × (weighted mean − 2)). Four ordinal inputs run from 0 to 4: code/terminal execution (C), multi-step reasoning and work products (P), visual understanding (V), and relative public cost/latency for bounded work (E). 0 indicates direct contrary evidence, 1 weak evidence, 2 mixed or missing evidence, 3 positive evidence, and 4 multiple strong signals or an explicit low-cost/latency tier corroborated by pricing. Labels are judgments within the cited evaluation conditions. Coding points come from named coding results, planning points from workplace/agent proxies and documented intended uses, vision points from public modality and image-work evidence, and efficiency points from vendor product positioning and list rates. A 4 in vision reflects particularly strong multimodal evidence. No image-generation or edit-fidelity credit is implied.

Confidence pulls weaker proxies toward 50. Review is discounted because coding completion does not measure defect recall or false positives. UX Review uses visual comprehension and reasoning as indirect evidence. Art Director and Art Painter use especially weak image-understanding proxies. The same model-level score applies across qualifying stake/effort variants because the contract has no effort axis. Public harnesses, benchmark versions, safeguards and inference budgets vary. No cross-version percentage subtraction or tier inference is used. Close scores leave substantial uncertainty.

| Role | C % | P % | V % | E % | Confidence |
| --- | --- | --- | --- | --- | --- |
| lead | 15 | 70 | 5 | 10 | 0.8 |
| brainstorm | 5 | 75 | 15 | 5 | 0.75 |
| planner | 30 | 60 | 0 | 10 | 0.8 |
| implement | 75 | 15 | 0 | 10 | 1 |
| work-order | 55 | 35 | 0 | 10 | 0.8 |
| review | 65 | 30 | 0 | 5 | 0.6 |
| ux-review | 5 | 30 | 60 | 5 | 0.6 |
| pre-check | 35 | 20 | 0 | 45 | 0.85 |
| art-director | 0 | 40 | 55 | 5 | 0.45 |
| art-painter | 0 | 10 | 80 | 10 | 0.25 |

| Model | C | P | V | E |
| --- | --- | --- | --- | --- |
| `claude-opus-5-5` | 4 | 4 | 3 | 2 |
| `claude-sonnet-5-5` | 4 | 3 | 3 | 3 |
| `claude-haiku-5-5` | 2 | 2 | 2 | 4 |
| `gpt-5.4` | 3 | 3 | 2 | 2 |
| `gpt-6.2-sol` | 3 | 3 | 2 | 3 |
| `gpt-6.3-astra` | 4 | 4 | 3 | 2 |
| `gemini-4-neon` | 4 | 4 | 4 | 2 |
| `gemini-4-carbon` | 3 | 3 | 3 | 2 |
| `gemini-4-hydrogen` | 3 | 3 | 3 | 3 |
| `claude-opus-5-5-high` | 4 | 4 | 3 | 2 |
| `claude-sonnet-5-5-medium` | 4 | 3 | 3 | 3 |
| `opencode-go/deepseek-v4.1-flash` | 3 | 2 | 2 | 4 |
| `opencode-go/kimi-k3.1-pro` | 4 | 3 | 3 | 2 |
| `opencode-go/glm-5.3` | 3 | 3 | 2 | 2 |
| `opencode-go/glm-5.3-flash` | 3 | 2 | 3 | 4 |
| `opencode-go/minimax-m3` | 3 | 3 | 3 | 3 |

Web `asOf` uses the dated evidence in the public table. Access on December 16 does not refresh older evidence. Measured `asOf` uses the export day (2026-12-16). For example, Hydrogen Pre-check = round(50 + 20 × 0.85 × (3 − 2)) = 67. The score table retains genuine stale warnings. GPT-5.4 is listed in the evidence and rubric for context only.

## Implement routing preview

Scratch only, at the export timestamp. Build the native registry tables for each score snapshot, expand each pool's rungs with `roleRungs` (which uses `rungFit`, top stake preference and `compareRoleRank`), and sort the chosen pool heads with `rankRoleWalk` and native cost tie-breaks. The run uses built-in rungs, the default role chain and hosted pool insertion, all candidates available and no quota, writer, modality or custom-order constraints. Parentheses show the Implement score and an em dash indicates an unscored rung. These are default score-ranked walks, subject to runtime eligibility and spill filters.

| Stakes / tier | Registry before | 7735c8c9 before calibration | Web-only reference | Revised proposal |
| --- | --- | --- | --- | --- |
| tierA-security/top | gpt-6.3-astra (85) → claude-opus-5-5-high (80) → claude-opus-5-5 (80) → gemini-4-neon (65) | gpt-6.3-astra (86) → claude-opus-5-5-high (86) → gemini-4-neon (83) → claude-opus-5-5 (67) | gemini-4-neon (86) → gpt-6.3-astra (86) → claude-opus-5-5-high (86) → claude-opus-5-5 (86) | gemini-4-neon (87) → gpt-6.3-astra (86) → claude-opus-5-5-high (86) → claude-opus-5-5 (86) |
| tierA-invariant/top | gpt-6.3-astra (85) → claude-opus-5-5-high (80) → claude-opus-5-5 (80) → gemini-4-neon (65) | gpt-6.3-astra (86) → claude-opus-5-5-high (86) → gemini-4-neon (83) → claude-opus-5-5 (67) | gemini-4-neon (86) → gpt-6.3-astra (86) → claude-opus-5-5-high (86) → claude-opus-5-5 (86) | gemini-4-neon (87) → gpt-6.3-astra (86) → claude-opus-5-5-high (86) → claude-opus-5-5 (86) |
| normal/mid | gpt-6.2-sol (85) → opencode-go/minimax-m3 (75) → claude-sonnet-5-5-medium (70) → claude-sonnet-5-5 (70) → gemini-4-neon (65) | claude-sonnet-5-5-medium (85) → opencode-go/kimi-k3.1-pro (83) → gemini-4-neon (83) → gpt-6.2-sol (70) → claude-sonnet-5-5 (68) | gemini-4-neon (86) → claude-sonnet-5-5-medium (85) → claude-sonnet-5-5 (85) → opencode-go/kimi-k3.1-pro (83) → gpt-6.2-sol (70) | gemini-4-neon (87) → claude-sonnet-5-5-medium (85) → opencode-go/kimi-k3.1-pro (83) → claude-sonnet-5-5 (82) → gpt-6.2-sol (70) |
| mechanical/cheap | opencode-go/deepseek-v4.1-flash (75) → gemini-4-hydrogen (65) → claude-haiku-5-5 (60) | claude-haiku-5-5 (82) → gemini-4-hydrogen (70) → opencode-go/deepseek-v4.1-flash (69) | gemini-4-hydrogen (70) → opencode-go/deepseek-v4.1-flash (69) → claude-haiku-5-5 (54) | gemini-4-hydrogen (70) → opencode-go/deepseek-v4.1-flash (69) → claude-haiku-5-5 (54) |

The full eligible alternatives below show which model can represent each pool. Registry, reviewed proposal, web-only and revised snapshots use identical eligibility. The table combines both Tier A stakes when their orders match.

| Stakes / tier | Pool | Registry before | 7735c8c9 before calibration | Web-only reference | Revised proposal |
| --- | --- | --- | --- | --- | --- |
| Tier A/top | `agy-claude` | claude-opus-5-5-high (80) | claude-opus-5-5-high (86) | claude-opus-5-5-high (86) | claude-opus-5-5-high (86) |
| Tier A/top | `antigravity-cli` | gemini-4-neon (65) | gemini-4-neon (83) | gemini-4-neon (86) | gemini-4-neon (87) |
| Tier A/top | `claude` | claude-opus-5-5 (80) | claude-opus-5-5 (67) | claude-opus-5-5 (86) | claude-opus-5-5 (86) |
| Tier A/top | `codex` | gpt-6.3-astra (85) | gpt-6.3-astra (86) | gpt-6.3-astra (86) | gpt-6.3-astra (86) |
| normal/mid | `agy-claude` | claude-sonnet-5-5-medium (70) | claude-sonnet-5-5-medium (85) | claude-sonnet-5-5-medium (85) | claude-sonnet-5-5-medium (85) |
| normal/mid | `antigravity-cli` | gemini-4-neon (65) | gemini-4-neon (83) | gemini-4-neon (86) | gemini-4-neon (87) |
| normal/mid | `claude` | claude-sonnet-5-5 (70) | claude-sonnet-5-5 (68) | claude-sonnet-5-5 (85) | claude-sonnet-5-5 (82) |
| normal/mid | `codex` | gpt-6.2-sol (85) | gpt-6.2-sol (70) | gpt-6.2-sol (70) | gpt-6.2-sol (70) |
| normal/mid | `opencode-go` | opencode-go/minimax-m3 (75) → opencode-go/kimi-k3.1-pro (75) → opencode-go/glm-5.3 (60) | opencode-go/kimi-k3.1-pro (83) → opencode-go/minimax-m3 (70) → opencode-go/glm-5.3 (68) | opencode-go/kimi-k3.1-pro (83) → opencode-go/minimax-m3 (70) → opencode-go/glm-5.3 (68) | opencode-go/kimi-k3.1-pro (83) → opencode-go/minimax-m3 (70) → opencode-go/glm-5.3 (68) |
| mechanical/cheap | `antigravity-cli` | gemini-4-hydrogen (65) | gemini-4-hydrogen (70) | gemini-4-hydrogen (70) | gemini-4-hydrogen (70) |
| mechanical/cheap | `claude` | claude-haiku-5-5 (60) | claude-haiku-5-5 (82) | claude-haiku-5-5 (54) | claude-haiku-5-5 (54) |
| mechanical/cheap | `opencode-go` | opencode-go/deepseek-v4.1-flash (75) → opencode-go/glm-5.3-flash (55) | opencode-go/deepseek-v4.1-flash (69) → opencode-go/glm-5.3-flash (69) | opencode-go/deepseek-v4.1-flash (69) → opencode-go/glm-5.3-flash (69) | opencode-go/deepseek-v4.1-flash (69) → opencode-go/glm-5.3-flash (69) |

Claude same-lineage routes have separate scores and share upstream public evidence. Top Opus direct and hosted are 86 and 86. Mid Sonnet direct and hosted are 82 and 85. Hosted pricing and outcome coverage are insufficient for their own measured adjustment. Carbon has a supported Implement role and a calibrated score, but its standalone normal fit has no built-in mid ladder slot, so it has no position in these automatic walks.

## Proposed roleScores

Each `scoreSource` cites the exact model's public evidence or calibration row. Measured models also link to their public evidence for the baseline prior and to the audit tables above for the stakes mix. Evidence dates remain specific to each role and basis.

| model | role | score | basis | n | asOf |
| --- | --- | --- | --- | --- | --- |
| `claude-opus-5-5` | `lead` | 78 | web | 0 | 2026-09-22 |
| `claude-opus-5-5` | `brainstorm` | 76 | web | 0 | 2026-09-22 |
| `claude-opus-5-5` | `planner` | 79 | web | 0 | 2026-09-22 |
| `claude-opus-5-5` | `implement` | 86 | web | 0 | 2026-09-22 |
| `claude-opus-5-5` | `work-order` | 79 | web | 0 | 2026-09-22 |
| `claude-opus-5-5` | `review` | 73 | web | 0 | 2026-09-22 |
| `claude-opus-5-5` | `ux-review` | 66 | web | 0 | 2026-09-22 |
| `claude-opus-5-5` | `pre-check` | 69 | web | 0 | 2026-09-22 |
| `claude-opus-5-5` | `art-director` | 62 | web | 0 | 2026-09-22 |
| `claude-opus-5-5` | `art-painter` | 55 | web | 0 | 2026-09-22 |
| `claude-sonnet-5-5` | `lead` | 68 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5` | `brainstorm` | 66 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5` | `planner` | 71 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5` | `implement` | 82 | measured | 277 | 2026-12-16 |
| `claude-sonnet-5-5` | `work-order` | 75 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5` | `review` | 70 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5` | `ux-review` | 63 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5` | `pre-check` | 73 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5` | `art-director` | 59 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5` | `art-painter` | 55 | web | 0 | 2026-09-28 |
| `claude-haiku-5-5` | `lead` | 53 | web | 0 | 2026-10-07 |
| `claude-haiku-5-5` | `brainstorm` | 52 | web | 0 | 2026-10-07 |
| `claude-haiku-5-5` | `planner` | 53 | web | 0 | 2026-10-07 |
| `claude-haiku-5-5` | `implement` | 54 | web | 0 | 2026-10-07 |
| `claude-haiku-5-5` | `work-order` | 53 | web | 0 | 2026-10-07 |
| `claude-haiku-5-5` | `review` | 51 | web | 0 | 2026-10-07 |
| `claude-haiku-5-5` | `ux-review` | 51 | web | 0 | 2026-10-07 |
| `claude-haiku-5-5` | `pre-check` | 65 | web | 0 | 2026-10-07 |
| `claude-haiku-5-5` | `art-director` | 51 | web | 0 | 2026-10-07 |
| `claude-haiku-5-5` | `art-painter` | 51 | web | 0 | 2026-10-07 |
| `gpt-6.2-sol` | `lead` | 65 | web | 0 | 2026-12-14 |
| `gpt-6.2-sol` | `brainstorm` | 63 | web | 0 | 2026-12-14 |
| `gpt-6.2-sol` | `planner` | 66 | web | 0 | 2026-12-14 |
| `gpt-6.2-sol` | `implement` | 70 | web | 0 | 2026-12-14 |
| `gpt-6.2-sol` | `work-order` | 66 | web | 0 | 2026-12-14 |
| `gpt-6.2-sol` | `review` | 62 | web | 0 | 2026-12-14 |
| `gpt-6.2-sol` | `ux-review` | 55 | web | 0 | 2026-12-14 |
| `gpt-6.2-sol` | `pre-check` | 67 | web | 0 | 2026-12-14 |
| `gpt-6.2-sol` | `art-director` | 54 | web | 0 | 2026-12-14 |
| `gpt-6.2-sol` | `art-painter` | 51 | web | 0 | 2026-12-14 |
| `gpt-6.3-astra` | `lead` | 78 | web | 0 | 2026-12-11 |
| `gpt-6.3-astra` | `brainstorm` | 76 | web | 0 | 2026-12-11 |
| `gpt-6.3-astra` | `implement` | 86 | web | 0 | 2026-12-11 |
| `gpt-6.3-astra` | `review` | 73 | web | 0 | 2026-12-11 |
| `gemini-4-neon` | `lead` | 79 | web | 0 | 2026-11-18 |
| `gemini-4-neon` | `brainstorm` | 79 | web | 0 | 2026-11-18 |
| `gemini-4-neon` | `planner` | 79 | web | 0 | 2026-11-18 |
| `gemini-4-neon` | `implement` | 87 | measured | 64 | 2026-12-16 |
| `gemini-4-neon` | `work-order` | 79 | web | 0 | 2026-11-18 |
| `gemini-4-neon` | `review` | 73 | web | 0 | 2026-11-18 |
| `gemini-4-neon` | `ux-review` | 73 | web | 0 | 2026-11-18 |
| `gemini-4-neon` | `pre-check` | 69 | web | 0 | 2026-11-18 |
| `gemini-4-neon` | `art-director` | 67 | web | 0 | 2026-11-18 |
| `gemini-4-neon` | `art-painter` | 59 | web | 0 | 2026-11-18 |
| `gemini-4-carbon` | `implement` | 69 | measured | 40 | 2026-12-16 |
| `gemini-4-hydrogen` | `lead` | 66 | web | 0 | 2026-11-12 |
| `gemini-4-hydrogen` | `brainstorm` | 65 | web | 0 | 2026-11-12 |
| `gemini-4-hydrogen` | `planner` | 66 | web | 0 | 2026-11-12 |
| `gemini-4-hydrogen` | `implement` | 70 | web | 0 | 2026-11-12 |
| `gemini-4-hydrogen` | `work-order` | 66 | web | 0 | 2026-11-12 |
| `gemini-4-hydrogen` | `review` | 62 | web | 0 | 2026-11-12 |
| `gemini-4-hydrogen` | `ux-review` | 62 | web | 0 | 2026-11-12 |
| `gemini-4-hydrogen` | `pre-check` | 67 | web | 0 | 2026-11-12 |
| `gemini-4-hydrogen` | `art-director` | 59 | web | 0 | 2026-11-12 |
| `gemini-4-hydrogen` | `art-painter` | 55 | web | 0 | 2026-11-12 |
| `claude-opus-5-5-high` | `lead` | 78 | web | 0 | 2026-09-22 |
| `claude-opus-5-5-high` | `brainstorm` | 76 | web | 0 | 2026-09-22 |
| `claude-opus-5-5-high` | `planner` | 79 | web | 0 | 2026-09-22 |
| `claude-opus-5-5-high` | `implement` | 86 | web | 0 | 2026-09-22 |
| `claude-opus-5-5-high` | `work-order` | 79 | web | 0 | 2026-09-22 |
| `claude-opus-5-5-high` | `review` | 73 | web | 0 | 2026-09-22 |
| `claude-opus-5-5-high` | `ux-review` | 66 | web | 0 | 2026-09-22 |
| `claude-opus-5-5-high` | `pre-check` | 69 | web | 0 | 2026-09-22 |
| `claude-opus-5-5-high` | `art-director` | 62 | web | 0 | 2026-09-22 |
| `claude-opus-5-5-high` | `art-painter` | 55 | web | 0 | 2026-09-22 |
| `claude-sonnet-5-5-medium` | `lead` | 68 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5-medium` | `brainstorm` | 66 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5-medium` | `planner` | 71 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5-medium` | `implement` | 85 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5-medium` | `work-order` | 75 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5-medium` | `review` | 70 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5-medium` | `ux-review` | 63 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5-medium` | `pre-check` | 73 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5-medium` | `art-director` | 59 | web | 0 | 2026-09-28 |
| `claude-sonnet-5-5-medium` | `art-painter` | 55 | web | 0 | 2026-09-28 |
| `opencode-go/deepseek-v4.1-flash` | `implement` | 69 | web | 0 | 2026-12-14 |
| `opencode-go/deepseek-v4.1-flash` | `work-order` | 62 | web | 0 | 2026-12-14 |
| `opencode-go/deepseek-v4.1-flash` | `pre-check` | 71 | web | 0 | 2026-12-14 |
| `opencode-go/kimi-k3.1-pro` | `implement` | 83 | web | 0 | 2026-10-23 |
| `opencode-go/kimi-k3.1-pro` | `review` | 69 | web | 0 | 2026-10-23 |
| `opencode-go/kimi-k3.1-pro` | `pre-check` | 65 | web | 0 | 2026-10-23 |
| `opencode-go/glm-5.3` | `implement` | 68 | web | 0 | 2026-08-14 |
| `opencode-go/glm-5.3` | `pre-check` | 59 | web | 0 | 2026-08-14 |
| `opencode-go/glm-5.3-flash` | `implement` | 69 | web | 0 | 2026-08-26 |
| `opencode-go/glm-5.3-flash` | `pre-check` | 71 | web | 0 | 2026-08-26 |
| `opencode-go/minimax-m3` | `implement` | 70 | web | 0 | 2026-06-01 |
| `opencode-go/minimax-m3` | `review` | 62 | web | 0 | 2026-06-01 |

| model | scoreSource | Supporting evidence for the other basis |
| --- | --- | --- |
| `claude-opus-5-5` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L82` | — |
| `claude-sonnet-5-5` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L22` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L83` |
| `claude-haiku-5-5` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L84` | — |
| `gpt-6.2-sol` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L86` | — |
| `gpt-6.3-astra` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L87` | — |
| `gemini-4-neon` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L21` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L88` |
| `gemini-4-carbon` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L23` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L89` |
| `gemini-4-hydrogen` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L90` | — |
| `claude-opus-5-5-high` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L91` | — |
| `claude-sonnet-5-5-medium` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L92` | — |
| `opencode-go/deepseek-v4.1-flash` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L93` | — |
| `opencode-go/kimi-k3.1-pro` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L94` | — |
| `opencode-go/glm-5.3` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L95` | — |
| `opencode-go/glm-5.3-flash` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L96` | — |
| `opencode-go/minimax-m3` | `docs/lanes/usage/MODEL_RESEARCH_1216.md#L97` | — |

## Scratch validation

Only the report is versioned. Managed scratch contains the census replay, stakes replay, calibration and chain reproduction, and the validator. The proposal goes through exact-tip Review before any application.

The scratch registry validator found zero total, score and scoreSource errors across 97 supported pairs. The evidence check resolved 15 primary anchors and three public-prior cross-references. All 68 validator warnings are stale web evidence dates. The two additional warnings reflect the restored Opus and Haiku web dates for Implement.
