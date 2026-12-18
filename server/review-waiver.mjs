// The live hook host owns the grants. Neither a log replay, a Decision Desk
// answer nor a spawn label can mint one. Unused grants die with the host.
import { randomUUID } from "node:crypto";

const TTL = 7 * 24 * 60 * 60_000;
const token = x => typeof x === "string" && /^[\w.-]+$/.test(x) && x !== "." && x !== "..";
const branchName = x => typeof x === "string" && /^[\w][\w./-]*$/.test(x) &&
  !x.startsWith("origin/") && !x.includes("..") && !x.includes("//") && !x.endsWith("/");
const key = ({ team, lane, branch, promiseRef }) => JSON.stringify([team, lane, branch, promiseRef]);
function refuse(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

export function createReviewWaivers({ laneExists, appendLog, now = Date.now }) {
  const pending = new Map();
  function active(scope) {
    const grant = pending.get(key(scope));
    if (grant) {
      const time = now();
      if (time >= grant.issued && time < grant.expires) return grant;
    }
    return null;
  }
  function grant(caller, input) {
    if (caller?.kind !== "owner") refuse("Only the owner can waive reviewer independence", 403);
    const { team, lane, branch, promiseRef, reason } = input ?? {};
    if (!token(team) || !token(lane) || !laneExists(team, lane)) refuse("Unknown team or lane");
    if (!(branchName(branch) && promiseRef === undefined ||
          branch === undefined && typeof promiseRef === "string" && /^proposal:[\w.-]+$/.test(promiseRef))) {
      refuse("Specify exactly one branch or promiseRef (proposal:<id>)");
    }
    if (typeof reason !== "string" || !reason.trim() || /[\r\n]/.test(reason)) refuse("Give a single-line reason");
    const text = `review-waiver mode=waived owner=owner ${branch ? "branch=" + branch : "promise=" + promiseRef} reason=${reason.trim()}`;
    if (text.length > 240) refuse("Waiver decision exceeds 240 characters");
    const issued = now();
    const waiver = Object.freeze({ team, lane, branch, promiseRef, issued, expires: issued + TTL, id: randomUUID() });
    for (const [k, old] of pending) if (issued >= old.expires) pending.delete(k);
    if (active(waiver)) refuse("This chain already has a pending waiver", 409);
    appendLog(team, { agent: "owner", lane, type: "decision", text, refs: [waiver.id] });
    pending.set(key(waiver), waiver);
    return waiver;
  }

  // Recheck object identity synchronously at final admission. A concurrent
  // spawn cannot spend a stale lookup or consume a later replacement grant.
  function consume(waiver, { branch, base, tip, family, promiseRef }) {
    if (!waiver || active(waiver) !== waiver) refuse("Expired, unknown or already used review waiver", 403);
    if (waiver.branch ? branch !== waiver.branch : promiseRef !== waiver.promiseRef) refuse("Wrong review chain", 403);
    const target = waiver.branch ? "branch=" + branch : "promise=" + promiseRef;
    appendLog(waiver.team, { agent: "plugin", lane: waiver.lane, type: "metric",
      text: `review-waiver used mode=waived family=${family} branch=${branch}`, refs: [waiver.id, base, tip, target] });
    pending.delete(key(waiver));
  }
  return { grant, active, consume };
}

// A spent grant authorizes only the resulting protected Review stamp. The
// verdict can be rechecked after a restart, without reviving the grant.
export function waiverAudited(rows, { id, review, family, branch, labels, team, lane }) {
  if (!id || labels.team !== team || labels.lane !== lane || branch.replace(/^origin\//, "") !== review.branch) return false;
  const records = rows.filter(r => r?.lane === lane && r.refs?.[0] === id);
  const used = records.find(r => r.type === "metric" && r.agent === "plugin" && r.refs[1] === review.base && r.refs[2] === review.tip &&
    r.text === `review-waiver used mode=waived family=${family} branch=${review.branch}`);
  if (!used) return false;
  const target = used.refs[3];
  if (target !== "branch=" + review.branch && !/^promise=proposal:[\w.-]+$/.test(target)) return false;
  return records.some(r => r.type === "decision" && r.agent === "owner" &&
    r.text?.startsWith(`review-waiver mode=waived owner=owner ${target} reason=`));
}
