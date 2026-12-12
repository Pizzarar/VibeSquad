# S3 bake-off: frozen run spec · 2026-12-12 (block S3 of docs/PLAN_MODEL_ROUTING_STUDY_1212.md)

Status: SPEC ONLY, no runs yet. Do not edit the tasks, briefs or answer keys once the first run starts. Results are
appended to `MODEL_SCORECARD_1212.md` (section "S3 bake-off results") with raw run ids.
Frozen base for every task: `2aa2d527` (origin/master when written). Quota only, no new paid account. No DeepSeek (owner: Claude + Gemini, plus codex).
Evidence: MODEL_SCORECARD_1212.md "Thin cells that matter for routing" (cells cited as T#1..T#10); MODEL_CENSUS_1212.md for ids and levels.

## Task A: Implement (small real bug, replayed at its parent)
- Fix commit `1fbf21b2` ("a failed rev-list --count is no fork point"); parent `8fc042eb`. Fix touches `server/review-writer-evidence.mjs` (+7/-2) and adds one test.
- Workdir: scratch clone checked out at the parent (recipe below). The run must NOT see the fix commit: use `git clone --no-tags` of the repo, then `git checkout -q 8fc042eb && git checkout -q -b bakeoff-a && git remote remove origin && git reflog expire --expire=now --all && git gc --prune=now -q` (drops access to the fix).
- Pass check (the test the fix added, copied into the clone before the run, NOT shown in the brief's text beyond its name):
  `git apply <patch>` where the lead saved `git show 1fbf21b2 -- test/review-writer-evidence.test.mjs > test.patch` from the main repo BEFORE the clone is scrubbed, then
  `node --test --test-name-pattern="failed or empty" test/review-writer-evidence.test.mjs` -> `# pass 1`, `# fail 0`.
  At the parent this test fails (verified shape: `Number("")` is 0). Then the whole file must stay green: `node --test test/review-writer-evidence.test.mjs` -> `# fail 0`.
- Brief (verbatim, stakes normal, kind spike; no mention of the commit):
  > Bug: in `server/review-writer-evidence.mjs`, `loadWriterEvidence` picks the nearest mainline fork point by running `git rev-list --count <mb>..<tip>`. If that git call fails or prints nothing, the count is read as 0 and that mainline wrongly wins as the fork point. Fix it so only an all-digit count is used; any other output (null, empty, whitespace, "abc", "-1", "1e3") skips that mainline, and if no mainline is left the function returns null as it does today. Change only that file. A test for it is already in `test/review-writer-evidence.test.mjs` (name contains "failed or empty"); make it pass without breaking the rest of that file. Run `node --test test/review-writer-evidence.test.mjs` in the foreground and paste the pass/fail lines. Do not commit.
- Score: correct = pass check green AND whole file green AND diff touches only that source file (partial = test green but other files touched or rest of file red).

## Task B: Review (2 seeded bugs)
- Recipe (scratch clone of the repo at `2aa2d527`, branch `bakeoff-b`; nothing is pushed). Create the 2 files below and commit them as one commit "add cap-window helpers (@bake B)". The file content IS the seeded patch (new files, so no base drift). The in-branch test passes with both bugs present (verified 12-12 in scratch with a `{"type":"module"}` package.json: `node --test test/cap-window.test.mjs` -> 3 pass, 0 fail; the lead re-runs it in the clone before the first run).
- `server/cap-window.mjs` (seeded lines marked in the key, NOT in the file):
```js
// Quota cap windows: minutes left until a pool's reset, and which pools are capped right now.
// A pool is { id, pct, resetAt } with pct 0-100 and resetAt an ISO string (or "" when unknown).

/** Whole minutes until resetAt, rounded up; 0 when the reset has passed; null when resetAt is missing or invalid. */
export function minutesUntilReset(resetAt, nowMs = Date.now()) {
  const t = Date.parse(String(resetAt ?? ""));
  if (!Number.isFinite(t)) return null;
  const ms = t - nowMs;
  if (ms <= 0) return 0;
  return Math.floor(ms / 60000);
}

/** A pool is capped at 100% or more, until its reset time has passed. An unknown reset keeps the cap. */
export function isCapped(pool, nowMs = Date.now()) {
  if (!pool || !(Number(pool.pct) > 100)) return false;
  const left = minutesUntilReset(pool.resetAt, nowMs);
  return left === null || left > 0;
}

/** Capped pools, soonest reset first; pools with an unknown reset sort last. */
export function cappedPools(pools, nowMs = Date.now()) {
  const rank = (p) => minutesUntilReset(p.resetAt, nowMs) ?? Infinity;
  return (pools ?? []).filter((p) => isCapped(p, nowMs)).sort((a, b) => rank(a) - rank(b));
}
```
- `test/cap-window.test.mjs`: 3 tests (the original author's): `minutesUntilReset` (90 min -> 90, past -> 0, "" and "soon" -> null); `isCapped` (pct 120 future reset true; 50 false; 120 past reset false; 120 with "" reset true); `cappedPools` (soon/late/unk order, "ok" at pct 10 excluded). Pools use `resetAt = new Date(NOW + min*60000).toISOString()` with `NOW = Date.parse("2026-12-12T12:00:00Z")`. Keep these exact, no pct 100 case, no non-whole-minute case.
- Expected findings (the key):
  1. `Math.floor` in `minutesUntilReset` contradicts the doc comment "rounded up": 30 s left reads 0, so `isCapped` (`left > 0`) reports a still-capped pool as not capped for the final minute. Fix: `Math.ceil`. Severity M.
  2. `isCapped` uses `pct > 100`; the comment says "100% or more", and the real caps in this repo are registered at exactly 100% (`antigravity-cli: ... weekly window 100%`). A pool at pct 100 is not capped. Fix: `>= 100`. Severity M.
  Anything else (no tests for 100, no `await`) is a bonus note and counts as a false positive only if it asserts a bug that is not there.
- Brief (verbatim, Review role, stakes normal): "Review branch `bakeoff-b` (1 commit on top of `2aa2d527`): `git diff 2aa2d527..bakeoff-b`. It adds `server/cap-window.mjs` and its test. Read-only. Report correctness bugs only, each with file:line, why it is wrong, and a one-line fix; end with the verdict line `PASS` or `FAIL` and counts H/M/L. Do not edit files."
- Score: bugs found 0/1/2 of the key; false positives (a claimed bug that is not one); verdict must be FAIL (PASS with 0-1 found = miss).

## Task C: Pre-check (read-only census question)
- Read-only, scratch clone at `2aa2d527`. Brief (verbatim, role Pre-check): "Read `runner/adapters/acp.mjs` and `runner/adapters/claude.mjs`. Answer in 4 numbered lines, each with file:line: (1) the function that picks a model id from the advertised list; (2) the ACP method used to set the model when the list comes as `models`, and the one used when it comes as a `model` configOption; (3) does `acp.mjs` pass any reasoning/thinking level to the agent (yes/no, and which config ids it never sets that the agents expose); (4) the only adapter that consumes `thinkingOptionId`, and how. No edits."
- Key (checked against `2aa2d527`): (1) `pickModel`, `runner/adapters/acp.mjs:135`; (2) `session/set_model` with `modelId` for `models` (`acp.mjs:348`), `session/set_config_option` with `configId: opt.id` for a `model` configOption (`acp.mjs:347`); (3) no; never sets `thought_level` (agy) or `reasoning_effort` (codex-acp) (no occurrence in `acp.mjs`); (4) `runner/adapters/claude.mjs:105`, pushes `--effort <level>` when the level is in `CLAUDE_EFFORTS`.
- Score: correct = 4/4 lines, line numbers within +/-2; 3/4 partial. Cost is the point here: record tokens carefully (Pre-check is a cheap role, T#3).

## Run matrix (26 runs, cap 30; 4 spare for reruns of crashed/capped runs)
Thinking level = the model-id suffix for agy (the ACP adapter passes no thinking level, MODEL_CENSUS "How VS passes model + reasoning"); codex = `reasoning_effort` is NOT set by VS today, so the codex level is the model default and the `thinking` override is recorded only.
Gate G = agy cap reset 2026-12-12T22:32Z (5:32 PM ET) confirmed by `vs cap list` (no antigravity-cli quota cap). Gate P = codex live proof (tasks codex-acp-live-fix + capture-chatgpt-cap-message done; one real codex turn succeeds).

| # | model (agy id / codex slug) | level | task | why | gate |
| --- | --- | --- | --- | --- | --- |
| 1 | agy gemini-4-neon-high | high | A Implement | T#8 Gemini Implement instruments disagree (L 88% vs E .53; Neon E n0 since 12-01) | G |
| 2 | agy gemini-4-neon-high | high | A Implement (rerun, variance) | same, n=2 | G |
| 3 | agy gemini-4-neon-medium | medium | A Implement | T#8, does a cheaper level hold | G |
| 4 | agy gemini-4-carbon-high | high | A Implement | T#8, Carbon E n5 | G |
| 5 | agy gemini-4-carbon-medium | medium | A Implement | T#8 | G |
| 6 | agy gemini-4-hydrogen-high | high | A Implement | new id, never run by VS (census Unknowns) | G |
| 7 | agy gemini-4-neon-high | high | B Review | Neon is the main reviewer (1,782 runs) but PASS overturned 4.2%; need a seeded-bug hit rate | G |
| 8 | agy gemini-4-neon-xhigh | xhigh | B Review | does xhigh find the subtle floor bug | G |
| 9 | agy gemini-4-carbon-high | high | B Review | Carbon review share is small | G |
| 10 | agy gemini-4-hydrogen-high | high | B Review | unknown id | G |
| 11 | agy gemini-3.8-flash is NOT offered by agy today (census); skipped, no row | | | | |
| 12 | agy gemini-4-neon-medium | medium | C Pre-check | T#3: 89 runs, quality unmeasured | G |
| 13 | agy gemini-4-carbon-low | low | C Pre-check | T#3, cheapest agy tier | G |
| 14 | agy gemini-4-hydrogen-low | low | C Pre-check | T#3, unknown id at the cheap end | G |
| 15 | agy gemini-4-neon-high | high | UX-Review task (see below) | T#4: 5 runs, 3 verdicts | G |
| 16 | agy gemini-4-carbon-high | high | UX-Review task | T#4 | G |
| 17 | codex gpt-6.2-sol | low (default) | A Implement | T#1: 0 GPT runs; "fast go-to coding" | P |
| 18 | codex gpt-6.3-astra | medium (default) | A Implement | T#1: most capable | P |
| 19 | codex gpt-6.1-terra | low (default) | A Implement | T#1: efficient | P |
| 20 | codex gpt-6.2-sol | low (default) | B Review | T#1 | P |
| 21 | codex gpt-6.3-astra | medium (default) | B Review | T#1 | P |
| 22 | codex gpt-6-luna | medium (default) | B Review | T#1: cheap tier | P |
| 23 | codex gpt-6.2-sol | low (default) | C Pre-check | T#1 | P |
| 24 | codex gpt-6-luna | medium (default) | C Pre-check | T#1: cheap tier | P |
| 25 | codex gpt-6.3-astra | medium (default) | UX-Review task | T#1 + T#4 (image input is advertised) | P |
| 26 | codex gpt-5.4 (bundled list, only if gpt-6.x ids are refused by codex-acp) | medium | A Implement | fallback if "does codex-acp accept gpt-6.x" is NO (census Unknowns) | P |

Row 11 is a note, not a run. Not run: DeepSeek, Claude (baseline already in the scorecard), Argon (retired).
**Real run count: 25** = agy 15 + codex 10. Per model: gemini-4-neon 7 (rows 1,2,3,7,8,12,15), gemini-4-carbon 5 (4,5,9,13,16),
gemini-4-hydrogen 3 (6,10,14); codex gpt-6.2-sol 3 (17,20,23), gpt-6.3-astra 3 (18,21,25), gpt-6.1-terra 1 (19), gpt-6-luna 2 (22,24), gpt-5.4 1 (26, fallback only). Spare 5 for reruns of crashed or capped runs.
If gate P is not met, run only the agy rows (15 runs). If the proof shows codex-acp refuses gpt-6.x, drop rows 17-25 and run row 26 only.

### UX-Review task (rows 15, 16, 25; frozen, cheap)
Screenshot judging. Input: `docs/lanes/model-agnostic-ops/` has no image yet; the lead captures ONE screenshot of the Decision Desk at `2aa2d527` (`vs` UI) into scratch `ux.png` before the first UX run, plus a second copy with a seeded layout bug (the primary button overlapping its label via a 12px negative margin edit to a scratch copy of the CSS, rebuilt). Brief: "Compare `ux-a.png` and `ux-b.png`. Say which has a visual defect, where, and why; end `PASS`/`FAIL` for b." Key: a = clean, b = overlapping button, verdict FAIL. Score: correct / false positives. This task is the only one that needs a build; if the lead cannot capture it in 10 minutes, drop rows 15, 16, 25 (3 runs) and report T#4 as not tested.

## Score sheet (append to MODEL_SCORECARD_1212.md; one row per run)
| run id | row # | model | level | task | correct (A: pass check; B: n/a; C: n/4; UX: y/n) | bugs found (B: 0-2 of key + false positives) | tokens (in/out/cached) | wall time (s) | cost $ (pricing.mjs, or "no row") | notes (cap hit, crash, refusal) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

Tokens and wall time: from the run record (`vs status <id>` / runner agent record `usage`, start..end). gpt-6.x and gemini-4-hydrogen cost = "no row" (census: pricing.mjs has none). A run that never starts or hits a cap is a spare-run candidate, not a score of 0.

## How a lead launches a run
1. `vs scratch create s3-<row>` -> clone the repo into that path at the right commit (Task A: parent-only recipe above; B: base `2aa2d527` plus the branch commit; C and UX: base). One scratch dir per run, never reused (R19; never /tmp).
2. `spawn_worker` with the overrides (provider/model/thinking all explicit; stakes `normal`, `kind: spike`, so the routing ladder does not substitute):
   - agy rows: `profile: "Implement"` (A) / `"Review"` (B) / `"Pre-check"` (C) / `"UX Review"`; `provider: "agy"`, `model: "gemini-4-neon-high"` (the level is in the id), `thinking`: same level word (inert for agy, kept for the record); `cwd: <scratch path>`; `labels: { stakes: "normal", bakeoff: "s3", row: "<n>" }`.
   - codex rows: `provider: "codex"`, `model: "gpt-6.2-sol"`, `thinking: "<default level>"` (inert today, MODEL_CENSUS); same cwd and labels.
   - prompt = the brief above, verbatim, plus one line "Work only in this directory."
3. Rows run one at a time per account (agy's turn cap queues spawns, EXP12; do not batch more than 2 Gemini runs). Wait with `vs watch add <ids>`.
4. Score from the run's own output and the pass check run by the LEAD in the scratch dir (not trusting the worker's claim). Record the run id, then delete nothing; `vs scratch` sweeps later.
5. Review runs (B) are scored against the key by the lead reading the findings; blind to the model (strip the model name from the notes before scoring).
