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
// Lane slots have neither a branch nor a promise. Open and listed promises share one slot.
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
function decode(raw) {
  const doc = JSON.parse(raw);
  if (![1, 2].includes(doc?.version) || !Array.isArray(doc.grants)) throw new Error("invalid store format");
  const legacy = doc.version === 1;
  const result = new Map();
  const ids = new Set();
  for (const row of doc.grants) {
    const { team, lane, branches, promiseRef, reason, issued, expires, id, revision, reserved } = row;
    const { scope } = reviewWaiverDecision({ team, lane, branches, promiseRef, reason,
      scope: legacy ? undefined : row.scope, expiresInMs: legacy ? REVIEW_WAIVER_TTL_MS : row.expiresInMs, maxUses: legacy ? 1 : row.maxUses });
    const usesLeft = legacy ? (reserved ? 0 : 1) : row.usesLeft;
    const reservations = legacy ? (reserved ? [revision] : []) : row.reservations;
    const grant = { ...scope, issued, expires, id, revision, reserved, usesLeft, reservations };
    const expected = { ...grant };
    if (legacy) {
      for (const key of ["scope", "expiresInMs", "maxUses", "usesLeft", "reservations"]) delete expected[key];
    }
    if (!uuid(id) || !uuid(revision) || !Number.isSafeInteger(issued) || issued < 0 ||
        !Number.isSafeInteger(expires) || expires !== issued + scope.expiresInMs ||
        !Number.isSafeInteger(usesLeft) || usesLeft < 0 || !Array.isArray(reservations) ||
        !reservations.every(uuid) || new Set(reservations).size !== reservations.length ||
        reserved !== (reservations.length > 0) || usesLeft + reservations.length > scope.maxUses ||
        (!reserved && !usesLeft) || !isDeepStrictEqual(row, expected) ||
        result.has(reviewWaiverSlot(scope)) || ids.has(id)) throw new Error("invalid or duplicate grant");
    ids.add(id);
    Object.freeze(reservations);
    result.set(reviewWaiverSlot(scope), Object.freeze(grant));
  }
  return { result, legacy };
}

function save(file, grants, lock) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify({ version: 2, grants: [...grants.values()] }), { flag: "wx", mode: 0o600, flush: true });
    lock.assertOwned();
    renameSync(tmp, file); // Never fall back to truncating the authoritative file.
  } finally {
    rmSync(tmp, { force: true });
  }
}

// For a standing scope every contributing writer must be covered. Neither
// the checkout name nor the Review request can supply missing writer labels.
function covers(grant, { branch, team, lane, promiseRef, writerLabels }) {
  if (!branchName(branch) || (team !== undefined && team !== grant.team) || (lane !== undefined && lane !== grant.lane)) return false;
  if (writerLabels?.some(labels => labels?.team && labels.team !== grant.team)) return false;
  if (grant.branches) return grant.branches.includes(branch) && (!grant.promiseRef || promiseRef === grant.promiseRef);
  if (team !== grant.team || lane !== grant.lane || !writerLabels?.length) return false;
  if (grant.promiseRef && promiseRef !== undefined && promiseRef !== grant.promiseRef) return false;
  return writerLabels.every(labels => labels?.team === team && labels.lane === lane &&
    (!grant.promiseRef || labels["vs.promise-ref"] === grant.promiseRef));
}

export function createReviewWaivers({ laneExists, appendLog, now = Date.now, file = "", log = console.warn }) {
  let pending = new Map();
  let closed = false;
  let migrate = false;
  // Only objects actually issued by this host can reserve. Concurrent lookups
  // may share a revision, but always spend from the latest locked balance.
  const issuedHere = new WeakSet();
  function read() {
    if (!file) return pending;
    let raw;
    try { raw = readFileSync(file, "utf8"); }
    catch (err) {
      if (err.code === "ENOENT") return new Map();
      throw err;
    }
    const { result: records, legacy } = decode(raw);
    migrate = legacy;
    for (const [slot, row] of records) {
      // Preserve lookup identity across unrelated writes. A release changes
      // revision even when this host never observed the intervening reserve.
      const old = pending.get(slot);
      if (isDeepStrictEqual(old, row)) records.set(slot, old);
    }
    return records;
  }
  function refresh(strict = false, locked = false) {
    try {
      pending = read();
      if (!locked && (migrate || [...pending.values()].some(row => now() >= row.expires))) {
        const cleanup = update(() => {});
        if (file) void cleanup.catch(err => log(`review-waiver cleanup failed: ${err.message}`));
      }
    }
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
      refresh(true, true);
      // Keep expiry cleanup independent of a denied reserve or revoke. Never
      // publish a failed mutation or attest a write before the atomic rename.
      const fresh = new Map(pending);
      const expired = [];
      for (const [slot, row] of fresh) if (now() >= row.expires) {
        fresh.delete(slot);
        expired.push([row.team, decision(row, "expired")]);
      }
      const publish = (records, rows) => {
        if (file) save(file, records, lock);
        migrate = false;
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
    };
    return file ? withFileLock(file, run, { staleMs: Infinity, checkProcessStart: true }) : run();
  }
  refresh();
  for (const row of pending.values()) {
    if (row.reserved && now() < row.expires)
      log(`review-waiver ${row.id} still reserved on load. If dispatch was interrupted, owner can run vs review-waiver revoke ${row.id} before re-granting`);
  }
  function decision(grant, event, detail = "", refs = []) {
    return { agent: "plugin", lane: grant.lane, type: "decision", refs: [grant.id, ...refs],
      text: `review-waiver ${event} id=${grant.id}${detail}` };
  }

  function current(scope) {
    const grant = pending.get(reviewWaiverSlot(scope));
    const time = now();
    return grant && time >= grant.issued && time < grant.expires ? grant : null;
  }
  function active(scope) {
    if (closed) return null;
    refresh();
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
    refresh();
    return [...pending.values()].some(row => row.usesLeft && current(row));
  }
  function list(caller) {
    if (caller?.kind !== "owner") refuse("Owner only", 403);
    if (closed) refuse("Review hooks unavailable", 503);
    refresh(true);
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

  function reserve(waiver, request) {
    return update((next, audit) => {
      const { branch, base, tip, family } = request;
      const live = waiver && current(waiver);
      if (closed || !issuedHere.has(waiver) || !live?.usesLeft || live.id !== waiver.id || live.revision !== waiver.revision)
        refuse("Expired, unknown or already used review waiver", 403);
      if (!covers(live, request)) refuse("Wrong review chain", 403);
      const metric = (event, reviewerId = "") => ({
        agent: "plugin", lane: waiver.lane, type: "metric",
        text: `review-waiver ${event} mode=waived family=${family} branch=${branch}`.slice(0, 240),
        refs: [waiver.id, base, tip, waiver.target, reviewerId, branch],
      });
      const slot = reviewWaiverSlot(waiver);
      const reservation = randomUUID();
      const usesLeft = live.usesLeft - 1;
      const reservations = Object.freeze([...live.reservations, reservation]);
      next.set(slot, Object.freeze({ ...live, usesLeft, reservations, reserved: true }));
      audit(waiver.team, metric("reserved"));
      const refs = [branch, base, tip, family];
      const detail = ` family=${family} left=${usesLeft} ${base}..${tip} branch=`;
      const used = decision(waiver, "used", detail + branch, refs);
      if (used.text.length > 240) {
        const short = ` family=${family} left=${usesLeft} ${base.slice(0, 12)}..${tip.slice(0, 12)} branch=`;
        used.text = decision(waiver, "used", short + branch).text;
        if (used.text.length > 240) used.text = used.text.slice(0, 239) + "…";
      }
      audit(waiver.team, used);
      if (!usesLeft) audit(waiver.team, decision(waiver, "exhausted"));
      // Keep uncertain dispatches charged across restarts. Only a confirmed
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
