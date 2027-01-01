export const REVIEW_REPAIR_GUIDANCE =
  "After a failed review, make one repair pass. Then offer safe slices for the owner to try or stage the work under the existing gates, and card residual findings. Escalate any High on a protected boundary (secrets, push-guard / public push, deletes, money, Tier A security or invariants) to the Overlord. Never ask the owner to start, repeat or approve a review.";

export const PARALLEL_DISPATCH_GUIDANCE =
  "Keep at most one active worker or review per unit (branch). Fan out independent work into separate units in parallel.";

export const OWNER_DECISION_GUIDANCE =
  "Act on the owner's reversible live-chat requests and ideas right away. Skip Decide, needs-you and Apply. Use `vs:decision` and `vs log needs-you` only for hard gates. Use plain chat for ordinary reversible work. To log an ordinary FYI, explicitly pass `--gate none`. Asks with omitted or ambiguous gate metadata, or with any of the six hard gates, stay visible in Decide. Pick `--gate secrets|delete|money|tierA-security|irreversible|public-outward`. `public-outward` = releases/repos/posts/3rd-party/ext msgs (no private push). Define each option in one `--alt` line.";

export const MERGE_SUITE_GUIDANCE =
  "Full-suite slot: delegate merge and `npm test -- --queue` to a worker. Arm `vs watch add <worker>` and end your turn. Implement workers run only their own test files.";
