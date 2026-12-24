# UX Review desk R6: range 09f684c03..ac1260dd9 (branch desk-phone-leftovers)

**Verdict: FAIL.** 1 critical / 0 major / 4 minor / 1 nit. Tip reviewed: `ac1260dd9`. Previous round for this lane: R5.

Method: tip and base (`09f684c03`) both built with `vite build --outDir` into scratch, served with fixtures copied from the three desk-phone tests (no live server). Each also had a build with a one-line `window.__setLocalAccess` hook, added only in the scratch copy, to flip read-only mid-session. Sizes: phone 390 and 320, desktop 1280x900. Light and dark. Touch on phone. Driver: `~/.cache/vs-test-tmp/desk288/drive.mjs` and `repro.mjs`. Raw results: `out-tip.json`, `out-base.json`, `repro-*.json`. Screenshots: `~/.cache/vs-test-tmp/desk288/shots/` (`tip-*` and `base-*`).

## Status per ask
| # | Change | Result |
|---|--------|--------|
| 1 | Phone "Retry projects" button and focus | Strip button works (label, border, 44 px tall, focus kept). Findings m1, m2. |
| 2 | Phone "Worker not found" | Works at 390 and 320, light and dark. |
| 3 | Decide count lines | Add up to 9 and read well. Finding m3, n1. |
| 4 | Read-only: no Apply or Revoke | **Crashes the screen when read-only turns on while a proposal card is open (C1).** Findings m4. |

## Findings

### C1 (critical): the whole screen crashes when a device becomes read-only while a proposal card is showing
- Job hurt: reading a proposal on a device that is read-only. This is the exact case change 4 is for.
- Steps (A, the realistic one): desktop 1280x900, `/?view=decisions`, one pending proposal. The `/health` reply says `localAccess: "read-only"` but takes 2.5 s. The card shows Apply while waiting. The health reply lands.
- Steps (B, the one you named): same page as owner, click Apply (the "Authorizing … in 8s" line and Undo show), then switch the device to read-only.
- Saw: the whole app is replaced by "VibeSquad hit an error while drawing the screen. Cannot read properties of undefined (reading 'next') [Reload]". Same crash for an idle card (no countdown). No request is sent (`authorize` write count 0), so nothing is authorized, but the user is told nothing about that.
- Expected: the card keeps the details, drops Apply, and says what happened to a pending apply.
- On base `09f684c03`: **no crash**. Scenario A shows "Only the owner can apply." Scenario B shows the old bug: the apply still goes through (`authorize` was sent, card says "Authorized r1 ✓" while Apply is hidden). So the crash is new, the underlying bug was real.
- Screenshots: `shots/tip-mid-2-after-switch.png`, `shots/tip-r1-slow-health-readonly.png`. Base for comparison: `shots/base-mid-2-after-switch.png`, `shots/base-mid-3-after-8s.png`.
- Cause: `src/ProposalApplyCard.tsx:192`: `useDeviceRole() === "owner" && !useLocalReadOnly()`. The second hook is skipped when the role is not owner, so the hook count changes between renders (React hooks-order error). The role always changes with read-only (`src/userName.ts` `setLocalAccess` sets role "read-only"), and the role starts as "owner" until `/health` answers, so any card mounted before `/health` returns is exposed.
- Fix: call both hooks first, then combine: `const role = useDeviceRole(); const ro = useLocalReadOnly(); const owner = role === "owner" && !ro;`.
- Files: `src/ProposalApplyCard.tsx`. Effort: 2 lines, plus a browser test with a delayed health reply. The writer's own static test does not catch it because it mocks the hooks as plain functions.

### m1 (minor): the Retry button in the body looks and reads differently from the strip button
- Job hurt: recovering when projects fail to load.
- Steps: 390 or 320, `/api/teams` 500, stay on the Chat tab (or open a worker link).
- Saw: the body button says "Retry" with no border (white on cream in light, `border: 0`), 76x44. The strip on the Needs you tab says "Retry projects" with a border. The ask says the button should be called "Retry projects" and look like a button. Only the strip got that.
- Expected: same label and look in both places.
- Screenshots: `shots/tip-retry-chat-light-320.png` vs `shots/tip-retry-needs-light-320.png`.
- Cause: `src/PhoneCockpit.tsx` ~679 `<Empty … action="Retry">`; `src/styles.css:6681` `.phone-empty .btn` has no border.
- Also pre-existing on base (it says "Retry" there too).

### m2 (minor, pre-existing): the "why" is cut off in the header and the Needs tab says "0 asks need you" when nothing loaded
- At 320 the header pill reads "Can't reach…" (`shots/tip-retry-needs-light-320.png`). The Needs tab below says "0 asks need you" and lists "Main Game Project 0", which reads like good news. Same on base.
- Fix: when teams failed, show "Can't load" in the Decide heading instead of "0 asks". Not in this range's scope; card it.

### m3 (minor): "9 waiting" in the feed line vs "9 asks need you" in the heading
- Two words for one number on the same screen. Both are right. Use "need you" in both.
- Where: the `waiting` wording in `src/BoringDecisionDesk.tsx` meta line.

### m4 (minor, from code, not seen because of C1): a cancelled apply is not explained
- When read-only turns on during the countdown the "Going ahead in Ns / Undo" text and the Undo button disappear. The card then only says "Only the owner can apply." ("Only the owner" is also wrong for a device that is the owner but read-only.) Nothing says "Read-only is on, so nothing was sent."
- Fix: when the countdown is cancelled by read-only, show "Read-only turned on. Nothing was approved." and use "This device is read-only" as the reason.
- Files: `src/ProposalApplyCard.tsx` (the effect near line 226), `src/proposalApplyLogic.ts:33`.
- Also: a read-only card has no "Open in Proposals" button, because it sits inside `owner &&` (pre-existing).

### n1 (nit, pre-existing): at 320 the "LEAN Option A" chip breaks as "Optio / n A"
- `shots/tip-decide-dark-320.png`. Not in the range.

## Checked and fine
- Retry strip: button 134x44 at 390 and 320; border and fill visible in light and dark; busy state says "Retrying…" and stays focused (`aria-disabled`, not `disabled`); a second Enter is ignored. On success focus lands on the "Decide" heading (base: BODY). Tab order: Settings, More, Retry projects, then the Decide controls. No sideways scroll (sw = vw).
- Worker not found: header "Worker not found" (base: raw `rn-ghost`), body "That worker isn't running anymore. Tap Back to pick another." Back is 80x44. Light and dark, 390 and 320.
- Decide counts at 1280: "Oldest first · 9 waiting: 3 shown, 2 deferred, 4 proposals" (419 px, one line) and "3 decisions here (9 total: 2 deferred, 4 proposals)" (350 px, one line). At 390 the feed line wraps to 2 lines, the project line to 2 lines. At 320 both are 2 lines, nothing is clipped, no sideways scroll. The parts add up to 9. Base showed "3 shown · 2 deferred" and "(9 total)".
- Read-only load (health fast) on desktop: card shows details and "Only the owner can apply.", no Apply, no Revoke, no buttons in the card. On phone the Needs you tab says "Needs you is available to the owner with editing enabled." (same as base).

## Already on base 09f684c03
- m1 (body says "Retry", no border), m2, n1, the missing "Open in Proposals" for read-only, and the "Only the owner" wording.
- The old bug in C1 scenario B (apply still sent after read-only) was on base. The crash was introduced by this range.

## Owner decisions
- None required. Recommendation: fix C1 and m1 in this unit; card m2 and m4's wording to the Decide lane.
