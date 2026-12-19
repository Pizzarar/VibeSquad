# B5 verification (round 3)

Closes the round-3 Tier A High for B5 (rn-30a37ada024b): that review was static-only, with no shell. Every command below was run in the `storybook-v3-b5` worktree on the round-3 fix tree (parent `6c4bfd78` plus the round-3 fixes), Sat 2026-12-19 around 12:10 AM ET.

## EFI comparison vs `BASELINE_V3.txt`

All 11 check counts and all 4 signal counts are identical. Only `sha` differs, because the EFI repo's origin/default moved from `7d9517e6` to `6d03786e` after the baseline was taken on 12-15. The installed `vs` and this tip's `node cli/vs.mjs` print the same output.

```diff
1c1
< [STORYBOOK] sha=7d9517e6 #3=19 #5=2 #7=4 #8=120 #11=5 #14=6 #15=232 #16=14 #17=27 #18=2 #19=5 total=436
---
> [STORYBOOK] sha=6d03786e #3=19 #5=2 #7=4 #8=120 #11=5 #14=6 #15=232 #16=14 #17=27 #18=2 #19=5 total=436
```

```text
$ vs storybook check efi
[STORYBOOK] sha=6d03786e #3=19 #5=2 #7=4 #8=120 #11=5 #14=6 #15=232 #16=14 #17=27 #18=2 #19=5 total=436
[STORYBOOK] signals coverage=232 integrity=12 cohesion=72 signoff=5077
exit=0
$ node cli/vs.mjs storybook check efi   (this worktree tip)
[STORYBOOK] sha=6d03786e #3=19 #5=2 #7=4 #8=120 #11=5 #14=6 #15=232 #16=14 #17=27 #18=2 #19=5 total=436
[STORYBOOK] signals coverage=232 integrity=12 cohesion=72 signoff=5077
exit=0
```

## TypeScript (x2)

```text
$ npx tsc --noEmit
exit=0
$ npx tsc --noEmit -p tsconfig.server.json
exit=0
```

## Tests

The `npm test -- --queue` slot was held by three other agents' full runs; this run sat at queue position #3 for 20 min until its `timeout 1200` ended it. These targeted files were therefore run directly with the same `--import ./test/setup/hermetic.mjs` the runner uses, in the foreground. The full queued suite is still owed (the B6 doneCheck runs it).

Storybook (all `test/storybook-*.test.mjs`) + teams-registry + crunch-palette + settings-home + project-tabs:

```text
$ node --test --test-concurrency=2 --import ./test/setup/hermetic.mjs test/storybook-api.test.mjs test/storybook-changes.test.mjs test/storybook-cli.test.mjs test/storybook-efi-adapter.test.mjs test/s
  … (30 files)
# tests 386
# suites 6
# pass 385
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 29537.842856
exit=0
```

The one skip is pre-existing: `storybook-review.test.mjs` "real EFI (if /tmp snapshot present): counts". The live EFI check above covers it.

`test/teams-registry.test.mjs` alone:

```text
$ node --test --import ./test/setup/hermetic.mjs test/teams-registry.test.mjs
# tests 7
# pass 7
# fail 0
# skipped 0
exit=0
```

`test/storybook-studio-ui.test.mjs` (real Chromium, 1440 and 390 px; 0 skipped):

```text
$ node --test --import ./test/setup/hermetic.mjs test/storybook-studio-ui.test.mjs
ok 1 - real mount at 1440: outline, card findings, step title, labels, severity order, header count, focus, live edit, dismissal
ok 2 - 390 px: no overflow, outline not height-capped, active row visible, header keeps name and needs-you text
ok 3 - Init: focus lands on the card heading; an unwritable checkout explains itself
ok 4 - cold load with no cached registry mounts Studio without EFI requests
ok 5 - a failed first registry read keeps the loading gate (no EFI requests) and retries into Studio
ok 6 - the index poll resumes after a transient error without a manual Retry
ok 7 - settings toggle persists studioEnabled to teams.json and reopens as Studio
ok 8 - round 3: dialogue text titles, outline filters, deep link round trip and clipboard fallback
ok 9 - round 3: outline filters fit at 390 px
ok 10 - round 3: keyboard Retry leaves a visible focus ring on the workspace
ok 11 - round 3: the settings search jump focuses the Studio checkbox
ok 12 - round 3: Storybook probes wait for the registry to settle
ok 13 - round 3: index backoff does not pile abort listeners on the poll signal
# tests 13
# pass 13
# fail 0
# cancelled 0
# skipped 0
# duration_ms 43685.811417
exit=0
```

## Round-3 Low findings → fix → test

"Fail→pass" means the new test failed with the pre-fix source swapped back in and passes on the fix.

| # | Finding | Fix | Test (fail→pass) |
| --- | --- | --- | --- |
| 1 | Text-only dialogue nodes titled by key (`start`) | `titleOf` falls back to `data.text` (`StudioWorkspace.tsx`) | studio-ui "round 3: dialogue text titles…" ✔ |
| 2 | No Copy deep link on card | Card button copies `?sb=<squad>&node=<id>`; Studio opens with `?node=` selected and strips it; without a clipboard it shows a select-all field | same test: clipboard, round trip in new page, fallback ✔ |
| 3 | No act/faction/area/speaker outline filters | Four selects (PR22 PLAN_V1 "Left: outline"); dialogue speaker includes node speakers; entity names as labels | same test + "outline filters fit at 390 px" ✔ |
| 4 | Probes before registry settles | `probeStorybook` defers until `teamsSettledNow()` through a one-shot `subscribeTeams`; Studio Squads still skip | studio-ui "probes wait for the registry to settle" ✔; view-logic "probes wait for the registry to settle…" ✔ |
| 5 | Backoff piles abort listeners | Timer resolve removes its abort listener | studio-ui "index backoff does not pile abort listeners" ✔ |
| 6 | Retry focus hides ring | **Did not reproduce.** The global U2 `:is(…,[tabindex]):focus-visible { outline … !important }` (`styles.css:5563`) already wins in every vibe. CSS narrowed to `.studio-workspace:focus:not(:focus-visible)` so the intent is explicit | studio-ui "keyboard Retry leaves a visible focus ring" pins it (passed pre-fix too) |
| 7 | Settings jump doesn't focus Studio checkbox | `flashSettingTarget` focuses `[data-setting-focus]` (Crunch and Studio checkboxes) | studio-ui "settings search jump focuses the Studio checkbox" ✔; crunch-palette n2 updated |
| 8 | `studio.yaml` directory counts as initialized | `initialized` requires a regular file; Init names a non-file `studio/studio.yaml` (409) | studio-api "a directory named studio.yaml…" ✔ |
