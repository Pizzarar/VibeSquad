# PLAN: Gemini-main role ladder, Claude/GPT swap (post-Jan-1) — 12-21

Lane: @mod · Lead: current (`vs who lead`, Mod35 at writing) · Replaces the "no-Claude ladder draft" (task grok-lead-verdict-1226, parked). Memory: provider-mix-1221.
Owner 12-21 final (via Hub, verbatim): "We aren't subbing to grok that's final. Gemini main provider with swap between Claude n gpt". Grok stays review-only on the existing sub (manual-only, idea-3084); no Grok upgrade, no Grok Lead (idea-2976 verdict dropped).
Earlier owner note 12-21 10:40 PM ET (Hub47): Claude may stay at a "0/mo tier" as Lead after Jan 1. Unresolved: what that tier covers (Hub47 Pre-check pending). Treat Claude as swap pool, not off.

## Current ladder (verified `vs profiles --roles --json`, 12-21)
- Already Gemini-first: Planner, Implement, Work Order, Review, UX Review, Art Director, Art Painter (neon / hydrogen-medium), Pre-check mixes Go-DeepSeek -> hydrogen-low.
- **Claude-first today: Lead and Brainstorm** (order claude, antigravity-cli, codex; rungs opus-5.5/high, neon/high, sol or astra/high). This is the real delta.

## Decided
- Gemini = first rung everywhere it has evidence; Claude and GPT (codex) are the swap pool, ordered per role by capability rank + headroom (existing ranked routing R1/R2 + B5 headroom spill), not a fixed Claude-then-GPT order. Claude pool stays enabled (providers.disabled stays owner-only; not flipped here).
- Lead/Brainstorm flip is **evidence-gated**: ROLE_FIT_MAP rates Hydrogen "don't" as Lead; the ladder rung is Neon/high, which the bake-off (idea-2906, PLAN_LEAD_BAKEOFF_1219) did NOT test (arms were Opus, Hydrogen med/high, Helium). Open: add a Neon-high Lead arm or decide on the existing Opus-vs-Hydrogen/Helium evidence.
- No registry flip without the exact diff going to @mod review + 1 independent reviewer (tierA-invariant, ladder data). `vs profiles chain set` (global order) is owner/Overlord only, so the live order change is an owner/Overlord action; code defaults go through the registry.
- Checked existing primitives: `vs profiles --roles --json`, `vs profiles chain set`, `vs provider mode`, ranked routing roleScores (PLAN_RESEARCH_RANKED_ROUTING_1216), headroom spill B5, model modes. No new mechanism.

## Blocks
| Block | Touches | Clashes with | Type | Stakes | Review |
| --- | --- | --- | --- | --- | --- |
| P1 Evidence: read LEAD_BAKEOFF_1219 results (cost/speed/accuracy per arm) + Hub47 Lead workload/budget Pre-check; write `docs/lanes/model-agnostic-ops/PROVIDER_MIX_LADDER_1221.md` per-role table: first rung, swap order, swap trigger (cap/headroom/stakes), and what is still unmeasured | docs only | @usa research docs | Root cause | normal | 1 reviewer reads numbers vs raw run ids |
| P2 (if P1 says Neon-high Lead is viable) Neon-high Lead arm on the frozen bake-off spec, same planted-premise scoring | scratch | Gemini pool quota | Root cause | normal (data) | none |
| P3 Registry/router diff: Lead + Brainstorm first rung Gemini, Claude/GPT swap by rank+headroom; Tier A stays on the independent-family rule (Gemini-written Tier A work cannot be reviewed by Gemini) | `server/provider-registry.mjs`, `server/role-route.mjs`, tests, `docs/profiles`, `src/profiles.ts` | other registry edits (serialize), @usa roleScores | Root cause | tierA-invariant | 2 reviewers (Codex + Claude, not Gemini) |
| P4 Owner/Overlord: any live `vs profiles chain set` or `providers.disabled` change after P3 lands | owner action | none | n/a | owner | none |

Order: P1 -> (P2) -> P3 -> P4. No Jan-1 cliff work starts before P1.

## Done when
- P1 table exists with evidence refs; P3 `vs profiles --roles --json` shows Gemini first for Lead/Brainstorm with Claude/GPT as ranked swap, typecheck + suite green, route preview for Tier A shows an independent reviewer family exists for Gemini-written work.

## Out of scope
Grok (review-only, unchanged), turning Claude off, new paid subs, xAI API, ROLE_FIT_MAP numbers not re-verified against our data.
