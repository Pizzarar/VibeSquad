# Model research run #5 · 2026-12-18 · `gemini-helium` (antigravity-cli drift)

Inbox idea-2805 + idea-2806 (antigravity-cli now lists `gemini-helium`). Docs-only. Registry diffs below are for @mod to apply; this file does not edit the registry. Format follows MODEL_RESEARCH_1218.md. Outside lookups carried model names only. Web evidence accessed 2026-12-18.

## Live VS stats

Usage export (`/__vibesquad/providers/usage-export?format=json`) returned an empty response from the worker shell (127.0.0.1:4180, no auth), so there is no export timestamp and **no `byProfile` figures**. Fallback scan of `~/.vibesquad/runner/agents/*.jsonl` for runs with `model` = `gemini-helium`: **0 runs** (the string appears only inside this unit's own prompts). n=0, so every score below is `basis=web`.

## Public evidence and price reference

Price order: $ per million input / cache read / output, API list. Secondary reporting only; Google's own changelog and pricing pages were not fetched (see Not done).

| Model | Maker | Provider / pool | Evidence date | Public result, intended use, limits | API price reference |
| --- | --- | --- | --- | --- | --- |
| `gemini-helium` | Google | antigravity-cli (also Gemini API, AI Studio, Antigravity, Vertex for verified enterprise) | 2026-12-18 | Successor to Gemini 4 Hydrogen, GA 2026-12-18, about 5 weeks after Hydrogen. Same price. Google-reported AA Intelligence Index 55 vs Hydrogen 50. Agents' Last Exam v1.1 74.3%. Terminal-Bench 4.1 roughly tied with Hydrogen, Sonnet 5.5 higher at 63.9%. Google claims more than 40% fewer output tokens at default thinking. AA cost per Index task $3.80 vs Opus 5.5 $11.99 (GPT-6.2 Sol 54 at $1.14). 1,048,576 context, 65,536 default max output, text out only. Thinking levels: minimal, low, medium, high (default), xhigh (Hydrogen had no minimal). Positioned as the cheap worker beside Neon/Carbon. Hydrogen: no deprecation date found. [The New Stack](https://thenewstack.io/google-gemini-helium-model/), [OfficeChai](https://officechai.com/ai/gemini-helium-benchmarks/), [OfficeChai AA](https://officechai.com/ai/gemini-helium-matches-claude-opus-5-5-on-artificial-analysis-intelligence-index-at-a-third-of-the-cost-per-task/), [ShiftDelete](https://shiftdelete.net/en/gemini-helium-release-pricing-thinking-levels), [DEV](https://dev.to/projedefteri/gemini-helium-vs-hydrogen-price-speed-free-b7h) | $1.50 / $0.075 / $7.50. Batch/Flex $0.75 / $3.75. Priority $2.70 / $13.50 [ShiftDelete](https://shiftdelete.net/en/gemini-helium-release-pricing-thinking-levels) |

Caveats: the 55 vs 50 scores are Google-reported. An earlier explainer (kie.ai, OrcaRouter 11-19) called Helium an unreleased Flash-Lite-tier codename; that is superseded by the 12-18 launch coverage. Benchmark versions are not comparable across rows (Terminal-Bench 4.1 here vs 4.0 in the 1218 xAI run). Not read from the primary Google page.

## Where helium sits in our ladder (`server/provider-registry.mjs`)

- Route: provider `antigravity-cli`, pool `antigravity-cli`, same as Neon (`:512`), Carbon (`:514`) and Hydrogen (`:521`, `routeId gemini-4-hydrogen-low`, `fallbackId gemini-4-neon-low`, `key GEMINI_CHEAP_MODEL`, `preferredFor ["cheap"]`, `bestRoles` cheap/mechanical, prior 70 implement / 67 pre-check).
- Ladder lines (`:200-203`): `lines [neon, flash, carbon, argon]`, `linePatterns [["flash", /-hydrogen(?:-|$)/]]`, `reviewLines [neon, flash]`. A bare `gemini-helium` id matches the family (`/^gemini(?:$|-)/`, `:198`) but **not** the flash line pattern. Unless @mod widens the pattern (e.g. `/-(?:hydrogen|helium)|^gemini-helium/`), a helium run would fall to no line and could be mis-bucketed in stats and review-line routing. The same applies to `workflow.arms` flash `/flash/` (`:191`) and `implementExperiment.arms.flash` (`:451`).
- Pool and limit: same Gemini plan pool as Neon/Hydrogen, i.e. the antigravity-cli pool tracked by the Gemini 5h window (spec) plus the Gemini weekly view. No separate helium sublimit was found; it was not confirmed whether Antigravity meters helium at a different weight than Hydrogen. The 12-12 postmortem (Pre-check on `neon-low` burning 21% of the weekly pool in under 4h) is the reason the cheap rung matters. Helium at half Neon's price and fewer output tokens should be lighter on the pool than Neon.
- Fit: **drop-in successor to the Hydrogen cheap rung** (Pre-check, mechanical, cheap Implement/review), not a Neon replacement. Neon (prior 88, measured 87 over n=64) stays top. Until a trial exists, Hydrogen remains `active` and helium is `trial` with no routing change.

## Web prior scoring

Rubric as in MODEL_RESEARCH_1216.md (`score = round(50 + 20 × confidence × (weighted mean − 2))`). Helium starts from Hydrogen's prior plus the AA +5 and token-efficiency evidence, with confidence kept low (secondary sources, no agent-harness score).

| model | role | score | basis | n | asOf |
| --- | --- | --- | --- | --- | --- |
| `gemini-helium` | `pre-check` | 70 | web | 0 | 2026-12-18 |
| `gemini-helium` | `implement` | 71 | web | 0 | 2026-12-18 |
| `gemini-helium` | `planner` | 67 | web | 0 | 2026-12-18 |
| `gemini-helium` | `review` | 63 | web | 0 | 2026-12-18 |

Hydrogen priors for comparison: pre-check 67, implement 70, planner 66, review 62. The delta is 1 to 3 points, inside web-prior noise. Not enough evidence for lead, brainstorm, ux-review or art roles.

## Verdicts

| Model | Verdict | Reason |
| --- | --- | --- |
| `gemini-helium` | trial | Same price and pool as Hydrogen, higher AA score, fewer tokens. No VS runs, no coding-agent score. Run a bounded Pre-check trial against Hydrogen and decide on measured cost and pass rate. |
| `gemini-4-hydrogen` | keep active | No retirement date announced. Remains the fallback until helium has measured n. |

None replaces a current tier today. Subscription note: no new subscription is implied, since helium rides the existing antigravity-cli Gemini plan.

## Proposed registry diffs (for @mod, not applied)

```
gemini-helium:     {status: trial, bestRoles: [{role: pre-check, stakes: cheap, thinking: medium}], retireDate: null, pool: antigravity-cli, priceRef: gemini-helium}
gemini-4-hydrogen: {status: active, bestRoles: unchanged, retireDate: null, replacedBy: gemini-helium (add only after the trial promotes helium; validator rejects a trial target)}
line mapping:      linePatterns flash -> also match /^gemini-helium(?:-|$)/ so helium buckets as the cheap Gemini line
```

Prior-decision citations: owner 12-12 9:47 PM ET (Hydrogen = Flash successor, Pre-check moved off `neon-low`). Status `trial` rows get no automatic routing. Workaround lines for drift: none, no current id is gone or retiring.

## pricing gaps

`gemini-helium` has no `priceRef`. Add `$1.50 in / $0.075 cache / $7.50 out` (Batch/Flex half, Priority $2.70 / $13.50). Thinking tokens bill as output. Verify on Google's pricing page before adding.

## Not done

- Usage export timestamp and `byProfile` rows (endpoint unreachable from the worker shell). Re-run after the first priced helium runs.
- Google's changelog, model card and pricing page not fetched. The New Stack returned 403 to the fetch agent; its details come from search snippets.
- Antigravity-specific quota weight for helium vs Hydrogen, and Hydrogen's retirement date: not found.
- No independent agentic coding benchmark (SWE-bench, AA Coding Agent Index) found for helium.
