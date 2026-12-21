# VibeSquad inventory vs intent (conference pre-read r2, 12-21)

Keyed to `VS_INTENT.md` r2: features F1-F21 (what the owner opens) with **Have** (the parts that exist now) and **Planned** (open plans, TASKS, ideas); then capabilities K1-K12 with which features and machinery currently deliver each; then the engine room. Refs are starting points, not audits. `docs/PLAN_*.md` is gitignored: cites resolve in the main checkout. Station status "Live" vs "Concept" is from `src/stations/builtins.ts` (a station with no `Body` renders `StationConceptCard`, "Concept: coming later").

## Features

### F1 · Desk (Home)
- **Have:** Shell v2 home: promise track, try monitor, project rail, cockpit grid, station strip (`src/BoringShellV2.tsx`, `ShellV2*`); Normal mode default, Psycho pixel-office kept as a Settings toggle; plans `PLAN_DESK_HOME_SHELL.md`, `PLAN_DESK_SHELL_V2.md`.
- **Planned:** Shell v2 snags for live lanes (`d7bc9004`, `16b36b38`); Carbon slate remainder (`carbon-final-slate-1217.md` U1,U3,U4,U6,U10).

### F2 · One Chat
- **Have:** per-project classic|one-chat switch with revert (`vs controller`, `server/teams-file.mjs:38-64,284`); W1 B0-B7+B9 (`PLAN_ONE_CHAT_W1.md`); provider switcher + backstage fold `ed2c202f`; phone layout `f4e8c12f`; chat file actions, promise status and apply cards (`src/ChatFileActions.tsx`, `ChatPromiseStatus.tsx`, `ChatProposalApplyCard.tsx`); context refs (`PLAN_CONTEXT_REFS.md`).
- **Planned:** W2 (`PLAN_ONE_CHAT_W2.md`: revert-all UI, flip VibeSquad project, triager, parallel coordinators, U8 pending/withdraw undo); thinking seats (`PLAN_ONE_CHAT_THINKING.md`, idea-2752); check-in (`PLAN_ONE_CHAT_CHECKIN.md`); "ask about this" Plan A (`PLAN_DESK_ONE_PROJECT_CHAT.md`); design `docs/research/one-coordinator/design-4-ledger-draft.md`.

### F3 · Inbox
- **Have:** Inbox station Live (`src/stations/InboxStation.tsx`), `src/BoringInbox.tsx`, `IdeaInbox.tsx`; `vs inbox add|list|triage|reply`, send-to wakes the owning team (`PLAN_INBOX_SEND_1109.md`), archive on merge; phone bug sheet (`src/PhoneBugSheet.tsx`).
- **Planned:** `PLAN_DATA_ONLY_ROWS_1217.md`; owner-confirm / pref card types (use unclear).

### F4 · Decide
- **Have:** Decision Desk (`src/BoringDecisionDesk.tsx`, `DecisionCard.tsx`, `server/decisions.mjs`, `decision-assistant.mjs`), one-tap apply (`PLAN_DESK_ONE_TAP_APPLY.md`), Direction queue station tab, needs-you cards with decides/lean/alt; proposals and Promises with Apply (`server/proposals.mjs`, `vs proposal`, `assertAuthorizedPromise`).
- **Planned:** interrupt-only rules (`PLAN_DESK_INTERRUPT_ONLY.md`); "what if I wait?" stale-answer protection (design-4 draft); U8 undo.

### F5 · Conference Room
- **Have:** Conference station Live (`src/ConferenceRoom.tsx`, `server/conference-room.mjs`), launch card, attachments and images, scroll, restart recovery (`PLAN_CONFERENCE_ROOM_*`), Grok guest seat; launch repair `b7acd05a`, `9ec74528`.
- **Planned:** `PLAN_CONFERENCE_LAUNCH_TRANSFER_1221.md` (idea-3075: blank pitch / Context(0), missing seat); Gemini-app (Carbon) pass is manual via DropOff.

### F6 · Try
- **Have:** Try tab first in the station strip with try monitor (`src/ShellV2TryMonitor.tsx`); branch previews and preview hits (`server/branch-preview*.mjs`, `preview-hits.mjs`, `0164d95e`); `vs version`.
- **Planned:** `PLAN_TRY_PIPE_1219.md` (`vs try`, `.vs/ready.json`; no `try` verb in `cli/vs.mjs` yet); upgrade-over-prior check; Adopt flow.

### F7 · Timeline
- **Have:** Timeline station Live (`src/ShellV2Timeline.tsx`: building / gated / blocked / idle / proposed states, `ShellV2BuildTimelineStrip.tsx`); commitment ledger (`server/commitments.mjs`, `vs commitment`).
- **Planned:** link commitments to One Chat intake/ack; owner expected-outcome lists as records.

### F8 · Squad
- **Have:** Squad station Live (`src/stations/SquadStation.tsx`); Direction controls hold / releaseFreeze / polishStopped (`PLAN_DESK_DIRECTION.md`); Crunch toggle (`server/crunch-toggle.mjs`); `vs who`.
- **Planned:** project-wide hold across controllers (idea-2716, folded into scheduler pilot-flip-dryrun).

### F9 · Darkroom
- **Have:** Darkroom station Live (`src/DarkroomView.tsx`): asset browse with filters and board tabs, image stage with zoom/checkerboard, box + pin annotation with crop thumbnails, export payload and dispatch to the art agent (`darkroomAnnotate.ts`, `darkroomBoard.ts`, `darkroomDispatch.ts`), take/prune labels, audio track filter; D5 `98a063eb`, retry fix `58a60a71`. No in-place image editor.
- **Planned:** none open in TASKS.

### F10 · Gallery
- **Have:** Gallery station Live (`src/stations/gallery.tsx`: mascot cast, palettes, art rules); art painter/director loop (`server/art-duet.mjs`, `art-gallery.mjs`, `PLAN_ART_PAINTER_DIRECTOR.md`); PC-98 canon.
- **Planned:** 9 art tasks blocked (aseprite-mcp, vapor-office, pc98-n1v6, f5-cast, u3f-polish); Aseprite only on the Windows box.

### F11 · Blueprint
- **Have:** Blueprint station Live (`src/BlueprintView.tsx`, `server/blueprint/`, `blueprintRewire.ts`, `blueprintDispatch.ts`) for React/Vite and Godot; `PLAN_BLUEPRINT_V1.md`.
- **Planned:** B2-B3 breadth beyond React/Godot.

### F12 · Wireframe
- **Have:** Wireframe station Live (`src/WireframeStation.tsx`, `WireframeCanvas.tsx`, `wireframeSpec.ts`), grid store `e0f1da30`, built-vs-mock diff `6cb8fc32` (`wireframeDiff.ts`), mock tab.
- **Planned:** Riff seat rebuild (`seat-unit`, blocked on review FAIL list); Blueprint sync.

### F13 · Storybook
- **Have:** Storybook station Live (`src/StorybookView.tsx` + Arc, Glossary, Items, Marks, Progress, Sheet), `server/storybook/`, `vs story`, EFI importer `dd389d44`; Code/Storybook tabs (`PLAN_CODE_STORYBOOK_TABS.md`).
- **Planned:** owner sign-off `DONECHECK_V3.md` (checks 1-9); later phases in studio `FUTURE_STATE.md` (no plan).

### F14 · Playtest
- **Have:** in-game overlay `godot/addons/vs_playtest` (F3 capture, F4 chat, debug bridge spike), export gate fix `b1581f81`. Playtest station in the Desk is Concept only (`src/stations/playtest.tsx`, no Body).
- **Planned:** `PLAN_RIFF_RETURN_1219.md`, `SPEC_REVIEW_PANE.md`; station body.

### F15 · Dial Room
- **Have:** station tab only, Concept (`src/stations/dials.tsx`, no Body).
- **Planned:** owner's station chain lists it next after Blueprint; no plan file found.

### F16 · Soundboard
- **Have:** station tab only, Concept (`src/stations/sound.tsx`, no Body); Darkroom filters audio tracks.
- **Planned:** owner's station chain; no plan file found.

### F17 · Phone
- **Have:** Android app + PWA (`src/PhoneCockpit.tsx`, `ShellV2PhoneTabs.tsx`, `PhonePairSheet.tsx`, `PhoneUsageView.tsx`), Meshnet pairing with fingerprint, Web Push (`server/push.mjs`), outbound relay `c18388e7`, `2b4b2fee`; `PLAN_ANDROID_END_STATE.md`. "Phone play" station (emulator/streamed phone) is Concept only (`src/stations/phone.tsx`).
- **Planned:** `PLAN_ANDROID_PHONE_PANE_1219.md`.

### F18 · Usage
- **Have:** Usage station Live (`src/UsageDashboard.tsx`, `server/usage-*.mjs`, `limits.jsonl`), quota alert (`server/quota-alert.mjs`), spend guards (`credit-guard.mjs`, `go-usage-guard.mjs`, `grok-usage-guard.mjs`), scheduler spend caps.
- **Planned:** usa-119 ledger day repair, usa-121 burn accuracy (blocked); real cap-message texts for ChatGPT / OpenCode Go / Grok.

### F19 · Release
- **Have:** Release Desk process and freeze (`PLAN_RELEASE_DESK.md`, `server/release.mjs`, sign scripts refuse outside the desk), `vs log handoff ... -> Release Desk`. Release station in the Desk is Concept only (`src/stations/release.tsx`).
- **Planned:** `rel-vsd-p3-assertion-runner` (blocked); station body; Windows signing via Azure.

### F20 · Code
- **Have:** Code tab in the project workspace switcher (`src/ProjectTabs.tsx:14`) returning to the agent/terminal view (`src/TerminalPanel.tsx`, `terminalStream.ts`). No file browser or change/diff view found in `src/`.
- **Planned:** none found.

### F21 · Setup and Guide
- **Have:** Tauri NSIS installer (`src-tauri/tauri.conf.json`), `PLAN_ONE_STOP_INSTALLER.md`, `PLAN_AUTO_UPDATE.md`, Linux host guide; `guide/` (Concepts, Setup) with wiki mirror; `SECURITY.md`, `docs/PRIVACY.md`.
- **Planned:** v0.4.0 unsigned (README); `PLAN_WIKI_2675.md` (copy, screenshots, parked); screenshots 01/03/04 flagged by wiki audit.

## Capabilities: who delivers them today

| Cap | Delivered now by (features / machinery) | Main gap |
|---|---|---|
| K1 Tell it once, it remembers | F2 One Chat, F10 Gallery canon; lead handoff + successor packet, commitment ledger, `vs pref` | packet is prose, not records; prefs not unified with rules files |
| K2 Nothing I say gets lost | F3 Inbox, F7 Timeline; commitments K1/K2 (`8d48656a`, `4e47147f`), bug runner, hub idea split | intake/ack not linked to One Chat |
| K3 Talk freely, build on my go | F2, F4; Apply to Promise, WF2 inert spaces (`PLAN_STUDIO_SCHEDULER_WF2.md`) | U8 undo; revision-bound assent |
| K4 Swarm builds in parallel | F8 Squad; worktrees, git/source/push guards, slot pool, drain/restart | autosweep report-only; single-runner lock |
| K5 Trust "done" | F19, F20; independent review ladder, typed verdicts (`server/verdict.mjs`), workaround gate, UX Review with overlap/click checks, merge/push gates | verdict parse rate (Gemini 58.9%), review stalls |
| K6 Try it | F6 Try, F14, F17; branch previews, `vs version` | `vs try` not shipped |
| K7 Point at what's wrong | F9 Darkroom, F11, F12, F13, F14 | Soundboard, Dial Room, Playtest station are Concept |
| K8 Only real decisions | F4 Decide, F5 Conference, F1; needs-you format, just-send-it, Crunch | interrupt-only rules |
| K9 Builds while I'm away | F7, F8; Studio Scheduler WF1 (1h+3h soak), Direction, Crunch, failover | dispatcher does not own merge end to end |
| K10 One glance when back | F1 Desk, F7 Timeline | Shell v2 snags |
| K11 Any model, no lock-in | F18 Usage; role/stakes routing, provider registry, own runner + VS MCP, rule shims per provider, 70% soft failover, workflow experiments | Paseo cutover; cap-message capture; new-model trials blocked |
| K12 Run it from anywhere | F17 Phone, F21; forge host (headless Linux), push | phone pane; Phone play station |

## Engine room (machinery under the guarantees)
- **Project remembers:** `server/commitments.mjs`, project ledger design (`docs/lanes/hub/PROJECT_LEDGER.md`), lead handoff (`PLAN_LEAD_HANDOFF.md`).
- **Isolation:** `vs worktree`, `runner/git-guard.mjs`, `runner/source-guard.mjs`, `.githooks/pre-commit`, managed scratch.
- **Independent checking:** `server/review-*.mjs`, `PLAN_REVIEW_LADDER_1218.md`, Tier A rule, override auth records.
- **Hard gates for every model:** `server/push-guard.mjs`, runner shims, agy/codex hooks (`PLAN_MODEL_AGNOSTIC_1211.md`).
- **Right model per job:** `server/role-route.mjs`, `stakes-ladder.mjs`, `spawn-route.mjs`, `provider-registry.mjs`.
- **Budget and leash:** studio scheduler + allocator, spend caps, owner priority queue (`PLAN_OWNER_PRIORITY_QUEUE.md`).
- **Survives restarts:** `server/restart-coord.mjs`, `vs restart request`, `PLAN_COORDINATED_DRAIN.md`.
- **Talk is inert:** `PLAN_BORING_MODE_B20D_APPLY_INERT.md`, `assertAuthorizedPromise`.
- **Keys and privacy:** sign scripts desk-only, local-only owner APIs, `docs/PRIVACY.md`, `docs/audits/`.
- **Improves itself:** workflow experiments EXP1-EXP20 (`docs/lanes/perfection/`), `PLAN_SCRIPTABLE_TURNS.md`; W1 re-baseline due 12-22.
