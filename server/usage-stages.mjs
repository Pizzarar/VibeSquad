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

/**
 * @param {object} p
 * @param {string|null} p.sha merge sha
 * @param {number|null} p.mergedAtMs
 * @param {string|null} p.squad  @param {string|null} p.lane
 * @param {object|null} p.implementer { createdAt, lastTs, ended }
 * @param {Array} p.verdicts unit verdicts { verdict, hash, tsMs, atMs, reviewer }
 * @param {string|null} p.tip merged tip (acct tipPassOf), tipPass boolean|null
 * @param {Map<string,string|null>} p.reviewerFamilies reviewer run id -> family (null = run unknown family)
 * @param {Set<string>} p.reviewerIds all reviewer runs attributed to the unit
 * @param {{handoffs:Map,noVerdict:Map}|null} p.logIndex null = team logs unreadable
 * @param {Array} p.restarts restartDoneList()
 */
export function buildUnitStageFields({ sha = null, mergedAtMs = null, squad = null, lane = null, implementer = null, verdicts = [], tip = null, tipPass = null, reviewerFamilies = new Map(), reviewerIds = new Set(), logIndex = null, restarts = [] } = {}) {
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
  if (s) {
    const hit = restarts.find((r) => r.tips.some((t) => s.startsWith(t)) && (mergedAtMs === null || r.doneAtMs >= mergedAtMs));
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
