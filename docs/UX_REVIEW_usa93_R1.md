# UX review: usa-93 OpenCode account sub-rows (@usa, R1)

Date: 2026-12-12. Branch `usa-93-opencode-accounts`, tip `f3830ff0` (base `a1232adc`). Reviewer: UX Reviewer (worker). Previous round for this unit: none. Prior context: `docs/UX_REVIEW_usa92_R4.md` (PASS 0/0/1).

**Verdict: PASS 0/0/3** (0 critical, 0 major, 3 minor, plus 2 nits). One owner decision (parent chip vs a capped sub-account).

## Method
- Harness: `~/.vibesquad/scratch/VibeSquad/usa-93-ux1/drive.mjs`. It serves `dist/` of this tip and mocks `/providers/usage` from `test/fixtures/usage-providers.json`, the same way the `USA93_SHOTS` generator does. It adds eight OpenCode states beyond the writer's one: Go capped (rate-limited 5h), Go capped with a long weekly reason, Go fallback (endpoint 404, "no data"), Go never polled with $0 spend, DeepSeek capped with Go ok, Go all-stale (7h old), Go near cap with an ETA, and the writer's ok/ok state. `TMPDIR=~/.cache/vs-test-tmp/usa-93-ux`.
- Widths: 1920 (the "1080" shots), 1280, 1200, 1170, 1024, 700, 390. Boring dark everywhere, Boring light at 1920, 1024 and 390. Claude and Antigravity rows are in the same page so bar columns could be compared.
- Not run: Fun vibe (its Usage entry is not the Boring sidebar button this harness drives, and the brief asked for Boring dark plus a light glance). I did not re-run the unit test suites; the writer's own e2e covers the DOM contract.
- 0 page errors and 0 sideways scroll in every run (about 45 renders).

## Checks asked for
| Check | Result | Evidence |
|---|---|---|
| Sub-row bars align with other providers' bar columns | **Pass.** At 1920 and 1280 the OpenCode sub-row tracks start and end at the same x as the Claude and Antigravity tracks (x765-r1396 at 1920, x657-r769 at 1280). In the stacked layout (1024 and below) the sub-rows are inset 10px at the left, to the sub-row bracket, with the right edge matching (1024: x368-r956 vs x358-r956; 390: x42-r358 vs x32-r358). That is the existing sub-row indent. | `ok-boring-dark-1920.png`, `ok-boring-dark-1024.png`, probe JSON |
| Bars never 0px | **Pass.** Smallest OpenCode track was 112px at 1280 and 96px (the R4 floor) at 1200 and 1170. 588px at 1024, 264px at 700, 316px at 390. A 0% left Go 5h bar still shows as an outlined red track at full width. | `gocapped_dsok_long-boring-dark-1200.png` |
| No mid-word breaks | **Pass.** The name column at 1200 is narrow, and the long capped reason wraps at spaces only, ending 5 lines. The plan note stays on one line down to 1170. | `gocapped_dsok_long-boring-dark-1200.png` |
| Chip readability | **Pass.** Chip text on the dark row is 5.1:1 (ok), 6.7:1 (capped), 10.1:1 (no data); on light 11.4:1, 8.5:1 and 9.2:1. The Go chip never sits under the name's baseline; it follows the name on one line, at every width. Sub-account names are 4.93:1 dark and 9.2:1 light. | `ok-boring-dark-1920.png` |
| Capped Go next to an ok DeepSeek | **Pass.** The Go sub-row shows a red `capped` chip and the pink "rate-limited (5h)" line, and the 5h bar is an empty red track reading "0% left · resets in 1h 24m". DeepSeek shows `ok` and a full teal credit bar. The reverse (DeepSeek capped on a −$0.06 credit, Go ok) reads just as clearly: red "exhausted" credit bar, "credit −$0.06" under the name, Go bars normal. | `gocapped-boring-dark-1920.png`, `dscapped-boring-dark-1920.png`, light twin |
| Fallback state | **Pass, with m3.** Go shows a `no data` chip, "no limit data yet" in the bar column, the "~$14.62 API-equivalent · plan" note, and "today ~$3.10 / 7d ~$14.62". The DeepSeek sub-row is untouched. | `fallback-boring-dark-1920.png`, `fallback-boring-light-390.png` |
| Phone stacking (390) | **Pass.** Each sub-row stacks name, bars, spend inside its left bracket; labels sit left of the "% used" values and the bar runs the full row width. The long capped reason wraps at spaces over 3 lines. No sideways scroll. | `ok-boring-dark-390.png`, `gocapped_dsok_long-boring-dark-390.png` |
| Light theme | **Pass.** Same geometry; tracks, chips and the amber monthly fill read clearly. | `gocapped-boring-light-1920.png`, `ok-boring-light-1024.png` |
| Invariants (counts, one selected row, breadcrumb) | N/A for this unit: it changes only the OpenCode row. No agent is listed on screen twice here: the parent line "live: 1 review · 1 worker" is the only place. | — |

## Findings

### Critical
None.

### Major
None.

### Minor

**m1. Go sub-row chip reads `ok` when every Go reading is stale.**
- Job hurt: "can I send work to Go right now?" A 7h-old 5h reading shows gray bars and "resets 1h 30m ago (stale)", but the chip beside the name says `ok`, which contradicts the bars. The parent row has a `stale` status; the sub-row has no equivalent.
- Evidence: `stale-boring-dark-1024.png` (5h and monthly readings 7h old, chip `ok`).
- Cause: `src/usageHelpers.ts:1527` builds the sub-row status from `capped | near cap | no data | ok` only. `boxLimitStale` (`src/usageHelpers.ts:1453`) is never consulted.
- Fix: when `sa.status` is ok, no bar is near cap, and every limit bar has `stale: true`, return `"stale"`. Add a stale case to the unit tests.
- Effort: small.

**m2. Parent row's today / 7d $ is unlabeled, and repeats the DeepSeek sub-row's numbers.**
- Job hurt: reading what OpenCode costs. On screen the OpenCode row shows `today $1.50 7d $9.25` (parent), `today $1.50 7d $9.25` (DeepSeek) and `today ~$3.10 7d ~$14.62` (Go). A reader will take the parent for a total and the Go line for extra spend, or the reverse. On phone the parent line sits after both sub-rows, which makes it read even more like a total.
- Evidence: `ok-boring-dark-1920.png`, `ok-boring-dark-390.png`.
- Cause: the exclusion of Go is only in the server comment (`server/providers-catalog.mjs`, the `planOnly` block) and in no label. The parent spend cells carry the generic tooltips.
- Fix: give the parent's spend a tooltip (and preferably a short label, e.g. "billed $") that says "excludes OpenCode Go (flat plan)" for rows that have a plan sub-account. Do not hide the duplicate; it is the intended roll-up.
- Effort: small.

**m3. Why Go has no limit data is only in a hover tooltip.**
- Job hurt: when the Go poller returns 404, a bad shape, or no key, the row says "no limit data yet" and the reason ("usage endpoint returned 404", "no stored OpenCode Go auth") is only in the `title` of that line. Hover does not exist on the phone, and the desktop reader has no cue that a tooltip exists. That is something that explains WHY, hidden.
- Evidence: `fallback-boring-dark-1920.png` (nothing visible beyond "no limit data yet"). The hover text is built at `src/usageHelpers.ts:1541`.
- Fix: put the reason in the visible line, muted: "no limit data yet · usage endpoint returned 404". Keep the tooltip. "not polled yet" can stay terse.
- Effort: small.

### Nits
- **n1. The plan note is heavier than the account name.** "~$14.62 API-equivalent · plan" renders at 600 weight and 10:1 contrast, while the account name above it is 4.9:1 (dimmed on purpose). The note was meant to be muted (`usage-pbox-why muted`) but inherits the name's bold from `.usage-pbox-sub-name` (`src/styles.css:6008`) and its colour is not the sub-row text colour. Result: the secondary line is the loudest text in the left column (`ok-boring-dark-1920.png`). Fix: `font-weight: 400; color: var(--usage-sub-text)` on `[data-testid=usage-pbox-sub-plan]`.
- **n2. Zero spend reads "$0 API-equivalent · plan"** for a Go account that has never run (`fallback_nopoll-boring-dark-1920.png`). Cosmetic. The plan note could be hidden when the spend is 0, which also keeps the fallback row to a single line.

## Owner decisions
1. **Should the OpenCode row's top chip show a capped sub-account?** Today a capped Go (or a near-cap Go at 7% left) leaves the parent chip `ok` and the row in the ok sort position, so a capped Go on a long Overview sits below the fold. This is what the usa-87 f1 rule asked for ("a pool cap caps only its own sub-line, never the provider box"), and the DeepSeek-capped case already turns the parent red, so the two sub-accounts are not symmetric. **Recommendation:** keep the parent chip as is (a Go cap does not stop DeepSeek runs), but add a small "Go capped" suffix on the parent line and sort the row by its worst sub-account. Needs your call because it overrides the usa-87 rule.

## Follow-ups for the owning lane
- m1, m2, m3, n1, n2 go to `@usa` (usa-93 follow-up or the next unit). None blocks the merge.

## Shots (`docs/ux-usa93/review-r1/`)
`ok-boring-dark-{1920,1280,1024,390}`, `ok-boring-light-1024`, `gocapped-boring-{dark,light}-1920`, `gocapped_dsok_long-boring-dark-{390,1200}`, `fallback-boring-dark-1920`, `fallback-boring-light-390`, `fallback_nopoll-boring-dark-1920`, `dscapped-boring-dark-1920`, `stale-boring-dark-1024`, `nearcap-boring-dark-1920`. (1920 is the "1080" shot width; the app is at 1920x1080.)
