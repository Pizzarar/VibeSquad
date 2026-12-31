# Floor card scope census · idea-4282

| On-disk replay, Dec 31 at 9:45 AM ET | VibeSquad | EFI |
| --- | ---: | ---: |
| Current `What finished` cards | 4 | 0 |
| Unique finished row keys across 14 daily cutoffs | 204 | 0 |
| History units with landing evidence / total | 1,273 / 2,148 | 0 / 315 |
| Completed task records in the project checkout | 1,372 | 1,293 |

| Field per unique finished card | VibeSquad present / missing / opaque | EFI present / missing / opaque |
| --- | ---: | ---: |
| Display title | 204 / 0 / 0 | 0 / 0 / 0 |
| Spawn `labels.job` / title source | 87 / 78 / 39 | 0 / 0 / 0 |
| Spawn `labels.feature` | 122 / 82 / 0 | 0 / 0 / 0 |
| Task `goal` | 86 / 112 / 6 | 0 / 0 / 0 |
| Task `feature` | 12 / 192 / 0 | 0 / 0 / 0 |
| Display outcome explaining what changed | 0 / 0 / 204 | 0 / 0 / 0 |
| Exact `log done` ref join to a known unit or agent ID | 126 / 78 / 0 | 0 / 0 / 0 |
| Explicit completion scope (milestone, feature, project) | 0 / 204 / 0 | 0 / 0 / 0 |
| Source promise-part mapping (part label or feature mapping) | 5 / 199 / 0 | 0 / 0 / 0 |
| Visible piece or part destination on finished card / inspector | 0 / 204 / 0 | 0 / 0 / 0 |

| Completed task board fields, independent of card coverage | VibeSquad present / missing | EFI present / missing |
| --- | ---: | ---: |
| Nonblank `goal` | 1,331 / 41 | 1,252 / 41 |
| Nonblank parent `feature` | 214 / 1,158 | 1 / 1,292 |
| `branch` | 826 / 546 | 216 / 1,077 |
| `commit` | 936 / 436 | 303 / 990 |

Counts use the real scheduler projection and Floor model with disk roster, proposal, task, promise and local Git data. Replay uses the current snapshot at 9:45 AM ET and the preceding 13 ET day ends, deduplicated by finished row key. It measures what the current data can generate at those cutoffs. The VibeSquad pending-proposal lookup returned `PROPOSAL_AMBIGUOUS` from disk and supplied zero pending rows. Source joins use recorded row/unit/agent IDs, with folded case and normalized feature text for part mappings. Missing includes unjoined records. Opaque means an ID/slug source or a delivery-only outcome. The task-board table counts field presence only.

EFI's local checkout has `origin/main` and `main`, with 14 merges on `origin/main` in the sampled window. The history scan tries `origin/master` and `master` only, yielding no EFI landing evidence in this replay. The scheduler produced zero finished EFI cards despite 1,293 done tasks. [History ref selection](../../../server/timeline-history.mjs#L282)

| Field | Source → card | Anonymized gaps |
| --- | --- | --- |
| Title | Scheduler work/proposal titles, task goal/ID, spawn feature/job, worktree and lane fallbacks feed row names. History-only rows use the history feature from agent labels and skip empty names. All four current titles came from authorized proposals with landing stamps. [Names](../../../src/featureTimelineLogic.ts#L11) · [History names](../../../src/featureTimelineTiming.ts#L1020) | Handoff and two test units had readable spawn features with no task feature. Across the replay, 39 spawn job sources and six task goal sources were slug-like. |
| Outcome | Scheduler work publication/retirement, authorized proposal landing stamps and agent/Git history supply completion evidence. Floor summarizes unit truth into a delivery label. All 204 cards displayed **Landed**. The `log done` ref matches above are an audit join. [Server status](../../../server/studio-scheduler.mjs#L1227) · [Floor summary](../../../src/floorLogic.ts#L1217) · [Log write](../../../cli/vs.mjs#L1065) | A handoff unit, two test units and a shell milestone all displayed **Landed** without an explanation of what changed. |
| Scope | Task `feature` groups units under a parent. Work/promise IDs and Git SHAs can deduplicate rows. Finished items carry a row key and part count, with no typed completion level. Partly landed features can be suppressed when other units are known. [Task feed](../../../server/studio-scheduler.mjs#L756) · [Timing](../../../src/featureTimelineTiming.ts#L1364) · [Finished item](../../../src/floorLogic.ts#L3539) | Three proposal titles had milestone-like tokens, including a shell milestone. A separate history title named a slice. All four lacked an explicit milestone marker and parent link. |
| Piece / part | Timeline promises are a separate feed. `labels.part` identifies a promise part, `part.features[]` maps running writers, and `Promise-Piece` is a three-level merge trailer. Floor finished `parts` are optional scheduler work IDs. The inspector has empty `pieces` and at most the first work ID. [Promise feed](../../../server/timeline-promises.mjs#L918) · [Part links](../../../server/timeline-promises.mjs#L391) · [Card markup](../../../src/FloorView.tsx#L1990) | A handoff and two test units had no part mapping. Four rows had valid part labels upstream, including a worker-related unit. A fifth had a feature map match. All five lost the destination on the finished card. |

| Producer | Smallest fix |
| --- | --- |
| Spawn labels | Set a plain-language job title and stable feature and unit identity. Set the exact promise/part label for work assigned to a part. |
| `vs task` | Keep the goal readable and persist the parent feature plus an explicit completion level on the completed unit. |
| Promise part | Record canonical feature mappings and stamp the exact promise/part/piece trailer when its piece lands. |
| `log done` | Record a one-line user-visible result with an exact completed unit ref and scope alongside the report text. |
| Timeline history | Resolve the registered project's local default branch for landing evidence, including `origin/main` for EFI. |
