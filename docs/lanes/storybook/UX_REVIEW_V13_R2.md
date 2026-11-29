# Storybook UX review R2: V13a re-walk (Flagged suggestions desk)

Date: 2026-11-29 · Build: `unit-sbv2-v13a` @ `5a8869a9` · Previous: `docs/lanes/storybook/UX_REVIEW_V13.md` (R1, FAIL 0/1/3 @ `4322fd70`).

**Verdict: FAIL 0/1/0** (0 critical, 1 major, 0 minor). All 4 R1 findings are fixed. The new collapsed contract cards have one major problem.

## How it was run
- **Server:** `node server/serve.mjs` from this worktree on port 4472. `HOME`, `VIBESQUAD_HOME`, `VIBESQUAD_TEAMS_FILE` and `VIBESQUAD_WORKTREES_DIR` all pointed under `~/.cache/sb-v13ux/`. `dist` was rebuilt at `5a8869a9`.
- **EFI:** a throwaway clone at `~/.cache/sb-v13ux/sandbox/projects/efi-v13ux`. Its `origin` was a local bare repo whose `main` = `53bcae4f`. The review worktree was created under the sandbox `wts`.
- **Data:** `storybook-suggestions-import.mjs ~/.cache/sb-v13c/suggestions.json --port 4472` printed "Imported 58 suggestions for efi (judge gemini-4-neon, sha 53bcae4f)".
- **Browser:** Playwright with Chromium, dark theme. Views: 1440x900, and a phone at 390x844 (touch, dpr 2). There were 0 page errors.
- **Shots:** `~/.cache/sb-v13ux-shots/r2/`, not committed. The server was stopped and `~/.cache/sb-v13ux` deleted afterwards. The live :4180 server, real EFI and the owner's review worktree were never touched.
- **Setup note:** the first adopt returned a 500 (`git commit failed: unable to auto-detect email address`). This was a sandbox artifact: the isolated `HOME` has no git identity. I set a local `user.email` on the throwaway clone and the re-run passed.

## Status vs R1
| R1 | Item | R2 | Evidence |
|---|---|---|---|
| M1 | Inside Flagged, Contracts shows the flagged count and keeps Flagged on | **Fixed** | Flagged on: `Contracts 36`. Tapping it gave `36 of 3649 rows` with Flagged still `aria-pressed=true` and sections `Medium 25 · Low 2 · Balance 9`. Tapping it off gave back 58. (`w1440-m1-contracts`) |
| m1 | Dismiss has Undo | **Fixed** | Single row: 58→57, then the strip `Dismissed · Undo` (still visible after 4 s), then Undo POSTs `undo:true` and the count returns to 58 with the row back. Group at 390: `Dismiss (2)` went 41→39 with `Dismissed 2 · Undo`, and Undo restored 41. The Undo button is 58x44. (`w1440-m1-undo`, `p390-group-undo`) |
| m2 | Long adopted notes wrap, phone too | **Fixed** | Medic Redo note (227 chars): `white-space: normal`, 2 lines at 1440 and 4 lines at 390, not clipped. Contract-row notes (168-181 chars) wrap the same way at 390. (`w1440-mymarks`, `p390-mymarks-medic`, `p390-contract-note`) |
| m3 | Line rows say "Adopt as Redo note" | **Fixed** | Story rows read `Adopt as Redo note`; contract rows read `Adopt as Note`. |

## New items (Buddy-approved)
| Item | Result | Evidence |
|---|---|---|
| Contract flags collapse into cards with a count | **Works, but see M1 below** | 5 cards: `16 / 5 / 2` under Trader assignment and `6 / 3` under Balance. Sections add up: 1+34+14+9 = 58. Each card has `Show N contracts ▸`, and nothing overflows at 390 (scrollWidth 390). |
| "Adopt as Note (N)" writes one note per contract | **Works** | `Adopt as Note (16)` sent one POST and got 200. The stored mark has `contracts` with 16 keys, each with its own note. Counts: Flagged 58→42 and Contracts 36→20. `Adopt as Note (5)` at 390 went 41→36. |
| "Other → Balance" section | **Works** | It is the last section, `Other → Balance 9`, with 2 cards (HIGH 6, MEDIUM 3). (`w1440-balance`) |
| Home order Problems → Flagged | **Works** | The Needs-attention order is `7 Problems` then `Flagged 58` then `5 Story issues`, at 1440 and at 390. (`w1440-home`, `p390-home`) |

## Findings

### M1 · Major: a collapsed card shows one note but holds contracts with different notes
- **Job hurt:** reviewing AI flags (job 4). The owner reads the card's note, then taps `Adopt as Note (N)` or `Dismiss (N)`. For 4 of the 5 cards, that note covers only some of the contracts the button acts on.
- **Evidence:** the import, grouped the way the UI groups it:
  - The `Eliminate…` / Trader card (16) shows the Doc note. 12 contracts are Doc's; the other 4 (`k_builder_records_keeper`, `…vault_clerk`, `…vault_enforcer`, `…map_room_guard`) carry "Sealed Vault and archive enemies belong to The Broker…".
  - The `%s practice` card (5) shows "Melee practice does not fit … Popper". That is true for 1 contract. The other 4 (`m_medic_shotgun`, `m_doc_marksman`, `m_builder_heavy`, `m_builder_lmg`) carry "Weapon mastery contract assigned to a non-firearms trader…".
  - The `Wipe…` / Trader card (2) shows the Doc note. It holds 1 Doc contract and 1 Broker-note contract.
  - The `Wipe…` / Balance card (3) shows the "Endgame pack payout" note (2 contracts). The third contract has "40-80 packs at 6 c/pack is double…".
  - The stored marks confirm it after the adopts: the 16 template keys hold 2 different notes (12 + 4), and the 5 hold 2 (1 + 4). Adopt wrote each contract's own note, which is correct per row. But the owner approved notes they never saw on the card, and `Dismiss (N)` would throw out notes they never read.
  - The same Doc note also appears on two cards (16 and 2), because the cards are split by template line rather than by note.
- **Cause:** the group key is template line + a keyword bucket (`src/storybookSuggestionsLogic.ts:222`). The bucket regex `contradicts|does not fit|belongs to|reassign…` (`:186`) lumps different advice into `trader-assignment`. The card then shows only the first item's note: `summaryNote: top.note` (`:265`), rendered at `src/StorybookText.tsx:381`.
- **Fix:** group by the normalised note text (optionally across template lines, so the Doc note becomes one card of 13). Or keep the bucket, but when a card holds more than one distinct note, list each one with its count ("12 × Doc note…", "4 × Broker vault note…") and give each its own Adopt/Dismiss. A one-note card stays as it is today.
- **Files:** `src/storybookSuggestionsLogic.ts`, `src/StorybookText.tsx`, `test/storybook-suggestions.test.mjs`. **Effort:** S.

### Note (not counted)
- After `Adopt as Note (16)`, `My marks` and the session bar went up by 1 (`My marks 1`, `2 marked`), while Flagged dropped by 16. The template row explains it: "16 contract notes still open: stays Redo until each contract is OK'd". Marks count rows by design, so I raise no finding.

## Owner decisions
None new.
