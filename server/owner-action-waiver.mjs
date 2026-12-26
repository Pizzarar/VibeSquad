import { ownerReviewWaiver, reviewWaiverDecision, reviewWaiverSlot } from "./review-waiver.mjs";

const invalid = (message) => Object.assign(new Error(message), { status: 400, code: "OWNER_ACTION_INVALID" });
const AGENT_WAIVER_MIN_TTL_MS = 3_600_000;
const AGENT_WAIVER_MAX_TTL_MS = 24 * 3_600_000;

export const reviewWaiverAction = {
  validateArgs(args) {
    const fields = ["team", "lane", "branch", "reason", "expiresInMs"];
    if (!args || typeof args !== "object" || Array.isArray(args) ||
        Object.keys(args).some(field => !fields.includes(field))) {
      throw invalid("Agent waiver cards only accept team, lane, branch, reason and optional expiresInMs (1h–24h)");
    }
    const expiresInMs = args.expiresInMs === undefined ? AGENT_WAIVER_MAX_TTL_MS : args.expiresInMs;
    if (!Number.isSafeInteger(expiresInMs) || expiresInMs < AGENT_WAIVER_MIN_TTL_MS || expiresInMs > AGENT_WAIVER_MAX_TTL_MS) {
      throw invalid("expiresInMs must be between 1 hour and 24 hours");
    }
    let scope;
    try {
      ({ scope } = reviewWaiverDecision({
        team: args.team, lane: args.lane, branch: args.branch, reason: args.reason,
        scope: "branch", maxUses: 1, expiresInMs,
      }));
    } catch (error) {
      if (error.status !== 400) throw error;
      throw invalid(error.message);
    }
    const { team, lane, branch, reason } = scope;
    return { team, lane, branch, reason, expiresInMs };
  },

  async preview(args, context) {
    if (context.card.squad !== args.team) throw invalid("Waiver must belong to the proposing Squad");
    if (context.card.lane !== args.lane) throw invalid("Waiver must belong to the proposing lane; that lane's own lead must raise it (even the Overlord cannot raise it from the hub lane)");
    const target = { ...args, scope: "branch", maxUses: 1 };
    const { grants } = await ownerReviewWaiver("GET", context);
    return {
      targets: [target],
      reviewerGate: "Tier A reviewer independence",
      expiresAfterMs: args.expiresInMs,
      maxUses: 1,
      existingGrants: grants.filter((grant) => reviewWaiverSlot(grant) === reviewWaiverSlot(target)),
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
    return { grant: { id: grant.id, expires: grant.expires, maxUses: grant.maxUses } };
  },
};
