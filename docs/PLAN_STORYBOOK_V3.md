# PLAN_STORYBOOK_V3: graduate PR #22 (studio/ format pack) onto the shipped Storybook (@storybook)

Status: r1 HANDED OFF (Buddy rn-15f11c79f1b7, 2026-12-15). Lead: `vs who lead --lane storybook`.

## Idea
PR #22 (`docs/lanes/storybook/PLAN_V1.md` + `docs/lanes/studio/FUTURE_STATE.md`) specs a general-purpose Storybook: a committed `studio/` folder format (YAML quests/dialogue/entities/flags), deterministic lint NAR001-NAR012, a `vs story` agent CLI, a quest web with dialogue drill-down, a path simulator, a flag ledger, Send to lane, phone view and an optional Godot loader. **The spec in PR #22 is the source of truth for WHAT to build.** This plan only decides HOW it lands on top of what already shipped (V1/V2: the `server/storybook/` engine, the `server/registry/` registry + F2 audit, the EFI review desk), so that we don't build a second Storybook next to the first.

In this file, "PR22 §X" means a section of PR #22's PLAN_V1.md.

## Owner's words (verbatim)
- 12-15 5:21 PM ET (via Hub12, post-WF1 card): "ahhh ot keep it going then please, id liek to get it all impliemented. if i had the continue why im away setting avialble id it on for this"
- Hub12 scope: "Graduate the Storybook v1 plan (PR #22) and hand off to @storybook lead … to implement Storybook v1. Keep existing review/test gates."

## Decided
- **Additive, one Storybook.** The EFI review desk (V1/V2) stays exactly as it is. A `studio/` project is a **second adapter** in the same engine and the same view. There is no parallel `server/story/` tree and no second registry or finding shape.
- **Primitives checked (R14):**
  - `vs --help`: there is `vs storybook check` and no `story` verb. → Add `vs story …` per PR22 and leave `vs storybook check` unchanged.
  - `server/registry/` (F1 kinds table): add the kinds `npc`, `faction`, `flag`, `dialogue`, `dialogue-node` as kind files. `faction` and `dialogue node/choice` are already reserved in the V1 schema.
  - `server/registry/audit.mjs` (F2 4-signal shape `{signal,severity,entityId,lane,msg,source}`): **extend it into PR22's finding schema** as a superset. The new fields are `id` (stable sha1), `domain`, `rule`, `confidence`, `subject`, `location`, `deepLink` and `dismissed`. EFI findings map in with `confidence: heuristic|deterministic`. One schema for the Studio Hub.
  - `server/storybook/api.mjs` + its guard in `server/vibesquad-api.mjs:2805-2806`: new routes go under the existing `/api/storybook/:project/*` behind the same guard. This replaces PR22's `/__vibesquad/story/*`.
  - `src/StorybookView.tsx` takeover + `src/App.tsx` StorybookHost (the shipped entry): the studio workspace renders inside this view. **No `BoringAde.tsx` tab work** in this plan (see Clashes).
  - `src/MermaidView.tsx` + `src/RefPopover.tsx`: the graph and the cards (see lean 4).
  - `server/git-watch.mjs`: live updates (B4).
  - `server/inbox.mjs`: Send to lane (B8).
  - `server/hooks/agent-duties.ts`: agent duties (B8).
  - `godot/sample/`, `godot/addons/vs_playtest/`: the fixture home and the addon precedent (B0, B10).
- **Read model:** the EFI adapter keeps its pinned-origin-sha read. The studio adapter reads the **working tree of the Squad's main checkout** (read-only), because PR22 done-check 4 needs edits on disk to show within 3 s. Storybook never writes there except `vs story init/new` (run by an agent in its own worktree) and dismissals (`studio/findings/dismissed/`, written by the CLI or an owner route).
- **PR22 Open, Buddy leans (owner away, said keep going; each is overridable, report after):**
  1. Format: **YAML source**, with `vs story build` compiling it to JSON for Godot (PR22's rec). One parser dependency, the `yaml` package (eemeli, ISC). Pin it, add it to CREDITS and check bundle size. Server/CLI only; never in the UI bundle.
  2. Name: **keep "Storybook".** It has shipped in VS under that name and it is not a published package, so the Storybook.js collision costs nothing here.
  3. B10 Godot loader: **yes, as the last block; cut it if v1 runs long** (PR22's rec).
  4. Graph: **start with MermaidView** (in-house, 0 new deps, already drives the quest web with RefPopover cards, safe for the Android bundle). The B6 first step is a spike on the PR22 fixture plus a 150-node synthetic graph covering drill-down, finding badges, a stable layout and highlight-from-ledger. If MermaidView fails any of those, switch to `@xyflow/react` + `elkjs` (both MIT, PR22's default), lazy-loaded and desktop-only, and report after.
  5. Enable rule: **per-Squad opt-in, auto-suggested when `studio/` exists** (PR22's default).
- **Landing PR #22:** its two docs land as-is, plus a one-line header in each pointing here. Docs-only, so a plain commit. The lead sends it to the Hub with the B0 push ask; Buddy doesn't merge.
- **FUTURE_STATE.md:** lands as the north-star doc only. No blocks from it here. Its P0/P1 already partly exist (F1 registry, F2 audit), so the lead adds a 3-line "Status today" note to it.
- **Credits:** owner-original concept. New dependencies get CREDITS entries. If B6 ends up copying a specific tool's layout (articy:draft by Articy Software, Arcweave), use the Attribution line.

## Plan
Every UI block's done-check includes the phone layout at ≤600px (PR22 B9 rules: outline, card and findings only; no graph).

| Block | What (spec = PR22 block) | Touches | Clashes with | Kind |
|---|---|---|---|---|
| B0 Format + fixtures | PR22 B0: JSON Schemas, starter entity-type schemas, sample story fixture with planted violations (`godot/sample/studio/`, `test/fixtures/story/`). Land PR #22 docs (+ header lines). Add the `yaml` dependency | `docs/lanes/storybook/PLAN_V1.md`, `docs/lanes/studio/FUTURE_STATE.md`, `server/storybook/studio-schemas/`, `test/fixtures/story/`, `godot/sample/studio/`, `package.json`, `CREDITS.md` | package.json/lockfile with any lane adding deps (rebase) | Root cause |
| B1 Studio adapter + registry kinds | PR22 B1 as `server/storybook/adapters/studio.mjs`: load and validate `studio/`, resolve refs, build the graph index. New registry kind files. Cache at `~/.vibesquad/cache/<squad>/story-index.json`, never in `studio/` | `server/storybook/adapters/studio.mjs`, `server/storybook/adapter.mjs` (register), `server/registry/kinds/*`, tests | none | Root cause |
| B2 Lint + finding schema | PR22 B2: NAR001-NAR012 in `server/storybook/checks/narrative.mjs`. Extend `audit.mjs` to PR22's finding schema (superset), with stable ids, dismissals and the over-approximate reachability. EFI findings still pass their existing tests | `server/storybook/checks/narrative.mjs`, `server/storybook/checks/index.mjs`, `server/registry/audit.mjs`, tests | B4 (both read the finding shape: freeze it in B2's first commit) | Root cause |
| B3 `vs story` CLI | PR22 B3: init, new, lint, query, refs, find, path, flags, build (`build` feeds B10). `--json` everywhere. Help lines | `cli/vs.mjs` (verb + help), `cli/story.mjs` | any lane editing vs help (small, rebase) | Root cause |
| B4 API + live watch | PR22 B4 under `/api/storybook/:project/{index,node,findings,path,dismiss}`, same guard. Paired devices allowed, bug-tester devices denied. `git-watch` pushes updates within 3 s. **Tier A review** (auth route table) | `server/storybook/api.mjs`, `server/vibesquad-api.mjs` (route + guard list only), `server/git-watch.mjs` hook | anything editing the vibesquad-api.mjs route/guard table (rebase) | Root cause |
| B5 Studio workspace shell | PR22 B5 inside `StorybookView`: for a studio-format project, show the outline, card, findings drawer and the empty state + Init. Per-Squad enable toggle in Team Settings. The EFI tabs are unchanged | `src/storybook/` (new: studio views), `src/StorybookView.tsx` (branch on adapter), Team Settings file | @boring-mode (Settings / Home-first shell: send them the toggle placement before building) | Root cause |
| B6 Graph | PR22 B6. Spike first (lean 4), then quest level → dialogue drill-down, badges, filters, deep links | `src/storybook/graph*`, maybe `src/MermaidView.tsx` (additive options only) | none | Root cause |
| B7 Path simulator + flag ledger | PR22 B7 | `src/storybook/`, `server/storybook/path.mjs` | none | Root cause |
| B8 Send to lane + agent duties | PR22 B8 | `server/inbox.mjs`, `server/hooks/agent-duties.ts`, `docs/ROLE_PACKS.md` | @bug or others touching agent-duties (rebase) | Root cause |
| B9 Phone view | PR22 B9 | `src/PhoneCockpit.tsx`, `src/storybook/` | @boring-mode / phone lanes on PhoneCockpit (rebase) | Root cause |
| B10 Godot loader (cuttable) | PR22 B10: `godot/addons/vs_story/` StoryDB autoload + `vs story build` output | `godot/addons/vs_story/`, `cli/story.mjs` | none | Root cause |
| B11 Docs + done-check | PR22 B11, then run **PR22 Done-check 1-9 on the owner's PC with `godot/sample`**. Write `docs/lanes/storybook/DONECHECK_V3.md` with raw output and phone shots | `guide/Concepts/Storybook.md`, README, `docs/PRIVACY.md`, `CREDITS.md`, `docs/lanes/storybook/` | none | Root cause |

No workarounds in this plan.

**Order:** B0 → B1 → (B2 ∥ B4, with B4 coding against B2's frozen shape) → B3 → (B5 → B6 → B7) ∥ B8 → B9 → B10 (cut if long) → B11. B5 can start on stubbed B4 routes once their shapes are fixed.

**Gates (unchanged):**
- Every block gets a cross-family code review. B4 gets Tier A.
- B4 timing done-check: `npm run test:studio-watch` (16,000-directory benchmark, outside `npm test`), run alone in the foreground. Cold load and every edit-to-refresh must stay under 3 s. Rerun it for any change to the Studio watch, loader inventory or `git-watch`, and paste its JSON line in the review request.
- Full suite + tsc before each merge.
- UX Review on B5, B6, B7 and B9 at 1440 and 390.
- Merges go through the Hub push ask. Restarts use `--needs build`.
- After the B6 spike, report the MermaidView vs React Flow outcome to Buddy.

## Done when
PR22 Done-check 1-9 all PASS in `DONECHECK_V3.md` (B10 is cut or PASS), with no regressions on the EFI desk: `vs storybook check efi` matches its pre-V3 counts and the existing storybook tests stay green.

## Out of scope
- Converting EFI to `studio/` (PR22 non-goal: no importer in v1; it's on the backlog).
- PR22 backlog items: LLM continuity, importer, exact solver, headless runner, localization, VO export.
- FUTURE_STATE phases P2+ (Hub, sign-off roles, gates).
- Moving Storybook into `BoringAde.tsx` tabs (that belongs with @boring-mode's Home-first shell; ask them after B5).
- idea-1143 (still parked).
