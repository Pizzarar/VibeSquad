// @desk OA1: registry entries own argument validation, live previews and execution.
import { createHash } from "node:crypto";
import { SCRATCH_NAME_RE } from "../cli/remote.mjs";
import { catchUpSharedMain } from "./owner-action-catchup.mjs";
import { reviewWaiverAction } from "./owner-action-waiver.mjs";

export const isSweepProject = (project) => typeof project === "string" && SCRATCH_NAME_RE.test(project)
  && !project.includes("..") && !project.endsWith(".") && !project.endsWith("-") && !/\.git$/i.test(project);

async function sweep(args) {
  const { runHeavyInWorker } = await import("./worktree-autosweep.mjs");
  return runHeavyInWorker("ownerSweep", { ...args, refreshRoster: true });
}

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const exactFields = (value, fields) => value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
const actionError = (status, code, message) => Object.assign(new Error(message), { status, code });

const registry = new Map([
  ["catch-up-shared-main", catchUpSharedMain],
  ["sweep-apply", {
    validateArgs(args) {
      if (!exactFields(args, ["project"]) || !isSweepProject(args.project)) {
        throw actionError(400, "OWNER_ACTION_INVALID", "sweep-apply args must contain only one managed project name");
      }
      return { project: args.project };
    },
    async preview({ project }) {
      return { project, ...await sweep({ project }) };
    },
    approvalDetails({ liveRoster, targets }) {
      return {
        rosterStatus: liveRoster.status,
        targets: targets.map(({ path, kind, repo, identity, head, branch }) => ({ path, kind, repo, identity, head, branch })),
      };
    },
    run: (targets, { project }) => sweep({ project, approved: targets }),
  }],
  ["review-waiver", reviewWaiverAction],
  ["fixture", {
    validateArgs(args) {
      if (!exactFields(args, ["group"]) || typeof args.group !== "string" || !identifier.test(args.group)) {
        throw actionError(400, "OWNER_ACTION_INVALID", "fixture args must contain only a valid group id");
      }
      return { group: args.group };
    },
    preview({ group }, { fixtureTargets }) {
      // The fixture source is supplied by tests through middleware options.
      if (!fixtureTargets) throw actionError(404, "OWNER_ACTION_UNAVAILABLE", "fixture action is unavailable");
      return { targets: (fixtureTargets.get(group) ?? []).map(({ id, revision }) => ({ id, revision })) };
    },
    run(targets, args, { fixtureRun }) {
      return fixtureRun ? fixtureRun(targets) : { processed: targets.map(({ id }) => id) };
    },
  }],
]);

function ownerVerb(verb) {
  const definition = registry.get(verb);
  if (!definition) throw actionError(400, "OWNER_ACTION_UNKNOWN_VERB", "unknown owner action verb");
  return definition;
}

export function validateOwnerAction(action) {
  if (!exactFields(action, ["verb", "args"])) {
    throw actionError(400, "OWNER_ACTION_INVALID", "action must contain only verb and args");
  }
  const { verb, args } = action;
  return { verb, args: ownerVerb(verb).validateArgs(args) };
}

export function validateOwnerActionApproval(body) {
  if (!exactFields(body, ["cardId", "verb", "previewHash"]) ||
      typeof body.previewHash !== "string" || !/^[a-f0-9]{64}$/.test(body.previewHash)) {
    throw actionError(400, "OWNER_ACTION_INVALID", "expected cardId, verb and previewHash");
  }
  ownerVerb(body.verb);
  return body;
}

export async function prepareOwnerAction(card, context) {
  const { verb, args } = validateOwnerAction(card.action);
  const definition = ownerVerb(verb);
  const actionContext = { ...context, card };
  const details = await definition.preview(args, actionContext);
  const cardId = card.id;
  const approvalDetails = definition.approvalDetails ? definition.approvalDetails(details) : details;
  const previewHash = createHash("sha256")
    .update(JSON.stringify({ cardId, verb, args, ...approvalDetails }))
    .digest("hex");
  return {
    preview: { cardId, verb, ...details, previewHash },
    assertRunnable: () => definition.assertRunnable?.(details),
    // Execution can re-check guards, but only the hashed targets are eligible.
    run: () => definition.run(details.targets, args, actionContext),
    retryReason: definition.retryReason,
  };
}
