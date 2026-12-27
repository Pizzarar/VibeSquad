# Role packs

The VibeSquad server plugin (`server/hooks/agent-duties.ts`) adds a small, fixed prompt prefix to every new agent so workers never pay for lead-only rules and prompt caches keep hitting.

## Layer order (fixed, no timestamps or per-spawn values)

1. **Everyone layer**: how to find the lead (`vs who lead`, `role=lead` in the same team/lane, never `(old)` or `former-lead`), the multi-lane Squad model (multiple feature lanes per Squad `team`, each with 1 Buddy `role=brainstorm` and 1 Lead `role=lead`), the `needs-you` label, `vs log --since-me` (shared across all lanes in the Squad), `docs/NAMING.md`, and the guardrail rules R1 (Search/Read), R3 (Images), R4 (Large files), R6 (Waiting with `vs wait <id> --timeout <s>`), and R2/R7 (Git state).
2. **Project `AGENTS.md`**: loaded natively by the provider, not by the plugin.
3. **Role pack**, chosen by role:

   | Role | Source |
   |---|---|
   | `lead` | `<projectRoot>/docs/LEAD_RULES.md`; falls back to a built-in compact pack if the file is missing (includes prior-art check rule, `"Spin up a buddy (for X)"` trigger + overlap check via `vs who brainstorm`, and the lead context rule: compact-first at `leadFlagTokens` (default 150k) where supported; if compaction fails or the provider cannot compact, keep working with no 150k wrap-up nudge; VS auto-hands off at 250k, hard cap 300k; text rendered by `leadContextNote()` in `server/lead-thresholds.mjs`) |
   | `worker` | built-in: never `vs log` write; report PASS/FAIL and refs in the final message (the digest logs it); never call built-in `SendMessage`/`ListAgents` (A11) |
   | `brainstorm` (Buddy) | built-in: mascot name **Buddy**; may `vs log decision` / `vs log needs-you`; checks for existing primitives (`vs --help`, the VS MCP tool list, skills) before handing off a plan that adds a command, rule or feature; hands build work to a lead; handles `"Spin up a buddy (for X)"` / `"spin up another buddy"` / `"get me a buddy for X"` with overlap check (`vs who brainstorm` and `vs log --since-me`) before spawning a new Buddy in a new feature lane (`lane=<slug from X>`) under the same Squad (`team=<product>`) |

4. **Storybook duties** for Squads with `studioEnabled: true` on their team record in `teams.json`. Put story content under `studio/narrative/`, scaffold with `vs story new`, and run `vs story lint` before reporting done. Keep work open if it introduces new `error` findings. Use the CLI to query story data when needed.
5. **Project-scoped rules** (`teams.json`):
   - **VibeSquad only (`team.id === "vibesquad"`)**: Hypnospace art direction (`VS_ART_STYLE_RULE` on leads, Buddies, Art Director, Art Painter), Normal-mode UI / UX Review phase rules (`VS_UI_UX_PHASE_RULE` on leads), and VibeSquad UX Review specifics (`VS_UX_REVIEW_RULES` on UX Review). Other Squads never receive these.
   - **Game projects (`gameProject: true`, optional boolean, default off)**: optional team flag on a Squad record in `teams.json` marking it as a game project (validated in `server/teams-file.mjs`). When enabled, all agents on that Squad receive `GAME_BALANCE_RULE` (meta/fun balance rule); non-game Squads never receive it.
6. **The caller's brief** (the agent's own prompt).

Lead rules never reach workers or brainstorms; brainstorm rules never reach other roles.

## How the role is picked

The `before("agent.create")` request carries no labels, so the plugin uses env `VS_ROLE` if set, else the title convention: `★ LEAD …` → lead, `BRAINSTORM …` → brainstorm, `(old) …` → none, anything else → worker. `agent.created` then fills in missing `team`/`lane`/`role` labels (from the parent, else `teams.json` path rules).

## antigravity-cli

`antigravity-cli*` providers ignore `systemPrompt`, so after creation the plugin steers the same prefix in as a first message. When leads spawn via `create_agent` on the Paseo MCP, they pass `provider`/`model`/`mode` plus the `profile` label and omit `features` — the plugin adds the required provider feature defaults (overriding any inherited `agy`, which stalls silently, A1) and `modeId: accept-edits`.

### Worker report routing (A11)

A worker's final message is its report. The worker pack says: "Your final message IS the report: the server forwards it to your lead when your turn ends, so do not spend a turn on `vs send`/`report` to the lead afterwards. Never call built-in SendMessage or ListAgents; mid-task use `send` (VS MCP or `vs send`)." Workers never address a lead directly; the digest routes by `team`/`lane` labels to the current lead, and its [done] wake (or a watch set's completion ping) carries the worker's final message, host paths redacted, once (idea-352). `src/antigravity.ts` exports `WORKER_REPORT_ROUTING_GUARD` and `detectMisroutedReport` (surfaced as `a11MisroutedReport` on `AntigravityAudit`) to flag turns that used Claude Code's built-in `SendMessage` or `ListAgents` instead.

## Review rule text

The Review rule in profile notes is generated, not hand-written: `server/review-rule.mjs` holds the one family-cross rule the server routes Review by (`reviewRuleFor`: the Review chain minus every writer family, a same-family review only once every other family is capped and one of its lines is eligible (else it waits), an unknown or empty writer token waits) and renders its text for every family from the registry (`renderReviewRule` for the lead note, `reviewLineFor` for worker profiles, `reviewerDutyText` for the Review profiles, `planningDocsReviewText` for coordinator notes). Change the rule or the registry, never the text; then append the changed default notes' hashes to `server/profile-note-history.json` and regenerate the notes in `docs/profiles/vibesquad-profiles-pack.json`.

## Measuring

Each start logs a `metric` entry: `prompt-injection role=<role> provider=<prov> chars=<N>`. A lead's first worker spawn logs `first-dispatch context: <N>k tokens (lead=<id>, ord=<n>)`. Baseline to beat: 80k.

## Editing a pack

Lead pack: edit the project's `docs/LEAD_RULES.md`. Worker and brainstorm packs live in `server/hooks/agent-duties.ts` (`WORKER_PACK`, `BRAINSTORM_PACK`). Keep them short; every character is paid on every start.
