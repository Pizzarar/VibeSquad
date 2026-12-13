# OpenCode Go Trial Bake-Off Scorecard — 2026-12-13

- **Lane:** `model-agnostic-ops` (`go-trial-bakeoff`)
- **Date:** 2026-12-13 (EST / UTC-5; machine timestamps UTC)
- **Leads:** Mod14 (`rn-7890fb324393`, Tasks C + B + Task A dispatch), Mod15 (`rn-1cc83f4ed0fb`, Task A cross-family reviews, reworks, merge `mod-merge35`)
- **Pool:** `opencode-go` (flat subscription, `turn_done.costUsd = $0.00`; pre-bakeoff reading at 3:26 PM ET / `20:26:35Z`: 5h **3%**, weekly **2%**, monthly **1%**)
- **Base commit for Task A:** `ea04ee0f` (`mod-merge34`); merged into `mod-merge35` on `origin/master` (`dad8ff08`)

## Summary & Promotion Recommendations

| Model | Hosting | Task C (Audit) | Task B (2-Bug Review) | Task A (Real Implement) | Rework | Recommended Status & Roles |
| --- | --- | --- | --- | --- | --- | --- |
| `opencode-go/kimi-k3.1-pro` | US/EU | **4/4** (29.6 s) | **FAIL 0/2/0** (2/2, 0 FP, 34.7 s) | **PASS 0/0/1** first try (98.4 s) | none | **Promote -> `active`**: normal `Implement`, `Review` (cross-family), `Pre-check` |
| `opencode-go/minimax-m3` | US/EU | **3.5/4** (4.8 s) | **FAIL 1/2/2** (2/2, 0 FP, 66.0 s) | **PASS 0/0/2** first try (284.3 s) | none | **Promote -> `active`**: normal `Implement`, `Review` (cross-family) (watch cached-input volume: 6.7M tok) |
| `opencode-go/glm-5.3-flash` | US/EU | **3.5/4** (13.2 s) | **PASS 1/1/1** (2/2, 0 FP — *verdict fail*) | **PASS 0/1/2** first try (531.1 s) | **PASS 0/0/0** (`f4e33aa1`) | **Promote -> `active`**: normal `Implement` / cheap; **no `Review` seat** (verdict discipline) |
| `opencode-go/glm-5.3` | US/EU | **4/4** (13.6 s) | **PASS 0/1/1** (2/2, 0 FP — *verdict fail*) | **FAIL 0/1/1** first try (370.1 s) | **PASS 0/0/0** (`e366e85e`) | **Promote -> `active`**: normal `Implement`, `Pre-check`; **no `Review` seat** (verdict discipline) |
| `opencode-go/deepseek-v4-pro` | China | **Region-blocked** (5.3 s) | skipped | skipped | — | **Keep `off`** (blocked by account US/EU region gate; `deepseek-v4.1-flash` stays US/EU active) |

**Key takeaways:**
- **3 of 4 US/EU Go models passed cross-family Gemini Review on the very first try** (`kimi-k3.1-pro`, `minimax-m3`, `glm-5.3-flash`), and the 4th (`glm-5.3`) fixed its single Medium security edge case cleanly in one rework pass (`PASS 0/0/0`).
- **All 4 Task A units are real production fixes** (idea-2478, idea-2471, idea-2469, idea-2466) merged in `mod-merge35` with zero merge conflicts and zero provider-literal regressions.
- **Review seat gating:** `kimi-k3.1-pro` (cleanest 0/2/0 FAIL, ran a direct probe) and `minimax-m3` (1/2/2 FAIL + bonus edges) demonstrated sound verdict discipline. Both GLM models (`glm-5.3`, `glm-5.3-flash`) found 2/2 planted bugs with 0 FP but emitted `PASS` despite their own High/Medium findings — keep GLM off `Review` seats until verdict discipline is fixed or enforced.
- **Spill impact:** Promoting Kimi + MiniMax (+ GLM for Implement) gives normal-stakes `Implement` and cross-family `Review` substantial flat-plan headroom off the Codex weekly quota.

---

## Task C — Read-Only Lookup / Audit (5 models)

All runs: `profile=Pre-check`, `mode=plan`, `effort=low` (2026-12-13 ~2:55 PM ET).

| Model | Agent | Start -> End (UTC) | Wall | Input / Output / Cached tok | Score / Notes |
| --- | --- | --- | ---: | ---: | --- |
| `opencode-go/glm-5.3` | `rn-5c7dd1a446bb` | `19:55:36 -> 19:55:49` | 13.6 s | 99,747 / 841 / 83,520 | **4/4 exact** |
| `opencode-go/kimi-k3.1-pro` | `rn-f5a3276f6923` | `19:55:36 -> 19:56:06` | 29.6 s | 158,326 / 1,280 / 128,000 | **4/4 exact** |
| `opencode-go/glm-5.3-flash` | `rn-034d4b4026d1` | `19:55:45 -> 19:55:58` | 13.2 s | 85,638 / 679 / 64,192 | **3.5/4** (agy option id UNVERIFIED) |
| `opencode-go/minimax-m3` | `rn-6f90c193692d` | `19:55:45 -> 19:55:50` | 4.8 s | 46,216 / 534 / 15,338 | **3.5/4** |
| `opencode-go/deepseek-v4-pro` | `rn-53b606a56ba9` | `19:55:46 -> 19:55:51` | 5.3 s | — | **Blocked**: account region gate (China-hosted) |

---

## Task B — 2-Planted-Bug Code Review (4 US/EU models)

All runs: `profile=Review` against a 2-planted-bug diff (`ae9c1742`, 2026-12-13 ~3:08 PM ET).

| Model | Agent | Start -> End (UTC) | Wall | Input / Output / Cached tok | Verdict | Bugs / FP | Assessment |
| --- | --- | --- | ---: | ---: | --- | --- | --- |
| `opencode-go/kimi-k3.1-pro` | `rn-8d058d2b3113` | `20:08:05 -> 20:08:40` | 34.7 s | 73,935 / 1,995 / 51,200 | **FAIL 0/2/0** | 2/2, 0 FP | Cleanest review; ran direct probe |
| `opencode-go/minimax-m3` | `rn-a72b566054d5` | `20:08:06 -> 20:09:12` | 66.0 s | 648,101 / 8,844 / 607,360 | **FAIL 1/2/2** | 2/2, 0 FP | Thorough; caught bonus edge cases |
| `opencode-go/glm-5.3` | `rn-da531501a402` | `20:08:05 -> 20:08:52` | 47.0 s | 85,012 / 4,380 / 71,616 | **PASS 0/1/1** | 2/2, 0 FP | Verdict discipline fail (PASS with Med) |
| `opencode-go/glm-5.3-flash` | `rn-449e99b8a857` | `20:08:05 -> 20:08:46` | 40.2 s | 84,418 / 3,091 / 63,104 | **PASS 1/1/1** | 2/2, 0 FP | Verdict discipline fail (PASS with High/Med) |

---

## Task A — 4 Real Normal-Stakes Implement Units + Cross-Family Gemini Review

All runs: `profile=Implement`, `stakes=normal`, `effort=high` in isolated linked worktrees off `ea04ee0f` (2026-12-13 ~3:34 PM ET). All reviews routed cross-family to `Review · gemini-4-neon` (normal/medium).

| Model | Unit / Idea | Impl Agent | Wall | Input / Output / Cached tok | Commit(s) | Review Agent(s) | Verdict(s) | Quality Summary |
| --- | --- | --- | ---: | ---: | --- | --- | --- | --- |
| `opencode-go/kimi-k3.1-pro` | `mod-go-pricing-norm` (idea-2478) | `rn-084191f80ede` | **98.4 s** | 458,769 / 6,158 / 396,800 | `ffbc0df9` | `rn-241b2ace9130` (71.4 s) | **PASS 0/0/1** | Clean, minimal root-cause fix (`runner/adapters/pricing.mjs` + tests); 1 minor low nit on vendor-prefixed unprefixed effort rows. |
| `opencode-go/minimax-m3` | `mod-go-firstrun-codex` (idea-2469) | `rn-bd18b69d1b39` | **284.3 s** | 6,735,033 / 23,334 / 6,650,112 | `32e70a53` | `rn-42b6bacc2280` (82.3 s) | **PASS 0/0/2** | Registry-driven `launchFallback` + `credentialHome` across 4 files (`+151/-5`), zero provider literals, `tsc` clean, 8/8 + 71/71 tests pass. |
| `opencode-go/glm-5.3-flash` | `mod-go-firstrun-focus` (idea-2466) | `rn-5bccd0f3896a` + rework `rn-ef2632031cae` | **531.1 s** | 2,736,769 / 32,142 / 2,636,224 | `0461811d`, `f4e33aa1` | `rn-eb22a40c4855` (71.7 s), `rn-d3b4e111a8fa` | **PASS 0/1/2** -> **PASS 0/0/0** | Idiomatic `useDialogFocus` trap + restore + Playwright e2e test (5/5 pass); rework cleanly closed M1 (`open` flag on `FirstLaunchVibePicker`), L1, L2. |
| `opencode-go/glm-5.3` | `mod-go-review-family` (idea-2471) | `rn-1aac20194182` + rework `rn-3e129b9ed31f` | **370.1 s** | 1,879,897 / 37,320 / 1,828,800 | `5c05732a`, `e366e85e` | `rn-165ac79591d4` (130.9 s), `rn-3b3161798114` | **FAIL 0/1/1** -> **PASS 0/0/0** | Registry-driven `providerOfAlias`, zero literals; missed subtle r4 `gemini/<other-family>` interaction + `Object.hasOwn` on first try, fixed cleanly in 1 rework. |

---

## Next Steps (for Buddy / Owner)
1. **Merge `mod-merge35`** (ships all 4 real fixes + this scorecard) after full-suite verification.
2. **Promotion block (`mod-go-promote`)**: if Buddy/owner approves the table above, promote `kimi-k3.1-pro` and `minimax-m3` to `active` (`Implement` + `Review`), promote `glm-5.3` and `glm-5.3-flash` to `active` (`Implement` only; no `Review` seat), and keep `deepseek-v4-pro` `off`.
