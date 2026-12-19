# E1 baseline readouts

Seven-day window for all three queries (UTC) **2026-12-12 09:52:39 inclusive to 2026-12-19 09:52:39 exclusive**. The live/archive scan selected the larger copy per agent ID, searched 3,905 of 26,825 JSONL files using modification time as a prefilter, and found zero malformed records. Counts cover the retained logs.

## 1. Watch-set digest spend and duplicate deliveries

**479,263 raw tokens across 26 metered watch-digest agents (27 usage events), or 0.00546% of 8,775,636,670 team/lane-attributed tokens across 10,446 completed turns.** Against the narrower lead/Buddy denominator of 4,067,967,580 tokens, the share is 0.01178%. Observed 0 identical whole-input repeats across 2,875 inputs mentioning a watch ID and 2 candidate repeat headers for the same set, event type and recipient.

Method · Match the watch-specific `digestFor=w-<8 hex>` label from `server/hooks/agent-duties.ts:5576` and sum recorded input plus output on in-window usage events, including cached input. The lane-coordinated denominator includes every role with team and lane labels.
Method · Compare recipient-local exact input hashes and watch headers. A repeat header can be a later legitimate ping. Runner inputs lack a stable delivery key or token breakdown by message, and merged or coalesced deliveries can evade the match.

**E3 · Hold.** Measured digest spend is below 1.5%. The duplicate-delivery token component is unmeasured, so the combined share is unresolved and the threshold has not been demonstrated. The observed digest lane also recorded $0.66386 in adapter-reported costs.

## 2. First-turn cache reads on consecutive spawns

**2,840 of 2,862 metered pairs had positive first-turn cache reads, out of 2,978 eligible pairs.** The opening usage event alone was positive in 2,836 of 2,862. Both counts exclude pairs lacking a completed first turn with a reported cache-read field.

| Runner provider | Eligible pairs | Known first-turn cache split | Positive first turn | Positive opening event | Cache-read tokens | Raw input + output | Fresh input | Cache write |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude | 1,227 | 1,225 | 1,225 | 1,221 | 2,497,565,118 | 2,625,263,342 | 75,606 | 126,833,231 |
| Codex | 760 | 753 | 742 | 742 | 982,115,988 | 1,030,850,440 | 42,856,123 | 0 |
| antigravity-cli | 622 | 618 | 607 | 607 | 258,083,937 | 295,490,877 | 29,957,787 | 0 |
| agy | 14 | 14 | 14 | 14 | 1,812,232 | 2,491,565 | 563,197 | 0 |
| OpenCode | 254 | 252 | 252 | 252 | 280,689,321 | 303,097,631 | 19,196,145 | 166,144 |
| Grok | 101 | 0 | — | — | — | — | — | — |

Method · Within each team, lane, runner provider and model, sort creations and pair adjacent agents whose creation timestamps both fall in the window. Use the session model when supplied during the first turn.
Method · Sum the successor's adapter usage through its first `turn_done`, using either cache-read field spelling and the catalog's fresh-input fallback. Token columns cover the metered cohort. Zero writes reflect recorded values. Opening-event hits help distinguish pre-existing cache from reuse during that turn, while the counters cannot name the cache producer or identify the cached prefix.

**Q2 · Gate met** for Claude, Codex, antigravity-cli, agy, and OpenCode under the specified positive-cache-read rule. Grok is unknown. **E4 · Graduation unverified.** Raw and fresh input baselines are available for the prefix experiment. The experiment still needs accepted-unit accounting and its one-round PASS test at the −6.0 pp margin.

## 3. Claude repeat reads

**43 of 304 Claude agents issuing a native Read call repeated at least one file (14.14%).** There were 52 repeated agent/file pairs out of 1,335 distinct pairs and 70 calls beyond the first out of 1,405 calls (4.98%). The scan observed 1,407 Claude agents active by creation, native Read, usage, or completed turn in the window.

Method · Count Claude `tool` events with `phase=call`, `name=Read`, and a recorded `input.file_path`. Normalize each path against the agent's creation working directory and group by agent and path.
Method · Count the second and later calls in each group as repeats. This captures deliberate range reads, rereads after edits, and failed calls. Shell reads and filesystem alias resolution are outside the measurement.

**idea-2875 · Savings unverified.** The observed repeat-read rate gives a baseline. It does not isolate VS skill files, distinguish redundant reads from follow-up reads, or measure skill loading overhead. **E4 · Diagnostic only.** Repeat reads can be compared across arms alongside the specified accepted-unit token and PASS outcomes.
