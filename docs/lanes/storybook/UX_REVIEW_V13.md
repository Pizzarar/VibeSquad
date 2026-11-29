# Storybook UX review R1: V13a Flagged + Adopt as Note, plus the V13b spot check

Date: 2026-11-29 · Build: `unit-sbv2-v13a` @ `4322fd70` · Plan: `docs/PLAN_STORYBOOK_V2.md` "V13 split" · Previous Storybook round: `docs/lanes/storybook/SIGNOFF_V7.md` (V13 deferred there, so there is no earlier status to compare against).

**Verdict: FAIL 0/1/3** (0 critical, 1 major, 3 minor). **Spot check: 12/20 useful** (14/20 if repeated pattern flags count as useful).

## How it was run
- **Server:** `node server/serve.mjs` from this worktree on port 4471, with `HOME`, `VIBESQUAD_HOME` and `VIBESQUAD_TEAMS_FILE` all under `~/.cache/sb-v13ux/`. `dist` was rebuilt with `vite build` at `4322fd70`.
- **EFI:** a throwaway clone at `~/.cache/sb-v13ux/sandbox/projects/efi`. Its `origin` was a local bare repo whose `main` = `53bcae4f`. The review worktree was created in the isolated home. Real EFI, `storybook-review-2026-11-27` and `:4180` were never touched.
- **Data:** `scripts/storybook-suggestions-import.mjs ~/.cache/sb-v13b/suggestions.json --port 4471`, which printed "Imported 61 suggestions for efi (judge gemini-4-neon, sha 53bcae4f)".
- **Browser:** Chromium through Playwright. Desktop at 1440x900 (dark, plus one light pass); phone at 390x844 with touch and dpr 2. Writes used the `x-vibesquad-token` header. There were 0 page errors.
- **Shots:** `~/.cache/sb-v13ux-shots/` (`w1440-*`, `p390-*`), not committed. Server stopped and `~/.cache/sb-v13ux` deleted afterwards.

## Part 1: what works
| Question | Result | Evidence |
|---|---|---|
| Can the owner find Flagged from Home? | **Yes.** It is the first Needs-attention card ("61 Flagged 61 · judge gemini-4-neon"), and one tap opens Review with the Flagged chip on. | `w1440-home`, `p390-home` |
| Is each note readable next to its line? | **Yes.** The note box sits between the line and its OK/Redo/Edit bar, with a severity badge and tag pills, and wraps to full length at 1440 and at 390. Notes also show on flagged rows outside the Flagged filter (for example in Contracts). | `w1440-flagged`, `p390-flagged-contract` |
| Does Adopt as Note make a redo note? | **Yes.** Medic `cleared` row: POST `action: redo` with the full note, then the row shows Redo pressed and "Redo: 'We're good.' is casual slang…" (truncated, see m2). | `w1440-mymarks-medic` |
| Does the count drop? | **Yes, everywhere.** Adopt went 61→60, the contract adopt 60→59 and Dismiss 59→58. The Home card, the Flagged chip, "N of 3649 rows" and High severity (14→13→12→11) all agreed. | p5/p7 driver output |
| Is Dismiss clear? | The label is clear and the row leaves immediately. There is no undo and no confirm (m1). | `w1440-dismiss-click` |
| Do contract adopts land on the contract's Note? | **Yes.** `k_popper_scav` posted `contract: "k_popper_scav"`. The stored mark has `contracts.k_popper_scav = <note>` and the template note `""`. The Popper row reads "Popper 1/1 reviewed · Redo: 150-302 Scavs…". Sibling `k_mechanic_depot_scav` (same `Eliminate %d × %s for %s` template) stayed unmarked and stayed flagged. | `w1440-contracts-popper`, marks GET |
| Do the chip and actions fit at 390? | **Yes.** scrollWidth is 390 with 0 overflowing elements. Adopt and Dismiss are 159x44 each, and the chip folds under "Filters ▸". | `p390-flagged-top`, `p390-flagged-contract` |

## Findings

### M1 · Major: the Contracts chip inside Flagged shows the wrong count, and tapping it turns Flagged off
- **Job hurt:** review output (job 4). 35 of the 61 flags are contracts, and the owner cannot list just those.
- **Evidence:** with Flagged on, the chip bar reads `Flagged 61* | My marks 0 | Contracts 106 | Story 26 | Unreviewed 26`. Story and Unreviewed are scoped to Flagged; Contracts is not (35 are flagged). Tapping Contracts turns Flagged off and shows `106 of 3649 rows`. Flagged + Story works as an AND (26 rows).
- **Cause:** `only` is one exclusive mode, `"flagged" | "changed" | "contracts"` (`src/StorybookText.tsx:62`). `nContracts` scopes for `changed` but not for `flagged` (`src/StorybookText.tsx:104-105`). The chip's `setOnly(... "contracts")` replaces `flagged` (`src/StorybookText.tsx:236`).
- **Fix:** make Flagged an independent toggle that ANDs with the class chips, the way Story does. Count `nContracts` over flagged rows when Flagged is on. Smaller fix: while Flagged is on, the chip reads `Contracts 35` and filters inside Flagged.
- **Files:** `src/StorybookText.tsx`. **Effort:** S.

### m1 · Minor: Dismiss has no undo
- **Evidence:** one tap removes the row and the counts drop. There is no toast, no Undo and no "Dismissed (N)" view. The server already supports it: `POST …/suggestions/dismiss` takes `undo` (`server/storybook/api.mjs:256`).
- **Fix:** show an inline "Dismissed · Undo" strip for a few seconds, or add a "Dismissed N" link under the Flagged header that lists the dismissed rows with Restore.
- **Files:** `src/StorybookText.tsx`, `src/StorybookView.tsx:760`. **Effort:** S.

### m2 · Minor: an adopted note is cut off on the row
- **Evidence:** after Adopt, the row shows `Redo: 'We're good.' is casual slang with a contractio…` and `Redo: 150-302 Scavs (at 1 c each) breaks QUEST_AU…`. The full text is only in a hover `title`, which a phone cannot show. AI notes run about 150-250 characters, so the reason is always cut.
- **Cause:** `.sb-mark-state { max-width: 36ch; white-space: nowrap; text-overflow: ellipsis }` (`src/storybook.css:290`). The cap predates V13a, but V13a's long notes make it bite on every adopt.
- **Fix:** let the note wrap under the row, or tap to expand it.
- **Effort:** XS.

### m3 · Minor: on story rows, "Adopt as Note" creates a Redo
- **Evidence:** story rows have OK / Redo / Edit and no Note button. Adopting there sets Redo, and the row then shows "Redo: …". Only contract rows have a Note.
- **Fix:** label it "Adopt as Redo note" on line rows and keep "Adopt as Note" on contract rows. Logic: `buildAdoptMark` in `src/storybookSuggestionsLogic.ts:187`; label at `src/StorybookText.tsx:376`.
- **Effort:** XS.

### Pre-existing (not counted)
- In the light theme, the pressed Redo button is dark brown text on a brown fill, which is hard to read (`w1440-contracts-popper`).
- Credits rows with `CREDITS-TODO` carry a `STORY-TODO` status chip.

## Part 2: the spot check (gate)
I picked 20 flags across severity (5 high, 10 medium, 5 low), kind (10 story, 10 contract) and every tag except `length`. Each verdict was checked against EFI at `53bcae4f`.

| # | Sev | Kind | Target | Useful? | Why |
|---|---|---|---|---|---|
| 25 | high | story | Medic `cleared` "'We're good.'" | **yes** | A real break from the Medic's formal voice card, with a ready rewrite. |
| 10 | high | story | credits.json Art "CREDITS-TODO" | no | The placeholder already says TODO; the note adds nothing the owner doesn't know. |
| 1 | med | story | raid_story L267 "Bare hands won't cut it" | **yes** | A contraction and an idiom on a System-speaker line; concrete flat rewrite. |
| 3 | low | story | raid_story L468 "the locked room: a %s." | **yes** | A real grammar bug: `antiseptic` exists, so the line renders "a Antiseptic". One-word fix. |
| 4 | low | story | credits_view L59 "CreditsView: … not valid credits JSON" | no | A developer error string. The note itself hedges "if log-only, exclude". |
| 8 | med | story | title_screen "starts a new hardcore run" | no | Not a contradiction: death wipes the save and the run-over screen starts a new run. |
| 9 | low | story | title_screen "current game" vs next line "current save" | **yes** | Two adjacent lines use different words for the same thing. Easy fix. |
| 15 | med | story | medic_2 "the field hospital" | no | "Field Hospital" is the quest's own title and the objective names the location; the rewrite loses flavour. |
| 17 | med | story | builder_3 "Get one standing" | **yes** | The task is Workshop level 3, so the line misleads players who already built level 1. |
| 21 | med | story | Popper `word` in first person | **yes** | Verified: the other 5 traders' `word` lines are third-person narration. |
| 28 | high | contract | k_popper_scav 150-302 | no | Kill counts are balance-tuned (`BALANCE-TODO` CONTRACTS2/3-MEAS); QUEST_AUDIT R4 scores questline steps, not repeatable idle contracts. |
| 30 | high | contract | k_doc_exo_trooper | **yes** | A real lore question (a back-alley medic posting heavy-trooper bounties), and actionable. |
| 33 | med | contract | k_doc_boilerman | no | The same Doc-bounty note as #30; it adds nothing after the first. |
| 38 | high | contract | k_builder_bunker_warden | **yes** | Bunker Wardens are the Broker's vault climax enemy; reassigning is actionable. The "quest asks for 5" part is a stretch. |
| 39 | med | contract | k_builder_records_keeper | no | Repeats the Builder-to-Broker reassignment pattern. |
| 47 | med | contract | m_medic_shotgun | no | A weapon-mastery spread across traders is a systems choice; no player text is wrong. |
| 55 | low | contract | d_medic_morphine_kit Combat 80 | **yes** | Verified: the surgical kit gates on Medicine 80, morphine on Combat 80. A real "verify this gate". |
| 57 | low | contract | p_builder_spec_ops_team "Spec-Ops Team packs" | **yes** | Real awkward template output; fix the name or the template. |
| 44 | med | contract | k_doc_brakemen "× Brakemen" | **yes** | The plural enemy name in a singular template is a real wording fix (its Doc half repeats #30). |
| 26 | med | contract | d_popper_scrap_metal | **yes** | Verified duplicate of Builder's scrap delivery (same item and gate). Actionable. |

**Result: 12/20 useful.** That is exactly at the bar (under 12 means re-score), so it passes, barely. The misses are of three kinds:
- Placeholders that already say TODO.
- Dev-only strings.
- A rubric applied out of scope: QUEST_AUDIT R4 used on balance-tuned contract counts.

Story flags hit 6/10. Contract flags hit 6/10 only because I counted the first instance of each pattern.

### Are the 35 contract flags a few template issues repeated? Yes.
All 35 render through 4 templates in `systems/ContractSystem.gd`: `Eliminate %d × %s for %s`, `Wipe %d × %s packs for %s`, `%s practice for %s` and `Deliver %d × %s for %s`. The issues sit in `data/contracts.json` assignments, not in the template text. They come down to 3 patterns and 3 one-offs:
1. **Which trader issues which enemy or weapon:** 28 flags (#27, 30-44, 46-54, 58-60). Doc and Builder are the main targets.
2. **Kill-count scale (R4):** 8 flags (#28, 29, 38, 41, 42, 43, 45, 56). These are balance-owned (`BALANCE-TODO`), not story issues.
3. **Group or plural enemy names in singular templates:** 4 flags (#44, 45, 57, 60).
4. **One-offs:** #26 (duplicate delivery), #55 (skill gate), #56 (id does not match the enemy).

**Recommendation:** collapse contract flags into one card per pattern that lists its contract ids, about 6 cards instead of 35. Drop or re-tag pattern 2 as balance.

## Owner decisions
1. **Contract flags: collapse or keep per row?** Collapsing gives one Flagged card per pattern, with "Adopt as Note" writing the same note to each listed contract. **Recommend collapsing.** 35 rows for about 3 ideas buries the 26 story flags, which hit at a higher rate.
2. **Re-score with Claude?** 12/20 does not trigger the plan's re-score. **Recommend no full re-score.** Instead, tighten the judge prompt before the next run:
   - Skip rows that are already `*-TODO` placeholders.
   - Skip dev or log strings.
   - Apply QUEST_AUDIT R4 to questlines only.
3. **Card order on Home.** Flagged (AI advice) sits before Problems (real broken references). **Recommend moving Flagged after Problems.** It is still found at once, and real breakage stays first.
