# Model research · 2026-12-22 · `gemini-helium-high` (default Gemini mid Implement builder)

Owner decision (2026-12-22 ET): Gemini Helium is the main builder. Route `implement` at `stakes=normal` on `antigravity-cli` to `gemini-helium-high` (`high` thinking), with `gemini-4-hydrogen-medium` as the next Gemini fallback. Cheap/mechanical (`gemini-helium-medium`), Pre-check (`gemini-4-hydrogen-low`), Lead, Brainstorm, Planner, Review, UX Review, Tier A Implement (`gemini-4-neon`), provider order, caps, and the Claude, Codex and Go rungs stay unchanged.

## Live VS stats

VS has only one build sample so far (`n=1`, below the `n>=20` threshold required for `basis=measured`): Helium medium against Hydrogen medium on the same block, both passed their own tests, `$0.91` against `$0.72`, `4.7` against `4.6` minutes. No measured score is recorded for `gemini-helium-high`; its row stays `basis=web`, `n=0`.

## Public evidence and price reference

| Model | Maker | Provider / pool | Evidence date | Public result, intended use, limits | API price reference |
| --- | --- | --- | --- | --- | --- |
| `gemini-helium-high` | Google | `antigravity-cli` | 2026-12-22 | Owner decision 2026-12-22 ET: main builder for normal Implement. Artificial Analysis 2026-12-18: Helium at `xhigh` and Opus 5.5 at `max` both score 55 on its Intelligence Index, at `$3.80` against `$11.99` per task ([Artificial Analysis](https://artificialanalysis.ai/articles/gemini-helium)). Only one VS build sample so far (Helium medium vs Hydrogen medium on the same block: both passed their own tests, `$0.91` vs `$0.72`, `4.7` vs `4.6` min). | `$1.50 / $0.075 / $7.50` per 1M input / cached read / output (existing `gemini-helium` entry in `runner/adapters/list-prices.mjs`, secondary list-price evidence from `MODEL_RESEARCH_1218B.md`) |

## Web prior scoring

No measured score (`n=0`, `basis=web`). Carries Helium's existing `implement` web prior of `71` from `docs/lanes/usage/MODEL_RESEARCH_1218B.md#L32`, keeping it ahead of `gemini-4-hydrogen-medium` (`70`, `docs/lanes/model-agnostic-ops/ROLE_FIT_MAP.md#L30`) as the Gemini mid Implement fallback.

| model | role | score | basis | n | asOf |
| --- | --- | --- | --- | --- | --- |
| `gemini-helium-high` | `implement` | 71 | web | 0 | 2026-12-22 |

## Price table

No new price row is needed: `listPriceFor("gemini-helium-high")` strips the `-high` effort suffix and matches the existing `gemini-helium` entry (`{ input: 1.5, output: 7.5, cachedRead: 0.075 }`) in `runner/adapters/list-prices.mjs`.
