// The live hook host owns the grants. Neither a log replay, a Decision Desk
// answer nor a spawn label can mint one. Unused grants die with the host.
import { randomUUID } from "node:crypto";

const TTL = 7 * 24 * 60 * 60_000;
const token = x => typeof x === "string" && /^[\w.-]+$/.test(x) && x !== "." && x !== "..";
const branchName = x => typeof x === "string" && /^[\w][\w./-]*$/.test(x) &&
  !x.startsWith("origin/") && !x.includes("..") && !x.includes("//") && !x.endsWith("/");
// One slot per promise across all branches named by the owner.
const key = ({ team, lane, branch, promiseRef }) => JSON.stringify([team, lane, promiseRef ?? branch]);
function refuse(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

export function createReviewWaivers({ laneExists, appendLog, now = Date.now }) {
  const pending = new Map();
  function current(scope) {
    const grant = pending.get(key(scope));
    const time = now();
    return grant && time >= grant.issued && time < grant.expires ? grant : null;
  }
  function active(scope) {
    const grant = current(scope);
    return grant && !grant.reserved && grant.promiseRef === scope.promiseRef && grant.branches.includes(scope.branch) ? grant : null;
  }
  function grant(caller, input) {
    if (caller?.kind !== "owner") refuse("Only the owner can waive reviewer independence", 403);
    const { team, lane, branch, promiseRef, reason } = input ?? {};
    if (!token(team) || !token(lane) || !laneExists(team, lane)) refuse("Unknown team or lane");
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
    const issued = now();
    const waiver = Object.freeze({ team, lane, branch: promiseRef ? undefined : branches[0], branches, promiseRef, target, issued, expires: issued + TTL, id: randomUUID() });
    for (const [k, old] of pending) if (issued >= old.expires) pending.delete(k);
    if (current(waiver)) refuse("This chain already has a pending waiver", 409);
    appendLog(team, { agent: "owner", lane, type: "decision", text, refs: [waiver.id] });
    pending.set(key(waiver), waiver);
    return waiver;
  }

  // Recheck object identity synchronously at final admission. A concurrent
  // spawn cannot spend a stale lookup or consume a later replacement grant.
  function reserve(waiver, { branch, base, tip, family, promiseRef }) {
    if (!waiver || waiver.reserved || current(waiver) !== waiver) refuse("Expired, unknown or already used review waiver", 403);
    if (!waiver.branches.includes(branch) || (waiver.promiseRef && promiseRef !== waiver.promiseRef))
      refuse("Wrong review chain", 403);
    const audit = (event, reviewerId = "") => appendLog(waiver.team, {
      agent: "plugin", lane: waiver.lane, type: "metric",
      text: `review-waiver ${event} mode=waived family=${family} branch=${branch}`,
      refs: [waiver.id, base, tip, waiver.target, reviewerId],
    });
    const slot = key(waiver);
    const reservation = { ...waiver, reserved: true };
    audit("reserved");
    pending.set(slot, reservation);
    let settled = false;
    // RunnerBackend settles once the POST returns an id, before any follow-up
    // reads. An aborted POST frees only its own slot, with the original expiry.
    return (reviewerId = "") => {
      if (settled) return;
      settled = true;
      if (pending.get(slot) === reservation) {
        if (reviewerId || !current(waiver)) pending.delete(slot);
        else pending.set(slot, Object.freeze({ ...waiver }));
      }
      audit(reviewerId ? "used" : "released", reviewerId);
    };
  }
  // In-flight lookups must also lose their authority when the host unloads.
  return { grant, active, reserve, hasPending: () => pending.size > 0, revokeAll: () => pending.clear() };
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
