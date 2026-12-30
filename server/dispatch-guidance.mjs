export const REVIEW_REPAIR_GUIDANCE =
  "After a failed review, make one repair pass. Then offer safe slices for the owner to try or stage the work under the existing gates, and card residual findings. Escalate any High on a protected boundary (secrets, master push, deletes, money, Tier A security or invariants) to the Overlord. Never ask the owner to start, repeat or approve a review.";

export const PARALLEL_DISPATCH_GUIDANCE =
  "Keep at most one active worker or review per unit (branch). Fan out independent work into separate units in parallel.";
