# Claude/Gemini-centric census · 2026-12-12 (@mod agnostic-audit)

Read-only census. No tests or builds run. Evidence = file:line in this worktree. Registry under audit: `server/provider-registry.mjs` (PROVIDERS, MODEL_FAMILIES, ROLE/TIER chains). Sizes: S = a string or literal; M = a branch or table; L = a flow or rule that needs the registry API.

Sweep scope: src/**, server/**, runner/**, cli/**, src-tauri/** (no provider names beyond a Rust comment), docs/ROLE_PACKS.md, docs/WORKFLOWS.md, and profile rule text in src/profiles.ts and server/profiles.mjs. There is no plugin/ or android/ directory. AGENTS.md, CLAUDE.md and docs/LEAD_RULES.md do not exist in this repo.

## UI (src/)

| # | file:line | surface | what is hardcoded | user-visible effect | fix sketch | size |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | src/profiles.ts:259, :272 (+ server/profiles.mjs:243, :255) | UI | DEFAULT_PROFILES has exactly one Brainstorm profile per provider: "Brainstorm - Claude", "Brainstorm - Gemini". No Codex or OpenCode Brainstorm profile exists anywhere in src or server. | New Squad "Start a Buddy" shows only two chips; the same two chips appear in every other Buddy picker. | Generate one Brainstorm (and Lead) profile per registry provider from provider-registry.mjs PROVIDERS; add a profiles-list API the UI reads. | L |
| 2 | src/NewSquadModal.tsx:147-149 | UI | Fallback chip list `[{name:"Brainstorm - Claude"},{name:"Brainstorm - Gemini"}]` when no brainstorm profile loads. | The exact two-button dialog in the owner's screenshot. | Delete fallback; render from the registry-derived list (row 1). | S |
| 3 | src/PinIdeas.tsx:342 | UI | Same two-name fallback. | Pin idea Buddy picker shows two chips. | Read the same profile list hook as row 1. | S |
| 4 | src/PinRail.tsx:297 | UI | Same two-name fallback. | Pin rail Buddy list shows two chips. | Same as row 3. | S |
| 5 | src/pins.ts:259 | UI | `DEFAULT_PIN_PROFILE = "Brainstorm - Claude"`. | New pins always default to Claude. | Default = first active brainstorm profile from registry (or the last-used one). | S |
| 6 | src/TeamActions.tsx:710 | UI | `useState("Brainstorm - Claude")` default. | Spawn form preselects Claude. | Same as row 5. | S |
| 7 | src/TeamSettingsModal.tsx:219 | UI | Default `"Lead - Claude"` when profiles are empty. | Lead picker defaults to Claude. | Registry default lead profile. | S |
| 8 | src/DrawerHeader.tsx:416-420 | UI | Counterpart map: `Lead - Claude <-> Lead - Gemini`, `Brainstorm - Claude <-> Brainstorm - Gemini`. | The header switch target can only ever be the other of two. | Replace with "same role, next active provider" from the registry. | M |
| 9 | src/DrawerHeader.tsx:481-486 | UI | `PROVIDER_OPTIONS` is a literal list of 4 providers with hard model defaults (`codex` model `"gpt-5.4"` at :485, `opencode` `"deepseek/deepseek-v4-pro"`). | Provider dropdown is hand-curated; codex opens on gpt-5.4 even though the CLI default is gpt-6.x (census headline 2). | Build from registry PROVIDERS plus the model rows' default (`status: active`). | M |
| 10 | src/DrawerHeader.tsx:504-512 | UI | `resolveProviderSwitchTarget` only builds profile names for `claude` and `antigravity-cli`; other targets get no profile. | Switching a Buddy to Codex or OpenCode never picks a role profile. | Profile name = `Brainstorm - <label>` from registry for every provider. | M |
| 11 | src/DrawerHeader.tsx:456-473 (`resolveSwitchedProfile` / provider switch) | UI | Two-way toggle: claude -> antigravity-cli and back only; the "⇄ Switch to Gemini" / "⇄ Switch to Claude" labels are hardcoded. | Header ⇄ button only ever offers Gemini or Claude, whatever the Buddy is running. | Label = "⇄ Switch to <next provider label>" from registry; pick next from the active list. | M |
| 12 | src/HandoffModal.tsx:191-193 | UI | Button text `⇄ Switch Provider (Claude ↔ Gemini)` and a two-way state toggle at :191. | Lead handoff can only target Claude or Gemini. | Lead-handoff target picker reads the registry lead list. | M |
| 13 | src/HandoffModal.tsx:62-70 | UI | Fallback lead profile ternary: `antigravity-cli` ? "Lead - Gemini" : "Lead - Claude"; model default ternary GEMINI_TOP_MODEL / "claude-opus-5-5". | A Codex or OpenCode lead hands off to a Claude lead. | Resolve by provider from the registry, not by ternary. | S |
| 14 | src/skyZonesLogic.ts:80-88 | UI | `OVERLORD_PROFILES = ["Lead - Claude", "Lead - Gemini"] as const` and a two-branch ternary at :88. | Sky-zone overlord slot can only show these two; any other lead collapses to Claude. | Type it as `string[]` from the registry; drop the ternary. | M |
| 15 | src/PhoneCockpit.tsx:207-215 | UI | `chooseDefaultProv(next: "claude" \| "gemini")` and `brainstormProfile`/`overlordProfile` ternaries. | Phone cockpit has a Claude/Gemini switch only. | Provider state as an id from the registry list. | M |
| 16 | src/PhoneCockpit.tsx:251-254 | UI | `nextDefault = antigravity-cli ? "gemini" : "claude"`; fallback profile ternary. | Phone switch flips between two providers. | Same as row 15. | S |
| 17 | src/PhoneCockpit.tsx:416-428 | UI | Segmented control with two buttons: `✶ Claude` (testid `phone-provider-claude`) and `◆ Gemini` (`phone-provider-gemini`). | Phone UI visibly has two provider buttons. | Render one button per active registry provider. | M |
| 18 | src/App.tsx:470-473 | UI | "PROVIDER SIGNALS" legend is a literal list: `✶ Claude`, `◆ Gemini`, `▲ DeepSeek`, `● Codex` (OpenCode and others missing). | Legend omits OpenCode-pool and other providers; labels drift from registry. | Generate legend rows from registry. | S |
| 19 | src/App.tsx:1847 | UI | `profile?.provider ?? (profileName === "Lead - Gemini" ? "antigravity-cli" : "claude")`. | Unknown lead profile falls back to Claude. | Use registry lookup; no ternary default. | S |
| 20 | src/FirstRunModal.tsx:189 | UI | `canContinue = status.claude.installed \|\| status.gemini.installed`. | A user with only Codex or OpenCode installed cannot pass first run. | Gate on "at least one active provider installed" from registry. | M |
| 21 | src/FirstRunModal.tsx:217-244 | UI | Only two install rows: "Claude Code" (`id="claude"`) and "Gemini / Antigravity" (`id="gemini"`); copy "You need at least one of Claude Code or Gemini to continue." (:244). | No Codex or OpenCode install row; the copy names two providers. | Render one row per registry provider; generate copy. | M |
| 22 | src/RoleEditors.tsx:10-12 | UI | `PROVIDER_LABEL` = {claude, antigravity-cli, opencode}; `KNOWN_PROVIDERS` = same three. No codex. | Role editor shows raw id `codex` and cannot offer Codex for a role. | Read labels and list from registry. | M |
| 23 | src/usageHelpers.ts:28-35 | UI | Built-in `PROVIDER_LABEL` (claude, deepseek, codex, opencode, antigravity-cli, agy claude-gpt). Comment says registry first, this map is fallback. | Fallback labels only show if getUsage() omits the registry row. | Delete fallback once getUsage always returns labels. | S |
| 24 | src/usageHelpers.ts:1688 | UI | `known` label map `{claude, gemini, dsp, codex, unknown}`; `gemini` key is not a registry id (`antigravity-cli` is). | Gauge label for the Gemini family can read "Gemini" only via this key alias; opencode-go and qwen pools fall to raw ids. | Use registry family labels (MODEL_FAMILIES.label). | S |
| 25 | src/usageHelpers.ts:1444, :1572 | UI | `SUB_LABEL` and pool title hardcode "3rd-party pool (Claude/GPT)" and its tooltip text. | Usage gauges show the Antigravity pool title; OK for that pool, but no label for the OpenCode-Go or Qwen pools. | Pool label from ROUTE_POOLS / registry. | S |
| 26 | src/UsageDashboard.tsx:1290 | UI | Tooltip "non-Claude cost may be missing" tied to a two-family premise. | Warns about non-Claude cost only. | Say "providers without a price row" and read pricing coverage per provider. | S |
| 27 | src/projectContext.ts:9-18 | UI | Provider-family function returns `"claude"` or `"gemini"` only; other providers fall through; label map has only claude and gemini. | Project context chips show two families. | Use MODEL_FAMILIES from registry (labels and match). | M |
| 28 | src/roleSpawn.ts:46 | UI | Text `"Arm: an alternating Sonnet/Gemini trial picked this model."` | Spawn reason for experiment arms names two models only. | Generate from the arm's registry row. | S |
| 29 | src/roleSpawn.ts:36 | UI | Shared text "Claude pool at 78%, soft line 70%" comes from server/spawn-reason.mjs; the "Claude" word is fixed. | Cap reason names only Claude. | Use the pool's registry label. | S |
| 30 | src/profiles.ts:844 | UI | Profile lookup ranking `(p.provider === "claude" ? 0 : 1)` prefers Claude when names tie. | Name lookup silently prefers Claude profiles. | Rank by active order from registry, not provider string. | S |
| 31 | src/profiles.ts:655-657 | UI | Role-only lookup: `lead` -> "Lead - Claude", `brainstorm` -> "Brainstorm - Claude" as first choice. | Any spawn that names only a role lands on Claude. | Registry default per role (stakes-independent); no hardcoded name. | S |
| 32 | src/profiles.ts:526-535 | UI | Alias map: "Lead - Opus", "Lead", "Buddy", "RiffBot" etc all -> Claude. | Legacy names resolve to Claude, which is correct for old profiles but hardcodes the target. | Keep as legacy data; mark OK for old profile names only (see OK list). | S |

Not audited line-by-line: src/useAgentConfig.tsx, src/ChangesPanel.tsx, src/HubBar.tsx, src/BoringAde.tsx, src/TeamActions.tsx beyond :710, src/AgentDrawer.tsx, src/paseo*.ts, src/runnerBridge.ts, src/boringHeaderStrip.ts, src/PinGrid.tsx, src/pinActions.ts, src/scheduleForm.ts. Each mentions Claude or Gemini (grep), so a follow-up sweep should check them.

## Server (server/)

| # | file:line | surface | what is hardcoded | user-visible effect | fix sketch | size |
| --- | --- | --- | --- | --- | --- | --- |
| 33 | server/profiles.mjs:215-275 | server | Same two Brainstorm and two Lead profiles as src/profiles.ts (rows 1-2); also "Spec - Opus" worker. | Server-side defaults create the same two chips. | Generate defaults from registry PROVIDERS. | L |
| 34 | server/profiles.mjs:130-133 | server | `DEFAULT_NOTES_MAP` notes: Brainstorm - Gemini note "the failover when Claude is capped". | Agent note text makes Gemini the only failover story. | Derive failover wording from ROLE_PROVIDER_CHAINS. | M |
| 35 | server/profiles-v2.mjs:42-44 | server | v2 role map `lead: {claude, antigravity-cli, opencode}`, `brainstorm: {claude, antigravity-cli, ...}`. No codex key. | v2 profile model cannot hold a Codex Lead or Buddy. | Build map from registry rows. | M |
| 36 | server/provider-failover.mjs:92-95 | server | `COUNTERPART_PROFILES` legacy two-way map (Lead, Brainstorm, Review, Check/Pre-check). | Legacy failover only; comment says read-only until P5f. | Remove once P5f removal is done. | S |
| 37 | server/provider-failover.mjs:116-134 | server | `BUILTIN_FALLBACK_PROFILES`: Lead/Brainstorm Claude + Gemini pairs; worker profiles Claude only. | Used when the profile file is missing; a fresh install with no file gets two Buddies. | Generate from registry. | M |
| 38 | server/provider-failover.mjs:177-180 | server | Legacy `ROLE_FAILOVER_CHAINS`-style table: Lead and Brainstorm, two-way plus DSP. | Read-only legacy routing for old profile names. | Delete with the legacy table. | S |
| 39 | server/role-route.mjs:42-53 | server | Per-role mode/effort tables keyed only by `claude` and `"antigravity-cli"`. | Codex and OpenCode rows fall to defaults; mode for a Codex Buddy comes from Claude's "auto". | Key by registry provider id; read mode from PROVIDERS modes. | M |
| 40 | server/role-route.mjs:148-169 | server | Literal per-profile routing table (`"Lead - Claude": {provider:"claude", model:"claude-opus-5-5"}`, etc.) with about 20 rows, all Claude or Gemini except DSP. | Spawn routing for named profiles is frozen to these two providers. | Read routing from registry bestRoles (B1/R2 plan). | L |
| 41 | server/role-route.mjs:178-196 | server | Per-profile failover chains typed by hand (Claude <-> Gemini, then DSP). | Failover order cannot include Codex. | Read ROLE_PROVIDER_CHAINS from registry. | M |
| 42 | server/spawn-route.mjs:53 | server | `ROUTE_FAMILIES = ["claude","antigravity-cli","opencode",AGY_CLAUDE_FAMILY]`. No codex. | A Codex route family is invisible to route resolution. | Derive from MODEL_FAMILIES `routes`. | M |
| 43 | server/route-override.mjs:31 | server | `LADDER_FAMILIES = new Set(["claude","antigravity-cli","opencode",AGY_CLAUDE_FAMILY])`. No codex. | Route overrides for GPT ids are rejected as not on the ladder. | Derive from registry (rows with `bestRoles`). | M |
| 44 | server/stakes-ladder.mjs:13-23, :100-112 | server | Ladder tables keyed by `claude`, `antigravity-cli`, `opencode`, `agy-claude`. No `codex` key. | Stakes tiers never pick a GPT model. | Add codex row once census S5 lands; read keys from registry. | M |
| 45 | server/brainstorm.mjs:885-902 | server | Restart/switch fallback: `rawOldProvider.startsWith("antigravity") ? "Brainstorm - Gemini" : "Brainstorm - Claude"`; two-way ternary for the profile name. | A Codex Buddy restart is put on Claude (or Gemini). | Profile = `Brainstorm - <registry label>` for the provider. | M |
| 46 | server/brainstorm.mjs:976 | server | `modeId` ternary on `antigravity-cli` vs "auto". | Non-Gemini Buddies get "auto" mode even on Codex or OpenCode. | Read mode from registry. | S |
| 47 | server/lead-handoff.mjs:568 | server | `literalFallback = isAgy ? "Lead - Gemini" : "Lead - Claude"`. | Lead handoff with no matching profile resolves to Claude or Gemini only. | Registry lookup by provider. | S |
| 48 | server/mcp/tools.mjs:1167-1169 | server | Restart-buddy helper: `claude*` -> "Brainstorm - Claude", `gemini*`/`antigravity*` -> "Brainstorm - Gemini", else throw "(use claude or gemini, ...)". | MCP `restart_buddy` rejects Codex and OpenCode providers with an error that names only two. | Map from registry; error text from registry. | M |
| 49 | server/first-run.mjs:31-86 | server | `findClaude` and `findGemini` are the only probes. No codex or opencode probe. | Setup status never reports Codex or OpenCode installed; feeds row 20. | Probe every registry provider's CLI. | M |
| 50 | server/spawn-reason.mjs:71 | server | `PROVIDER_DISPLAY_NAME = {claude, "agy-claude", "antigravity-cli", opencode}`. No codex. | Codex spawn reasons show raw provider id. | Read `label` from registry. | S |
| 51 | server/review-writer.mjs:5-14, :678-690, :709 | server | claude-cross rule: a Claude reviewer for Claude-written work only when gemini AND opencode are both capped (comments at :678). :709 says "Claude only: a Gemini or DeepSeek writer is never reviewed by its own family under this rule". | GPT-written work has no cross-family rule; cross-review is defined only for Claude. | Generalise claude-cross to family-cross from MODEL_FAMILIES (`reviewLines`, cap families). Code already computes cap families from the registry (:748); the rule shape is still Claude-only. | L |
| 52 | server/review-writer.mjs:746-748 | server | `CLAUDE_CROSS_CAP_FAMILIES = crossCapFamilies("claude")`. Reads the registry. | OK for this row; the Claude-only shape is row 51. | (none) | S |
| 54 | server/spawn-route.mjs:395-401 | server | `family === "claude"` special cases: `directClaude`, `claudeCross` info field. | Cross info only for Claude. | Generalise with row 51. | M |
| 55 | server/limits-read.mjs:115 | server | `POOL_ROW_FAMILIES` maps only `antigravity-cli/claude-gpt`. | Usage pool mapping OK for the Antigravity pool; OpenCode-Go and Qwen pools are dropped unless named in ROUTE_POOLS. | Read from ROUTE_POOLS. | S |
| 56 | server/exp6-arm.mjs:29-37, :75-76 | server | Experiment arms `sonnet`, `neon`, `flash`, `carbon`, `dsp` with hardcoded profile names and cap-family lists. | Harness only; no user-visible surface. | Keep, mark experiment-only. | S |
| 57 | server/art-duet.mjs:7-8 | server | Art duet is fixed to "Art Painter - Opus" <-> "Art Director - Gemini". | Spawning one starts exactly this pair. | Keep as a named duet; document it is Claude+Gemini by design. | S |
| 58 | server/legacy-profile-roles.mjs:14-17, server/profile-aliases.mjs:7-16 | server | Legacy name maps: bare "Lead", "Brainstorm", "Buddy", "RiffBot" -> Claude. | Old names resolve to Claude. | Keep (legacy); OK for old names. | S |
| 59 | server/hooks/agent-duties.ts:2746 (comment) | server | Comment names the "Lead - Claude" to Gemini failover case. Logic not audited. | None directly. | Audit the hook's failover branch in a follow-up. | S |
| 60 | server/mcp/tools.mjs:238 (comment) | server | Comment on findProfile alias to "Lead - Claude". | None. | Clean with row 32. | S |

## Runner (runner/)

| # | file:line | surface | what is hardcoded | user-visible effect | fix sketch | size |
| --- | --- | --- | --- | --- | --- | --- |
| 61 | runner/runner.mjs:355 | runner | `DEFAULT_TURN_CAPS = {claude:12, gemini:4, antigravity:3, other:4}`. Codex and OpenCode fall to `other`. | Turn caps for a GPT run use the generic cap, not a provider one. | Key caps by registry provider id. | M |
| 62 | runner/runner.mjs:516-521 | runner | `providerFamily()` returns 'claude' / 'gemini' / 'antigravity' / 'other'. Codex and OpenCode both become 'other'. | Any consumer of providerFamily treats GPT and DeepSeek as one bucket. | Return the registry family id (MODEL_FAMILIES key). | M |
| 63 | runner/runner.mjs:315 | runner | `defaultAdapters()` hardcodes `{claude: createClaudeAdapter}`; the ACP providers come from `acpProviderIds()`. | OK for the Claude adapter (see OK list); Codex is reached through ACP. | Confirm codex is in acpProviderIds (census says codex-acp runs). | S |
| 64 | runner/measure.mjs:12-13 | runner | Default providers `claude,opencode`; default model `claude-haiku-5-5`. | Dev measurement tool default. | Default to registry list. | S |
| 65 | runner/adapters/pricing.mjs:12-36 | runner | Price rows only for gemini-*, claude-fable-5-2 and similar. No `gpt-6*` row (census headline 4). `gpt-5.4-mini` falls to the `gpt-5` row. | GPT-6 runs have no cost. | Add rows; the registry `priceRef` field should point here. | M |
| 66 | runner/adapters/claude.mjs:28, runner/runner.mjs:2898-2905 | runner | Claude-only effort and permission-mode validation. | Correct for the Claude CLI adapter; see OK list. | (none) | S |

## CLI (cli/)

| # | file:line | surface | what is hardcoded | user-visible effect | fix sketch | size |
| --- | --- | --- | --- | --- | --- | --- |
| 67 | cli/vs.mjs:608 | cli | Help text: `vs buddy restart ... [--provider claude\|gemini]`. | `vs --help` lists only two providers. | Generate the list from registry. | S |
| 68 | cli/vs.mjs:2476 | cli | Usage error `(use claude or gemini, or --profile ...)`; the verb rejects any other `--provider`. | `vs buddy restart --provider codex` fails with a two-provider message. | Accept registry ids; error text from registry. | S |
| 69 | cli/vs.mjs:3432 | cli | `agy-claude` kill-switch comment. | OK: the agy-claude route is a real registry pool. | (none) | S |

## Rule and prompt text (injected into agents, docs)

| # | file:line | surface | what is hardcoded | user-visible effect | fix sketch | size |
| --- | --- | --- | --- | --- | --- | --- |
| 70 | server/profiles.mjs:76 (lead pack); server/profiles.mjs:142 (second copy) | rules | "Review: spawn Review on a different provider family than the writer. Claude work → Review (Gemini; if Gemini is capped the review waits... unless opencode is capped too...). Gemini work → Review with provider=claude. DeepSeek work → Review (Gemini)..." | Every lead gets a rule that names only the Claude/Gemini/DSP triangle. GPT-written work has no rule. | Render the review table from MODEL_FAMILIES `reviewLines` and cap families. | L |
| 71 | src/profiles.ts:183 (client copy of the lead-pack Review rule) | rules | Same Claude/Gemini/DSP text. | Same as row 70. | Same as row 70. | M |
| 72 | src/profiles.ts:403 (Review - Sonnet brief) | rules | "Claude-family reviewer (Review with provider=claude): 1. Primary reviewer for Gemini-written work. 2. DeepSeek work when Gemini is capped ..." | Worker brief names Gemini and DeepSeek only. | Generate from registry review table. | M |
| 73 | src/profiles.ts:419 (Review - Gemini brief) | rules | "Primary reviewer for all Claude-written work (Tier A and B) and all DeepSeek work. ... Never reviews Gemini-written work." | Worker brief names two families. | Same as row 72. | M |
| 74 | src/profiles.ts:432 (Pre-check brief) | rules | "Cheap cross-family checker, used only when Gemini is capped or down: 1. First-pass review of DeepSeek work. 2. The claude hop of Pre-check..." | Pre-check fallback is Gemini-centric. | Generate. | S |
| 75 | src/profiles.ts:254 (Lead - Gemini note) | rules | "Your planning docs are Gemini-written, so Review with provider=claude reviews them." | Lead note teaches a Gemini-only review hop. | Generate per provider or drop. | S |
| 76 | src/profiles.ts:281 (Brainstorm - Gemini note; mirror at server/profiles.mjs:133) | rules | "Brainstorm on Gemini: the failover when Claude is capped..." | Note assigns failover role to Gemini. | Generate from ROLE_PROVIDER_CHAINS. | S |
| 77 | src/profiles.ts:372 (Work Order - DSP brief) | rules | "mechanical work goes to Implement at stakes=mechanical: Gemini Flash, then Claude Haiku". | Mechanical routing text names two models. | Generate from stakes-ladder. | S |
| 78 | src/profiles.ts:504 (Senior Reasoning brief) | rules | "cheap-tier (Gemini Flash / Claude Haiku) output passes ..." | Escalation text names two models. | Generate. | S |
| 79 | src/profiles.ts:526-535 | rules | Alias map "Builder - Gemini", "Reviewer - Gemini", "Art - Gemini", "Lead - Opus". | Legacy aliases; OK for old names. | Keep. | S |
| 80 | src/profiles.ts:151 and :142 (R-rule text) | rules | "Routing: spawn by role name...". Mentions Gemini Flash in the stakes ladder. | Minor. | Generate. | S |
| 81 | docs/ROLE_PACKS.md:25 | rules | Heading "## Antigravity (Gemini)". | Doc only. | Rename to the registry provider id section. | S |
| 82 | docs/WORKFLOWS.md:38 | rules | Example trigger "claude is capped". | Doc only. | Reword to "<provider> is capped". | S |

Rule text is in src/profiles.ts (client copy) and server/profiles.mjs (server copy); both must change together, so the registry-generated text should be one function used by both.

## Tests that pin the two-provider world

| # | file:line | surface | what is hardcoded | user-visible effect | fix sketch | size |
| --- | --- | --- | --- | --- | --- |
| 83 | server/hooks/agent-duties-e2e.test.ts:45-62, :1105-1358 | tests | Fixture profiles are exactly Brainstorm-Claude, Brainstorm-Gemini, Lead-Claude; failover tests assert Claude -> Gemini. | Tests will keep the two-provider shape alive. | Parametrise over registry providers. | M |
| 84 | server/hooks/spawn-prompt-hygiene.test.ts:35-37 | tests | Role-name cases `["lead","Lead - Claude"]`, `["brainstorm","Brainstorm - Claude"]`. | Narrow; mostly OK. | Add Codex case. | S |
| 85 | test/, server/, src/ test files | tests | 41 test files contain `"Brainstorm - Claude"` or `"Brainstorm - Gemini"` literals (grep count, not every file read). | Each one pins the names above. | Triage in the follow-up with rows 1-80. | L |

## Shared root causes

1. **No registry API for the UI.** Labels, provider lists, chips, pills and legends are copied into src/ (rows 9, 18, 22, 23, 24, 27, 50). Fix: a `providers`/`profiles` endpoint that returns the registry rows, and a single client hook the components call.
2. **Default profiles are hand-written, two per role.** src/profiles.ts:225-285 and server/profiles.mjs:205-275 (rows 1, 33) feed every chip list and every role-only lookup. Fix: generate one Lead/Brainstorm profile per active registry provider. This is the cause of the New Squad two-button dialog.
3. **Name convention "Lead - Claude" / "Brainstorm - Gemini" is parsed by regex.** Many ternaries (rows 13, 16, 45, 47) rebuild the name from the provider. Fix: look up the profile by role and provider id; do not build names.
4. **Two-way toggle concept.** The counterpart maps (src/DrawerHeader.tsx:416-420, server/provider-failover.mjs:92-95, src/profiles.ts:526-535) assume exactly one other provider. Fix: "next active provider in role chain".
5. **Review cross-family rule is shaped for Claude.** server/review-writer.mjs:678-709 (row 51) and the rule text (rows 70-74). The cap families already come from the registry (review-writer.mjs:748). Fix: one family-cross rule read from MODEL_FAMILIES, then regenerate the rule text from it.
6. **Family enumerations are literal Sets.** server/spawn-route.mjs:53, server/route-override.mjs:31, server/stakes-ladder.mjs, runner/runner.mjs:355 and :516. Fix: derive from the registry; add codex in one place.

## OK: adapter (not Claude/Gemini-centric; per-provider code is correct)

- runner/adapters/claude.mjs (Claude CLI driver, effort and permission modes at :28; runner/runner.mjs:2898-2905 validation).
- runner/adapters/acp.mjs:24 (agy transcript path) and the ACP driver generally.
- runner/limits.mjs:48, :129 (agy pool and state paths).
- runner/health-diag.mjs:84-92 (process-image probe for the claude binary).
- src/spawn-env.ts:17 (`CLAUDE_CODE_ENTRYPOINT` only for Claude).
- src/AllowRulesModal.tsx:70 and src/claudeConfigLogic.ts (Claude Code `.claude` settings and subagent format).
- src/contextSources.ts:192 (CLAUDE.md context source).
- server/lean-tools.mjs:37 (Claude-only lean tools flag).
- server/first-run.mjs:31-86 as a probe per CLI (the list is the gap, row 49; the probe itself is fine).
- server/providers-catalog.mjs (re-exports the registry).
- server/limits-read.mjs:110-115 (agy-claude pool mapping, a real registry pool).
- src/pixel.tsx:31-36 (avatar table already lists all eight providers).
- src/demo.tsx:315-317 (demo fixtures).
- Legacy alias maps: server/profile-aliases.mjs, server/legacy-profile-roles.mjs, src/profiles.ts:526-535 (old profile names only).

## Adjacent bug: clone-path hint shows a Windows backslash on Linux

Screenshot path "~/projects\Rekit" comes from:

- src/NewSquadModal.tsx:367-368: `Clones into {ghDir}` then `{ghSpec ? \`\\${ghSpec.split("/")[1]}\` : ""}`. The separator is a hardcoded `\\` literal, while `ghDir` is the host path.
- `ghDir` is set from `r.projectsDir` at src/NewSquadModal.tsx:181, which the server returns from server/git-api.mjs:391 (`return { repos, projectsDir }`) using the host's own POSIX path.

Cause: the join uses a fixed Windows separator at src/NewSquadModal.tsx:368. Fix: take the separator from the host path (contains "\\" ? "\\" : "/"), or let the server return the full clone destination. Same family as the placeholder at src/SettingsHome.tsx:302 and the fallback at src/NewSquadModal.tsx:172 (`C:\\Users\\you\\projects`), which is only a placeholder.


## P0 re-census 2026-12-13 (origin 876dd5ac)

Base: origin/master 876dd5ac (surveyed at 3286bd19, a later docs-only commit). Read-only grep/read on this worktree; no tests run. FIXED = the cited literal/branch is gone and the code reads the registry or a generated rule; OPEN = the hardcode is still present at the cited line.

| row | status | file:line | note |
| --- | --- | --- | --- |
| 1 | FIXED | server/coordinator-profiles.mjs:68; src/profiles.ts:236 | COORDINATOR_PROFILES is a flatMap over registry-ordered providers; DEFAULT_PROFILES spreads it. |
| 2 | FIXED | src/NewSquadModal.tsx:147 | `coordinatorChoices(useProfiles(), "brainstorm", preferred)`; the two-name fallback array is gone. |
| 3 | FIXED | src/PinIdeas.tsx:341 | Same `coordinatorChoices` hook. |
| 4 | FIXED | src/PinRail.tsx:300 | Same `coordinatorChoices` hook. |
| 5 | FIXED | src/pins.ts:260 | DEFAULT_PIN_PROFILE = `COORDINATOR_PROFILES.find(...)`, not "Brainstorm - Claude". |
| 6 | FIXED | src/TeamActions.tsx:708 | `buddyProfileOptions({ profiles, providers }, profileName)`; no useState("Brainstorm - Claude"). |
| 7 | FIXED | src/TeamSettingsModal.tsx:219 | `coordinatorChoices(..., "lead").selectedProfile`. |
| 8 | OPEN | src/DrawerHeader.tsx:420-437 | COUNTERPART_PROFILE_MAP still literal Lead/Brainstorm/Review Claude↔Gemini pairs. |
| 9 | OPEN | src/DrawerHeader.tsx:487-492 | PROVIDER_OPTIONS still a hand-written 4-provider list with literal models. |
| 10 | OPEN | src/DrawerHeader.tsx:513-540 | resolveProviderSwitchTarget still builds profiles only for claude / antigravity-cli. |
| 11 | OPEN | src/DrawerHeader.tsx:441-481 | oppositeProviderTarget is claude↔antigravity-cli with literal "Switch to Gemini/Claude" labels. |
| 12 | OPEN | src/HandoffModal.tsx:191-193 | Two-way toggle `prev === "Lead - Gemini" ? claudeProfile : "Lead - Gemini"`, label "(Claude ↔ Gemini)". |
| 13 | OPEN | src/HandoffModal.tsx:63 | `provider.startsWith("antigravity-cli") ? "Lead - Gemini" : claudeProfile`. |
| 14 | OPEN | src/skyZonesLogic.ts:81 | `OVERLORD_PROFILES = ["Lead - Claude","Lead - Gemini","Lead - Sonnet"]` still a literal list. |
| 15 | OPEN | src/PhoneCockpit.tsx:205-215 | `useState<"claude"\|"gemini">` plus profile ternaries. |
| 16 | OPEN | src/PhoneCockpit.tsx:252-256 | `switchTarget.provider === "antigravity-cli" ? "gemini" : "claude"`. |
| 17 | OPEN | src/PhoneCockpit.tsx:415-427 | Two hardcoded buttons phone-provider-claude / phone-provider-gemini. |
| 18 | FIXED | src/App.tsx:471-477 | Legend renders `signals.map(...)` (status/symbol/label from registry). |
| 19 | OPEN | src/App.tsx:1851 | `profileName === "Lead - Gemini" ? "antigravity-cli" : "claude"` ternary remains. |
| 20 | FIXED | src/FirstRunModal.tsx:191 | `canContinue = Boolean(status?.ready)`; server first-run.mjs:116 sets ready from any active installed registry provider. |
| 21 | FIXED | src/FirstRunModal.tsx:220-244 | Rows render `status.providers`; copy uses `activeLabels`, no Claude/Gemini literals. |
| 22 | FIXED | src/RoleEditors.tsx:14 | `provLabel = registryLabel(p, true)`, no PROVIDER_LABEL/KNOWN_PROVIDERS map. |
| 45 | OPEN | server/brainstorm.mjs:887-889 | `antigravity ? "Brainstorm - Gemini" : defaultClaudeCoordinatorProfile(...)` still a two-way ternary. |
| 46 | OPEN | server/brainstorm.mjs:968-971 | `modeId` still `antigravity-cli ? "accept-edits" : "auto"`. |
| 47 | OPEN | server/lead-handoff.mjs:572-573 | `isAgy ? "Lead - Gemini" : defaultClaudeCoordinatorProfile(...)`. |
| 48 | OPEN | server/mcp/tools.mjs:1238-1241 | `claude*`→Claude profile, `gemini*/antigravity*`→Gemini, throw "(use claude or gemini ...)". |
| 49 | FIXED | server/first-run.mjs:93-107 | `Object.entries(PROVIDERS).map(...)` probes every registry CLI (claude/agy/codex/opencode rows in CLI_SETUP). |
| 67 | OPEN | cli/vs.mjs:611 | Help text still `--provider claude\|gemini`. |
| 68 | OPEN | cli/vs.mjs:2482 | Usage error still `--provider claude\|gemini` (mirrored at server/mcp/tools.mjs:1241). |
| 69 | OK | cli/vs.mjs:3432 | agy-claude is a real registry pool; no hardcode to remove (unchanged from the original OK). |
| 70 | FIXED | server/profiles.mjs:79 | LEAD_NOTE_BODY uses `renderReviewRule()` (registry MODEL_FAMILIES via review-rule.mjs:162). |
| 71 | FIXED | src/profiles.ts:187 | Client LEAD_NOTE_BODY uses the same `renderReviewRule()`. |
| 72 | FIXED | src/profiles.ts:362 | Brief now `reviewerDutyText("claude")` (generated, review-rule.mjs:202); Gemini/DeepSeek-only prose gone. |
| 73 | FIXED | src/profiles.ts:378 | Brief now `reviewerDutyText("gemini")`. |
| 74 | OPEN | src/profiles.ts:391; server/profiles.mjs:171 | Check - Haiku brief still "used only when Gemini is capped or down ... The claude hop of Pre-check". |
| 75 | FIXED | server/coordinator-profiles.mjs:98 | Lead note appends `planningDocsReviewText(family)` built from the registry. |
| 76 | FIXED | server/coordinator-profiles.mjs:104-110 | Failover wording generated from `ROLE_PROVIDER_CHAINS.brainstorm` + coordinatorLabel. |
| 77 | OPEN | src/profiles.ts:331 | Work Order - DSP brief still "mechanical ... Gemini Flash, then Claude Haiku". |
| 78 | OPEN | src/profiles.ts:463 | Senior Reasoning brief still "cheap-tier (Gemini Flash / Claude Haiku)". |
| 79 | OPEN | src/profiles.ts:485-493 | Legacy alias map still literal (Lead - Opus → Claude, Builder/Reviewer - Gemini ...); by design for old names only. |
| 80 | FIXED | src/profiles.ts:184; server/profiles.mjs:76 | Routing text now "stakes picks the model and effort from the tier ladder"; no Gemini Flash. |

FIXED 19 · OPEN 21 · OK 1 (41 rows: #1-22, #45-49, #67-80).
