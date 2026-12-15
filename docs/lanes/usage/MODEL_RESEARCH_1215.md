# MODEL_RESEARCH_1215: ad-hoc model research — OpenCode Go DeepSeek V4.1 Flash Fast (usa-108, idea-2599)

Run date 2026-12-15. Detected 2026-12-15. Author: @usa research worker. Consumer: @mod lead `Mod20` (`rn-2bb538ec2cbd`, resolved via `vs who lead --lane model-agnostic-ops`). **Proposals only.** @mod decides and applies registry or pricing changes through a reviewed row edit. Source: model drift. Companion: [MODEL_RESEARCH_1213B.md](MODEL_RESEARCH_1213B.md).

- **Live stats:** `GET http://127.0.0.1:4180/__vibesquad/providers/usage-export?format=json`, HTTP 200, `exportedAt = 2026-12-15T23:01:31.830Z` (146 `byProfile` rows). Port 8788 refused the connection. The exact variant has zero rows in `byProfile` and `byModel`. The export groups effort variants in `byProfile`, while `byModel` keeps their exact IDs.
- **Measured Go pool burn:** `~/.vibesquad/runner/limits.jsonl` had 205 Go samples, 68 above zero (`2026-12-12T20:43:06.497Z` through `2026-12-15T22:37:54.726Z`). The refreshed export at `2026-12-15T23:02:04.150Z` showed 6% / 25% / 12% used for 5h / weekly / monthly. These are shared pool readings. Per-model measured burn is unavailable.
- **Outside lookups:** `opencode models` (v2.3.2) lists `opencode-go/deepseek-v4.1-flash-fast`, standard Go Flash, and Go V4 Pro. The CLI listing confirms the IDs. The exact Fast row was present in the [official Go model catalog on 2026-12-15](https://opencode.ai/inference/go/v1/models). The [current Go guide](https://opencode.ai/docs/console/go/) had no Fast entry. A [third-party allowance tracker](https://ocgo-pricing.all-the.rest/) reported removal, while the official catalog and local CLI still listed it at lookup. Account-level serving availability and a retirement date remain unverified.

## 1. OpenCode Go allowance model & efficiency mechanics

- **Shared pool formula:** A request consumes its token-price total divided by the model's monthly allowance. The monthly dollar figures represent normalized usage under the subscription. The 5h and weekly windows are 20% and 50% of the monthly allowance, respectively. [OpenCode Go guide](https://opencode.ai/docs/console/go/)
- **Peak multiplier:** Fast, standard Flash and Pro each have a 2× token-price multiplier on weekdays at 01:00–04:00 and 06:00–10:00 UTC (machine schedule). Fast's $20 Go allowance vs standard Flash's $100 makes it 5× as costly in pool share per list-price dollar. With Fast's 2× token rates, the same token mix consumes **10×** the standard Flash Go allowance share, peak or off-peak. The equivalent ratio is 5× on Go Plus and 8.4× on Go Teams. [Official Go model catalog](https://opencode.ai/inference/go/v1/models)
- **Efficiency column:** Modeled at 90% cache-read, 9% uncached input and 1% output, using the off-peak rates. Multiply the resulting pool share by two during the catalog's peak bands. Fast's estimated requests per 5h are unsourced externally.
- **Privacy:** The official Go rows for Fast, standard Flash and Pro all report `training: false` and `zdr: true`. [Official Go model catalog](https://opencode.ai/inference/go/v1/models)

## 2. OpenCode Go catalog (`pool: opencode-go`, `subbed: y`)

| id | maker | intended use · strengths / weaknesses | benchmarks (link, date) | ctx / out | $/MT in / cache / out (source, date) | Go efficiency (limit; est. req/5h; est. %/1M; VS) | verdict |
|---|---|---|---|---|---|---|---|
| `opencode-go/deepseek-v4.1-flash-fast` | DeepSeek, served by OpenCode | Go speed tier for the V4.1 Flash 1214 update. Shares canonical ID `deepseek/deepseek-v4.1-flash-1214` with standard Flash. OpenCode describes the update as improving long-horizon agent tasks, computer use and project building. | Exact-variant latency, throughput and quality benchmarks are unsourced externally (2026-12-15). | 1M / 384K | $0.30 / $0.006 / $1.20, 2× peak ([Go catalog, 12-15](https://opencode.ai/inference/go/v1/models)) | $20 / $80 / $25 Go / Plus / Teams; req/5h unknown; 0.222%/1M; **0 VS runs** | **watch**. Candidate for a manually pinned mechanical Pre-check comparison if Go serving is confirmed. |
| `opencode-go/deepseek-v4.1-flash` | DeepSeek | Standard Flash 1214 serving tier and current cheap baseline. VS restricts this row to text input. | See run #2 §2 for prior Flash benchmark context. | 1M / 384K | $0.15 / $0.003 / $0.60, 2× peak ([Go catalog, 12-15](https://opencode.ai/inference/go/v1/models)) | $100 / $200 / $105; 43,300 req/5h in run #2; 0.0222%/1M; **76 VS runs, 57,045,821 tokens** | **active** for cheap Pre-check, implement and work-order. |
| `opencode-go/deepseek-v4-pro` | DeepSeek | Flagship text coding and reasoning. The VS registry carries the owner-directed China account gate and `off` status. | See run #2 §2 for Pro benchmark context. | 1M / 384K | $0.66 / $0.022 / $1.98, 2× peak ([Go catalog, 12-15](https://opencode.ai/inference/go/v1/models)) | $15 / $60 / $20; 1,040 req/5h in run #2; 0.66%/1M; **1 VS digest run, 0 turns** | **off** under the existing owner decision. |

Fast's exact catalog row advertises text and image input, text output, tool calls, toggleable reasoning with low/high/max effort, structured output and implicit caching. OpenCode recommends its OpenAI-compatible Chat Completions endpoint. The catalog exposes the speed tier by name and supplies no latency SLA or measured speedup. [Official Go model catalog](https://opencode.ai/inference/go/v1/models)

Standard Flash is the comparison candidate for a time-sensitive mechanical Pre-check. If Fast is confirmed to serve on the account, compare matched runs on end-to-end latency, verdict agreement and Go allowance per completed check before considering a `trial` row. Routine mechanical implementation and digests have no measured latency benefit to justify the higher allowance draw.

## 3. Run #1 §5 gaps (Hydrogen Low carry-over)

The carry-over in the main checkout's `docs/brainstorm/usage.md:63` calls for a Hydrogen Low priced-run count and miss rate before removing the Neon Low fallback. `server/provider-registry.mjs:459` maps base ID `gemini-4-hydrogen` to route ID `gemini-4-hydrogen-low`. The export's base-ID aggregate has 19 runs and 16 PASS marks across low and high. Its mechanical reviewer row has 16 runs, 15 PASS marks and $1.16534625. Exact-ID `byModel` shows 17 Low turns and two High turns.

| Cohort | Runs | Priced runs | Observed outcomes |
|---|---:|---:|---|
| Exact `gemini-4-hydrogen-low`, all roles | 17 | **16** | Among priced runs, 15 PASS, 0 explicit FAIL and 1 without a verdict. Missing-PASS rate **1/16 (6.25%)**. Explicit FAIL rate **0/15** among verdict-bearing priced runs. |
| Exact `gemini-4-hydrogen-low`, Pre-check | 1 | **0** | The sole Pre-check had zero recorded cost and no explicit verdict. The priced Pre-check miss/FAIL rate is unavailable. |

The live export counts runs and PASS marks by profile but exposes neither a priced-run count nor explicit FAIL counts. The exact-ID counts above join its totals to the matching runner JSONL records using the latest model ID, positive recorded `turn_done.costUsd`, and output verdicts. Each matching run had one completed turn. The priced miss was an unscored review record. The data leave the Pre-check cohort below the roughly 20 priced runs in the carry-over requirement.

## 4. `pricing.mjs` follow-ups (`runner/adapters/pricing.mjs`, proposals only)

Keep Fast on subscription accounting via `priceRef: "plan"`. The official Go rates and plan limits in §2 provide the cost-equivalent reference for any later bake-off.

## 5. Proposed registry diffs (`server/provider-registry.mjs`; proposals only, never auto-applied)

`watch` records the exact drift ID with an empty `bestRoles` list. The row uses Go's verified cap, peak schedule and privacy flags. The proposed VS modality is text-only, matching the current Flash routing restriction. `retireDate` stays null pending an official date.

```diff
diff --git a/server/provider-registry.mjs b/server/provider-registry.mjs
--- a/server/provider-registry.mjs
+++ b/server/provider-registry.mjs
@@ -516,2 +516,3 @@
       { id: "opencode-go/deepseek-v4.1-flash", goMonthlyCap: 100, peakBands: weekdayPeak, modalities: ["text"], family: "deepseek", pool: OPENCODE_GO_POOL, priceRef: "plan", status: "active", ...GO_PRIVATE, retireDate: null, bestRoles: roles(["pre-check", "cheap", "low"], ["implement", "cheap", "low"], ["work-order", "cheap", "low"]), source: "Routing conference 12-13: Go plan, cheap text only" },
+      goRow("deepseek-v4.1-flash-fast", "deepseek", "watch", { goMonthlyCap: 20, peakBands: weekdayPeak, modalities: ["text"], ...GO_PRIVATE, source: "MODEL_RESEARCH_1215: Go v1/models; speed tier, no VS evidence" }),
       // B6: hosted (mid) Qwen and Llama, unverified live, no spend until the plan's Open item is answered: off. Local Ollama: Qwen trial, Llama off.
```
