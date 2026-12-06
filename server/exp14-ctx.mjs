// EXP14 (@per idea-1518, PLAN_PER_REVIEW_FAMILY_1206 V2): worker context-limit arm. Each WORKER spawn whose model is Claude
// Opus or Sonnet alternates per lane between two arms of the worker context ladder (server/worker-context-guard.mjs):
//   vs.ctx=120  control: today's ladder unchanged (WIP checkpoint 120k, wrap-up/handoff 150k, hard 250k, or the teams.json overrides).
//   vs.ctx=160  first context rung at 160k: the WIP checkpoint and the wrap-up/handoff nudge both move to >= 160k (the WIP
//               rung folds into the wrap-up, which already says "commit your WIP"); the hard rung stays.
// Leads, Buddies, digests, other roles and other models never get an arm (their thresholds are untouched).
// Alternation is the server/exp6-arm.mjs style: deterministic by counts read from the lane's agent labels (the labels are the
// persisted state, so it survives restarts and lead handoffs). An explicit caller `vs.ctx` (120|160) is kept as an override and
// never counts toward the alternation. Pure functions; the caller injects the agent list. Fails open (no arm = today's ladder).

/** Label stamped on an armed worker spawn: the arm (120 | 160). The worker guard reads it back at runtime. */
export const CTX_LABEL = "vs.ctx";
/** Label carrying how the arm was set: alternation | override. Overrides never count toward the next pick. */
export const CTX_REASON_LABEL = "vs.ctx-reason";
/** The arms, in tie-break order. */
export const CTX_ARMS = Object.freeze(["120", "160"]);
/** First context rung (tokens) per arm. The control arm's ladder is the configured one; 120k is its default WIP rung. */
export const CTX_TOKENS = Object.freeze({ 120: 120_000, 160: 160_000 });
/** Arm value of the control (configured ladder unchanged). */
export const CTX_CONTROL = "120";

const norm = (s) => String(s ?? "").trim().toLowerCase();

/** A valid arm value ("120" | "160") from a label value, else "". Accepts "160", "160k", 160. */
export function normalizeCtx(v) {
  const s = norm(v).replace(/k$/, "");
  return CTX_ARMS.includes(s) ? s : "";
}

/** True for a Claude Opus or Sonnet model id/alias (claude-opus-5-5, claude-sonnet-5-5-medium, sonnet[1m], opus). */
export function isCtxModel(model) {
  return /(?:^|[^a-z])(?:opus|sonnet)(?:[^a-z]|$)/i.test(String(model ?? "").trim());
}

/** The model an agent snapshot runs: agent.model, else its `vs.model` / `model` label. */
export function agentModelOf(agent) {
  const l = agent?.labels ?? {};
  return [agent?.model, l["vs.model"], l.model].map((v) => String(v ?? "").trim()).find(Boolean) ?? "";
}

const isWorkerLabels = (l) => norm(l?.role) === "worker" && !l?.digestFor && !l?.lead;

/**
 * Per-arm counts of armed worker spawns in `lane` (and `team` when given): role=worker, Opus/Sonnet model, a valid vs.ctx,
 * picked by alternation (overrides skipped). A respawned worker counts once (respawnedAs skipped); digests never count.
 */
export function countCtx(agents, { lane, team = "" } = {}) {
  const counts = Object.fromEntries(CTX_ARMS.map((a) => [a, 0]));
  for (const raw of agents ?? []) {
    const a = raw?.agent ?? raw;
    const l = a?.labels ?? {};
    if (!norm(lane) || norm(l.lane) !== norm(lane)) continue;
    if (norm(team) && norm(l.team) !== norm(team)) continue;
    if (l.respawnedAs || !isWorkerLabels(l)) continue;
    if (norm(l[CTX_REASON_LABEL]) === "override") continue;
    if (!isCtxModel(agentModelOf(a))) continue;
    const ctx = normalizeCtx(l[CTX_LABEL]);
    if (ctx) counts[ctx]++;
  }
  return counts;
}

/** The arm with the fewest picks; a tie goes to the first arm in CTX_ARMS order (control first). */
export function pickCtx(counts) {
  let best = null;
  for (const a of CTX_ARMS) {
    const n = counts?.[a] ?? 0;
    if (!best || n < best.n) best = { ctx: a, n };
  }
  return best.ctx;
}

/**
 * Decide the EXP14 arm for a spawn. Returns null when the spawn takes no arm (lead, non-worker role, no lane, model not
 * Opus/Sonnet, EXP14 off). Else { ctx, reason, counts }: reason "override" (a valid caller vs.ctx, kept), "alternation"
 * (fewest picks), or "fail-open" (agent list threw: ctx null, no arm stamped). Never throws.
 */
export async function decideCtx({ asLead = false, role = "worker", model, labels = {}, lane, team, listAgents, enabled = true } = {}) {
  if (!enabled || asLead || norm(role) !== "worker" || !norm(lane)) return null;
  if (!isCtxModel(model)) return null;
  const asked = normalizeCtx(labels?.[CTX_LABEL]);
  if (asked) return { ctx: asked, reason: "override", counts: null };
  try {
    const counts = countCtx(await listAgents(), { lane, team });
    return { ctx: pickCtx(counts), reason: "alternation", counts };
  } catch {
    return { ctx: null, reason: "fail-open", counts: null };
  }
}

/**
 * The arm an agent snapshot runs under at runtime, or "" (no arm: today's ladder). Only a worker (not a digest / lead /
 * Buddy) on an Opus/Sonnet model with a valid vs.ctx; a spawn the hook failed over onto another model keeps today's ladder.
 */
export function ctxOfAgent(agent) {
  const l = agent?.labels ?? {};
  if (!isWorkerLabels(l)) return "";
  const ctx = normalizeCtx(l[CTX_LABEL]);
  if (!ctx) return "";
  return isCtxModel(agentModelOf(agent)) ? ctx : "";
}

/**
 * Worker ladder for an agent: `base` ({ wipTokens, softTokens, hardTokens }) unchanged for no arm and for the control arm
 * (vs.ctx=120); for vs.ctx=160 the WIP checkpoint and the wrap-up both move up to at least 160k (hard stays, never below
 * soft). The result carries `ctx` ("" when unarmed) so the metric lines can name the arm.
 */
export function ctxThresholds(base, agent) {
  const ctx = ctxOfAgent(agent);
  if (!ctx) return base;
  if (ctx === CTX_CONTROL) return { ...base, ctx };
  const first = CTX_TOKENS[ctx];
  const wipTokens = Math.max(Number(base?.wipTokens) || 0, first);
  const softTokens = Math.max(Number(base?.softTokens) || 0, first);
  const hardTokens = Math.max(Number(base?.hardTokens) || 0, softTokens);
  return { ...base, wipTokens, softTokens, hardTokens, ctx };
}

/** Fields appended to a worker-context metric line for an armed worker ("" when unarmed): ` ctx=160 model=<m> outcome=<o>`. */
export function ctxMetricSuffix(agent, ctx, outcome) {
  if (!ctx) return "";
  return ` ctx=${ctx} model=${agentModelOf(agent) || "?"} outcome=${outcome}`;
}
