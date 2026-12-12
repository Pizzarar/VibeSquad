# gpt-6.3-astra viability as Lead / Implement (12-12, research only, UNCOMMITTED)

No code edits, no Codex runs. Web figures are mostly vendor-reported secondary blogs; treat as unverified unless marked.

## Verdicts
- **Lead: NOT YET.** Blockers: codex-acp 0.16.0 cannot decode the catalog (`unknown variant max`, MODEL_CENSUS_1212 headline 1); no lead-side hard gates for Codex (see below); astra's scope-overreach finding; no VS MCP tool-use track record on codex (nobody has run a codex Lead).
- **Implement: VIABLE AFTER a small trial**, non-security lane, worktree only (the shell gate is live for codex workers). Lean: try it.
- **Review (not asked, cheap to add): plausible**, but the only measured review number (CodeRabbit 68.8% recall / 31.5% precision) is UNVERIFIED.

## Claim check (owner's pasted Neon summary)
Confirmed = found on source page; vendor = OpenAI-printed via blog, not independent.
| claim | status |
| --- | --- |
| Released 12-11 | CONFIRMED (llm-stats, explainx, vals) |
| TB 4.1 67.3% vs Fable 65.8% | CONFIRMED vendor; Vals independent run says 71.72% +-5.3 at max effort |
| FrontierCode-AA 48.4 vs 48.8 | CONFIRMED (explainx, vendor) |
| Code Migration 89.6 vs 85.8, $46.77 vs Neon $18.09 | CONFIRMED vendor; Vals independent 91.83% (rank 1/33), no cost |
| API $8/$40 | CONFIRMED (3 sources). Neon $3/$15 only on llm-stats |
| TB per task $4.40 / Neon $5.82 / Opus $14.30 | CONFIRMED vendor (Fable $49.98) |
| >272K input: 2x in / 1.5x out whole request | CONFIRMED (explainx: $16 / $0.80 cached / $60) |
| Persistent mode up to 24h | CONFIRMED, beta, needs hosted `clock` tool |
| Medium ~ 6.2 at Max for 27% cost | CONFIRMED vendor, llm-stats only (62.4% at $1.31 vs $4.91) |
| Vals sequential edits 8/50 vs 18/50 | NOT FOUND (vals page has no such row) |
| CodeRabbit 68.8% / 31.5% | NOT FOUND (dev.to 404) |
| System card 17.4% -> 29.3% | NUMBERS NOT FOUND; direction CONFIRMED: llm-stats/explainx paraphrase "more likely to continue past warnings or take actions beyond what the user asked", mostly lower severity, more likely to proceed without asking when permission was needed. Primary source deploymentsafety.openai.com/gpt-6-3-astra not fetched |
| Pro $100 has no 5h limit, ~1% weekly / 48 min | UNVERIFIED. OpenAI pricing page lists Pro $100 as 5x/20x Plus; Plus 5h limit restored 2026-08-25 (9to5mac). SUBS_1211 says the same owner report, unverified |

## Our account
`codex login status`: "Logged in using ChatGPT"; auth token plan claim = `prolite` (the $100 Pro tier, 5x). No secrets read out. No caps captured in limits.jsonl (0 samples; MODEL_CENSUS_1212).

## Local usage
2 runner agent records ran model gpt-6.3-astra (rn-7d42345acf9d codex `gpt-6.3-astra[medium]`, plus one other record naming it); the other ~27 grep hits are Claude agents quoting docs. No astra Lead or Implement history; S3 bake-off rows 18/21/25 are planned only, and the owner cancelled extra astra-vs-Fable runs (PLAN_MODEL_ROUTING_STUDY_1212.md:57).

## Blockers (file:line)
1. Catalog decode gap: MODEL_CENSUS_1212.md:11-14. acp.mjs trusts a missing codex id (acp.mjs:343) and falls back (CODEX_FALLBACK_MODELS acp.mjs:116, astra is third); whether codex-acp accepts it is unverified.
2. Reasoning effort is NOT passed for codex (MODEL_CENSUS: only claude.mjs:105 consumes it). Astra default is medium; ultra/persistent unreachable.
3. Pricing: no gpt-6.3-astra row (pricing.mjs:23-24, :27 has 6.2 only), so cost shows null; registry row status=trial, priceRef plan (provider-registry.mjs:190). Wrong gpt-5 row for others.
4. Lead tool-use: no evidence of VS MCP (spawn_worker/send/wait/watch) reliability on codex; no public MCP findings either.
5. Gates (hard vs prompt-only):
   - runner/git-guard.mjs:1-4: HARD for workers only; "Leads and Buddies get no --git-guard flag and are never blocked." R17 main-checkout writes by a Lead are therefore prompt-only for any provider.
   - codex shell-gate hook (codex-hook.mjs; SPEC.md:15, a7e8919a): drain/sleep gate, workers get TTY exec off (codex-hook.mjs:117); leads keep TTY sessions, typed input skips PreToolUse (codex-hook.mjs:19-21). It is not a git/source policy.
   - "Leads never write source" and "push only via Hub": prompt-only (agent-duties text, profiles.mjs:70); I found no enforcement hook for either (grep of runner/server for push guards: nothing). The Hub/master push control is a human/process gate, not a tool gate.
   Net: the Lead role is where astra's measured overreach would meet the fewest hard gates. That is the main reason for NOT YET.

## Cost (list $/1M in/out; cached in parens; all vendor/secondary except our pricing.mjs)
| model | in / out | note |
| --- | --- | --- |
| gpt-6.3-astra | 8 / 40 (0.40) | 2x/1.5x past 272K; plan-billed for us, so $ is notional |
| Gemini 4 Carbon | 4 / 20 (0.2) from 12-01 | pricing.mjs:15-18 |
| Gemini 4 Neon | 3 / 15 | pricing.mjs |
| Opus 5.5 | ~4 / 20 | secondary (vals/vellum comparisons), unverified here |
| Fable 5.2 / Sonnet 5.5 | not re-priced here | per-task TB: Fable $49.98 vs astra $4.40 (vendor) |
Per task astra looks cheaper than Anthropic; per token it is 2-3x Neon. For us the real cost is Pro-plan quota, unmeasured.

## Trial (smallest safe)
3 Implement units on a non-security lane, codex `gpt-6.3-astra` medium, in linked worktrees, each Reviewed by a Claude reviewer; first step is a 1-prompt codex-acp session/set_config_option check that the model is accepted. Cost: 3 units ~ 3-6 turns of Pro-plan quota (a few % of the weekly cap if the Reddit ~1%/48-min anecdote holds; unverified) plus 3 reviews. Record cap data (task capture-chatgpt-cap-message). No Lead trial until a lead-side gate exists for source/main-checkout writes (e.g. extend the git-guard flag to codex leads) and the decode gap is fixed.

## Top public points
1. https://llm-stats.com/blog/research/gpt-6-3-astra-launch (12-11): pricing, TB 4.1, persistent mode, overreach caveat. Vendor-derived.
2. https://www.vals.ai/models/openai_gpt-6.3-astra : independent TB 4.1 71.72%, Code Migration 91.83% (max effort).
3. https://explainx.ai/blog/openai-gpt-6-3-astra-launch-pricing-benchmarks-december-2026 : long-context rates, FrontierCode, per-task costs.
4. https://9to5mac.com/2026/08/25/openai-restores-5-hour-codex-and-work-limits-for-chatgpt-plus-users/ : Plus 5h limit restored.
5. https://developers.openai.com/codex/pricing : Pro $100 5x/20x (no GPT-6 counts shown).
