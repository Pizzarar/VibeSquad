# UX Review desk R5: range c3e73294b..1643aa44b

**Verdict: FAIL.** 0 critical / 1 major / 3 minor / 3 nit. Tip reviewed: `1643aa44be5cb9e2fc1b0466ddf1daa03009b3db` (branch desk-phone-links).

Method: `vite build --outDir` into scratch (dist untouched), Playwright with mocked routes (no live server). Base build is `git archive c3e73294b`, also built in scratch. Sizes: 1440x900, 390x844, 320x844. Light and dark. Touch on phone sizes. Keyboard for notices. Screenshots are in `/home/brimblebean/.vibesquad/scratch/VibeSquad/desk278/shots/`. Previous round for this lane: R4 (a different unit).

## Status per ask
| # | Area | Result |
|---|------|--------|
| 1 | Phone answer notices (1/2/3, count line, close, focus) | Works. Findings m2, n1. |
| 2 | Phone worker link: loading / failed / gone / normal | Loading, gone and normal are right. **Failed is not shown (M1).** |
| 3 | Needs you → worker → Back → Forward → Back; long project name | Works at 390 and 320. Finding m3 (focus). |
| 4 | Phone Decide: Done recently under More | Works. |
| 5 | Decide: caps, sleeping line + age, Deferred, Grant ask, already-answered | Works. Finding m1. |
| 6 | Badge vs asks on page | Agrees (9 = 5 asks + 4 proposals, on desktop and phone). |
| 7 | Desktop notices and Decide vs base | Notices unchanged (see below). Decide differences are intended. |

## Findings

### M1 (major): a failed team load looks exactly like a slow one, with no way to retry
- Jobs hurt: opening a worker from a link; using the phone at all when `/api/teams` fails.
- Steps: 390x844, `/api/teams` returns 500, open `/?team=vibesquad&agent=rn-w1`. Also open plain `/` with the same failure.
- Saw (after 1.5 s and again after 16 s): the header pill says "Loading teams…", the health dot is gone, the body says "Loading…", and the worker title is blank. A slow load (held for 13 s) looks identical, so the user can't tell "wait" from "broken". The only exit is Back. On plain `/` the cockpit header says "Loading teams…" for good while Needs you still works. The health dot used to show "disconnected". It is now hidden whenever teams are not loaded, so the one signal that would say why is gone.
- Standard: the label should say what happened and what to do next. Now it says neither.
- Screenshots: `link-failed16-light.png`, `link-failed16-dark.png`, `link-slow13-dark.png` (identical), `plain-failed-dark.png`.
- Cause: `src/PhoneCockpit.tsx` `waitingForTeams = … !teamsLoaded` (the diff replaces the old `workerTeamParam && !requestedTeamKnown && !teamsLoaded` form). The header uses `!teamsLoaded ? "Loading teams…"`. Nothing reads an error state.
- Smallest fix: pass a `teamsError` flag next to `teamsLoaded`. When it is set, the header shows "Can't reach projects" (keep the health dot) and the worker body shows "Couldn't load your projects. Check the connection, then Retry." with a Retry button. Keep "Loading…" for the slow case only.
- Effort: small, about 30 lines. The loader must expose its error.

### m1 (minor): Decide count text doesn't add up to the page count
- 1440 and 390: the heading says "9 asks need you", the list says "3 shown · 2 deferred", and the project line says "3 decisions here (9 total)". The 4 proposals aren't named in any of them.
- The base build shows the same ("3 decisions here (9 total)"), so this is **pre-existing**. The range moves the Grant ask into the shown group (Deferred 3→2), which is intended.
- Fix: in the project line, say "5 asks + 4 proposals" or similar.

### m2 (minor): focus after closing notices
- 390, keyboard: closing the last notice with Enter moves focus to the bare `phone-cockpit` container (tabindex -1). Its accessible text is "VibeSquad Reconnecting… Settings…". It is not BODY, so the test passes, but a screen-reader or keyboard user gets no clear landing point.
- Browser Back and Forward on phone also leave focus on BODY. The URL and screen change correctly, but focus doesn't move to the new view's heading.
- Fix: land focus on the visible page heading or composer. For Back/Forward, focus the worker head or the Decide heading.
- Files: `src/BoringDecisionDesk.tsx` (focus target fallback list), `src/PhoneCockpit.tsx` (popstate).

### m3 (minor, mostly pre-existing): "gone" state has no next step in the body
- "That worker isn't running anymore." with the raw id "rn-ghost" as the title. The raw id is **pre-existing** (the old code also fell back to `workerAgentId`).
- The only exit is the Back pill in the header, and the body doesn't point to it.
- Fix: add "Go back to pick another." and show "Worker not found" instead of the raw id.

### Nits
- n1: notices at 390 and 320 take 24–30% of the screen. One long notice is 205 px (390) or 241 px (320). With two or more it caps at 253 px and the chat area is about 375 px. The composer is tall, so only about 100 px of transcript shows. The cap and the "N notices · Scroll for more" line work. The composer size is pre-existing.
- n2: "Loading…" is small, low contrast, and has no spinner (`link-slow-light.png`).
- n3: at 320, a long project name shows as "VibeSquad …" in a 131 px pill. With a single project the pill is disabled, so the full name can't be read anywhere in the header. All header buttons are 44 px tall and nothing overflows at 390 or 320 (sw = vw).

## Checked and fine
- Notices:
  - Close buttons are 119x44 on phone and 111x26 on desktop.
  - The count line appears only with 2 or more notices: "2 notices · Scroll for more", "3 notices · Scroll for more". It is hidden on desktop.
  - There is no horizontal overflow, and the text is not cut off.
  - Light and dark are both legible.
- Phone navigation: Needs you → Open chat → Back → Forward → Back → tap "← Back to Decide". Every step lands on the right screen, and the button label is "← Back to Decide" after Forward.
- Phone Decide: Done recently is under "More: Done recently · …", opens, and lists the finished item with its age.
- Decide:
  - Caps read "1 unit · up to $0.05 · 1,234,567 tok · 45 min". The duplicate "Cap maxUnits…" rows from base are gone. A change from base: "1.2M tok" is now exact "1,234,567 tok".
  - The sleeping line reads "2 asks in asleep projects not shown (oldest ask 5d) · Show them".
  - The Grant review override ask appears among the shown cards, with the "Grant review override" box.
  - The already-answered ask shows "Not sent, already answered: <ask> · option 1 "Yes"" with Close. That says what happened. In my mock the ask stays listed because the mocked server still returns it, so the "disappears" half is untested here.
- Desktop vs base: the notice CSS changes live only inside `@media (max-width: 600px)`, and the count head is `display:none` otherwise. The Decide differences from base are the Grant card in the shown group and the cap text. No other layout change.

## Owner decisions
- None needed. I'd treat M1 as the one fix before merge.

## Not checked
- The Deferred "jump" link was opened by clicking the summary only. I did not trigger a jump from a worker chat to a card inside Deferred (covered by `desk-decide-jump-count-browser`).
- Notices at 1440 in light and dark were measured but not screenshot-compared pixel by pixel to base. Base was compared on Decide only.
- Four or more notices; the sleeping line's age when only chat-only asks are asleep; a 409 that removes the card (mock limit above).
- The live server, real Android/iOS touch behaviour, and 3200x1800.
- The `closedMirrors.ts` logic itself (Desk277's code review).
