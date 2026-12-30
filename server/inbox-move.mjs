import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { isLiveAgent, isLiveOverlordWinner } from "./identity.mjs";
import {
  addInboxCardsAsync,
  getInboxMediaDir,
  getInboxPath,
  isCardDelivering,
  isOpenInboxCard,
  loadTeamsForInbox,
  readInboxCards,
  removeInboxMedia,
  updateInboxCards,
} from "./inbox.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

const sameId = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

const httpError = (status, message) => Object.assign(new Error(message), { status });

/** Fields that belong to the card's old Squad, lane, lifecycle, or delivery state and must not carry over. */
const STRIP_ON_MOVE = new Set([
  "id",
  "text",
  "title",
  "teamId",
  "laneId",
  "scope",
  "relatedCardId",
  "relatedReason",
  "mergedFromIds",
  "status",
  "parkedAt",
  "parkUntil",
  "evidenceWaitAt",
  "topicAgentId",
  "summaryNote",
  "source",
  "requestId",
  "cardType",
  "payload",
  "createdAt",
  "updatedAt",
  "deliveredTo",
  "deliveredLane",
  "deliveredToTitle",
  "deliveredAt",
  "handedOffAt",
  "ownerGo",
  "movedTo",
  "attachments",
]);

/** Serialize concurrent moves of the same card within this process. */
const inFlightMoves = new Map();

async function withCardMoveLock(key, fn) {
  const prev = inFlightMoves.get(key) ?? Promise.resolve();
  let release;
  const next = new Promise((r) => { release = r; });
  const chain = prev.catch(() => {}).then(() => next);
  inFlightMoves.set(key, chain);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (inFlightMoves.get(key) === chain) inFlightMoves.delete(key);
  }
}

function formatSquadCandidate(team) {
  const id = String(team?.id ?? "").trim();
  const name = String(team?.name ?? "").trim();
  return name && name.toLowerCase() !== id.toLowerCase() ? `${id} (${name})` : id;
}

function formatSquadRef(teamId, teams = [], fallbackName = "") {
  const id = String(teamId ?? "").trim();
  if (!id) return fallbackName ? `"${fallbackName}"` : '"?"';
  const team = Array.isArray(teams) ? teams.find((t) => sameId(t?.id, id)) : null;
  const name = String(team?.name || fallbackName || "").trim();
  return name && name.toLowerCase() !== id.toLowerCase() ? `"${name}" (${id})` : `"${id}"`;
}

/**
 * Resolve a target Squad by exact id (case-insensitive) or by name (case-insensitive).
 * Throws 400 naming candidates when unknown or ambiguous.
 */
export function resolveTargetSquad(query, teams = []) {
  const q = String(query ?? "").trim();
  if (!q) throw httpError(400, "target Squad is required (--to-squad <squad id or name>)");
  const list = Array.isArray(teams) ? teams.filter((t) => t && String(t.id ?? "").trim()) : [];
  const lower = q.toLowerCase();

  const idMatches = list.filter((t) => String(t.id).trim().toLowerCase() === lower);
  if (idMatches.length === 1) return idMatches[0];
  if (idMatches.length > 1) {
    throw httpError(400, `target Squad "${q}" is ambiguous; candidates: ${idMatches.map(formatSquadCandidate).join(", ")}`);
  }

  const nameMatches = list.filter((t) => String(t.name ?? "").trim().toLowerCase() === lower);
  if (nameMatches.length === 1) return nameMatches[0];
  if (nameMatches.length > 1) {
    throw httpError(400, `target Squad "${q}" is ambiguous; candidates: ${nameMatches.map(formatSquadCandidate).join(", ")}`);
  }

  const available = list.length ? list.map(formatSquadCandidate).join(", ") : "(none)";
  throw httpError(400, `unknown target Squad "${q}"; available Squads: ${available}`);
}

function makeMoveRequestId(cardId) {
  const raw = `move:${String(cardId ?? "").trim()}`;
  if (/^[A-Za-z0-9._:-]{1,80}$/.test(raw)) return raw;
  return `move:${createHash("sha256").update(raw).digest("hex").slice(0, 24)}`;
}

function allocateAttachmentDest(destDir, baseName, usedNames) {
  const lower = baseName.toLowerCase();
  if (!usedNames.has(lower)) {
    usedNames.add(lower);
    return join(destDir, baseName);
  }
  const ext = extname(baseName);
  const stem = ext ? baseName.slice(0, -ext.length) : baseName;
  for (let n = 2; ; n += 1) {
    const candidate = `${stem}-${n}${ext}`;
    const candLower = candidate.toLowerCase();
    if (!usedNames.has(candLower)) {
      usedNames.add(candLower);
      return join(destDir, candidate);
    }
  }
}

/**
 * Copy a card's inbox-media attachments into the new card's media folder without removing the originals.
 * Disambiguates same-name attachments deterministically and writes via unique temp file + atomic rename.
 * Idempotent on retry: skips files that already exist at their deterministic destination path.
 */
function copyCardAttachments(oldAttachments, newCardId, baseHome) {
  const mediaRoot = resolve(getInboxMediaDir(baseHome));
  const destDir = join(mediaRoot, newCardId);
  const pathMap = new Map();
  const srcToDest = new Map();
  const usedNames = new Set();
  const nextAttachments = [];

  for (const att of oldAttachments) {
    if (!att || typeof att !== "object") continue;
    const srcRaw = String(att.path ?? "");
    const srcResolved = srcRaw ? resolve(srcRaw) : "";
    const inMedia = srcResolved && (srcResolved.startsWith(mediaRoot + "/") || srcResolved.startsWith(mediaRoot + "\\"));
    if (inMedia) {
      let dest = srcToDest.get(srcResolved);
      if (!dest) {
        dest = allocateAttachmentDest(destDir, basename(srcResolved), usedNames);
        srcToDest.set(srcResolved, dest);
      }
      if (!existsSync(dest)) {
        if (!existsSync(srcResolved)) {
          throw httpError(500, `attachment file missing on disk: ${basename(srcResolved)}`);
        }
        mkdirSync(destDir, { recursive: true });
        const tmp = `${dest}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
        try {
          copyFileSync(srcResolved, tmp);
          renameSync(tmp, dest);
        } catch (e) {
          rmSync(tmp, { force: true });
          throw e;
        }
      }
      pathMap.set(srcRaw, dest);
      nextAttachments.push({ ...att, path: dest });
    } else {
      nextAttachments.push({ ...att });
    }
  }

  return { attachments: nextAttachments, pathMap };
}

function rewriteAttachmentPaths(text, pathMap) {
  let out = String(text ?? "");
  for (const [from, to] of pathMap.entries()) {
    if (from && to && from !== to && out.includes(from)) {
      out = out.split(from).join(to);
    }
  }
  return out;
}

function findLinkedLiveAgent(card, agents) {
  const cardId = String(card?.id ?? "").trim();
  const topicId = String(card?.topicAgentId ?? "").trim();
  if (Array.isArray(agents)) {
    if (topicId) {
      const linked = agents.find((a) => a?.id === topicId && isLiveAgent(a));
      if (linked) return linked.id;
    }
    for (const a of agents) {
      if (!isLiveAgent(a)) continue;
      const labels = a?.labels && typeof a.labels === "object" ? a.labels : {};
      if (sameId(labels["vs.inbox-card-id"], cardId) || sameId(labels.topic, cardId)) {
        return a.id;
      }
    }
    return null;
  }
  return topicId || null;
}

function assertCardMovable(card, agents, teams = []) {
  const squadRef = formatSquadRef(card.teamId, teams);
  if (card.movedTo?.cardId) {
    const destRef = card.movedTo.teamId || card.movedTo.teamName
      ? formatSquadRef(card.movedTo.teamId, teams, card.movedTo.teamName)
      : "another Squad";
    throw httpError(409, `Card ${card.id} in Squad ${squadRef} was already moved to ${card.movedTo.cardId} (${destRef}).`);
  }
  if (card.status === "archived") {
    throw httpError(409, `Card ${card.id} in Squad ${squadRef} is archived and cannot be moved.`);
  }
  if (!isOpenInboxCard(card)) {
    throw httpError(409, `Card ${card.id} in Squad ${squadRef} has status "${card.status}" and is not open.`);
  }
  if (card.deliveredAt || card.deliveredTo || isCardDelivering(card.id)) {
    throw httpError(409, `Card ${card.id} in Squad ${squadRef} is already dispatched${card.deliveredTo ? ` to ${card.deliveredTo}` : ""} and cannot be moved.`);
  }
  const liveAgentId = findLinkedLiveAgent(card, agents);
  if (liveAgentId) {
    throw httpError(409, `Card ${card.id} in Squad ${squadRef} is linked to live agent ${liveAgentId} and cannot be moved.`);
  }
}

/**
 * Authorize caller before reading card data so unauthorized agents (workers, Buddies,
 * non-Overlord leads, former Overlords) always receive 403 regardless of card existence.
 * Returns { kind, moverLabel, agents }.
 */
async function authorizePreCheck(caller, teams, ctx) {
  if (!caller || (caller.kind !== "owner" && caller.kind !== "agent")) {
    throw httpError(403, "Only the owner or the live Overlord of the card's Squad may move an idea card between Squads.");
  }

  if (caller.kind === "owner") {
    const agents = Array.isArray(ctx.agents)
      ? ctx.agents
      : ctx.backend
        ? await ctx.backend.listAgents().catch(() => null)
        : null;
    return { kind: "owner", moverLabel: "owner", agents };
  }

  // Verified agent caller: must be a live Overlord.
  if (caller.role !== "lead" || caller.overlord !== true) {
    const roleDesc = caller.role || "worker";
    throw httpError(403, `Only the owner or the live Overlord of the card's Squad may move an idea card between Squads (${caller.id} is a ${roleDesc}, not an Overlord).`);
  }

  let agents;
  if (Array.isArray(ctx.agents)) {
    agents = ctx.agents;
  } else if (ctx.backend) {
    try {
      agents = await ctx.backend.listAgents();
    } catch {
      throw httpError(503, "Could not verify live Overlord status from runner; retry.");
    }
  } else {
    throw httpError(403, "Only the owner or the live Overlord of the card's Squad may move an idea card between Squads.");
  }

  if (!isLiveOverlordWinner(agents, teams, String(caller.team ?? ""), caller.id)) {
    throw httpError(403, `Only the owner or the live Overlord of the card's Squad may move an idea card between Squads (${caller.id} is not the live Overlord of Squad ${formatSquadRef(caller.team, teams)}).`);
  }

  return { kind: "agent", moverLabel: caller.id, agents };
}

/**
 * Move an open idea card to another Squad's inbox (unassigned).
 * Two-step crash-safe order: write new card (idempotent via requestId + movedFrom),
 * copy attachments, confirm stored on disk, then archive old card with note naming new id.
 */
export async function moveInboxCard(body = {}, rootDir = REPO_ROOT, ctx = {}) {
  const baseHome = body.baseHome ?? ctx.homeDir;
  const teams = loadTeamsForInbox(rootDir);

  // 1. Pre-check caller role/live-Overlord status before touching card state.
  const auth = await authorizePreCheck(ctx.caller, teams, ctx);

  // 2. Validate inputs.
  const cardId = String(body.cardId ?? "").trim();
  if (!cardId) throw httpError(400, "cardId is required");
  const toSquadRaw = String(body.toSquad ?? "").trim();
  if (!toSquadRaw) throw httpError(400, "toSquad is required");
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  const dryRun = Boolean(body.dryRun);

  const lockKey = `${resolve(getInboxPath(baseHome))}:${cardId}`;

  return withCardMoveLock(lockKey, async () => {
    const cards = readInboxCards(baseHome, { rewriteBom: false });
    const oldCard = cards.find((c) => c?.id === cardId);
    if (!oldCard) throw httpError(404, `Card not found: ${cardId}`);
    const oldCardSnapshot = JSON.stringify(oldCard);

    // 3. Verify agent caller is the live Overlord of THIS card's Squad (not a third Squad).
    if (auth.kind === "agent") {
      if (!sameId(oldCard.teamId, ctx.caller.team) || !isLiveOverlordWinner(auth.agents, teams, String(oldCard.teamId ?? ""), ctx.caller.id)) {
        throw httpError(403, `Only the owner or the live Overlord of Squad ${formatSquadRef(oldCard.teamId, teams)} may move card ${cardId} (${ctx.caller.id} is in Squad ${formatSquadRef(ctx.caller.team, teams)}).`);
      }
    }

    // 4. Verify card eligibility (open, not archived, not already moved, not dispatched/linked).
    assertCardMovable(oldCard, auth.agents, teams);

    // 5. Resolve target Squad (exists, unique, different from current Squad).
    const targetTeam = resolveTargetSquad(toSquadRaw, teams);
    if (sameId(oldCard.teamId, targetTeam.id)) {
      throw httpError(400, `Card ${cardId} is already in Squad ${formatSquadRef(targetTeam.id, teams, targetTeam.name)}.`);
    }

    const fromTeam = teams.find((t) => sameId(t.id, oldCard.teamId));
    const fromSquad = { id: String(oldCard.teamId ?? ""), name: String(fromTeam?.name || oldCard.teamId || "") };
    const toSquad = { id: String(targetTeam.id), name: String(targetTeam.name || targetTeam.id) };

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        oldCardId: oldCard.id,
        fromSquad,
        toSquad,
        laneId: "_unassigned",
        ...(reason ? { reason } : {}),
      };
    }

    const now = new Date().toISOString();
    const movedFrom = {
      cardId: oldCard.id,
      teamId: String(oldCard.teamId ?? ""),
      ...(oldCard.laneId ? { laneId: String(oldCard.laneId) } : {}),
      movedBy: auth.moverLabel,
      movedAt: now,
      ...(reason ? { reason } : {}),
    };

    // Preserve extra structured fields (evidence, evidenceRefs, mergedTyped, telemetry, storybook, etc.).
    const extraMeta = { movedFrom };
    for (const [k, v] of Object.entries(oldCard)) {
      if (STRIP_ON_MOVE.has(k) || v === undefined) continue;
      extraMeta[k] = v;
    }

    const moveRequestId = makeMoveRequestId(oldCard.id);

    // Step 1: Write new card via addInboxCardsAsync (idempotent via requestId + findExisting).
    const addRes = await addInboxCardsAsync(
      {
        ideas: [String(oldCard.text ?? "")],
        teamId: targetTeam.id,
        laneId: "_unassigned",
        source: oldCard.source || "cli",
        requestId: moveRequestId,
        ...(oldCard.cardType ? { cardType: oldCard.cardType, payload: oldCard.payload ?? {} } : {}),
        baseHome,
      },
      rootDir,
      {
        teamId: targetTeam.id,
        laneId: "_unassigned",
        preserveText: true,
        exactTitle: oldCard.title || undefined,
        cardScope: oldCard.scope || undefined,
        createdAt: oldCard.createdAt || undefined,
        mergedFromIds: Array.isArray(oldCard.mergedFromIds) ? oldCard.mergedFromIds : [],
        skipRelated: true,
        allowReservedRequestId: true,
        findExisting: (working) => working.find((c) => c?.movedFrom?.cardId === oldCard.id),
        meta: extraMeta,
      },
    );

    const reusedExisting = Boolean(addRes.existing || addRes.replayed);
    const newCard = addRes.existing ?? addRes.added?.[0];
    if (!newCard?.id) throw httpError(500, `Failed to store moved card in target Squad ${formatSquadRef(targetTeam.id, teams, targetTeam.name)}.`);
    if (!sameId(newCard.teamId, targetTeam.id)) {
      throw httpError(409, `Card ${oldCard.id} already has a pending move (${newCard.id}) to Squad ${formatSquadRef(newCard.teamId, teams)}, not ${formatSquadRef(targetTeam.id, teams, targetTeam.name)}.`);
    }

    // Step 1b: Copy attachments to inbox-media/<newCardId>/ and rewrite paths on the new card.
    const oldAttachments = Array.isArray(oldCard.attachments) ? oldCard.attachments : [];
    let expectedAttPaths = [];
    if (oldAttachments.length) {
      const { attachments, pathMap } = copyCardAttachments(oldAttachments, newCard.id, baseHome);
      expectedAttPaths = attachments.map((a) => a.path).filter(Boolean);
      await updateInboxCards(baseHome, (working) => {
        const target = working.find((c) => c?.id === newCard.id);
        if (!target) throw httpError(500, `Moved card ${newCard.id} in Squad ${formatSquadRef(targetTeam.id, teams, targetTeam.name)} vanished before attachments were linked.`);
        target.attachments = attachments;
        target.text = rewriteAttachmentPaths(target.text, pathMap);
        return working;
      });
    }

    // Step 1c: Confirm the new card (and copied attachments) are stored on disk before archiving the old card.
    const confirmed = readInboxCards(baseHome, { rewriteBom: false }).find(
      (c) => c?.id === newCard.id && sameId(c.teamId, targetTeam.id) && c.movedFrom?.cardId === oldCard.id,
    );
    if (!confirmed) {
      throw httpError(500, `Move aborted: could not confirm stored card ${newCard.id} in Squad ${formatSquadRef(targetTeam.id, teams, targetTeam.name)}; original card ${oldCard.id} was left untouched.`);
    }
    for (const p of expectedAttPaths) {
      if (!existsSync(p)) {
        throw httpError(500, `Move aborted: copied attachment missing on disk for Squad ${formatSquadRef(targetTeam.id, teams, targetTeam.name)}; original card ${oldCard.id} was left untouched.`);
      }
    }

    // Optional test seam to simulate a failure or concurrent edit between step 1 and step 2.
    if (typeof ctx.afterCreate === "function") {
      await ctx.afterCreate({ oldCard, newCard: confirmed });
    }

    // Step 2: Recheck eligibility & unchanged snapshot + archive the old card in one locked change.
    const summaryNote = `Moved to Squad "${toSquad.name}" (${toSquad.id}) as ${newCard.id}${reason ? `: ${reason}` : ""}`;
    const movedTo = {
      cardId: newCard.id,
      teamId: toSquad.id,
      teamName: toSquad.name,
      movedBy: auth.moverLabel,
      movedAt: now,
      ...(reason ? { reason } : {}),
    };
    let conflictError = null;
    await updateInboxCards(baseHome, (working) => {
      const liveOld = working.find((c) => c?.id === oldCard.id);
      if (!liveOld) {
        conflictError = httpError(404, `Card ${oldCard.id} in Squad ${formatSquadRef(oldCard.teamId, teams)} vanished while the move was in progress.`);
      } else {
        try {
          assertCardMovable(liveOld, auth.agents, teams);
        } catch (e) {
          conflictError = e;
        }
        if (!conflictError && JSON.stringify(liveOld) !== oldCardSnapshot) {
          conflictError = httpError(409, `Card ${oldCard.id} in Squad ${formatSquadRef(oldCard.teamId, teams)} was modified while the move was in progress; retry.`);
        }
      }
      if (conflictError) {
        if (!reusedExisting) {
          const newIdx = working.findIndex((c) => c?.id === newCard.id);
          if (newIdx >= 0) working.splice(newIdx, 1);
        }
        return working;
      }
      liveOld.status = "archived";
      delete liveOld.parkedAt;
      delete liveOld.evidenceWaitAt;
      liveOld.summaryNote = summaryNote;
      liveOld.movedTo = movedTo;
      liveOld.updatedAt = now;
      return working;
    });
    if (conflictError) {
      if (!reusedExisting) removeInboxMedia(newCard.id, baseHome);
      throw conflictError;
    }
    removeInboxMedia(oldCard.id, baseHome);

    // Return only the new id and Squad name — no other cards or target Squad state.
    return {
      ok: true,
      dryRun: false,
      oldCardId: oldCard.id,
      newCardId: newCard.id,
      toSquad,
    };
  });
}

/** HTTP handler for POST /__vibesquad/inbox/move. */
export async function handleInboxMove(req, res, ctx) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    const c = ctx.caller;
    if (!c || (c.kind !== "owner" && c.kind !== "agent")) {
      throw httpError(403, "Only the owner or the live Overlord of the card's Squad may move an idea card between Squads.");
    }
    if (c.kind === "agent" && (c.role !== "lead" || c.overlord !== true)) {
      throw httpError(403, `Only the owner or the live Overlord of the card's Squad may move an idea card between Squads (${c.id} is a ${c.role || "worker"}, not an Overlord).`);
    }
    const body = await ctx.readBody(req);
    const result = await moveInboxCard(
      {
        cardId: body?.cardId,
        toSquad: body?.toSquad,
        reason: body?.reason,
        dryRun: body?.dryRun,
      },
      ctx.rootDir,
      {
        caller: ctx.caller,
        backend: ctx.backend,
        homeDir: ctx.homeDir,
      },
    );
    return ctx.sendJson(res, 200, result);
  } catch (e) {
    if (ctx.sendServerFsError?.(res, e, "inbox move")) return;
    const status = [400, 403, 404, 409, 413, 500, 503].includes(e?.status)
      ? e.status
      : e instanceof SyntaxError
        ? 400
        : 500;
    return ctx.sendJson(res, status, { ok: false, error: String(e?.message ?? e) });
  }
}
