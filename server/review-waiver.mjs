// Only an owner request can mint a grant. Never replay the audit log, a
// Decision Desk answer, a disk file or a spawn label as authorization.
import { randomUUID } from "node:crypto";
import { canonicalFamily } from "./provider-registry.mjs";

export const REVIEW_WAIVER_TTL_MS = 7 * 24 * 60 * 60_000;
const token = x => typeof x === "string" && /^[\w.-]+$/.test(x) && x !== "." && x !== "..";
const oid = x => typeof x === "string" && /^[0-9a-f]{40,64}$/.test(x);
const branchName = x => typeof x === "string" && /^[\w][\w./-]*$/.test(x) &&
  !x.startsWith("origin/") && !x.includes("..") && !x.includes("//") && !x.endsWith("/");
// Lane slots have neither a branch nor a promise. Open and listed promises share one slot.
// idea-2909: writer-history waivers live in their own per-branch slot and never overlap independence waivers.
export const reviewWaiverSlot = ({ team, lane, branch, promiseRef, kind }) =>
  kind === "writer-history"
    ? JSON.stringify([team, lane, "writer-history", branch])
    : JSON.stringify([team, lane, promiseRef ?? branch]);
const ownerHooks = new Map([["GET", "listReviewWaivers"], ["POST", "grantReviewWaiver"], ["DELETE", "revokeReviewWaivers"]]);
function refuse(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

// The runner route and Decide both use this owner-checked hook API.
export async function ownerReviewWaiver(method, { caller, backend, readInput }) {
  if (caller?.kind !== "owner") refuse("Owner only", 403);
  const hook = ownerHooks.get(method);
  if (!hook) refuse("Method not allowed", 405);
  const host = await backend.hookHost();
  if (!host?.[hook]) refuse("Review hooks unavailable", 503);
  if (method === "GET") return { grants: host[hook](caller) };
  return host[hook](caller, await readInput());
}

export function reviewWaiverDecision(input) {
  const { team, lane, branch, promiseRef, reason } = input ?? {};
  if (!token(team) || !token(lane)) refuse("Unknown team or lane");
  const isHistory = input?.kind === "writer-history" || input?.commits !== undefined || input?.commit !== undefined;
  if (isHistory) {
    if (input?.kind !== undefined && input.kind !== "writer-history") refuse("Unknown waiver kind");
    if (promiseRef !== undefined) refuse("Writer-history waiver does not accept promiseRef");
    if (input?.scope !== undefined && input.scope !== "branch") refuse("Writer-history waiver requires branch scope");
    if (branch !== undefined && input.branches !== undefined) refuse("Ambiguous branch list");
    const names = branch === undefined ? input.branches : [branch];
    if (!Array.isArray(names) || names.length !== 1 || !branchName(names[0])) refuse("Name exactly one branch");
    const b = names[0];
    if (input.commit !== undefined && input.commits !== undefined) refuse("Ambiguous commit list");
    const rawCommits = input.commit === undefined ? input.commits : [input.commit];
    if (!Array.isArray(rawCommits) || !rawCommits.length || rawCommits.length > 20 ||
        !rawCommits.every(oid) || new Set(rawCommits).size !== rawCommits.length)
      refuse("Name 1 to 20 distinct full commit OIDs");
    const commits = Object.freeze([...rawCommits]);
    if (input.writer !== undefined && input.writers !== undefined) refuse("Ambiguous writer list");
    const rawWriters = input.writer === undefined ? input.writers : [input.writer];
    if (!Array.isArray(rawWriters) || !rawWriters.length || rawWriters.length > 10)
      refuse("Name 1 to 10 known writer families");
    const parsed = [];
    for (const w of rawWriters) {
      const fam = typeof w === "string" ? canonicalFamily(w.trim().toLowerCase()) : "";
      if (!fam) refuse("Unknown writer family");
      if (!parsed.includes(fam)) parsed.push(fam);
    }
    const writers = Object.freeze(parsed);
    const { expiresInMs = REVIEW_WAIVER_TTL_MS, maxUses = 1 } = input;
    if (!Number.isSafeInteger(expiresInMs) || expiresInMs < 3_600_000 || expiresInMs > REVIEW_WAIVER_TTL_MS)
      refuse("expiresInMs must be between 1 hour and 7 days");
    if (!Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 10) refuse("maxUses must be an integer from 1 to 10");
    if (typeof reason !== "string" || !reason.trim() || /[\r\n]/.test(reason)) refuse("Give a single-line reason");
    const shortCommits = commits.map(c => c.slice(0, 12)).join(",");
    const target = `branch=${b} commits=${shortCommits} writers=${writers.join("+")}`;
    const text = `review-history-waiver owner=owner ${target} reason=${reason.trim()}`;
    if (text.length > 240) refuse("Waiver decision exceeds 240 characters");
    return {
      text,
      scope: {
        team, lane, kind: "writer-history", scope: "branch", branch: b, commits, writers,
        expiresInMs, maxUses, target, reason: reason.trim(),
      },
    };
  }
  if (input?.kind !== undefined && input.kind !== "independence") refuse("Unknown waiver kind");
  if (branch !== undefined && input.branches !== undefined) refuse("Ambiguous branch list");
  const names = branch === undefined ? input.branches : [branch];
  const { scope: kind = promiseRef === undefined ? "branch" : "promise" } = input;
  if (!["branch", "lane", "promise"].includes(kind)) refuse("Unknown waiver scope");
  if (kind === "promise") {
    if (typeof promiseRef !== "string" || !/^proposal:[\w.-]+$/.test(promiseRef)) refuse("Give a promiseRef (proposal:<id>)");
  } else if (promiseRef !== undefined) refuse("Unexpected promiseRef");
  if (kind === "lane" && names !== undefined) refuse("Lane scope cannot name branches");
  // Require an explicit scope to broaden beyond an owner-supplied list.
  if (names !== undefined || kind === "branch" || input.scope === undefined) {
    if (!Array.isArray(names) || !names.length || !names.every(branchName) || new Set(names).size !== names.length)
      refuse("Name one or more distinct branches");
    if (kind === "branch" && names.length !== 1) refuse("Multiple branches require a promiseRef (proposal:<id>)");
  }
  const { expiresInMs = REVIEW_WAIVER_TTL_MS, maxUses = kind === "branch" ? 1 : 3 } = input;
  if (!Number.isSafeInteger(expiresInMs) || expiresInMs < 3_600_000 || expiresInMs > REVIEW_WAIVER_TTL_MS)
    refuse("expiresInMs must be between 1 hour and 7 days");
  if (!Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 10) refuse("maxUses must be an integer from 1 to 10");
  const branches = names && Object.freeze([...names]);
  const target = kind === "lane" ? `lane=${lane}` : kind === "branch" ? `branch=${branch ?? branches[0]}`
    : `promise=${promiseRef}` + (branches ? ` branches=${branches.join(",")}` : "");
  if (typeof reason !== "string" || !reason.trim() || /[\r\n]/.test(reason)) refuse("Give a single-line reason");
  const text = `review-waiver mode=waived owner=owner ${target} reason=${reason.trim()}`;
  if (text.length > 240) refuse("Waiver decision exceeds 240 characters");
  return { text, scope: { team, lane, scope: kind, expiresInMs, maxUses, target, reason: reason.trim(),
    ...(branches && { branches }), ...(promiseRef && { promiseRef }), ...(kind === "branch" && { branch: branches[0] }) } };
}

const uuid = x => typeof x === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);

// For a standing scope every contributing writer must be covered. Neither
// the checkout name nor the Review request can supply missing writer labels.
function covers(grant, { branch, team, lane, promiseRef, writerLabels, kind, commits }) {
  if (grant.kind === "writer-history") {
    if (kind !== "writer-history") return false;
    if (!branchName(branch) || branch !== grant.branch || team !== grant.team || lane !== grant.lane) return false;
    if (!Array.isArray(grant.writers) || !grant.writers.length) return false;
    if (!Array.isArray(commits) || !commits.length || !commits.every(oid)) return false;
    return commits.every(c => grant.commits.includes(c));
  }
  if (kind === "writer-history") return false;
  if (!branchName(branch) || (team !== undefined && team !== grant.team) || (lane !== undefined && lane !== grant.lane)) return false;
  if (writerLabels?.some(labels => labels?.team && labels.team !== grant.team)) return false;
  if (grant.branches) return grant.branches.includes(branch) && (!grant.promiseRef || promiseRef === grant.promiseRef);
  if (team !== grant.team || lane !== grant.lane || !writerLabels?.length) return false;
  if (grant.promiseRef && promiseRef !== undefined && promiseRef !== grant.promiseRef) return false;
  return writerLabels.every(labels => labels?.team === team && labels.lane === lane &&
    (!grant.promiseRef || labels["vs.promise-ref"] === grant.promiseRef));
}

// Memory-only store (idea-2826): waivers are admitted only through the
// authenticated owner route on this server process, never loaded from disk.
export function createReviewWaivers({ laneExists, appendLog, now = Date.now }) {
  let pending = new Map();
  let closed = false;
  // Only objects actually issued by this host can reserve.
  const issuedHere = new WeakSet();
  function pruneExpired() {
    if (![...pending.values()].some(row => now() >= row.expires)) return;
    update(() => {});
  }
  function update(change) {
    // Keep expiry cleanup independent of a denied reserve or revoke. Never
    // publish a failed mutation.
    const fresh = new Map(pending);
    const expired = [];
    for (const [slot, row] of fresh) if (now() >= row.expires) {
      fresh.delete(slot);
      expired.push([row.team, decision(row, "expired")]);
    }
    const publish = (records, rows) => {
      pending = records;
      for (const [team, row] of rows) appendLog(team, row);
    };
    const next = new Map(fresh);
    const rows = [];
    let result;
    try {
      result = change(next, (team, row) => rows.push([team, row]));
    } catch (error) {
      if (expired.length) publish(fresh, expired);
      throw error;
    }
    publish(next, [...expired, ...rows]);
    return result;
  }
  function decision(grant, event, detail = "", refs = []) {
    const prefix = grant.kind === "writer-history" ? "review-history-waiver" : "review-waiver";
    return { agent: "plugin", lane: grant.lane, type: "decision", refs: [grant.id, ...refs],
      text: `${prefix} ${event} id=${grant.id}${detail}` };
  }

  function current(scope) {
    const grant = pending.get(reviewWaiverSlot(scope));
    const time = now();
    return grant && time >= grant.issued && time < grant.expires ? grant : null;
  }
  function active(scope) {
    if (closed) return null;
    pruneExpired();
    if (scope?.kind === "writer-history") {
      const grant = current({ team: scope.team, lane: scope.lane, branch: scope.branch, kind: "writer-history" });
      if (grant?.usesLeft && covers(grant, scope)) {
        issuedHere.add(grant);
        return grant;
      }
      return null;
    }
    const { team, lane, writerLabels } = scope;
    const ref = scope.promiseRef ?? writerLabels?.[0]?.["vs.promise-ref"];
    const candidates = [];
    if (writerLabels && scope.promiseRef) candidates.push(current({ team, lane, branch: scope.branch }));
    candidates.push(current(scope));
    if (ref && !scope.promiseRef) candidates.push(current({ team, lane, promiseRef: ref }));
    if (writerLabels) candidates.push(current({ team, lane }));
    for (const grant of candidates) {
      if (grant?.usesLeft && covers(grant, scope)) {
        issuedHere.add(grant);
        return grant;
      }
    }
    return null;
  }
  function hasPending() {
    if (closed) return false;
    pruneExpired();
    return [...pending.values()].some(row => row.usesLeft && current(row));
  }
  function list(caller) {
    if (caller?.kind !== "owner") refuse("Owner only", 403);
    if (closed) refuse("Review hooks unavailable", 503);
    pruneExpired();
    return [...pending.values()].filter(row => current(row)).map(({ revision, reservations, reserved, ...grant }) =>
      ({ ...grant, status: reserved ? "reserved" : "pending" }));
  }
  function grant(caller, input) {
    if (caller?.kind !== "owner") refuse("Only the owner can waive reviewer independence", 403);
    const { scope, text } = reviewWaiverDecision(input);
    return update((next, audit) => {
      const { team, lane } = scope;
      if (closed || !laneExists(team, lane)) refuse("Unknown team or lane");
      if (next.has(reviewWaiverSlot(scope))) refuse("This chain already has a pending waiver", 409);
      const issued = now();
      const waiver = Object.freeze({ ...scope, issued, expires: issued + scope.expiresInMs, id: randomUUID(),
        revision: randomUUID(), usesLeft: scope.maxUses, reservations: Object.freeze([]), reserved: false });
      issuedHere.add(waiver);
      const grantRefs = waiver.kind === "writer-history" ? [waiver.id, ...waiver.commits] : [waiver.id];
      audit(team, { agent: "owner", lane, type: "decision", text, refs: grantRefs });
      next.set(reviewWaiverSlot(waiver), waiver);
      return waiver;
    });
  }

  function revoke(caller, input) {
    if (caller?.kind !== "owner") refuse("Owner only", 403);
    const { id, all, lane } = input ?? {};
    const fields = Object.keys(input ?? {});
    const single = uuid(id) && fields.length === 1 && fields[0] === "id";
    const bulk = all === true && fields.every(k => k === "all" || k === "lane") &&
      (!fields.includes("lane") || token(lane));
    if (!single && !bulk) refuse("Specify a grant id or all with an optional lane");
    return update((next, audit) => {
      if (closed) refuse("Review hooks unavailable", 503);
      const revoked = [];
      for (const [slot, row] of next) {
        if (single ? row.id !== id : lane !== undefined && row.lane !== lane) continue;
        next.delete(slot);
        revoked.push(row.id);
        const prefix = row.kind === "writer-history" ? "review-history-waiver" : "review-waiver";
        audit(row.team, {
          agent: "owner", lane: row.lane, type: "decision", refs: [row.id],
          text: `${prefix} revoked status=${row.reserved ? "reserved" : "pending"} ${row.target}`,
        });
      }
      if (single && !revoked.length) refuse("Unknown or expired review waiver", 404);
      return { revoked };
    });
  }

  function reserve(waiver, request) {
    return update((next, audit) => {
      const { branch, base, tip, family } = request;
      const live = waiver && current(waiver);
      if (closed || !issuedHere.has(waiver) || !live?.usesLeft || live.id !== waiver.id || live.revision !== waiver.revision)
        refuse("Expired, unknown or already used review waiver", 403);
      if (!covers(live, request)) refuse("Wrong review chain", 403);
      const prefix = waiver.kind === "writer-history" ? "review-history-waiver" : "review-waiver";
      const metric = (event, reviewerId = "") => waiver.kind === "writer-history"
        ? {
            agent: "plugin", lane: waiver.lane, type: "metric",
            text: `${prefix} ${event} branch=${branch}`.slice(0, 240),
            refs: [waiver.id, base, tip, branch, reviewerId, (waiver.writers ?? []).join("+"), ...(request.commits ?? [])],
          }
        : {
            agent: "plugin", lane: waiver.lane, type: "metric",
            text: `review-waiver ${event} mode=waived family=${family} branch=${branch}`.slice(0, 240),
            refs: [waiver.id, base, tip, waiver.target, reviewerId, branch],
          };
      const slot = reviewWaiverSlot(waiver);
      const reservation = randomUUID();
      const usesLeft = live.usesLeft - 1;
      const reservations = Object.freeze([...live.reservations, reservation]);
      next.set(slot, Object.freeze({ ...live, usesLeft, reservations, reserved: true }));
      audit(waiver.team, metric("reserved"));
      const refs = waiver.kind === "writer-history"
        ? [branch, base, tip, ...(request.commits ?? [])]
        : [branch, base, tip, family];
      const detail = waiver.kind === "writer-history"
        ? ` left=${usesLeft} ${base}..${tip} branch=`
        : ` family=${family} left=${usesLeft} ${base}..${tip} branch=`;
      const used = decision(waiver, "used", detail + branch, refs);
      if (used.text.length > 240) {
        const short = waiver.kind === "writer-history"
          ? ` left=${usesLeft} ${base.slice(0, 12)}..${tip.slice(0, 12)} branch=`
          : ` family=${family} left=${usesLeft} ${base.slice(0, 12)}..${tip.slice(0, 12)} branch=`;
        used.text = decision(waiver, "used", short + branch).text;
        if (used.text.length > 240) used.text = used.text.slice(0, 239) + "…";
      }
      audit(waiver.team, used);
      if (!usesLeft) audit(waiver.team, decision(waiver, "exhausted"));
      // Keep uncertain dispatches charged while this process runs. Only a confirmed
      // abort can release its own reservation. Never revive a replaced grant.
      let settled = false;
      return (reviewerId = "") => {
        // A failed write after runner acceptance must never be retried as an abort.
        if (settled) return;
        settled = true;
        return update((records, audit) => {
          const row = records.get(slot);
          if (row?.id !== waiver.id || !row.reservations.includes(reservation)) return;
          const remaining = Object.freeze(row.reservations.filter(id => id !== reservation));
          const balance = row.usesLeft + (reviewerId ? 0 : 1);
          if (!remaining.length && !balance) records.delete(slot);
          else records.set(slot, Object.freeze({ ...row, usesLeft: balance, reserved: !!remaining.length,
            reservations: remaining, revision: reviewerId ? row.revision : randomUUID() }));
          audit(waiver.team, metric(reviewerId ? "used" : "released", reviewerId));
        });
      };
    });
  }
  return { grant, list, revoke, active, reserve, hasPending, dispose: () => { closed = true; } };
}

// A spent grant authorizes only the resulting protected Review stamp. The
// verdict can be rechecked after a restart, without reviving the grant.
export function waiverAudited(rows, { id, reviewerId, review, family, branch, labels, team, lane }) {
  if (!id || !reviewerId || labels.team !== team || labels.lane !== lane || branch.replace(/^origin\//, "") !== review.branch) return false;
  const records = rows.filter(r => r?.lane === lane && (r.team === undefined || r.team === team) && r.refs?.[0] === id);
  const metric = `review-waiver used mode=waived family=${family} branch=${review.branch}`;
  const used = records.find(r => r.type === "metric" && r.agent === "plugin" && r.refs[1] === review.base && r.refs[2] === review.tip && r.refs[4] === reviewerId &&
    r.text === metric.slice(0, 240) && (r.refs[5] === review.branch || (r.refs.length === 5 && metric.length <= 240)));
  if (!used) return false;
  const target = used.refs[3];
  const covered = /^promise=proposal:[\w.-]+ branches=([\w./,-]+)$/.exec(target)?.[1].split(",");
  const standing = target === "lane=" + lane || /^promise=proposal:[\w.-]+$/.test(target);
  if (!standing && target !== "branch=" + review.branch && !covered?.includes(review.branch)) return false;
  return records.some(r => r.type === "decision" && r.agent === "owner" &&
    r.text?.startsWith(`review-waiver mode=waived owner=owner ${target} reason=`));
}

export function formatHistoryWaiverStamp({ id, commits, writers = [], branch, tip }) {
  if (!Array.isArray(writers) || !writers.length || writers.some(w => !canonicalFamily(w))) {
    throw new Error("Writer-history waiver requires at least one known writer family");
  }
  return `id=${id} commits=${commits.join(",")} writers=${writers.join("+")} branch=${branch} tip=${tip}`;
}

export function parseHistoryWaiverStamp(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const m = /^id=([0-9a-f-]+) commits=([0-9a-f,]+) writers=([a-z0-9+_-]+) branch=([^\s]+) tip=([0-9a-f]{40,64})$/.exec(raw.trim());
  if (!m) return null;
  const [, id, commitsRaw, writersRaw, branch, tip] = m;
  if (!uuid(id) || !branchName(branch)) return null;
  const commits = commitsRaw.split(",");
  if (!commits.length || commits.length > 20 || !commits.every(oid) || new Set(commits).size !== commits.length) return null;
  if (writersRaw === "none") return null;
  const writers = writersRaw.split("+");
  if (!writers.length || writers.some(w => !canonicalFamily(w))) return null;
  return { id, commits, writers, branch, tip };
}

// idea-2909: verify that a spent owner writer-history waiver matches the
// audited owner decision and server consumption metric for this review tip.
// Preserves Tier A security review independence (never waives reviewer family).
export function historyWaiverAudited(rows, { id, reviewerId, review, branch, labels, team, lane, commits, writers = [] }) {
  if (!id || !reviewerId || labels?.team !== team || labels?.lane !== lane ||
      branch.replace(/^origin\//, "") !== review.branch || !Array.isArray(commits) || !commits.length || !commits.every(oid) ||
      !Array.isArray(writers) || !writers.length || writers.some(w => !canonicalFamily(w))) {
    return false;
  }
  const writersKey = writers.join("+");
  const records = rows.filter(r => r?.lane === lane && (r.team === undefined || r.team === team) && r.refs?.[0] === id);
  const metric = `review-history-waiver used branch=${review.branch}`.slice(0, 240);
  const used = records.find(r =>
    r.type === "metric" && r.agent === "plugin" &&
    r.refs[1] === review.base && r.refs[2] === review.tip &&
    r.refs[3] === review.branch && r.refs[4] === reviewerId &&
    r.refs[5] === writersKey && r.text === metric &&
    commits.every(c => r.refs.slice(6).includes(c)));
  if (!used) return false;
  return records.some(r => {
    if (r.type !== "decision" || r.agent !== "owner") return false;
    if (!r.text?.startsWith(`review-history-waiver owner=owner branch=${review.branch} commits=`)) return false;
    if (!r.text.includes(` writers=${writersKey} reason=`)) return false;
    return commits.every(c => r.refs.slice(1).includes(c));
  });
}
