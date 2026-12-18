// Only an owner request can mint a grant. Never replay the audit log, a
// Decision Desk answer or a spawn label as authorization.
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { withFileLock } from "./file-lock.mjs";

export const REVIEW_WAIVER_TTL_MS = 7 * 24 * 60 * 60_000;
const token = x => typeof x === "string" && /^[\w.-]+$/.test(x) && x !== "." && x !== "..";
const branchName = x => typeof x === "string" && /^[\w][\w./-]*$/.test(x) &&
  !x.startsWith("origin/") && !x.includes("..") && !x.includes("//") && !x.endsWith("/");
// One slot per promise across all branches named by the owner.
export const reviewWaiverSlot = ({ team, lane, branch, promiseRef }) => JSON.stringify([team, lane, promiseRef ?? branch]);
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
  if (branch !== undefined && input.branches !== undefined) refuse("Ambiguous branch list");
  const names = branch === undefined ? input.branches : [branch];
  if (!Array.isArray(names) || !names.length || !names.every(branchName) || new Set(names).size !== names.length)
    refuse("Name one or more distinct branches");
  if (promiseRef === undefined ? names.length !== 1 : typeof promiseRef !== "string" || !/^proposal:[\w.-]+$/.test(promiseRef))
    refuse("Multiple branches require a promiseRef (proposal:<id>)");
  const branches = Object.freeze([...names]);
  const target = promiseRef ? `promise=${promiseRef} branches=${branches.join(",")}` : "branch=" + branches[0];
  if (typeof reason !== "string" || !reason.trim() || /[\r\n]/.test(reason)) refuse("Give a single-line reason");
  const text = `review-waiver mode=waived owner=owner ${target} reason=${reason.trim()}`;
  if (text.length > 240) refuse("Waiver decision exceeds 240 characters");
  return { text, scope: { team, lane, branches, ...(promiseRef ? { promiseRef } : { branch: branches[0] }), target, reason: reason.trim() } };
}

const uuid = x => typeof x === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
function decode(raw) {
  const doc = JSON.parse(raw);
  if (doc?.version !== 1 || !Array.isArray(doc.grants)) throw new Error("invalid store format");
  const result = new Map();
  const ids = new Set();
  for (const row of doc.grants) {
    const { team, lane, branches, promiseRef, reason, issued, expires, id, revision, reserved } = row;
    const { scope } = reviewWaiverDecision({ team, lane, branches, promiseRef, reason });
    if (!uuid(id) || !uuid(revision) || !Number.isSafeInteger(issued) || issued < 0 ||
        !Number.isSafeInteger(expires) || expires !== issued + REVIEW_WAIVER_TTL_MS || typeof reserved !== "boolean" ||
        !isDeepStrictEqual(row, { ...scope, issued, expires, id, revision, reserved }) ||
        result.has(reviewWaiverSlot(scope)) || ids.has(id)) throw new Error("invalid or duplicate grant");
    ids.add(id);
    result.set(reviewWaiverSlot(scope), Object.freeze({ ...scope, issued, expires, id, revision, reserved }));
  }
  return result;
}

function save(file, grants, lock) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, grants: [...grants.values()] }), { flag: "wx", mode: 0o600, flush: true });
    lock.assertOwned();
    renameSync(tmp, file); // Never fall back to truncating the authoritative file.
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function createReviewWaivers({ laneExists, appendLog, now = Date.now, file = "", log = console.warn }) {
  let pending = new Map();
  let closed = false;
  function read() {
    if (!file) return pending;
    let raw;
    try { raw = readFileSync(file, "utf8"); }
    catch (err) {
      if (err.code === "ENOENT") return new Map();
      throw err;
    }
    const records = decode(raw);
    for (const [slot, row] of records) {
      // Preserve lookup identity across unrelated writes. A release changes
      // revision even when this host never observed the intervening reserve.
      const old = pending.get(slot);
      if (isDeepStrictEqual(old, row)) records.set(slot, old);
    }
    return records;
  }
  function refresh(strict = false) {
    try { pending = read(); }
    catch (err) {
      pending = new Map();
      log(`review-waiver store unreadable, denying grants: ${err.message}`);
      if (strict) refuse("Review waiver store unavailable", 503);
    }
  }
  // The server and other hook hosts can overlap. Re-read *inside* the
  // cross-process lock, then check identity and commit without yielding.
  function update(change) {
    const run = lock => {
      refresh(true);
      const next = new Map(pending);
      for (const [slot, row] of next) if (now() >= row.expires) next.delete(slot);
      // Keep the audit in lock order, but never attest a failed write.
      const rows = [];
      const result = change(next, (team, row) => rows.push([team, row]));
      if (file) save(file, next, lock);
      pending = next;
      for (const [team, row] of rows) appendLog(team, row);
      return result;
    };
    return file ? withFileLock(file, run, { staleMs: Infinity, checkProcessStart: true }) : run();
  }
  refresh();
  for (const row of pending.values()) {
    if (row.reserved && now() < row.expires)
      log(`review-waiver ${row.id} still reserved on load. If dispatch was interrupted, owner can run vs review-waiver revoke ${row.id} before re-granting`);
  }
  if (file && [...pending.values()].some(row => now() >= row.expires))
    void update(() => {}).catch(err => log(`review-waiver expiry cleanup failed: ${err.message}`));

  function current(scope) {
    const grant = pending.get(reviewWaiverSlot(scope));
    const time = now();
    return grant && time >= grant.issued && time < grant.expires ? grant : null;
  }
  function active(scope) {
    if (closed) return null;
    refresh();
    const grant = current(scope);
    return grant && !grant.reserved && grant.promiseRef === scope.promiseRef && grant.branches.includes(scope.branch) ? grant : null;
  }
  function hasPending() {
    if (closed) return false;
    refresh();
    return [...pending.values()].some(row => !row.reserved && current(row));
  }
  function list(caller) {
    if (caller?.kind !== "owner") refuse("Owner only", 403);
    if (closed) refuse("Review hooks unavailable", 503);
    refresh(true);
    return [...pending.values()].filter(row => current(row)).map(({ revision, reserved, ...grant }) =>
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
      const waiver = Object.freeze({ ...scope, issued, expires: issued + REVIEW_WAIVER_TTL_MS, id: randomUUID(), revision: randomUUID(), reserved: false });
      audit(team, { agent: "owner", lane, type: "decision", text, refs: [waiver.id] });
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
        audit(row.team, {
          agent: "owner", lane: row.lane, type: "decision", refs: [row.id],
          text: `review-waiver revoked status=${row.reserved ? "reserved" : "pending"} ${row.target}`,
        });
      }
      if (single && !revoked.length) refuse("Unknown or expired review waiver", 404);
      return { revoked };
    });
  }

  function reserve(waiver, { branch, base, tip, family, promiseRef }) {
    return update((next, audit) => {
      if (closed || !waiver || waiver.reserved || current(waiver) !== waiver) refuse("Expired, unknown or already used review waiver", 403);
      if (!waiver.branches.includes(branch) || (waiver.promiseRef && promiseRef !== waiver.promiseRef))
        refuse("Wrong review chain", 403);
      const metric = (event, reviewerId = "") => ({
        agent: "plugin", lane: waiver.lane, type: "metric",
        text: `review-waiver ${event} mode=waived family=${family} branch=${branch}`,
        refs: [waiver.id, base, tip, waiver.target, reviewerId],
      });
      const slot = reviewWaiverSlot(waiver);
      const reservation = Object.freeze({ ...waiver, reserved: true, revision: randomUUID() });
      audit(waiver.team, metric("reserved"));
      next.set(slot, reservation);
      // A crash can follow runner acceptance but precede the response. Keep
      // that reservation blocked until expiry or owner revocation. Only the original
      // dispatch may settle it, even after its hook host has been disposed.
      let settled = false;
      return (reviewerId = "") => {
        if (settled) return;
        settled = true;
        return update((records, audit) => {
          if (records.get(slot)?.revision !== reservation.revision) return;
          if (reviewerId) records.delete(slot);
          else records.set(slot, Object.freeze({ ...waiver, revision: randomUUID() }));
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
  const records = rows.filter(r => r?.lane === lane && r.refs?.[0] === id);
  const used = records.find(r => r.type === "metric" && r.agent === "plugin" && r.refs[1] === review.base && r.refs[2] === review.tip && r.refs[4] === reviewerId &&
    r.text === `review-waiver used mode=waived family=${family} branch=${review.branch}`);
  if (!used) return false;
  const target = used.refs[3];
  const covered = /^promise=proposal:[\w.-]+ branches=([\w./,-]+)$/.exec(target)?.[1].split(",");
  if (target !== "branch=" + review.branch && !covered?.includes(review.branch)) return false;
  return records.some(r => r.type === "decision" && r.agent === "owner" &&
    r.text?.startsWith(`review-waiver mode=waived owner=owner ${target} reason=`));
}
