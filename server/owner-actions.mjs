// @desk OA1: registry entries own argument validation, live previews and execution.
import { createHash } from "node:crypto";

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const exactFields = (value, fields) => value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
const actionError = (status, code, message) => Object.assign(new Error(message), { status, code });

const registry = new Map([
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
      return (fixtureTargets.get(group) ?? []).map(({ id, revision }) => ({ id, revision }));
    },
    run(targets, { fixtureRun }) {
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

export function prepareOwnerAction(card, context) {
  const { verb, args } = validateOwnerAction(card.action);
  const definition = ownerVerb(verb);
  const targets = definition.preview(args, context);
  const cardId = card.id;
  const previewHash = createHash("sha256")
    .update(JSON.stringify({ cardId, verb, args, targets }))
    .digest("hex");
  return {
    preview: { cardId, verb, targets, previewHash },
    // The executor receives the snapshot that was hashed, with no lookup of the targets during run.
    run: () => definition.run(targets, context),
  };
}
