# VibeSquad UX Review — @desk R1: Leave sheet (incl. F7 Keep building), Return view, and F6 sidebar name fallback

- **Date:** 2026-12-15
- **Scope:** `7ff23fc7cdd4f7e52439a57035513b5dfd498081..476e77e9b16a4f1f220983af7ae9944a0e3c22b1` on branch `desk-wf2-f7-keepbuilding`
  - Commit `018e0c2a`: Fix Leave and Return digest UX and sidebar project names (F6)
  - Commit `476e77e9`: Desk F7: let owners keep a Squad building through quiet hours (`idea-2595`)
- **Previous rounds referenced:** `docs/UX_REVIEW_R52_desk-sweep-s2.md` (PASS 0/0/2), W3 Leave sheet review (`desk-w3-leave/docs/UX_REVIEW_desk_R1.md`, PASS 0/0/6).
- **Verdict:** **PASS — 0 critical / 0 major / 6 minor** (`476e77e9b16a4f1f220983af7ae9944a0e3c22b1`)

---

## Setup & Coverage

- **Browser & harness:** Vite dev server against cwd (`desk-wf2-f7-keepbuilding`), Playwright + headless Chromium (`159.0.8154.6`) with extracted GTK/ATK/X11 shared libs in scratch (`LD_LIBRARY_PATH`, no sudo). Zero page errors across all runs.
- **Viewports & themes:** `3200×1800` (4K @ 120%) dark + light, `1920×1080` dark + light (all 4 configs).
- **Mocks (`?demo`):** Mocked `/__vibesquad/health` (`localAccess: "full"`), `/__vibesquad/leave`, `/__vibesquad/return`, and `PUT /__vibesquad/teams/:id/keep-building` (including simulated 500 failure). No live settings or data written.
- **Automated suite run in foreground:**
  - `node --test test/desk-f7-keep-building.test.mjs test/desk-w3-leave-sheet.test.mjs test/desk-w2-return-digest.test.mjs test/bor-b20b-leave-return-overlays.test.mjs` — **18/18 PASS**.
  - `node --test test/desk-w3-leave-sheet-e2e.test.mjs test/desk-w2-return-view-e2e.test.mjs` — **4/4 PASS**.
- **Evidence screenshots (untracked, `docs/shots/ux-review-desk-r1/`):**
  - Standard `?demo` flows: `d3200-01-home.png`, `d3200-02-ctrlj.png`, `d3200-03-two-expanded.png`
  - Leave sheet (open, toggled, error, edge states): `d3200-leave-open.png`, `d3200-leave-toggled.png`, `d3200-leave-error.png`, `l3200-leave-open.png`, `d1920-leave-open.png`, `d1920-leave-edge.png`, `l1920-leave-open.png`, `l1920-leave-toggled.png`, `l1920-leave-error.png`
  - Return view (full page & modal overlay scrolled): `d3200-return-open.png`, `l3200-return-open.png`, `d1920-return-open.png`, `l1920-return-open.png`, `d3200-return-overlay-scrolled.png`, `l3200-return-overlay-scrolled.png`, `d1920-return-overlay-scrolled.png`, `l1920-return-overlay-scrolled.png`

---

## Status vs Previous Rounds

| Item | Status | Evidence |
|---|---|---|
| W3 R1 m4: Leave sheet backdrop click does not dismiss | **Fixed** | `BoringLeaveSheet.tsx:153-157`; verified `closedOnBackdrop: true` in all 4 configs. |
| W3 R1 m3: Leave sheet `[role="alert"]` has no error styling | **Open (still minor → m3)** | `l1920-leave-error.png`: error text renders in plain `--text` with transparent background. |
| F6: Return overlay double header / separate Close toolbar | **Fixed** | `BoringAde.tsx:1498`, `BoringReturnView.tsx:146-154`, `boringReturnView.css:21-33`; single sticky header (`Mark as seen` + `Close`, `closeCount: 1`), verified scrolled at 1920×1080 dark & light (`d1920-return-overlay-scrolled.png`, `l1920-return-overlay-scrolled.png`). |
| F6: Studio budget repeated per project card | **Fixed** | `server/desk-budget.mjs:42-50`, `BoringLeaveSheet.tsx:170`, `BoringReturnView.tsx:155`; shown once at top (`Studio spent … · Studio cap …`) with clean per-project spend in card footer / Max spend. |
| F6: Sidebar blank row when `team.name` is missing | **Fixed in sidebar (partial elsewhere → m6)** | `BoringAde.tsx:1394` (`v.team.name || v.team.id`), verified by `bor-b20b-leave-return-overlays.test.mjs` dark + light; breadcrumb/chips still read `team.name` directly. |
| F7: Leave sheet "Keep building while I'm away" toggle + quiet hours summary | **Works (minor polish → m1, m2, m4)** | `PUT /__vibesquad/teams/vibesquad/keep-building` sends `{"enabled":true/false}`, toggles cleanly, disables on `busy` or `keepBuilding == null`, shows quiet hours + autonomy status (`d3200-leave-open.png`, `d1920-leave-edge.png`). |
| F7: Return view `Kept building overnight` indicator | **Works** | Crisp pill + tooltip (`"Quiet hours exemption was on during this period"`) in both dark & light, full-page and overlay (`d3200-return-open.png`, `l1920-return-overlay-scrolled.png`). |

---

## Invariants Check (`?demo`, 3200×1800 & 1920×1080)

- **Counts agree:** `Needs you 5` matches visible rows; collapsed VibeSquad badge (`4`) + Escape From Idle (`1`) = `5`. Pass.
- **Breadcrumb = selected row = open agent:** Verified on Home (`Decision Desk`), Project A (`VibeSquad › Overview`), Project B (`Escape From Idle › Overview`), `Ctrl+J` (`VibeSquad › Desk › Worker` with `Audit - token scout` selected in sidebar and open in chat, `d3200-02-ctrlj.png`), and Needs-you click (`Escape From Idle › Main Game › Lead`). Pass.
- **Expanded projects share one shape:** `d3200-03-two-expanded.png` confirms VibeSquad and Escape From Idle share identical Trinity (`DESK`) + `LANES` hierarchy. Pass.
- **Sidebar footer y stability:** `footerY: 1667` unchanged between Home and post-`Ctrl+J`. Pass.
- **No horizontal overflow:** `overflowX: false` across Leave sheet, Return view, and Return overlay in all 4 viewport/theme configs. Pass.

---

## Findings

### Critical
None.

### Major
None.

### Minor

#### m1 · `"Turning on sets autonomy to Build."` still renders when `Keep building while I'm away` is already checked
- **Job hurt:** Job 2 (Monitor) / Job 5 (Intervene) — creates contradictory copy on an already-exempt Squad whose autonomy is unset (e.g., default implicit `efi` exemption before a toggle, or a project whose autonomy was cleared while `keepBuilding` stayed ON).
- **Evidence:** `d3200-leave-open.png`, `l3200-leave-open.png`, `d1920-leave-open.png`, `d1920-leave-edge.png` — on the checked `Escape From Idle` / `Efi` row (`checked: true`), `"Turning on sets autonomy to Build."` still appears beside the checked box.
- **Cause:** `src/BoringLeaveSheet.tsx:80` checks `{keepBuilding != null && !direction?.autonomy && ...}` instead of checking that `keepBuilding` is currently `false`.
- **Fix:** Change the condition to `{keepBuilding === false && !direction?.autonomy && <span>Turning on sets autonomy to Build.</span>}`.
- **Files:** `src/BoringLeaveSheet.tsx:80` · **Effort:** XS.

#### m2 · Disabled `Keep building while I'm away` checkbox (`keepBuilding === null`) lacks disabled label styling and tooltip
- **Job hurt:** Job 5 (Intervene) — when quiet hours settings are unreadable/unavailable, the checkbox is disabled, but its label keeps full `--text` brightness and `cursor: pointer`, appearing clickable until clicked.
- **Evidence:** `d1920-leave-edge.png` (`VibeSquad` row: `checked: false, disabled: true`); `src/boringLeaveSheet.css:66`.
- **Cause:** `.leave-overnight label` sets `cursor: pointer` unconditionally with no `:has(input:disabled)` muted/default-cursor rule and no `title` explaining why the toggle is unavailable.
- **Fix:** Add `.leave-overnight label:has(input:disabled) { color: var(--text-dim); cursor: default; }` and attach a `title="Quiet hours settings are unavailable."` when `keepBuilding == null`.
- **Files:** `src/boringLeaveSheet.css`, `src/BoringLeaveSheet.tsx` · **Effort:** XS.

#### m3 · Leave sheet save/load errors (`role="alert"`) still have no error styling
- **Job hurt:** Job 5 (Intervene) — if `PUT /keep-building` or `PUT /direction` fails (e.g., 503 settings file unreadable), the error text renders in plain body ink with a transparent background and blends into card metadata.
- **Evidence:** `l1920-leave-error.png` (`"Settings file is locked by another process."`, computed `color: rgb(243, 241, 247)` dark / dark ink light, `backgroundColor: rgba(0, 0, 0, 0)`); `src/BoringLeaveSheet.tsx:82,163` and `src/boringLeaveSheet.css` (no `[role="alert"]` rule). Carried from W3 R1 m3.
- **Fix:** Add `.leave-sheet [role="alert"] { color: var(--st-err); background: var(--st-err-bg); border-radius: 6px; padding: 8px 10px; margin: 12px 0 0; }`.
- **Files:** `src/boringLeaveSheet.css` · **Effort:** XS.

#### m4 · `LeaveProjectCard` shadows fresh `project.direction` when cached `getTeams()` entry has `direction: undefined`
- **Job hurt:** Job 2 / Job 5 — if the client's cached `teams` entry exists with `direction: undefined` (observable in `?demo` and before a `refreshTeams()` hydration), `registered ? registered.direction : project.direction` discards the fresh direction returned by `/__vibesquad/leave`, rendering `Not set` and `Hold here` even when the server reported active values.
- **Evidence:** `d3200-leave-open.png`, `l3200-leave-open.png` (digest returned `priority: "push"`, `autonomy: "health"`, `hold: {...}` while selects showed `Not set` and `Hold here`); `src/BoringLeaveSheet.tsx:26-27,46-47`.
- **Fix:** Use `registered?.direction ?? project.direction` (and represent explicit direction clears as `{}` rather than `undefined` if needed).
- **Files:** `src/BoringLeaveSheet.tsx:26-27,46-47` · **Effort:** XS.

#### m5 · Sticky Return overlay header has no bottom hairline divider when cards scroll beneath it
- **Job hurt:** Visual polish when scrolling multi-project Return digests inside the modal overlay at 1920×1080.
- **Evidence:** `d1920-return-overlay-scrolled.png`, `l1920-return-overlay-scrolled.png` — sticky header masks scrolled content cleanly via solid `--bg-elev`, but lacks the bottom hairline divider used by `.leave-sheet-header`.
- **Fix:** Add `border-bottom: 1px solid var(--border)` (and matching horizontal/bottom spacing) on `html[data-vibe="boring"] .boring-return-overlay .return-view-header`.
- **Files:** `src/boringReturnView.css:21-27` · **Effort:** XS.

#### m6 · F6 project name fallback (`team.name || team.id`) is only in the sidebar row, not breadcrumb / picker / topbar chips
- **Job hurt:** Invariant 4 (breadcrumb = selected row = open agent) when a project entry in `teams.json` omits `name` or uses whitespace-only `name`.
- **Evidence:** `src/BoringAde.tsx:1394` uses `v.team.name || v.team.id`, whereas `:923` (`boringBreadcrumb({ project: selView?.team.name ?? "" })`), `:1047` (split picker), `:1531` (`ProjectTabs`), and `:1533` (`DirectionChip`) read `team.name` directly without fallback.
- **Fix:** Share a `teamLabel(team) => team.name?.trim() || team.id` helper across sidebar, breadcrumb, picker, tabs, and direction chip.
- **Files:** `src/BoringAde.tsx:923,1047,1394,1531,1533` · **Effort:** XS.

---

## Owner Decisions

None.

---

## Findings Routing (Inbox cards for `@desk`)

- m1: Gate `"Turning on sets autonomy to Build."` on `keepBuilding === false && !direction?.autonomy` (`BoringLeaveSheet.tsx:80`).
- m2: Mute disabled `Keep building while I'm away` label (`cursor: default`, `--text-dim`) + tooltip when `keepBuilding == null`.
- m3: Style `.leave-sheet [role="alert"]` with `--st-err` / `--st-err-bg` (`boringLeaveSheet.css`).
- m4: Fall back to `project.direction` when `registered?.direction` is undefined (`BoringLeaveSheet.tsx:27`).
- m5: Add a subtle bottom divider on `.boring-return-overlay .return-view-header` when sticky-scrolling (`boringReturnView.css:21-27`).
- m6: Extend `team.name?.trim() || team.id` fallback from sidebar row to breadcrumb, split picker, tabs, and direction chip (`BoringAde.tsx`).

PASS 0/0/6 476e77e9b16a4f1f220983af7ae9944a0e3c22b1
