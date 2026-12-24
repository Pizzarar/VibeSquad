# Final walk of the new look (branch hub-final-walk, 12-24)

Method: test data at 1440x900. A script clicked every visible control in the page area, plus the first 4-8 controls each click opened.
A result of "nothing happened" was read by hand. Light theme repeats the page's own clicks, not what they open.

## Walked
Home, Timeline, Usage, Conference, Release, Gallery, Blueprint, Darkroom (light: page only, no clicks), Storybook, Try (playing and marking state), Wireframe (Boxes state).

## Not walked
- Feature page (only opened from Home and Timeline, its own buttons not clicked)
- Try with a new build waiting, and Try comparing two builds
- Decide (only opened from other pages)
- Wireframe steps Riff, Make, Implement and Diff
- Top bar, More menu, left project rail, Settings and the chat column

## Fixed on this branch
- Timeline: pointing at a count (moving, frozen, waiting...) turned it violet with unreadable coloured text (1.3 to 2.4 to 1). src/featureGantt.css:102
- Conference: with more than four models the rest were off the page and unreachable; the row now scrolls. src/ConferenceRoom.css:709
- All station pages: "Send to lane" is now "Send to"; "No live lanes" is now "No agent chat is open". src/ShellV2StationFrame.tsx:275,311
- Storybook > Views > Home: commit ids and "EFI" removed from the text. src/storybookLogic.ts firstSessionCopy, src/StorybookHome.tsx:28
- Decide: "N lanes" is now "N areas". src/BoringDecisionDesk.tsx:4439,6167

## Left: page | click | what happens | where | suggestion
- Home | New project | script's click timed out in both themes, cause not found | src/BoringHome.tsx:341 | click it by hand first; may be the script
- Home | New folder, Rename folder | opens a plain browser prompt, not a new-look box | src/BoringHome.tsx:755,766 | small in-page form (file has another owner now)
- Timeline | point at or pick a row, light | row text measures 4.32 to 1, just under 4.5 | src/featureGantt.css:297 | slightly darker text (idea-3598)
- Usage | Model routing, light | panel headings and notes measure 2.53 to 1 | .usage-panel-head, .usage-sub, .usage-empty; cause not found | use the readable text colour; check by eye
- Usage and Wireframe | Send to | greyed out in test data with no reason shown | src/ShellV2StationFrame.tsx:177 | add a reason, or hide it
- Release | Hold releases | form asks for a "Commit hash" | src/stations/ReleaseView.tsx:227 | fill in the current version by itself (Release has another owner)
- Release | Freeze release scope with empty boxes | only the browser's own "fill this in" hint | src/stations/ReleaseView.tsx:227 | same
- Darkroom | Filter > Needs Review or Good | tiles say NEEDS_REVIEW / PASS | from takeVerdict, src/darkroomBoard.ts:121; exact tile line not found | show "To review" / "Good"
- Blueprint | Details | shows "Adapter", "Kind" and a source file path | src/BlueprintView.tsx | plain words, or drop
- Storybook | Play from the start, when already there | nothing visible | src/StorybookView.tsx | grey it out at the start
- Wireframe | Agent brief | "Spec JSON", "Import JSON" | src/stations/WireframeBody.tsx | plain words
- Decide | the page | shows @lane codes; 4.07 to 1 in light | .boring-decision-code | project or feature name instead
- Decide | the page | "No recent done/decision" is cut off | src/BoringDecisionDesk.tsx | let it wrap

Already labelled "Coming soon": Try > Live tuning; Blueprint > Open screen.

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
False alarms: "focus only" on an already picked choice or an input; "GONE" when an earlier click changed the test data.
