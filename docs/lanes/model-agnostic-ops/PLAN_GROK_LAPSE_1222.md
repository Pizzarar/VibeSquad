# Grok-lapse plan (idea-3169)

Status: PLAN ONLY, 12-22 (r1 fixes after Sol Review rn-ce7df2f7b68d FAIL 0/6/1). No code, registry, `vs profiles chain set`, `providers.disabled` or `vs cap` writes. Those stay owner / Overlord. `grok-sub` cap and modes are untouched by this plan.
Owner 12-21: "We aren't subbing to grok that's final. Gemini main provider with swap between Claude n gpt" (PROVIDER_MIX_LADDER_1221.md:4, beb7bc44 on origin/master).
Owner correction ~7:25 PM ET 12-21: "grok isnt gone we jsut arent resubbing" (PROVIDER_MIX_LADDER_1221.md:5, beb7bc44 on origin/master).
So: Grok stays usable until the sub lapses. Only the lapse is planned here.

## 1. Lapse date: UNKNOWN

| Source | Result |
| --- | --- |
| `grok usage --json` (read-only) | `plan: Premium`, `period: weekly`, `usedPercent: 33.53`, `resetsAt: 2026-12-24T12:32:11Z` (7:32 AM ET 12-24). This is the **weekly meter reset**, not a renewal or expiry date. No lapse field. |
| `vs log` grep (grok sub / renew / lapse / resub) | No entry **in the window `vs log --since-me` returned** (not a full-history search). |
| docs/lanes/model-agnostic-ops/*.md, docs/PLAN_*.md | No renewal or lapse date. Only the owner's "arent resubbing" (PROVIDER_MIX_LADDER_1221.md:5). |
| `grok-sub` cap | `vs cap list`: `grok-sub: cli cap (2026-12-21T23:59:01.646Z) [same cap as grok]` (6:59 PM ET 12-21). **Update 12-22:** owner approved 9:26 PM ET to uncap Grok for Tier A reviews until the paid sub lapses, then re-cap; Hub52 cleared the `grok` + `grok-sub` caps. |

**To get it:** needs-you `ny-1ce3dcc4d6a46d1d0e28` (replaces `ny-9680f2377dffe0651966`, whose "first auth failure triggers it" text this plan supersedes: an auth failure only prompts a "verify access" check, section 5). Lean = date from the xAI/SuperGrok billing page.

**Trigger = confirmed subscription expiry only:** the owner's answer or the billing page date, reached. Nothing else fires the cut (section 5).

## 2. Census: where Grok sits today

| # | Place | Grok today | Evidence |
| --- | --- | --- | --- |
| a | Review ladder (`vs profiles`) | `Review · … > codex=gpt-6.2-sol/medium > grok-sub=grok-4.7/medium` (last rung) | `vs profiles` Review line; `ROLE_PROVIDER_CHAINS = routing.roles` (`server/provider-registry.mjs:1112`), built by `routingTables` (`:1048`) |
| a2 | **Stored** Review chain | `~/.vibesquad/profiles.json` `roles.review.providers` = `[antigravity-cli, agy-claude, claude, opencode-go, codex, grok-sub]`, `providersExplicit: true`. Explicit chains are never upgraded from registry defaults: only non-explicit exact copies are (`server/profiles-v2.mjs:323`, `:331`). A registry change alone leaves `grok-sub` in this chain. | profiles.json read 12-22 |
| b | Review `bestRoles` | `grok-4.7`: review mid/normal medium, plus `top`, `tierA-security`, `tierA-invariant` at `high` | `server/provider-registry.mjs:904-911` |
| c | Tier ladder | `grok-sub: grok-4.7/high [active] \| grok-4.7/medium [active] \| -` | `vs profiles` tier ladder |
| d | Trial (explicit picks) | `grok-sub/grok-4.6`, `grok-sub/grok-4.5` (`trial`) | `vs profiles` Trial line; `server/provider-registry.mjs:912-913` |
| d2 | Explicit Lead path | `allowExplicitLead: true` (idea-2976): an explicit pin can run Grok as Lead; not in `ROLE_PROVIDER_CHAINS.lead` | `server/provider-registry.mjs:889` |
| e | Other ladders | Not in Lead, Brainstorm, Planner, Implement, UX Review, Pre-check, Art chains | `vs profiles`; `ROUTE` rules `server/provider-registry.mjs:1343`, `:1365` |
| f | Provider row `grok` | `capPool: GROK_SUB_POOL`, `turnCap: 2`, `readOnlyWorker: true`, `roleModes: { review, pre-check: default }`, `readOnlyModes: ["ask"]`, `modes: default, ask` | `server/provider-registry.mjs:863-892` (`modes` at `:892`) |
| g | Sub pool | `GROK_SUB_POOL = "grok-sub"`, `lineageStrict: true`, `quotaMatchers: ["grok-sub"]`, `keys: []` | `server/provider-registry.mjs:26`, `:949` |
| g2 | Grok lineage | `MODEL_FAMILIES.grok`: `routes: [opencode-xai, grok-sub]`, lines `4.20 … 4.7` | `server/provider-registry.mjs:379-385` |
| h | `grokSubRow grok-4.7` | `status: "active"`, `privacyDecision` (owner 12-18, idea-2815); `zdr: false` / `privacyUnverified: true` come from the `grokSubRow` helper | row `:904`; helper `:101-106` (`zdr: false` at `:103`) |
| i | Conference guest seat | `oneShotGuest` grok-4.7; seat discovery lists active/trial rows with availability | `server/provider-registry.mjs:902`; `guestSeats` `server/council-ask.mjs:313`; `src/conferenceLaunch.ts:104` (unavailable label) |
| i2 | Grok-preferred skill preflight | skill with no `preferred` defaults its seat selector to the grok-sub family | `server/vs-skills.mjs:119` |
| j | opencode-xai (pay-as-you-go API, separate pool) | `xaiRow` (`:94`): 4.20 x3 `off`, `grok-4.3`/`4.5`/`4.6` `watch`, `xai/grok-4.7` `off`; `opencode-go/grok-4.7` `off`; settings `opencode-xai: off` | `server/provider-registry.mjs:826-833` |
| k | Limits / usage | `GROK_USAGE_STATE_FILE`, `grokUsageState`; usage watcher polls `grok usage` while `VS_GROK_USAGE != 0`, regardless of row status | `server/limits-read.mjs:9`, `:228`; `startGrokUsageWatcher` `server/serve.mjs:608` |
| l | Failover | unknown usage blocks automatic `grok-sub`; explicit picks pass (`blocked = !opts.explicitPick`) | `server/provider-failover.mjs:946-953` |
| m | Review eligibility | candidates walk `reviewRuleFor` order per writer set | `server/review-eligibility.mjs:39-50` |
| n | Refusal rule | Tier A with no independent reviewer refused | SPEC.md:140 |
| o | Limit-message capture | `GROK_SUB_QUOTA_RE` placeholder, reason `grok-sub limit (workaround)` | `server/backend/runner-backend.mjs:938-942` |
| o2 | Login check | `requireGrokLogin`: missing/expired `~/.grok/auth.json` refuses the start | `runner/adapters/acp.mjs:274` |
| p | Cap | Historical: `grok-sub` cli cap 12-21 23:59Z, `grok` same cap. Cleared by Hub52 on owner approval (row 15 above); `vs cap list` now shows no Grok key | `vs cap list` |
| q | Settings | `profiles.json` `modes["grok-sub"] = "manual-only"`: no automatic selection anywhere (`server/headroom-spill.mjs:34-36` skips `manual-only` unless explicit) | profiles.json:12 |
| r | Reviewer guidance | `renderReviewRule` still says "Sol, Neon, Opus and Grok Build 4.7 can review automatically at Tier A" | `server/review-rule.mjs:159` |
| s | Docs | SPEC.md:17 (guest row), :19 (Grok Build ACP row), :140-141; PROVIDER_MIX_LADDER_1221.md:67, :83; ROLE_FIT_MAP.md:81 (`opencode-go/grok-4.7` only) | files cited |

**Conflict (registry default vs effective settings):** the registry default gives `grok-4.7` Review `bestRoles` incl. `top` / `tierA-*` at `high` (`:908-910`), and `review-rule.mjs:159` advertises automatic Tier A Grok. The effective settings set `grok-sub: manual-only` (row q), which already removes it from every automatic pick, matching the owner's "review-only, manual-only" (PROVIDER_MIX_LADDER_1221.md:83). Live evidence also argues against automatic Grok: idea-3084, grok CLI ACP cancels the turn on a rejected command and Review/Pre-check runs returned no verdict (task `grok-review-upstream-wait`). Effective state = manual-only; Conference seat availability (row i) is kept until lapse. No plan step puts Grok back on the automatic Tier A rung; that would need a separate authorized routing change. **Until lapse (owner ~9:26 PM ET 12-21 (relay 2026-12-22T02:32Z)):** Grok may do Tier A reviews only as explicit pins under Overlord override refs (e.g. Hub144 grok-4.7); manual-only mode stays.

## 3. At lapse: what changes

1. **Registry (owner or Overlord change, reviewed; the lane only proposes the diff):** remove `bestRoles` from `grok-4.7` (row b), set it `off` (row h); set `grok-4.6` / `grok-4.5` `off` (row d). Drop `allowExplicitLead` or leave it inert (no active row). Keep the `grok` provider row, `GROK_SUB_POOL` and the lineage entry (rollback; no deletes).
2. **Stored chain (owner or Overlord only):** because `roles.review.providersExplicit: true` (row a2), record the current stored order, then run `vs profiles chain set review antigravity-cli agy-claude claude opencode-go codex`. Result: `agy neon > agy-claude sonnet > claude sonnet > opencode-go kimi > codex sol/medium`.
3. **Guidance:** drop "Grok Build 4.7" from `review-rule.mjs:159` in the same owner/Overlord change.
4. Conference seat (row i) and skill preflight (row i2): discovery skips `off` rows (`council-ask.mjs:319`), so Grok drops out of the seat list once no row is active; verify, no separate edit.
5. `opencode-xai` (row j) is a separate metered pool and stays as is (`off` / `watch`, settings `off`).

## 4. Tier A independence after the cut

Matrix (`server/review-eligibility.mjs:39`, `reviewRuleFor`): Claude writers -> Gemini, GPT. Gemini writers -> Claude, GPT. GPT writers -> Gemini, Claude. Grok is not needed by any cell (it is manual-only today).

| Writer | Eligible after cut | If Codex and both Claude pools (`claude`, `agy-claude`) are capped |
| --- | --- | --- |
| Claude | Gemini, GPT | Gemini still reviews |
| GPT | Gemini, Claude | Gemini still reviews |
| Gemini | Claude, GPT | **no independent reviewer -> refused (SPEC.md:140)** |

Only Gemini writers lose Tier A review in that case (risk R1).

## 5. Who does what, and the trigger

| Step | Who | Trigger |
| --- | --- | --- |
| Get the lapse date | owner (needs-you `ny-1ce3dcc4d6a46d1d0e28` open) | Now |
| Registry change + guidance line (section 3.1, 3.3), and its rollback | Owner or Overlord only (lane may draft the diff on request); reviewed before merge | Confirmed expiry |
| Stored chain update (section 3.2), record prior order first | Owner or Overlord only | Same day as the merge |
| Re-cap `grok` + `grok-sub` (owner decided 12-22: re-cap at lapse) | Owner or Overlord only (lane pings the Overlord at the confirmed time) | At the confirmed lapse time |
| Verify (section 6) | Lane, read-only | After both changes |

**Trigger:** confirmed subscription expiry (owner answer or billing-page date reached). Not an auth or quota error:
- a weekly/resettable quota hit (`runner-backend.mjs:938`, `resetsAt` weekly) and
- a missing or expired local login (`requireGrokLogin`, `runner/adapters/acp.mjs:274`)
only prompt a **"verify access" check** (owner looks at the billing page or re-logs in). They never fire the cut.

## 6. Verification (after the cut)

- `vs profiles`: Review line ends `codex=gpt-6.2-sol/medium`; no `grok-sub` in tier ladder or Trial line.
- `profiles.json` `roles.review.providers` has no `grok-sub`.
- Tier A: walk the section 4 matrix with `review-eligibility` for each writer family (Claude, GPT, Gemini) at both `tierA-security` and `tierA-invariant`. The `vs profiles` display alone is not enough: it ranks rungs at `stakes: "normal"` only (`cli/vs.mjs:1927-1931`).
- Conference seat list has no Grok entry at all (`off` rows are skipped, `council-ask.mjs:319`); Grok-preferred skill preflight recommends another available seat.

## 7. Table: blocks

| Block | Touches | Clashes with | Type |
| --- | --- | --- | --- |
| B1 Lapse date | owner, needs-you `ny-1ce3dcc4d6a46d1d0e28` | none | Prerequisite: confirmed expiry (no date found in the sources searched, section 1) |
| B2 Review chain removal | registry `:1112`; stored chain `profiles.json` (`profiles-v2.mjs:323`) via owner/Overlord `vs profiles chain set` | `provider-mix-ladder-1221` (provider-registry.mjs, role-route.mjs); `3138-fu1` (provider-registry.mjs) | Root cause (when expiry is verified and both registry and stored order are updated) |
| B3 Tier A reviewer gap | SPEC.md:140, `review-eligibility.mjs:39` | `3138-fu3-trial-arm`; `loosen-2951-2952-2953` (risk-classifier, agent-duties) | Verification / consequence (Gemini writers only, section 4) |
| B4 Registry rows to off + guidance | `provider-registry.mjs:904-913`, `review-rule.mjs:159` | `xai-pool-followups`, `grok-review-upstream-wait`, `grok-sub-rescore`, `bakeoff-grok-e0` | Root cause (when expiry is verified and both registry and stored order are updated) |
| B5 Cap | `vs cap list` (`grok-sub`, `grok`), cleared 12-22 by Hub52 on owner approval | Tier A pins under Overlord refs until lapse | Workaround (manual block). Re-cap at the confirmed lapse time (owner 12-22); a re-cap stops pinned Grok reviews. Close once B4 lands (rows `off` make the cap moot) |
| B6 Usage-unknown fail-closed | `provider-failover.mjs:946-953` | stale usage after lapse | Existing behavior: blocks automatic picks; explicit picks pass (`:952`, `blocked = !opts.explicitPick && !policyOnly`), harmless once rows are `off` |
| B7 Limit-message capture | `runner-backend.mjs:938-942` | lapse message format unknown | Workaround (placeholder regex). Named follow-up: `capture-grok-sub-limit-message` (close as moot at lapse) |
| B8 Docs | SPEC.md:17, :19, :140-141; PROVIDER_MIX_LADDER_1221.md:67, :83 | none (P1 landed beb7bc44) | Docs follow-through |
| B9 Privacy / rescore tasks | `verify-grok-sub-privacy`, `grok-sub-rescore`, `capture-grok-sub-limit-message` | none after lapse | Follow-up disposition (close as moot at lapse) |
| B10 Usage watcher | `serve.mjs:608` keeps polling `grok usage` after the cut | none | Follow-up: owner sets `VS_GROK_USAGE=0` or a later code change stops it when no row is active (task to add: `grok-usage-watcher-off`) |

## 8. Risks and rollback

| # | Risk | Mitigation |
| --- | --- | --- |
| R1 | Gemini-written Tier A has no reviewer if Codex and both Claude pools are capped (section 4) | Confirm capacity before the cut. No Grok fallback on the Tier A rung (would need a separate authorized routing change) |
| R2 | A weekly quota hit or expired local login is mistaken for the lapse | Treat as "verify access" only (section 5) |
| R3 | Usage meter goes stale and blocks automatic Grok (`provider-failover.mjs:946`) | Harmless; Grok is already manual-only and rows go `off` |
| R4 | Owner renews later | Rollback below |
| R5 | Doc drift: code advertises Tier A Grok (`review-rule.mjs:159`, `bestRoles`), settings say manual-only | B4 + B8 fix both at the cut |

**Rollback:** owner or Overlord runs `git revert <lapse commit>` on master (owner-approved push), then owner/Overlord restores the **prior stored Review order** recorded in step 3.2 with `vs profiles chain set review antigravity-cli agy-claude claude opencode-go codex grok-sub`. Cap cleared again by owner/Overlord if renewed (`vs cap`). No data loss: rows are kept.

## Evidence commands (read-only, 12-22)
- `grok usage --json`: `resetsAt 2026-12-24T12:32:11Z`, `plan Premium`, `usedPercent 33.53`.
- `vs profiles`, `vs profiles --roles --json`, `vs cap list`; `~/.vibesquad/profiles.json` (`modes`, `roles.review`).
- `vs log --since-me` grep: no lapse entry in the returned window.
- `git merge-base --is-ancestor beb7bc44 origin/master`: yes (P1 landed as beb7bc44).
