# EXP10 re-read (2026-12-11) · implementer arms since E1 weights (12-02)

Owner: Per (lane perfection). Re-read of `docs/lanes/perfection/EXP10.md` (due >= 12-09), folds the EXP6 fix-after-merge guard (`unit-exp6-guard-1207`). Data-only: no source changed, no git writes. Read-only.

## Sources and scope
- **U**: `GET /__vibesquad/providers/usage-export?format=json` (fetched 2026-12-11, scratch `~/.cache/exp10r/u.json`). `merged.units[]`, `mergedAt >= 2026-12-02T13:00Z`, `repo == VibeSquad`: **31 units**. Pooled game-repo rows since 12-02 (Back-Room-Games 118, DRAT 107, Stalker-2 105) are **excluded**: first-try is unmeasurable there (EXP10 section 2).
- **first-try PASS** = `reviewRounds <= 1` (EXP10 definition).
- **fam** = a later `master` commit whose subject names the same unit id with `fix` within 7 days (git subjects, scratch script `~/.cache/exp10r/calc.py`). The export's `fixAfterMerge` (same lane, 24h) is also false on all 31 rows.
- **kind** = changed files per merge sha (`git diff --name-only sha^1 sha`, test paths dropped): ui = tsx/css/html, server = mjs/ts/mts/js/py/sh, docs = md/txt/json, assets = png only.
- **Arm** = `implementerArm`. Rows with no arm label are shown as `(unarmed:<model>)`.
- **Claude-cross window** (12-06T22:41Z on): **0 normal-stakes VibeSquad units merged in it**. `git log master --since=2026-12-07` shows 0 merges, so the export is complete, not stale. Pre/post split is therefore empty for normal stakes.

## Table A: VibeSquad, stakes=normal, 12-02..12-11
| arm | n | first-try | rate | fam | fam rate | first-review family |
|---|--:|--:|--:|--:|--:|---|
| sonnet | 9 | 3 | 0.33 | 0 | 0.00 | gemini-review 9 |
| carbon (gemini-4-carbon) | 5 | 3 | 0.60 | 0 | 0.00 | claude-review 5 |
| neon | 0 | - | - | - | - | (no arm since weights 1:0:2) |
| (unarmed sonnet) | 1 | 0 | 0.00 | 0 | 0.00 | gemini-review 1 |

By kind (normal): server sonnet 3/8 (0.38, fam 0), carbon 3/4 (0.75, fam 0); ui sonnet 0/1, carbon 0/1 (n<10, unreadable); docs: none.

## Table B: tierA and mechanical (n=16, unarmed, no arm reads)
| stakes | n | first-try | fam | note |
|---|--:|--:|--:|---|
| tierA-security / tierA-invariant / mechanical | 16 | 5 (0.31) | 0 | all Opus/Haiku/unarmed; n<5 per cell, not read |

## Reading
1. **Sample floor not met.** Sonnet n=9 and carbon n=5 on normal stakes; the floor is 10 per arm. Neon has no arm in the window. No arm is readable under the verdict rule.
2. **Quality read is unbalanced on reviewer.** Sonnet's first review was always Gemini (9/9); carbon's was always Claude (5/5). Reviewer leniency (Sonnet .91, Neon .79, Opus .75 post-12-01) confounds the 0.33 vs 0.60 gap, so it cannot be read as an arm effect.
3. **fam guard is clean.** fam = 0/14 normal arm rows (0%) by both definitions. No arm trips the 10% guard.
4. **Carbon cost is still unpriced** (EXP13 gap): $ is not compared, and under the rule $ is only a tiebreak anyway.
5. **Data gap, not a decision:** the only other source of normal-stakes units in the window is game repos, where first-try can't be measured. VibeSquad itself has had no merges since 12-06 22:54Z, so the Claude-cross window has no normal units to read either.

## Verdict
**keep** (weights unchanged: sonnet 1 / neon 0 / carbon 2, as live since c7460077). Reason: no arm reaches n>=10 on normal stakes, and the reviewer split confounds the first-try comparison. Not-enough-data, not a quality call. fam guard OK (0% all arms).

Re-read trigger: n>=10 per arm on VibeSquad normal stakes, with first-review family split by arm. Earliest realistic point: after VibeSquad merges resume.

Verdict to log by lead (not written here): `vs log decision "@per EXP10 re-read 12-11 keep: sonnet n9 ft .33 fam0, carbon n5 ft .60 fam0 (reviewers split), neon n0; under floor"`
