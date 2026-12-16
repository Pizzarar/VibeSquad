# VibeSquad UX review, desk R2: Decision Desk caps + `Deferred · N` (`7ff23fc7..a669edc1`, branch `desk-wf2-f4-caps`)

Date: 2026-12-15 · Build: `a669edc1` · Previous round: the Decision Desk caps R1 (NOT PASS, 0/1/3, code reading only).

**Verdict: PASS 0/0/2** (critical/major/minor).

## Setup
- vite dev from this worktree with `HOME` pointed at scratch, `?demo`, headless Chromium. 3200x1800 and 1920x1080, dark and light.
- `/__vibesquad/health` and `/__vibesquad/decisions*` were mocked in the browser. Every other `/__vibesquad` and `/api` call got a 404.
- Fixtures: 9 cards in 4 projects for the fold. 14 cards, including one free-text blocker, for the alert load and navigation.
- Screenshots: `docs/ux-review-desk-r2/` (`d`/`l` = dark/light, then width). 0 page errors.
- 8 of the screenshots were checked by eye. The other configurations were checked through recorded DOM state.

## Status against R1

| R1 finding | Status | Evidence |
|---|---|---|
| M1 the fold doesn't say what it is | **Fixed** | Section-head style, chevron and the one-line rule, not truncated in any config. `d3200-closed.png`, `d1920-fold-open.png` |
| m1 counts disagree | **Fixed** | `9 open` = `5 shown · 4 deferred` = sidebar `Decisions · 9`. After one answer: `8 open`, `5 shown · 3 deferred` |
| m2 a staged card can be hidden | **Fixed** | A click doesn't close the fold while an answer is staged. `l3200-staged-collapse-attempt.png` |
| m3 deep link into a closed fold | **Fixed** | Both a fresh load and a hash change open the fold, scroll to the card and focus it. `d1920-deeplink-load.png` |

## Behaviour checked (all 4 configs)

| Check | Result |
|---|---|
| Answer a shown creative question | The held one from that project moves up |
| Clear the staged text, then click the summary | Fold closes |
| Enter / Space on the summary | Opens / closes |
| Yes/no cards with a lean | Never deferred |
| Project A then B, Ctrl+J, Needs-you click, `?agent=` reload | Breadcrumb and `?agent=` agree |
| `Needs you` 5 vs project badges | 4 + 1 = 5 |

## Findings

### Minor
**m1. A free-text blocker can be held back as a "creative question".**
- Job hurt: 3 (respond when something needs me).
- Evidence: `d1920-blocker.png`. "BLOCKER: release signing failed. Paste the new certificate password" sits inside the fold under "one creative question per project", behind an older question about release-note tone.
- Cause: `src/decisionLogic.ts` (`splitCreativeQuestions`) treats any card with no `kind` and no `lean` as creative.
- Exposure: on this box, 22 of 260 `needs-you` entries in the last 14 days were unstructured. The Decision Desk Assistant normally fills in `kind`, so this needs the assistant to be off, pending or failed, and the project slot to be taken. That is why it is minor.
- Plan mismatch: F4 says "Permission and chore cards are not capped".
- Fix: cap only `kind: "answer"`, or leave unstructured cards (`structured: false`, not `inferred`) in the shown list. See the owner decision.
- Files: `src/decisionLogic.ts`, `test/desk-d4-decision-desk.test.mjs`. Effort: XS.

**m2. With an answer staged inside, clicking the fold does nothing and says nothing.**
- Job hurt: 3.
- Evidence: `l3200-staged-collapse-attempt.png`. The summary keeps its chevron and pointer cursor, and the click is ignored (`src/BoringDecisionDesk.tsx`, the summary `onClick`).
- Fix: while staged, append "Open while an answer is staged here" to the note.
- Effort: XS.

## Owner decisions
**Should free-text asks with no kind count as creative questions?**
- Recommendation: no. Cap only explicit `answer` cards. A stray extra card costs less than a hidden blocker.
- Alternative: keep the current rule, which holds the cap tighter while the assistant is unavailable.

The R1 question about showing the oldest deferred age on the closed fold is still open. It is not a finding: the header shows the deferred count, and each card inside shows its age.

## Not covered
- A live server and a real answer delivery (mocked).
- Sidebar layout is outside this diff. At 1920x1080 the Projects tree gets very little height (`l1920-two-expanded.png`); not counted here.

## Housekeeping
The untracked `docs/UX_REVIEW_desk_R1.md` in this worktree has the same path as a different, tracked report on `origin/master` (WF2 F1 "Apply to Promise"). Rename or drop it before anything commits or merges it.
