// usa-129 (idea-2835): per-unit stage times, reviewer family x outcome per round, and verdict-format fails for the unit ledger.
// Pure: no I/O, no clock. Every field is null when its source is absent (never estimated, never backfilled from another stage).
//
// stage            source                                                            null when
// plan_done        latest team-log `handoff` entry (vs log handoff) of the unit's    no handoff on that squad+lane in the 48h before
//                  squad+lane at/before the implementer's first event                the implementer started
// impl_done        implementer run's last non-archive event time (capped at review_done), only once the run ended        run still live / no implementer attributed /
//                  (exit, park or archive) and not after the merge                   ended after the merge (a later fix run)
// review_done      time of the tip-PASS verdict (the one that opened the merge gate) no PASS on the merged tip
// tests_done       none: the suite slot keeps only the LAST run (vibesquad-npm-test-last.json), no per-unit history   always null
// tryable          none: nothing records when a unit became tryable                  always null
// live             restart-request.json history: first `done` restart whose `tips`   no done restart names the merge sha
//                  name the merge sha (7+ hex prefix); its doneAt
// verdictFormatFails: team-log `done` entries `NO-VERDICT: ...` (digestVerdictText, reviewer final with no verdict line) whose
//                  refs name one of the unit's reviewer runs. null when no reviewer run is attributed or the team logs were unreadable.

export const STAGE_KEYS = ["plan_done", "impl_done", "review_done", "tests_done", "tryable", "live"];
export const PLAN_LOOKBACK_MS = 48 * 3600_000;

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const num = (v) => (Number.isFinite(v) ? v : null);

/** Scan already-parsed team-log entries (with `team` = the squad dir) into the two indexes used per unit. */
export function indexStageLogEntries(entries) {
  const handoffs = new Map(); // `${team}|${lane}` -> sorted ms[]
  const lanes = new Map(); // lane -> Set of teams with a handoff (a unit with no known squad matches only an unambiguous lane)
  const noVerdict = new Map(); // reviewer run id -> NO-VERDICT done-entry count
  for (const e of entries ?? []) {
    if (!e) continue;
    if (e.type === "handoff" && e.lane) {
      const ms = Date.parse(e.ts);
      if (!Number.isFinite(ms)) continue;
      const k = `${e.team ?? ""}|${e.lane}`;
      if (!handoffs.has(k)) handoffs.set(k, []);
      handoffs.get(k).push(ms);
      if (!lanes.has(e.lane)) lanes.set(e.lane, new Set());
      lanes.get(e.lane).add(e.team ?? "");
    } else if (e.type === "done" && typeof e.text === "string" && /^(UNVERIFIED \([^)]*\): )?NO-VERDICT:/.test(e.text)) {
      for (const r of Array.isArray(e.refs) ? e.refs : []) noVerdict.set(r, (noVerdict.get(r) ?? 0) + 1);
    }
  }
  for (const l of handoffs.values()) l.sort((a, b) => a - b);
  return { handoffs, noVerdict, lanes };
}

/** Done restart requests (restart-request.json `history` + `current`) -> [{ tips: string[], doneAtMs }]. */
export function restartDoneList(doc) {
  const all = [...(Array.isArray(doc?.history) ? doc.history : []), ...(doc?.current ? [doc.current] : [])];
  return all.filter((r) => r && r.state === "done" && Number.isFinite(Date.parse(r.doneAt))).map((r) => ({
    tips: [...(Array.isArray(r.tips) ? r.tips : []), r.tip].filter((t) => typeof t === "string" && /^[0-9a-f]{7,40}$/i.test(t)).map((t) => t.toLowerCase()),
    doneAtMs: Date.parse(r.doneAt),
  })).sort((a, b) => a.doneAtMs - b.doneAtMs);
}

/** Expand each done restart's tip prefix(es) through the in-memory commitParents DAG (Map<sha, parents[]>).
 * Returns Map<sha, doneAtMs[]> (sorted ascending) with zero git spawns per unit. */
export function buildRestartAncestorMap(restarts, commitParents) {
  const out = new Map();
  if (!Array.isArray(restarts) || !restarts.length || !(commitParents instanceof Map) || !commitParents.size) return out;
  const tipMatches = new Map(); // tip prefix -> matching full shas
  const keys = [...commitParents.keys()];
  const resolveTip = (t) => {
    if (tipMatches.has(t)) return tipMatches.get(t);
    const hits = commitParents.has(t) ? [t] : keys.filter((k) => k.startsWith(t));
    tipMatches.set(t, hits);
    return hits;
  };
  for (const r of restarts) {
    if (!r || !Number.isFinite(r.doneAtMs) || !Array.isArray(r.tips) || !r.tips.length) continue;
    const seen = new Set();
    const stack = [];
    for (const t of r.tips) for (const full of resolveTip(String(t).toLowerCase())) if (!seen.has(full)) { seen.add(full); stack.push(full); }
    while (stack.length) {
      const cur = stack.pop();
      let list = out.get(cur);
      if (!list) { list = []; out.set(cur, list); }
      if (!list.length || list[list.length - 1] !== r.doneAtMs) list.push(r.doneAtMs);
      for (const p of commitParents.get(cur) ?? []) if (!seen.has(p) && commitParents.has(p)) { seen.add(p); stack.push(p); }
    }
  }
  for (const list of out.values()) list.sort((a, b) => a - b);
  return out;
}

/**
 * @param {object} p
 * @param {string|null} p.sha merge sha
 * @param {Array<string>} [p.branchShas] merge + side commit shas exclusive to the unit
 * @param {number|null} p.mergedAtMs
 * @param {string|null} p.squad  @param {string|null} p.lane
 * @param {object|null} p.implementer { createdAt, lastTs, ended }
 * @param {Array} p.verdicts unit verdicts { verdict, hash, tsMs, atMs, reviewer }
 * @param {string|null} p.tip merged tip (acct tipPassOf), tipPass boolean|null
 * @param {Map<string,string|null>} p.reviewerFamilies reviewer run id -> family (null = run unknown family)
 * @param {Set<string>} p.reviewerIds all reviewer runs attributed to the unit
 * @param {{handoffs:Map,noVerdict:Map}|null} p.logIndex null = team logs unreadable
 * @param {Array} p.restarts restartDoneList()
 * @param {Map<string,number[]>|null} [p.restartAncestors] buildRestartAncestorMap(restarts, commitParents)
 */
export function buildUnitStageFields({ sha = null, branchShas = [], mergedAtMs = null, squad = null, lane = null, implementer = null, verdicts = [], tip = null, tipPass = null, reviewerFamilies = new Map(), reviewerIds = new Set(), logIndex = null, restarts = [], restartAncestors = null } = {}) {
  const startMs = num(implementer?.createdAt);
  let plan = null;
  if (startMs !== null && lane && logIndex) {
    const teams = logIndex.lanes?.get(lane);
    const team = squad ?? (teams?.size === 1 ? [...teams][0] : null);
    const list = team === null ? [] : (logIndex.handoffs.get(`${team}|${lane}`) ?? []);
    for (const ms of list) if (ms <= startMs && startMs - ms <= PLAN_LOOKBACK_MS) plan = ms;
  }
  let impl = null;
  let review = null;
  if (tipPass === true && tip) {
    const hits = verdicts.filter((v) => v.verdict === "PASS" && tip.startsWith(String(v.hash ?? "").toLowerCase()));
    const times = hits.map((v) => num(v.atMs) ?? num(v.tsMs)).filter((t) => t !== null);
    if (times.length) review = Math.max(...times);
  }
  // idea-2908: caller passes the last non-archive event; events after the tip PASS (fix/resume/cleanup) are not the work that was reviewed,
  // so impl_done is capped at review_done (impl_done <= review_done always).
  if (implementer?.ended && num(implementer.lastTs) !== null && (mergedAtMs === null || implementer.lastTs <= mergedAtMs)) impl = review !== null ? Math.min(implementer.lastTs, review) : implementer.lastTs;
  let live = null;
  const s = typeof sha === "string" ? sha.toLowerCase() : "";
  const okTime = (ms) => Number.isFinite(ms) && (mergedAtMs === null || ms >= mergedAtMs);
  if (s) {
    const ancHits = restartAncestors?.get(s) ?? [];
    for (const ms of ancHits) if (okTime(ms) && (live === null || ms < live)) live = ms;
    const candidates = [s, ...(Array.isArray(branchShas) ? branchShas.map((x) => String(x).toLowerCase()).filter((x) => x && x !== s) : [])];
    const hit = restarts.find((r) => okTime(r.doneAtMs) && (live === null || r.doneAtMs < live) && r.tips.some((t) => candidates.some((c) => c.startsWith(t))));
    if (hit) live = hit.doneAtMs;
  }
  const stageTimes = { plan_done: iso(plan), impl_done: iso(impl), review_done: iso(review), tests_done: null, tryable: null, live: iso(live) };

  const ordered = verdicts.slice().sort((a, b) => ((num(a.atMs) ?? num(a.tsMs) ?? Infinity) - (num(b.atMs) ?? num(b.tsMs) ?? Infinity)));
  const reviewerFamilyOutcome = ordered.length
    ? ordered.map((v, i) => ({ round: i + 1, family: reviewerFamilies.get(v.reviewer) ?? null, verdict: v.verdict, reviewer: v.reviewer ?? null, at: iso(num(v.atMs) ?? num(v.tsMs)) }))
    : null;
  let verdictFormatFails = null;
  if (logIndex && reviewerIds.size) { verdictFormatFails = 0; for (const id of reviewerIds) verdictFormatFails += logIndex.noVerdict.get(id) ?? 0; }
  return { stageTimes, reviewerFamilyOutcome, verdictFormatFails };
}

/** Coverage over unit rows: how many have each stage / outcome / fail count (for the md export). */
export function stageCoverage(units) {
  const rows = (units ?? []).filter((u) => u && u.stageTimes !== undefined);
  const stages = Object.fromEntries(STAGE_KEYS.map((k) => [k, rows.filter((u) => u.stageTimes?.[k]).length]));
  return { units: rows.length, stages, withReviewerOutcome: rows.filter((u) => u.reviewerFamilyOutcome?.length).length, withVerdictFormatFails: rows.filter((u) => u.verdictFormatFails !== null && u.verdictFormatFails !== undefined).length, verdictFormatFailsTotal: rows.reduce((n, u) => n + (u.verdictFormatFails ?? 0), 0) };
}
