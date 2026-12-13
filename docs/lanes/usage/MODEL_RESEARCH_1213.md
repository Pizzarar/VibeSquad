# MODEL_RESEARCH_1213: model research run #1 (usa-96, plan `docs/PLAN_USAGE_MODEL_RESEARCH.md`, called usa-94 there)

Run date 2026-12-13. Author: @usa research worker. Consumer: @mod Buddy + @mod lead. **Proposals only.** @mod decides and applies any registry change through a reviewed row edit.

- **Live stats:** `GET /__vibesquad/providers/usage-export?format=json`, `exportedAt` = **2026-12-13T02:50:15.749Z** (HTTP 200, read from the local VS server, `byProfile` rows only, 117 rows). Values are pasted from the export, not hand-counted. Format: `stakes/jobKind: runs; firstTry count/known; $/merged unit; $/run; avg review rounds; fix-after-merge`. `$0` or `-` means no price or no merged unit, not free. Fractional counts are the export's own.
- **Outside lookups** carried model names only. Sources: vendor pages read 2026-12-13 (dates below). `unsourced` = not found, nothing guessed. Secondary = press/aggregator, flagged.
- **Already known, cited not re-researched:** A1/A5 trial (Sol medium is the best normal writer, Astra ~20x cost, Fable is a tier-A extra-pass reviewer only; `ROLE_FIT_MAP.md`). `gemini-4-hydrogen` is the Flash successor (owner, 12-12 9:47 PM ET).

## 1. Finding first: the Pre-check / cheap slot (hydrogen)

- **Hydrogen is Google's cheap/fast execution tier.** It costs exactly half of Neon per token ($1.50 / $0.075 / $7.50 vs $3 / $0.15 / $15, [Gemini API pricing, read 2026-12-13](https://aistudio.google.com/docs/pricing); Google's page was redirected from ai.google.dev). Role per Google: "everyday coding and agentic workflows" ([AI Studio pricing, 2026-12-13](https://aistudio.google.com/docs/pricing)); "Fast, dependable execution" ([Antigravity blog, 2026-11-12](https://antigravity.google/blog/gemini-4-hydrogen-in-google-antigravity)).
- **The slot:** `GEMINI_CHEAP_MODEL = gemini-4-neon-low` (`server/provider-registry.mjs:~220`, "MODEL_CENSUS_1212 workaround for the flash loss") fills Pre-check (`pre-check` chain starts at `antigravity-cli`, `provider-registry.mjs:~305`) and the `cheap` / `mechanical` tiers. Neon-low pays the full Neon rate ($3/$15, 2x hydrogen) because the level only changes thinking, not price per token. Hydrogen is the intended Flash replacement: same 1M context, same agy-baked level suffixes (`-low` to `-xhigh`, MODEL_CENSUS_1212).
- **Quality signal (outside, vendor-reported):** Artificial Analysis Intelligence Index 51 (high) / 54 (xhigh) and Terminal-Bench 4.1 57% for Hydrogen (vs Gemini 3.8 Flash 18.2%) ([Antigravity blog, 2026-11-12](https://antigravity.google/blog/gemini-4-hydrogen-in-google-antigravity); AA index also in [The Batch, 2026-11-27](https://www.deeplearning.ai/the-batch/carbon-hydrogen-neon-oh-my/)). Neon scores 61 at xhigh ([9to5Google, 2026-11-18](https://9to5google.com/2026/11/18/gemini-4-neon/), Google's claim). **No outside score exists for `neon-low`**, so "hydrogen vs neon-low" quality is unsourced.
- **VS evidence:** hydrogen has 3 runs total (1 digest, 1 implementer, 1 reviewer), all `$0` (no `pricing.mjs` row), no merged units. So cost and quality are **unmeasured in VS**. Closest incumbents: neon `normal/digest` 1475 runs $0.162/run; neon `normal/scout` 42 runs $0.402/run; flash-3.8 `normal/digest` 9427 runs $0.076/run, `normal/scout` 16 runs $0.498/run. Whether Pre-check logs as `digest` or `scout` is not verified here.
- **Proposal:** Pre-check/cheap/mechanical -> `gemini-4-hydrogen-medium` (agy `pickModel` prefers `-medium`, `acp.mjs:135-140`), after adding a `pricing.mjs` row (below) so the first runs price. Keep `neon-low` as a fallback until ~20 priced hydrogen Pre-check runs exist. This does not wait on usa-96 (plan: "Out of scope").
- **Orchestrator ids** (`gemini-pro-orchestrator`, `-neon`, `-argon`) are Antigravity picker modes, not standalone models: a planner (Carbon; Neon/Argon variants) plus Hydrogen as executor. Google claims "near-Carbon task success" with "24% less quota" and "19% faster" on Terminal-Bench 4.1, no raw score ([Antigravity blog, 2026-11-12](https://antigravity.google/blog/gemini-4-hydrogen-in-google-antigravity)). Price, context, deprecation: not on any page (unsourced). VS has never run them. Keep `watch`.
- **Dated risks:** (a) **Argon is deprecated**: "Effective December 15, 2026 ... requests to gemini-4-argon will automatically route to Gemini 4 Carbon" ([AI Studio pricing, 2026-12-13](https://aistudio.google.com/docs/pricing)). Registry has Argon `retireDate 2026-12-01` (the price change). Carbon is $4/$20 since 12-01. (b) "Starting January 12, 2027, cache writes on all Gemini 4 models cost 1.25x your service tier's base input rate" (same page). (c) The Gemini 4 retirement dates for Hydrogen/Neon/Carbon: not on page.

## 2. Model table

Columns: id | pool/provider | maker | $ in / cache-read / out per 1M (source, date) | subbed | use cases | could replace | outside scores | VS stats.
"Subbed" = a subscription VS routes through today: Claude plan, Google AI Ultra via agy, ChatGPT plan via codex, OpenCode Go plan. $ is vendor list (API) price; plan seats are flat.

### Gemini (pool `antigravity-cli`, weekly pool shared by all ids)
| id | $ in / cache / out | subbed | use cases / replaces | outside scores | VS stats |
|---|---|---|---|---|---|
| `gemini-4-hydrogen` (agy `-low..-xhigh`) | 1.50 / 0.075 / 7.50 ([AI Studio, 12-13](https://aistudio.google.com/docs/pricing)); batch 0.75/0.0375/3.75 | y | everyday coding, agentic exec; **replaces `neon-low` in Pre-check/cheap/mechanical, and Flash 3.8** | AA Index 51 high / 54 xhigh; Terminal-Bench 4.1 57% ([Antigravity 11-12](https://antigravity.google/blog/gemini-4-hydrogen-in-google-antigravity)) | normal/{digest,implementer,reviewer}: 1 run each; $0 (unpriced); no merged units |
| `gemini-4-neon` | 3 / 0.15 / 15 ([AI Studio, 12-13](https://aistudio.google.com/docs/pricing)) | y | "frontier-level intelligence", complex SWE; current top/mid, Review default. Replaced Argon in Gemini app | AA Index 61 xhigh, Terminal-Bench 4.1 65.2%, FrontierCode 2.0 46.2% ([9to5Google 11-18](https://9to5google.com/2026/11/18/gemini-4-neon/), Google's claims) | normal/implementer: 264 runs; 80.08/92.30; $3.599/unit; $1.272/run; 7.45 rounds; FAM .057. mechanical/implementer: 219; 10.74/11.74; $17.265/unit; $1.241/run; 1.11; 0. normal/reviewer: 1315; $2.765/unit; $0.688/run; 3.04; .046. tierA-invariant/reviewer: 388; $3.723/unit; $0.825/run; 2.87; .012. tierA-security/reviewer: 146; $2.572/unit; 2.08; .026 |
| `gemini-4-carbon` | 4 / 0.20 / 20 since 12-01 (intro 2/10 to 11-30) ([AI Studio, 12-13](https://aistudio.google.com/docs/pricing); [9to5Google](https://9to5google.com/2026/11/18/gemini-4-neon/)) | y | "most capable reasoning model": deep SWE, math/science; Argon successor | AA Index 60 high, $5.48/task intro, 32 min ([The Batch 11-27](https://www.deeplearning.ai/the-batch/carbon-hydrogen-neon-oh-my/)) | normal/implementer: 142; 43.49/49.03; $6.768/unit; $2.385/run; 1.6; .04 |
| `gemini-4-argon` | 4 / 0.20 / 20 (same page) | y | **deprecated**; API routes to Carbon 2026-12-15 | AA Index 50 ([The Batch](https://www.deeplearning.ai/the-batch/carbon-hydrogen-neon-oh-my/)) | normal/reviewer: 695; $1.952/unit; $0.683/run; 1.05; .053. tierA-invariant/reviewer: 102; $2.585/unit. normal/implementer: 35; 2/9; $3.958/unit; .098 |
| `gemini-3.8-flash` | 0.5 / 0.05 / 3 in `pricing.mjs` (not re-read; vendor page lacks it, unsourced) | n (gone from agy, MODEL_CENSUS_1212) | old cheap tier; replaced by hydrogen | not found | digest: 9427 runs, $0.076/run. mechanical/implementer: 153; 29.47/36.47; $1.705/unit; $0.473/run; 2.14; .05. mechanical/reviewer: 134; $0.846/unit; $0.24/run; 1.24; .026 |
| `gemini-pro-orchestrator{,-neon,-argon}` | unsourced | y (Pro/Ultra seat) | Antigravity planner+Hydrogen mode; no VS use | Terminal-Bench 4.1 "near-Carbon", no number | no VS runs |

### Claude (pool `claude` plan; `agy-claude` pool for agy-served Opus/Sonnet)
Prices: [Claude pricing, read 2026-12-13](https://platform.claude.com/docs/en/about-claude/pricing); all five have 1M context, 128K output; retirement "not sooner than" dates from [Model deprecations, 2026-12-13](https://platform.claude.com/docs/en/about-claude/model-deprecations). No benchmark on Anthropic pages.
| id | $ in / cache read / out | subbed | use cases (vendor) / replaces | outside scores | VS stats |
|---|---|---|---|---|---|
| `claude-fable-5-2` | 8 / 0.20 / 40 | y | "demanding reasoning, long-horizon agentic work"; tier-A extra-pass reviewer only (A1/A5) | AA Index 65 ([Requesty, 2026-11-18](https://www.requesty.ai/blog/gpt-6-2-sol-astra-pricing-benchmarks), secondary) | tierA-security/reviewer: 3; $2.767/run. normal/implementer: 3; $1.478/run; no merged. no 5.2 unit data |
| `claude-fable-5-1` | 10 / 0.25 / 50 | y | superseded by 5.2; retire not before 2027-09-01 | unsourced | tierA-security/implementer: 15; 0/7; $22.706/unit; $15.137/run; 1.4; 0. reviewer: 6; $13.527/unit; 2.25 |
| `claude-opus-5-5` | 4 / 0.20 / 20 | y | "long-running agentic coding"; top rung, Lead/Buddy | AA Index 59 ([Requesty](https://www.requesty.ai/blog/gpt-6-2-sol-astra-pricing-benchmarks)) | normal/implementer: 262; 14.05/19.54; $23.61/unit; $2.809/run; 1; 0. tierA-invariant/implementer: 705; 121.04/170.04; $9.037/unit; 2.38; .045. tierA-security/implementer: 190; 38.97/59.71; $6.454/unit; .058. normal/reviewer: 746; $6.966/unit; $1.205/run; 4.84; .054. normal/lead: 500; $10.255/run |
| `claude-sonnet-5-5` | 2 / 0.10 / 10 | y | "best combination of speed and intelligence"; mid rung, normal Review | unsourced | normal/implementer: 2225; 361.16/590.86; $2.14/unit; $0.754/run; 1.86; .048. normal/reviewer: 724; $1.459/unit; $0.312/run; 3.08; .045. mechanical/implementer: 139; $1.005/unit |
| `claude-haiku-5-5` | 0.10 / 0.01 / 0.50 (prompt <=100K; >100K 0.50/0.05/2.50) | y | "classification, extraction, routing"; cheap/mechanical | unsourced | mechanical/implementer: 321; 19.08/24.08; $0.731/unit; $0.078/run; 1.06; .059. mechanical/reviewer: 87; $0.032/unit. digest: 2324; $0.006/run |

### Codex (pool `codex`, ChatGPT plan, no sampler)
Prices: [OpenAI API pricing, read 2026-12-13](https://developers.openai.com/api/docs/pricing), standard, short context (<=272K); long context higher (below). Context windows for 6.x ids: only gpt-6-astra is on an official page (1,050,000); the rest unsourced ([model page, 12-13](https://developers.openai.com/docs/models/gpt-6-astra)).
| id | $ in / cache / out | subbed | use cases / replaces | outside scores | VS stats |
|---|---|---|---|---|---|
| `gpt-6.3-astra` | 8 / 0.40 / 40 (long 16/0.80/60) | y | complex coding; high-stakes writer only (A1/A5) | AA Index 62 is for **6.2** Astra ([Requesty 11-18](https://www.requesty.ai/blog/gpt-6-2-sol-astra-pricing-benchmarks), secondary); 6.3: unsourced | [medium] normal/implementer: 4; 2/2; $0 (unpriced); 1.5; FAM .5. [high]: 2; 1/1; 2; FAM 1. tierA-security/reviewer [medium]: 3 |
| `gpt-6.2-astra` | 8 / 0.40 / 40 | y | previous-gen complex coding; no reason to route | AA 62 | no VS runs |
| `gpt-6.2-sol` | 2 / 0.10 / 10 (long 4/0.20/15) | y | "general-purpose coding model" (secondary, [Datastudios 12-04](https://www.datastudios.org/post/openai-codex-retires-gpt-5-6-sol-terra-december-23-gpt-6-2-sol-gpt-6-1-terra)); **default normal writer (A1/A5)**; successor of retiring 5.6 Sol | AA Index 57 ([Requesty](https://www.requesty.ai/blog/gpt-6-2-sol-astra-pricing-benchmarks)) | [medium] normal/implementer: 20; 2/5; $0 (unpriced); 3.4 rounds; FAM .2; 5 merged. normal/reviewer: 4 |
| `gpt-6.1-terra` | 1 / 0.05 / 5 (long 2/0.10/7.50) | y | "cheaper option for routine work" (secondary); successor of 5.6 Terra; candidate for mid/cheap writer | unsourced | no VS runs |
| `gpt-6-luna` | 0.10 / 0.01 / 0.50 (long 0.20/0.02/0.75) | y | smallest tier; candidate Haiku/hydrogen-class cheap tier | unsourced | no VS runs |
| `gpt-5.6-luna` | 0.20 / 0.02 / 1.20 | y | Luna is **not** on the retire list | unsourced | no VS runs |
| `gpt-5.6-sol`, `-terra` | no price row read | y | **retire 2026-12-23** in ChatGPT Work and Codex; threads auto-switch to 6.2 Sol / 6.1 Terra ([Datastudios 12-04](https://www.datastudios.org/post/openai-codex-retires-gpt-5-6-sol-terra-december-23-gpt-6-2-sol-gpt-6-1-terra), secondary; the OpenAI changelog and deprecations page were not read; API-side date unsourced) | n/a | no VS runs |
| `gpt-5.5` | 1.25 / 0.125 / 10 in `pricing.mjs` (stale prefix row) | y | legacy | unsourced | normal/implementer: 1; $0 |

### OpenCode Go (pool `opencode-go`, flat plan)
Plan: Go **$10/mo**, Go Plus $40/mo, Teams $20/member; limits: 5-hour = 20% of monthly allowance, weekly = 50%, shared across Go models ([opencode.ai/docs/go, 2026-12-13](https://opencode.ai/docs/go/)). Per model the page shows a monthly **$ allowance** (Go / Plus), e.g. $15 / $60 for most, `deepseek-v4.1-flash` $100 / $200, so cheap models buy far more turns ([opencode.ai/go, 12-13](https://opencode.ai/go)). Per-token Go prices: not on page. Subbed = y (owner 12-12 2:29 PM ET: Go DeepSeek enters as trial).
| id | maker | $ in / cache / out (maker list price) | use / replaces | outside scores | VS stats |
|---|---|---|---|---|---|
| `opencode-go/deepseek-v4-pro` | DeepSeek | Pro off-peak 0.66 / 0.022 / 1.98; peak 1.32 / 0.044 / 3.96 ([DeepSeek pricing, 12-13](https://api-docs.deepseek.com/quick_start/pricing)); 1M ctx | trial; cheap writer/work-order candidate | unsourced | Go row: no VS runs. Direct-API history (`deepseek/deepseek-v4-pro`, API now off): normal/implementer: 315; 33.41/53.83; $1.334/unit; $0.355/run; 1.95; .072. mechanical/implementer: 46; 3.56/6.61; $0.45/unit. normal/reviewer: 13 |
| `opencode-go/deepseek-v4.1-flash` | DeepSeek | off-peak 0.15 / 0.003 / 0.6; peak 0.3 / 0.006 / 1.2 (same page) | Go flat cheap tier; mechanical writer | unsourced | Go row: 1 digest run, $0. Direct history (`deepseek/deepseek-flash`): mechanical/implementer: 69; 19.52/19.54; $0.043/unit; $0.014/run; 0.95; 0. normal/implementer: 10; 3.80/4.80; $0.021/unit |
| `opencode-go/gpt-6-luna`, `gpt-5.6-luna`, `claude-haiku-5-5`, `gemini-4-argon` | OpenAI / Anthropic / Google | see vendor rows above | resale of vendor models on Go ($15/$60 allowance each); **Argon id is deprecated 12-15** | see above | no runs |
| `opencode-go/glm-5.3`, `glm-5.4` | Z.ai | 1.4 / 0.26 / 4.4 both ([docs.z.ai pricing, 12-13](https://docs.z.ai/guides/overview/pricing)) | watch; GLM-5.3 Go allowance is $200 (cheap per turn) | unsourced | none |
| `opencode-go/grok-4.7` | xAI | 2 / 0.5 / 6 (>=200k prompt 4/1/12), 500k ctx ([docs.grok.com, 12-13](https://docs.grok.com/docs/models)) | watch | unsourced | none |
| `opencode-go/qwen3.8-max`, `qwen4-max`, `qwen3.7-plus`, `qwen3.8-flash` | Alibaba | 2/6, 1.5/4.5, 0.4/1.6, 0.15/0.47 (in/out, intl, <=256K-1M tier, page "Last Updated Dec 11, 2026": [Alibaba Model Studio](https://www.alibabacloud.com/help/en/model-studio/model-pricing)) | watch | unsourced | none |
| `opencode-go/kimi-k3`, `kimi-k3.1-pro` | Moonshot | unsourced (price table empty); 1,048,576 ctx ([platform.kimi.ai, 12-13](https://platform.kimi.ai/docs/pricing)) | watch | unsourced | none |
| `opencode-go/minimax-m3`, `m3.1-flash`, `m4` | MiniMax | unsourced (pricing page returned 503 twice) | watch | unsourced | none |
| `mimo`, `hy4`, `longcat`, `step-5`, `muse`, `nemotron`, free/contributor ids | various | unsourced | watch only; not researched this run | unsourced | none |

### Unsubscribed candidates (`subbed: n`, one line each)
- Direct DeepSeek API: n (owner: direct API off); cheaper than its `pricing.mjs` row says (gaps below).
- Direct xAI Grok 4.7, Z.ai GLM-5.4, Alibaba Qwen4/3.8: n; reachable only via Go flat plan, see rows above. No scores found, so no case for adding a subscription.
- Local Ollama `qwen3-coder:30b`: n (local, $0, trial row exists; not researched, no outside lookup needed).
- **No subscription recommendation this run** (would go to owner via Hub).

## 3. `pricing.mjs` gaps (`runner/adapters/pricing.mjs`; MODEL_CENSUS finding 4)
1. **`gemini-4-hydrogen`: no row.** Add $1.50 / $7.50 / $0.075 (source above). Its VS stats read `$0` until then.
2. **`gpt-6.2-sol` / `gpt-6.1-sol` OK** ($2/$10/$0.10 matches the official page). **`gpt-6.2-astra`, `gpt-6.3-astra` lack `cachedRead`**; official is **$0.40**. Without it cached input bills at $8, which is the overstatement in `ROLE_FIT_MAP.md` (Astra $9.92). Fix: add `cachedRead: 0.40`, and the "unverified 12-12" comments can drop (official page confirms $8/$40).
3. **`gpt-6.1-terra` ($1/$0.05/$5), `gpt-6-luna` ($0.10/$0.01/$0.50), `gpt-5.6-luna` ($0.20/$0.02/$1.20): no rows** (they stay unpriced; `gpt-5` prefix does not match). Official page now has them. Also `gpt-5.6-sol`/`-terra`: no row, retire 12-23 (low value).
4. **Long-context tiers are unmodelled.** OpenAI doubles/raises rates over 272K input (e.g. Astra 16/0.80/60), and Kimi/Qwen tier by length. `pricing.mjs` supports date tiers only.
5. **`claude-fable-5-1` has no row** (official $10 / $0.25 / $50) while VS has 21 Fable 5.1 runs and the table shows $22.7/unit. Opus/Sonnet/Haiku rows are absent too (adapter prices natively); **agy-Claude turns price as unknown**. `claude-opus-5-5`, `sonnet`, `haiku` official prices above could back an agy-Claude row.
6. **DeepSeek rows are stale.** `deepseek-v4-pro` is 0.55 / 2.2 / 0.055; official is 0.66 / 1.98 / 0.022 off-peak (1.32 / 3.96 / 0.044 peak). `deepseek-flash` 0.14/0.28/0.014 vs official 0.15/0.6/0.003. Peak/off-peak split (UTC windows, Mon-Fri) is not modelled. Direct API is off, so low priority; Go is flat (`priceRef: plan`).
7. **`gemini-4-argon`, `gemini-4-neon`, `gemini-4-carbon` match** the AI Studio page. Add the **2027-01-12 cache-write 1.25x** rule if cache writes are ever priced separately. `gemini-3.8-flash` is not on the vendor page (no source; model gone from agy).
8. **`qwen3-coder-plus`, `llama-4-maverick`** (OpenRouter estimates) not re-read; Alibaba now lists `qwen3.7/3.8/4` (prices above). Low priority (rows are off).
9. Stats caveat: `gpt-6.*` rows read $0 in the export, consistent with runs priced before rows 2 and 3 existed (not verified). Treat Codex cost as unmeasured until a re-export.

## 4. Proposed registry diffs (`server/provider-registry.mjs`; proposals only, never auto-applied)
```
// shape: id: {status, bestRoles:[{role,stakes,thinking}], retireDate, replacedBy?}
gemini-4-hydrogen:        {status: active,  bestRoles: [{role:"*",stakes:"cheap",thinking:null},{role:"*",stakes:"mechanical",thinking:null},{role:"pre-check",stakes:"*",thinking:null}], retireDate: null}   // needs pricing row first; level via pickModel (-medium)
gemini-4-neon-low:        {status: off,     bestRoles: [], retireDate: null, replacedBy: gemini-4-hydrogen}   // flip only after ~20 priced hydrogen runs; keep as fallback until then
gemini-4-neon:            {status: active,  bestRoles: [unchanged: top/high, mid, review], retireDate: null}
gemini-4-carbon:          {status: active,  bestRoles: [{role:"implement",stakes:"normal",thinking:null}], retireDate: null}
gemini-4-argon:           {status: off,     bestRoles: [], retireDate: "2026-12-15", replacedBy: gemini-4-carbon}   // was 2026-12-01 (price); AI Studio routes API to Carbon 12-15
opencode-go/gemini-4-argon: {status: off,   bestRoles: [], retireDate: "2026-12-15", replacedBy: gemini-4-carbon}
gemini-pro-orchestrator, -neon, -argon: {status: watch, bestRoles: [], retireDate: null}   // -argon: off if Argon planner is dropped (unsourced)
gemini-3.8-flash:         {status: off,     bestRoles: [], retireDate: null, replacedBy: gemini-4-hydrogen}   // already off; repoint replacedBy from GEMINI_CHEAP_MODEL
gpt-6.2-sol:              {status: active,  bestRoles: [{role:"implement",stakes:"normal",thinking:"medium"}], retireDate: null}   // A1/A5; promote trial->active
gpt-6.3-astra:            {status: trial,   bestRoles: [], retireDate: null}   // high-stakes only on explicit pick; no ladder slot (20x cost)
gpt-6.2-astra:            {status: off,     bestRoles: [], retireDate: null, replacedBy: gpt-6.3-astra}
gpt-6.1-terra:            {status: trial,   bestRoles: [], retireDate: null}   // bake-off candidate for mid/cheap writer
gpt-6-luna:               {status: trial,   bestRoles: [], retireDate: null}   // bake-off candidate vs hydrogen for cheap tier
gpt-5.6-luna:             {status: trial,   bestRoles: [], retireDate: "2026-12-23"}   // keep date; Luna NOT on the 5.6 retire list (secondary source), re-check before 12-23
gpt-5.6-sol:              {status: off,     bestRoles: [], retireDate: "2026-12-23", replacedBy: gpt-6.2-sol}
gpt-5.6-terra:            {status: off,     bestRoles: [], retireDate: "2026-12-23", replacedBy: gpt-6.1-terra}
claude-fable-5-2:         {status: trial,   bestRoles: [], retireDate: null}   // tier-A extra-pass reviewer, explicit pick only (A1/A5)
claude-fable-5-1:         {status: off,     bestRoles: [], retireDate: null, replacedBy: claude-fable-5-2}   // superseded; API retire not before 2027-09-01
claude-opus-5-5 / sonnet-5-5 / haiku-5-5: {status: active, bestRoles: [unchanged], retireDate: null}   // vendor retire "not sooner than" 2027-09-22 / 09-28 / 10-07
opencode-go/deepseek-v4-pro:      {status: trial, bestRoles: [], retireDate: null}   // 315 direct-API normal runs show $1.334/unit vs Sonnet $2.14; promote only after Go-pool runs exist
opencode-go/deepseek-v4.1-flash:  {status: trial, bestRoles: [], retireDate: null}
opencode-go/{glm-*,grok-4.7,kimi-*,qwen*,minimax-*,mimo*,hy4*,longcat-2.5,step-5,muse*}: {status: watch, bestRoles: [], retireDate: null}
```

## 5. Notes for the next run
- Not done: individual Gemini model-card pages, OpenAI launch post / changelog / deprecations page, Vertex pricing (page unreadable), MiniMax and Kimi per-token prices, any benchmark for Sonnet 5.5, Haiku 5.5, gpt-6.1-terra, gpt-6-luna, GPT-6.3 Astra, Go-only families.
- First hydrogen data will exist only after the `pricing.mjs` row lands and Pre-check routes there. Re-export `byProfile` then and compare `hydrogen` vs `neon-low` on `$/run` and first-try.
- AA Index numbers here are vendor- or aggregator-reported (not read on artificialanalysis.ai); treat as indicative.
