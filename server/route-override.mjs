// H1 (PLAN_PER_ROLES_LADDER_1125 R1 fix, idea-974): the label that carries a caller's own provider/model on a role-name
// spawn from spawn_worker (server/mcp/tools.mjs) to the spawn hook (server/hooks/agent-duties.ts). Kept light: tools.mjs
// loads it eagerly and must stay instant on `initialize` / `tools/list`. Routing itself: spawn-route.mjs roleSpawnProfile.
import { isRemovedLane, laneCodesForTeam, UNASSIGNED_TEAM_ID } from "./identity.mjs";
import { routeProviderFamily } from "./stakes-ladder.mjs";
import { lineageOfModel, PROVIDERS, ROUTE_POOLS, providerOfAlias } from "./provider-registry.mjs";
import { AGY_CLAUDE_FAMILY, isAgyClaudeModel } from "./model-ids.mjs";

/**
 * Label spawn_worker stamps on a role-name spawn whose caller passed its own provider and/or model (H1, idea-974):
 * `provider=<p> model=<m>` (either part optional). The spawn hook routes the role with those values as `explicit`
 * instead of throwing them away. spawn_worker writes its own for direct pins and forwards label-only Review attempts for authorization; the app's New Agent
 * create path sets it (with the env twin below) for a role spawn with a picked provider/model. Dropped on an upstream
 * respawn (agent-duties.ts RESPAWN_DROPPED_LABELS): that one moves to the alternate provider on purpose.
 */
export const ROUTE_OVERRIDE_LABEL = "vs.route-override";

/**
 * Env twin of ROUTE_OVERRIDE_LABEL (same value). Paseo hands before("agent.create") only {config, env}, never the
 * spawn's labels (src/spawn-env.ts), so every spawn path that sets the label sets this too, as VS_PROFILE / VS_STAKES
 * carry profile + stakes. The hook reads the label first, then this.
 */
export const ROUTE_OVERRIDE_ENV = "VS_ROUTE_OVERRIDE";

/**
 * idea-1414: marks a legacy review profile spawn (`Review - Sonnet`, `Review - Gemini`, `UX Reviewer - Opus`) where the
 * caller explicitly pinned `provider` and/or `model`. Label-only Review attempts also require authorization.
 */
export const PROVIDER_PIN_LABEL = "vs.provider-pin";
export const PROVIDER_PIN_ENV = "VS_PROVIDER_PIN";

/**
 * Compare the model's lineage with the provider or pool's registry family.
 * Unknown model ids and OpenCode's vendor/model ids are allowed.
 */
export function isForeignModel(provider, model) {
  const m = String(model ?? "").trim();
  const prov = routeProviderFamily(provider);
  const lineage = lineageOfModel(m);
  const family = PROVIDERS[prov]?.family || ROUTE_POOLS[prov]?.family;
  if (!lineage || !family) return false;
  // R10: Antigravity serves Claude Opus and Sonnet through its Claude pool.
  if (prov === AGY_CLAUDE_FAMILY) return !isAgyClaudeModel(m);
  if (prov === ROUTE_POOLS[AGY_CLAUDE_FAMILY].runner && isAgyClaudeModel(m)) return false;
  if (PROVIDERS[prov]?.vendorModelIds && m.includes("/")) return false;
  return lineage !== family;
}

/** `{provider, model}` -> the ROUTE_OVERRIDE_LABEL value ("" when neither is given). Values never hold spaces. */
export function routeOverrideLabel({ provider, model } = {}) {
  const p = String(provider ?? "").trim();
  const m = String(model ?? "").trim();
  return [p && !/\s/.test(p) ? `provider=${p}` : "", m && !/\s/.test(m) ? `model=${m}` : ""].filter(Boolean).join(" ");
}

const PREFIX_STRIPPED = Symbol("vs.routePrefixStripped");
const FOREIGN_PREFIX = Symbol("vs.routeForeignPrefix");

/** Mark a `{ provider, model }` object as already prefix-stripped so downstream route helpers skip re-stripping. */
export function markRouteOverridePrefixStripped(pair) {
  if (pair && typeof pair === "object") {
    Object.defineProperty(pair, PREFIX_STRIPPED, { value: true, configurable: true });
  }
  return pair;
}

/** True when a model-only override promoted a provider head whose model is foreign to that provider (e.g. agy/gpt-6.2-sol). */
export function hasForeignModelPrefix(pair) {
  return Boolean(pair && typeof pair === "object" && pair[FOREIGN_PREFIX] === true);
}

/**
 * Strip a redundant leading provider prefix from a non-vendor model id
 * (e.g. "claude/claude-sonnet-5-5" -> { provider: "claude", model: "claude-sonnet-5-5" }),
 * while preserving vendor-prefixed ids (e.g. "opencode-go/kimi-k3.1-pro", "deepseek/...").
 */
export function stripProviderModelPrefix(provider, model) {
  const origProv = String(provider ?? "").trim();
  let prov = origProv;
  let mod = String(model ?? "").trim();
  const targetProv = providerOfAlias(prov);
  if (targetProv && PROVIDERS[targetProv]?.vendorModelIds) {
    return markRouteOverridePrefixStripped({ provider: prov, model: mod });
  }
  let promoted = false;
  while (mod) {
    const slash = mod.indexOf("/");
    if (slash <= 0) break;
    const head = mod.slice(0, slash);
    const rest = mod.slice(slash + 1);
    if (!rest) break;
    const headProv = providerOfAlias(head);
    if (!headProv || PROVIDERS[headProv]?.vendorModelIds) break;
    if (!prov) {
      prov = headProv;
      promoted = true;
    }
    mod = rest;
  }
  const out = markRouteOverridePrefixStripped({ provider: prov, model: mod });
  if (promoted && isForeignModel(prov, mod)) {
    Object.defineProperty(out, FOREIGN_PREFIX, { value: true, configurable: true });
  }
  return out;
}

/** Strip a `{ provider, model }` pair at most once across parseRouteOverride -> roleSpawnProfile -> resolveRouteAt. */
export function stripRouteOverrideOnce(pair) {
  if (!pair || typeof pair !== "object") return { provider: "", model: "" };
  if (pair[PREFIX_STRIPPED]) return pair;
  return stripProviderModelPrefix(pair.provider, pair.model);
}

/** ROUTE_OVERRIDE_LABEL value -> `{provider, model}` (blank parts ""), or null when it names neither. */
export function parseRouteOverride(raw) {
  const out = { provider: "", model: "" };
  for (const part of String(raw ?? "").trim().split(/\s+/)) {
    const m = /^(provider|model)=(\S+)$/.exec(part);
    if (m) out[m[1]] = m[2];
  }
  if (!out.provider && !out.model) return null;
  return out.model ? stripProviderModelPrefix(out.provider, out.model) : markRouteOverridePrefixStripped(out);
}

export const OVERRIDE_REASON = "vs.override-reason";
export const OVERRIDE_AUTH_REF = "vs.override-auth-ref";
export const REVIEW_OVERRIDE_UNAUTHORIZED = "REVIEW_OVERRIDE_UNAUTHORIZED";
export const REVIEW_DECISION_TTL_MS = 15 * 60_000;
export const REVIEW_OVERRIDE_MAX_WINDOW_MS = 12 * 60 * 60_000;
const UNASSIGNED_TEAM = "unassigned";
const isUnassignedTeam = value => !value || value === UNASSIGNED_TEAM || value === UNASSIGNED_TEAM_ID;

const field = value => typeof value === "string" ? value.trim() : "";

// Identity is supplied out of band by the runner backend. Neither parent labels,
// role claims nor the presence/absence of credentials in a spawn body confer authority.
export async function reviewOverrideGrant({ caller, team, reason, ref, authorizeDecision }) {
  const why = field(reason);
  const reference = field(ref);
  const owner = caller?.kind === "owner";
  const callerTeam = field(caller?.team);
  const rawTeam = field(team);
  const effectiveTeam = rawTeam && !isUnassignedTeam(rawTeam) ? rawTeam : callerTeam;
  const sameTeam = caller?.kind === "agent" && caller.id && !isUnassignedTeam(effectiveTeam) && callerTeam === effectiveTeam;
  const id = owner ? "owner" : caller?.id || "unknown";
  let auth = "";
  let grantModel = "";
  let decisionDetail = "";
  if (owner) auth = "owner";
  else if (sameTeam && caller.role === "lead" && caller.overlord === true) auth = "overlord";
  else if (sameTeam && reference && why) {
    const verdict = await authorizeDecision?.(reference, id);
    const kind = typeof verdict === "object" && verdict ? verdict.kind : verdict;
    if (kind === "window") {
      auth = "decision-window";
      if (typeof verdict === "object" && typeof verdict.model === "string" && verdict.model) grantModel = verdict.model;
    } else if (kind) {
      auth = "decision";
    } else if (typeof verdict === "object" && verdict && typeof verdict.detail === "string" && verdict.detail) {
      decisionDetail = verdict.detail;
    }
  }
  const cause = !why ? "missing-reason" : auth ? "" : reference ? "invalid-decision" : "missing-auth";
  let detail = "";
  if (cause === "missing-reason") {
    detail = "overrideReason is required";
  } else if (cause === "missing-auth") {
    if (!caller) detail = "caller identity could not be verified";
    else if (caller.kind !== "agent" || !caller.id) detail = "caller is not owner or a verified agent";
    else if (isUnassignedTeam(effectiveTeam)) detail = `caller ${caller.id} has no Squad team`;
    else if (callerTeam !== effectiveTeam) detail = `caller ${caller.id} team ${callerTeam || "none"} does not match target team ${effectiveTeam}`;
    else detail = `caller ${caller.id} (role=${caller.role || "unknown"}) is not owner/Overlord and supplied no overrideAuthRef`;
  } else if (cause === "invalid-decision") {
    if (decisionDetail) detail = decisionDetail;
    else if (!caller) detail = "caller identity could not be verified";
    else if (isUnassignedTeam(effectiveTeam)) detail = `caller ${caller.id || "unknown"} has no Squad team`;
    else if (callerTeam !== effectiveTeam) detail = `caller ${caller.id} team ${callerTeam || "none"} does not match target team ${effectiveTeam}`;
    else detail = `decision ${reference} did not match a valid override-auth record`;
  }
  return {
    caller: id, reason: why, auth,
    ref: auth === "decision" || auth === "decision-window" ? reference : "",
    cause,
    ...(detail ? { detail } : {}),
    ...(grantModel ? { grantModel } : {}),
  };
}

export function reviewOverrideMetric(grant, provider, model, lane = "") {
  const { caller, reason, auth, ref, cause, detail } = grant;
  const outcome = cause ? "refused" : "authorized";
  // Keep scorecard tokens unambiguous even when a free-form reason quotes another metric.
  const value = v => JSON.stringify(String(v || "-")).replaceAll("=", "\\u003d");
  return [
    `review-override-${outcome} review-override=${outcome} caller=${caller}`,
    cause ? `cause=${cause}` : `auth=${auth}${ref ? " ref=" + ref : ""}`,
    lane ? `lane=${lane}` : "",
    `provider=${value(provider)} model=${value(model)} reason=${value(reason)}`,
    detail ? `detail=${value(detail)}` : "",
  ].filter(Boolean).join(" ");
}

/**
 * idea-2947 / idea-2992: the review-override-auth decision is a typed record, not an exact-text match.
 *
 * Caller-bound (15-min TTL):
 *   review-override-auth caller=<agent-id> lane=<lane-id>[<sep><annotation>]
 *
 * Standing lane-scoped window (up to 12h cap):
 *   review-override-auth lanes=<prefix*> until=<ISO UTC> [model=<id>][<sep><annotation>]
 *
 * The record head runs up to the first separator: ";", " -- " or a newline. Everything after it is a free-text
 * annotation, ignored for matching (it can never supply record fields). Inside the head: the exact leading token,
 * then the fields for one of the two forms (any order, whitespace-separated). Any other token, an unknown key,
 * a repeated key, mixed forms, or an invalid value refuses the whole record.
 */
export const REVIEW_OVERRIDE_AUTH_TOKEN = "review-override-auth";
const REVIEW_OVERRIDE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const REVIEW_OVERRIDE_LANE_ID = /^@?[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const REVIEW_OVERRIDE_LANE_GLOB = /^[A-Za-z0-9][A-Za-z0-9._:-]*\*$/;
const REVIEW_OVERRIDE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const REVIEW_OVERRIDE_ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/;
const REVIEW_OVERRIDE_SEP = /;| -- |\r?\n/;

function parseIsoUtc(raw) {
  if (typeof raw !== "string" || !REVIEW_OVERRIDE_ISO_UTC.test(raw)) return NaN;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return NaN;
  const canon = new Date(ms).toISOString();
  return raw === canon || raw === canon.replace(/\.000Z$/, "Z") ? ms : NaN;
}

/**
 * Decision text -> `{caller, lane, note}` (caller-bound form) or `{lanes, until, model, note}` (standing window form),
 * or null when the head is not a well-formed record.
 */
export function parseReviewOverrideAuth(text) {
  if (typeof text !== "string") return null;
  const cut = REVIEW_OVERRIDE_SEP.exec(text);
  const head = (cut ? text.slice(0, cut.index) : text).trim();
  const note = cut ? text.slice(cut.index + cut[0].length).trim() : "";
  const [token, ...fields] = head.split(/[ \t]+/);
  if (token !== REVIEW_OVERRIDE_AUTH_TOKEN || fields.length < 2 || fields.length > 3) return null;
  const out = Object.create(null);
  for (const part of fields) {
    const m = /^(caller|lane|lanes|until|model)=(.*)$/.exec(part);
    if (!m || m[1] in out) return null;
    out[m[1]] = m[2];
  }
  const hasCallerForm = "caller" in out || "lane" in out;
  const hasWindowForm = "lanes" in out || "until" in out || "model" in out;
  if (hasCallerForm && hasWindowForm) return null;
  if (hasCallerForm) {
    if (fields.length !== 2 || !REVIEW_OVERRIDE_ID.test(out.caller || "") || !REVIEW_OVERRIDE_LANE_ID.test(out.lane || "")) return null;
    return { caller: out.caller, lane: out.lane, note };
  }
  if (!("lanes" in out) || !("until" in out)) return null;
  if (!REVIEW_OVERRIDE_LANE_GLOB.test(out.lanes) || !Number.isFinite(parseIsoUtc(out.until))) return null;
  if ("model" in out && !REVIEW_OVERRIDE_MODEL.test(out.model)) return null;
  return { lanes: out.lanes, until: out.until, model: out.model || "", note };
}

function sameReviewOverrideFields(a, b) {
  if (!a || !b) return false;
  if ("caller" in a) return "caller" in b && a.caller === b.caller && a.lane === b.lane;
  return "lanes" in b && a.lanes === b.lanes && a.until === b.until && a.model === b.model;
}

/**
 * M2 (idea-2992): validate a full `review-override-auth` decision record before storage truncation.
 * Returns null if `text` is not a `review-override-auth` record. Otherwise throws if malformed or if
 * the auth head exceeds `maxLen`; only the trailing annotation after the separator may be truncated.
 */
export function fitReviewOverrideAuthText(text, maxLen = 240) {
  const full = String(text ?? "").trim();
  if (!/^review-override-auth(?=$|[\s;])/.test(full)) return null;
  const parsed = parseReviewOverrideAuth(full);
  if (!parsed) throw new Error("review-override-auth: malformed auth record");
  const sep = REVIEW_OVERRIDE_SEP.exec(full);
  const head = (sep ? full.slice(0, sep.index) : full).trimEnd();
  if (head.length > maxLen) {
    throw new Error(`review-override-auth: auth record head (${head.length} chars) exceeds ${maxLen}-char limit`);
  }
  if (full.length <= maxLen) return full;
  if (!sep || sep.index + sep[0].length >= maxLen) return head;
  const sliced = full.slice(0, maxLen).trimEnd();
  const after = parseReviewOverrideAuth(sliced);
  if (!after || !sameReviewOverrideFields(parsed, after)) return head;
  return sliced;
}

/** True only when `glob` is a literal prefix + trailing `*` and `lane` starts with that prefix. */
export function reviewOverrideLaneMatches(glob, lane) {
  if (typeof glob !== "string" || typeof lane !== "string") return false;
  if (!REVIEW_OVERRIDE_LANE_GLOB.test(glob) || !REVIEW_OVERRIDE_ID.test(lane)) return false;
  return lane.startsWith(glob.slice(0, -1));
}

/** True only when `text` is a well-formed caller-bound record naming exactly this caller and lane. */
export function reviewOverrideAuthMatches(text, caller, lane) {
  const rec = parseReviewOverrideAuth(text);
  return Boolean(rec && "caller" in rec && caller && lane && rec.caller === caller && rec.lane === lane);
}

/**
 * Resolve a lane @code, alias, name or id strictly within `team` so cross-team handles never collide.
 * Exact live lane id (case-insensitive) wins before alias, name or code; fails closed ("") when the team
 * is missing/ambiguous, more than one live lane shares that id case-insensitively, the lane is removed,
 * or the fallback lookup hits zero or multiple live lanes.
 */
export function canonicalOverrideLane(rawLane, teams, team) {
  const q = String(rawLane ?? "").trim().replace(/^@+/, "").trim().toLowerCase();
  if (!q || !Array.isArray(teams)) return "";
  const teamLower = String(team ?? "").trim().toLowerCase();
  const matches = teams.filter((t) => String(t?.id ?? "").trim().toLowerCase() === teamLower);
  if (matches.length !== 1) return "";
  const teamRec = matches[0];
  const liveLanes = (teamRec.lanes || []).filter((l) => !isRemovedLane(l));
  const idHits = liveLanes.filter((l) => String(l?.id ?? "").trim().toLowerCase() === q);
  if (idHits.length === 1) return String(idHits[0]?.id ?? "").trim();
  if (idHits.length > 1) return "";
  const codes = laneCodesForTeam(teamRec);
  const hits = liveLanes.filter((l) => {
    if (Array.isArray(l?.aliases) && l.aliases.some((a) => String(a ?? "").trim().toLowerCase() === q)) return true;
    if (String(l?.name ?? "").trim().toLowerCase() === q) return true;
    const storedCode = String(l?.code ?? "").trim().toLowerCase();
    const computedCode = l?.id != null ? String(codes[l.id] ?? "").trim().toLowerCase() : "";
    return storedCode === q || computedCode === q;
  });
  if (hits.length !== 1) return "";
  return String(hits[0]?.id ?? "").trim();
}

/**
 * Match either a caller-bound 15-min record or a standing lane-scoped window record (max 12h cap).
 * idea-3666: caller-bound records must store the canonical lane id (issued via canonicalizeLane);
 * `rec.lane` is never re-canonicalized at redeem time so a registry change within 15m cannot rebind it.
 * @param {string} text
 * @param {{ caller?: string, lane?: string, model?: string, issuedAt?: number, now?: number, canonicalizeLane?: (lane: string) => string }} [opts]
 * @returns {"" | "caller" | "window"}
 */
export function matchReviewOverrideAuth(text, { caller = "", lane = "", model = "", issuedAt = NaN, now = Date.now(), canonicalizeLane } = {}) {
  const rec = parseReviewOverrideAuth(text);
  if (!rec || !lane || !Number.isFinite(issuedAt) || issuedAt > now) return "";
  const canon = (value) => {
    const raw = String(value ?? "").trim();
    if (!raw) return "";
    if (typeof canonicalizeLane !== "function") return REVIEW_OVERRIDE_ID.test(raw) ? raw : "";
    return String(canonicalizeLane(raw) ?? "").trim();
  };
  const targetLane = canon(lane);
  if (!targetLane) return "";
  if ("caller" in rec) {
    if (!caller || !REVIEW_OVERRIDE_ID.test(rec.lane) || rec.caller !== caller || rec.lane !== targetLane) return "";
    return now - issuedAt < REVIEW_DECISION_TTL_MS ? "caller" : "";
  }
  if (!reviewOverrideLaneMatches(rec.lanes, targetLane)) return "";
  const untilMs = parseIsoUtc(rec.until);
  if (!Number.isFinite(untilMs) || untilMs <= issuedAt || untilMs - issuedAt > REVIEW_OVERRIDE_MAX_WINDOW_MS) return "";
  if (now >= untilMs) return "";
  if (rec.model && rec.model !== model) return "";
  return "window";
}

/** Resolve `--override-until` (`<ISO UTC>` or `+<N>h`/`+<N>m`, max 12h) to a canonical UTC ISO timestamp. */
export function resolveOverrideUntil(raw, now = Date.now()) {
  const s = String(raw ?? "").trim();
  if (!s) throw new Error('review-override-auth: invalid until "" (use ISO UTC or +Nh/+Nm, max 12h)');
  const rel = /^\+(\d+(?:\.\d+)?)([hm])$/i.exec(s);
  if (rel) {
    const n = Number(rel[1]);
    const unitMs = rel[2].toLowerCase() === "h" ? 3_600_000 : 60_000;
    const ms = Math.round(n * unitMs);
    if (!Number.isFinite(n) || n <= 0 || ms <= 0) {
      throw new Error(`review-override-auth: invalid until duration "${s}"`);
    }
    if (ms > REVIEW_OVERRIDE_MAX_WINDOW_MS) {
      throw new Error(`review-override-auth: window "${s}" exceeds 12h cap`);
    }
    return new Date(now + ms).toISOString();
  }
  const abs = parseIsoUtc(s);
  if (!Number.isFinite(abs)) {
    throw new Error(`review-override-auth: invalid until "${s}" (use ISO UTC or +Nh/+Nm, max 12h)`);
  }
  if (abs <= now) throw new Error(`review-override-auth: until "${s}" must be in the future`);
  if (abs - now > REVIEW_OVERRIDE_MAX_WINDOW_MS) {
    throw new Error(`review-override-auth: window until "${s}" exceeds 12h cap`);
  }
  return new Date(abs).toISOString();
}

/** `{caller, lane, note, canonicalizeLane}` -> decision text. Canonicalizes lane at issue when provided; refuses raw `@code` handles. */
export function formatReviewOverrideAuth({ caller, lane, note, canonicalizeLane } = {}) {
  const c = String(caller ?? "").trim();
  let l = String(lane ?? "").trim();
  if (!REVIEW_OVERRIDE_ID.test(c)) throw new Error(`review-override-auth: invalid caller id "${c}"`);
  if (typeof canonicalizeLane === "function") {
    l = String(canonicalizeLane(l) ?? "").trim();
    if (!l) throw new Error(`review-override-auth: lane "${String(lane ?? "").trim()}" could not be resolved to a unique live lane id`);
  }
  if (!REVIEW_OVERRIDE_ID.test(l)) {
    if (l.startsWith("@")) {
      throw new Error(`review-override-auth: invalid lane id "${l}" (raw @code handles are refused; pass the canonical lane id or resolve it via canonicalizeLane)`);
    }
    throw new Error(`review-override-auth: invalid lane id "${l}"`);
  }
  const n = String(note ?? "").trim();
  return `${REVIEW_OVERRIDE_AUTH_TOKEN} caller=${c} lane=${l}${n ? "; " + n : ""}`;
}

/** `{lanes, until, model, note}` -> standing window decision text. Throws on values the parser would refuse. */
export function formatReviewOverrideWindowAuth({ lanes, until, model, note } = {}) {
  const g = String(lanes ?? "").trim();
  const u = String(until ?? "").trim();
  const m = String(model ?? "").trim();
  if (!REVIEW_OVERRIDE_LANE_GLOB.test(g)) {
    throw new Error(`review-override-auth: invalid lanes glob "${g}" (must be a literal prefix plus trailing *)`);
  }
  const ms = parseIsoUtc(u);
  if (!Number.isFinite(ms)) throw new Error(`review-override-auth: invalid until timestamp "${u}" (must be ISO UTC)`);
  if (m && !REVIEW_OVERRIDE_MODEL.test(m)) throw new Error(`review-override-auth: invalid model id "${m}"`);
  const n = String(note ?? "").trim();
  const canonUntil = new Date(ms).toISOString();
  return `${REVIEW_OVERRIDE_AUTH_TOKEN} lanes=${g} until=${canonUntil}${m ? " model=" + m : ""}${n ? "; " + n : ""}`;
}

export function reviewOverrideRefusal(cause, detail = "") {
  const why = field(detail);
  const label = why ? `${cause}: ${why}` : cause;
  return Object.assign(new Error(
    `${REVIEW_OVERRIDE_UNAUTHORIZED} (${label}): overrideAuthRef authorizes a provider/model pin only (never waives writer-family or Tier A checks). Omit Review pins or supply overrideReason and owner/Overlord authorization or overrideAuthRef (ISO timestamp of a Squad owner/Overlord decision: review-override-auth caller=<agent-id> lane=<lane-id> within 15 minutes, or standing review-override-auth lanes=<prefix*> until=<ISO UTC> [model=<id>] up to 12h; optional "; <note>").`,
  ), { code: REVIEW_OVERRIDE_UNAUTHORIZED, status: 403, spawnRefused: true });
}
