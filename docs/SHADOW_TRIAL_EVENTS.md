# Earned trust shadow events v1

Per10 can read `readShadowTrials(home)` from `server/shadow-trials.mjs` or the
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

Stop reasons include `high`, `bug-link`, `qualification-lost`,
`ambiguous-original` and `shadow-interrupted`. Missing candidate capacity
leaves the original pending for a later refresh. An interrupted dispatch with
unknown outcome stops the trial to prevent a second paid call. Per10 owns the
seven-day follow-up and the Desk report. No event authorizes a reviewer switch.

## Integration

The server scans on startup and on usage export refresh. It reads the full
snapshot separately from any export filters. Until A lands, only a test home
with a copy of `test/fixtures/earned-trust-v1.json` can supply input. Replace
the `./shadow-trust-fixture.mjs` import in `server/shadow-trials.mjs` with
`./earned-trust.mjs` to enable the v1 reader.

The original reviewer log supplies the model, severity counts and turn cost.
The shadow receives the full text diff at the original tip in a tools-off guest
session. An unverifiable range, a binary diff or a diff over 200,000 characters
blocks the pair. Candidate selection uses active Review lines and the registry's
privacy flags, quotas and dispatch slots. Input and output list prices must
both be lower, with no increase for cached reads. Unpriced lines and metered
pools are excluded. A guest without reported cost uses a token-based estimate
when available.
