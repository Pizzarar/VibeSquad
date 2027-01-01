import { verifiedReadOnlySpawnCaller, READ_ONLY_SPAWN_ERROR } from "./spawn-caller.mjs";
// idea-1395 B4 (tierA-security): owner approval for `vs remote <host> --gui` (a window on the owner's desktop).
// G gate = ask first. The calling AGENT (never the owner shell, never a body-claimed id) asks the server for a card:
//   POST /__vibesquad/remote-gui/request { host, argv[], timeoutSec, screenshotSec?, test? } -> { id, expiresAt }
//   POST /__vibesquad/remote-gui/poll    { id }                                              -> { status }
//   POST /__vibesquad/remote-gui/consume { id, host, argv[], timeoutSec, screenshotSec? }   -> { ok } (single use)
//   POST /__vibesquad/remote-gui/cancel  { id }
// The server builds the needs-you card itself from validated fields (host, masked exe head <= 80 chars, timeout, agent) and
// appends it to the caller's Squad log attributed to the verified caller, so a worker (which cannot `vs log needs-you`) still
// gets a card. The card id is the Decision Desk id of that log entry (decisions.mjs logItemId).
//
// Who can approve: only a Decision Desk answer (POST /__vibesquad/decisions/answer), which is owner-only twice (not in
// AGENT_WRITE_ALLOWLIST + the in-handler owner check), so an agent can never answer its own card. decisions.mjs notifies
// this module after it delivers an answer (addDecisionAnswerListener); nothing here reads answer text.
//
// Approve = the explicit "Yes" option (alt:0) on this exact card. The card has no lean (do: "") and buttonOnly: true,
// so Decide never auto-stages it and batch Send / "Use all leans" / "Go with all picks" never include it (neither
// auto-approving nor auto-declining). Every other answer (alt:1 "No", "not", a reply, dismiss, a grouped or inferred
// card) is a decline. An approval is single-use, bound to sha256(host, argv, timeout, screenshot), and expires 30 min
// after the card was posted. One open card per agent.
// State is persisted under <VIBESQUAD_HOME>/state/ so a server restart neither forgets a consume (no replay) nor an answer.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { MAX_WIN_CMD_LEN, maskedCmdHead } from "../cli/remote.mjs";
import { addDecisionAnswerListener, logItemId } from "./decisions.mjs";

export const GUI_APPROVAL_TTL_MS = 30 * 60_000;
export const GUI_MAX_OPEN_TOTAL = 10;
export const GUI_MAX_ARGV = 32;
export const GUI_MAX_ARG_CHARS = MAX_WIN_CMD_LEN;
export const GUI_MAX_ARGV_CHARS = MAX_WIN_CMD_LEN; // the CLI's 8100 cap on the program line
export const GUI_MAX_TIMEOUT_SEC = 3600;
export const GUI_YES = "Yes: launch it once now";
export const GUI_NO = "No: don't launch";
const HOST_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RID_RE = /^gui-[0-9a-f]{16}$/;
const OPEN = new Set(["pending", "approved"]);
const KEEP_MS = 24 * 3600_000;

const vsHome = () => process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
export const approvalsFile = () => join(vsHome(), "state", "remote-gui-approvals.json");

const bad = (status, error) => Object.assign(new Error(error), { status });

/** Canonical binding of one gui run: the approval is valid only for exactly this host + argv + timeout + screenshot. */
export function guiBinding({ host, argv, timeoutSec, screenshotSec = 0 }) {
  const canon = JSON.stringify({ h: String(host), a: argv.map(String), t: Number(timeoutSec), s: Number(screenshotSec || 0) });
  return createHash("sha256").update(canon).digest("hex");
}

/** Validates the gui run fields from a request/consume body. Throws a 400 with the reason. */
export function validateGuiFields(body) {
  const host = typeof body?.host === "string" ? body.host.trim().toLowerCase() : "";
  if (!HOST_RE.test(host)) throw bad(400, "host must be a configured remote host name");
  const argv = body?.argv;
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > GUI_MAX_ARGV) throw bad(400, `argv must be 1-${GUI_MAX_ARGV} strings`);
  let total = 0;
  for (const a of argv) {
    if (typeof a !== "string" || a.length > GUI_MAX_ARG_CHARS || /[\u0000-\u001f\u007f]/.test(a)) throw bad(400, "argv items must be single-line strings");
    total += a.length + 1;
  }
  if (!argv[0].trim()) throw bad(400, "argv[0] (the program) is empty");
  if (total > GUI_MAX_ARGV_CHARS) throw bad(400, `argv is ${total} chars, limit ${GUI_MAX_ARGV_CHARS}`);
  const timeoutSec = Number(body?.timeoutSec);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0 || timeoutSec > GUI_MAX_TIMEOUT_SEC) throw bad(400, `timeoutSec must be 1-${GUI_MAX_TIMEOUT_SEC}`);
  const screenshotSec = body?.screenshotSec === undefined || body?.screenshotSec === null ? 0 : Number(body.screenshotSec);
  if (!Number.isFinite(screenshotSec) || screenshotSec < 0 || screenshotSec > timeoutSec) throw bad(400, "screenshotSec must be 0..timeoutSec");
  return { host, argv: argv.map(String), timeoutSec, screenshotSec };
}

const oneLine = (s, max) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029"`]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** The card fields, built by the server from validated values only (no free text from the caller). */
export function buildGuiCard({ host, argv, timeoutSec, screenshotSec }, caller, { test = false } = {}) {
  const head = oneLine(maskedCmdHead(argv.join(" "), 80), 80);
  const who = `${oneLine(caller.id, 64)}${caller.role ? ` (${oneLine(caller.role, 20)}${caller.lane ? ` @${oneLine(caller.lane, 40)}` : ""})` : ""}`;
  const shot = screenshotSec > 0 ? `, screenshot at ${screenshotSec}s` : "";
  const summary = `${test ? "[TEST, safe to decline] " : ""}Launch '${head}' on your ${host} screen for ${timeoutSec}s${shot}? from ${who}`;
  return {
    text: summary,
    summary: summary.slice(0, 240),
    decides: `Whether vs remote --gui opens this window on your ${host} desktop now. Yes is single-use, bound to this exact command, and expires in 30 min.`.slice(0, 240),
    alt: [GUI_YES, GUI_NO],
    kind: "yesno",
  };
}

/**
 * The approval store: records in memory, persisted to `file` on every change (atomic rename). `now` is injectable.
 */
export function createGuiApprovalStore({ file = approvalsFile(), now = () => Date.now() } = {}) {
  let records = new Map();
  let loaded = false;
  const load = () => {
    if (loaded) return;
    loaded = true;
    try {
      if (existsSync(file)) {
        const raw = JSON.parse(readFileSync(file, "utf8"));
        for (const r of Array.isArray(raw?.records) ? raw.records : []) if (r?.id && r?.rid) records.set(r.id, r);
      }
    } catch (e) {
      console.warn(`[vibesquad] remote-gui approvals: state unreadable, starting empty (${e?.message ?? e})`);
    }
  };
  const save = () => {
    const t = now();
    for (const [id, r] of records) if (t - r.createdAt > KEEP_MS) records.delete(id);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify({ records: [...records.values()] }), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, file);
  };
  /** Current status, with pending/approved past the TTL reported (and stored) as expired. */
  const statusOf = (r) => {
    if (OPEN.has(r.status) && now() >= r.expiresAt) {
      r.status = "expired";
      save();
    }
    return r.status;
  };
  const byRid = (rid) => {
    load();
    for (const r of records.values()) if (r.rid === rid) return r;
    return null;
  };
  const mine = (rid, caller) => {
    const r = typeof rid === "string" && RID_RE.test(rid) ? byRid(rid) : null;
    if (!r || r.agentId !== caller.id) throw bad(404, "unknown gui approval id");
    return r;
  };

  return {
    /** Opens a card. appendLog posts the needs-you; returns { rid, id, expiresAt }. */
    request(caller, body, appendLog) {
      load();
      const f = validateGuiFields(body);
      const open = [...records.values()].filter((r) => statusOf(r) && OPEN.has(r.status));
      if (open.some((r) => r.agentId === caller.id)) throw bad(429, "this agent already has an open gui approval card; cancel it or wait for its answer");
      if (open.length >= GUI_MAX_OPEN_TOTAL) throw bad(429, `too many open gui approval cards (${GUI_MAX_OPEN_TOTAL})`);
      const card = buildGuiCard(f, caller, { test: body?.test === true });
      const rid = `gui-${randomBytes(8).toString("hex")}`;
      const { entry } = appendLog({ teamId: caller.team, laneId: caller.lane || caller.team, agent: caller.id, type: "needs-you", refs: [caller.id, `remote-gui:${rid}`], ...card });
      const id = logItemId(caller.team, entry);
      const t = now();
      records.set(id, { id, rid, agentId: caller.id, team: String(caller.team), host: f.host, bind: guiBinding(f), createdAt: t, expiresAt: t + GUI_APPROVAL_TTL_MS, status: "pending" });
      save();
      return { rid, id, expiresAt: new Date(t + GUI_APPROVAL_TTL_MS).toISOString() };
    },
    poll(caller, rid) {
      const r = mine(rid, caller);
      return { status: statusOf(r), expiresAt: new Date(r.expiresAt).toISOString() };
    },
    /** Single use: approved + same agent + same binding + unexpired; any mismatch voids the approval. */
    consume(caller, rid, body) {
      const r = mine(rid, caller);
      const st = statusOf(r);
      if (st !== "approved") throw bad(409, `gui approval is ${st}, not approved`);
      let f;
      try {
        f = validateGuiFields(body);
      } catch (e) {
        r.status = "voided";
        save();
        throw e;
      }
      if (guiBinding(f) !== r.bind) {
        r.status = "voided";
        save();
        throw bad(409, "gui approval does not match this host/command/timeout; it is now void");
      }
      r.status = "consumed";
      r.consumedAt = now();
      save();
      return { ok: true };
    },
    cancel(caller, rid) {
      const r = mine(rid, caller);
      if (OPEN.has(statusOf(r))) {
        r.status = "cancelled";
        save();
      }
      return { status: r.status };
    },
    /** decisions.mjs listener: the owner answered Decision Desk item `ev.id`. */
    onAnswer(ev) {
      load();
      const r = records.get(ev?.id);
      if (!r || statusOf(r) !== "pending") return;
      const yes =
        ev.choice === "alt" &&
        ev.altIndex === 0 &&
        Array.isArray(ev.alts) &&
        ev.alts[0] === GUI_YES &&
        !ev.inferred &&
        (ev.groupSize ?? 1) <= 1 &&
        ev.askerId === r.agentId;
      r.status = yes ? "approved" : "denied";
      r.answeredAt = now();
      save();
    },
    _records: () => (load(), records),
  };
}

let store = createGuiApprovalStore();
const offListener = addDecisionAnswerListener((ev) => store.onAnswer(ev));

/** Tests only: a fresh store (optionally with its own file / clock). */
export function resetGuiApprovalsForTest(opts) {
  store = createGuiApprovalStore(opts);
  return store;
}
export { offListener as _offGuiListenerForTest };

const ACTIONS = new Set(["request", "poll", "consume", "cancel"]);

/**
 * POST /__vibesquad/remote-gui/<action>. ctx: { caller, sendJson, readBody, appendLog }. Agent callers only: the owner's
 * shell and unknown callers are refused (the card is attributed to a verified, live agent; the runner's verify-agent
 * already refuses a gone or retired one).
 */
export async function handleRemoteGui(req, res, ctx) {
  const { caller, sendJson, readBody, appendLog } = ctx;
  const action = String(req.url ?? "").split("?")[0].slice("/__vibesquad/remote-gui/".length);
  if (!ACTIONS.has(action)) return sendJson(res, 404, { ok: false, error: "unknown remote-gui route" });
  if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  if (caller?.kind !== "agent" || !caller.id) return sendJson(res, 403, { ok: false, error: "forbidden: remote-gui approvals are for a verified agent caller" });
  if (caller.digest) return sendJson(res, 403, { ok: false, error: "forbidden: a digest worker cannot request a gui launch" });
  if (action === "request" && verifiedReadOnlySpawnCaller(caller)) return sendJson(res, 403, { ok: false, error: READ_ONLY_SPAWN_ERROR });
  if (action === "request" && !caller.team) return sendJson(res, 403, { ok: false, error: `forbidden: ${caller.id} has no Squad to post the card in` });
  if (!/^application\/json\b/i.test(String(req.headers?.["content-type"] ?? ""))) return sendJson(res, 415, { ok: false, error: "content-type must be application/json" });
  try {
    const body = (await readBody(req)) ?? {};
    if (action === "request") return sendJson(res, 200, { ok: true, ...store.request(caller, body, appendLog) });
    if (action === "poll") return sendJson(res, 200, { ok: true, ...store.poll(caller, body.id) });
    if (action === "consume") return sendJson(res, 200, store.consume(caller, body.id, body));
    return sendJson(res, 200, { ok: true, ...store.cancel(caller, body.id) });
  } catch (e) {
    const status = [400, 404, 409, 413, 429].includes(e?.status) ? e.status : 500;
    if (status === 500) console.warn(`[vibesquad] remote-gui ${action} failed: ${e?.message ?? e}`);
    return sendJson(res, status, { ok: false, error: status === 500 ? "remote-gui request failed; see the server log" : String(e.message) });
  }
}
