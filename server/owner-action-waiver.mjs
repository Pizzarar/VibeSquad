import { REVIEW_WAIVER_TTL_MS, ownerReviewWaiver, reviewWaiverDecision, reviewWaiverSlot } from "./review-waiver.mjs";

const invalid = (message) => Object.assign(new Error(message), { status: 400, code: "OWNER_ACTION_INVALID" });

export const reviewWaiverAction = {
  validateArgs(args) {
    const promise = args && Object.hasOwn(args, "promiseRef");
    const fields = promise ? ["team", "lane", "promiseRef", "branches", "reason"] : ["team", "lane", "branch", "reason"];
    if (!args || typeof args !== "object" || Array.isArray(args) ||
        Object.keys(args).length !== fields.length || !fields.every((field) => Object.hasOwn(args, field)) ||
        (promise && typeof args.promiseRef !== "string")) {
      throw invalid("Name a team, lane, branch or promise with explicit branches, and reason");
    }
    let scope;
    try {
      ({ scope } = reviewWaiverDecision(args));
    } catch (error) {
      if (error.status !== 400) throw error;
      throw invalid(error.message);
    }
    const { team, lane, branch, branches, promiseRef, reason } = scope;
    return { team, lane, ...(promise ? { promiseRef, branches } : { branch }), reason };
  },

  async preview(args, context) {
    const { grants } = await ownerReviewWaiver("GET", context);
    return {
      targets: [args],
      reviewerGate: "Tier A reviewer independence",
      expiresAfterMs: REVIEW_WAIVER_TTL_MS,
      existingGrants: grants.filter((grant) => reviewWaiverSlot(grant) === reviewWaiverSlot(args)),
    };
  },

  assertRunnable({ existingGrants }) {
    if (existingGrants.length) {
      throw Object.assign(new Error("This target already has an active review waiver"), {
        status: 409, code: "OWNER_ACTION_WAIVER_EXISTS",
      });
    }
  },

  async run([target], _args, context) {
    const grant = await ownerReviewWaiver("POST", { ...context, readInput: () => target });
    return { grant: { id: grant.id, expires: grant.expires } };
  },
};
