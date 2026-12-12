# Model census: Gemini (agy) + GPT (codex) · 2026-12-12 (block S1 of PLAN_MODEL_ROUTING_STUDY_1212)

Method: ACP `initialize` + `session/new` only (no prompt sent, no quota spent) against `agy acp` (1.5.29) and
`npx -y @zed-industries/codex-acp` (0.16.0); plus `codex debug models` (codex-cli 0.177.3, ChatGPT login), which prints the
account's real model catalog. Raw outputs kept in scratch (`vs scratch create s1-census`: `agy.out`, `codex-acp.out`, `cm.json`).
Harness: `scratch/acp-list.mjs` (initialize, session/new, kill). LIVE = seen from the CLI today; DOCS = vendor/secondary page only.

## Headline findings
1. **codex-acp 0.16.0 is broken against the live ChatGPT catalog.** It cannot decode the models response, so it silently
   falls back to its bundled list (gpt-5.5 ... gpt-5.2) and never sees the GPT-6.x ids. Raw stderr (repeats on every refresh):
   `ERROR codex_models_manager::manager: failed to refresh available models: stream disconnected before completion: failed to decode models response: unknown variant `max`, expected one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh` at line 1 column 1612`
   and `ERROR codex_models_manager::cache: failed to load models cache: unknown variant `max`, expected one of ... at line 30 column 25`.
   The catalog now advertises reasoning efforts `max`, `ultra`, `persistent`, which codex-acp's enum lacks. Likely related to the
   "[agent error] Internal error" codex worker failure (diagnosis rn-35bd99384b2d owns that call; not verified here).
   `codex-acp` initialize + session/new themselves succeed (no auth error).
2. Profiles that name `gpt-5.4` (src/DrawerHeader.tsx, GPT_CENSUS row 3) still work through codex-acp's bundled list, but
   the CLI's own default/priority models are `gpt-6.3-astra` / `gpt-6.2-sol`. **GPT-5.6 retires 2026-12-23T20:00Z** (catalog `upgrade.retirement_at`).
3. agy offers **no gpt-* model** on this account (grep gpt in session/new: 0). The "agy gpt-* -> codex family" case is therefore
   not reachable today; only Gemini + Claude. agy has no `gemini-3.8-flash` either, though pricing.mjs has a row for it.
4. `pricing.mjs` gaps (S5 input): no `gpt-6*` row (the `gpt-5` prefix does not match `gpt-6.x` -> costUsd omitted), no
   `gemini-4-hydrogen`, no orchestrator ids, no `claude-*` row for agy-Claude turns; `gpt-5.4-mini` wrongly falls to the
   `gpt-5` row ($1.25/$10) because the mini key `gpt-5-mini` is not a prefix of `gpt-5.4-mini`.

## How VS passes model + reasoning (runner/adapters/acp.mjs)
- Model: `session/new` -> `models.availableModels` (agy, opencode: `session/set_model`, acp.mjs:347-349) or a `model` configOption
  (codex-acp: `session/set_config_option`, acp.mjs:338-347); `pickModel` (acp.mjs:135-140) matches exact id else the first
  `<want>-*` variant, preferring `*-medium`. For codex a missing id is trusted anyway (acp.mjs:343), so a stale bundled list
  does not block a GPT-6 profile model; whether codex-acp then accepts it is UNVERIFIED (needs a prompt).
- **Reasoning/thinking is NOT passed by ACP adapters at all.** The only `thinkingOptionId` consumer is claude (`runner/adapters/claude.mjs:105`, `--effort`).
  For agy the level is baked into the model id (`gemini-4-neon-high`): pick it through the model string (default `-medium` via pickModel).
  agy also exposes a `thought_level` configOption (low|medium|high|xhigh) and codex-acp a `reasoning_effort` configOption
  (`session/set_config_option`, configId `reasoning_effort`); neither is set by acp.mjs. A codex effort change = new code (S5 candidate).
  Profiles carry `thinkingOptionId` (provider-failover.mjs:116-172) but for codex/agy it is inert.

## Table: Gemini via agy (`antigravity-cli`, pool `antigravity-cli`, weekly pool shared by all Gemini ids)
Plan: Google AI Ultra, tier `g1-ultra-lite-tier` (session/new `_meta.antigravity.tier`). The owner is on the 5x plan (SUBS_1211).
Caps: LIVE `vs cap list`: `antigravity-cli: quota cap, weekly window 100% until 2026-12-12T22:32:05Z`; limits.jsonl last samples:
5h 0% (resets 2026-12-11T23:07Z, 18:23Z), weekly 100% (21:10Z). Session/new still worked while capped, so listing needs no quota.
Context: not advertised by agy (UNKNOWN; secondary source says 1M for Neon, technobezz 2026-11-18). $ = pricing.mjs (list-price estimates, 2026-11-07..12-01) unless noted.

| model id (as agy names it) | levels | how selected | ctx | pricing.mjs $/Mtok in / out / cached | vendor $ cite | LIVE/DOCS |
| --- | --- | --- | --- | --- | --- | --- |
| gemini-4-neon-{low,medium,high,xhigh} (default `-high`) | low, medium, high, xhigh in id | model id | unknown (1M reported) | 3 / 15 / 0.15 | Vertex page lists Neon in $3.00 / cached $0.15 (https://cloud.google.com/vertex-ai/generative-ai/pricing, searched 2026-12-12; promo $3.75 noted); out $15 from technobezz (https://www.technobezz.com/news/google-gemini-neon-million-input-tokens) | LIVE |
| gemini-4-carbon-{low,medium,high} (no xhigh) | low, medium, high | model id | unknown | 2 / 10 / 0.1 until 2026-12-01, then 4 / 20 / 0.2 | Vertex lists Carbon $4.00 / cached $0.20 (same URL, 2026-12-12); intro $2/$10 per technobezz | LIVE |
| gemini-4-hydrogen-{low,medium,high,xhigh} | low, medium, high, xhigh | model id | unknown | NO ROW (unknown) | none found | LIVE (new vs our docs; role unknown, never run by VS) |
| gemini-pro-orchestrator-neon (Orchestrator Neon) | none (no level suffix) | model id | unknown | NO ROW | none | LIVE |
| gemini-pro-orchestrator (Orchestrator Carbon) | none | model id | unknown | NO ROW | none | LIVE |
| gemini-pro-orchestrator-argon (Orchestrator Argon) | none | model id | unknown | NO ROW (gemini-4-argon row exists, retired by N1) | none | LIVE |
| gemini-3.8-flash | not offered by agy today | n/a | unknown | 0.5 / 3 / 0.05 | none | DOCS (pricing.mjs row only; NOT in agy's list) |

## Table: Claude via agy (pool `agy-claude`, family claude; separate weekly pool from Gemini)
Caps: LIVE `vs cap list`: `agy-claude: quota cap, weekly window 86% until 2026-12-17T13:01:42Z` (a cap at 86% reading is the registry's, not 100%). R10b: whole 5h gone in 23 min on leads (SUBS_1211).
$: pricing.mjs has no claude rows (claude adapter prices natively); agy-Claude turns price as unknown. Context: unknown via agy.

| model id | levels | how selected | LIVE/DOCS |
| --- | --- | --- | --- |
| claude-opus-5-5-{low,medium,high} | low, medium, high in id | model id | LIVE |
| claude-sonnet-5-5-{low,medium,high} | low, medium, high in id | model id | LIVE |
| (no haiku via agy) | | | LIVE absence |

## Table: GPT via agy: none reachable
agy `session/new` lists 20 model ids, none gpt-*. Row count 0 (LIVE absence). If a gpt id appears later it should route to the codex family (review-writer family rules; B5).

## Table: GPT via codex (provider `codex`, ChatGPT login; pool: ChatGPT plan, no sampler)
Source of truth: LIVE `codex debug models` (account catalog, 13 slugs, `visibility` list|hide). Context = `context_window` (usable default) / `max_context_window` 872000.
Reasoning efforts = `supported_reasoning_levels`; how VS would pass it: codex-acp configOption `reasoning_effort` via `session/set_config_option` (NOT done today; but codex-acp 0.16.0 cannot even load these models, see headline 1). Model via `model` configOption (acp.mjs:338-347).
Caps: ChatGPT plan 5h/weekly are unknown: no codex row in limits.jsonl (0 samples), `vs cap list` has no codex, no cap message captured (task capture-chatgpt-cap-message; CODEX_QUOTA_RE is a placeholder). Plan price/limits: DOCS only (SUBS_1211: Pro $100 "no 5h cap" is the owner's report, unverified).
$: pricing.mjs `gpt-5` prefix row $1.25 / $10 / $0.125 is the GPT-5 launch rate (openai.com/api/pricing, 2025-08-07), NOT right for gpt-6.x. Search 2026-12-12 (https://openai.com/api/pricing/ and https://developers.openai.com/api/docs/pricing; table did not render): aggregators disagree (GPT-6.2 Astra $8/$40 vs $10/$50; Sol $2/$10, cached $0.10; 6.3 Astra none found). All vendor $ below = UNVERIFIED secondary.

| slug (codex name) | display | efforts (default) | ctx / max | in codex-acp 0.16 list? | pricing.mjs | secondary $ in/out | visibility | LIVE/DOCS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gpt-6.3-astra | GPT-6.3-Astra, "most capable" (text+image+audio) | low, medium, high, xhigh, max, ultra, persistent (medium) | 272k / 872k | no | NO ROW (gpt-5 prefix misses) | none found | list, priority 1 | LIVE |
| gpt-6.2-sol | GPT-6.2-Sol, fast go-to coding | low..xhigh, max, ultra (low) | 500k / 872k | no | NO ROW | 2 / 10 (cached 0.10) | list | LIVE |
| gpt-6.2-astra | GPT-6.2-Astra, previous-gen complex coding | low..xhigh, max, ultra (low) | 272k / 872k | no | NO ROW | 8 / 40 or 10 / 50 | list | LIVE |
| gpt-6.1-terra | efficient, vision / computer use | low..xhigh, max, ultra (low) | 500k / 872k | no | NO ROW | none | list | LIVE |
| gpt-6.1-sol | previous-gen coding | low..xhigh, max, ultra (low) | 500k / 872k | no | NO ROW | 2 / 10 | list | LIVE |
| gpt-6-astra | previous-gen complex coding | low..xhigh, max, ultra (medium) | 272k / 872k | no | NO ROW | none | list | LIVE |
| gpt-6-sol | legacy coding | low..xhigh, max, ultra (medium) | 272k / 872k | no | NO ROW | none | list | LIVE |
| gpt-6-luna | fast, affordable, easier tasks | low, medium, high, xhigh, max (medium) | 272k / 872k | no | NO ROW | none | list | LIVE |
| gpt-5.6-sol | legacy; retires 2026-12-23 -> gpt-6.2-sol | low..xhigh, max, ultra (low) | 272k / 872k | no | gpt-5 row (wrong) | none | hide | LIVE |
| gpt-5.6-terra | legacy; retires 2026-12-23 -> gpt-6.1-terra | low..xhigh, max, ultra (medium) | 272k / 872k | no | gpt-5 row (wrong) | none | hide | LIVE |
| gpt-5.6-luna | legacy fast | low..xhigh, max (medium) | 272k / 872k | no | gpt-5 row (wrong) | none | list | LIVE |
| gpt-reserve | "fast and affordable agentic coding" | low..xhigh, max (medium) | 272k / 872k | no | NO ROW | none | hide | LIVE (hidden; do not route) |
| codex-auto-review | approval-review model for codex itself | low..xhigh, max (medium) | 272k / 872k | no | NO ROW | n/a | hide | LIVE (internal; do not route) |
| gpt-5.5 | GPT-5.5 "frontier" | low, medium, high, xhigh (medium) | not advertised | yes (codex-acp default) | gpt-5 row | 1.25 / 10 (launch rate, stale) | bundled list only | LIVE (codex-acp) / absent from account catalog |
| gpt-5.4 | gpt-5.4 | same 4 | not advertised | yes | gpt-5 row | same | bundled only | LIVE (codex-acp) / absent from catalog |
| gpt-5.4-mini | GPT-5.4-Mini | same 4 | not advertised | yes | gpt-5 row (wrong: should be mini) | none | bundled only | LIVE (codex-acp) / absent from catalog |
| gpt-5.3-codex | coding-optimized | same 4 | not advertised | yes | gpt-5 row | same | bundled only | LIVE (codex-acp) / absent from catalog |
| gpt-5.2 | professional/long-running | same 4 | not advertised | yes | gpt-5 row | same | bundled only | LIVE (codex-acp) / absent from catalog |

Fast tier: every catalog model has `service_tiers` "Fast" (priority; 1.5x-2x speed, "increased usage": spends plan faster). VS does not use it.

## Superseded lines in docs/lanes/perfection/GPT_CENSUS_1211.md
That file is untracked in the main checkout (not on this branch), so the pointer could not be committed there; the lead should paste this
one-liner at its top: "Superseded 2026-12-12 by docs/lanes/model-agnostic-ops/MODEL_CENSUS_1212.md for: row 1a/1b (codex now installed, ran codex-acp 0.16.0:
initialize+session/new OK, resume advertised, MCP http yes; but model refresh fails on `max` effort), row 3 (`gpt-5.4` is not in the account catalog; GPT-6.x are),
row 4a (pricing: gpt-5 row exists since B5, gpt-6 has none), row 7a/7b (probe fixed in B5; auth is ChatGPT login, works)."

## Counts
| provider | LIVE rows | DOCS rows |
| --- | --- | --- |
| agy Gemini | 6 rows (14 level-suffixed ids) | 1 (gemini-3.8-flash, pricing row only) |
| agy Claude | 2 rows (6 ids) | 0 |
| agy GPT | 0 | 0 |
| codex | 18 rows (13 account-catalog slugs via CLI + 5 codex-acp bundled ids) | 0 (all vendor $ are secondary/unverified, flagged per row) |

## Unknowns
- Context size for every agy model; agy's per-model plan share (one weekly pool for all Gemini ids).
- Whether codex-acp accepts a gpt-6.x model id via set_config_option, and whether a ChatGPT turn works at all with 0.16.0 (needs a prompt; not sent here). Newer codex-acp release may fix the `max` enum: check `npm view @zed-industries/codex-acp version` (not run).
- ChatGPT plan 5h/weekly limits and the real cap message; official OpenAI/Google prices (pages did not render in search; only secondary sources).
- What `gemini-4-hydrogen` and the Orchestrator ids are for; no VS run has used them.
