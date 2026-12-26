# Plan: Cross-File Content Checks & Guardrails

## 1. What Happened (Generic)
An audit of a multi-month game repo showed four real failure modes — narrower than "parallel lanes couldn't see each other":
1. **Sequential drift & same-spec duplication:** Data files landed over months, not blindly in parallel. Two rival traders got identical make-up item sinks in the *same* spec when a fallback rule picked the same starter-node item twice. Cross-file name clashes (e.g., a companion named *Token* colliding with a currency named *tokens*, or a companion sharing a trader's ID) slipped in because new rosters didn't check existing IDs/currencies.
2. **Premature test pinning:** Unit tests hard-coded literal task text and counts for `STORY-TODO`/`BALANCE-TODO` drafts immediately after generation, adding heavy churn whenever story or quest structure changed.
3. **Scoped workarounds without upstream cards:** A narrative audit spotted role overlaps, identical chain openers, and templates — and *did* land in-schema quest edits (reordering one chain's opener to 6/7, swapping a step type, renaming a companion, trimming counts). What it neither changed nor escalated was cross-lane roster/economy debt (overlapping trader roles, duplicate make-up sinks); downstream drafters wrote around those in wording instead of filing an upstream card.
4. **Unchecked coverage & conflicting lane docs:** Late-game areas and most skills had zero quest hooks with no check surfacing the gap. Visual drift (e.g., glowing optics in a grounded world) came from a lane art doc contradicting an existing global theme rule — and VS currently has no project-wide rules injection across lanes.

## 2. Existing Pieces Checked & Reused
- **`server/storybook/checks/` (`#1`–`#19`) & `server/registry/audit.mjs` (`idea-796`):** Already compute deterministic cross-file checks from game data with no hand-kept registry (`#6` templates, `#7` display clashes, `#10`/`#16` tone/bans, `#17` cross-kind IDs). We extend this suite instead of building a registry.
- **`vs story lint` (`cli/story.mjs`) & `server/storybook/checks/narrative.mjs` (`NAR001`–`NAR012`):** Scoped to `studio/narrative/` YAML/JSON; already has per-finding dismissals (`studio/findings/dismissed/`).
- **Storybook UI (`src/StorybookView.tsx`) & Vault landing (`sb-vault-r2`, `src/StorybookVault.tsx`):** Vault-enabled projects land on the quiet diff/Apply page; checks stay behind **"Checks & browse"** so the owner is never overwhelmed on landing.
- **Dismissals (`server/storybook/suggestions.mjs`, `studio-api.mjs`):** Reuse server-side `<vs-home>/storybook/<project>/` storage for game-data check dismissals ("yes, intended" + reason).
- **`vs lesson` (`server/lessons.mjs`) & lane SPEC injection (`server/lane-spec.mjs`, `server/hooks/agent-duties.ts`):** Both are strictly lane-scoped (`idea-2769`). We add one tiny, capped project-wide rules block alongside lane `SPEC.md`.
- **`vs inbox add` (`cli/vs.mjs`, `server/inbox.mjs`) & `docs/WORKFLOWS.md` (R11):** Already handle cross-lane escalation; we wire a one-click send-to-lane path and profile rules instead of a new tracker.

## 3. Noise Guard (Real-Game Count Today)
On a real 16-location, 8-skill (+1 engine skill), 7-chain game snapshot today (436 existing findings: 0 errors, 26 warns, 410 info), the new checks add **4 warnings and 3 info** (all behind "Checks & browse", each one-click dismissible with a reason):
- **2 warnings** duplicate item+qty sinks across givers (e.g., Herbalist & Apothecary both asking for `salve x420` / `linen x470`)
- **1 warning** currency-vs-character name clash (e.g., companion *Token* vs currency *tokens*; cross-kind ID clashes already caught by `#17`)
- **1 warning** chain-opener homogeneity hint (e.g., 6/7 chains opening with `deliver`, naming every chain that shares the opener — a hint, not an error, even if the game only has a few step types)
- **3 info** grouped coverage rows (deliberate gaps allowed): 1 single uncovered location, 1 grouped floor band (e.g., `cellar_1..10` as **one** row, not 10), and 1 summary row for uncovered skills (all uncovered skills in **one** row, not one per skill).

## 4. Blocks to Build

### B1 — Cross-file content checks (`#20`–`#22`) + currency clash in `#17`
- **What:**
  - `#20` (warn): same `(item_id, qty)` asked by two different givers across quest deliveries and relation/make-up asks (plus duplicate `(item_id, qty)` rows within the same giver's encouragement list).
  - `#17` extension (warn): include currency entities and conservative singular/plural normalization (`tokens` ↔ `token`) in cross-kind clash detection.
  - `#21` (warn): quest-chain shape homogeneity — ≥75% of chains (when ≥4 chains) share one opener type (names the chains sharing that opener; still a hint, not an error, even when only a few step types exist), or two chains (length ≥2) share an identical task-type sequence.
  - `#22` (info): uncovered locations (contiguous numbered bands like `zone_1..10` collapsed into one finding) and uncovered skills (collapsed into one summary finding). Severity is `info` because coverage gaps can be deliberate.
- **Files:** `server/registry/kinds/currency.mjs` (new), `server/registry/schema.mjs`, `server/registry/audit.mjs`, `server/storybook/checks/content.mjs` (new), `server/storybook/checks/index.mjs`, `server/storybook/checks/terms.mjs`, `server/storybook/adapters/efi.mjs` (emit currency entities), `test/storybook-content-checks.test.mjs` (new), `test/registry-entity.test.mjs`, `test/registry-audit.test.mjs`.
- **Done check:** `node --test test/storybook-content-checks.test.mjs` passes; deterministic output; reference snapshot emits ≤4 new warnings and ≤3 new info.
- **Stakes:** `normal`.

### B2 — Recorded dismissals ("yes, intended") + send-to-lane for game-data checks
- **What:** Persist owner dismissals in `<vs-home>/storybook/<project>/check-dismissals.json` (`{ id, reason, by, at }`), filter dismissed items out of active counts (with a "Show dismissed" toggle), expose owner-only `POST /api/storybook/:project/checks/dismiss`, and add a "Send to lane" action (`vs inbox add`) on each finding row in `StorybookView.tsx`.
- **Files:** `server/storybook/check-dismissals.mjs` (new), `server/storybook/api.mjs`, `src/StorybookView.tsx`, `src/storybookLogic.ts`, `test/storybook-check-dismissals.test.mjs` (new).
- **Done check:** `node --test test/storybook-check-dismissals.test.mjs` and `npx tsc --noEmit` pass; dismissed warning disappears from badge count and survives reload.
- **Stakes:** `normal`.

### B3 — Project-wide rules injection (`docs/PROJECT_RULES.md`)
- **What:** If a repo contains `docs/PROJECT_RULES.md` (look/tone bans, reserved terms, world rules), inject it (capped at 1,500 chars) on every spawn alongside lane `SPEC.md`, marked as overriding conflicting lane docs. No-op when absent.
- **Files:** `server/lane-spec.mjs`, `server/hooks/agent-duties.ts`, `test/project-rules-inject.test.mjs` (new).
- **Done check:** `node --test test/project-rules-inject.test.mjs` passes; spawns in any lane receive the block when present and omit it when absent.
- **Stakes:** `normal`.

### B4 — Standing rules for upstream escalation & draft test pinning
- **What:** Add two short rules to Implement, Review, Audit, and Pre-check profiles and `docs/WORKFLOWS.md`:
  1. Structural/data clashes outside your lane must be queued to the owning lane (`vs inbox add --lane <lane>`, or blocker in worker final message); wording workarounds never close an open check.
  2. Tests on `STORY-TODO`/`BALANCE-TODO` draft content assert schema, logic, and formatting invariants only — never literal draft strings or unapproved counts until `OWNER-OK`.
- **Files:** `server/profiles.mjs`, `src/profiles.ts`, `docs/WORKFLOWS.md`.
- **Done check:** Affected profile tests pass + `npx tsc --noEmit`.
- **Stakes:** `mechanical`.

## 5. Parallel Table
| block | touches | clashes with |
|---|---|---|
| B1 | `server/registry/kinds/currency.mjs`, `server/registry/schema.mjs`, `server/registry/audit.mjs`, `server/storybook/checks/content.mjs`, `checks/index.mjs`, `checks/terms.mjs`, `adapters/efi.mjs`, `test/storybook-content-checks.test.mjs`, `test/registry-entity.test.mjs`, `test/registry-audit.test.mjs` | none |
| B2 | `server/storybook/check-dismissals.mjs`, `server/storybook/api.mjs`, `src/StorybookView.tsx`, `src/storybookLogic.ts`, `test/storybook-check-dismissals.test.mjs` | none |
| B3 | `server/lane-spec.mjs`, `server/hooks/agent-duties.ts`, `test/project-rules-inject.test.mjs` | none |
| B4 | `server/profiles.mjs`, `src/profiles.ts`, `docs/WORKFLOWS.md` | none |

## 6. What We Leave Out
- **Hand-maintained entity/noun registry:** Computed directly from game data; a second manifest goes stale.
- **Automated linter for pinned draft test strings:** Too engine-specific and brittle; profile + review rule is cheaper and sufficient.
- **New escalation ticket system:** Reuse `vs inbox add` + open Storybook findings.
- **Merging `#1`–`#22` into `vs story lint`:** Keep `vs story lint` for `studio/narrative/`; game-data checks stay in Storybook until a CLI runner is needed.

## 7. Open Owner Questions
1. **Coverage severity (decided):** `#22` coverage (places and skills with no quest) is `info`, not `warn`, since a gap can be deliberate; same grouping as planned. `#21` names the chains that share an opener and stays a hint (`warn`, not `error`), even when the game only has a few step types.
2. **Project rules file:** Is `docs/PROJECT_RULES.md` (short, auto-injected into every lane) a good home for world/style bans, or would you rather point at an existing doc?
