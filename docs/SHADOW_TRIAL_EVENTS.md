# Earned trust shadow events v1

The @per lead can read `readShadowTrials(home)` from `server/shadow-trials.mjs` or the
atomic snapshot at `<VS home>/shadow-trials.json`. A missing file means no events.
The snapshot contains `{version: 1, trials, events}`. Index trials by groupId.
Each trial retains its trialId, groupId, triggerUnitId, qualifiedAt, repo, area,
stakes, writerLine and status (open, stopped or complete). Terminal entries stay
forever. The events array is append-only, in commit order. Save the last
processed seq and deduplicate terminal reports by trialId, including stopped trials.

Every event carries `seq` (one-based), `at` (ISO UTC), `type`, `trialId`,
`groupId` and `triggerUnitId`. Additional fields follow.

| type | fields | meaning |
| --- | --- | --- |
| trial-started | qualifiedAt | First durable observation of qualification |
| candidate-unavailable | unitId, tip, reviewerId, reason | First blocked original in this trial. No substitute or skipped original |
| pair-recorded | unitId, tip, authoritative, shadow, costDelta, status | One comparison. The event itself is the pair record |
| trial-stopped | reason, unitId | Terminal. unitId is null when only group evidence is available |
| trial-complete | unitId | Terminal. Identifies the tenth pair |

Both sides of a pair carry `reviewerId`, `model`, `verdict` (PASS or FAIL),
`counts` (high including critical, medium, low) and `cost` in USD.
Unknown counts or costs are null. costDelta is authoritative minus shadow,
null without both costs. Pair status is `agree` or `disagree` by verdict.
Shadow IDs use the `shadow-` prefix and carry `labels["vs.shadow-trial"]` on
the shadow object. They identify isolated tools-off guest calls. No runner
agent, route, team log, waiver, score, or gate verdict is created.
If a future transport creates a runner agent, its `before("agent.create")`
hook must stamp `vs.shadow-trial` or `vs.shadow` so earned trust skips the run.
The runner backend strips caller-supplied shadow labels before the hook.

## Stops and retries

- Bug links follow the original review order. A link on or before the trigger
  unit is historical, even if added later. A link on a later unit stops the
  trial with `bug-link`, including during catch-up. The boundary is the trigger
  unit’s `firstAt`. An undated link or a group-only bug report stops the trial
  when the affected unit cannot be placed before or at that boundary.
- A new high or critical finding stops the trial with `high`. A must still
  report the same qualified group and trigger. Losing that qualification or
  changing a pinned original stops the trial with `qualification-lost` or
  `ambiguous-original`, respectively.
- A missing reviewer record or unverifiable range (`review-evidence`) and
  an unusable diff (`diff-unavailable`) each have a three-scan limit per
  pinned original. The first failure is saved. The next scan skips preparation
  and Git. The third scan rechecks once and stops with the failure reason if
  evidence or the diff remains unavailable. Restarting preserves the count.
  Temporary seat and quota refusals leave the original pending.
- A guest may return plain JSON or one fenced JSON object. A malformed answer
  stops the trial with `malformed-answer`. An unknown dispatch outcome stops it
  with `shadow-interrupted`. Neither causes another paid call.

The @per lead owns the Desk report and the seven-day follow-up. No event authorizes a
reviewer switch.

## Integration

On startup and on usage export refresh, the server reads the full v1 snapshot
with `readEarnedTrust(home)` from `server/earned-trust.mjs`. Export filters
do not narrow this history. Only a qualified normal-stakes group can start
a trial. Tier A reviews and unstamped reviews earn no credit. An unavailable
or invalid snapshot, or one with zero qualified groups, starts no trials
and dispatches no guests.

The original reviewer log supplies the model, severity counts and turn cost.
The shadow receives the full text diff at the original tip in a tools-off guest
session. Binary and empty diffs block the pair. The full prompt including the
revision and instructions must fit 96,000 UTF-8 bytes and the seat’s argument
limit (28,000 characters after escaping on Windows for argument-based seats).
The diff is never truncated. Candidate selection uses active Review lines and the registry's
privacy flags, quotas and dispatch slots. Input and output list prices must
both be lower, with no increase for cached reads. Unpriced lines and metered
pools are excluded. A guest without reported cost uses a token-based estimate
when available.
