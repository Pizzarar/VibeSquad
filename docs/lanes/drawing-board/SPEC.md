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
