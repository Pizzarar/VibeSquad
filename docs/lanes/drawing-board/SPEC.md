# Wireframe (lane `drawing-board`, @Dra)

Owner renamed Drawing Board -> **Wireframe** 12-19 (UI-centric framing). Lane id unchanged.

## Purpose
In-app UI layout station: drag building blocks onto a canvas or trace over a mockup, save a layout spec agents build to, show a mockup-vs-built diff; syncs with @blueprint screens. First target: the Shell v2 timeline band.

## Units
- U1 (this): layout spec format + first spec. Plain JSON, one file per screen under `docs/lanes/drawing-board/specs/`, validated by `src/wireframeSpec.ts`.
- U2: canvas UI (reuse `Bbox`/`Point` from `src/darkroomAnnotate.ts`). Not started.
- U3: mockup-vs-built diff + @blueprint link (`src/BlueprintView.tsx`). Not started.

## "Timeline band" = the Promise track
Resolved 12-19. NOT `src/Timeline.tsx` (that is the chat timeline).
- Markup: `src/BoringShellV2.tsx` (`.shell-v2-track`, `data-testid="shell-v2-track"`, ~L283-340).
- Styles: `src/boringShellV2.css` (track rules ~L70-120, responsive ~L221-241).
- Logic: `promiseTrack()` in `src/shellV2Logic.ts`; data from `src/ChatPromiseStatus.tsx` sources.
- Owner: @desk (Shell v2). Wireframe never edits these files; U1 only reads them.
- Design source: `docs/PLAN_DESK_SHELL_V2.md`, `docs/research/one-coordinator/ui/timeline-concept.txt`.

## Known residuals (mock artifacts, M3b1)
- Pin parent-dir race (L2): `writeMockPin` writes a temp file then renames inside the artifact dir. A local process running as the same OS user can swap the parent directory between check and rename. Same-uid local only; accepted, not fixed. Owner-only API, scratch root outside the repo.
- WebRTC in a mock's nested srcdoc frame is not blocked by CSP in Chromium 159 (idea-2891, needs a browser-level policy); e2e marks it `t.todo`.
- The riff seat (M3b2) is NOT in this unit; it ships as its own unit with a recorded writer run.
## Riff seat unit (PARKED 12-19, gated on idea-2891)
- Branch `mock-seat-rebuild` @ `5d896a39` (4 fresh claude commits on 3d45b5ba). Station + API (M3b1) are live; the seat is not shipped.
- Gate: idea-2891 browser-level egress policy. Sol rn-4a763b165e79 H2: the station auto-runs seat-generated scripts while the sandbox can still egress, so private spec text can leave.
- Restart list (Sol FAIL 2/3/0): H1 stale older runner admits seats (seat capability check on the receiving runner: mock-seat.mjs:60, runner-client.mjs:310, runner-supervisor.mjs:207); H2 egress; M1 seat error text in cap record/`vs cap list` (runner-backend.mjs:999, 2275); M2 stranded seat + swallowed archive failure (runner-backend.mjs:1341, mock-seat.mjs:58/81); M3 abort race saves a version (mock-artifacts-routes.mjs:263, evidence.mjs:80).
- Prior history: m3b2 branch dfc94bb7 had four review rounds; every round found new non-owner readers, so restart with a reader census as the first deliverable.
