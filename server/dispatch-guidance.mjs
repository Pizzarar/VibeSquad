export const REVIEW_REPAIR_GUIDANCE =
  "After a failed review, make one repair pass. Then offer safe slices for the owner to try or stage the work under the existing gates, and card residual findings. Escalate any High on a protected boundary (secrets, master push, deletes, money, Tier A security or invariants) to the Overlord. Never ask the owner to start, repeat or approve a review.";

export const PARALLEL_DISPATCH_GUIDANCE =
  "Keep at most one active worker or review per unit (branch). Fan out independent work into separate units in parallel.";

export const OWNER_DECISION_GUIDANCE =
  "Do reversible work the owner discussed or asked for in live chat right away, without a Decide card, a needs-you or an Apply click. Use `vs:decision` and `vs log needs-you` only for hard gates (secrets, master push, deletes, money, Tier A security review independence, and irreversible or outward actions). Pass `--gate <gate>` to `vs log needs-you`. Define each needs-you option on one line with one `--alt` per option.";

export const MERGE_SUITE_GUIDANCE =
  "Full-suite slot: delegate merge and `npm test -- --queue` to a worker. Arm `vs watch add <worker>` and end your turn. Implement workers run only their own test files.";
