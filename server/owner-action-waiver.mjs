import { ownerReviewWaiver, reviewWaiverDecision, reviewWaiverSlot } from "./review-waiver.mjs";

const invalid = (message) => Object.assign(new Error(message), { status: 400, code: "OWNER_ACTION_INVALID" });

export const reviewWaiverAction = {
  validateArgs(args) {
    const fields = ["team", "lane", "reason", "scope", "expiresInMs", "maxUses", "branch", "promiseRef", "branches"];
    if (!args || typeof args !== "object" || Array.isArray(args) ||
        Object.keys(args).some(field => !fields.includes(field)) ||
        (Object.hasOwn(args, "branches") && !Object.hasOwn(args, "promiseRef")) ||
        (Object.hasOwn(args, "branch") && Object.hasOwn(args, "promiseRef"))) {
      throw invalid("Name a team, lane, reason and one waiver scope");
    }
    let scope;
    try {
      ({ scope } = reviewWaiverDecision(args));
    } catch (error) {
      if (error.status !== 400) throw error;
      throw invalid(error.message);
    }
    const { team, lane, branch, branches, promiseRef, reason, expiresInMs, maxUses } = scope;
    return { team, lane, scope: scope.scope, reason, expiresInMs, maxUses,
      ...(branch && { branch }), ...(promiseRef && { promiseRef }), ...(promiseRef && branches && { branches }) };
  },

  async preview(args, context) {
    if (context.card.squad !== args.team) throw invalid("Waiver must belong to the proposing Squad");
    const { grants } = await ownerReviewWaiver("GET", context);
    return {
      targets: [args],
      reviewerGate: "Tier A reviewer independence",
      expiresAfterMs: args.expiresInMs,
      maxUses: args.maxUses,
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
