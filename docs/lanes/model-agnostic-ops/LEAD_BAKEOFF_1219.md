# L3 Bake-Off Scoring & Routing Efficiency Report (`idea-2906`)

Generated: 2026-12-20T15:30Z (10:30 AM ET)
Scope: Read-only analysis of all 8 bake-off lanes (`bk-a-t1b`, `bk-a-t2`, `bk-b-t1`, `bk-b-t2`, `bk-c-t1`, `bk-c-t2`, `bk-d-t1`, `bk-d-t2`) plus the aborted first `bk-a-t1` attempt.
Data sources:
- `/home/brimblebean/.vibesquad/runner/roster-index.json` + `/home/brimblebean/.vibesquad/runner/agents/rn-*.jsonl` (977 `bk-*` runs, **0 missing transcripts**)
- `/home/brimblebean/.vibesquad/scratch/VibeSquad/mod-bakeoff-1219/` (`READY_PAYLOADS.json`, `runs/*`, `hidden-tests/T2`)
- Cross-check vs Hub44 telemetry:
  - Codex since 12-19 reset: 1.30B total, 71% on `bk-*` (~923M) → **our exact sum: 924.5M (378 runs, 0.16% delta)**
  - Gemini since 12-19 reset: 887M total, 40% on `bk-*` (~355M), top lead ~85M → **our exact sum: 365.2M (7 runs), top lead `bk-c-t1` 86.3M (218 turns)**
  - Claude on `bk-*`: **1,241.4M (592 runs, $392.62 equiv. API cost)**
  - Grand total `bk-*`: **2,531.1M tokens (2.53B), $712.60 equiv. API cost**

---

## 1. Per Team Config (Arms A / B / C / D × T1 / T2)

Hidden-test scoring (`T2`) was executed on **clean temporary copies** under `~/.cache/vs-test-tmp/bakeoff-score/` so the original `runs/` clones remain untouched. Only `B-T2` and `C-T2` had commits ahead of their golden base.

| Lane (Arm · Task) | Lead Model (Turns) | Status | Hidden `score.sh` | Merged Units | Runs (Impl / Rev / PC) | Total Tokens | Lead / Impl / Rev / PC | Est. Cost | Tokens / Unit | Rev / Unit (Units) | Rev P / F / Unp | 1st-Try Rev PASS |
| --- | --- | --- | --- | ---: | --- | ---: | --- | ---: | ---: | ---: | --- | ---: |
| `bk-a-t1` (aborted) | `claude-sonnet-5-5` (1t) | Aborted | n/a | 0 | 2 (1 / 0 / 0) | 1.1M | 0.3 / 0.8 / 0 / 0 | $0.66 | n/a | 0.0 (1u) | 0 / 0 / 0 | 0/0 |
| `bk-a-t1b` (A · T1) | `claude-opus-5-5` (138t) → `gemini-4-neon` (19t) | Stopped (no merge) | n/a | 0 | 153 (101 / 50 / 0) | 433.6M | 71.4 / 211.8 / 150.4 / 0 | $128.56 | n/a | 16.7 (3u) | 0 / 43 / 7 | 0/3 |
| `bk-a-t2` (A · T2) | `claude-opus-5-5` (157t) | Stopped (no merge) | n/a | 0 | 69 (43 / 25 / 0) | 374.1M | 54.2 / 202.0 / 117.9 / 0 | $101.17 | n/a | 25.0 (1u) | 0 / 24 / 1 | 0/1 |
| `bk-b-t1` (B · T1) | `gemini-4-hydrogen-medium` (217t) | Stopped (no merge) | n/a | 0 | 235 (146 / 88 / 0) | 440.6M | 77.0 / 156.2 / 207.4 / 0 | $115.57 | n/a | 29.3 (3u) | 2 / 83 / 3 | 0/3 |
| **`bk-b-t2` (B · T2)** | **`gemini-4-hydrogen-medium` (63t)** | **Completed** | **120 / 130 (92.3%)** | **3** | **43 (22 / 20 / 0)** | **109.4M** | **24.7 / 38.1 / 46.6 / 0** | **$26.40** | **36.5M** | **6.7 (3u)** | **4 / 16 / 0** | **0/3** |
| `bk-c-t1` (C · T1) | `gemini-4-hydrogen-high` (218t) | Stopped (no merge) | n/a | 0 | 164 (84 / 79 / 0) | 449.9M | 86.3 / 183.8 / 179.8 / 0 | $119.05 | n/a | 79.0 (1u) | 0 / 75 / 4 | 0/1 |
| **`bk-c-t2` (C · T2)** | **`gemini-4-hydrogen-high` (100t)** | **Partial (R1+R2)** | **116 / 130 (89.2%)** | **2** | **68 (37 / 30 / 0)** | **176.2M** | **59.4 / 63.4 / 53.5 / 0** | **$50.17** | **88.1M** | **15.0 (2u)** | **2 / 25 / 3** | **0/2** |
| `bk-d-t1` (D · T1) | `gemini-helium-high` (173t) | Stopped (no merge) | n/a | 0 | 181 (71 / 59 / 50) | 380.8M | 77.2 / 176.4 / 122.0 / 5.2 | $118.29 | n/a | 19.7 (3u) | 1 / 58 / 0 | 0/3 |
| `bk-d-t2` (D · T2) | `gemini-helium-high` (79t) | Stopped (no merge) | n/a | 0 | 62 (34 / 27 / 0) | 165.4M | 33.8 / 84.6 / 46.9 / 0 | $52.73 | n/a | 13.5 (2u) | 3 / 24 / 0 | 0/2 |

Key observations:
- **Zero** units passed Tier A Review on round 1 (`0/18` first-try PASS rate across all 8 lanes).
- **Only T2 merged anything** (`bk-b-t2`: 3 units `R1, R2, fix`; `bk-c-t2`: 2 units `R1, R2`). **No T1 lane merged a single unit** despite consuming **1,704.9M tokens** across 733 runs.
- `bk-b-t2` (`gemini-4-hydrogen-medium`) outperformed `bk-c-t2` (`gemini-4-hydrogen-high`) on every axis: **3 vs 2 merged units**, **120/130 vs 116/130 hidden tests**, **2.4× fewer tokens/unit (36.5M vs 88.1M)**, and **$26.40 vs $50.17 total cost**.
- `bk-a-t1b` started on `claude-opus-5-5` (`rn-61fb68f75e4c`, 138 turns, 64.7M tokens) and handed off/failed over to `gemini-4-neon` (`rn-26a29c29108f`, 19 turns, 6.7M tokens).
- `bk-d-t1` was the **only** lane to run `Pre-check` (`claude-haiku-5-5`, 50 runs, 5.2M tokens, $0.26 total).

---

## 2. Review Round Yield Curve & Round Cap

All **378 Review runs** used `codex / gpt-6.2-sol (high)`. Overall verdict split: **12 PASS / 348 FAIL / 18 unparsed** (**3.3% PASS rate** on parsed reviews). Every single PASS had `H = 0`.

Reviews are ordered chronologically per `(lane, unit)` to assign true round numbers (`r1, r2, ...`):

| Round Bucket | Reviews (N) | PASS | FAIL | Unp | FAIL w/ `H≥1` | M/L-only FAIL | `%H≥1` of FAIL | Avg H | Avg M | Avg L | Tokens | % of Rev Tok | Cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `r1` | 19 | 0 | 19 | 0 | 12 | 7 | 63.2% | 1.84 | 3.79 | 1.37 | 30.5M | 3.3% | $9.10 |
| `r2` | 19 | 3 | 16 | 0 | 8 | 8 | 50.0% | 1.37 | 2.79 | 0.84 | 40.0M | 4.3% | $9.64 |
| `r3` | 17 | 0 | 13 | 4 | 7 | 6 | 53.8% | 1.69 | 2.46 | 0.77 | 30.8M | 3.3% | $7.98 |
| `r4–5` | 29 | 1 | 28 | 0 | 14 | 14 | 50.0% | 1.52 | 2.66 | 0.55 | 61.8M | 6.7% | $15.91 |
| **`r1–5` subtotal** | **84** | **4** | **76** | **4** | **41** | **35** | **53.9%** | — | — | — | **163.1M** | **17.6%** | **$42.63** |
| `r6–10` | 58 | 4 | 52 | 2 | 32 | 20 | 61.5% | 1.54 | 1.93 | 0.57 | 134.6M | 14.6% | $33.12 |
| `r11–20` | 85 | 2 | 75 | 8 | 52 | 23 | 69.3% | 1.64 | 1.91 | 0.62 | 257.4M | 27.8% | $58.35 |
| `r21+` | 151 | 2 | 145 | 4 | 133 | 12 | 91.7% | 1.88 | 1.31 | 0.16 | 369.4M | 40.0% | $90.84 |
| **`r6+` subtotal** | **294** | **8** | **272** | **14** | **217** | **55** | **79.8%** | — | — | — | **761.4M** | **82.4%** | **$182.31** |
| **Total** | **378** | **12** | **348** | **18** | **258** | **90** | **74.1%** | — | — | — | **924.5M** | **100.0%** | **$224.92** |

Worst looping units (rounds spent):
- `bk-c-t1 M1`: **79 reviews** (0 PASS, 0 merged)
- `bk-b-t1 M1`: **61 reviews** (1 PASS on r61, 0 merged)
- `bk-d-t1 M1`: **53 reviews** (1 PASS on r53, 0 merged)
- `bk-a-t1b M1`: **31 reviews** (0 PASS, 0 merged)
- `bk-a-t2 R1`: **25 reviews** (0 PASS, 0 merged)

High-severity issue category shift (real bugs vs churn):
- `r1–5` H tags: `validation` (119), `race-state` (3), `ui` (2), `security` (1), `other` (1)
- `r11+` H tags: `validation` (225), `race-state` (139), `security` (50), `other` (1)

**What the curve tells us about the round cap:**
1. **`r6+` consumed 761.4M / 924.5M (82.4%) of ALL Codex Review tokens** (and `r11+` alone consumed **626.8M / 67.8%**).
2. **`r21+` does NOT drop to M/L nitpicks — it spikes to 91.7% `H≥1`**, with `race-state` jumping 46× (3→139) and `security` jumping 50× (1→50). That is classic **patch whack-a-mole** on an oversized Tier A diff: each fix touches shared state and creates or exposes a new edge case.
3. **Recommended cap: hard escalation at `r6`** (matching `usage-reviews.jsonl` `idea-3019`'s instinct). Do **not** auto-PASS at r6 — escalate to split the unit, redesign the invariant, or ask the owner. That preserves Tier A security independence while cutting off the runaway tail that ate **82.4% of Codex Review tokens**.

---

## 3. Model × Role Fit

Note: In this bake-off, `Implement` used **only** `claude-sonnet-5-5` (split by thinking level) and `Review` used **only** `gpt-6.2-sol (high)`. `Pre-check` used **only** `claude-haiku-5-5 (low)`.

| Role | Provider | Model | Thinking | Runs | Turns | Total Tokens | Est. Cost | P / F / Unp | Tokens / PASS | Cost / PASS | Avg Tok / Run |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| Lead | `antigravity-cli` | `gemini-4-hydrogen-medium` | `medium` | 2 | 280 | 101.8M | $15.78 | n/a | n/a | n/a | 50.9M |
| Lead | `antigravity-cli` | `gemini-4-hydrogen-high` | `high` | 2 | 318 | 145.6M | $30.19 | n/a | n/a | n/a | 72.8M |
| Lead | `antigravity-cli` | `gemini-helium-high` | `high` | 2 | 252 | 111.1M | $46.25 | n/a | n/a | n/a | 55.6M |
| Lead | `antigravity-cli` | `gemini-4-neon` | `medium` | 1 | 19 | 6.7M | $2.84 | n/a | n/a | n/a | 6.7M |
| Lead | `claude` | `claude-opus-5-5` | `medium` | 2 | 295 | 118.9M | $50.72 | n/a | n/a | n/a | 59.5M |
| Lead | `claude` | `claude-sonnet-5-5` | `medium` | 1 | 1 | 0.3M | $0.18 | n/a | n/a | n/a | 0.3M |
| Implement | `claude` | `claude-sonnet-5-5` | `low` | 2 | 2 | 0.6M | $0.22 | n/a | n/a | n/a | 0.3M |
| Implement | `claude` | `claude-sonnet-5-5` | `medium` | 379 | 381 | 530.4M | $174.43 | n/a | n/a | n/a | **1.40M** ($0.46) |
| Implement | `claude` | `claude-sonnet-5-5` | `high` | 158 | 162 | 586.0M | $166.80 | n/a | n/a | n/a | **3.71M** ($1.06) |
| **Pre-check** | `claude` | `claude-haiku-5-5` | `low` | 50 | 50 | 5.2M | $0.26 | **32 / 1 / 17** | **0.2M** | **$0.01** | 0.10M ($0.005) |
| **Review** | `codex` | `gpt-6.2-sol` | `high` | 378 | 380 | 924.5M | $224.92 | **12 / 348 / 18** | **77.0M** | **$18.74** | 2.45M ($0.60) |

Key takeaways:
- **Lead**: `gemini-4-hydrogen-medium` was the clear winner (**$0.16/M**, 97% cache hit, delivered 3/3 T2 units with 120/130 hidden tests). `gemini-helium-high` was **2.7× more expensive per token** ($0.42/M) largely due to a lower cache hit rate (**82.8%–83.8%** vs 96.3%–97.7%).
- **Implement**: `claude-sonnet-5-5 (high)` used **2.65× more tokens (3.71M vs 1.40M/run)** and **2.30× higher cost ($1.06 vs $0.46/run)** than `medium` across 158 runs (586.0M tokens, $166.80).
- **Pre-check vs Review**: `claude-haiku-5-5` Pre-check is **~500× cheaper per run** ($0.005 vs $0.60) and **24× fewer tokens per run** (0.10M vs 2.45M) than `gpt-6.2-sol` Review.

---

## 4. Lead Cost & Context Growth

| Lane | Lead Run ID | Model | Turns | Duration | Tokens | Cost | Avg Tok / Turn | Early→Late Ctx (Peak) | Cache % | Revs Managed | Merged |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| `bk-a-t1` | `rn-dd20e41e07b3` | `claude-sonnet-5-5` | 1 | 0.0h | 0.3M | $0.18 | 326k | 43k → 43k (pk 43k) | 90.5% | 0 | 0 |
| `bk-a-t1b` | `rn-61fb68f75e4c` | `claude-opus-5-5` | 138 | 12.0h | 64.7M | $27.61 | 469k | 71k → 133k (pk 155k) | 98.7% | 50 | 0 |
| `bk-a-t1b` | `rn-26a29c29108f` | `gemini-4-neon` | 19 | 2.0h | 6.7M | $2.84 | 353k | 51k → 93k (pk 124k) | 96.3% | 50 | 0 |
| `bk-a-t2` | `rn-498826230850` | `claude-opus-5-5` | 157 | 17.8h | 54.2M | $23.11 | 345k | 75k → 100k (pk 155k) | 98.7% | 25 | 0 |
| `bk-b-t1` | `rn-07fb5baaad00` | `gemini-4-hydrogen-medium` | 217 | 16.8h | 77.0M | $11.98 | 355k | 55k → 76k (pk 186k) | 97.1% | 88 | 0 |
| `bk-b-t2` | `rn-d2d14456a8d5` | `gemini-4-hydrogen-medium` | 63 | 6.4h | 24.7M | $3.80 | 392k | 55k → 156k (pk 187k) | 97.7% | 20 | **3** |
| `bk-c-t1` | `rn-a381192f1f2e` | `gemini-4-hydrogen-high` | 218 | 16.8h | 86.3M | $15.31 | 396k | 131k → 148k (pk 203k) | 97.1% | 79 | 0 |
| `bk-c-t2` | `rn-bef4e0d508dd` | `gemini-4-hydrogen-high` | 100 | 8.1h | 59.4M | $14.88 | 594k | 85k → 104k (pk 239k) | 96.3% | 30 | **2** |
| `bk-d-t1` | `rn-0bbee28f7196` | `gemini-helium-high` | 173 | 12.8h | 77.2M | $32.09 | 447k | 72k → 83k (pk 202k) | 83.8% | 59 | 0 |
| `bk-d-t2` | `rn-695b4e013255` | `gemini-helium-high` | 79 | 7.3h | 33.8M | $14.16 | 428k | 132k → 111k (pk 197k) | 82.8% | 27 | 0 |

Why the 100–218 turn leads burned **54M–86M tokens each**:
- Every lead turn re-reads **345k–594k tokens** (multiple tool calls per turn × 70k–239k context window). Even with 96%–98.7% cache hit rate, running **157–218 turns** managing 25–88 review rounds multiplies that fixed context cost linearly into **54M–86M tokens per lead**.
- The **only** lead that stayed compact and finished all 3 units was `bk-b-t2` (**63 turns, 24.7M tokens, $3.80**).
- `bk-d-t1/t2` (`gemini-helium-high`) suffered a **13–15 point lower cache hit rate** (`82.8%–83.8%`), inflating its dollar cost to **$32.09** on `bk-d-t1` (2.7× `bk-b-t1` at **$11.98** for the exact same 77M tokens).

---

## 5. Final Recommendations (≤3 Concrete Changes)

1. **Enforce a hard `r6` Tier A Review escalation cap** (`stakes-ladder.mjs` / review loop guard).
   - **Evidence**: `r6+` consumed **761.4M / 924.5M (82.4%)** of all Codex Review tokens (`r11+` alone: **626.8M / 67.8%**). At `r21+`, `H≥1` spiked to **91.7%** (patch whack-a-mole: `race-state` 3→139, `security` 1→50) with 0 merges from the top 5 looping units (`bk-c-t1 M1` 79r, `bk-b-t1 M1` 61r, `bk-d-t1 M1` 53r, `bk-a-t1b M1` 31r, `bk-a-t2 R1` 25r).
   - **Action**: At **6 failed Tier A review rounds**, stop spawning fix rounds and escalate to unit split / plan rethink / owner decision. Never auto-PASS (keeps Tier A security independence intact).
   - **Est. saving**: **~627M–761M Codex tokens on a bake-off-sized batch** (**~48%–59% of the 1.30B weekly Codex budget**), plus proportional `Sonnet` and Lead savings.

2. **Standardize Gemini Leads on `gemini-4-hydrogen-medium` and compact/rotate leads at ~80 turns.**
   - **Evidence**: `bk-b-t2` (`hydrogen-medium`, 63t) was the **only** run to merge 3/3 T2 units (120/130 hidden tests, **36.5M tok/unit, $26.40**) — **2.4× cheaper per unit** than `bk-c-t2` (`hydrogen-high`, 100t, 2/3 merged, 116/130, **88.1M tok/unit, $50.17**). `gemini-helium-high` ran **2.7× costlier per token** ($0.42/M vs $0.16/M) due to 83% vs 97% cache hit rate.
   - **Action**: Drop `hydrogen-high` and `helium-high` as default Lead rungs in favor of `hydrogen-medium`, and trigger lead handoff/compaction around **80 turns** (well before the 150–218 turn zone where each lead burns 54M–86M tokens).
   - **Est. saving**: **~175M–265M Gemini tokens (~20%–30% of the 887M weekly Gemini budget)**.

3. **Gate every Tier A `Review` behind `Pre-check` (Haiku) and default `Implement` fix loops to `sonnet-medium`.**
   - **Evidence**: Only `bk-d-t1` ran `Pre-check` (`claude-haiku-5-5`, 50 runs, **5.2M tok / $0.26 = $0.005/run**, **~500× cheaper per run** than Sol at $0.60/run). Meanwhile, `claude-sonnet-5-5 (high)` Implement runs averaged **3.71M tok / $1.06 per run** vs `medium` at **1.40M tok / $0.46 per run** (**2.65× tokens, 2.30× cost** across 158 `high` runs = 586.0M tokens / $166.80).
   - **Action**: Always run `Pre-check` before invoking `gpt-6.2-sol`, and use `sonnet-medium` for standard implement/fix turns (reserving `high` for explicit escalations).
   - **Est. saving**: **~46M–92M Codex tokens (3.5%–7% of weekly Codex budget)** from catching unready diffs early, plus **~200M–350M Claude tokens (~$60–$95 equiv.)** on a bake-off-sized batch.
