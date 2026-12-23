# Model research · 2026-12-22 · `gemini-helium-high` (default Gemini mid Implement builder)

Owner decision (2026-12-22 ET): Gemini Helium is the main builder. Route `implement` at `stakes=normal` on `antigravity-cli` to `gemini-helium-high` (`high` thinking), with `gemini-4-hydrogen-medium` as the next Gemini fallback. Cheap/mechanical (`gemini-helium-medium`), Pre-check (`gemini-4-hydrogen-low`), Lead, Brainstorm, Planner, Review, UX Review, Tier A Implement (`gemini-4-neon`), provider order, caps, and the Claude, Codex and Go rungs stay unchanged.

## Live VS stats

VS has only one build sample so far (`n=1`, below the `n>=20` threshold required for `basis=measured`): Helium medium (`mock-b2d-helium`, commit `3d967c197`, agent `rn-2c53183e6572`) against Hydrogen medium (`mock-b2d-data`, commit `a2ed72aa9`, agent `rn-f0447950b472`) on the same B2d block, both passed their own tests (compared by `rn-be2ffaf3079a`), `$0.91` against `$0.72`, `4.7` against `4.6` minutes. No measured score is recorded for `gemini-helium-high`; its row stays `basis=web`, `n=0`.

## Public evidence and price reference

| Model | Maker | Provider / pool | Evidence date | Public result, intended use, limits | API price reference |
| --- | --- | --- | --- | --- | --- |
| `gemini-helium-high` | Google | `antigravity-cli` | 2026-12-22 | Owner decision 2026-12-22 ET: main builder for normal Implement. Artificial Analysis 2026-12-18: score `55` on its Intelligence Index is for Helium at **`xhigh`**, not the **`high`** effort we run (compared with Opus 5.5 at `max`, also `55`, `$3.80` vs `$11.99` per task; [Artificial Analysis](https://artificialanalysis.ai/articles/gemini-helium)). Only one VS build sample so far (`mock-b2d-helium` `3d967c197` / `rn-2c53183e6572` Helium medium vs `mock-b2d-data` `a2ed72aa9` / `rn-f0447950b472` Hydrogen medium on B2d: both passed their own tests, `$0.91` vs `$0.72`, `4.7` vs `4.6` min). | `$1.50 / $0.075 / $7.50` per 1M input / cached read / output (existing `gemini-helium` entry in `runner/adapters/list-prices.mjs`, secondary list-price evidence from `MODEL_RESEARCH_1218B.md`) |

## Web prior scoring

No measured score (`n=0`, `basis=web`). Carries Helium's existing `implement` web prior of `71` from `docs/lanes/usage/MODEL_RESEARCH_1218B.md#L33`, keeping it ahead of `gemini-4-hydrogen-medium` (`70`, `docs/lanes/model-agnostic-ops/ROLE_FIT_MAP.md#L30`) as the Gemini mid Implement fallback.

| model | role | score | basis | n | asOf |
| --- | --- | --- | --- | --- | --- |
| `gemini-helium-high` | `implement` | 71 | web | 0 | 2026-12-22 |

## Price table

No new price row is needed: `listPriceFor("gemini-helium-high")` strips the `-high` effort suffix and matches the existing `gemini-helium` entry (`{ input: 1.5, output: 7.5, cachedRead: 0.075 }`) in `runner/adapters/list-prices.mjs`.

## Counter-evidence

In-repo Lead bake-off data (`docs/lanes/model-agnostic-ops/LEAD_BAKEOFF_1219.md#L97`, `#L121`) argues against `gemini-helium-high` on cost efficiency: across Lead runs `bk-d-t1` and `bk-d-t2`, `gemini-helium-high` cost **2.7× more per token** (`$0.42/M` vs `$0.16/M` for `gemini-4-hydrogen-medium`), driven largely by a lower cache hit rate (**82.8%–83.8%** vs **96.3%–97.7%**). Both `bk-d-t1` and `bk-d-t2` were stopped with no merge (`0/3` and `0/2` units, `docs/lanes/model-agnostic-ops/LEAD_BAKEOFF_1219.md#L29-L30`). Those were Lead runs, not Implement runs.
