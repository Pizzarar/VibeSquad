# UX review: usa-93 OpenCode account sub-rows (@usa, R2)

Date: 2026-12-12. Branch `usa-93-opencode-accounts`, tip `28b1b763` (r1 fixes on top of `f3830ff0`). Reviewer: UX Reviewer (worker). Previous round: `docs/UX_REVIEW_usa93_R1.md` (PASS 0/0/3 + 2 nits).

**Verdict: PASS 0/0/0** (0 critical, 0 major, 0 minor, 1 nit). All r1 minors, nits and the Buddy note are fixed. The owner decision from r1 was taken (Go capped suffix) and works as asked.

## Method
- Harness: `~/.vibesquad/scratch/VibeSquad/usa-93-ux2/drive.mjs` (r1 harness plus one new state). It serves `dist/` of this tip and mocks `/providers/usage` from `test/fixtures/usage-providers.json`. States: ok, Go capped, Go capped with a long weekly reason, Go fallback (endpoint 404), Go never polled ($0), Go partly stale (5h only), Go all stale (new), Go near cap, DeepSeek capped. `TMPDIR=~/.cache/vs-test-tmp/usa-93-ux2`.
- Widths: 1920 (app at 1920x1080), 1080 (viewport width, stacked layout), 1024, 390 phone. Boring dark everywhere; Boring light at 1920, 1024, 390. Full-page-section shots (Antigravity, Claude and OpenCode rows together) at 1920 and 390 in dark and light for regressions.
- Also ran the `USA93_SHOTS` generator in `test/usage-providers.test.mjs` (26 tests, 24 pass, 2 skipped = other units' generators): its three shots match what the harness shows.
- 0 page errors and 0 sideways scroll in all ~45 renders. No bar under 40px wide (316 at 390, 588 at 1024, 631 to 644 at 1920 and 1080).
- Not run: Fun vibe (as in r1, the brief asked for Boring dark plus a light glance).

## r1 items: status
| r1 item | Status | Evidence |
|---|---|---|
| Buddy note: Go $ shown once | **Fixed.** Go name line reads `plan · API-equivalent` with no number. The `~$` appears only in the right column (`today ~$3.10`, `7d ~$14.62`). The $0 case (`fallback_nopoll`) now reads the same short note, no "$0 API-equivalent". | `ok-boring-dark-1920.png`, `fallback-boring-dark-390.png` |
| n1: plan note heavier than the name | **Fixed.** Computed: note weight 400, colour `rgb(134,132,145)` = the sub-name colour; the name is weight 600. The note is lighter, not brighter. (`.usage-pbox-sub-plan`, `src/styles.css:6012`.) | `ok-boring-dark-1024.png` |
| m1: stale Go chip says `ok` | **Fixed.** When all three Go readings are past their reset the chip reads `stale` (1920, 1024, 390), and the bars say "resets 1h 30m ago (stale)". With only the 5h reading stale (weekly and monthly still held to their future reset, so legitimately live) the chip stays `ok` and just the 5h line says "(stale)", which is correct. Capped and near cap still win over stale. | `stale_all-boring-dark-1920.png`, `stale_all-boring-dark-390.png`, `stale-boring-dark-1024.png` |
| m2: parent `$` unlabeled | **Fixed.** Parent row shows an `API spend` caption above `today $1.50 7d $9.25`. At 1920 it sits on its own line above the totals, right-aligned; at 1080, 1024 and 390 it is on one line with the totals, never wrapped. Tooltips say "excluding flat-plan accounts". Other providers (Claude, Antigravity) carry no label, correctly (not API billing). | `ok-boring-dark-1920.png`, `ok-boring-dark-1080.png`, `ok-boring-dark-390.png`, `all-gocapped-boring-dark-1920.png` |
| m3: no-data reason only in tooltip | **Fixed.** Visible line: `no limit data yet · endpoint 404` (fallback), `no limit data yet · no key` and `no limit data yet · not polled yet` states per the generator. Readable on the phone, wraps at spaces. | `fallback-boring-dark-390.png`, `gen-boring-dark-opencode-nodata-390.png` |
| r1 owner decision: parent chip vs capped Go | **Implemented as recommended.** Parent chip stays `ok`; a suffix follows it: `Go capped` in pink, `Go near cap` in amber. Visible at 1920, 1080, 1024 and 390, on one line with the chip, light and dark. A Go cap still does not turn the DeepSeek-usable parent red. | `gocapped-boring-dark-1920.png`, `nearcap-boring-dark-390.png`, `all-gocapped-boring-light-1920.png` |

## Checks asked for
| Check | Result |
|---|---|
| "API spend" label wrap at 1080 / 1024 / 390 | **Pass.** No wrap at any width. At 1920 it is intentionally on its own line (stacked in the spend column). |
| Go `today / 7d` spend wraps to two lines at 1920 | **Judged: acceptable (nit n1).** The value is right-aligned and nothing is clipped; it reads cleanly as two stacked lines in the right column. It differs from the DeepSeek line (one line) and the Claude line (one line, `today $257 7d $3164`) in the same screen. |
| Regressions to other rows | **None.** Antigravity and Claude rows are unchanged in the section shots (bars, sparklines, chips, peak lines); sub-row bars still start and end at the same x as the Claude and Antigravity tracks at 1920 (x396 to 1027). |
| Light theme | **Pass.** Same geometry; capped, near-cap and stale chips plus the suffix read clearly. |
| Phone (390) | **Pass.** Name, chip, reason, bars, spend stack inside the sub-row bracket; the parent `API spend` caption and suffix fit on one line each. |
| Invariants (counts, selected row, breadcrumb) | N/A: only the OpenCode usage row changed. `live: 1 review · 1 worker` appears once. |

## Findings

### Critical
None.

### Major
None.

### Minor
None.

### Nits
- **n1. Go spend wraps to two lines at 1920 while the DeepSeek and Claude spend lines do not.** `today ~$3.10` and `7d ~$14.62` stack because the `~` plus 5 digits just exceeds the spend column (`.usage-pbox-spend-totals` is `flex-wrap`, `src/styles.css:6014`; column width is the `minmax` track set by the pbox grid). It is readable and tidy, and wrapping is the safe behaviour at narrower widths, so it should not block. If you want it to match: give the grid's third track `minmax(max-content, ...)` or a wider floor (about 170px) at 1440+, so the line holds on one row. Effort: small. Optional.

## Owner decisions
None open. (The r1 decision on the Go capped suffix is closed: implemented as recommended.)

## Follow-ups for the owning lane
- n1 (optional) to `@usa`: nothing blocks the merge.

## Shots (`docs/ux-usa93/review-r2/`)
`ok-boring-dark-{1920,1080,1024,390}`, `ok-boring-light-1024`, `gocapped-boring-dark-{1920,390}`, `gocapped-boring-light-390`, `gocapped_dsok_long-boring-dark-1024`, `nearcap-boring-dark-{1920,390}`, `fallback-boring-dark-{1920,390}`, `stale-boring-dark-1024`, `stale_all-boring-dark-{1920,390}`, `all-gocapped-boring-{dark,light}-1920`, `all-gocapped-boring-light-390`, `gen-boring-dark-opencode-1080`, `gen-boring-dark-opencode-nodata-390` (the last two are the `USA93_SHOTS` generator output; "1080" in that name is the 1920x1080 viewport, while in the harness names `-1080` is a 1080px-wide viewport).
