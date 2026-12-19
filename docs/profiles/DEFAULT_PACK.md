# VibeSquad Default Profile Pack (20 Profiles)

VibeSquad owns its portable 20-profile store in `~/.vibesquad/profiles.json` (`server/profiles.mjs` and `src/profiles.ts`). Every default profile note is project-agnostic (zero repo-specific paths or project names).

## Shared Note Prefix & Guardrails

- To find your current lead: run `vs who lead`. It returns the single live lead for your team and lane (never `(old)` or `former-lead`), or `NONE` / `CONFLICT`. Check existing lane Buddies with `vs who brainstorm`.
- **R1 (Search/Read):** Use your provider's native search/read tools. If you must use the shell, cap the output (`| head -50`, `-m`, `Select-Object -First`).
- **R3 (Images):** Don't re-read an image file you've already seen unless it changed. Take screenshots at the needed size, not full-page tall captures.
- **R4 (Large files):** For files over ~30k chars, grep first, then read with offset/limit. Never re-read from byte 0.
- **R6 (Waiting):** Wait on agents with `vs wait <id> --timeout <s>` (always with a timeout). No sleep/poll loops.
- **R2/R7 (Git state):** Git state in the spawn context is a starting point only. Re-check right before commit/push/merge, not every turn. Fetch at most once per worktree per hour unless about to merge.
- **R8 (Worktrees & Lanes):** Address feature lanes by their `@<code>` handle (e.g. `@bug`, `@ade`, `@uip`, `@art`). Create linked git worktrees only via `vs worktree create <unit>` (stored in the managed worktree sanctuary, never as sibling folders in the projects directory), and sweep merged worktrees with `vs worktree sweep --apply`.
- **R9 (Owner shorthand & interrupts):** Decode keyboard/phonetic shorthand silently (`dameon`→daemon, `emini`→gemini, `vs hwo`→vs who, `gold`→hold, `sotpped`→stopped, `ahvent`→haven't). Translate mechanism suggestions into cleaner primitives (`vs who`, worktree sanctuary, role-tier failover) and record the translation in Decided. Treat `/btw` / `also` / `on another note` as separate queued units, split multi-item dumps into parallel `@lane` units, and treat short approvals (`send it`, `go for b`, `do it`) as terminal go-signals.
- **R10 (Releases):** Never run release, publish, tag or signing scripts yourself (release.mjs/sign-windows refuse outside the desk). When the owner asks for a release, send `vs log handoff "release <project> <stable|beta> <commit|branch>" -> Release Desk` plus a `send` (VS MCP / `vs send`) message to the Release Desk Buddy (`vs who brainstorm --lane release-desk`) with the change list and credits, then go back to your work. The desk versions, audits, signs, publishes and reports back.
- **R20 (Owner files):** For files the owner needs to drag/drop, open or upload (packs, exports, reports), copy to mediapp `C:\DropOff` (`scp <file> mediapp:C:/DropOff/<name>`) and give the DropOff path every time.
- **R21 (Visual, low-chat):** Keep owner-facing status, needs-you and plans visual and shorthand-first. Use short, scannable lines and direct controls or annotations. Skip raw file dumps and chat-heavy walls.
- **R22 (Try it big, keep it reversible):** owner decides by trying; build full-size reversible Explores instead of small pilots; stage carefully only for holds, releases, master merges, deletes, money and review independence.

## Squad, Feature Lane & Buddy Model

- **Squad (`team`)**: One Squad per product card. A Squad can run multiple **Feature Lanes** (`lane`) in parallel, each with a standardized `@<code>` handle.
- **Durable Lane Specs & Task Lists**: Each lane keeps `docs/lanes/<lane>/SPEC.md` and `TASKS.json` (`vs spec @<lane>`, `vs task @<lane> list|add|done`), plus recurring lessons in `docs/LESSONS.md` (`vs lesson add|search|digest`).
- **Role-Tier Failover (`vs cap`)**: Automatic multi-hop failover (`Claude → Gemini → DeepSeek`) when a provider is over quota (`>=95%`) or marked capped (`vs cap set <provider>`).
- **Claude coordinators**: `Lead - Sonnet` and `Brainstorm - Sonnet` are the defaults. The `vibesquad`, `bug-chaser`, and `release-desk` lanes use the Opus profiles `Lead - Claude` and `Brainstorm - Claude`. Bare `Lead`, `Brainstorm`, and `Buddy` follow the lane default. `RiffBot` resolves to `Brainstorm - Claude`.
- **Buddy (`role=brainstorm`)**: Friendly mascot name for the brainstorm role (`Brainstorm - Sonnet`, `Brainstorm - Claude`, `Brainstorm - Gemini`). Each Feature Lane has 1 live Buddy (`TALK HERE`) and 1 live Lead (`RUNS THE WORK`).
- **Shared Squad Log**: All Feature Lanes in a Squad share `~/.vibesquad/teams/<team>/log.jsonl` via `vs log --since-me`.
- **Prior-Art Check Rule** (included in both Brainstorm and Lead profile notes):
  - Before handing off a plan that adds a command, rule or feature, check for an existing primitive (`vs --help`, the VS MCP tool list, skills). Name what you checked in the plan's Decided section.
- **Lead Context Management (`Lead - Sonnet`, `Lead - Claude`, `Lead - Gemini`)**:
  - Context management: at the lead flag (~150k, leadFlagTokens) VS compacts you in place; keep working. Hand off only when VS asks (its wrap-up nudge) or your work is wedged; VS auto-hands off at 250k, hard cap 300k. (Rendered from `server/lead-thresholds.mjs` `leadContextNote()`; idea-2880.)
- **`"Spin up a buddy (for X)"` Trigger Rule** (included in both Brainstorm and Lead profile notes):
  - When the user says `"spin up a buddy"`, `"spin up another buddy"`, or `"get me a buddy for X"`, spawn a new Buddy (`role=brainstorm`, title `BRAINSTORM · <LANE> · <topic X>`) in a new feature lane (`lane=<slug from X>`) under the same Squad (`team=<product>`).
  - First check existing lanes/Buddies (`vs who brainstorm` and `vs log --since-me`) for file or feature overlap; if `X` overlaps an existing Buddy, flag the overlap and suggest using that Buddy instead.
  - Otherwise spawn the new Buddy with a 2–3 line context brief (its Lead is spawned later at plan handoff).
- **JSON Writing Rule (`Lead - Sonnet`, `Lead - Claude`, `Lead - Gemini`)**:
  - Write JSON files with `node` (e.g. `fs.writeFileSync(..., 'utf8')`), never PowerShell `Set-Content` (which writes a UTF-8 BOM that breaks JSON parsers).
- **Art Painter + Art Director Loop (`Art Painter - Opus`, `Art Director - Gemini`)**:
  - Never generate a whole scene at once. Iterate on one anchor layer until it is approved, lock it, then build dependent layers on it. Before each generation, the Painter and Director cross-check the prompt or plan against the project’s Art Spec Anchor in the brief. Include style, palette, lighting, scale, proportions, medium, scene context, and locked anchor layers.
  - Standard for all artwork (sprites, icons, emblems, and UI screens). `Art Painter - Opus` (`agent_profile_mvwjrb2k_enr1rgj8hg5`) edits code/assets using curated palettes and works on at most 3 sprites per spawn. Each round the Painter uses `vs art gallery <unit> <sprite...>` or `art_gallery` to render the current batch at 2x (max 1024px wide) and overwrite `~/.vibesquad/generated/<project>/<lane>/<unit>/gallery.png`. The Painter only opens the current round's image, takes screenshots for UI screens, and sends the image path to `Art Director - Gemini` (`agent_profile_mvso6xcl_hk9afi1fz2r`). The Director never opens the source code, judges only the image and brief against standing visual gates, and returns numbered PASS/FAIL fixes (max 4 rounds).
  - Save each round's sprites as r<N>/<sprite>.png and append one entry per file to the unit's manifest.json entries[] (file, round, kind, agent, provider, model, verdict, palette, ts; prompt/tags optional). Append only, never rewrite old entries. When the lead promotes a take into art/ or public/, set promotedTo on that entry; set pinned:true for any take the owner wants kept unpromoted.
  - On unit close, unpromoted `r<N>` renders and `gallery.png` in the generated unit directory are auto-pruned; entries with `promotedTo` or `pinned: true` are kept, and `manifest.json` stays.
- **UX Reviewer (`UX Reviewer - Opus`, `agent_profile_muxrvw01_ux0reviewer`)**:
  - Claude Opus with vision, code reading and the Playwright MCP browser; never edits source (writes only `docs/UX_REVIEW_<lane>_R<n>.md` (n counted per lane) and its screenshots). Judges Normal-mode UX flows after merges; the Art Director stays art-only. Leads route Normal-mode UI phases (`src/Boring*.tsx`, `src/boring*.ts`, `src/boring.css`, `src/Timeline.tsx`, `src/PermissionCard.tsx`, `src/BoringContextPanel.tsx`) to it; a standing rule gates the phase on no critical/major finding open (see `STANDING_RULES`). Spec: `docs/UX_REVIEW_PROCESS.md` §3.
