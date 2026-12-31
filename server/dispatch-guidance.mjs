export const REVIEW_REPAIR_GUIDANCE =
  "After a failed review, make one repair pass. Then offer safe slices for the owner to try or stage the work under the existing gates, and card residual findings. Escalate any High on a protected boundary (secrets, master push, deletes, money, Tier A security or invariants) to the Overlord. Never ask the owner to start, repeat or approve a review.";

export const PARALLEL_DISPATCH_GUIDANCE =
  "Keep at most one active worker or review per unit (branch). Fan out independent work into separate units in parallel.";

export const OWNER_DECISION_GUIDANCE =
  "Act on the owner's reversible live-chat requests and ideas right away. Skip Decide, needs-you and Apply. Use `vs:decision` and `vs log needs-you` only for hard gates. Pick one of `--gate secrets|master-push|delete|money|tierA-security|scope-change`. Use `scope-change` for scope changes, including irreversible or outward actions. Define each option in one `--alt` line.";

export const MERGE_SUITE_GUIDANCE =
  "Full-suite slot: delegate merge and `npm test -- --queue` to a worker. Arm `vs watch add <worker>` and end your turn. Implement workers run only their own test files.";
