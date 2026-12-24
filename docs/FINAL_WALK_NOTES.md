# Final walk of the new look (branch hub-final-walk, 12-24)

Method: test data at 1440x900. A script clicked every visible control in the page area, plus the first 4-8 controls each click opened.
A result of "nothing happened" was read by hand. Light theme repeats the page's own clicks, not what they open.

## Walked
Home, Timeline, Usage, Conference, Release, Gallery, Blueprint, Darkroom (light: page only, no clicks), Storybook, Try (playing and marking state), Wireframe (Boxes state), Feature page (3 test features: being checked, needs your OK, waiting on another), Decide.

## Not walked
- Feature page states: parked, stopped, finished, could not load
- Try with a new build waiting, and Try comparing two builds
- Decide in light: most clicks came back GONE (the test data's mock stream), so only the look was checked there
- The rail with folders in it (the test data has none), and most of the deeper Settings controls

## Fixed on this branch
- Timeline: pointing at a count (moving, frozen, waiting...) turned it violet with unreadable coloured text (1.3 to 2.4 to 1). src/featureGantt.css:102
- Conference: with more than four models the rest were off the page and unreachable; the row now scrolls. src/ConferenceRoom.css:709
- All station pages: "Send to lane" is now "Send to"; "No live lanes" is now "No agent chat is open". src/ShellV2StationFrame.tsx:275,311
- Storybook > Views > Home: commit ids and "EFI" removed from the text. src/storybookLogic.ts firstSessionCopy, src/StorybookHome.tsx:28
- Decide: "N lanes" is now "N areas". src/BoringDecisionDesk.tsx:4439,6167

Branch hub-final-words, 12-24: Darkroom take states, Storybook Play from the start, Blueprint Details, the Wireframe agent brief.
Wireframe Riff, Make, Implement and Diff were walked in dark and light: the Blueprint button now opens the Blueprint tab, and a missing mock gets a plain message.

## Left: page | click | what happens | where | suggestion
- Home | New project | script's click timed out in both themes, cause not found | src/BoringHome.tsx:341 | click it by hand first; may be the script
- Home | New folder, Rename folder | opens a plain browser prompt, not a new-look box | src/BoringHome.tsx:755,766 | small in-page form (file has another owner now)
- Timeline | point at or pick a row, light | row text measures 4.32 to 1, just under 4.5 | src/featureGantt.css:297 | slightly darker text (idea-3598)
- Usage | Model routing, light | panel headings and notes measure 2.53 to 1 | .usage-panel-head, .usage-sub, .usage-empty; cause not found | use the readable text colour; check by eye
- Usage and Wireframe | Send to | greyed out in test data with no reason shown | src/ShellV2StationFrame.tsx:177 | add a reason, or hide it
- Release | Hold releases | form asks for a "Commit hash" | src/stations/ReleaseView.tsx:227 | fill in the current version by itself (Release has another owner)
- Release | Freeze release scope with empty boxes | only the browser's own "fill this in" hint | src/stations/ReleaseView.tsx:227 | same

### Second walk: Feature page and Decide (findings as walked; the Decide and proposal card ones were fixed later on hub-final-walk and hub-decide-skips, except See it > Open with a data: address)
Feature page: every button did something in dark and light, and no text was cut, faint or in code words. No fix needed in the three states walked.
Decide, all in the new look only (`useMockLayout`; keep the old look and the phone as they are):
- More > who is working | @lane codes; tag "done" (4.07 to 1 in light) | src/BoringDecisionDesk.tsx:4496,4501 | leave both out in the new look
- More > who is working | "No recent done/decision" is cut off | src/BoringDecisionDesk.tsx:4505, src/boring.css:2274 (six-column grid), 2337 (nowrap) | say "Nothing finished lately", put it on its own row and let it wrap
- More > who is working | headed "Live Status", "Desk", "no lead", "waiting · 1" | src/BoringDecisionDesk.tsx:4447, 4185-4191, label at 646 | "Who is working now", "Overlord", "nobody on it", "1 question"
- More > review skips | "Standing waivers", "New waiver", and a form asking for lane, branch and promise reference | src/BoringDecisionDesk.tsx:1773-1890, 1996-2060 | plain words; the form is too technical for this page
- Proposals | "open · Not authorized · lane ui", "prop-1 r1", "Kind explore", "Curiosity", "Apply · prop-1 r1" | src/ProposalApplyCard.tsx:80-150, terms in src/proposalApplyLogic.ts:316 | plain words under useSkin(); the chat shows the same card, and test/desk-apply-a2-card.test.mjs and the a3/a4 e2e tests pin the old words
- Proposals, light | the main button is white on teal, 3.00 to 1 | .btn.ok in the proposal card | use the new look's button colours
- One pick left | button says "Go with the 1 pick" | src/BoringDecisionDesk.tsx:5510 | "Go with this pick"
- See it > Open | nothing happened in the test, where the picture is a data: address; browsers may block opening those in a tab | src/BoringDecisionDesk.tsx:4940 | check with a real picture address
- Sweep question > Review sweep | asked the server for a preview, then nothing visible | src/BoringDecisionDesk.tsx:1508 | the test data has no answer for it; check by hand

Not an app bug as far as seen: Feature page > Go to Decide drew the error screen in the Timeline test data. That data answers the single-proposal request with a list, so src/ProposalApplyCard.tsx:176 got no proposal. The real answer was not compared. A guard there (no proposal: show "Could not load this proposal") would stop one bad answer from taking down the whole screen.

Already labelled "Coming soon": Try > Live tuning; Blueprint > Open screen.

### Third walk: top bar, More menu, project rail, Settings, chat column (branch hub-walk-frame)
Every top bar, More and rail control did something in dark and light. Walked at 1440x900 with the topbar and chat test data.
Known false alarms here: pressing the page or section already open; Retry when the test data fails again; Changes in the chat tools draws an error because the test data has no list.
Changed and tested (test/station-send-to-browser.test.mjs is new): Send to opens and says why it cannot send; "Crunch mode" in More; the network warning, Before you leave, While you were away and two Settings rows in plain words.
Also fixed and tested in test/chat-mock-browser.test.mjs (dark and light): Settings > Done has dark text in light; a tool line under the pointer is readable (its words kept a muted colour on violet); Agent traffic shows names, or "Another agent" when the sender is not in the list; plain words in Secure input, Settings > Team and Settings > About.
Left:
- Chat | the Secure input menu item's tooltip still says "0600 temp file" | src/Composer.tsx:945, src/BoringComposerBar.tsx:48 | plain words in the new look (test/secret-input.test.mjs pins the Composer one)
- Settings, Team | "Reset to disk" and the id, path and token fields are still technical | src/TeamSettingsModal.tsx | plain words in the new look
- Settings, About | Unstick closes every other Node program on the computer, not only VibeSquad's; the text now says so | server/unstick.mjs:87 | decide whether it should ask first
- Project rail | Delete folder uses the browser's own box | src/ShellV2ProjectRail.tsx | in-page confirm
- Not walked: the rail on Home, the rail with folders, controls inside the other Settings sections, Apply to Promise in chat (shows on hover, the script could not reach it), Search chats

## Old cards
- idea-3607 Darkroom "Make the N missing": the button, the list and the confirm step work. The Painting state was not checked.
- idea-3598 Timeline light: nothing below 4.45 to 1 at rest; the hover case is fixed; the picked row (4.32) is left.
- idea-3537 Try purpose: marks, compare and "Coming soon" tuning are there; the whole loop was not walked.
- idea-3547, idea-3571 Wireframe: not checked.

## Run the walker again
`~/.vibesquad/scratch/VibeSquad/hub-final-walk/walk.sh <out name> <test file without -browser.test.mjs> <screenshot name regex> "<test name regex>"`
It makes and deletes its own test/zz-walk-*.mjs. Output: out/<name>.txt and .jpg. One page takes 1 to 5 minutes.
Set WALK_PREP to open the page's tab, for example `async p=>{await p.locator('#station-tab-darkroom').click()}`.
WALK_KIDS and WALK_MAX limit the clicks; WALK_THEMES=light does one theme.
Run `npx vite build` first: the walker clicks the built pages in dist, not the source.
Feature page: `walk.sh feature timeline-mock-gantt gantt-1440 'Unpark clears'` with WALK_SCOPE='[data-testid=feature-detail-frame]' and a WALK_PREP that goes to `agent=feature%3Awork%3Aw-layout`.
Decide: `walk.sh decide decide-mock 'decide.*dark' 'layout, lean box'` with WALK_SCOPE='[data-testid=boring-decisions-view]' and a WALK_PREP that clicks shell-v2-decide-open.
Try, not run yet: try-mock test "polling offers a new build", shots try-newbuild-dark (new build waiting) and try-compare-dark (comparing). Each click reloads the page and that loses the state, so WALK_PREP must set it up again (pick the older build; press Compare with last).
False alarms: "focus only" on an already picked choice or an input; "GONE" when an earlier click changed the test data.
