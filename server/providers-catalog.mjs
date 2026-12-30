import { defaultRankedRungs, poolIds } from "./headroom-spill.mjs";
// Provider/model/mode catalog + runner usage rollups + runner settings for the UI (runner pilot B9).
// /__vibesquad/providers[/models|/modes|/usage|/settings]. Shapes match what src/paseoProviders.ts got from the
// Paseo daemon ({providers:[{provider,available,error}]}, {models:[{id,label,...}]}, {modes:[...]}).
// Probing: `<cli> --version` on the resolved executable, no shell, cached with a TTL. No background timers.
import { activeQuotaAlerts, activeTripwireAlerts, isoWeek } from "./quota-alert.mjs";
import { readCodexPlanType, readCredits, readGoUsageState, readGrokUsageState, readLimits } from "./limits-read.mjs";
import { DEFAULT_CREDIT_THRESHOLD_USD, isProviderDeliberatelyCapped, readLiveCreditCaps } from "./credit-guard.mjs";
import { ARM_LABEL, ARM_REASON_LABEL } from "./exp6-arm.mjs";
import { execFile, execFileSync } from "node:child_process";
import { updateJsonFile } from "./file-lock.mjs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, mkdtempSync, writeFileSync, statSync } from "node:fs";
import { readdir as readdirAsync, stat as statAsync } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { ACP_PROVIDERS, CODEX_ACP_PACKAGE, PROVIDER_ALIASES, codexAcpLaunch } from "../runner/adapters/acp.mjs";
import { clipRedacted, formatStderrTail, redactStderr } from "../runner/provider-errors.mjs";
import { PROVIDERS as REGISTRY_PROVIDERS, GROK_SUB_POOL, PROVIDER_IDS, ROLE_PROVIDER_CHAINS, TIER_PROVIDER_CHAINS, ROUTE_POOLS, MODEL_FAMILIES, customProviders, modelIdByKey, poolOfRun, providerOfRouteName, usageWorkflowDirectProvider, usageWorkflowFamily, registryRow } from "./provider-registry.mjs";
import { listPriceFor } from "../runner/adapters/list-prices.mjs";
import { OPENCODE_GO_POOL } from "./model-ids.mjs";
import { cachedModelLists, modelProbeCache } from "./model-advertisements.mjs";
import { buildAcceptedUnitAccounting, ACCOUNTING_VERSION } from "./usage-accounting.mjs";
import { buildLifecyclePerDay, lifecyclePromptLines, lifecycleMetricOf, LIFECYCLE_METRICS } from "./usage-lifecycle.mjs";
import { buildRestartAncestorMap, buildUnitStageFields, indexStageLogEntries, restartDoneList, stageCoverage } from "./usage-stages.mjs";
import { capKin, disabledFamilies, isProviderDisabled, normalizeProviderFamily, spawnFamily } from "./provider-failover.mjs";
import { QUOTA_READING_MAX_AGE_MS, QUOTA_WINDOW_MS } from "./limits-read.mjs";
import { routeWhy } from "./spawn-reason.mjs";
import { killTree, resolveExecutable, spawnNoShell } from "../runner/spawn.mjs";
// runner.mjs is import-safe here: it (and its deps — adapters, log, limits) only declare factories/constants, no
// import-time side effects, and none of them import back into this module (no cycle). turnCapsFromEnv is a pure env read.
import { codexListedModels } from "./codex-models.mjs";
import { turnCapsFromEnv } from "../runner/runner.mjs";
import { CODEX_LIMITS_PROVIDER } from "../runner/limits.mjs";
import { DEFAULT_PACK_PROFILES, getProfilesPath, normalizeProfile } from "./profiles.mjs";
import { resolveTeamsFilePath } from "./teams-file.mjs";
import { normalizeStakes, STAKES_VALUES } from "./stakes-ladder.mjs";
import { resolveProjectPath } from "./brief-path.mjs";
import { readEarnedTrust } from "./earned-trust.mjs";
import { addInboxCardsAsync, parkedByTriage, parkUntilMs, readInboxCards, REOPEN_LINE_RE, reopenParkedCard, significantTokenOverlap, updateInboxCards } from "./inbox.mjs";
import { BUG_LANE_FALLBACK_IDS } from "./lane-pure.mjs";
import { gitExecOffLoop } from "./git-spawn.mjs";
import { MISSING, parsePackedRefs, safeRefName } from "./git-refs-fs.mjs";
import { isForbiddenRealHome, underTestRunner } from "./test-guard.mjs";
import { normalizeUsageSubscriptions, readJsonFileWithBom, SUBSCRIPTION_POOL_IDS, vibesquadHome, writeSettingsAtomic } from "./user-settings.mjs";
import { normalizeWfLabel } from "./wf-label.mjs";
import { entryVerdict, isDocsTarget, isUnitMergeSubject, parseVerdictLine, reportsFailure } from "./verdict.mjs";
import { REVIEW_RANGE_LABEL_KEYS, reviewFamilyOf, worktreeNameOfCwd } from "./review-writer.mjs";
import { resolveManagedWorktreePath } from "./team-worktrees.mjs";
import { WRITE_HANDOFF_PROMPT } from "./lead-handoff.mjs";
import { DONE_TEXT } from "./restart-coord.mjs";

const PROBE_TTL_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 4000;
const CODEX_PROVIDER = providerOfRouteName("openai");

// B1: providers, their CLIs, listed models and modes are data in server/provider-registry.mjs (re-exported here: the
// catalog is the registry's public face; the leaf module exists so provider-failover/review-writer avoid an import cycle).
export * from "./provider-registry.mjs";
const fromRegistry = (pick) => Object.fromEntries(PROVIDER_IDS.map((id) => [id, pick(REGISTRY_PROVIDERS[id])]));
/** Provider id -> the CLI binary probed for it. */
export const PROBE_COMMANDS = fromRegistry((p) => p.cli);
const LABELS = fromRegistry((p) => p.label);
const BASE_MODELS = fromRegistry((p) => p.models.filter((r) => r.label).map((r) => [r.id, r.label]));
const BASE_MODES = fromRegistry((p) => p.modes.map((m) => [...m]));

const canon = (p) => PROVIDER_ALIASES[p] ?? p;

// ---------------------------------------------------------------- probing (cached)
const probeCache = new Map(); // provider -> { at, value }
let probeRuns = 0;
export const probeStats = () => ({ runs: probeRuns });
const probeSeen = new Map(); // usa-80: provider -> last settled probe result (sync read for the usage provider rows; never probes)
export const clearProbeCache = () => { probeCache.clear(); probeSeen.clear(); };

function runVersion(file, args, execImpl) {
  return new Promise((resolve) => {
    execImpl(file, [...args, "--version"], { shell: false, windowsHide: true, timeout: PROBE_TIMEOUT_MS }, (err, stdout) => {
      if (err) return resolve({ ok: false, error: String(err.message ?? err).split("\n")[0] });
      resolve({ ok: true, version: String(stdout).trim().split("\n")[0].slice(0, 80) });
    });
  });
}

// M1: codex is probed with the exact command the launcher uses (codexAcpLaunch). The npx fallback must never download:
// `--no-install --offline` only succeeds when the package is already in the npm cache.
async function probeCodex(provider, { execImpl, resolveImpl }) {
  const l = codexAcpLaunch({ resolveImpl });
  if (l.via === "bin") {
    const v = await runVersion(l.resolved.file, l.resolved.args, execImpl);
    return v.ok ? { provider, available: true, version: v.version } : { provider, available: false, error: v.error };
  }
  const hint = `codex-acp not installed (npm i -g ${CODEX_ACP_PACKAGE})`;
  if (!l.resolved) return { provider, available: false, error: hint };
  const v = await runVersion(l.resolved.file, [...l.resolved.args, "--no-install", "--offline", CODEX_ACP_PACKAGE], execImpl);
  return v.ok ? { provider, available: true, version: v.version } : { provider, available: false, error: hint };
}

/** custom-provider-adapters: a custom ACP agent is available when its command resolves on PATH (it need not answer --version). */
function probeCustom(provider, launch, { resolveImpl }) {
  try {
    resolveImpl(launch.command);
    return { provider, available: true };
  } catch {
    return { provider, available: false, error: `${launch.command} not found on PATH` };
  }
}

async function probeOne(provider, { execImpl, resolveImpl }) {
  probeRuns++;
  if (REGISTRY_PROVIDERS[provider]?.catalog?.probe === "acp-package") return probeCodex(provider, { execImpl, resolveImpl });
  const custom = !PROBE_COMMANDS[provider] ? customProviders().get(provider)?.launch : null;
  if (custom) return probeCustom(provider, custom, { resolveImpl });
  let r;
  try {
    r = resolveImpl(PROBE_COMMANDS[provider]);
  } catch {
    return { provider, available: false, error: `${PROBE_COMMANDS[provider]} not found on PATH` };
  }
  const v = await runVersion(r.file, r.args, execImpl);
  return v.ok
    ? { provider, available: true, version: v.version }
    : { provider, available: false, error: v.error };
}

/** Probe every known CLI once per TTL. Concurrent callers share the in-flight probe. */
export function probeProviders({ refresh = false, now = Date.now(), execImpl = execFile, resolveImpl = resolveExecutable } = {}) {
  return Promise.all(
    [...Object.keys(PROBE_COMMANDS), ...[...customProviders().values()].filter((c) => c.launch).map((c) => c.id)].map((p) => {
      const hit = probeCache.get(p);
      if (!refresh && hit && now - hit.at < PROBE_TTL_MS) return hit.value;
      const value = probeOne(p, { execImpl, resolveImpl });
      probeCache.set(p, { at: now, value });
      value.then((v) => { if (probeCache.get(p)?.value === value) probeSeen.set(p, v); }, () => {});
      return value;
    }),
  );
}

// ---------------------------------------------------------------- offered-model probe (idea-403)
// Providers whose CLI has a cheap list command: provider -> args after the executable. Output is `<id>	<label>` per line
// (agy prints a "Fetching available models..." header, which has no tab and is skipped).
export const MODEL_LIST_COMMANDS = Object.fromEntries(PROVIDER_IDS.filter((id) => REGISTRY_PROVIDERS[id].listModels).map((id) => [id, [...REGISTRY_PROVIDERS[id].listModels]]));
const MODEL_PROBE_TTL_MS = 30 * 60_000;
const MODEL_PROBE_FAIL_TTL_MS = 60_000; // negative cache: a failing CLI is not respawned on every request
const MODEL_PROBE_TIMEOUT_MS = 15_000;

let modelProbeRuns = 0;
export const modelProbeStats = () => ({ runs: modelProbeRuns });
export const clearModelProbeCache = () => modelProbeCache.clear();

/** Parse `<id>	<label>` lines (ANSI stripped, deduped, header/noise lines without a tab dropped). */
export function parseModelList(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split(/\r?\n/)) {
    const [id, ...rest] = raw.split("\t");
    const mid = id.trim();
    if (!rest.length || !/^[A-Za-z0-9][\w.:/@+-]*$/.test(mid) || seen.has(mid)) continue;
    seen.add(mid);
    out.push({ id: mid, label: rest.join(" ").trim() || mid });
  }
  return out;
}

function runModelList(file, args, execImpl, timeout) {
  return new Promise((resolve) => {
    execImpl(file, args, { shell: false, windowsHide: true, timeout, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) return resolve({ ok: false, error: String(err.killed ? `timed out after ${timeout}ms` : err.message ?? err).split("\n")[0].slice(0, 160) });
      const models = parseModelList(stdout);
      resolve(models.length ? { ok: true, models } : { ok: false, error: "no models in CLI output" });
    });
  });
}

async function probeModelsOne(provider, { execImpl, resolveImpl, timeout, now, prev }) {
  modelProbeRuns++;
  let res;
  try {
    const r = resolveImpl(PROBE_COMMANDS[provider]);
    res = await runModelList(r.file, [...r.args, ...MODEL_LIST_COMMANDS[provider]], execImpl, timeout);
  } catch (e) {
    res = { ok: false, error: `${PROBE_COMMANDS[provider]} not found on PATH` };
  }
  if (res.ok) return { models: res.models, source: "probe", at: now };
  // Failed probe: keep the last good list; otherwise the static fallback (empty -> built-in/profile models only).
  return { models: prev?.models ?? [], source: prev?.models?.length ? "cache" : "static", at: prev?.at ?? null, error: res.error };
}

/**
 * Fill each provider's offered-model list from its CLI. Async (execFile), per-provider timeout, cached with a TTL;
 * concurrent callers share the in-flight probe. Resolves { [provider]: { models, source: probe|cache|static, at, error? } }.
 */
export async function probeModelLists({ refresh = false, now = Date.now(), execImpl = execFile, resolveImpl = resolveExecutable, timeout = MODEL_PROBE_TIMEOUT_MS } = {}) {
  const out = {};
  await Promise.all(Object.keys(MODEL_LIST_COMMANDS).map(async (p) => {
    const hit = modelProbeCache.get(p);
    const ttl = hit?.value?.source === "probe" ? MODEL_PROBE_TTL_MS : MODEL_PROBE_FAIL_TTL_MS;
    if (hit && (hit.inflight || (!refresh && hit.value && now - hit.at < ttl))) {
      out[p] = hit.inflight ? await hit.inflight : hit.value;
      return;
    }
    const inflight = probeModelsOne(p, { execImpl, resolveImpl, timeout, now, prev: hit?.value });
    modelProbeCache.set(p, { at: hit?.at ?? 0, value: hit?.value, inflight });
    const value = await inflight;
    modelProbeCache.set(p, { at: now, value }); // a failure is cached too (value.at keeps the last-good time)
    out[p] = value;
  }));
  return out;
}
export { cachedModelLists };

// ---------------------------------------------------------------- settings (~/.vibesquad/settings.json "runner" key)
const settingsPath = (home) => join(home || vibesquadHome(), "settings.json");

function readRawSettings(home) {
  const res = readJsonFileWithBom(settingsPath(home), { label: "~/.vibesquad/settings.json", fallback: {}, recordWarning: false, rewriteBom: false });
  return res.ok && res.data && typeof res.data === "object" && !Array.isArray(res.data) ? res.data : {};
}

/** Like readRawSettings but refuses (throws) when the file exists and is unreadable, so a save never clobbers it. */
function readRawSettingsForSave(home) {
  const res = readJsonFileWithBom(settingsPath(home), { label: "~/.vibesquad/settings.json", fallback: {}, recordWarning: false, rewriteBom: false });
  // SETTINGS_UNREADABLE (user-settings.mjs parity): an owner-fixable 409 whose message is ours and path-free (res.error has no path).
  const refuse = (msg) => Object.assign(new Error(msg), { code: "SETTINGS_UNREADABLE", status: 409 });
  if (res.exists && !res.ok) throw refuse(`refusing to save: settings.json exists but is not valid JSON (${res.error}). Fix or remove it first.`);
  if (res.exists && !(res.data && typeof res.data === "object" && !Array.isArray(res.data))) throw refuse("refusing to save: settings.json is not a JSON object");
  return res.data && typeof res.data === "object" ? res.data : {};
}

const strList = (v) => (Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim()).filter(Boolean))] : []);

// Periodic Opus + Gemini usage review cadence (usa-7). Off means "never auto-run"; manual Run now still works.
export const USAGE_REVIEW_INTERVALS = ["off", "6h", "12h", "1d", "3d", "5d", "2w"];
const USAGE_REVIEW_DEFAULT_INTERVAL = "1d";
// Per-reviewer one-shot timeout (T2/idea-399: Gemini timed out at 60s on 9 of the last 11 runs; payload ~31k chars is normal).
export const USAGE_REVIEW_DEFAULT_TIMEOUT_MS = 180_000;
const USAGE_REVIEW_TIMEOUT_RANGE = [10_000, 900_000];
const USAGE_REVIEW_INTERVAL_MS = {
  "6h": 6 * 3600_000,
  "12h": 12 * 3600_000,
  "1d": 24 * 3600_000,
  "3d": 3 * 24 * 3600_000,
  "5d": 5 * 24 * 3600_000,
  "2w": 14 * 24 * 3600_000,
};
/** Interval label -> milliseconds; "off" (and anything unknown) -> null. */
export function intervalMs(interval) {
  return typeof interval === "string" && Object.prototype.hasOwnProperty.call(USAGE_REVIEW_INTERVAL_MS, interval)
    ? USAGE_REVIEW_INTERVAL_MS[interval]
    : null;
}

/** Normalise the editable runner block. Unknown keys are dropped; shapes are forced. */
export function normalizeRunnerSettings(raw) {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const providers = {};
  for (const [k, v] of Object.entries(r.providers ?? {})) {
    if (!v || typeof v !== "object") continue;
    const id = canon(String(k));
    const entry = {};
    if (typeof v.enabled === "boolean") entry.enabled = v.enabled;
    if (typeof v.command === "string" && v.command.trim()) entry.command = v.command.trim();
    const models = strList(v.models);
    if (models.length) entry.models = models;
    const modes = strList(v.modes);
    if (modes.length) entry.modes = modes;
    if (typeof v.defaultModel === "string" && v.defaultModel.trim()) entry.defaultModel = v.defaultModel.trim();
    if (typeof v.defaultMode === "string" && v.defaultMode.trim()) entry.defaultMode = v.defaultMode.trim();
    if (Object.keys(entry).length) providers[id] = entry;
  }
  const interval = USAGE_REVIEW_INTERVALS.includes(r.usageReview?.interval) ? r.usageReview.interval : USAGE_REVIEW_DEFAULT_INTERVAL;
  const t = Number(r.usageReview?.timeoutMs);
  const timeoutMs = Number.isFinite(t) && t >= USAGE_REVIEW_TIMEOUT_RANGE[0] && t <= USAGE_REVIEW_TIMEOUT_RANGE[1] ? Math.round(t) : USAGE_REVIEW_DEFAULT_TIMEOUT_MS;
  const ct = Number(r.creditGuard?.thresholdUsd);
  const thresholdUsd = r.creditGuard?.thresholdUsd !== undefined && r.creditGuard?.thresholdUsd !== null && r.creditGuard?.thresholdUsd !== "" && Number.isFinite(ct) && ct >= 0
    ? ct
    : DEFAULT_CREDIT_THRESHOLD_USD;
  return { providers, usageReview: { interval, timeoutMs }, creditGuard: { thresholdUsd } };
}

export function loadRunnerSettings(home) {
  return normalizeRunnerSettings(readRawSettings(home).runner);
}

/**
 * Merge a patch into settings.json's `runner` key; every other top-level key is preserved untouched.
 * A provider present in the patch REPLACES the saved one (so empty models/modes or blank defaults clear them);
 * `null` resets the provider; providers absent from the patch are untouched.
 */
export function saveRunnerSettings(patch, home) {
  const raw = readRawSettingsForSave(home);
  const current = normalizeRunnerSettings(raw.runner);
  const incoming = normalizeRunnerSettings(patch);
  const providers = { ...current.providers };
  for (const id of Object.keys(patch?.providers ?? {})) {
    const cid = canon(id);
    if (patch.providers[id] === null) delete providers[cid]; // explicit reset
    else if (patch.providers[id] && typeof patch.providers[id] === "object") {
      if (incoming.providers[cid]) providers[cid] = incoming.providers[cid];
      else delete providers[cid]; // everything cleared
    }
  }
  const usageReview = patch && patch.usageReview && typeof patch.usageReview === "object"
    ? { interval: "interval" in patch.usageReview ? incoming.usageReview.interval : current.usageReview.interval,
        timeoutMs: "timeoutMs" in patch.usageReview ? incoming.usageReview.timeoutMs : current.usageReview.timeoutMs }
    : current.usageReview;
  const creditGuard = patch && patch.creditGuard && typeof patch.creditGuard === "object"
    ? { thresholdUsd: "thresholdUsd" in patch.creditGuard ? incoming.creditGuard.thresholdUsd : current.creditGuard.thresholdUsd }
    : current.creditGuard;
  const next = { ...raw, runner: { ...(raw.runner && typeof raw.runner === "object" ? raw.runner : {}), providers, usageReview, creditGuard } };
  writeSettingsAtomic(settingsPath(home), next);
  return normalizeRunnerSettings(next.runner);
}

// ---------------------------------------------------------------- catalog
function profileList(home) {
  const file = getProfilesPath(home ? join(home, "profiles.json") : undefined);
  const res = readJsonFileWithBom(file, { fallback: null, recordWarning: false, rewriteBom: false });
  const raw = res.ok && res.data ? (Array.isArray(res.data) ? res.data : res.data.profiles) : null;
  const list = Array.isArray(raw) ? raw.map(normalizeProfile).filter(Boolean) : [];
  return list.length ? list : DEFAULT_PACK_PROFILES.map(normalizeProfile).filter(Boolean);
}

export function buildCatalog({ probes, home, codexCachePath } = {}) {
  const settings = loadRunnerSettings(home);
  const profiles = profileList(home);
  const disabledPools = disabledFamilies({ profilesPath: getProfilesPath(home ? join(home, "profiles.json") : undefined) });
  const probeBy = new Map((probes ?? []).map((p) => [p.provider, p]));
  const customRunnable = [...customProviders().values()].filter((c) => c.launch);
  const ids = [...new Set([...Object.keys(PROBE_COMMANDS), ...Object.keys(ACP_PROVIDERS), ...customRunnable.map((c) => c.id), ...Object.keys(settings.providers)])];
  const out = {};
  for (const id of ids) {
    if (disabledPools.has(id)) continue;
    const cfg = settings.providers[id] ?? {};
    const models = new Map();
    const usesThinkingSuffixes = Boolean(REGISTRY_PROVIDERS[id]?.modelDrift?.thinkingSuffixes);
    const add = (mid, label, source, description = "", thinkingOptions) => {
      if (!mid || models.has(mid) || disabledPools.has(spawnFamily(id, mid))) return;
      if (usesThinkingSuffixes && registryRow(mid)?.status === "watch") return;
      models.set(mid, {
        id: mid,
        label: label || mid,
        description: description || `from ${source}`,
        source,
        ...(Array.isArray(thinkingOptions) && thinkingOptions.length ? { thinkingOptions } : {}),
      });
    };
    for (const [mid, label] of BASE_MODELS[id] ?? []) add(mid, label, "built-in");
    for (const m of cachedModelLists()[id]?.models ?? []) add(m.id, m.label, "cli probe");
    if (REGISTRY_PROVIDERS[id]?.catalog?.models === "account-cache") { // codex-model-list-refresh: the account catalog file (listed rows), else the typed gpt-6.x fallback
      const c = codexListedModels(codexCachePath ? { path: codexCachePath } : {});
      for (const m of c.models) add(m.id, m.label, c.source, "", m.thinkingOptions);
    }
    for (const p of profiles) if (canon(p.provider) === id && p.model) add(p.model, p.model, `profile ${p.name}`);
    for (const mid of cfg.models ?? []) add(mid, mid, "settings.json");
    for (const m of customProviders().get(id)?.models ?? []) add(m.id, m.id, "providers.custom");
    const modes = new Map();
    const addMode = (mid, label, description = "") => mid && !modes.has(mid) && modes.set(mid, { id: mid, label: label || mid, description });
    for (const [mid, label, d] of BASE_MODES[id] ?? []) addMode(mid, label, d);
    for (const p of profiles) if (canon(p.provider) === id && p.modeId) addMode(p.modeId, p.modeId, `used by profile ${p.name}`);
    for (const mid of cfg.modes ?? []) addMode(mid, mid, "from settings.json");
    const probe = probeBy.get(id);
    const known = Boolean(PROBE_COMMANDS[id]);
    const disabled = cfg.enabled === false;
    out[id] = {
      provider: id,
      label: LABELS[id] ?? customProviders().get(id)?.label ?? id,
      available: !disabled && (probe ? probe.available : !known),
      ...(disabled ? { error: "disabled in settings.json" } : probe && !probe.available ? { error: probe.error } : {}),
      ...(probe?.version ? { version: probe.version } : {}),
      models: [...models.values()].map((m) => ({ ...m, ...(m.id === cfg.defaultModel ? { isDefault: true } : {}) })),
      modes: [...modes.values()],
      ...(cfg.defaultMode ? { defaultMode: cfg.defaultMode } : {}),
    };
  }
  return out;
}

export async function getProviders(opts = {}) {
  const probes = await probeProviders(opts);
  const catalog = buildCatalog({ probes, home: opts.home });
  return { providers: Object.values(catalog).map(({ models, modes, ...p }) => p) };
}
export async function getModels(provider, opts = {}) {
  // The model dropdowns read this: fill the offered list from the CLI first (cached, async, failure keeps the last good list).
  if (MODEL_LIST_COMMANDS[canon(provider)]) await probeModelLists({ refresh: opts.refresh, now: opts.now, execImpl: opts.execImpl, resolveImpl: opts.resolveImpl, ...(opts.modelTimeout ? { timeout: opts.modelTimeout } : {}) });
  const c = buildCatalog({ probes: await probeProviders(opts), home: opts.home })[canon(provider)];
  return c ? { models: c.models, ...(c.available ? {} : { error: c.error }) } : { models: [], error: `unknown provider "${provider}"` };
}
export async function getModes(provider, opts = {}) {
  const c = buildCatalog({ probes: await probeProviders(opts), home: opts.home })[canon(provider)];
  return c ? { modes: c.modes, ...(c.available ? {} : { error: c.error }) } : { modes: [], error: `unknown provider "${provider}"` };
}

// ---------------------------------------------------------------- usage rollups (lazy + incremental)
// Per file we keep the byte offset already folded in and the per-bucket totals. A request stats the directory,
// re-reads only files whose size/mtime moved (and only the new tail), and drops nothing it has already counted.
const usageFiles = new Map(); // path -> { size, mtimeMs, offset, provider, model, lane, role, prevCost, buckets, turns, tail, pass, handoff, title }
// heap-stall-1114: readHandoffs / readAutonomyEntries / readBootSizes re-read and JSON.parsed every vs log (~10 MB) three times per
// /usage request. Each file's parsed lines are now kept slim and grown by the appended bytes only (see logLines).
const logLineFiles = new Map(); // path -> { size, mtimeMs, offset, head, recs: [{ ts, lane, type, text, team, squad }] }
// usa-42: pre-cutover agent logs restored by scripts/usage-import-archive.mjs into <home>/runner/agents-archive/ (read-only here,
// deduped by agent id; live runner/agents wins). The archive is immutable once imported, so its listing is cached per home and
// keyed by the archive dir's mtime: an import adds entries, which moves the dir mtime. While the dir stat matches, a request
// skips the readdir and, once one pass has folded every archived file, every per-file stat too: it reuses the usageFiles
// entries as they are. A moved dir mtime rescans the listing; files already folded with an unchanged size/mtime are not re-read.
const archiveIndex = new Map(); // homeDir -> { mtimeMs, names, folded }
let archiveScans = 0; // listings built (readdir of agents-archive)
let archiveFolds = 0; // per-file stat passes over the archive
export const clearUsageCache = () => { usageFiles.clear(); logLineFiles.clear(); usageResults.clear(); archiveIndex.clear(); squadReposCache = null; repoHeadCheck.clear(); routeRepoCache.clear(); reviewerGitEvidence.clear(); };
let usageReadBytes = 0;
export const usageStats = () => ({ files: usageFiles.size, logFiles: logLineFiles.size, readBytes: usageReadBytes, archive: { scans: archiveScans, folds: archiveFolds, files: [...archiveIndex.values()].reduce((n, a) => n + a.names.length, 0) } });

/** YYYY-MM-DD for a ts, or null when it is not a valid date (never throws). */
const dayOf = (ts) => {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};
const tokenCount = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

function bucketFor(st, day) {
  const key = `${st.provider}|${st.model}|${st.lane}|${st.role}|${day}`;
  let b = st.buckets.get(key);
  if (!b) {
    b = { provider: st.provider, model: st.model, lane: st.lane, role: st.role, day, turns: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    st.buckets.set(key, b);
  }
  return b;
}

import { inputSender } from "./input-provenance.mjs";

const COMPACT_INPUT_RE = /^\s*\/compact\b/i;
// usa-38 EXP3: predecessor wrap-up prompts (lead-handoff.mjs) mark the note/handoff-writing turn. Includes fixed historical
// leading words of retired SOFT_FLAG_NUDGE / BRAINSTORM_WARN_NUDGE (reader-only, server-marked rows only).
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LEGACY_SOFT_FLAG_NUDGE_PREFIX = "Wrap up: stop dispatching";
const LEGACY_BRAINSTORM_WARN_NUDGE_PREFIX = "Context check: you are";
const WRAP_UP_NUDGE_RES = [LEGACY_SOFT_FLAG_NUDGE_PREFIX, WRITE_HANDOFF_PROMPT].map(
  (prompt) => new RegExp(escapeRe(prompt.split(/\s+/).slice(0, 4).join(" ")).replace(/ /g, "\\s+"), "i"),
);

// usa-63 (EXP7b): per-turn trigger classification from real runner/server evidence only.
// Structured runner fields (senderId, owner, resume, origin) take precedence; otherwise only exact anchored server protocol headers match.
export const TURN_TRIGGERS = ["watch", "send", "log-event", "restart-done", "restart-request", "compact", "wrap-up", "idle-kick", "none"];
const WATCH_PING_RE = /^(?:Watch w-[0-9a-f]+ (?:complete\b|finished\b|stall\b)|Verdicts \(read in code from each agent's own )/;
const LOG_EVENT_RE = /^New team log event in lane /;
const RESTART_DONE_RE = new RegExp(`^${escapeRe(DONE_TEXT)}:\\s+the\\s+VS\\s+restart\\s+finished\\b`);
// "Restart request rr-<id> (tip ..." (drain ask) and "... was aborted" notices: server pings that drain leads before a restart.
// Kept apart from restart-done (the lift-your-hold ping): they are the restart's cost on the way in, not on the way out.
const RESTART_REQUEST_RE = /^Restart request rr-[0-9A-Za-z-]+ \(tip /;
const WRAP_UP_TRIGGER_RES = [LEGACY_SOFT_FLAG_NUDGE_PREFIX, WRITE_HANDOFF_PROMPT, LEGACY_BRAINSTORM_WARN_NUDGE_PREFIX].map(
  (prompt) => new RegExp(`^${escapeRe(prompt.split(/\s+/).slice(0, 4).join(" ")).replace(/ /g, "\\s+")}`, "i"),
);
const IDLE_KICK_RE = /^(?:You are idle with open work: |Lane \S+ went idle again on ")/;

/** Classify why a turn started from runner input metadata + exact server protocol headers. Never infers from free-form text. */
export function classifyTurnTrigger(ev, { isFirstInput = false } = {}) {
  if (!ev || typeof ev !== "object") return "none";
  const sender = inputSender(ev);
  if (sender === "resume" || ev.resume === true || ev.origin) return "none";
  if (sender === "owner") {
    // Only explicit owner:true rows are owner sends; unmarked rows are never counted as automatic.
    return ev.owner === true ? "send" : "none";
  }
  if (sender !== "server") return "send"; // an agent send is always `send`, whatever its text says
  if (isFirstInput) return "none";
  const text = typeof ev.text === "string" ? ev.text : "";
  if (text) {
    if (WATCH_PING_RE.test(text)) return "watch";
    if (LOG_EVENT_RE.test(text)) return "log-event";
    if (RESTART_DONE_RE.test(text)) return "restart-done";
    if (RESTART_REQUEST_RE.test(text)) return "restart-request";
    if (COMPACT_INPUT_RE.test(text)) return "compact";
    if (WRAP_UP_TRIGGER_RES.some((re) => re.test(text))) return "wrap-up";
    if (IDLE_KICK_RE.test(text)) return "idle-kick";
  }
  return "none";
}


// ---- usa-44: unit evidence for implementers that ran in the MAIN checkout (cwd is not a `unit-*` worktree), so the
// worktree-basename path in attributeImplementer() can't see them. Folded during the existing event fold (no second pass),
// only for worker runs whose cwd basename is not a unit worktree. Ranked by precision:
//   1. labels.unit on the run (explicit spawn label)                                     -> st.unitLabel
//   2. the work order (first input) assigns it: `vs worktree create <u>` / `branch unit-x`  -> st.unitAssigned (Set)
//   3. the run's own tool calls enter/create it: `cd .../worktrees/<repo>/<u>`, `vs worktree create <u>`,
//      `git checkout|switch [-b|-c] unit-x`                                              -> st.unitWorked (Map name -> calls)
const UNIT_REF_CAP = 12;
const ASSIGN_CREATE_RE = /vs\s+worktree\s+create\s+[`'"]?([A-Za-z0-9][A-Za-z0-9._-]{2,80})/gi;
const ASSIGN_BRANCH_RE = /\bbranch\s+[`'"]?(unit-[A-Za-z0-9._-]{2,80})/gi;
const WORK_PATH_RE = /[\\/]worktrees[\\/][^\\/\s"'`]+[\\/]([A-Za-z0-9][A-Za-z0-9._-]{2,80})(?=[\\/\s"'`;&|)]|$)/gi;
const WORK_GIT_RE = /\bgit\s+(?:checkout|switch)\s+(?:-[bcB]\s+)?[`'"]?(unit-[A-Za-z0-9._-]{2,80})/gi;
const isMainCheckoutWorker = (st) => st.role === "worker" && !/^unit-/i.test(unitNameOfCwd(st.cwd));
const stripName = (n) => n.replace(/[.,;:)\]]+$/, "").toLowerCase();
function foldUnitLabel(st, m) {
  const u = m?.labels?.unit;
  // gated like the other signals (usa-44 R1 M2): a run that already owns a worktree cwd must not also claim a label unit
  if (typeof u === "string" && u.trim() && isMainCheckoutWorker(st)) st.unitLabel = u.trim().toLowerCase();
}
function foldAssignedUnits(st, text) {
  if (typeof text !== "string" || !isMainCheckoutWorker(st)) return;
  // `vs worktree create <u>` is an explicit assignment (strong); `branch unit-x` also matches prose ("branch unit-x is already
  // merged"), so it is only a mention (weak): usa-44 R1 M3.
  for (const [re, key] of [[ASSIGN_CREATE_RE, "unitAssigned"], [ASSIGN_BRANCH_RE, "unitMentioned"]]) {
    const set = (st[key] ??= new Set());
    re.lastIndex = 0;
    for (let m; (m = re.exec(text)) && set.size < UNIT_REF_CAP;) set.add(stripName(m[1]));
  }
}
function foldWorkedUnits(st, input) {
  if (!isMainCheckoutWorker(st)) return;
  const cmd = typeof input?.command === "string" ? input.command : (typeof input?.cmd === "string" ? input.cmd : (typeof input === "string" ? input : ""));
  if (!cmd || cmd.length > 20_000) return;
  const map = (st.unitWorked ??= new Map());
  const inCall = new Set(); // L1: one call counts a unit once, however often the command repeats its path
  for (const re of [WORK_PATH_RE, ASSIGN_CREATE_RE, WORK_GIT_RE]) {
    re.lastIndex = 0;
    for (let m; (m = re.exec(cmd));) inCall.add(stripName(m[1]));
  }
  for (const n of inCall) {
    if (map.has(n) || map.size < UNIT_REF_CAP) map.set(n, (map.get(n) ?? 0) + 1);
    else st.unitWorkedOverflow = true; // L2: a dropped unit means the tallies are no longer a trustworthy ranking
  }
}
/** The single unit a main-checkout run is attributed to (never two): label > the work order's one `worktree create` unit > the
 * unique most-worked unit (>= 2 calls, strictly ahead, no overflow). A unit only mentioned as `branch unit-x` in the work order
 * counts when the tool calls don't point elsewhere. A run that spread over several units stays unattributed (no splitting, no guessing). */
function primaryUnitRef(st) {
  if (st.unitLabel) return st.unitLabel;
  if (st.unitAssigned?.size === 1) return [...st.unitAssigned][0];
  if (st.unitAssigned?.size > 1) return null;
  const w = st.unitWorked && !st.unitWorkedOverflow ? [...st.unitWorked].sort((a, b) => b[1] - a[1]) : [];
  const worked = w.length && w[0][1] >= 2 && (w.length === 1 || w[0][1] > w[1][1]) ? w[0][0] : null;
  if (st.unitMentioned?.size > 1) return null;
  if (st.unitMentioned?.size === 1) {
    const m = [...st.unitMentioned][0];
    if (st.unitWorkedOverflow) return null;
    return !worked || worked === m ? m : null; // tool calls disagree with the prose mention -> ambiguous
  }
  return worked;
}

/** usa-58: a run that implemented several units in turn (one session, `cd <worktree B>` after finishing A) is credited ONE primary
 * unit by primaryUnitRef; the rest of its units used to miss as no-worker-cwd-match. Units it ran >= SECONDARY_UNIT_CALLS tool
 * calls inside (real worktree activity, not a prose mention) are its secondary units. Only used as a last resort, see resolveImplementer. */
const SECONDARY_UNIT_CALLS = 5;
function secondaryUnitRefs(st) {
  if (!st.unitWorked || st.unitWorkedOverflow) return [];
  const primary = primaryUnitRef(st);
  if (!primary) return []; // no primary unit: the run's cost sits on no merge, so it must not be credited to a secondary one either
  return [...st.unitWorked].filter(([n, c]) => c >= SECONDARY_UNIT_CALLS && n !== primary && /^unit-/.test(n)).map(([n]) => n);
}

function foldEvent(st, ev) {
  const t = tsMs(ev.ts);
  if ((ev.type === "tool" || ev.type === "thought") && st.curLine && classifyJobKind(st) === "reviewer") {
    // Codex commentary and Claude text blocks can end without a newline before a tool or thought.
    foldOutputLines(st, "\n", st.lastOutputLineTs);
  }
  if (t !== null) {
    if (st.firstTs === undefined || t < st.firstTs) st.firstTs = t;
    if (st.lastTs === undefined || t > st.lastTs) st.lastTs = t;
    // usa-131 (idea-2908): last real-work event; the `archive`/`unarchive` bookkeeping events are not implementer work (impl_done).
    if (ev.type !== "archive" && ev.type !== "unarchive" && (st.workLastTs === undefined || t > st.workLastTs)) st.workLastTs = t;
  }
  if (ev.type === "created") {
    st.provider = ev.provider ?? st.provider;
    st.model = ev.model ?? st.model;
    st.lane = ev.meta?.lane ?? ev.meta?.labels?.lane ?? st.lane;
    if (ev.cwd !== undefined) st.cwd = ev.cwd;
    if (st.createdAt === undefined && t !== null) st.createdAt = t;
    foldIdentity(st, ev.meta, true);
    foldUnitLabel(st, ev.meta);
    if (ev.meta?.labels?.["vs.restarted-from"]) st.restartedOrResumed = true;
  } else if (ev.type === "resume") {
    st.restartedOrResumed = true;
    st.exitFolded = false;
    st.pendingStopCause = undefined;
    st.lastStopCause = undefined;
  } else if (ev.type === "parked") {
    st.exitFolded = false;
    st.pendingStopCause = undefined;
    st.lastStopCause = undefined;
  } else if (ev.type === "session" && (ev.sessionId || ev.model)) {
    if (st.exitFolded) {
      st.exitFolded = false;
      st.pendingStopCause = undefined;
      st.lastStopCause = undefined;
    }
    if (ev.model) st.model = ev.model;
    // Provider totals survive a resume of the same session. Estimates restart
    // with every ACP process, even if the session id stays the same.
    st.freshMeter = ROUTE_POOLS[spawnFamily(st.provider, st.model)]?.budgetRequired;
    if (st.freshMeter && (!ev.sessionId || ev.sessionId !== st.meterSession)) st.prevCost = 0;
    st.meterSession = st.freshMeter ? ev.sessionId : undefined;
  } else if (ev.type === "meta") {
    // Runner.updateMeta appends { type: "meta", patch: { lane?, labels?, profile? } }.
    const lane = ev.patch?.lane ?? ev.patch?.labels?.lane;
    if (typeof lane === "string" && lane) st.lane = lane;
    foldIdentity(st, ev.patch);
    foldUnitLabel(st, ev.patch);
    if (ev.patch?.labels?.["vs.restarted-from"]) st.restartedOrResumed = true;
  } else if (ev.type === "status") {
    if (t !== null) {
      // queue wait is the pre-start one: a later queued (a follow-up turn behind the cap) must not move the window past the first response
      if (ev.status === "queued") { if (st.queuedAt === undefined && st.firstThoughtTs === undefined && st.firstOutputTs === undefined) st.queuedAt = t; }
      else if ((ev.status === "starting" || ev.status === "running") && st.queuedAt !== undefined && st.queueEndedAt === undefined) st.queueEndedAt = t;
    }
    if (ev.status === "parked" || ev.status === "exited") st.parkedEnd = true; // usa-70: an ended (not just idle) run
    else if (ev.status === "running" || ev.status === "starting" || ev.status === "queued") st.parkedEnd = false;
    if (ev.status === "starting") {
      st.exitFolded = false;
      st.pendingStopCause = undefined;
      st.lastStopCause = undefined;
    }
    // working intervals run from status "running" to "idle"/"parked"/"exited"; an open interval is closed at lastTs.
    if (ev.status === "running") {
      if (st.runningSince === undefined && t !== null) st.runningSince = t;
      if (st.exitFolded) {
        st.exitFolded = false;
        st.pendingStopCause = undefined;
        st.lastStopCause = undefined;
      } else if (st.pendingStopCause && !PROCESS_STOP_CAUSES.has(st.pendingStopCause)) {
        st.pendingStopCause = undefined;
      }
    } else if (WORKING_END_STATUSES.has(ev.status)) {
      if (st.runningSince !== undefined && t !== null) {
        st.workingMs += Math.max(0, t - st.runningSince);
        st.runningSince = undefined;
      }
      if (ev.status === "idle" && st.pendingStopCause && st.pendingStopCause !== "review-timeout" && !PROCESS_STOP_CAUSES.has(st.pendingStopCause)) {
        st.pendingStopCause = undefined;
      }
    }
  } else if (ev.type === "cancel") {
    const reason = typeof ev.reason === "string" && ev.reason.trim() ? ev.reason.trim() : "cancel";
    if (!st.pendingStopCause || st.pendingStopCause === "cancel") st.pendingStopCause = reason;
  } else if (ev.type === "archive") {
    st.pendingStopCause = "archive";
  } else if (ev.type === "unarchive") {
    if (st.pendingStopCause === "archive") st.pendingStopCause = undefined;
  } else if (ev.type === "exit" || ev.type === "error") {
    if (st.provider === CODEX_PROVIDER) {
      st.turnReviewVerdicts = undefined;
      st.reviewCitations = undefined;
      st.curLine = "";
    }
    if (ev.type === "error" && ev.code === "REVIEW_TIMEOUT") st.pendingStopCause = "review-timeout";
    else if (ev.type === "error" && (ev.code === "ATTESTED_MODEL_MISMATCH" || ev.code === "ATTESTED_MODEL_UNVERIFIED")) st.pendingStopCause = "attested-mismatch";
    let exitStopCause = "";
    if (ev.type === "exit") {
      if (typeof ev.profile === "string" && ev.profile.trim() && !st.profile) {
        const raw = ev.profile.trim();
        st.profile = PROFILE_NAME_BY_ID.get(raw) ?? raw;
      }
      const evStop = (typeof ev.stoppedBy === "string" && ev.stoppedBy.trim())
        || (typeof ev.reason === "string" && ev.reason.trim())
        || "";
      exitStopCause = evStop || st.pendingStopCause || (st.exitFolded ? (st.lastStopCause ?? "") : "");
      if (exitStopCause) st.lastStopCause = exitStopCause;
      else if (!st.exitFolded) st.lastStopCause = undefined;
      st.pendingStopCause = undefined;
      st.exitFolded = true;
    }
    st.curTools = undefined; // usa-40 R1 M3: a failed turn's tools must not leak into the next turn
    st.curTurnDispatched = false;
    st.curTrigger = "none";
    st.hasTurnTrigger = false;
    st.exited = true;
    if (t !== null) st.exitTs = t;
    if (ev.type === "error" || ev.error != null || (ev.code != null && ev.code !== 0)) {
      st.exitError = true;
      st.errors = (st.errors ?? 0) + 1;
      const stderrTail = typeof ev.stderr === "string" && ev.stderr.trim() ? formatStderrTail([ev.stderr]) : "";
      let msg;
      if (ev.type === "error") {
        const base = ev.message ?? ev.error ?? "";
        msg = base && stderrTail && !String(base).includes("stderr:") ? `${redactStderr(base)} (stderr: ${stderrTail})` : (base ? String(base) : "");
      } else if (ev.error != null) {
        msg = ev.error;
      } else if (ev.code != null && ev.code !== 0) {
        const prefix = `exit code ${ev.code}${exitStopCause ? ` (stopped by ${exitStopCause})` : ""}`;
        if (stderrTail) {
          const room = Math.max(0, 200 - prefix.length - ": stderr: ".length);
          msg = room > 0 ? `${prefix}: stderr: ${clipRedacted(stderrTail, room, "tail")}` : prefix;
        } else if (st.lastError && /^error_during_execution\b/i.test(st.lastError)) {
          msg = `${prefix} after: ${st.lastError}`;
        } else {
          msg = prefix;
        }
      } else {
        msg = "";
      }
      if (msg) { st.lastError = clipRedacted(String(msg), 200, "head"); st.lastErrorTs = t; }
    }
    if (st.runningSince !== undefined && t !== null) {
      st.workingMs += Math.max(0, t - st.runningSince);
      st.runningSince = undefined;
    }
  } else if (ev.type === "input") {
    st.curTools = undefined; // usa-40 R1 M3: tools belong to the turn that follows its prompt
    st.curTurnDispatched = false;
    if (st.msgVerdict === "PASS") st.priorPass = true;
    else if (st.msgVerdict === "FAIL" || st.msgVerdict === "BLOCKED") st.priorPass = false;
    // L4: an env-stop BLOCKED survives follow-up turns that carry no verdict line; any PASS/FAIL verdict clears it.
    if (st.msgVerdict === "BLOCKED") st.priorBlocked = true;
    else if (st.msgVerdict === "PASS" || st.msgVerdict === "FAIL") st.priorBlocked = false;
    const isFirstInput = !st.inputSeen;
    if (isFirstInput) { st.inputSeen = true; foldAssignedUnits(st, ev.text); } // usa-44: the work order is the first input
    if (!ev.steerOnly || !st.hasTurnTrigger) {
      st.curTrigger = classifyTurnTrigger(ev, { isFirstInput });
      st.hasTurnTrigger = true;
    }
    st.firstLine = ""; // a new prompt starts a new assistant message; echoed prompt text never counts
    st.firstLineDone = false;
    st.lastLine = "";
    st.curLine = "";
    st.reviewCitations = undefined;
    st.turnReviewVerdicts = undefined;
    st.msgVerdict = null;
    st.pass = st.priorPass;
    if (typeof ev.text === "string" && COMPACT_INPUT_RE.test(ev.text)) st.compactPending = { costUsd: 0, inputTokens: 0, outputTokens: 0 };
    if (inputSender(ev) === "server" && typeof ev.text === "string" && WRAP_UP_NUDGE_RES.some((re) => re.test(ev.text))) st.wrapUpPending = true;
    if (!st.roleOnly && typeof ev.text === "string" && /^\s*(?:ROLE:\s*reviewer\b|You are (?:acting as )?a READ-ONLY\b)/i.test(ev.text)) {
      st.roleOnly = true;
    }
  } else if (ev.type === "thought") {
    if (st.firstThoughtTs === undefined && t !== null) st.firstThoughtTs = t;
  } else if (ev.type === "compacted") {
    st.compactions = (st.compactions ?? 0) + 1;
    if (st.compactPending) st.compactPending.compacted = true;
    const before = tokenCount(ev.before), after = tokenCount(ev.after);
    if (before && after) st.compactSavedTokens = (st.compactSavedTokens ?? 0) + Math.max(0, before - after);
  } else if (ev.type === "output") {
    if (st.firstOutputTs === undefined && t !== null) st.firstOutputTs = t;
    if (typeof ev.text === "string") {
      foldOutputLines(st, ev.text, t);
      if (ev.text) st.lastOutputLineTs = t;
      st.msgVerdict = messageVerdict(st);
      st.pass = st.msgVerdict === "FAIL" || st.msgVerdict === "BLOCKED" ? false : (st.priorPass || st.msgVerdict === "PASS");
    }
  } else if (ev.type === "tool") {
    if ((st.role === "lead" || st.role === "brainstorm") && ev.phase === "call") (st.curTools ??= []).push({ name: ev.name, input: ev.input });
    else if (ev.phase === "call" && st.role === "worker") foldWorkedUnits(st, ev.input);
    if (ev.phase === "call" && st.handoff && !st.catchupDone && isDispatchTool({ name: ev.name, input: ev.input })) {
      st.curTurnDispatched = true;
    }
  } else if (ev.type === "usage") {
    // Window-only re-emission from Claude result.modelUsage repeats the latest breakdown for fold projection; never double-count it.
    if (ev.windowOnly === true) return;
    // Adapter usage events (claude: per-call input/output tokens). ACP's contextTokens is a running size, not a delta: ignored.
    const inT = tokenCount(ev.inputTokens);
    const outT = tokenCount(ev.outputTokens);
    const day = dayOf(ev.ts ?? Date.now());
    if (day && (inT || outT)) {
      const b = bucketFor(st, day);
      b.inputTokens += inT;
      b.outputTokens += outT;
      const cacheRead = ev.cacheReadTokens ?? ev.cachedReadTokens;
      const cacheWrite = ev.cacheWriteTokens ?? ev.cachedWriteTokens;
      const read = tokenCount(cacheRead);
      const write = tokenCount(cacheWrite);
      // ACP totals include cache reads and writes. Only infer fresh input when the event supplies a cache split.
      const fresh = cacheRead != null || cacheWrite != null ? Math.max(0, inT - read - write) : 0;
      const freshAdd = tokenCount(ev.freshInputTokens ?? fresh);
      b.freshInputTokens += freshAdd;
      b.cacheReadTokens += read;
      b.cacheWriteTokens += write;
      // usa-128 r2: fresh + cacheRead + cacheWrite == input holds only for events whose split is supplied AND adds up. Everything else
      // (no split: context-size/compact events, ACP; clamped: read+write > input) is split-inexact and reported separately, never hidden.
      if (inT > 0) {
        const supplied = cacheRead != null || cacheWrite != null || ev.freshInputTokens != null;
        if (supplied && freshAdd + read + write === inT) b.splitExactInputTokens = (b.splitExactInputTokens ?? 0) + inT;
        else { b.splitInexactInputTokens = (b.splitInexactInputTokens ?? 0) + inT; b.splitInexactSplitSum = (b.splitInexactSplitSum ?? 0) + freshAdd + read + write; }
      }
    }
    // real claude /compact emits no usage before `compacted`; the turn's usage is the adapter's post_tokens one right after it
    if (st.compactPending) { st.compactPending.inputTokens += inT; st.compactPending.outputTokens += outT; }
  } else if (ev.type === "meter_start") {
    // Reserve an unknown turn before dispatch. A crash can leave no terminal
    // event at all. A later prompt must never clear an earlier interruption.
    const day = dayOf(ev.ts ?? Date.now());
    if (day && ev.meterId) {
      const bucket = bucketFor(st, day);
      bucket.unpricedTurns = (bucket.unpricedTurns ?? 0) + 1;
      const key = "start:" + ev.meterId;
      (st.unknownMeters ??= new Map()).set(key, bucket);
      st.pendingMeter = { id: ev.meterId, bucket, key };
    }
  } else if (ev.type === "turn_done" || ev.type === "meter_interrupted") {
    const publishReview = st.provider !== CODEX_PROVIDER || (ev.type === "turn_done" && ev.stopReason !== "cancelled");
    if (publishReview && st.curLine && st.curLine.trim()) {
      noteVerdictLine(st, st.curLine.trim(), t); // usa-60: a final verdict line often has no trailing newline
      if (classifyJobKind(st) === "reviewer") noteReviewCitations(st, st.curLine);
    }
    const turnVerdicts = publishReview ? st.turnReviewVerdicts : undefined;
    if (st.provider === CODEX_PROVIDER && turnVerdicts?.size) {
      const list = (st.verdictLines ??= []);
      for (const verdict of turnVerdicts) {
        if (!list.includes(verdict) && list.length < MAX_VERDICT_LINES) list.push(verdict);
      }
    }
    const citedVerdict = turnVerdicts?.size === 1 ? turnVerdicts.values().next().value : null;
    if (citedVerdict?.verdict === "FAIL" && st.reviewCitations?.size) citedVerdict.files ??= [...st.reviewCitations];
    st.reviewCitations = undefined;
    st.turnReviewVerdicts = undefined;
    // claude reports a session-cumulative total_cost_usd; a lower value means a fresh process, so count it whole.
    if (st.freshMeter && ev.costEstimated) st.prevCost = 0;
    st.freshMeter = false;
    const c = Number(ev.costUsd);
    let delta = 0;
    const hasCost = Number.isFinite(c) && c >= 0;
    if (hasCost) {
      delta = c >= st.prevCost ? c - st.prevCost : c;
      st.prevCost = c;
    }
    // usa-38 EXP3: the very first completed turn's cost delta is the successor takeover cost (vs.handoff-from); a wrap-up
    // nudge marks the predecessor's note-writing turn. Only record firstTurnCostUsd when the turn actually carried a cost,
    // so a no-cost turn_done (e.g. agy/gemini) never reads as $0 and dilutes the successor mean.
    if (st.turns === 0 && st.firstTurnCostUsd === undefined && hasCost) st.firstTurnCostUsd = delta;
    if (st.wrapUpPending) {
      st.wrapUpCostUsd = (st.wrapUpCostUsd ?? 0) + delta;
      st.wrapUpTurns = (st.wrapUpTurns ?? 0) + 1;
      st.wrapUpPending = false;
    }
    if (st.compactPending && !st.compactPending.compacted) {
      st.compactPending.inputTokens = 0; st.compactPending.outputTokens = 0; // /compact arrived mid-turn: this turn_done closes the prior turn, not the compaction
    } else if (st.compactPending) { // the turn after `compacted`: its cost + tokens are the compaction's
      st.compactCostUsd = Math.round(((st.compactCostUsd ?? 0) + delta) * 1e6) / 1e6;
      st.compactInputTokens = (st.compactInputTokens ?? 0) + st.compactPending.inputTokens;
      st.compactOutputTokens = (st.compactOutputTokens ?? 0) + st.compactPending.outputTokens;
      st.compactPending = undefined;
    }
    const turnTools = st.curTools ?? [];
    st.curTools = undefined;
    const dispatched = !!st.curTurnDispatched;
    st.curTurnDispatched = false;
    const trigger = st.curTrigger ?? "none";
    st.curTrigger = "none";
    st.hasTurnTrigger = false;
    const day = dayOf(ev.ts ?? Date.now());
    if (!day) return; // invalid ts: skip the event (prevCost already advanced so later deltas stay right)
    // usa-63 (Per3): postHandoff = successor catch-up turns (first turn up to and including first dispatch, capped at POST_HANDOFF_CAP).
    // Predecessor lingering turns after handoff-successor are tracked separately as postHandoffPredecessor.
    // successorLifetime preserves the full lifetime of vs.handoff-from successors as a separate field.
    const turnNum = st.turns + 1;
    const postHandoffPredecessor = Boolean(st.handedOff);
    let postHandoff = false;
    if (st.handoff && !st.catchupDone && !postHandoffPredecessor) {
      if (turnNum <= POST_HANDOFF_CAP) {
        postHandoff = true;
        if (dispatched) {
          st.catchupDone = true;
        } else if (turnNum === POST_HANDOFF_CAP) {
          st.catchupDone = true;
          st.catchupCapped = true;
        }
      } else {
        st.catchupDone = true;
      }
    }
    const successorLifetime = Boolean(st.handoff);
    const tt = (st.turnTriggers ??= new Map());
    const tk = `${trigger}|${postHandoff ? 1 : 0}|${postHandoffPredecessor ? 1 : 0}|${successorLifetime ? 1 : 0}`;
    let ttb = tt.get(tk);
    if (!ttb) { ttb = { trigger, postHandoff, postHandoffPredecessor, successorLifetime, turns: 0, costUsd: 0 }; tt.set(tk, ttb); }
    ttb.turns += 1;
    ttb.costUsd += delta;
    // usa-40 R1 L5 / usa-63: record per-turn tool classification signals for lead/brainstorm so ?leadLongThreshold=N can slice at any threshold.
    if (st.role === "lead" || st.role === "brainstorm") {
      const waiting = turnTools.length > 0 && turnTools.every(isWaitTool);
      const productive = !waiting && turnTools.some(isProductiveTool);
      const sigs = waiting ? [] : turnTools.filter((t) => t.input !== undefined && !isWaitTool(t)).map(toolSig);
      (st.leadTurns ??= []).push({ turn: st.turns + 1, costUsd: delta, waiting, productive, sigs });
    }
    const b = bucketFor(st, day);
    b.turns += 1;
    if (ev.meterId && st.pendingMeter?.id === ev.meterId) {
      st.pendingMeter.bucket.unpricedTurns--;
      st.unknownMeters.delete(st.pendingMeter.key);
      st.pendingMeter = undefined;
    }
    // An interrupted turn's last cumulative cost may omit the final call.
    if ((ev.type === "meter_interrupted" || !Number.isFinite(ev.costUsd) || ev.costUsd < 0) && ROUTE_POOLS[spawnFamily(st.provider, st.model)]?.budgetRequired) {
      b.unpricedTurns = (b.unpricedTurns ?? 0) + 1;
      (st.unknownMeters ??= new Map()).set("end:" + (ev.meterId ?? ev.seq ?? st.turns), b);
    }
    b.costUsd += delta;
    st.turns += 1;
  }
}

const PROFILE_NAME_BY_ID = new Map(DEFAULT_PACK_PROFILES.map((p) => [p.id, p.name]));

const UNLABELED_FAMILY = "unlabeled";
const familyKeyOf = (f) => (typeof f === "string" && f ? f : UNLABELED_FAMILY);

/** usa-65: parse quota family from labels["vs.route"] (`family=<f>`). Empty value -> null; odd non-empty values kept verbatim. */
export function parseRouteFamily(route) {
  if (typeof route !== "string" || !route) return null;
  const m = /\bfamily=([A-Za-z0-9_-]+)/.exec(route);
  return m ? m[1] : null;
}

/** idea-2759: the stakes a label actually logs, or undefined. Explicit stakes wins; else vs.route `stakes=<s>` or a bare valid value.
 * An invalid/absent stakes= is NOT a logged "normal" (the summary still defaults stakes to "normal" but stakesLogged stays false). */
export function parseLoggedStakes(explicit, rawRoute) {
  const valid = (v) => (typeof v === "string" && STAKES_VALUES.includes(v.trim()) ? v.trim() : undefined);
  if (typeof explicit === "string" && explicit) return valid(explicit);
  if (typeof rawRoute !== "string" || !rawRoute) return undefined;
  const m = /\bstakes=([A-Za-z0-9_-]+)(?=\s|$|[,;|])/.exec(rawRoute);
  return m ? valid(m[1]) : valid(rawRoute);
}

/** Role (brainstorm|lead|worker), handoff marker, title and profile ride on created.meta / meta.patch. */
function foldIdentity(st, m, created = false) {
  if (!m) return;
  if (typeof m.role === "string" && m.role) st.role = m.role.replace(/^(?:former|old|retired)-/i, ""); // usa-56: retired roles ("former-lead") fold into the live role at the source
  if (typeof m.labels?.["vs.handoff-from"] === "string") st.handoff = true;
  if (typeof m.labels?.["handoff-successor"] === "string" && m.labels["handoff-successor"]) st.handedOff = true;
  const title = m.title ?? m.labels?.job;
  const reviewBranch = m.labels?.["vs.review-branch"] ?? m.labels?.branch;
  if (typeof reviewBranch === "string" && reviewBranch.trim()) st.reviewBranch = reviewBranch.trim();
  const reviewTip = m.labels?.["vs.review-tip"];
  if (typeof reviewTip === "string" && /^[0-9a-f]{40}$/i.test(reviewTip)) st.reviewTip = reviewTip.toLowerCase();
  const labels = m.labels;
  if (labels) {
    const stamp = st.reviewStamp;
    const base = labels["vs.review-base"];
    const branch = labels["vs.review-branch"];
    const labelBranch = typeof labels.branch === "string" ? labels.branch.replace(/^origin\//, "") : undefined;
    const requests = REVIEW_RANGE_LABEL_KEYS.map((key) => labels[key]).filter((value) => value !== undefined);
    if (stamp) {
      if ((base !== undefined && base !== stamp.base) || (reviewTip !== undefined && reviewTip !== stamp.tip)
        || (branch !== undefined && branch !== stamp.branch) || (labels.branch !== undefined && labelBranch !== stamp.branch)
        || requests.some((value) => value !== stamp.request)) stamp.conflict = true;
    } else if (created && typeof base === "string" && SHA_RE.test(base) && typeof reviewTip === "string" && SHA_RE.test(reviewTip)
      && typeof branch === "string" && branch) {
      // The runner's protected spawn labels are the resolved endpoints. Caller-supplied range aliases can only corroborate them.
      st.reviewStamp = { base, tip: reviewTip, branch, request: requests[0],
        conflict: (labels.branch !== undefined && labelBranch !== branch) || new Set(requests).size > 1 };
    }
  }
  if (typeof title === "string" && title) st.title = title;
  const rawProfile = typeof m.profile === "string" && m.profile ? m.profile : (typeof m.labels?.profile === "string" && m.labels.profile ? m.labels.profile : undefined);
  if (rawProfile) st.profile = PROFILE_NAME_BY_ID.get(rawProfile) ?? rawProfile;
  const team = m.team ?? m.labels?.team;
  if (m.labels?.[RESPAWN_OF_LABEL]) st.respawnOf = true;
  if (typeof team === "string" && team) st.team = team;
  // usa-34: workflow arm label (created.meta.labels.wf / meta.patch.labels.wf), stamped at dispatch by wf-label.mjs.
  const wfLabel = typeof m.labels?.wf === "string" ? normalizeWfLabel(m.labels.wf) : "";
  if (wfLabel) st.wfLabel = wfLabel;
  // usa-29: stakes (route label) + digest marker (identity.mjs isDigestAgent labels) ride the same meta.
  // vs.route is "stakes=<s> model=<m> effort=<e> reason=<r>" (agent-duties.ts); an explicit stakes/labels.stakes always wins.
  const rawRoute = typeof m.labels?.["vs.route"] === "string" ? m.labels["vs.route"] : undefined;
  const parsedStakes = parseLoggedStakes(m.stakes ?? m.labels?.stakes, rawRoute);
  if (parsedStakes && (st.stakes === undefined || (typeof (m.stakes ?? m.labels?.stakes) === "string" && (m.stakes ?? m.labels?.stakes)))) st.stakes = parsedStakes;
  // usa-65: quota family on vs.route (`family=<f>`); empty/absent leaves st.family unset, odd values kept verbatim.
  const routeFamily = parseRouteFamily(rawRoute);
  if (routeFamily) st.family = routeFamily;
  // usa-80: the spawn reason + role on vs.route (`why=failover|soft|all-capped`, `role=<key>`) feed the provider rows' failover counts. No new event.
  if (rawRoute !== undefined) {
    const why = routeWhy(rawRoute);
    if (why) st.routeWhy = why;
    const rr = /(?:^|\s)role=([A-Za-z0-9_-]+)/.exec(rawRoute)?.[1];
    if (rr && rr !== "-") st.routeRole = rr.toLowerCase();
    const rt = /(?:^|\s)tier=([A-Za-z0-9_-]+)/.exec(rawRoute)?.[1];
    if (rt && rt !== "-") st.routeTier = rt.toLowerCase();
    // idea-2743: `shadow=<diff>` = a legacy-name spawn whose walk landed differently from resolveRoute's replay.
    const sh = /(?:^|\s)shadow=(\S+)/.exec(rawRoute)?.[1];
    if (sh) st.routeShadow = sh;
  }
  // usa-66: arm pick labels (exp6-arm.mjs vs.arm / vs.arm-reason) carried onto merged unit rows.
  const rawArm = typeof m.labels?.[ARM_LABEL] === "string" ? m.labels[ARM_LABEL].trim() : "";
  if (rawArm) st.arm = rawArm;
  const rawArmReason = typeof m.labels?.[ARM_REASON_LABEL] === "string" ? m.labels[ARM_REASON_LABEL].trim() : "";
  if (rawArmReason) st.armReason = rawArmReason;
  if (m.role === "digest" || m.labels?.role === "digest" || m.labels?.digest || m.labels?.digestFor || m.labels?.digestTurn) st.digest = true;
}

const DIGEST_PROFILE_RE = /^Pre-check\b/i;
const REVIEWER_PROFILE_RE = /^(?:Review|Check|Audit|UX Review(?:er)?)\b/i;
const SCOUT_PROFILE_RE = /^(?:Scout|Art Director|Planner|Spec)\b/i;
const REVIEWER_WORD_RE = /\b(?:re-?review|reviewer)\b/i;
const REVIEW_ROLE_RE = /(?:^|[:\s])review(?:\s|$)/i;
/**
 * idea-677: a title is "<unit> · <role part>". A bare "review" only marks a reviewer in the role part (after the last "·"), so an
 * implementer whose unit slug words contain "review" ("Per T2 review stdin · implement") stays an implementer. "reviewer" /
 * "re-review" count anywhere; a title with no "·" is all role part.
 */
function isReviewerTitle(title) {
  const t = String(title || "");
  if (/\breview\s+fix/i.test(t)) return false;
  if (REVIEWER_WORD_RE.test(t)) return true;
  const i = t.lastIndexOf("·");
  return REVIEW_ROLE_RE.test(i >= 0 ? t.slice(i + 1) : t);
}

/** usa-29: strip the trailing effort suffix so "gemini-4-neon-medium" and "gemini-4-neon" are one model row. */
const baseModel = (m) => String(m || "unknown").replace(/-(?:low|medium|high|xhigh|max)$/i, "");

/**
 * usa-29 jobKind (implementer|reviewer|digest|scout|lead|brainstorm), derived in this order:
 *   role brainstorm|lead            -> "brainstorm" | "lead"
 *   digest marker (role/labels)     -> "digest";  profile "Pre-check ..." -> "digest"
 *   profile Review|Check|Audit|UX Review(er), a READ-ONLY reviewer prompt (roleOnly), or a re-review/reviewer title -> "reviewer"
 *   profile Scout|Art Director|Planner|Spec                                                          -> "scout"
 *   role worker, anything else                                                                       -> "implementer"
 *   no/unknown role, anything else                                                                   -> "scout" (never implementer waste)
 */
function classifyJobKind(st) {
  const role = (st.role || "unknown").replace(/^former-/, ""); // retired roles ("former-lead") keep their kind
  if (role === "brainstorm" || role === "lead") return role;
  const profile = st.profile || "";
  if (st.digest || role === "digest" || DIGEST_PROFILE_RE.test(profile)) return "digest";
  if (REVIEWER_PROFILE_RE.test(profile) || st.roleOnly) return "reviewer";
  const title = st.title || "";
  if (isReviewerTitle(title)) return "reviewer";
  if (SCOUT_PROFILE_RE.test(profile)) return "scout";
  return role === "worker" ? "implementer" : "scout";
}

/** usa-60: recognize whole-line `PASS|FAIL H/M/L <hash>` verdicts (runner-record source of per-unit review
 * outcomes, same line grammar as idea-883 / verdict.mjs). Only lines naming a hex sha are kept (docs targets never match a
 * commit); one entry per (verdict, hash), capped. Whether the run IS a reviewer is decided later (agentV2), not here. */
const MAX_VERDICT_LINES = 60;
function noteVerdictLine(st, line, ts) {
  if (!/PASS|FAIL/.test(line)) return;
  const v = parseVerdictLine(line);
  if (!v || isDocsTarget(v.hash) || !/^[0-9a-f]{7,40}$/i.test(v.hash)) return;
  const list = (st.verdictLines ??= []);
  const turn = (st.turnReviewVerdicts ??= new Set());
  const hash = v.hash.toLowerCase();
  const matches = (x) => x.hash === hash && x.verdict === v.verdict;
  let entry = list.find(matches);
  if (!entry && st.provider === CODEX_PROVIDER) {
    for (const candidate of turn) {
      if (matches(candidate)) { entry = candidate; break; }
    }
  }
  if (!entry) {
    if (list.length >= MAX_VERDICT_LINES || turn.size >= MAX_VERDICT_LINES) return;
    entry = { verdict: v.verdict, hash, ts: ts ?? null };
    // Codex can stream a verdict-shaped line before the prompt returns a runtime error.
    if (st.provider !== CODEX_PROVIDER) list.push(entry);
  }
  turn.add(entry);
}

// Accept path:line references and explicit code-span paths. Save paths only, scoped to a single review turn.
function noteReviewCitations(st, line) {
  if (!line.includes(":") && !line.includes("`")) return;
  const cwd = String(st.cwd ?? "").replaceAll("\\", "/").replace(/\/$/, "");
  const citations = /(?:^|[\s(`\[])((?:[A-Za-z]:)?[\w./@+~\\-]+):\d+|\x60((?:[\w.@+~-]+\/)*[\w@+~-]+\.[\w.-]+)\x60/g;
  for (const match of line.matchAll(citations)) {
    let file = (match[1] ?? match[2]).replaceAll("\\", "/");
    if (cwd && file.startsWith(cwd + "/")) file = file.slice(cwd.length + 1);
    file = file.replace(/^\.\//, "");
    if (/^(?:\/|[A-Za-z]:)|(?:^|\/)\.\.(?:\/|$)/.test(file)) continue;
    const files = (st.reviewCitations ??= new Set());
    if (files.size < 60) files.add(file);
  }
}

/** Incrementally track the first and last non-empty (non-warning) lines of the current assistant message. */
function foldOutputLines(st, chunk, ts = null) {
  let i = 0;
  while (true) {
    const nl = chunk.indexOf("\n", i);
    if (nl < 0) {
      st.curLine = (st.curLine + chunk.slice(i)).slice(-1000);
      if (!st.firstLineDone) st.firstLine = st.curLine.slice(0, 1000);
      break;
    }
    const line = (st.curLine + chunk.slice(i, nl)).trim();
    st.curLine = "";
    if (line && !line.startsWith("⚠")) {
      noteVerdictLine(st, line, ts);
      if (classifyJobKind(st) === "reviewer") noteReviewCitations(st, line);
      if (!st.firstLineDone) { st.firstLine = line.slice(0, 1000); st.firstLineDone = true; }
      st.lastLine = line.slice(0, 1000);
    }
    i = nl + 1;
  }
}

/** idea-655: environment stops (missing lupa dependency, GPU golden mismatch) on a FAIL line are BLOCKED. Narrow on purpose. */
const ENV_STOP_RE = /(?:No module named ['"]?lupa|(?:ModuleNotFound|Import)Error[^\n]{0,40}\blupa|\blupa(?:\s+(?:module|package))?\s+(?:is\s+)?(?:not installed|not found|missing|unavailable)\b|\b(?:no|missing)\s+lupa\s+(?:module|package|dependency|installed)\b|\bGPU golden(?:s)?\s+(?:mismatch|diff)|\bgolden(?:s)?\s+(?:mismatch|diff)[^\n]{0,30}\bGPU)/i;

/** A reported failure wins over a PASS line. Environment stops are classified as BLOCKED (idea-655). */
function lineVerdict(line) {
  if (!line || typeof line !== "string") return null;
  if (reportsFailure(line)) return ENV_STOP_RE.test(line) ? "BLOCKED" : "FAIL";
  if (VERDICT_LINE_PASS_RE.test(line) && /\bPASS\b/.test(line)) return "PASS";
  return null;
}

function messageVerdict(st) {
  const firstV = lineVerdict(st.firstLine);
  const lastLine = st.curLine.trim() && !/^\s*⚠/.test(st.curLine) ? st.curLine.trim() : st.lastLine;
  const lastV = lineVerdict(lastLine);
  if (firstV === "FAIL" || lastV === "FAIL") return "FAIL";
  if (firstV === "BLOCKED" || lastV === "BLOCKED") return "BLOCKED";
  if (firstV === "PASS" || lastV === "PASS") return "PASS";
  return null;
}

function readTail(file, from, to) {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(to - from);
    let n = 0;
    while (n < buf.length) {
      const r = readSync(fd, buf, n, buf.length - n, from + n);
      if (r <= 0) break;
      n += r;
    }
    usageReadBytes += n;
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

const LOG_HEAD_BYTES = 64;
/** Parsed lines of one append-only vs log, cached by (size, mtime) and extended from the last offset; a shrunk or replaced file
 * (first bytes differ) is re-read whole. Unparsable lines and non-objects are dropped, as every reader did before. */
function logLines(file) {
  if (!logView) return readLogLines(file);
  return logView.get(file) ?? [];
}
let logView = null; // path -> recs as they were when the running rollup started (see withLogView); null outside a step
/** Drives `it`, giving every logLines() call inside it the same lines per file. All `files` are read together before the first
 * step: a line is written to a team log and to its lane mirror, and counts from both or from neither. A log that appears later
 * reads as empty. The view is set only while a step runs, so a request that runs during a pause reads the live cache. */
function* withLogView(files, it) {
  const view = new Map(files.map((f) => [f, readLogLines(f).slice()])); // the cache grows its arrays in place
  let value;
  for (;;) {
    const outer = logView;
    let r;
    logView = view;
    try { r = it.next(value); } finally { logView = outer; }
    if (r.done) return r.value;
    value = yield r.value;
  }
}
function readLogLines(file, maxBytes = Infinity) {
  try { return logLinesUnsafe(file, maxBytes); } catch { logLineFiles.delete(file); return []; } // an unreadable entry (a directory named x.jsonl, EACCES) is skipped, as before the cache
}
function logLinesUnsafe(file, maxBytes) {
  let st;
  try { st = statSync(file); } catch { logLineFiles.delete(file); return []; }
  let c = logLineFiles.get(file);
  if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return c.recs;
  const head = (n = LOG_HEAD_BYTES) => readTail(file, 0, Math.min(n, st.size)).toString("latin1");
  if (c && (st.size < c.offset || head(c.head.length) !== c.head)) c = null;
  if (!c) c = { size: 0, mtimeMs: 0, offset: 0, head: head(), recs: [] };
  const end = st.size - c.offset > maxBytes ? c.offset + maxBytes : st.size;
  let partial = end < st.size;
  let buf = readTail(file, c.offset, end);
  let lastNl = buf.lastIndexOf(10);
  if (partial && lastNl < 0) { partial = false; buf = readTail(file, c.offset, st.size); lastNl = buf.lastIndexOf(10); } // one line > maxBytes
  if (lastNl >= 0) {
    for (const line of buf.subarray(0, lastNl).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || typeof e !== "object") continue;
      const override = e.type === "decision" ? loggedVerdictOverride(e) : null;
      const findingEvidence = e.type === "metric" && e.text === "review-finding-evidence:v1" && readFindingEvidence(e);
      c.recs.push({
        ts: e.ts, t: tsMs(e.ts), lane: e.lane, type: e.type, text: e.text, team: e.team, squad: e.squad,
        agent: e.agent, role: e.role, plan: e.plan, pass: e.pass,
        ...(e.type === "done" && e.verdict && typeof e.verdict === "object" ? { verdict: e.verdict } : {}),
        ...(e.type === "done" && isReviewTurnId(e.reviewCompletionTurnId) ? { reviewCompletionTurnId: e.reviewCompletionTurnId } : {}),
        ...(findingEvidence && { findingEvidence }),
        ...(e.type === "done" && typeof e.text === "string" && /^(UNVERIFIED \([^)]*\): )?NO-VERDICT:/.test(e.text) && Array.isArray(e.refs) ? { refs: e.refs } : {}),
        ...(override && { loggedVerdictOverride: override }),
        ...(Array.isArray(e.refs) && e.refs.some((r) => typeof r === "string" && /(^|[\\/])vs-test-tmp([\\/]|$)/.test(r)) ? { testRef: true } : {}),
      });
    }
    c.offset += lastNl + 1; // a trailing partial line is re-read next time
  }
  // A bounded read leaves size/mtime unmatched, so the next call continues from offset.
  c.size = partial ? -1 : st.size;
  c.mtimeMs = st.mtimeMs;
  logLineFiles.set(file, c);
  return c.recs;
}
/** True once logLines(file) is caught up (the warm loop calls this, yielding between 1 MB slices). */
function logLinesStep(file, maxBytes) {
  readLogLines(file, maxBytes);
  const c = logLineFiles.get(file);
  return !c || c.size !== -1;
}

// foldEvent() takes only the time from these lines, and they are over half the bytes of the agent logs (a `parked` line carries
// the whole system prompt), so they are recognised by their first bytes and not parsed. The runner writes seq, ts, type first;
// a line in any other shape is parsed as usual.
const TIME_ONLY_LINE_RE = /^\{"seq":\d+,"ts":(\d{1,15}),"type":"(?:(parked|thought|permission|stderr|limit)"|tool","phase":"(?:update|result)")/;
const TIME_ONLY_HEAD_BYTES = 96;
function foldLine(st, buf, from, to) {
  const m = buf[to - 1] === 125 /* } */ ? TIME_ONLY_LINE_RE.exec(buf.latin1Slice(from, Math.min(to, from + TIME_ONLY_HEAD_BYTES))) : null;
  if (m) return foldEvent(st, { ts: Number(m[1]), type: m[2] ?? "tool" });
  const line = buf.utf8Slice(from, to);
  if (line.trim()) foldEvent(st, JSON.parse(line));
}

/** Folds the appended bytes into a copy: a rollup paused between steps keeps the entries it already read, so its totals and
 * per-agent numbers stay in agreement when a spawn's budget check (outside usageQueue) folds a new turn meanwhile.
 * structuredClone keeps the identities shared inside one entry (pendingMeter.bucket is a buckets value). */
function refreshFile(file, stat) {
  let st = usageFiles.get(file);
  if (st && st.size === stat.size && st.mtimeMs === stat.mtimeMs) return st;
  if (!st || stat.size < st.offset) st = { offset: 0, provider: "unknown", model: "unknown", lane: "", role: "", prevCost: 0, buckets: new Map(), turns: 0, firstLine: "", firstLineDone: false, lastLine: "", curLine: "", msgVerdict: null, priorPass: false, roleOnly: false, pass: false, handoff: false, handedOff: false, catchupDone: false, catchupCapped: false, curTurnDispatched: false, curTrigger: "none", hasTurnTrigger: false, title: "", profile: undefined, cwd: undefined, createdAt: undefined, firstTs: undefined, lastTs: undefined, workingMs: 0, runningSince: undefined, exited: false, exitError: false, exitTs: undefined, errors: 0, lastError: "", lastErrorTs: undefined };
  else st = structuredClone(st);
  const buf = readTail(file, st.offset, stat.size);
  const lastNl = buf.lastIndexOf(10);
  if (lastNl >= 0) {
    for (let from = 0; from <= lastNl;) {
      const to = buf.indexOf(10, from);
      try { if (to > from) foldLine(st, buf, from, to); } catch { /* torn or foreign line */ }
      from = to + 1;
    }
    st.offset += lastNl + 1; // a trailing partial line is re-read next time
  }
  st.size = stat.size;
  st.mtimeMs = stat.mtimeMs;
  usageFiles.set(file, st);
  return st;
}

/** A run (agent log) with more turns than this and no PASS in its output is flagged as a likely loop. */
export const LOOP_TURN_THRESHOLD = 40;
// Verdict token on the first or last non-empty line: at line start or after ** / ` / "VERDICT:" / "Verdict:" / "R<n>" (uppercase PASS, word boundary).
const VERDICT_LINE_PASS_RE = /(?:^[ \t>*_#`-]*|(?:^|[\s>*_#`(-])(?:\*{1,3}|`|(?:(?:verdict|r\d+)\b[ \t:*_`-]*))[ \t*_`]*)\bPASS\b/i;
const COORDINATION_ROLES = new Set(["brainstorm", "lead"]);
const ROLE_ORDER = ["brainstorm", "lead", "worker"];
// v2 efficiency signals (usa-5): statuses that close a working interval, spawn-storm windows/thresholds, fix-after-merge.
const WORKING_END_STATUSES = new Set(["idle", "parked", "exited"]);
const PROCESS_STOP_CAUSES = new Set(["archive", "kill", "runner-shutdown", "attested-mismatch", "stop"]);
const SPAWN_BURST_WINDOW_MS = 2 * 60_000;
const SPAWN_BURST_MIN = 3;
// usa-40: lead turns past this index are the "long tail"; mirrors RESPAWN_OF_LABEL in server/hooks/agent-duties.ts (a .ts module this .mjs can't import).
export const LEAD_LONG_TURN_MIN = 80;
/** usa-63 (Per3): max catch-up turns counted as postHandoff for a handoff successor before a dispatch. */
export const POST_HANDOFF_CAP = 10;
const DISPATCH_TOOL_RE = /^\S*(?:^|[_./:-])(?:spawn_worker|create_agent)$/i;
const DISPATCH_CMD_RE = /(?:^|[\s;&|])vs\s+log\s+decision\b/;
function isDispatchTool(t) {
  const name = String(t.name ?? "");
  if (DISPATCH_TOOL_RE.test(name)) return true;
  const cmd = typeof t.input?.command === "string" ? t.input.command : (typeof t.input === "string" ? t.input : "");
  return DISPATCH_CMD_RE.test(cmd) || DISPATCH_CMD_RE.test(name);
}
const RESPAWN_OF_LABEL = "respawnOf";
const LEAD_PRODUCTIVE_CMD_RE = /\bgit\s+(?:commit|merge|push)\b|\bnpm\s+(?:run\s+)?test\b|\brun-tests\b|(?:^|[\s;&|])vs\s+(?:log|spawn)\b/;
const LEAD_PRODUCTIVE_TOOL_RE = /(?:^|[_./:-])(?:spawn_worker|report)$/i;
// usa-43: waiting isn't work. wait/watch calls (shell `vs wait|watch`, or MCP wait/wait_for_agent/watch) no longer count as productive.
// usa-43 R1 L1/L2: a command segment must BE `vs wait ...` or `vs watch add ...` (not list/cancel, not `echo vs wait`).
const LEAD_WAIT_SEG_RE = /^vs\s+(?:wait\b|watch\s+add\b)/;
const LEAD_CD_SEG_RE = /^cd\s/;
// usa-43 R1 M1: whitespace-free tool names only, so ACP titles like `git push origin feat/wait` never match.
const LEAD_WAIT_TOOL_RE = /^\S*(?:^|[_./:-])(?:wait(?:_for_agent)?|watch)$/i;
/** True when every `&&`/`;`/`|`-separated segment is a `cd` or a vs wait/watch-add, with at least one wait. */
function isWaitCommand(cmd) {
  const segs = String(cmd).split(/&&|\|\||[;|\n]/).map((x) => x.trim()).filter(Boolean);
  return segs.some((x) => LEAD_WAIT_SEG_RE.test(x)) && segs.every((x) => LEAD_WAIT_SEG_RE.test(x) || LEAD_CD_SEG_RE.test(x));
}
/** Key-order-independent JSON for tool-call signatures. */
function stableJson(v) {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}
// usa-49: hashed so st.longTail.seen keys stay bounded (Buddy Write/Edit inputs carry whole docs).
const toolSig = (t) => createHash("sha256").update(`${t.name}|${stableJson(t.input)}`).digest("base64url");
function isProductiveTool(t) {
  const name = String(t.name ?? "");
  if (LEAD_PRODUCTIVE_TOOL_RE.test(name)) return true;
  const cmd = typeof t.input?.command === "string" ? t.input.command : (typeof t.input === "string" ? t.input : "");
  // usa-40 R1 H1a: ACP tool events carry no input; the title (our `name`) holds the command text, so test it too.
  return LEAD_PRODUCTIVE_CMD_RE.test(cmd) || LEAD_PRODUCTIVE_CMD_RE.test(name);
}
/** A wait/watch call that carries no productive command (so `git commit && vs wait` is not a pure wait). */
function isWaitTool(t) {
  if (isProductiveTool(t)) return false;
  const name = String(t.name ?? "");
  // usa-43 R1 L2: MCP watch list/cancel (any explicit non-add action) is bookkeeping, not waiting.
  if (LEAD_WAIT_TOOL_RE.test(name)) return !(typeof t.input?.action === "string" && t.input.action !== "add");
  const cmd = typeof t.input?.command === "string" ? t.input.command : (typeof t.input === "string" ? t.input : "");
  return isWaitCommand(cmd) || isWaitCommand(name);
}
/** usa-40: classify one long-tail lead turn from its tool calls. Mutates seen (signature -> count over earlier long-tail turns). */
export function classifyLeadTurn(tools, seen) {
  // usa-40 R1 H1b: a call with no input (ACP: title only) can't be proven identical to an earlier one, so it never enters the
  // loop signatures (a bare `title|null` would collapse distinct calls into a false loop).
  // usa-43 waiting rule: a turn is "waiting" iff it has >=1 tool call and EVERY call is a wait/watch. Checked first, so a wait-only
  // turn is never productive or loop (waits don't feed loop signatures); any other call alongside makes it non-waiting; zero calls is not waiting.
  if (tools.length > 0 && tools.every(isWaitTool)) return "waiting";
  const sigs = tools.filter((t) => t.input !== undefined && !isWaitTool(t)).map(toolSig);
  const productive = tools.some(isProductiveTool);
  const repeated = !productive && sigs.some((g) => (seen.get(g) ?? 0) >= 2);
  for (const g of sigs) seen.set(g, (seen.get(g) ?? 0) + 1);
  return productive ? "productive" : repeated ? "loop" : "other";
}
const ZERO_TURN_EXIT_WINDOW_MS = 5 * 60_000;
const ZERO_TURN_EXIT_MIN = 3;
const FIX_AFTER_MERGE_WINDOW_MS = 24 * 3600_000;
const FIX_UNIT_RE = /\b(?:fix|hotfix|regress(?:ion)?|revert)\b/i;

const zeroStats = () => ({ turns: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
const addStats = (t, b) => {
  t.turns += b.turns;
  if (b.unpricedTurns) t.unpricedTurns = (t.unpricedTurns ?? 0) + b.unpricedTurns;
  t.costUsd += b.costUsd;
  t.inputTokens += b.inputTokens;
  t.outputTokens += b.outputTokens;
  t.freshInputTokens += b.freshInputTokens ?? 0;
  t.cacheReadTokens += b.cacheReadTokens ?? 0;
  t.cacheWriteTokens += b.cacheWriteTokens ?? 0;
  return t;
};
const withAvg = (t) => ({ ...t, avgTokensPerTurn: t.turns ? Math.round((t.inputTokens + t.outputTokens) / t.turns) : 0 });
const toMs = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Date.parse(v);
  return Number.isFinite(n) ? n : null;
};
/** Event ts -> ms, rejecting values that are not a valid date (e.g. 1e20), so firstTs/lastTs stay sane. */
const tsMs = (v) => {
  const n = toMs(v);
  return n !== null && !Number.isNaN(new Date(n).getTime()) ? n : null;
};
const getOrSet = (m, k, mk) => m.get(k) ?? m.set(k, mk()).get(k);

// ---- provider limit windows: <runner home>/limits.jsonl, one JSON line per sample (written by the adapters/runner):
// {at, provider, window:"5h"|"weekly", usedPct, resetsAt, source:"provider"|"estimate", agentId}
// readLimits lives in ./limits-read.mjs (G2 idea-1012: a leaf module, so the spawn hook reads it without this catalog).
export { readCredits, readLimits } from "./limits-read.mjs";

const sharedUsagePoolById = new Map(PROVIDER_IDS.flatMap(id => {
  const pool = REGISTRY_PROVIDERS[id].usageTable?.sharedPool;
  return pool ? [[pool.id, { provider: id, models: pool.models }]] : [];
}));
/** Attribute the Antigravity 3rd-party (Claude/GPT) pool to VibeSquad agents: antigravity-cli agents running claude or gpt models. */
export function withPoolAgents(limits, agents) {
  return limits.map((l) => {
    const pool = sharedUsagePoolById.get(l.provider);
    if (!pool) return l;
    const ids = agents.filter(a => a.provider === pool.provider && pool.models.test(a.model || "")).map(a => a.agentId);
    return { ...l, poolAgents: { count: ids.length, agentIds: ids, text: ids.length ? `${ids.length} VibeSquad agent${ids.length === 1 ? "" : "s"}` : "0 VibeSquad agents (used outside VibeSquad)" } };
  });
}

// ---- merged units from git. `git` is injectable: (args: string[]) => stdout string.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The git checkout `readMergedUnits` must run against. In the installed app the server runs from
 * %LOCALAPPDATA%\VibeSquad\runtime (a deployed copy, not a git checkout), so REPO_ROOT alone points at a
 * non-repo and `git log` returns nothing -> 0 merged units -> empty implementer attribution (usa-10 root cause).
 * Resolve the real checkout: VIBESQUAD_ROOT override (same convention as brainstorm.mjs / lead-handoff.mjs), else
 * the repo the runtime was last synced from (build-stamp.json), else REPO_ROOT (the dev checkout).
 */
function gitRepoRoot({ runtimeRoot = REPO_ROOT, envRoot = process.env.VIBESQUAD_ROOT } = {}) {
  if (envRoot) return resolve(envRoot);
  try {
    const stampPath = join(runtimeRoot, "build-stamp.json");
    if (existsSync(stampPath)) {
      const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
      const repo = typeof stamp?.repo === "string" ? stamp.repo.trim() : "";
      const workTree = repo.replace(/[\\/]+\.git[\\/]*$/, "");
      if (workTree) return resolve(workTree);
    }
  } catch { /* not a runtime or no stamp: fall through to runtimeRoot */ }
  return resolve(runtimeRoot);
}

const gitIn = (root) => (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
const defaultGit = (args) => execFileSync("git", args, { cwd: gitRepoRoot(), encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
const REVIEW_RE = /\b(?:review(?:-[A-Za-z0-9_-]+)?\s+r(\d+)|r(\d+)\s+(?:[^;\n)]*?\s+)??(?:PASS|FAIL|fix(?:es|ed)?)\b|(?:PASS|FAIL|after)\s+r(\d+)|r\d+-r(\d+))\b/gi;
const FIX_COUNT_RE = /\bfix\d+\b/gi;

/** Review rounds from a commit subject: highest R<n> seen, else count of fixN tokens (keeping "review rN"). */
function parseSubjectReviewRounds(subject) {
  if (!subject || typeof subject !== "string") return { maxR: 0, fixCount: 0 };
  let maxR = 0;
  REVIEW_RE.lastIndex = 0;
  let m;
  while ((m = REVIEW_RE.exec(subject))) {
    const n = Number(m[1] || m[2] || m[3] || m[4]);
    if (n > maxR) maxR = n;
  }
  FIX_COUNT_RE.lastIndex = 0;
  let fixCount = 0;
  while (FIX_COUNT_RE.exec(subject)) fixCount += 1;
  return { maxR, fixCount };
}
const CODE_RE = /\(@([A-Za-z0-9_-]+)(?:\s[^)]*)?\)/g;
const MAX_COMMITS = 4000;
const MAX_BRANCH_WALK = 500;

/** Lane code of a subject: the last `(@code ...)` tag, lowercased, else null. */
const codeOf = (subject) => {
  let m, last = null;
  CODE_RE.lastIndex = 0;
  while ((m = CODE_RE.exec(subject))) last = m[1].toLowerCase();
  return last;
};

const mergedCache = new WeakMap(); // git fn -> { head, units }: recomputed only when HEAD changes (one entry per repo's git fn)

/**
 * Parse one `git log --first-parent --numstat --format=%H` into sha -> {locAdded, locDeleted, filesChanged}.
 * The `--first-parent` walk keeps the diff of a merge against its first parent (the LOC the branch introduced),
 * which `git log --numstat` would otherwise omit for merge commits. Bounded by MAX_COMMITS, one spawn.
 */
function parseNumstat(raw) {
  const out = new Map();
  let cur = null;
  for (const line of String(raw ?? "").split("\n")) {
    const sha = /^([0-9a-f]{7,64})$/.exec(line.trim())?.[1];
    if (sha) { cur = sha; if (!out.has(cur)) out.set(cur, { locAdded: 0, locDeleted: 0, filesChanged: 0 }); continue; }
    if (!cur) continue;
    const ns = /^(-|\d+)\t(-|\d+)\t/.exec(line);
    if (ns) {
      const st = out.get(cur);
      st.locAdded += ns[1] === "-" ? 0 : Number(ns[1]);
      st.locDeleted += ns[2] === "-" ? 0 : Number(ns[2]);
      st.filesChanged += 1;
    }
  }
  return out;
}

/** Merge commits -> units {sha, unit, code, reviewRounds, mergedAt, locAdded, locDeleted, filesChanged, subject}.
 * Only first-parent merges on HEAD's mainline count (usa-54); `units.excluded` = Map sha -> reason of the merges that are
 * provably not units (back-merges, branch-to-branch merges). unit = branch from the merge subject (mergeSubjectBranch). One `git log` over recent history joined in memory (no per-merge spawns),
 * cached by HEAD sha, plus one bounded `--first-parent --numstat` companion pass for LOC (also cached). The merged side
 * of a merge = commits reachable from its 2nd parent until the first-parent (mainline) chain from HEAD is hit.
 * reviewRounds = highest N among "review rN" subjects on that side. Lane code = the merge subject's `(@code)` tag,
 * else the first tag found on the merged side. */
/** Preserve last-good complete LOC counts per sha when a numstat read fails/times out (idea-3645). */
function preserveLocFromPrevious(units, ...prevLists) {
  const prevBySha = new Map();
  for (const list of prevLists) {
    for (const prev of list ?? []) {
      if (prev?.sha && !prevBySha.has(prev.sha) && hasCompleteLoc(prev)) prevBySha.set(prev.sha, prev);
    }
  }
  if (!prevBySha.size) return units;
  for (const u of units) {
    if (hasCompleteLoc(u)) continue;
    const prev = prevBySha.get(u.sha);
    if (!prev) continue;
    u.locAdded = prev.locAdded;
    u.locDeleted = prev.locDeleted;
    u.filesChanged = prev.filesChanged;
    delete u.locIncomplete;
  }
  return units;
}

export function readMergedUnits(git = defaultGit, { pushedTip = null, ref = null } = {}) {
  let head = "";
  try { head = git(["rev-parse", "HEAD"]).trim(); } catch { return []; }
  const cached = mergedCache.get(git);
  if (cached && cached.head === head && cached.pushedTip === pushedTip) return cached.units;
  let raw = "";
  let tip = pushedTip;
  try { raw = git([...MERGED_LOG_ARGS, ...mergedRevs(head, tip)]); } catch {
    if (!mergedRevs(head, tip).length) return cached?.units ?? []; // a failure never replaces a good list
    tip = null; // the pushed tip can name a commit this clone doesn't have: HEAD alone
    try { raw = git(MERGED_LOG_ARGS); } catch { return cached?.units ?? []; }
  }
  // Companion LOC pass (usa-10): merge first-parent diffs, keyed by sha. A timeout/failure keeps
  // last-good LOC per sha, leaves unmeasured units locIncomplete (unknown), and is never cached (idea-3645).
  let numstatRaw = "";
  let numstatFailed = false;
  try { numstatRaw = git([...NUMSTAT_LOG_ARGS, ...mergedRevs(head, tip)]); } catch { numstatFailed = true; }
  const units = buildMergedUnits([head, tip], raw, numstatRaw);
  units.source = { ref: tip ? (ref ?? "pushed") : "HEAD", sha: tip ?? head, headSha: head, pushedTip: tip ?? null, locIncomplete: numstatFailed };
  if (numstatFailed) {
    if (cached && cached.head === head && cached.pushedTip === tip) return cached.units;
    return preserveLocFromPrevious(units, cached?.units);
  }
  mergedCache.set(git, { head, pushedTip: tip, units });
  return units;
}

export const ROUTING_FILES = [
  "server/stakes-ladder.mjs",
  "server/role-route.mjs",
  "server/exp6-arm.mjs",
  "server/provider-failover.mjs",
];
const ROUTE_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const routeChangedCache = new WeakMap(); // injected git fn -> { head, value }
const routeRepoCache = new Map(); // normRepoKey(root) -> { at, head, value }
const routeRefreshInflight = new Map(); // normRepoKey(root) -> Promise<void>

function emptyRouteChangedAt() {
  const out = {};
  for (const f of ROUTING_FILES) out[f] = null;
  out.latest = null;
  return out;
}

function parseRouteIso(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  return ROUTE_ISO_RE.test(s) && Number.isFinite(Date.parse(s)) ? s : null;
}

function finishRouteChangedAt(byFile) {
  const out = {};
  let latest = null;
  let latestMs = -Infinity;
  for (const f of ROUTING_FILES) {
    const iso = byFile[f] ?? null;
    out[f] = iso;
    if (iso !== null) {
      const ms = Date.parse(iso);
      if (ms > latestMs) { latestMs = ms; latest = iso; }
    }
  }
  out.latest = latest;
  return out;
}

/** Last commit ISO date (`%cI`) per routing file + `latest`, cached by HEAD sha. Never throws; returns null per file on failure. */
export function readRouteChangedAt(git = defaultGit, { head: knownHead } = {}) {
  if (git === defaultGit) return readRouteChangedAtForRepo();
  let head = typeof knownHead === "string" ? knownHead.trim() : "";
  if (!head) {
    try { head = String(git(["rev-parse", "HEAD"]) ?? "").trim(); } catch { return emptyRouteChangedAt(); }
  }
  if (!head) return emptyRouteChangedAt();
  const cached = routeChangedCache.get(git);
  if (cached && cached.head === head) return cached.value;
  const byFile = {};
  let anyThrew = false;
  for (const f of ROUTING_FILES) {
    try { byFile[f] = parseRouteIso(git(["log", "-1", "--format=%cI", "--", f])); } catch { byFile[f] = null; anyThrew = true; }
  }
  const value = finishRouteChangedAt(byFile);
  if (!anyThrew) routeChangedCache.set(git, { head, value });
  return value;
}

const MERGED_LOG_ARGS = ["log", `-${MAX_COMMITS}`, "--format=%H%x1f%P%x1f%ct%x1f%s"];
const NUMSTAT_LOG_ARGS = ["log", `-${MAX_COMMITS}`, "--first-parent", "--numstat", "--format=%H"];
/** Work lands by push from linked worktrees, so the main checkout's own HEAD can sit days behind (12-17 vs 12-24: a week of
 * finished work had no cost). Read the pushed tip of the same branch too; no extra argument when both are the same commit. */
const mergedRevs = (head, pushedTip) => (pushedTip && pushedTip !== head ? [head, pushedTip] : []);

/** usa-54: a merge OF the default branch (`git pull` on main, "Merge origin/master into unit-x"): never a unit itself. */
const BACK_MERGE_RE = /^Merge (?:(?:remote-tracking )?branch '(?:origin\/)?(?:main|master)'|(?:origin\/)?(?:main|master)(?=[\s:,(]|$))/i;
/** Merge subject -> unit branch. "Merge branch 'x'" (git, GitLab "... into 'main'"), the hand-typed "Merge unit-<name>: ..."
 * or "Merge <hyphen-slug>: ..." form leads use (usa-44/usa-65), and usa-54 GitHub PR merges "Merge pull request #N from <owner>/<branch>". */
export function mergeSubjectBranch(subject) {
  const s = String(subject ?? "");
  return /Merge branch '([^']+)'/i.exec(s)?.[1]
    ?? /^Merge (unit-[A-Za-z0-9._-]*[A-Za-z0-9])(?=[:\s,]|$)/.exec(s)?.[1]
    ?? /^Merge ([A-Za-z0-9][A-Za-z0-9._-]*-[A-Za-z0-9._-]*[A-Za-z0-9])(?=:|\s+\()/.exec(s)?.[1]
    ?? /^Merge pull request #\d+ from [^/\s]+\/(\S*[^\s.,:;)])/.exec(s)?.[1]
    ?? null;
}

/** readMergedUnits() minus the git calls: mainline tips (HEAD, pushed tip or null) + the two `git log` outputs -> units. */
function buildMergedUnits(tips, raw, numstatRaw) { return drainSync(mergedUnitsSteps(tips, raw, numstatRaw)); }
function* mergedUnitsSteps(tips, raw, numstatRaw) {
  const commits = new Map();
  for (const line of raw.split("\n")) {
    const [sha, parents, ct, subject = ""] = line.split("\x1f");
    if (sha) commits.set(sha, { sha, parents: (parents ?? "").trim().split(/\s+/).filter(Boolean), ct, subject });
  }
  yield;
  const numstat = parseNumstat(numstatRaw);
  yield;
  // Mainline = the first-parent chain from each tip. usa-54: a back-merge's 2nd parent is always default-branch history (the
  // master tip it pulled in), wherever the back-merge sits: a `git pull` merge on master, or "Merge origin/master into
  // unit-x" on a branch that was later fast-forwarded. So each back-merge's 2nd-parent first-parent chain is mainline too;
  // otherwise unit merges made on master then (or on another clone) would read as side commits and be dropped.
  const mainline = new Set();
  const starts = tips.filter(Boolean);
  for (const c of commits.values()) if (c.parents.length >= 2 && BACK_MERGE_RE.test(c.subject)) starts.push(c.parents[1]);
  while (starts.length) {
    for (let c = commits.get(starts.pop()); c && !mainline.has(c.sha); c = commits.get(c.parents[0])) mainline.add(c.sha);
  }
  const units = [];
  // usa-54 (idea-861): only first-parent merges on HEAD's mainline are units (what `git log --first-parent --merges` lists).
  // The full log is still read because the side walk below needs the merged branch's own commits for review rounds,
  // lane code and first-commit time. A merge found on some unit's merged side (a back-merge of main into a feature branch,
  // a branch-to-branch merge) is recorded in `excluded` so the ledger re-fold can mark its stale row. A merge that is
  // neither on mainline nor on a walked side (log truncated at MAX_COMMITS) is skipped but NOT marked: unknown != excluded.
  const excluded = new Map(); // sha -> reason
  for (const c of commits.values()) {
    if (c.parents.length < 2 || !mainline.has(c.sha)) continue;
    if (units.length % 300 === 299) yield;
    if (BACK_MERGE_RE.test(c.subject)) { excluded.set(c.sha, "back-merge"); continue; }
    const side = [];
    const seen = new Set();
    const stack = [c.parents[1]];
    while (stack.length && side.length < MAX_BRANCH_WALK) {
      const sha = stack.pop();
      if (seen.has(sha) || mainline.has(sha)) continue;
      seen.add(sha);
      const k = commits.get(sha);
      if (!k) continue;
      side.push(k);
      if (k.parents.length >= 2) excluded.set(k.sha, "not-first-parent");
      // A back-merge's 2nd parent is default-branch history, not this unit's work: don't walk (or exclude) what's behind it.
      stack.push(...(k.parents.length >= 2 && BACK_MERGE_RE.test(k.subject) ? k.parents.slice(0, 1) : k.parents));
    }
    const mergeParsed = parseSubjectReviewRounds(c.subject);
    let maxR = mergeParsed.maxR;
    let fixCount = mergeParsed.fixCount;
    let code = codeOf(c.subject);
    let firstCt = null;
    for (const k of side) {
      const sp = parseSubjectReviewRounds(k.subject);
      if (sp.maxR > maxR) maxR = sp.maxR;
      if (sp.fixCount > fixCount) fixCount = sp.fixCount;
      code ??= codeOf(k.subject);
      const cts = Number(k.ct);
      if (Number.isFinite(cts) && (firstCt === null || cts < firstCt)) firstCt = cts;
    }
    const rounds = maxR > 0 ? maxR : fixCount;
    const branch = mergeSubjectBranch(c.subject);
    const branchShas = [c.sha, ...side.map((k) => k.sha)]; // usa-60: commits a reviewer verdict hash can name (merge + merged side)
    // A missing numstat entry (including a failed log) is distinct from a known zero-line merge.
    const loc = numstat.get(c.sha) ?? { locAdded: 0, locDeleted: 0, filesChanged: 0, locIncomplete: true };
    const mergedAtMs = c.ct?.trim() ? tsMs(Number(c.ct) * 1000) : null;
    units.push({ sha: c.sha, unit: branch, code, reviewRounds: rounds, mergedAt: mergedAtMs === null ? null : new Date(mergedAtMs).toISOString(), firstBranchCtMs: firstCt === null ? null : firstCt * 1000, subject: c.subject, ...loc, branchShas });
  }
  // A unit's sha is never excluded (mainline and side are disjoint), so the two sets never overlap.
  units.excluded = excluded;
  units.logTokens = logSubjectTokens(commits.values()); // usa-128 r2: every name the log's subjects mention (merged-under-another-name / plain-commit evidence)
  units.commitParents = new Map(); // idea-2901: in-memory parent DAG for restart-tip ancestry matching (no per-row git spawns)
  for (const c of commits.values()) units.commitParents.set(c.sha.toLowerCase(), c.parents.map((p) => p.toLowerCase()));
  return units;
}

/** usa-128 r2: lowercase name-like tokens of commit subjects ([a-z0-9._-]), plus each token with a `-vN`/`-rN`/`-fupN` suffix stripped. */
function logSubjectTokens(commitList) {
  const out = new Set();
  for (const c of commitList) {
    for (const raw of String(c.subject ?? "").toLowerCase().split(/[^a-z0-9._-]+/)) {
      const t = raw.replace(/^[._-]+|[._:,;-]+$/g, "");
      if (t.length < 4) continue;
      out.add(t);
      const base = t.replace(/-(?:v\d+|r\d+|fup\d*|follow-?up|merge)$/, "");
      if (base !== t) out.add(base);
    }
  }
  return out;
}

// ---- usa-20: pool merged units across every Squad repo (teams.json team/lane paths), not just gitRepoRoot().
const MAX_SQUAD_REPOS = 16;
const HEAD_CHECK_TTL_MS = 15_000; // a poll within this window reuses the repo's units without spawning git at all
const NUMSTAT_FIRST_RETRY_MS = 60_000; // give a transient failure a prompt retry at the same refs
export const NUMSTAT_BACKOFF_MS = 10 * 60_000; // subsequent failures at the same refs
const repoGitFns = new Map(); // normalised root -> stable git fn (the readMergedUnits cache key)
const repoHeadCheck = new Map(); // normalised root -> { at, units, head?, pushedTip?, source?, numstatBackoffUntil?, failedHead?, failedTip? }
const normRepoKey = (p) => (process.platform === "win32" ? p.toLowerCase() : p);

function inNumstatBackoff(hc, t, fsHead, fsTip) {
  if (!hc?.numstatBackoffUntil || t >= hc.numstatBackoffUntil) return false;
  const headChangedCheaply = Boolean(fsHead && fsHead !== hc.failedHead);
  const tipChangedCheaply = fsTip !== hc.failedTip;
  return !headChangedCheaply && !tipChangedCheaply;
}

function numstatFailureBackoff(previous, now, head, tip) {
  const repeated = previous?.failedHead === head && previous?.failedTip === tip;
  return {
    numstatBackoffUntil: now + (repeated ? NUMSTAT_BACKOFF_MS : NUMSTAT_FIRST_RETRY_MS),
    failedHead: head,
    failedTip: tip,
  };
}

/** Nearest ancestor holding a .git entry (no spawn). A linked worktree's .git file folds back to its main checkout. */
function repoToplevel(dir) {
  let cur = resolve(dir);
  for (let i = 0; i < 40; i++) {
    const g = join(cur, ".git");
    try {
      const st = statSync(g);
      if (st.isDirectory()) return cur;
      if (st.isFile()) {
        const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(g, "utf8"));
        const wt = m ? /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(resolve(cur, m[1].trim())) : null;
        return wt ? wt[1] : cur;
      }
    } catch { /* no .git here */ }
    const up = dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
  return null;
}

/** Distinct git repos the Squads work in: [{ root, name, teams: [teamId], laneTeam: Map<laneId, teamId> }]. gitRepoRoot() is always first. */
const SQUAD_REPOS_TTL_MS = 15_000;
let squadReposCache = null; // { key, at, repos }
function readSquadRepos(home, now = Date.now) {
  const root = gitRepoRoot();
  const own = home ? join(home, "teams.json") : null;
  let sig = "";
  try { const file = own && !isForbiddenRealHome(home) && existsSync(own) ? own : resolveTeamsFilePath(root); const st = statSync(file); sig = `${file}|${st.size}|${st.mtimeMs}`; } catch { /* no teams.json */ }
  const key = `${home ?? ""}\u0000${root}\u0000${sig}`;
  const t = now();
  if (squadReposCache && squadReposCache.key === key && t - squadReposCache.at < SQUAD_REPOS_TTL_MS) return squadReposCache.repos;
  const repos = readSquadReposUncached(home);
  squadReposCache = { key, at: t, repos };
  return repos;
}
function readSquadReposUncached(home) {
  const primary = repoToplevel(gitRepoRoot()) ?? gitRepoRoot();
  const repos = new Map();
  const add = (root, teamId, laneId) => {
    if (!root) return;
    const key = normRepoKey(root);
    let r = repos.get(key);
    if (!r) {
      if (repos.size >= MAX_SQUAD_REPOS) return;
      r = { root, name: basename(root), teams: [], laneTeam: new Map() };
      repos.set(key, r);
    }
    if (teamId && !r.teams.includes(teamId)) r.teams.push(teamId);
    if (laneId && teamId && !r.laneTeam.has(laneId)) r.laneTeam.set(laneId, teamId);
  };
  add(primary, null, null);
  try {
    const own = home ? join(home, "teams.json") : null;
    const file = own && !isForbiddenRealHome(home) && existsSync(own) ? own : resolveTeamsFilePath(primary);
    const t = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
    for (const team of t.teams ?? []) {
      const teamId = team?.id ? String(team.id) : null;
      const resolveTop = (p) => {
        try {
          const full = resolveProjectPath(p, primary);
          return full ? repoToplevel(realpathSync(full)) : null;
        } catch { return null; }
      };
      for (const p of team?.paths ?? []) add(resolveTop(p), teamId, null);
      for (const l of team?.lanes ?? []) {
        const lp = [...(l?.paths ?? []), ...(l?.path ? [l.path] : [])];
        for (const p of lp) add(resolveTop(p), teamId, l?.id ? String(l.id) : null);
      }
    }
  } catch { /* no teams.json: primary repo only */ }
  return [...repos.values()];
}

/** Merged units of every Squad repo, each tagged { repo, squad } and keyed repo+sha. Per-repo cache by HEAD, plus a
 * short HEAD-check TTL so a poll storm spawns at most one `git rev-parse` per repo per 15s.
 * idea-518: `spawn: false` (the request path, getUsageAsync) never runs git here: it serves what warmPooledMergedUnits()
 * cached (stale-while-revalidate), so a TTL that lapsed during a slow warm no longer falls back to execFileSync (~9 s
 * per hit on the owner's loop). Only the synchronous getUsage() contract (tests, no server caller) keeps spawning. */
function readPooledMergedUnits(home, laneOf, now = Date.now, { spawn = true, laneTeams = null, git: injectedGit = null, readHead = readHeadShaFs } = {}) {
  const out = [];
  const excluded = new Map();
  const gitSource = [];
  const repos = readSquadRepos(home, now);
  for (const r of repos) {
    const key = normRepoKey(r.root);
    const t = now();
    let hc = repoHeadCheck.get(key);
    if (spawn && (!hc || t - hc.at >= HEAD_CHECK_TTL_MS)) {
      const integ = readIntegrationRefFs(r.root);
      const pushedTip = integ?.sha ?? null;
      let fsHead = null;
      try { fsHead = readHead(r.root); } catch { fsHead = null; }
      if (!inNumstatBackoff(hc, t, fsHead, pushedTip)) {
        let git = injectedGit ?? repoGitFns.get(key);
        if (!git) { git = gitIn(r.root); repoGitFns.set(key, git); }
        const units = readMergedUnits(git, { pushedTip, ref: integ?.ref ?? null });
        const numstatFailed = Boolean(units.source?.locIncomplete);
        if (numstatFailed) preserveLocFromPrevious(units, hc?.units);
        const unitHead = units.source?.headSha ?? mergedCache.get(git)?.head ?? fsHead ?? hc?.head ?? null;
        hc = {
          at: t,
          units,
          head: unitHead,
          pushedTip,
          source: units.source ?? null,
          ...(numstatFailed ? numstatFailureBackoff(hc, now(), unitHead, pushedTip) : {}),
        };
        repoHeadCheck.set(key, hc);
      }
    }
    const src = hc?.source ?? hc?.units?.source ?? null;
    if (src) gitSource.push({ repo: r.name, ...src });
    for (const u of hc?.units ?? []) {
      const lane = laneOf(u, r.teams);
      const fallbackTeam = lane ? laneTeams?.get(lane) : null;
      const laneTeam = lane ? (r.laneTeam.get(lane) || (fallbackTeam && (!r.teams.length || r.teams.includes(fallbackTeam)) ? fallbackTeam : null)) : null;
      out.push({ ...u, lane, repo: r.name, squad: laneTeam || r.teams[0] || null, scopeTeams: r.teams });
    }
    for (const [sha, why] of hc?.units?.excluded ?? []) excluded.set(sha, why);
  }
  out.excluded = excluded; // usa-54: non-unit merges across every repo, for the ledger re-fold
  out.gitSource = gitSource; // idea-2787: integration ref + sha used for merge walk, LOC walk and cache key
  out.logTokens = new Set(); for (const r of repos) for (const t of repoHeadCheck.get(normRepoKey(r.root))?.units?.logTokens ?? []) out.logTokens.add(t);
  out.commitParents = new Map();
  out.commitParentsByRepo = new Map();
  for (const r of repos) {
    const repoParents = repoHeadCheck.get(normRepoKey(r.root))?.units?.commitParents;
    if (!repoParents) continue;
    const byName = getOrSet(out.commitParentsByRepo, r.name, () => new Map());
    for (const [sha, parents] of repoParents) {
      out.commitParents.set(sha, parents);
      byName.set(sha, parents);
    }
  }
  return out;
}

// idea-572: the git child is created in the off-loop worker (server/git-spawn.mjs): execFile here still paid a synchronous
// CreateProcess on the server loop (loop-lag 11-22: 15 stalls, max 2.8s). Same contract: stdout on exit 0, else a rejection.
const gitAsyncIn = (root) => async (args) => {
  const r = await gitExecOffLoop(root, args, 15_000, { maxBuffer: 64 * 1024 * 1024 });
  if (!r.ok) throw Object.assign(new Error(`git ${args[0] ?? ""} failed in ${root} (exit ${r.code ?? "none"})`), { status: r.code });
  return r.out;
};

const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
/**
 * idea-518: HEAD's sha read straight from the .git files, no spawn (a git child costs ~0.3-2 s of loop time on a loaded
 * Windows box). Follows a linked worktree's `gitdir:` file and `commondir`; loose ref first, then packed-refs, as git
 * resolves it. Anything it can't read that way (reftable, a symref chain, a missing ref) returns null and the caller
 * falls back to `git rev-parse HEAD` (async): it never guesses a sha.
 */
export function readHeadShaFs(root) {
  try {
    const dirs = gitDirsFs(root);
    if (!dirs) return null;
    const head = readFileSync(join(dirs.gitDir, "HEAD"), "utf8").trim();
    if (SHA_RE.test(head)) return head.toLowerCase();
    const ref = /^ref:\s*(refs\/\S+)$/.exec(head)?.[1];
    return ref ? readRefShaFs(dirs.commonDir, ref) : null;
  } catch { return null; }
}

/** Canonical integration ref (`refs/remotes/origin/main` or `refs/remotes/origin/master`) read straight from .git files.
 * Follows the checked-out main/master branch, or checks origin/master then origin/main on a detached HEAD.
 * Null on any other named branch, no such remote ref, or anything unsure: the caller then uses HEAD alone. */
export function readIntegrationRefFs(root) {
  try {
    const dirs = gitDirsFs(root);
    if (!dirs) return null;
    const head = readFileSync(join(dirs.gitDir, "HEAD"), "utf8").trim();
    const branch = /^ref:\s*refs\/heads\/(main|master)$/.exec(head)?.[1];
    if (branch) {
      const ref = `refs/remotes/origin/${branch}`;
      const sha = readRefShaFs(dirs.commonDir, ref);
      return sha ? { ref, sha } : null;
    }
    if (SHA_RE.test(head)) {
      for (const ref of ["refs/remotes/origin/master", "refs/remotes/origin/main"]) {
        const sha = readRefShaFs(dirs.commonDir, ref);
        if (sha) return { ref, sha };
      }
    }
    return null;
  } catch { return null; }
}

/** Where the checked-out main branch (main/master) or detached HEAD was last seen on origin, read like readHeadShaFs.
 * Null on any other named branch, no such remote ref, or anything unsure: the caller then uses HEAD alone. */
export function readPushedTipFs(root) {
  return readIntegrationRefFs(root)?.sha ?? null;
}

/** The checkout's git dir and the common dir its refs live in; null when `root` is not a checkout. Throws on unreadable files. */
function gitDirsFs(root) {
  const dotGit = join(root, ".git");
  const st = statSync(dotGit);
  let gitDir = dotGit;
  if (st.isFile()) {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
    if (!m) return null;
    gitDir = resolve(root, m[1].trim());
  } else if (!st.isDirectory()) return null;
  const common = readInsideFs(gitDir, "commondir")?.trim();
  if (common === "") return null; // empty or half-written: unknown
  return { gitDir, commonDir: common ? resolve(gitDir, common) : gitDir };
}

/** Real path of `rel` under a git folder, undefined when it isn't there. Throws when a link leads out of the folder. */
function insidePathFs(base, rel) {
  const p = join(base, rel);
  let real;
  try { real = realpathSync(p); } catch (e) {
    if (MISSING.has(e?.code) && !lstatSync(p, { throwIfNoEntry: false })) return undefined;
    throw e; // unreadable, or a link to nothing
  }
  if (!real.startsWith(realpathSync(base) + sep)) throw new Error(`leaves the git folder: ${rel}`);
  return real;
}

/** Text of a file under a git folder, undefined when it isn't there; any other error throws (the caller answers null). */
function readInsideFs(base, rel) {
  const p = insidePathFs(base, rel);
  if (p === undefined) return undefined;
  try { return readFileSync(p, "utf8"); } catch (e) {
    if (MISSING.has(e?.code)) return undefined;
    throw e;
  }
}

const packedRefsCache = new Map(); // packed-refs real path -> { stamp, refs }: polled per request, and it can be large
function packedRefsFs(commonDir) {
  const p = insidePathFs(commonDir, "packed-refs");
  if (p === undefined) return new Map();
  const st = statSync(p, { bigint: true });
  const stamp = `${st.ino}|${st.size}|${st.mtimeNs}|${st.ctimeNs}`;
  const hit = packedRefsCache.get(p);
  if (hit?.stamp === stamp) return hit.refs;
  const refs = parsePackedRefs(readFileSync(p, "utf8"));
  if (packedRefsCache.size >= 2 * MAX_SQUAD_REPOS) packedRefsCache.clear();
  packedRefsCache.set(p, { stamp, refs });
  return refs;
}

/** One ref's sha: loose first, then packed-refs. */
function readRefShaFs(commonDir, ref) {
  if (!safeRefName(ref)) return null;
  const loose = readInsideFs(commonDir, ref)?.trim();
  if (loose !== undefined) return SHA_RE.test(loose) ? loose.toLowerCase() : null; // a symref or junk: let git decide
  return packedRefsFs(commonDir).get(ref) ?? null;
}

const pooledRefresh = new Map(); // normalised root -> in-flight refresh (single-flight per repo)

/** One repo's async refresh: HEAD from the .git files (rev-parse as a fallback), with complete results cached by refs. */
function refreshRepoMergedUnits(r, now, readHead, gitAsync) {
  const key = normRepoKey(r.root);
  const hit = pooledRefresh.get(key);
  if (hit) return hit;
  const p = (async () => {
    let git = repoGitFns.get(key);
    if (!git) { git = gitIn(r.root); repoGitFns.set(key, git); }
    const gitA = gitAsync ?? gitAsyncIn(r.root);
    const prevHc = repoHeadCheck.get(key);
    let units = prevHc?.units ?? []; // kept when git fails: a failure never replaces a good list
    let source = prevHc?.source ?? units.source ?? null;
    let head = null;
    let numstatFailed = false;
    const integ = readIntegrationRefFs(r.root);
    const pushedTip = integ?.sha ?? null;
    try {
      head = readHead(r.root) ?? (await gitA(["rev-parse", "HEAD"])).trim();
      if (inNumstatBackoff(prevHc, now(), head, pushedTip)) return;
      const cached = mergedCache.get(git);
      if (cached && cached.head === head && cached.pushedTip === pushedTip) {
        units = cached.units;
        source = units.source ?? source;
      } else {
        let tip = pushedTip;
        let raw = null;
        try { raw = await gitA([...MERGED_LOG_ARGS, ...mergedRevs(head, tip)]); } catch (e) {
          if (!mergedRevs(head, tip).length) throw e;
          tip = null; // the pushed tip can name a commit this clone doesn't have: HEAD alone, retried with the tip after the TTL
        }
        if (raw === null && cached && cached.head === head && cached.pushedTip === null) {
          units = cached.units;
          source = units.source ?? source;
        } else {
          raw ??= await gitA(MERGED_LOG_ARGS);
          const numstatRaw = await gitA([...NUMSTAT_LOG_ARGS, ...mergedRevs(head, tip)]).catch(() => { numstatFailed = true; return ""; });
          units = await drainSliced(mergedUnitsSteps([head, tip], raw, numstatRaw));
          source = { ref: tip ? (integ?.ref ?? "pushed") : "HEAD", sha: tip ?? head, headSha: head, pushedTip: tip ?? null, locIncomplete: numstatFailed };
          units.source = source;
          if (numstatFailed) {
            if (cached && cached.head === head && cached.pushedTip === tip) {
              units = cached.units;
              source = units.source ?? source;
            } else {
              preserveLocFromPrevious(units, cached?.units, prevHc?.units);
            }
          } else {
            mergedCache.set(git, { head, pushedTip: tip, units });
          }
        }
      }
    } catch { /* rev-parse/log failed: the last good list stays for the TTL; a known head keeps it from retrying per request */ }
    const doneAt = now();
    repoHeadCheck.set(key, {
      at: doneAt,
      units,
      head,
      pushedTip,
      source,
      ...(numstatFailed ? numstatFailureBackoff(prevHc, doneAt, head, pushedTip) : {}),
    });
  })().finally(() => pooledRefresh.delete(key));
  pooledRefresh.set(key, p);
  return p;
}

/** heap-stall-1114 / idea-518: fills the per-repo merged-unit cache with async git so the request path never spawns
 * synchronously (usageSteps runs readPooledMergedUnits with spawn: false). Inside the 15 s TTL a repo is skipped
 * unless its HEAD or pushed tip (read from the .git files, no spawn) moved; a lapsed TTL with an unchanged HEAD just re-stamps it. */
async function warmPooledMergedUnits(home, now = Date.now, { readHead = readHeadShaFs, gitAsync, signal } = {}) {
  for (const r of readSquadRepos(home, now)) {
    if (signal?.aborted) return;
    const t = now();
    const hc = repoHeadCheck.get(normRepoKey(r.root));
    if (hc?.numstatBackoffUntil && t < hc.numstatBackoffUntil) {
      let fsHead = null;
      try { fsHead = readHead(r.root); } catch { fsHead = null; }
      if (inNumstatBackoff(hc, t, fsHead, readPushedTipFs(r.root))) continue;
    }
    if (hc && t - hc.at < HEAD_CHECK_TTL_MS) {
      let fsHead = null;
      try { fsHead = readHead(r.root); } catch { fsHead = null; }
      if ((!fsHead || fsHead === hc.head) && readPushedTipFs(r.root) === hc.pushedTip) continue;
    }
    await refreshRepoMergedUnits(r, now, readHead, gitAsync);
  }
}

export const ROUTE_BACKOFF_MS = 10 * 60_000;

/** usa-74: HEAD-keyed routeChangedAt cache for gitRepoRoot(). Off-loop warm in getUsageAsync so /usage never spawns sync git.
 * usa-75: backs off on persistent git failure so repeated requests do not re-spawn git log. */
export function readRouteChangedAtForRepo(now = Date.now, { spawn = true, git, readHead = readHeadShaFs, root: customRoot } = {}) {
  const root = customRoot ?? gitRepoRoot();
  const key = normRepoKey(root);
  const t = now();
  const hc = routeRepoCache.get(key);
  if (!spawn) return hc?.value ?? emptyRouteChangedAt();
  if (hc && hc.backoffUntil && t < hc.backoffUntil) {
    let fsHead = null;
    try { fsHead = readHead(root); } catch { fsHead = null; }
    const headChangedCheaply = Boolean(fsHead && fsHead !== hc.failedHead);
    if (!headChangedCheaply) return hc.value;
  }
  if (hc && t - hc.at < HEAD_CHECK_TTL_MS) {
    let fsHead = null;
    try { fsHead = readHead(root); } catch { fsHead = null; }
    if (!fsHead || fsHead === hc.head) return hc.value;
  }
  let head = null;
  try { head = readHead(root); } catch { head = null; }
  const gitFn = git ?? gitIn(root);
  let revParseFailed = false;
  if (!head) {
    if (!existsSync(join(root, ".git"))) {
      const value = emptyRouteChangedAt();
      routeRepoCache.set(key, { at: t, head: null, value });
      return value;
    }
    try { head = gitFn(["rev-parse", "HEAD"]).trim(); } catch {
      revParseFailed = true;
      head = null;
    }
  }
  if (revParseFailed || !head) {
    const value = emptyRouteChangedAt();
    routeRepoCache.set(key, {
      at: t,
      head: null,
      value,
      backoffUntil: t + ROUTE_BACKOFF_MS,
      failedHead: null,
    });
    return value;
  }
  if (hc && hc.head && hc.head === head) {
    routeRepoCache.set(key, { at: t, head, value: hc.value });
    return hc.value;
  }
  const present = ROUTING_FILES.filter((f) => existsSync(join(root, f)));
  if (!present.length) {
    const value = emptyRouteChangedAt();
    routeRepoCache.set(key, { at: t, head, value });
    return value;
  }
  const byFile = {};
  let anyThrew = false;
  for (const f of present) {
    try { byFile[f] = parseRouteIso(gitFn(["log", "-1", "--format=%cI", "--", f])); } catch { byFile[f] = null; anyThrew = true; }
  }
  const value = finishRouteChangedAt(byFile);
  routeRepoCache.set(key, {
    at: t,
    head: anyThrew ? null : head,
    value,
    ...(anyThrew ? { backoffUntil: t + ROUTE_BACKOFF_MS, failedHead: head } : {}),
  });
  return value;
}

export async function warmRouteChangedAt(now = Date.now, { readHead = readHeadShaFs, gitAsync, git, root: customRoot } = {}) {
  const root = customRoot ?? gitRepoRoot();
  const key = normRepoKey(root);
  const hc = routeRepoCache.get(key);
  const t = now();
  if (hc && hc.backoffUntil && t < hc.backoffUntil) {
    let fsHead = null;
    try { fsHead = readHead(root); } catch { fsHead = null; }
    const headChangedCheaply = Boolean(fsHead && fsHead !== hc.failedHead);
    if (!headChangedCheaply) return;
  }
  if (hc && t - hc.at < HEAD_CHECK_TTL_MS) {
    let fsHead = null;
    try { fsHead = readHead(root); } catch { fsHead = null; }
    if (!fsHead || fsHead === hc.head) return;
  }
  const inflight = routeRefreshInflight.get(key);
  if (inflight) return inflight;
  const p = (async () => {
    const gitA = gitAsync ?? (git ? async (args) => git(args) : gitAsyncIn(root));
    let head = null;
    try { head = readHead(root); } catch { head = null; }
    let revParseFailed = false;
    if (!head) {
      if (!existsSync(join(root, ".git"))) {
        routeRepoCache.set(key, { at: now(), head: null, value: emptyRouteChangedAt() });
        return;
      }
      try { head = (await gitA(["rev-parse", "HEAD"])).trim(); } catch {
        revParseFailed = true;
        head = null;
      }
    }
    if (revParseFailed || !head) {
      routeRepoCache.set(key, {
        at: now(),
        head: null,
        value: emptyRouteChangedAt(),
        backoffUntil: now() + ROUTE_BACKOFF_MS,
        failedHead: null,
      });
      return;
    }
    const prev = routeRepoCache.get(key);
    if (prev && prev.head && prev.head === head) {
      routeRepoCache.set(key, { at: now(), head, value: prev.value });
      return;
    }
    const present = ROUTING_FILES.filter((f) => existsSync(join(root, f)));
    if (!present.length) {
      routeRepoCache.set(key, { at: now(), head, value: emptyRouteChangedAt() });
      return;
    }
    const byFile = {};
    let anyThrew = false;
    await Promise.all(present.map(async (f) => {
      try { byFile[f] = parseRouteIso(await gitA(["log", "-1", "--format=%cI", "--", f])); } catch { byFile[f] = null; anyThrew = true; }
    }));
    const value = finishRouteChangedAt(byFile);
    routeRepoCache.set(key, {
      at: now(),
      head: anyThrew ? null : head,
      value,
      ...(anyThrew ? { backoffUntil: now() + ROUTE_BACKOFF_MS, failedHead: head } : {}),
    });
  })().finally(() => routeRefreshInflight.delete(key));
  routeRefreshInflight.set(key, p);
  return p;
}

/** Test seam (idea-518): the pooled merged-unit cache internals. */
export const pooledMergedTestHooks = {
  warm: (home, now, opts) => warmPooledMergedUnits(home, now, opts),
  read: (home, now, opts) => readPooledMergedUnits(home, (u) => u.code ?? null, now, opts),
  inflight: () => pooledRefresh.size,
};

/** usa-61: resolve a lane code/id inside a Squad scope. Returns { lane } (exactly one distinct lane across the scoped Squads),
 * { ambiguous: true } (the code means different lanes in the scope), or { lane: null } (no scoped Squad knows it; `elsewhere`
 * says another Squad does). A map without per-Squad data (injected test laneCodes) resolves flat, as before. */
export function resolveLaneCode(codes, code, teams) {
  const key = String(code ?? "").toLowerCase();
  if (!key) return { lane: null, elsewhere: false };
  if (!codes.byTeam) return { lane: codes.get(key) ?? null, elsewhere: false };
  const found = new Set();
  let elsewhere = false;
  for (const [teamId, tm] of codes.byTeam) {
    const l = tm.get(key);
    if (!l) continue;
    if (!teams?.length || teams.includes(teamId)) found.add(l); else elsewhere = true;
  }
  if (found.size === 1) return { lane: [...found][0], elsewhere };
  return found.size ? { lane: null, ambiguous: true, elsewhere } : { lane: null, elsewhere };
}

/** lowercase lane code or id -> lane id, from <home>/teams.json lanes[]. */
export function readLaneCodes(home) {
  const map = new Map();
  map.byTeam = new Map(); // usa-61: teamId -> Map(code|id -> lane id); the flat map above is last-Squad-wins, so scoped lookups use this
  try {
    const own = home ? join(home, "teams.json") : null;
    const file = own && !isForbiddenRealHome(home) && existsSync(own) ? own : resolveTeamsFilePath(gitRepoRoot());
    const t = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    for (const team of t.teams ?? []) {
      const tm = getOrSet(map.byTeam, String(team?.id ?? ""), () => new Map());
      for (const l of team.lanes ?? []) {
        if (!l?.id) continue;
        map.set(String(l.id).toLowerCase(), l.id);
        tm.set(String(l.id).toLowerCase(), l.id);
        if (l.code) { map.set(String(l.code).toLowerCase(), l.id); tm.set(String(l.code).toLowerCase(), l.id); }
        // idea-1456: historical aliases (e.g. bugc -> bug-chaser) attribute to the canonical lane too; never override an existing own code/id.
        const aliases = Array.isArray(l.aliases) ? l.aliases : typeof l.aliases === "string" ? l.aliases.split(",") : [];
        for (const a of aliases) {
          const k = String(a ?? "").trim().toLowerCase();
          if (!k) continue;
          if (!map.has(k)) map.set(k, l.id);
          if (!tm.has(k)) tm.set(k, l.id);
        }
      }
    }
  } catch { /* no teams.json */ }
  return map;
}

// ---------------------------------------------------------------- usage v2 (usa-5): profiles, work/idle, cycles, fix-after-merge, spawn storms

/** Per-agent whole-log summary for the v2 rollups (not day-filtered). */
function agentV2(st, agentId, archived = false) {
  const stats = zeroStats();
  let splitInexactInputTokens = 0, splitInexactSplitSum = 0;
  for (const b of st.buckets.values()) { addStats(stats, b); splitInexactInputTokens += b.splitInexactInputTokens ?? 0; splitInexactSplitSum += b.splitInexactSplitSum ?? 0; }
  let workingMs = st.workingMs;
  if (st.runningSince !== undefined && st.lastTs !== undefined) workingMs += Math.max(0, st.lastTs - st.runningSince);
  const spanMs = st.firstTs !== undefined && st.lastTs !== undefined ? Math.max(0, st.lastTs - st.firstTs) : 0;
  return {
    agentId,
    provider: st.provider,
    model: st.model,
    profile: st.profile || "unknown",
    role: st.role || "unknown",
    lane: st.lane,
    team: st.team ?? null,
    title: st.title ?? "",
    roleOnly: !!st.roleOnly,
    stakes: normalizeStakes(st.stakes),
    stakesLogged: st.stakes !== undefined, // idea-2759: false = no stakes label ever logged (normalizeStakes defaults to "normal")
    family: st.family ?? null,
    arm: st.arm ?? null,
    armReason: st.armReason ?? null,
    routeWhy: st.routeWhy ?? "",
    routeRole: st.routeRole ?? "",
    routeTier: st.routeTier ?? "",
    routeShadow: st.routeShadow ?? "",
    wfLabel: st.wfLabel ?? null,
    respawnOf: !!st.respawnOf,
    jobKind: classifyJobKind(st),
    verdictLines: classifyJobKind(st) === "reviewer" ? (st.verdictLines ?? []) : [], // usa-60: reviewer runner record, see buildUnitReviewIndex
    cwd: st.cwd,
    unitRef: primaryUnitRef(st),
    unitSecondary: secondaryUnitRefs(st), // usa-58: other units this run demonstrably worked in (>= SECONDARY_UNIT_CALLS calls)
    createdAt: st.createdAt ?? st.firstTs ?? null,
    firstTs: st.firstTs ?? null,
    lastTs: st.lastTs ?? null,
    workLastTs: st.workLastTs ?? null, // usa-131: lastTs without archive/unarchive events
    turns: st.turns,
    costUsd: stats.costUsd,
    inputTokens: stats.inputTokens,
    outputTokens: stats.outputTokens,
    freshInputTokens: stats.freshInputTokens, // usa-128 E1: native cache split per run (additive)
    cacheReadTokens: stats.cacheReadTokens,
    cacheWriteTokens: stats.cacheWriteTokens,
    splitInexactInputTokens, splitInexactSplitSum, // usa-128 r2
    pass: !!st.pass,
    blocked: !st.pass && (st.msgVerdict === "BLOCKED" || (st.msgVerdict === null && !!st.priorBlocked)),
    workingMs,
    idleMs: Math.max(0, spanMs - workingMs),
    exited: !!st.exited,
    ended: !!st.exited || !!st.parkedEnd || (archived && !(st.queuedAt !== undefined && st.queueEndedAt === undefined)), // usa-70: exited / parked / archived (queued-then-archived never started -> cancelled, not failed)
    exitError: !!st.exitError,
    exitTs: st.exitTs ?? null,
    errors: st.errors ?? 0,
    lastError: st.lastError ?? "",
    lastErrorTs: st.lastErrorTs ?? null,
    lastStopCause: st.lastStopCause ?? null,
    handoff: !!st.handoff,
    catchupCapped: !!st.catchupCapped,
    firstTurnCostUsd: st.firstTurnCostUsd ?? null,
    // usa-79: measured restart overhead of this run = successor catch-up turns (postHandoff) + predecessor lingering turns (postHandoffPredecessor)
    catchupCostUsd: [...(st.turnTriggers?.values() ?? [])].reduce((n, e) => n + (e.postHandoff || e.postHandoffPredecessor ? e.costUsd : 0), 0),
    wrapUpCostUsd: st.wrapUpCostUsd ?? 0,
    wrapUpTurns: st.wrapUpTurns ?? 0,
    loop: st.turns > LOOP_TURN_THRESHOLD && !st.pass,
    restartedOrResumed: !!st.restartedOrResumed,
    queuedMs: st.queuedAt !== undefined && st.queueEndedAt !== undefined ? Math.max(0, st.queueEndedAt - st.queuedAt) : null,
    firstResponseTs: minTs(st.firstThoughtTs, st.firstOutputTs),
    firstOutputTs: st.firstOutputTs ?? null,
    compactions: st.compactions ?? 0,
    compactCostUsd: st.compactCostUsd ?? 0,
    compactInputTokens: st.compactInputTokens ?? 0,
    compactOutputTokens: st.compactOutputTokens ?? 0,
    compactSavedTokens: st.compactSavedTokens ?? 0,
  };
}

const minTs = (a, b) => (a === undefined ? (b ?? null) : (b === undefined ? a : Math.min(a, b)));

export const READY_TIME_MAX_MS = 30 * 60_000;
export const READY_TIME_BASELINE = { paseoSpawnMedianMs: 165000, runnerSpawnMedianMs: 450 };

/**
 * Ready-time gauge (idea-153), whole-log over the (Squad-filtered) agents. Per run, from the `created` event:
 *   firstResponseMs = min(first thought, first output) - created;  readyMs = first output - created;
 *   queuedMs = first status:queued -> first starting|running (time behind the live cap). "ExclQueue" subtracts queuedMs.
 * Skipped: restarted/resumed runs (vs.restarted-from label or resume event) and any value > READY_TIME_MAX_MS.
 * Group shape (overall has provider "all"; byProvider is sorted by count desc):
 *   { provider, count, queuedCount, queuedShare,
 *     medianFirstResponseMs, p90FirstResponseMs, medianFirstResponseExclQueueMs, p90FirstResponseExclQueueMs,
 *     medianReadyMs, p90ReadyMs, medianReadyExclQueueMs, p90ReadyExclQueueMs, medianQueuedMs, p90QueuedMs }   // all ms, null = no data
 * getUsage().readyTime = { overall, byProvider: [group], baseline: { paseoSpawnMedianMs, runnerSpawnMedianMs } }
 */
function buildReadyTime(agents) {
  const groups = new Map();
  const mk = (provider) => ({ provider, count: 0, queuedCount: 0, fr: [], frx: [], rd: [], rdx: [], q: [] });
  const all = mk("all");
  for (const a of agents) {
    if (a.restartedOrResumed || a.createdAt === null || a.createdAt === undefined) continue;
    const fr = a.firstResponseTs === null ? null : a.firstResponseTs - a.createdAt;
    const rd = a.firstOutputTs === null ? null : a.firstOutputTs - a.createdAt;
    if (fr === null || fr < 0 || fr > READY_TIME_MAX_MS) continue;
    const q = Math.max(0, a.queuedMs ?? 0);
    const g = getOrSet(groups, a.provider, () => mk(a.provider));
    for (const t of [g, all]) {
      t.count += 1;
      if (q > 0) { t.queuedCount += 1; t.q.push(q); }
      t.fr.push(fr);
      t.frx.push(Math.max(0, fr - q));
      if (rd !== null && rd >= 0 && rd <= READY_TIME_MAX_MS) { t.rd.push(rd); t.rdx.push(Math.max(0, rd - q)); }
    }
  }
  const fin = (t) => {
    const stat = (arr, p) => pctile(arr.sort((x, y) => x - y), p);
    return {
      provider: t.provider, count: t.count, queuedCount: t.queuedCount, queuedShare: t.count ? Math.round((t.queuedCount / t.count) * 1000) / 1000 : null,
      medianFirstResponseMs: stat(t.fr, 0.5), p90FirstResponseMs: stat(t.fr, 0.9),
      medianFirstResponseExclQueueMs: stat(t.frx, 0.5), p90FirstResponseExclQueueMs: stat(t.frx, 0.9),
      medianReadyMs: stat(t.rd, 0.5), p90ReadyMs: stat(t.rd, 0.9),
      medianReadyExclQueueMs: stat(t.rdx, 0.5), p90ReadyExclQueueMs: stat(t.rdx, 0.9),
      medianQueuedMs: stat(t.q, 0.5), p90QueuedMs: stat(t.q, 0.9),
    };
  };
  return { overall: fin(all), byProvider: [...groups.values()].map(fin).sort((x, y) => y.count - x.count), baseline: { ...READY_TIME_BASELINE } };
}

/**
 * Compaction vs handoff (idea-132, idea-381). A compaction = a `compacted` event (before/after tokens -> tokensSaved); its cost/tokens are the turn
 * answering the `/compact` input. Handoff cost = agents carrying vs.handoff-from. EXP3 (usa-38) folds `compact-step` vs-log outcomes
 * (compactEvents, see readCompactStepEvents) and successor/predecessor turn costs (firstTurnCostUsd / wrapUpCostUsd on agentV2).
 * Shape (existing fields unchanged):
 * getUsage().compaction = { runs, totalCostUsd, avgCostUsd, totalTokens, avgTokens, tokensSaved, handoffRuns, restartOverheadCostUsd, avgHandoffCostUsd,
 *   attempts, okCount, failedCount, timeoutCount, stillOverCount, okRate, lifeCapCount ({ [kind]: n } of `compact-life-cap` lines, not attempts), medianBeforeTokens, medianAfterTokens, medianDropPct,
 *   meanOkCostUsd, failedCostUsd, meanSuccessorFirstTurnCostUsd, predecessorWrapUpTurns, predecessorWrapUpCostUsd,
 *   meanPredecessorWrapUpCostUsd, meanHandoffOverheadCostUsd }
 */
function buildCompaction(agents, floor, compactEvents = [], lifeCapEvents = []) {
  let runs = 0, cost = 0, tokens = 0, saved = 0, handoffRuns = 0, handoffCost = 0;
  for (const a of agents) {
    runs += a.compactions; cost += a.compactCostUsd; tokens += a.compactInputTokens + a.compactOutputTokens; saved += a.compactSavedTokens;
    if (a.handoff) { handoffRuns += 1; handoffCost += a.costUsd; }
  }
  const avgCostUsd = runs ? cost / runs : null;

  // EXP3: compact-step vs-log outcomes (ok | failed | timeout | still-over).
  const attempts = compactEvents.length;
  let okCount = 0, failedCount = 0, timeoutCount = 0, stillOverCount = 0;
  let okCost = 0, okCostCount = 0, failedCost = 0;
  const beforeTokens = [], afterTokens = [], drops = [];
  for (const e of compactEvents) {
    if (e.outcome === "ok") {
      okCount += 1;
      if (e.costUsd !== null) { okCost += e.costUsd; okCostCount += 1; }
      if (e.before !== null && e.before > 0 && e.after !== null && e.after >= 0) {
        beforeTokens.push(e.before); afterTokens.push(e.after); drops.push(e.before > 0 ? (e.before - e.after) / e.before : 0);
      }
    } else if (e.outcome === "failed") { failedCount += 1; if (e.costUsd !== null) failedCost += e.costUsd; }
    else if (e.outcome === "timeout") { timeoutCount += 1; if (e.costUsd !== null) failedCost += e.costUsd; }
    else if (e.outcome === "still-over") { stillOverCount += 1; if (e.costUsd !== null) failedCost += e.costUsd; }
  }
  const median = (arr) => (arr.length ? pctile(arr.slice().sort((x, y) => x - y), 0.5) : null);
  const medianBeforeTokens = median(beforeTokens);
  const medianAfterTokens = median(afterTokens);
  const medianDropPct = drops.length ? round2(median(drops)) : null;
  // mean cost across ok compactions that logged costUsd; fall back to the agent-log compaction cost when none did.
  const meanOkCostUsd = okCostCount ? round2(okCost / okCostCount) : avgCostUsd;
  // okRate derives only from real compact-step events; no metric lines -> null (never 1), so it stays consistent with the counts.
  const okRate = attempts ? round2(okCount / attempts) : null;

  // EXP3 handoff overhead: successor first-turn cost (vs.handoff-from carriers) + predecessor wrap-up turn cost.
  let successorCost = 0, successorCount = 0, wrapUpTurns = 0, wrapUpCost = 0;
  for (const a of agents) {
    if (a.handoff && a.firstTurnCostUsd !== null) { successorCost += a.firstTurnCostUsd; successorCount += 1; }
    if (a.wrapUpTurns > 0) { wrapUpTurns += a.wrapUpTurns; wrapUpCost += a.wrapUpCostUsd; }
  }
  const meanSuccessorFirstTurnCostUsd = successorCount ? round2(successorCost / successorCount) : null;
  const meanPredecessorWrapUpCostUsd = wrapUpTurns ? round2(wrapUpCost / wrapUpTurns) : null;
  const meanHandoffOverheadCostUsd = meanSuccessorFirstTurnCostUsd !== null ? round2(meanSuccessorFirstTurnCostUsd + (meanPredecessorWrapUpCostUsd ?? 0)) : null;

  // idea-2743: `compact-life-cap` lines (crossings past the life cap that fell to handoff). Kept out of attempts/okRate on purpose.
  const lifeCapCount = {};
  for (const e of lifeCapEvents) lifeCapCount[e.kind || "unknown"] = (lifeCapCount[e.kind || "unknown"] ?? 0) + 1;

  return {
    runs, totalCostUsd: cost, avgCostUsd, totalTokens: tokens, avgTokens: runs ? Math.round(tokens / runs) : null,
    tokensSaved: saved, handoffRuns, restartOverheadCostUsd: floor?.restartOverheadCostUsd ?? 0, avgHandoffCostUsd: handoffRuns ? handoffCost / handoffRuns : null,
    attempts, okCount, failedCount, timeoutCount, stillOverCount, okRate, lifeCapCount,
    medianBeforeTokens, medianAfterTokens, medianDropPct, meanOkCostUsd, failedCostUsd: round2(failedCost),
    meanSuccessorFirstTurnCostUsd, predecessorWrapUpTurns: wrapUpTurns, predecessorWrapUpCostUsd: round2(wrapUpCost), meanPredecessorWrapUpCostUsd, meanHandoffOverheadCostUsd,
  };
}

/**
 * Normalize a worker cwd (Windows backslashes -> forward slashes, case-insensitive drive, strip trailing slashes) and
 * return its sanctuary worktree basename (lowercased) so cross-platform logs match the merged branch name.
 */
function normalizeWorktreeCwd(cwd) {
  if (typeof cwd !== "string" || !cwd) return "";
  return cwd
    .trim()
    .replace(/\\/g, "/")
    .replace(/^([A-Za-z]):/, (_, d) => `${d.toLowerCase()}:`)
    .replace(/\/+$/, "");
}
// attributeImplementer() asks this once per (merged unit x agent run): memoise per distinct cwd so getUsage() stays linear (it blocked the runtime ~6s per request).
const unitNameCache = new Map();
const unitNameOfCwd = (cwd) => {
  const hit = typeof cwd === "string" ? unitNameCache.get(cwd) : undefined;
  if (hit !== undefined) return hit;
  const norm = normalizeWorktreeCwd(cwd);
  const idx = norm.lastIndexOf("/");
  const name = norm ? (idx >= 0 ? norm.slice(idx + 1) : norm).toLowerCase() : "";
  if (typeof cwd === "string") unitNameCache.set(cwd, name);
  return name;
};

const NON_IMPLEMENTER_PROFILE_RE = /^(?:Review|Pre-check|Check|Audit|Scout|Art Director|UX Review(?:er)?|Planner|Spec)\b/i;

/** True when a worker run is an implementer candidate rather than a digest/review/check/scout run in the same worktree. */
function isImplementerWorker(a) {
  if (a.role !== "worker") return false;
  if (a.jobKind !== undefined && a.jobKind !== "implementer") return false;
  if (a.roleOnly) return false;
  if (NON_IMPLEMENTER_PROFILE_RE.test(a.profile || "")) return false;
  if (isReviewerTitle(a.title)) return false;
  return true;
}

/** A run carrying a team may only implement units of that Squad's repo (lane ids can repeat across Squads); untagged on either side matches. */
const sameSquad = (unit, agent) => !unit.squad || !agent.team || unit.squad === agent.team;

/** Worker runs bucketed by worktree unit name and by lane, in agent order. heap-stall-1114: attributeImplementer() filtered all
 * ~4k agent runs once per merged unit (~0.8 s of every /usage request); getUsage() now builds this once per request. */
const isWorktreeCwd = (cwd) => /\/worktrees\//i.test(normalizeWorktreeCwd(cwd));
/** usa-55: workers whose worktree is this unit: exact name first; the `unit-`-less alias only when no exact worktree exists. */
const workersOfUnit = (index, want) => { const exact = index.byUnit.get(want) ?? []; return exact.length ? exact : (index.byAlias?.get(want) ?? []); };
/** usa-55: a worker whose own worktree is a merged unit (exact or `unit-`-aliased) is owned by the worktree path, not byRef. */
const ownsMergedWorktree = (index, a) => { const n = unitNameOfCwd(a.cwd); return !!index.mergedNames?.has(n) || (isWorktreeCwd(a.cwd) && !!index.mergedNames?.has(`unit-${n}`)); };
function indexWorkers(agents) {
  const byUnit = new Map();
  const byAlias = new Map(); // usa-55: `unit-<worktree name>` -> workers in a unit-less-named worktree
  const byLane = new Map();
  const bySecondary = new Map(); // usa-58: unit name -> implementer runs that also worked in that unit's worktree
  const byRef = new Map(); // usa-44: unit name -> main-checkout implementer runs whose single primary unit evidence names it
  for (const a of agents) {
    if (a.role !== "worker") continue;
    const wt = unitNameOfCwd(a.cwd);
    getOrSet(byUnit, wt, () => []).push(a);
    // usa-55: some lanes (storybook) name the worktree `sb2-x` but the merged branch `unit-sb2-x`. Alias ONLY real worktree cwds
    // (never a main checkout like .../VibeSquad), kept apart from exact matches so it can never outrank or pollute them.
    if (wt && !wt.startsWith("unit-") && isWorktreeCwd(a.cwd)) getOrSet(byAlias, `unit-${wt}`, () => []).push(a);
    getOrSet(byLane, a.lane, () => []).push(a);
    if (a.unitRef) getOrSet(byRef, a.unitRef, () => []).push(a);
    for (const n of a.unitSecondary ?? []) getOrSet(bySecondary, n, () => []).push(a);
  }
  return { byUnit, byAlias, byLane, byRef, bySecondary };
}

/** usa-44: pick one run among candidates that share a unit. Runs that never completed a turn spent nothing: set them aside
 * when a run that did exists. One profile -> the earliest created; several profiles -> ambiguous (null), as for the worktree path. */
function pickImplementer(cands) {
  const impls = cands.filter(isImplementerWorker);
  const worked = impls.filter((a) => a.turns > 0);
  const pool = worked.length ? worked : impls;
  if (pool.length === 1) return pool[0];
  if (pool.length > 1 && new Set(pool.map((a) => `${a.provider}|${a.profile}`)).size === 1) {
    return pool.slice().sort((x, y) => (x.createdAt ?? Infinity) - (y.createdAt ?? Infinity))[0];
  }
  return null;
}

/** usa-68: several implementer profiles in one unit: implementer = the EARLIEST run (usa-50 burst join stays put) and
 * `shareCands` = every run that did work (zero-turn runs aside), for the pre-FAIL share split in mergedUnitV2. */
function multiProfileHit(cands) {
  const impls = cands.filter(isImplementerWorker);
  const worked = impls.filter((a) => a.turns > 0);
  const pool = worked.length ? worked : impls;
  if (!pool.length) return null;
  const created = (x) => (x.createdAt ?? Infinity);
  const sorted = pool.slice().sort((x, y) => (created(x) === created(y) ? 0 : created(x) < created(y) ? -1 : 1) || String(x.agentId ?? "").localeCompare(String(y.agentId ?? "")));
  return { implementer: sorted[0], miss: null, shareCands: sorted };
}

/** Attribute a merged unit to the implementer worker: sanctuary worktree basename(cwd) === unit (case-insensitive), else the single worker in the lane created before mergedAt. */
function attributeImplementer(unit, agents, index = indexWorkers(agents)) {
  return resolveImplementer(unit, agents, index).implementer;
}

/** usa-55: `{ implementer, miss }` from ONE decision path, so the miss reason can never drift from the attribution. */
function resolveImplementer(unit, agents, index) {
  const mergedAtMs = tsMs(unit.mergedAt);
  // M1 (idea-2759): several same-profile runs that did work were collapsed to the earliest; flag it so matchedCohorts excludes the unit.
  const hit = (implementer, cands) => {
    const impls = cands ? cands.filter(isImplementerWorker) : [];
    const worked = impls.filter((a) => a.turns > 0);
    return { implementer, miss: null, ...((worked.length ? worked : impls).length > 1 ? { multiRun: true } : {}) };
  };
  const miss = (reason) => ({ implementer: null, miss: reason });
  if (!agents.some((a) => a.role === "worker" && sameSquad(unit, a))) return miss("other-repo-unmapped");
  let evidenceMiss = null;
  if (typeof unit.unit === "string" && unit.unit) {
    const want = unit.unit.toLowerCase();
    const cwdMatches = workersOfUnit(index, want).filter((a) => sameSquad(unit, a));
    if (cwdMatches.length === 1 && isImplementerWorker(cwdMatches[0])) return hit(cwdMatches[0]);
    if (cwdMatches.length > 0) {
      const impls = cwdMatches.filter(isImplementerWorker);
      if (impls.length > 0) { // usa-44: zero-turn runs never spent anything
        const one = pickImplementer(impls);
        return one ? hit(one, impls) : multiProfileHit(impls); // usa-68: several profiles -> earliest + shares
      }
    }
    // usa-44: no implementer ran in the unit's worktree. Main-checkout implementers carry the unit in their own evidence
    // (label / work order / tool calls). A run credits one merge only: the earliest merge of that unit name (within the unit's
    // Squad) that is not before the run was created, so a later follow-up run is never credited to an earlier merge (R1 M1).
    const refs = (index.byRef?.get(want) ?? []).filter((a) => sameSquad(unit, a) && isImplementerWorker(a)
      && !ownsMergedWorktree(index, a) // a run whose own worktree is a merged unit is owned by the worktree path
      && (a.createdAt === null || a.createdAt === undefined || mergedAtMs === null || a.createdAt <= mergedAtMs));
    if (refs.length) {
      const list = index.mergesByName?.get(`${unit.squad ?? ""}|${want}`);
      const mine = refs.filter((a) => {
        const first = list?.find((m) => a.createdAt === null || a.createdAt === undefined || m.ms >= a.createdAt);
        return !first || first.sha === unit.sha;
      });
      const picked = pickImplementer(mine);
      if (picked) return hit(picked, mine);
      const multi = mine.length > 0 ? multiProfileHit(mine) : null; // usa-68: several profiles named this unit -> shares, not a miss
      if (multi) return multi;
      return miss(mine.length > 0 ? "ambiguous-implementers" : "evidence-claimed-by-other-merge"); // never fall back to the lane guess (R1 M2)
    }
    // usa-58: no primary-evidence run. A run that implemented this unit as its 2nd/3rd unit is credited (identity only: its cost
    // stays with its primary unit, `shared`), under the same one-merge-per-run rule as above.
    const secondary = (index.bySecondary?.get(want) ?? []).filter((a) => sameSquad(unit, a) && isImplementerWorker(a)
      && !ownsMergedWorktree(index, a)
      && (a.createdAt === null || a.createdAt === undefined || mergedAtMs === null || a.createdAt <= mergedAtMs));
    if (secondary.length && cwdMatches.length === 0) {
      const list = index.mergesByName?.get(`${unit.squad ?? ""}|${want}`);
      const mine = secondary.filter((a) => {
        const first = list?.find((m) => a.createdAt === null || a.createdAt === undefined || m.ms >= a.createdAt);
        return !first || first.sha === unit.sha;
      });
      const picked = pickImplementer(mine);
      if (picked) return { implementer: picked, miss: null, shared: true };
      return miss(mine.length > 0 ? "ambiguous-implementers" : "evidence-claimed-by-other-merge"); // like the primary refs path: never fall to the lane guess (full cost, double count)
    }
    if (cwdMatches.length === 1) return hit(cwdMatches[0]); // unchanged legacy behaviour: a lone non-implementer worktree run
    if (cwdMatches.length > 1) return miss("no-implementer-in-worktree");
    if (!unit.lane) evidenceMiss = "no-worker-cwd-match";
  } else if (!unit.lane) return miss("no-branch");
  if (!unit.lane || mergedAtMs === null) return miss(evidenceMiss ?? "no-lane-implementer");
  const laneWorkers = (index.byLane.get(unit.lane) ?? []).filter((a) => sameSquad(unit, a) && a.createdAt !== null && a.createdAt <= mergedAtMs);
  if (laneWorkers.length === 1) return hit(laneWorkers[0]);
  const laneImpls = laneWorkers.filter(isImplementerWorker);
  return laneImpls.length === 1 ? hit(laneImpls[0]) : miss("no-lane-implementer");
}

/** usa-60 (idea-989): first-try verdict of a merged unit. true/false when a review outcome is known, null when it is not.
 * reviewSource "none" (no `review rN` subject AND no verdict anywhere) is UNKNOWN: it used to read as a first-try PASS
 * (reviewRounds 0 <= 1), the 163/163 artifact on repos whose merge subjects omit `review rN`. A recorded first verdict wins;
 * otherwise the subject's round count. Rows without reviewSource (old ledger rows) keep the legacy rule. */
export function unitFirstTry(u) {
  if (!u || u.reviewSource === "none") return null;
  if (u.anyFailVerdict || (u.fixRounds ?? 0) > 0) return false;
  if (u.firstReviewVerdict === "PASS" || u.firstReviewVerdict === "FAIL") {
    if (u.firstReviewVerdict === "FAIL") return false;
    // Extra subject rounds beyond logged verdicts indicate unlogged rework rounds.
    if (u.reviewVerdicts != null && (u.reviewRounds ?? 0) > u.reviewVerdicts) return false;
    return true;
  }
  return (u.reviewRounds ?? 0) <= 1;
}
/** usa-60: { yes, known, unknown } first-try tally over units; rates divide by `known`, never by units whose outcome is unknown. */
function firstTryTally(units) {
  let yes = 0, known = 0;
  for (const u of units) { const v = unitFirstTry(u); if (v === null) continue; known += 1; if (v) yes += 1; }
  return { yes, known, unknown: units.length - known };
}

/**
 * usa-60 (idea-989): per-request index of reviewer verdicts by 7-char hash prefix. Two sources, the idea-883 ones:
 *   attested   - server-set `done.verdict` entries in <home>/teams/<squad>/log.jsonl (verdict.mjs entryVerdict; entry text never read)
 *   runner     - verdict lines in a reviewer run's own record (agent.verdictLines, jobKind reviewer)
 * `reviewerRuns` = [{ agentId, verdictLines }] of EVERY Squad's reviewer runs (a squad filter must not hide a verdict). Each entry { verdict, hash, tsMs, reviewer, origin }. A unit takes the entries whose hash is a prefix of one of its branch
 * commits (branchShas), deduped by (reviewer, hash): the attested entry wins over the same reviewer's runner line.
 */
function buildReviewVerdictIndex(home, reviewerRuns, exportLog, canonSquad) {
  const byPrefix = new Map();
  const add = (e) => getOrSet(byPrefix, e.hash.slice(0, 7), () => []).push(e);
  const dir = home || vibesquadHome();
  if (!isForbiddenRealHome(dir)) {
    try {
      const teams = join(dir, "teams");
      if (existsSync(teams)) for (const t of readdirSync(teams)) {
        const p = join(teams, t, "log.jsonl");
        if (!existsSync(p)) continue;
        const team = canonSquad(t);
        for (const e of logLines(p)) {
          const override = e.loggedVerdictOverride;
          if (exportLog && override) {
            getOrSet(exportLog.overrides, JSON.stringify([team, override.tip.slice(0, 8)]), () => []).push({ ...override, at: e.t });
          }
          const sameTeam = e.team === undefined || canonSquad(e.team) === team;
          if (exportLog && e.findingEvidence && sameTeam) indexFindingEvidence(exportLog.findings, team, e);
          if (e.type !== "done" || !e.verdict) continue;
          const v = entryVerdict({ type: "done", verdict: e.verdict });
          if (!v || isDocsTarget(v.hash)) continue;
          const row = { verdict: v.verdict, hash: v.hash, tsMs: e.t ?? null, atMs: tsMs(e.ts), reviewer: v.reviewer,
            branch: v.branch, assignedTip: v.assignedTip, reviewBase: v.reviewBase, reviewTip: v.reviewTip, origin: "attested", team: t,
            ...(exportLog && sameTeam && e.agent === v.reviewer && e.reviewCompletionTurnId && { turnId: e.reviewCompletionTurnId }) };
          if (/^[0-9a-f]{7,40}$/.test(v.hash)) add(row);
          // SHA-256 observations join the audit chronology without changing the scoring index.
          else if (exportLog && /^[0-9a-f]{64}$/.test(v.hash)) exportLog.sha256.push(row);
        }
      }
    } catch { /* no team logs */ }
  }
  for (const a of reviewerRuns) for (const l of a.st.verdictLines ?? []) add({ verdict: l.verdict, hash: l.hash, tsMs: l.ts ?? null, reviewer: a.agentId, files: l.files, assignedTip: a.st.reviewTip, origin: "runner-record" });
  return byPrefix;
}

/** usa-60: the verdicts naming one of a unit's branch commits: deduped, earliest first (a FAIL wins a tie). */
function unitReviewVerdicts(index, branchShas) {
  const seen = new Map();
  for (const sha of branchShas ?? []) {
    for (const e of index.get(String(sha).slice(0, 7)) ?? []) {
      if (!String(sha).toLowerCase().startsWith(e.hash)) continue;
      const k = `${e.reviewer}\u0000${String(sha).toLowerCase()}\u0000${e.verdict}`;
      const old = seen.get(k);
      if (!old) { seen.set(k, e); continue; }
      // same verdict from both sources: keep the attested origin but the EARLIEST time (the digest lands after the reviewer wrote it;
      // the later digest ts would push the first FAIL past a fixer the lead spawned straight away)
      const tsMs = old.tsMs !== null && e.tsMs !== null ? Math.min(old.tsMs, e.tsMs) : (old.tsMs ?? e.tsMs);
      seen.set(k, { ...(old.origin !== "attested" && e.origin === "attested" ? e : old), tsMs });
    }
  }
  return [...seen.values()].sort((a, b) => ((a.tsMs ?? Infinity) - (b.tsMs ?? Infinity)) || (a.verdict === b.verdict ? 0 : a.verdict === "FAIL" ? -1 : 1));
}

const FAIL_PRECISION_BASIS = "reviewer-fail-precision";
// Version the scoring rules independently of the basis label. v1 includes exact Review-range evidence.
const FAIL_PRECISION_SCORING_VERSION = "reviewer-fail-precision-v1";
const emptyFailCounts = () => ({ failsConfirmed: 0, failsFalse: 0, failsUnknown: 0 });
const compatibleTips = (a, b) => a.startsWith(b) || b.startsWith(a);
const reviewerGitEvidence = new Map(); // [repo, full FAIL tip, full next tip] -> NUL-delimited changed paths
const MAX_REVIEWER_GIT_PAIRS = 4096;
const MAX_REVIEWER_DIFF_CHARS = 4096;

function reviewerRepo(cwd, repos) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return null;
  const root = repoToplevel(cwd);
  if (root) {
    try { return realpathSync(root); } catch { return null; }
  }
  try { lstatSync(cwd); } catch (error) {
    if (error.code !== "ENOENT") return null;
    // Match the writer-evidence rule for swept worktrees. A Squad's default repo alone is not provenance.
    const matches = repos.filter(({ root }) => resolve(cwd) === resolveManagedWorktreePath(root, basename(cwd)));
    if (matches.length === 1) return matches[0].root;
  }
  return null;
}

// The hook's legacy decision format identifies the event. Its structured refs carry the hashes.
function loggedVerdictOverride(entry) {
  if (!Array.isArray(entry.refs) || entry.refs.length !== 2) return null;
  const [tip, landing] = entry.refs;
  if (![tip, landing].every((ref) => typeof ref === "string" && /^[0-9a-f]{8,64}$/.test(ref))) return null;
  const marker = /^verdict override \((?:merge|push)\) by [^\r\n]+?: tip ([0-9a-f]{8}) merge ([0-9a-f]{8}) [^\r\n]*\[idea-883 vs\.verdictOverride\]$/.exec(entry.text ?? "");
  if (!marker || !tip.startsWith(marker[1]) || !landing.startsWith(marker[2])) return null;
  return { tip, landing };
}

const isReviewTurnId = (id) => typeof id === "string" && /^(?:0|[1-9][0-9]{0,19})$/.test(id);
const isEvidenceReviewer = (id) => typeof id === "string" && id.length > 0 && id.length <= 128
  && id === id.trim() && !/[\x00-\x1f\x7f]/.test(id);
const isFindingId = (id) => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(id);
const hasOnlyFields = (value, fields) => value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
const findingTurnKey = (team, reviewer, turnId) => JSON.stringify([team, reviewer, turnId]);
const priorFindingKey = ({ reviewer, turnId, findingId }) => JSON.stringify([reviewer, turnId, findingId]);

function validFindingDisposition(disposition) {
  if (!hasOnlyFields(disposition, ["prior", "state", "evidence"])) return false;
  const { prior, state, evidence } = disposition;
  if (!hasOnlyFields(prior, ["reviewer", "turnId", "findingId"]) || !isEvidenceReviewer(prior.reviewer)
    || !isReviewTurnId(prior.turnId) || !isFindingId(prior.findingId) || (state !== "fixed" && state !== "false")) return false;
  if (!hasOnlyFields(evidence, ["kind", "path", "line"]) || evidence.kind !== "reviewed-tip-file-line") return false;
  const { path, line } = evidence;
  return typeof path === "string" && path.length <= 240 && !/[\\:\p{Cc}]/u.test(path)
    && path.split("/").every((part) => part && part !== "." && part !== "..")
    && Number.isInteger(line) && line >= 1 && line <= 1_000_000;
}

function readFindingEvidence(entry) {
  const record = entry.findingEvidence;
  if (!hasOnlyFields(record, ["v", "reviewer", "turnId", "repoId", "branch", "tip", "findings", "dispositions"])) return null;
  const { v, reviewer, turnId, repoId, branch, tip, findings, dispositions } = record;
  if (v !== 1 || reviewer !== entry.agent || !isEvidenceReviewer(reviewer) || !isReviewTurnId(turnId)
    || typeof entry.lane !== "string" || !entry.lane || typeof repoId !== "string" || !repoId
    || typeof branch !== "string" || !branch || branch.length > 256
    || typeof tip !== "string" || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(tip)
    || !Array.isArray(findings) || findings.length > 32 || !findings.every(isFindingId) || new Set(findings).size !== findings.length
    || !Array.isArray(dispositions) || dispositions.length > 32 || !dispositions.every(validFindingDisposition)
    || Buffer.byteLength(JSON.stringify(record)) > 16 * 1024) return null;
  return record;
}

function indexFindingEvidence(index, team, { findingEvidence: record }) {
  const { reviewer, turnId, repoId, branch, tip, findings, dispositions } = record;
  const key = findingTurnKey(team, reviewer, turnId);
  // Ignore field and array ordering when comparing replays. A turn with conflicting records is unavailable.
  const signature = JSON.stringify([repoId, branch, tip, [...findings].sort(), [...new Set(dispositions.map(({ prior, state, evidence }) =>
    JSON.stringify([priorFindingKey(prior), state, evidence.path, evidence.line])))].sort()]);
  if (!index.has(key)) index.set(key, { record, signature });
  else if (index.get(key)?.signature !== signature) index.set(key, null);
}

/** Export observations independently of scoring. A changed tip needs an exact recorded range
 * from the failed tip. The landing join uses only the bounded merge walk's exact second parent. */
function* exportReviewVerdictEvidence(index, runs, exportLog, units, parentsByRepo, { home, now, since, until, squad, canonSquad }) {
  const { overrides, findings, sha256 } = exportLog;
  const repos = readSquadRepos(home, now);
  const byReviewer = new Map(runs.map((run) => [run.agentId, run]));
  const byRun = new Map();
  const rootsByCwd = new Map();
  const inWindow = (at) => at != null && at <= now() && (!since || dayOf(at) >= since) && (!until || dayOf(at) <= until);
  function mergeObservation(row, duplicate) {
    if (row.at == null || (duplicate.at != null && duplicate.at < row.at)) row.at = duplicate.at;
    row.conflict ||= duplicate.conflict || !!(row.base && duplicate.base && row.base !== duplicate.base);
    row.base ??= duplicate.base;
    if (duplicate.turnIds) {
      row.turnIds ??= new Set();
      for (const id of duplicate.turnIds) row.turnIds.add(id);
    }
  }
  let count = 0;
  function* verdictGroups() {
    yield* index.values();
    yield sha256;
  }
  for (const entries of verdictGroups()) for (const e of entries) {
    if (++count % USAGE_STEP_EVERY === 0) yield;
    if (e.origin !== "attested" || (e.atMs != null && (e.atMs > now() || (until && dayOf(e.atMs) > until)))) continue;
    const run = byReviewer.get(e.reviewer);
    const team = canonSquad(run?.squad ?? e.team);
    const stamp = run?.st.reviewStamp;
    const branch = e.branch ?? stamp?.branch ?? null;
    const tip = e.assignedTip || e.reviewTip || stamp?.tip || e.hash;
    const conflict = !!(stamp?.conflict || (stamp && (
      branch !== stamp.branch || tip !== stamp.tip || (e.reviewBase && e.reviewBase !== stamp.base)
    )) || (e.reviewTip && e.reviewTip !== tip) || !tip.startsWith(e.hash));
    const exact = !conflict && SHA_RE.test(tip) ? tip : null;
    const root = getOrSet(rootsByCwd, run?.st.cwd, () => reviewerRepo(run?.st.cwd, repos));
    const base = e.reviewBase || stamp?.base;
    const recordedBase = SHA_RE.test(base ?? "") ? base : null;
    const key = JSON.stringify([team, e.reviewer]);
    const group = getOrSet(byRun, key, () => ({ exact: new Map(), partial: new Map() }));
    const records = exact ? group.exact : group.partial;
    const identity = JSON.stringify([branch, exact ?? e.hash, e.verdict]);
    const observation = { reviewer: e.reviewer, team, branch, root, tip: exact, verdict: e.verdict,
      hash: e.hash, at: e.atMs, base: recordedBase, conflict,
      turnIds: e.turnId && team === canonSquad(e.team) ? new Set([e.turnId]) : null };
    const old = records.get(identity);
    if (old) mergeObservation(old, observation);
    else records.set(identity, observation);
  }

  const observations = [];
  const history = new Map();
  const unresolvedRepo = new Map();
  for (const { exact, partial } of byRun.values()) {
    if (++count % USAGE_STEP_EVERY === 0) yield;
    const exactRows = [...exact.values()];
    const records = exactRows.slice();
    // Resolve abbreviated duplicates only after seeing every exact tip for the run.
    for (const row of partial.values()) {
      const matches = exactRows.filter((full) =>
        full.branch === row.branch && full.verdict === row.verdict && full.tip.startsWith(row.hash));
      if (matches.length === 1) mergeObservation(matches[0], row);
      else records.push(row);
    }
    for (const row of records) {
      row.conflict ||= records.length > 1;
      if ((!squad || row.team === squad) && (row.at == null ? !since && !until : inWindow(row.at))) observations.push(row);
      if (!row.branch) continue;
      const branchKey = JSON.stringify([row.team, row.branch]);
      if (!row.root) getOrSet(unresolvedRepo, branchKey, () => []).push(row);
      else getOrSet(history, JSON.stringify([row.root, row.branch]), () => []).push(row);
    }
  }
  const successors = new Map();
  const predecessors = new Map();
  for (const branch of history.values()) {
    if (++count % USAGE_STEP_EVERY === 0) yield;
    branch.sort((a, b) => (a.at ?? -Infinity) - (b.at ?? -Infinity));
    if (branch[0].at == null) continue;
    for (let i = 0; i + 1 < branch.length; i++) {
      const previous = branch[i - 1], current = branch[i], next = branch[i + 1];
      if (current.conflict || next.conflict || !current.tip || !next.tip || current.reviewer === next.reviewer) continue;
      if (current.team !== next.team || !inWindow(next.at)) continue;
      if (previous?.at === current.at || next.at === current.at || next.at === branch[i + 2]?.at) continue;
      if (next.tip !== current.tip && next.base !== current.tip) continue;
      const unknown = unresolvedRepo.get(JSON.stringify([current.team, current.branch]));
      if (unknown?.some((row) => row.at == null || (row.at >= current.at && row.at <= next.at))) continue;
      successors.set(current, { provenance: "inferred", reviewer: next.reviewer, tip: next.tip, at: new Date(next.at).toISOString() });
      predecessors.set(next, current);
    }
  }

  const landings = new Map();
  for (const unit of units) {
    if (!unit.repo || !SHA_RE.test(unit.sha)) continue;
    getOrSet(landings, JSON.stringify([canonSquad(unit.squad), unit.sha]), () => []).push(unit);
  }
  const repoRootsByName = new Map();
  for (const repo of repos) getOrSet(repoRootsByName, repo.name, () => []).push(reviewerRepo(repo.root, repos));
  function overrideOf(row, repo) {
    if (row.verdict !== "FAIL" || row.conflict || !row.tip || !row.branch || row.at == null) return null;
    const roots = repoRootsByName.get(repo);
    if (roots?.length !== 1 || roots[0] !== row.root) return null;
    const matches = (overrides.get(JSON.stringify([row.team, row.tip.slice(0, 8)])) ?? []).filter((entry) =>
      row.tip.startsWith(entry.tip) && inWindow(entry.at) && entry.at > row.at);
    const hashes = new Set(matches.map((entry) => entry.landing));
    if (hashes.size !== 1 || !matches.some((entry) => entry.tip === row.tip)) return null;
    const [landing] = hashes;
    // A decision has no repo field. The same landing in two of the Squad's repos is ambiguous.
    const units = landings.get(JSON.stringify([row.team, landing]));
    if (units?.length !== 1 || units[0].repo !== repo || units[0].unit !== row.branch) return null;
    const landedAt = tsMs(units[0].mergedAt);
    if (!inWindow(landedAt) || row.at >= landedAt || parentsByRepo?.get(repo)?.get(landing)?.[1] !== row.tip) return null;
    return { provenance: "logged-override-link-inferred", landing, refs: [row.tip, landing] };
  }

  observations.sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity)
    || a.reviewer.localeCompare(b.reviewer) || a.verdict.localeCompare(b.verdict));
  const rows = observations.slice(0, MAX_COMMITS);
  const evidenceByRow = new Map();
  if (findings.size) {
    const scopedRoots = new Map();
    for (const repo of repos) {
      if (squad && repo.teams.length && !repo.teams.some((team) => canonSquad(team) === squad)) continue;
      const root = reviewerRepo(repo.root, repos);
      if (root) getOrSet(scopedRoots, repo.name, () => new Set()).add(normRepoKey(root));
    }
    for (const row of rows) {
      if (row.conflict || !row.root || !row.tip || !row.branch || row.turnIds?.size !== 1) continue;
      const [turnId] = row.turnIds;
      const match = findings.get(findingTurnKey(row.team, row.reviewer, turnId))?.record;
      if (!match || match.branch !== row.branch || match.tip !== row.tip) continue;
      const root = normRepoKey(row.root);
      const roots = scopedRoots.get(basename(row.root));
      if (match.repoId === root && roots?.size === 1 && roots.has(root)) evidenceByRow.set(row, match);
    }
  }
  return {
    total: observations.length,
    limit: MAX_COMMITS,
    note: "Null links indicate missing, conflicting, or out-of-scope evidence. Successors infer chronology and exact-tip continuity. Override links infer a match to logged refs and a landing.",
    rows: rows.map((row) => {
      const repo = row.root ? basename(row.root) : null;
      const evidence = evidenceByRow.get(row);
      return { reviewer: row.reviewer, squad: row.team, repo, branch: row.branch, tip: row.tip, verdict: row.verdict,
        at: row.at == null ? null : new Date(row.at).toISOString(), provenance: "attested",
        successor: successors.get(row) ?? null, override: overrideOf(row, repo),
        ...(evidence && { findingEvidence: {
          v: 1, reviewer: row.reviewer, turnId: evidence.turnId, repo, branch: row.branch, tip: row.tip,
          findings: evidence.findings, dispositions: reviewFindingDispositions(evidence, evidenceByRow.get(predecessors.get(row))),
        } }) };
    }),
  };
}

function reviewFindingDispositions(record, previous) {
  if (!previous) return [];
  const matches = new Map();
  for (const disposition of record.dispositions) {
    const { prior, state, evidence } = disposition;
    if (prior.reviewer !== previous.reviewer || prior.turnId !== previous.turnId || !previous.findings.includes(prior.findingId)) continue;
    const key = prior.findingId;
    if (!matches.has(key)) matches.set(key, disposition);
    else {
      const old = matches.get(key);
      if (old && (old.state !== state || old.evidence.path !== evidence.path || old.evidence.line !== evidence.line)) matches.set(key, null);
    }
  }
  return [...matches.values()].filter(Boolean);
}

/** Judge the recorded review sequence, including open branches. An independent same-tip PASS can overturn a FAIL
 * before the first observed change of tip. A PASS on that changed tip can also overturn it given verified descent
 * and a complete diff disjoint from the citations. Only the first changed tip is evaluated. */
function* reviewerFailCounts(index, runs, scoredIds, { home, since, until, git, noSyncGit, now }) {
  const byReviewer = new Map(runs.map((a) => [a.agentId, a]));
  const repos = git ? [] : readSquadRepos(home, now);
  const byBranch = new Map();
  const byRun = new Map();
  const conflictedStamps = new Set();
  for (const entries of index.values()) for (const entry of entries) {
    const a = byReviewer.get(entry.reviewer);
    if (!a) continue;
    const branch = entry.branch;
    const verdicts = getOrSet(byRun, entry.reviewer, () => []);
    const stamp = a.st.reviewStamp;
    const stampConflict = stamp && (
      (branch && branch !== stamp.branch) || (entry.assignedTip && entry.assignedTip !== stamp.tip)
      || (entry.reviewBase && entry.reviewBase !== stamp.base) || (entry.reviewTip && entry.reviewTip !== stamp.tip)
    );
    if (stampConflict && (stamp.tip.startsWith(entry.hash) || entry.assignedTip === stamp.tip)) conflictedStamps.add(entry.reviewer);
    const old = verdicts.find((v) => v.verdict === entry.verdict && compatibleTips(v.hash, entry.hash)
      && (!v.branch || !branch || v.branch === branch));
    const hash = entry.assignedTip?.length === 40 && entry.assignedTip.startsWith(entry.hash) ? entry.assignedTip : entry.hash;
    const at = entry.atMs ?? entry.tsMs;
    if (!old) verdicts.push({ ...entry, hash, branch, at, stamp, family: reviewFamilyOf(a.st.provider, a.st.model) });
    else {
      if (hash.length > old.hash.length) old.hash = hash;
      if (!old.branch) old.branch = branch;
      if (entry.files?.length) old.files = entry.files;
      // Prefer the original verdict time over a digest recorded after the reviewer finished.
      if (at != null && (old.at == null || at < old.at)) old.at = at;
    }
  }
  const counts = new Map();
  const failures = [];
  const reposByCwd = new Map();
  for (const [id, verdicts] of byRun) {
    const a = byReviewer.get(id);
    const cwdRepo = !git && a.st.cwd ? repoToplevel(a.st.cwd) : null;
    const laneRepos = repos.filter((r) => a.squad && r.laneTeam.get(a.st.lane) === a.squad);
    const squadRepos = repos.filter((r) => r.teams.includes(a.squad));
    const candidates = laneRepos.length ? laneRepos : squadRepos.length ? squadRepos : repos;
    const root = git ? "" : cwdRepo ?? (candidates.length === 1 ? candidates[0].root : null);
    for (const v of verdicts) {
      v.branch ??= a.st.reviewBranch ?? worktreeNameOfCwd(a.st.cwd);
      const day = v.at == null ? null : dayOf(v.at);
      if (until && day && day > until) continue;
      if (root !== null && v.branch && v.at != null) {
        v.root = root;
        v.history = getOrSet(byBranch, JSON.stringify([root, v.branch]), () => []);
        v.history.push(v);
      }
      if (v.verdict === "FAIL" && scoredIds.has(id) && (!since || (day && day >= since)) && (!until || day)) failures.push(v);
    }
  }
  for (const history of byBranch.values()) history.sort((a, b) => a.at - b.at);
  const results = new Map();
  function* readGit(root, args) {
    const key = JSON.stringify([root, args]);
    if (!results.has(key)) {
      let value;
      const failed = (error) => args[0] === "merge-base" && error?.status === 1 ? false : null;
      try {
        value = !git && noSyncGit ? yield gitAsyncIn(root)(args).catch(failed) : (git ?? gitIn(root))(args);
      } catch (error) { value = failed(error); }
      results.set(key, value);
    }
    return results.get(key);
  }
  function* resolveTip(root, hash) {
    // A short prefix can become ambiguous when Git objects are added. Resolve it per request.
    return SHA_RE.test(hash) ? hash : (yield* readGit(root, ["rev-parse", "--verify", hash + "^{commit}"]))?.trim();
  }
  function verifiedRepo(v) {
    const { cwd } = byReviewer.get(v.reviewer).st;
    return getOrSet(reposByCwd, cwd, () => reviewerRepo(cwd, repos));
  }
  function* loggedDescent(fail, batch, before, after) {
    const stamp = fail.stamp;
    if (!stamp || stamp.conflict || conflictedStamps.has(fail.reviewer)
      || stamp.tip !== before || stamp.branch !== fail.branch) return false;
    const repo = verifiedRepo(fail);
    if (!repo || (!git && normRepoKey(fail.root) !== normRepoKey(repo))) return false;
    let found = false;
    for (const v of batch) {
      if (verifiedRepo(v) !== repo) return false;
      const stamp = v.stamp;
      if (!stamp) continue;
      if (stamp.conflict || conflictedStamps.has(v.reviewer)
        || stamp.branch !== fail.branch || stamp.base !== before || stamp.tip !== after || v.hash !== after) return false;
      if (stamp.request !== undefined) {
        if (typeof stamp.request !== "string") return false;
        const refs = stamp.request.split("..").map((ref) => ref.trim().toLowerCase());
        if (refs.length !== 2 || !refs.every((ref) => /^[0-9a-f]{7,40}$/.test(ref))
          || (yield* resolveTip(fail.root, refs[0])) !== before || (yield* resolveTip(fail.root, refs[1])) !== after) return false;
      }
      found = true;
    }
    return found;
  }
  function* changedPaths(fail, batch, before, after) {
    const { root } = fail;
    const key = JSON.stringify([normRepoKey(root), before, after]);
    if (!git && reviewerGitEvidence.has(key)) return { paths: reviewerGitEvidence.get(key), complete: true };
    const mergeBase = yield* readGit(root, ["merge-base", before, after]);
    // Exit 1 means Git found no common ancestor. A read error leaves ancestry open to the recorded stamp.
    if (mergeBase === false) return null;
    const ancestor = mergeBase?.trim();
    if ((ancestor && ancestor !== before) || (ancestor !== before && !(yield* loggedDescent(fail, batch, before, after)))) return null;
    // Risk matches can cover the whole branch and omit ordinary files. Read the endpoint diff for path evidence.
    const args = ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", before, after, "--"];
    const paths = yield* readGit(root, args);
    if (paths !== "" && (typeof paths !== "string" || !paths.endsWith("\0"))) {
      // A literal-path retry can verify a cited change when the full diff is unavailable.
      const partial = yield* readGit(root, [...args, ...fail.files.map((file) => `:(top,literal)${file}`)]);
      return typeof partial === "string" && partial.endsWith("\0") ? { paths: partial, complete: false } : null;
    }
    // Cache only Git-verified ancestry. A later attestation may contradict a logged range.
    if (!git && ancestor === before && paths.length <= MAX_REVIEWER_DIFF_CHARS) {
      if (reviewerGitEvidence.size >= MAX_REVIEWER_GIT_PAIRS) reviewerGitEvidence.delete(reviewerGitEvidence.keys().next().value);
      reviewerGitEvidence.set(key, paths);
    }
    return { paths, complete: true };
  }
  for (const fail of failures) {
    const tally = getOrSet(counts, fail.reviewer, emptyFailCounts);
    let result = "failsUnknown";
    const history = fail.history ?? [];
    for (let i = 0; i < history.length;) {
      const start = i++;
      const at = history[start].at;
      while (i < history.length && history[i].at === at) i++;
      if (at < fail.at) continue;
      const batch = history.slice(start, i);
      const changes = batch.filter((v) => !compatibleTips(v.hash, fail.hash));
      if (changes.length) {
        const next = changes[0];
        if (at === fail.at || !batch.every((v) => compatibleTips(v.hash, next.hash)) || !fail.files?.length) break;
        const before = yield* resolveTip(fail.root, fail.hash);
        const after = yield* resolveTip(fail.root, next.hash);
        if (!SHA_RE.test(before) || !SHA_RE.test(after) || before === after) break;
        const evidence = yield* changedPaths(fail, batch, before, after);
        if (!evidence) break;
        const changed = new Set(evidence.paths.split("\0"));
        if (fail.files.some((file) => changed.has(file))) result = "failsConfirmed";
        else if (evidence.complete) for (const pass of batch) {
          if (pass.verdict === "PASS" && (yield* resolveTip(fail.root, pass.hash)) === after) {
            result = "failsFalse";
            break;
          }
        }
        break;
      }
      if (at === fail.at || !fail.family) continue;
      for (const pass of batch) {
        if (pass.verdict !== "PASS" || pass.reviewer === fail.reviewer || !pass.family || pass.family === fail.family) continue;
        const failTip = yield* resolveTip(fail.root, fail.hash);
        if (SHA_RE.test(failTip) && failTip === (yield* resolveTip(fail.root, pass.hash))) {
          result = "failsFalse";
          break;
        }
      }
      if (result === "failsFalse") break;
    }
    tally[result] += 1;
    yield;
  }
  return counts;
}

/** usa-60 (idea-988): worker spawns on the unit after its first FAIL verdict (implementer/fixer kind, never reviewer/digest;
 * respawnOf excluded: a respawn replaces a spawn, it is not another fix round), in spawn order, each with the verdict that
 * followed it (`next`). */
function unitFixSpawns(u, verdicts, index, mergedAtMs) {
  const firstFail = verdicts.find((v) => v.verdict === "FAIL" && v.tsMs !== null);
  if (!firstFail || typeof u.unit !== "string" || !u.unit) return [];
  const want = u.unit.toLowerCase();
  const cands = new Set([...workersOfUnit(index, want), ...(index.byRef?.get(want) ?? [])]);
  const out = [];
  for (const a of cands) {
    if (a.respawnOf || a.jobKind !== "implementer" || !sameSquad(u, a)) continue;
    if (a.createdAt === null || a.createdAt === undefined || a.createdAt <= firstFail.tsMs) continue;
    if (mergedAtMs !== null && a.createdAt > mergedAtMs) continue;
    const nextV = verdicts.find((v) => v.tsMs !== null && v.tsMs > a.createdAt);
    out.push({ agentId: a.agentId, provider: a.provider, model: baseModel(a.model), profile: a.profile, createdAt: a.createdAt, next: nextV ? nextV.verdict : null });
  }
  return out.sort((x, y) => x.createdAt - y.createdAt || String(x.agentId).localeCompare(String(y.agentId)));
}

/** usa-55: enumerated reasons a merged unit has no implementer (set by resolveImplementer). */
export const ATTRIBUTION_MISS_REASONS = ["no-branch", "no-lane-implementer", "ambiguous-implementers", "no-implementer-in-worktree", "evidence-claimed-by-other-merge", "other-repo-unmapped", "no-worker-cwd-match", "ledger-archived-no-agent", "ledger-archived-unattributed"];

/** usa-55: attributed/total over the raw merged units (ledger-folded rows are added later), split by lane, repo and miss reason. */
function buildAttributionCoverage(merged) {
  const tally = (key) => {
    const m = {};
    for (const u of merged) {
      const e = (m[key(u) ?? "none"] ??= { attributed: 0, total: 0 });
      e.total += 1;
      if (u.implementerAgentId) e.attributed += 1;
    }
    return m;
  };
  const attributed = merged.filter((u) => u.implementerAgentId).length;
  const byMiss = {};
  for (const u of merged) if (!u.implementerAgentId) byMiss[u.attributionMiss ?? "unknown"] = (byMiss[u.attributionMiss ?? "unknown"] ?? 0) + 1;
  return { attributed, total: merged.length, rate: merged.length ? Math.round((attributed / merged.length) * 1000) / 1000 : null, byLane: tally((u) => u.lane), byRepo: tally((u) => u.repo), byMiss };
}

/** handoff entries (type "handoff") from the vs-log dirs under home (logs and teams), deduped (same entry lands in both). */
function readHandoffs(home) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return [];
  const files = [];
  try {
    const logs = join(dir, "logs");
    if (existsSync(logs)) for (const n of readdirSync(logs)) if (n.endsWith(".jsonl")) files.push(join(logs, n));
  } catch { /* none */ }
  try {
    const teams = join(dir, "teams");
    if (existsSync(teams)) for (const t of readdirSync(teams)) {
      const p = join(teams, t, "log.jsonl");
      if (existsSync(p)) files.push(p);
    }
  } catch { /* none */ }
  const seen = new Set();
  const out = [];
  for (const file of files) {
    for (const e of logLines(file)) {
      if (e.type !== "handoff") continue;
      const t = e.t;
      if (t === null) continue;
      const lane = typeof e.lane === "string" && e.lane ? e.lane : "";
      const key = `${lane}\u0000${t}\u0000${String(e.text ?? "").slice(0, 60)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ lane, ts: t });
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/**
 * usa-38 EXP3: `compact-step` metric lines from the vs logs (type "metric", text starts "compact-step "), deduped on
 * agent+ts (the same entry lands in both logs/*.jsonl and teams/<t>/log.jsonl). Fields: kind, agent, outcome
 * (ok|failed|timeout|still-over), before, after (tokens, "?" when the compaction never finished), ms, costUsd, tokens.
 */
function readCompactStepEvents(home, { squad, laneTeams } = {}) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return [];
  const num = (v) => (typeof v === "string" && v !== "" && v !== "?" && Number.isFinite(Number(v)) ? Number(v) : null);
  const seen = new Set();
  const out = [];
  for (const file of vsLogFiles(dir)) {
    for (const e of logLines(file)) {
      if (e.type !== "metric" || e.t === null) continue;
      const text = typeof e.text === "string" ? e.text : "";
      if (!text.startsWith("compact-step ")) continue;
      const own = typeof e.team === "string" && e.team ? e.team : typeof e.squad === "string" && e.squad ? e.squad : null;
      if (squad && (own ?? laneTeams?.get(e.lane)) !== squad) continue;
      const agent = /agent=(\S+)/.exec(text)?.[1] ?? "";
      const key = `${agent}\u0000${e.t}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        kind: /^compact-step\s+(\S+)/.exec(text)?.[1] ?? "",
        agent,
        outcome: /outcome=(\S+)/.exec(text)?.[1] ?? "",
        before: num(/before=(\S+)/.exec(text)?.[1]),
        after: num(/after=(\S+)/.exec(text)?.[1]),
        ms: num(/ms=(\S+)/.exec(text)?.[1]),
        costUsd: num(/costUsd=(\S+)/.exec(text)?.[1]),
        tokens: num(/tokens=(\S+)/.exec(text)?.[1]),
      });
    }
  }
  return out;
}

/**
 * usa-131 (idea-2881): per-day lifecycle table over the SAME cached logLines the compaction readers use (no new scan). Records are deduped on
 * agent+ts+type (an entry lands in both logs/*.jsonl and teams/<t>/log.jsonl). sources[m] is false only when no vs log file exists at all.
 */
/**
 * usa-132 (idea-2917): only real Squads count toward lifecycle metrics. Test/fixture teams (teams/t, sq, squad, x, zz-*, spill-tests, quickstart ...)
 * leave rows in ~/.vibesquad/teams/<t>/log.jsonl that inflated handoffs/day ~8x. Exclusion is by fixture-name deny-list for UNREGISTERED ids only (a team in the registry always counts;
 * unregistered non-fixture ids keep history). Rows whose refs point into vs-test-tmp are fixture rows whatever the team.
 */
const FIXTURE_TEAM_RE = /^(t|sq|squad|x|y|z|test|tmp|spill-tests|quickstart|_unassigned|zz-.*|team-zz-.*)$/;
const hasTestTmpRef = (e) => e.testRef === true; // set by logLinesUnsafe when any ref contains vs-test-tmp

/** logs/<team>--<lane>.jsonl mirror: owner is the filename prefix (never the row's team stamp). Peel the row's lane off the end, else the last `--`. null = no owner in the name. */
function mirrorFileOwner(e, file) {
  if (basename(dirname(file)) !== "logs") return null;
  const base = basename(file);
  if (!base.endsWith(".jsonl")) return null;
  const stem = base.slice(0, -".jsonl".length);
  if (typeof e.lane === "string" && e.lane && stem.endsWith(`--${e.lane}`) && stem.length > e.lane.length + 2) return stem.slice(0, -(e.lane.length + 2));
  const i = stem.lastIndexOf("--");
  return i > 0 ? stem.slice(0, i) : null;
}

function readLifecyclePerDay(home, nowMs, { squad, laneTeams } = {}) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return buildLifecyclePerDay([], { nowMs, sources: Object.fromEntries(LIFECYCLE_METRICS.map((m) => [m, false])) });
  const files = vsLogFiles(dir);
  const registered = new Set(readLaneTeamIds(dir)); // registry membership = positive evidence of a real Squad (deny-list applies only to unregistered ids)
  const isFixtureOwner = (o) => !!o && !registered.has(o) && FIXTURE_TEAM_RE.test(o);
  const seen = new Set();
  const recs = [];
  for (const file of files) {
    const fileOwner = basename(dirname(dirname(file))) === "teams" ? basename(dirname(file)) : null; // teams/<t>/log.jsonl
    if (isFixtureOwner(fileOwner)) continue;
    for (const e of logLines(file)) {
      if (e.t === null || !lifecycleMetricOf(e) || hasTestTmpRef(e)) continue;
      const owner = fileOwner ?? mirrorFileOwner(e, file) ?? logOwner(e, file, laneTeams); // ONE owner: team logs = directory, mirrors = filename prefix first, stamp only when the name has none; used for exclusion AND squad scoping
      if (isFixtureOwner(owner)) continue;
      if (squad && owner !== squad) continue;
      const key = `${e.agent ?? ""}\u0000${e.t}\u0000${e.type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      recs.push(e);
    }
  }
  const none = files.length === 0;
  return buildLifecyclePerDay(recs, { nowMs, sources: none ? Object.fromEntries(LIFECYCLE_METRICS.map((m) => [m, false])) : {} });
}

/**
 * idea-2743: `compact-life-cap <kind> agent=<id> count=.. cap=.. before=..` metric lines (server/compact-crossing.mjs lifeCapMetric),
 * deduped on agent+ts like readCompactStepEvents. A separate reader: these are not compact-step attempts. -> [{ kind, agent }]
 */
/** Owning Squad of a vs-log record: its own team/squad field, else the teams/<t>/log.jsonl it was read from, else the lane map (last: two Squads can share a lane id). */
function logOwner(e, file, laneTeams) {
  if (typeof e.team === "string" && e.team) return e.team;
  if (typeof e.squad === "string" && e.squad) return e.squad;
  if (basename(file) === "log.jsonl" && basename(dirname(dirname(file))) === "teams") return basename(dirname(file));
  // Legacy rows without a team stamp: logs/<team>--<lane>.jsonl is the writer's mirror of the team log. A team id may contain `--`,
  // so never split the name; peel the row's own lane off the end. No match -> unknown owner (skipped, never double counted).
  if (basename(dirname(file)) === "logs" && typeof e.lane === "string" && e.lane) {
    const suffix = `--${e.lane}.jsonl`;
    const base = basename(file);
    if (base.endsWith(suffix) && base.length > suffix.length) return base.slice(0, -suffix.length);
    return null;
  }
  return laneTeams?.get(e.lane) ?? null;
}

function readCompactLifeCapEvents(home, { squad, laneTeams } = {}) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return [];
  const seen = new Set();
  const out = [];
  for (const file of vsLogFiles(dir)) {
    for (const e of logLines(file)) {
      if (e.type !== "metric" || e.t === null) continue;
      const text = typeof e.text === "string" ? e.text : "";
      if (!text.startsWith("compact-life-cap ")) continue;
      if (squad && logOwner(e, file, laneTeams) !== squad) continue;
      const agent = /agent=(\S+)/.exec(text)?.[1] ?? "";
      const key = `${agent}\u0000${e.t}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: /^compact-life-cap\s+(\S+)/.exec(text)?.[1] ?? "", agent });
    }
  }
  return out;
}

// Recent vs-log signals for the periodic usage review (usa-9): @usa/usage-lane notes, friction (blockers, FAIL
// completions, restart-feedback, cap/queue/failover decisions) and compact mcp-alias metric counts. Harvested from
// <home>/logs/*.jsonl and <home>/teams/*/log.jsonl, deduped like readHandoffs (the same entry lands in both). Entries
// with ts <= sinceMs are dropped (sinceMs null/undefined -> no filter). Newest wins; the combined signal list is capped
// at 25 lines. Malformed lines and missing dirs never throw.
const NOTE_TYPES = new Set(["metric", "decision", "blocker", "handoff"]);
const FRICTION_DECISION_RE = /\b(?:cap|queue|jam|failover|re-dispatch|archiv|timeout|stuck|retry)\b/i;
// plugin-agent metric noise (hook-timing / prompt-injection) never counts as a @usa/usage note.
const PLUGIN_METRIC_NOISE_RE = /^(?:plugin:|hook-timing\b|prompt-injection\b)/i;
export function readUsageLogSignals(home, opts = {}) { return drainSync(usageLogSignalsSteps(home, opts)); }
function* usageLogSignalsSteps(home, { sinceMs, squad } = {}) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return { notes: [], friction: [], mcpAlias: [], spawnHygiene: [], templateDrift: [] };
  const files = vsLogFiles(dir); // cached, sliced reader (logLines): no sync re-read/re-parse per call
  const seen = new Set();
  const hits = []; // { lane, ts, type, text, agent, note, friction } before the 25-line cap
  const mcpCounts = new Map(); // "tool|lane" -> count
  const hygieneCounts = new Map(); // idea-2743: "kind|team|lane" -> count (team-mismatch / lane-autofix / team-label-fallback)
  const driftLatest = new Map(); // idea-2743: team -> { ts, rules } newest `template-drift:` line (a state, so sinceMs does not apply)
  let n = 0;
  for (const file of files) {
    for (const e of logLines(file)) {
      if (++n % USAGE_STEP_EVERY === 0) yield;
      const t = e.t;
      if (t === null || t === undefined) continue;
      const lane = typeof e.lane === "string" && e.lane ? e.lane : "";
      const textStr = typeof e.text === "string" ? e.text : "";
      const agent = typeof e.agent === "string" ? e.agent : "";
      const type = e.type;
      if (type === "metric" && textStr.startsWith("template-drift:")) {
        const m = /^template-drift:\s*(\S+)\s.*?:\s*([\w,-]+)\s*$/.exec(textStr);
        if (m && (!squad || m[1] === squad) && t >= (driftLatest.get(m[1])?.ts ?? 0)) driftLatest.set(m[1], { ts: t, rules: m[2].split(",").filter(Boolean) });
        continue;
      }
      if (sinceMs !== null && sinceMs !== undefined && t <= sinceMs) continue;
      const hm = type === "metric" ? /^(team-mismatch|lane-autofix|team-label-fallback):/.exec(textStr) : null;
      const hteam = hm ? (hm[1] === "team-mismatch" ? /\bderived=(\S+)/ : /\bteam=(\S+)/).exec(textStr)?.[1] ?? "?" : "";
      if (hm && squad && hteam !== squad) continue; // Squad scope first, so another Squad's same-ms row cannot shadow this one
      const key = hm ? `${lane}\u0000${t}\u0000${hteam}\u0000${textStr}` : `${lane}\u0000${t}\u0000${hteam}\u0000${textStr.slice(0, 60)}`; // hygiene rows: full text, so distinct same-ms rows both count
      if (seen.has(key)) continue;
      seen.add(key);
      if (type === "metric") {
        if (hm) {
          const team = hteam;
          const k = `${hm[1]}|${team}|${lane || "-"}`;
          hygieneCounts.set(k, (hygieneCounts.get(k) ?? 0) + 1);
          continue; // spawn-hygiene counters, never listed as note/friction lines
        }
      }
      if (type === "metric" && textStr.startsWith("mcp-alias:")) {
        const m = /mcp-alias:\s*tool=(\S+)(?:\s+\S+)*\s+lane=(\S+)/.exec(textStr);
        const tool = m?.[1] ?? "?";
        const mlane = m?.[2] ?? lane;
        const k = `${tool}|${mlane}`;
        mcpCounts.set(k, (mcpCounts.get(k) ?? 0) + 1);
        continue; // mcp-alias metrics are compact-counted, never listed as note/friction lines
      }
      const isNote = (textStr.includes("@usa") || lane === "usage") && NOTE_TYPES.has(type)
        && !(type === "metric" && (PLUGIN_METRIC_NOISE_RE.test(textStr) || agent === "plugin"));
      const isFriction = type === "blocker" || type === "restart-feedback"
        || (type === "metric" && textStr.startsWith("restart-feedback:"))
        || (type === "done" && reportsFailure(textStr))
        || (type === "decision" && FRICTION_DECISION_RE.test(textStr));
      if (isNote || isFriction) hits.push({ lane, ts: t, type, text: textStr, agent, note: isNote, friction: isFriction });
    }
  }
  hits.sort((a, b) => b.ts - a.ts);
  const capped = hits.slice(0, 25);
  const strip = (h) => ({ lane: h.lane, ts: h.ts, type: h.type, text: h.text, agent: h.agent });
  const mcpAlias = [...mcpCounts.entries()].map(([k, count]) => {
    const [tool, lane] = k.split("|");
    return { tool, lane, count };
  }).sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool) || a.lane.localeCompare(b.lane));
  const spawnHygiene = [...hygieneCounts.entries()].map(([k, count]) => {
    const [kind, team, hlane] = k.split("|");
    return { kind, team, lane: hlane === "-" ? "" : hlane, count };
  }).sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind) || a.team.localeCompare(b.team) || a.lane.localeCompare(b.lane));
  // Only the rules that stay unresolved: `template-drift-seen.json` holds each Squad's current rule list (the writer logs nothing when drift clears).
  let seenDrift = null;
  try { seenDrift = JSON.parse(readFileSync(join(dir, "template-drift-seen.json"), "utf8").replace(/^\uFEFF/, "")); } catch { /* no seen file: trust the log */ }
  const templateDrift = [...driftLatest.entries()].map(([team, v]) => {
    const live = seenDrift && typeof seenDrift === "object" ? String(seenDrift[team] ?? "").split(",").filter(Boolean) : null;
    return { team, rules: v.rules.filter((r) => (r === "no-hub-lane" || r === "no-paths") && (!live || live.includes(r))), ts: v.ts };
  }).filter((d) => d.rules.length).sort((a, b) => a.team.localeCompare(b.team));
  return { notes: capped.filter((h) => h.note).map(strip), friction: capped.filter((h) => h.friction).map(strip), mcpAlias, spawnHygiene, templateDrift };
}

/** Plan cycles: for each handoff ts, ms to the last merge before the next handoff (handoffs without a merge are skipped). */
function planCycles(handoffTs, mergeMs) {
  const hts = [...handoffTs].sort((a, b) => a - b);
  const cycles = [];
  for (let i = 0; i < hts.length; i++) {
    const next = i + 1 < hts.length ? hts[i + 1] : Infinity;
    const last = mergeMs.filter((m) => m >= hts[i] && m < next).at(-1);
    if (last !== undefined) cycles.push(Math.max(0, last - hts[i]));
  }
  return cycles;
}

function usageTeamsFile(home) {
  const own = home ? join(home, "teams.json") : null;
  return own && !isForbiddenRealHome(home) && existsSync(own) ? own : resolveTeamsFilePath(gitRepoRoot());
}

/** ids of all Squads registered in <home>/teams.json. */
function readLaneTeamIds(home) {
  try {
    const t = JSON.parse(readFileSync(usageTeamsFile(home), "utf8").replace(/^﻿/, ""));
    return (t.teams ?? []).map((x) => (x?.id ? String(x.id) : null)).filter(Boolean);
  } catch { return []; }
}

/** lane id -> first Squad (team) id that owns it, from <home>/teams.json. */
function readLaneTeams(home) {
  const map = new Map();
  try {
    const t = JSON.parse(readFileSync(usageTeamsFile(home), "utf8").replace(/^﻿/, ""));
    for (const team of t.teams ?? []) for (const l of team.lanes ?? []) if (l?.id && team?.id && !map.has(String(l.id))) map.set(String(l.id), String(team.id));
  } catch { /* no teams.json */ }
  return map;
}

// ---------------------------------------------------------------- Plan completion score (usa-46, idea-297)
// getUsage() gains planScores: { pooled, byLane[], byLead[], bySquad[], minN: 5 }. Source: vs-log handoff/done entries with a `plan`
// field (or `plan=docs/PLAN_*.md` in the text for older lines), grouped by (squad, lane, plan). Started = first Buddy handoff
// (lead -> lead transfers are not starts; they move credit). Done = latest `done` with pass:true or PASS in the text.
// Score = done / started over plans started > PLAN_SCORE_FRESH_MS ago; fewer than minN scored plans -> score null, insufficient true.
export const PLAN_SCORE_MIN_N = 5;
const PLAN_SCORE_FRESH_MS = 3 * 86400_000;
const PLAN_SCORE_STALE_MS = 7 * 86400_000;
const PLAN_ROWS_MAX = 50;
const PLAN_TEXT_RE = /\bplan=(docs\/PLAN_[^\s;,)]+\.md)/i;
const LEAD_TRANSFER_RE = /^lead\s+(rn-[\w-]+)\s*->\s*(rn-[\w-]+)/;
const isBuddyHandoff = (e, roleByAgent) => e.role === "brainstorm" || roleByAgent?.get(e.agent) === "brainstorm" || /\bbuddy\s*->\s*lead\b/i.test(e.text ?? "");
const planOf = (e) => (typeof e.plan === "string" && e.plan ? e.plan : (PLAN_TEXT_RE.exec(e.text ?? "")?.[1] ?? null));
const medianOf = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };

function planRow(plans, now, extra) {
  const scored = plans.filter((p) => now - p.startedAt > PLAN_SCORE_FRESH_MS);
  const scoredDone = scored.filter((p) => p.doneAt !== null).length;
  const open = plans.filter((p) => p.doneAt === null);
  const insufficient = scored.length < PLAN_SCORE_MIN_N;
  const score = insufficient || !scored.length ? null : Math.round((scoredDone / scored.length) * 1000) / 1000;
  return {
    ...extra, started: plans.length, done: plans.length - open.length, open: open.length,
    stale: open.filter((p) => now - p.startedAt > PLAN_SCORE_STALE_MS).length,
    scored: scored.length, scoredDone, score, insufficient,
    medianCycleMs: medianOf(plans.filter((p) => p.doneAt !== null).map((p) => Math.max(0, p.doneAt - p.startedAt))),
    buddy: { handedOff: scored.length, reachedDone: scoredDone, score },
  };
}

/** Pure. entries: autonomy-style log entries { ts(ms), lane, type, text, squad, agent, role, plan, pass }. */
export function buildPlanScores(entries, { now = Date.now(), squad = null, roleByAgent = null } = {}) {
  const groups = new Map();
  for (const e of [...entries].sort((a, b) => a.ts - b.ts)) {
    if (e.type !== "handoff" && e.type !== "done") continue;
    if (squad && e.squad !== squad) continue;
    const plan = planOf(e);
    if (!plan) continue;
    const key = `${e.squad ?? ""}\u0000${e.lane}\u0000${plan}`;
    const g = getOrSet(groups, key, () => ({ squad: e.squad ?? null, lane: e.lane, plan, startedAt: null, transfers: [], dones: [], firstLead: null, buddy: null }));
    if (e.type === "handoff") {
      const tr = LEAD_TRANSFER_RE.exec(e.text ?? "");
      if (tr) g.transfers.push({ ts: e.ts, from: tr[1], to: tr[2] });
      else if (g.startedAt === null && isBuddyHandoff(e, roleByAgent)) { g.startedAt = e.ts; g.buddy = e.agent ?? null; }
    } else if (e.pass === true || /\bPASS\b/.test(e.text ?? "")) {
      g.dones.push({ ts: e.ts, agent: e.agent ?? null });
    }
  }
  const plans = [];
  for (const g of groups.values()) {
    if (g.startedAt === null) continue;
    const d = g.dones.filter((x) => x.ts >= g.startedAt).at(-1) ?? null;
    const tr = d ? g.transfers.filter((t) => t.ts <= d.ts).at(-1) : g.transfers.at(-1);
    plans.push({
      squad: g.squad, lane: g.lane, plan: g.plan, startedAt: g.startedAt, doneAt: d ? d.ts : null,
      startLead: g.transfers[0]?.from ?? d?.agent ?? null,
      doneLead: d ? (tr?.to ?? d.agent ?? null) : null,
      buddy: g.buddy, currentLead: tr?.to ?? d?.agent ?? null,
    });
  }
  const group = (keyOf) => { const m = new Map(); for (const p of plans) { const k = keyOf(p); if (k !== null) getOrSet(m, k, () => []).push(p); } return m; };
  const byLane = [...group((p) => `${p.squad ?? ""}|${p.lane}`).values()].map((ps) => planRow(ps, now, { squad: ps[0].squad, lane: ps[0].lane })).sort((a, b) => b.started - a.started || a.lane.localeCompare(b.lane));
  const bySquad = [...group((p) => p.squad ?? "unknown").entries()].map(([sq, ps]) => planRow(ps, now, { squad: sq })).sort((a, b) => a.squad.localeCompare(b.squad));
  // per lead agent: started credited to the first receiving lead, done to the lead holding the plan at done time
  const leads = new Map();
  const lead = (id) => getOrSet(leads, id, () => ({ lead: id, lane: null, started: 0, done: 0 }));
  for (const p of plans) {
    if (p.startLead) { const l = lead(p.startLead); l.started += 1; l.lane = p.lane; }
    if (p.doneLead) { const l = lead(p.doneLead); l.done += 1; l.lane = p.lane; }
  }
  const byLead = [...leads.values()].sort((a, b) => b.started - a.started || a.lead.localeCompare(b.lead));
  // usa-51: per-plan drilldown rows, newest first, capped. currentLead = lead holding the plan (last lead->lead transfer, else the done agent).
  const rows = [...plans].sort((a, b) => b.startedAt - a.startedAt).slice(0, PLAN_ROWS_MAX).map((p) => ({
    path: p.plan, team: p.squad, lane: p.lane, buddy: p.buddy, currentLead: p.currentLead, startedAt: p.startedAt, doneAt: p.doneAt,
    status: p.doneAt !== null ? "done" : now - p.startedAt > PLAN_SCORE_STALE_MS ? "stale" : "open",
    cycleMs: p.doneAt !== null ? Math.max(0, p.doneAt - p.startedAt) : null,
  }));
  return { pooled: planRow(plans, now, {}), byLane, byLead, bySquad, plans: rows, minN: PLAN_SCORE_MIN_N };
}

// ---------------------------------------------------------------- Autonomy scorecard (usa-24, idea-161)
// getUsage({ squad }) result gains: `squad` (filter or null), `squads` (all known Squad ids), and
//   autonomy: {
//     ownerTouches: { total, needsYou, you, xsquadInput, perMergedUnit, unitsPerOwnerTouch, perHandoff },   // ratios null when denominator 0
//     unassistedStreak: { current, longest },            // consecutive merged units with 0 owner touches since the previous merge
//     stalls: { total, blockers, failRuns, medianUnblockMs, p90UnblockMs },
//     planAutonomy: { handoffs, mergedUnits, unitsPerHandoff, avgPlanCycleMs },
//     bySquad: [{ squad, mergedUnits, turns, costUsd, firstTryPassRate, avgReviewRounds, costPerUnit, ownerTouches,
//                 unitsPerOwnerTouch, longestUnassistedStreak, stalls, medianUnblockMs }],   // every Squad, even when filtered
//   }
// Owner touch = vs-log `needs-you` | `you` | `decision` matching /xsquad input/i. Stall = `blocker` or `done` with FAIL; unblock time =
// ms from a stall or needs-you to the next `decision` / `done` PASS / merge on the same lane (unresolved ones are not counted).
const XSQUAD_INPUT_RE = /\bxsquad input\b/i;

/** Log entries { ts, lane, type, text, squad } from <home>/logs and <home>/teams/<t>/log.jsonl, deduped like readUsageLogSignals.
 * teams/<t>/log.jsonl is read first so its dir name wins as the Squad; logs/<squad>--<lane>.jsonl falls back to its prefix. */
function readAutonomyEntries(home, laneTeams) { return drainSync(autonomyEntriesSteps(home, laneTeams)); }
function* autonomyEntriesSteps(home, laneTeams) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return [];
  const files = [];
  try {
    const teams = join(dir, "teams");
    if (existsSync(teams)) for (const t of readdirSync(teams)) { const p = join(teams, t, "log.jsonl"); if (existsSync(p)) files.push({ file: p, squad: t }); }
  } catch { /* none */ }
  try {
    const logs = join(dir, "logs");
    if (existsSync(logs)) for (const n of readdirSync(logs)) if (n.endsWith(".jsonl")) files.push({ file: join(logs, n), squad: n.includes("--") ? n.split("--")[0] : null });
  } catch { /* none */ }
  const seen = new Set();
  const out = [];
  let n = 0;
  for (const { file, squad } of files) {
    for (const e of logLines(file)) {
      if (++n % USAGE_STEP_EVERY === 0) yield;
      const t = e.t;
      if (t === null) continue;
      const lane = typeof e.lane === "string" && e.lane ? e.lane : "";
      const textStr = typeof e.text === "string" ? e.text : "";
      const key = `${lane}\u0000${t}\u0000${textStr.slice(0, 60)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const own = typeof e.team === "string" && e.team ? e.team : typeof e.squad === "string" && e.squad ? e.squad : null;
      out.push({ ts: t, lane, type: e.type, text: textStr, squad: squad ?? own ?? laneTeams.get(lane) ?? null, agent: typeof e.agent === "string" ? e.agent : null, role: typeof e.role === "string" ? e.role : null, plan: typeof e.plan === "string" ? e.plan : null, pass: e.pass === true, ...(e.verdict && typeof e.verdict === "object" ? { verdict: e.verdict } : {}) });
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

const pctile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] : null);
const ratio2 = (n, d) => (d ? Math.round((n / d) * 100) / 100 : null);
const isFailDone = (e) => {
  if (e.type !== "done") return false;
  const v = entryVerdict(e);
  if (v) return v.verdict === "FAIL";
  return reportsFailure(e.text);
};
const isPassDone = (e) => {
  if (e.type !== "done") return false;
  const v = entryVerdict(e);
  if (v) return v.verdict === "PASS";
  return /\bPASS\b/i.test(e.text) && !reportsFailure(e.text);
};
/** Index of the first value > x in an ascending number array (arr.length when none). */
function firstAfter(arr, x) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (arr[mid] > x) hi = mid; else lo = mid + 1; }
  return lo;
}

/** Autonomy KPIs for one scope: entries (sorted by ts) and merged units ({ lane, mergedAtMs }) already filtered to the Squad. */
function* autonomySteps(entries, mergedUnits) {
  const touches = entries.filter((e) => e.type === "needs-you" || e.type === "you" || (e.type === "decision" && XSQUAD_INPUT_RE.test(e.text)));
  const needsYou = touches.filter((e) => e.type === "needs-you").length;
  const you = touches.filter((e) => e.type === "you").length;
  const handoffEntries = entries.filter((e) => e.type === "handoff");
  // usa-28: owner touches only exist from the first log entry on, so a merge older than that (e.g. EFI git history from
  // before its logs begin) has unknown assistance: counting it as "unassisted" made the streak equal every merge.
  const coverageStart = entries.length ? entries[0].ts : Infinity;
  const merges = mergedUnits.filter((u) => u.mergedAtMs !== null && u.mergedAtMs !== undefined && u.mergedAtMs >= coverageStart).sort((a, b) => a.mergedAtMs - b.mergedAtMs);
  // heap-stall-1114: the streak and unblock scans were O(merges x touches) and O(stalls x entries) (~0.35 s per /usage); they
  // now binary-search ascending ts lists (entries and merges are ts-sorted, so the first hit after a ts is the same one).
  // streak: a merge is unassisted when no owner touch landed since the previous merge
  yield;
  const touchTs = touches.map((e) => e.ts);
  let current = 0, longest = 0, prev = -Infinity;
  for (const m of merges) {
    const i = firstAfter(touchTs, prev);
    if (i < touchTs.length && touchTs[i] <= m.mergedAtMs) current = 0;
    else current += 1;
    longest = Math.max(longest, current);
    prev = m.mergedAtMs;
  }
  yield;
  // stalls + time-to-unblock
  const stalls = entries.filter((e) => e.type === "blocker" || isFailDone(e));
  const resolveTsByLane = new Map(); // lane -> ts of `decision` / `done` PASS entries, ascending
  const mergeTsByLane = new Map(); // lane -> mergedAtMs, ascending
  for (const e of entries) if (e.type === "decision" || isPassDone(e)) getOrSet(resolveTsByLane, e.lane, () => []).push(e.ts);
  for (const m of merges) getOrSet(mergeTsByLane, m.lane, () => []).push(m.mergedAtMs);
  yield;
  const unblock = [];
  for (const s of entries.filter((e) => e.type === "blocker" || e.type === "needs-you" || isFailDone(e))) {
    let best = null;
    const rts = resolveTsByLane.get(s.lane);
    if (rts) { const i = firstAfter(rts, s.ts); if (i < rts.length) best = rts[i]; }
    const mts = mergeTsByLane.get(s.lane);
    if (mts) { const i = firstAfter(mts, s.ts); if (i < mts.length && (best === null || mts[i] < best)) best = mts[i]; }
    if (best !== null) unblock.push(best - s.ts);
  }
  unblock.sort((a, b) => a - b);
  const handoffsByLane = new Map();
  for (const h of handoffEntries) getOrSet(handoffsByLane, h.lane, () => []).push(h.ts);
  const cycles = [];
  for (const [lane, hts] of handoffsByLane) cycles.push(...planCycles(hts, mergeTsByLane.get(lane) ?? []));
  return {
    ownerTouches: {
      total: touches.length, needsYou, you, xsquadInput: touches.length - needsYou - you,
      perMergedUnit: ratio2(touches.length, merges.length), unitsPerOwnerTouch: merges.length ? ratio2(merges.length, touches.length) : null, perHandoff: ratio2(touches.length, handoffEntries.length),
    },
    unassistedStreak: { current, longest },
    stalls: {
      total: stalls.length, blockers: stalls.filter((e) => e.type === "blocker").length, failRuns: stalls.filter(isFailDone).length,
      medianUnblockMs: pctile(unblock, 0.5), p90UnblockMs: pctile(unblock, 0.9),
    },
    planAutonomy: {
      handoffs: handoffEntries.length, mergedUnits: merges.length, unitsPerHandoff: ratio2(merges.length, handoffEntries.length),
      avgPlanCycleMs: cycles.length ? Math.round(cycles.reduce((s, c) => s + c, 0) / cycles.length) : null,
    },
  };
}

/** Autonomy block + per-Squad comparison rows. `merged` (UNFILTERED) carry { squad, lane, mergedAtMs, reviewRounds }; `agents` carry { squad, turns, costUsd }. */
function* buildAutonomySteps({ entries, merged, agents, squads, squad }) {
  const inSquad = (s) => !squad || s === squad;
  const scoped = yield* autonomySteps(entries.filter((e) => inSquad(e.squad)), merged.filter((u) => inSquad(u.squad)));
  // heap-stall-1114: bucket once (order kept) instead of re-filtering every entry / unit / agent run per Squad.
  const group = (list) => { const m = new Map(); for (const x of list) getOrSet(m, x.squad, () => []).push(x); return m; };
  const entriesBy = group(entries), mergedBy = group(merged), agentsBy = group(agents);
  const bySquad = [];
  for (const sq of squads) {
    const mine = mergedBy.get(sq) ?? [];
    const a = yield* autonomySteps(entriesBy.get(sq) ?? [], mine);
    const mineAgents = agentsBy.get(sq) ?? [];
    const costUsd = mineAgents.reduce((t, x) => t + x.costUsd, 0);
    const rounds = mine.reduce((t, u) => t + (u.reviewRounds ?? 0), 0);
    bySquad.push({
      squad: sq, mergedUnits: mine.length, turns: mineAgents.reduce((t, x) => t + x.turns, 0), costUsd,
      firstTryPassRate: (() => { const t = firstTryTally(mine); return t.known ? Math.round((t.yes / t.known) * 1000) / 1000 : null; })(),
      avgReviewRounds: mine.length ? Math.round((rounds / mine.length) * 100) / 100 : null,
      costPerUnit: mine.length ? costUsd / mine.length : null,
      mergedInCoverage: a.planAutonomy.mergedUnits, // idea-192
      ownerTouches: a.ownerTouches.total, unitsPerOwnerTouch: a.ownerTouches.unitsPerOwnerTouch,
      longestUnassistedStreak: a.unassistedStreak.longest, stalls: a.stalls.total, medianUnblockMs: a.stalls.medianUnblockMs,
    });
  }
  return { ...scoped, bySquad };
}

/** Maximal clusters of >=min timestamps within windowMs, merged when they overlap. Returns [{ firstAt, lastAt, count }]. */
function findStorms(tsList, windowMs, min) {
  const ts = tsList.filter((t) => t !== null && t !== undefined).map(Number).sort((a, b) => a - b);
  const storms = [];
  for (let i = 0; i < ts.length; i++) {
    let j = i;
    while (j < ts.length && ts[j] - ts[i] <= windowMs) j++;
    if (j - i >= min) {
      const firstAt = ts[i];
      const lastAt = ts[j - 1];
      const last = storms[storms.length - 1];
      if (last && firstAt <= last.lastAt) last.lastAt = Math.max(last.lastAt, lastAt);
      else storms.push({ firstAt, lastAt });
    }
  }
  return storms.map((s) => ({ firstAt: s.firstAt, lastAt: s.lastAt, count: ts.filter((t) => t >= s.firstAt && t <= s.lastAt).length }));
}

export const LEAD_LONG_THRESHOLD_MIN = 1;
export const LEAD_LONG_THRESHOLD_MAX = 1000;
/** Clamp ?leadLongThreshold=N to [1, 1000], falling back to LEAD_LONG_TURN_MIN (80) when omitted or non-numeric. */
export function clampLeadLongThreshold(raw) {
  if (raw === undefined || raw === null || raw === "") return LEAD_LONG_TURN_MIN;
  const n = Number(raw);
  if (!Number.isFinite(n)) return LEAD_LONG_TURN_MIN;
  return Math.min(LEAD_LONG_THRESHOLD_MAX, Math.max(LEAD_LONG_THRESHOLD_MIN, Math.trunc(n)));
}

/** usa-40 / usa-63: lead long-tail (turn > threshold) split, pooled and per team. Whole-log, unfiltered by squad/day like the other v2 rollups. */
function buildLeadLongTurns(allAgentSquads, threshold = LEAD_LONG_TURN_MIN) {
  const thresh = clampLeadLongThreshold(threshold);
  const zero = () => ({ turns: 0, costUsd: 0 });
  const mk = () => ({ productive: zero(), waiting: zero(), loop: zero(), other: zero() });
  const pooled = mk();
  const by = new Map();
  const byLR = new Map(); // usa-49: per (team, lane, role), lead + brainstorm
  for (const { st, squad } of allAgentSquads) {
    if (!st.leadTurns?.length) continue;
    let seen = null;
    let lt = null;
    for (const t of st.leadTurns) {
      if (t.turn <= thresh) continue;
      if (!lt) { lt = mk(); seen = new Map(); }
      let k;
      if (t.waiting) {
        k = "waiting";
      } else {
        const repeated = !t.productive && t.sigs.some((g) => (seen.get(g) ?? 0) >= 2);
        for (const g of t.sigs) seen.set(g, (seen.get(g) ?? 0) + 1);
        k = t.productive ? "productive" : repeated ? "loop" : "other";
      }
      lt[k].turns += 1;
      lt[k].costUsd += t.costUsd;
    }
    if (!lt) continue;
    const lr = getOrSet(byLR, JSON.stringify([squad ?? "unknown", st.lane ?? "", st.role]), () => ({ teamId: squad ?? "unknown", lane: st.lane ?? "", role: st.role, ...mk() }));
    for (const k of ["productive", "waiting", "loop", "other"]) { lr[k].turns += lt[k].turns; lr[k].costUsd += lt[k].costUsd; }
    if (st.role !== "lead") continue; // pooled + bySquad stay lead-only (usa-56 already folds former-lead -> lead at foldIdentity)
    const row = getOrSet(by, squad ?? "unknown", mk);
    for (const k of ["productive", "waiting", "loop", "other"]) {
      for (const dst of [pooled[k], row[k]]) { dst.turns += lt[k].turns; dst.costUsd += lt[k].costUsd; }
    }
  }
  return { threshold: thresh, pooled, bySquad: [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([teamId, r]) => ({ teamId, ...r })),
    byLaneRole: [...byLR.values()].sort((a, b) => a.teamId.localeCompare(b.teamId) || a.lane.localeCompare(b.lane) || a.role.localeCompare(b.role)) };
}

/** usa-63 (EXP7b): turn trigger distribution (totals, byRole, byLaneRole) with postHandoff + postHandoffPredecessor counts/cost per trigger. */
function buildTurnTriggers(agentStates) {
  const mkBucket = () => ({ turns: 0, costUsd: 0, postHandoffTurns: 0, postHandoffCostUsd: 0, postHandoffPredecessorTurns: 0, postHandoffPredecessorCostUsd: 0 });
  const mkMap = () => Object.fromEntries(TURN_TRIGGERS.map((k) => [k, mkBucket()]));
  const addTo = (dst, e) => {
    dst.turns += e.turns;
    dst.costUsd += e.costUsd;
    if (e.postHandoff) { dst.postHandoffTurns += e.turns; dst.postHandoffCostUsd += e.costUsd; }
    if (e.postHandoffPredecessor) { dst.postHandoffPredecessorTurns += e.turns; dst.postHandoffPredecessorCostUsd += e.costUsd; }
  };
  const totals = mkMap();
  const byRole = new Map();
  const byLR = new Map();
  for (const { st, squad } of agentStates) {
    if (!st.turnTriggers?.size) continue;
    const role = st.role || "unknown";
    const r = getOrSet(byRole, role, () => ({ role, turns: 0, costUsd: 0, byTrigger: mkMap() }));
    const lr = getOrSet(byLR, JSON.stringify([squad ?? "unknown", st.lane ?? "", role]), () => ({ teamId: squad ?? "unknown", lane: st.lane ?? "", role, turns: 0, costUsd: 0, byTrigger: mkMap() }));
    for (const e of st.turnTriggers.values()) {
      const k = TURN_TRIGGERS.includes(e.trigger) ? e.trigger : "none";
      addTo(totals[k], e);
      addTo(r.byTrigger[k], e);
      r.turns += e.turns; r.costUsd += e.costUsd;
      addTo(lr.byTrigger[k], e);
      lr.turns += e.turns; lr.costUsd += e.costUsd;
    }
  }
  const roleOrd = (role) => { const i = ROLE_ORDER.indexOf(role); return i >= 0 ? i : ROLE_ORDER.length; };
  return {
    triggers: [...TURN_TRIGGERS],
    totals,
    byRole: [...byRole.values()].sort((a, b) => roleOrd(a.role) - roleOrd(b.role) || a.role.localeCompare(b.role)),
    byLaneRole: [...byLR.values()].sort((a, b) => a.teamId.localeCompare(b.teamId) || a.lane.localeCompare(b.lane) || roleOrd(a.role) - roleOrd(b.role) || a.role.localeCompare(b.role)),
  };
}

/** usa-63 (Per3): pre-handoff vs successor catch-up (postHandoff, capped at POST_HANDOFF_CAP) vs predecessor lingering (postHandoffPredecessor), plus successorLifetime. */
function buildPostHandoffCost(agentStates) {
  const mk = () => ({
    preHandoff: { turns: 0, costUsd: 0 },
    postHandoff: { turns: 0, costUsd: 0 },
    postHandoffPredecessor: { turns: 0, costUsd: 0 },
    successorLifetime: { turns: 0, costUsd: 0 },
    catchupCapped: 0,
  });
  const finish = (x) => {
    const tot = x.preHandoff.costUsd + x.postHandoff.costUsd + x.postHandoffPredecessor.costUsd;
    return {
      ...x,
      postHandoffShare: tot > 0 ? Math.round((x.postHandoff.costUsd / tot) * 1000) / 1000 : null,
      postHandoffPredecessorShare: tot > 0 ? Math.round((x.postHandoffPredecessor.costUsd / tot) * 1000) / 1000 : null,
    };
  };
  const totals = mk();
  const byRole = new Map();
  for (const { st } of agentStates) {
    if (!st.turnTriggers?.size) continue;
    const role = st.role || "unknown";
    const r = getOrSet(byRole, role, mk);
    if (st.catchupCapped) {
      totals.catchupCapped += 1;
      r.catchupCapped += 1;
    }
    for (const e of st.turnTriggers.values()) {
      const side = e.postHandoff ? "postHandoff" : e.postHandoffPredecessor ? "postHandoffPredecessor" : "preHandoff";
      totals[side].turns += e.turns;
      totals[side].costUsd += e.costUsd;
      r[side].turns += e.turns;
      r[side].costUsd += e.costUsd;
      if (e.successorLifetime) {
        totals.successorLifetime.turns += e.turns;
        totals.successorLifetime.costUsd += e.costUsd;
        r.successorLifetime.turns += e.turns;
        r.successorLifetime.costUsd += e.costUsd;
      }
    }
  }
  const roleOrd = (role) => { const i = ROLE_ORDER.indexOf(role); return i >= 0 ? i : ROLE_ORDER.length; };
  return {
    cap: POST_HANDOFF_CAP,
    totals: finish(totals),
    byRole: [...byRole.entries()]
      .sort(([a], [b]) => roleOrd(a) - roleOrd(b) || a.localeCompare(b))
      .map(([role, x]) => ({ role, ...finish(x) })),
  };
}

/** A spawn counts as failed once it has ENDED (exited / parked / archived after starting / spawn error) with 0 turns, or exited with an error.
 * A created-only, still-running, or queued-then-archived (never started) 0-turn agent is pending/cancelled, not failed. respawnOf is not a failure: the original run is. */
const isFailedSpawn = (a) => Boolean(a.exitError) || ((a.turns ?? 0) === 0 && Boolean(a.ended));

/** Merge overlapping storm/fan-out intervals for the same (lane, role). */
function mergeStormEntries(entries) {
  entries.sort((a, b) => a.lane.localeCompare(b.lane) || a.role.localeCompare(b.role) || Date.parse(a.firstAt) - Date.parse(b.firstAt));
  const merged = [];
  for (const e of entries) {
    const last = merged[merged.length - 1];
    if (last && last.lane === e.lane && last.role === e.role && Date.parse(e.firstAt) <= Date.parse(last.lastAt)) {
      last.lastAt = Date.parse(e.lastAt) > Date.parse(last.lastAt) ? e.lastAt : last.lastAt;
      last.windowMs = Date.parse(last.lastAt) - Date.parse(last.firstAt);
      last.count = Math.max(last.count, e.count);
      last.countExclRespawns = Math.max(last.countExclRespawns ?? 0, e.countExclRespawns ?? 0);
      last.zeroTurnExits = (last.zeroTurnExits ?? 0) + (e.zeroTurnExits ?? 0);
    } else {
      merged.push({ ...e });
    }
  }
  return merged;
}

/** Spawn-retry storms vs healthy parallel fan-out (usa-70):
 * - Fail storm (`spawnStorms`): >=3 failed spawns (ended 0-turn or exitError) created in 2m, or >=3 zero-turn/error exits in 5m, per (lane, role).
 * - Fan-out (`spawnFanOut`): >=3 spawns created in 2m per (lane, role) that do not overlap a fail storm (e.g. normal parallel dispatch where spawns did real work). */
function computeSpawnStorms(agents) {
  const groups = new Map();
  for (const a of agents) {
    const lane = a.lane || "unknown";
    const role = a.role || "unknown";
    const g = getOrSet(groups, `${lane}|${role}`, () => ({
      lane, role,
      created: [], createdExclRespawns: [],
      failedCreated: [], failedCreatedExclRespawns: [],
      zeroExits: [], zeroExitsExclRespawns: [],
    }));
    if (a.createdAt !== null && a.createdAt !== undefined) {
      g.created.push(a.createdAt);
      if (!a.respawnOf) g.createdExclRespawns.push(a.createdAt);
      if (isFailedSpawn(a)) {
        g.failedCreated.push(a.createdAt);
        if (!a.respawnOf) g.failedCreatedExclRespawns.push(a.createdAt);
      }
    }
    if (a.exited && (a.turns === 0 || a.exitError) && a.exitTs !== null && a.exitTs !== undefined) {
      g.zeroExits.push(a.exitTs);
      if (!a.respawnOf) g.zeroExitsExclRespawns.push(a.exitTs);
    }
  }
  const stormEntries = [];
  const fanOutEntries = [];
  for (const g of groups.values()) {
    const laneFailEntries = [];
    for (const s of findStorms(g.failedCreated, SPAWN_BURST_WINDOW_MS, SPAWN_BURST_MIN)) {
      const countExclRespawns = g.failedCreatedExclRespawns.filter((t) => t >= s.firstAt && t <= s.lastAt).length; // usa-40: burst count with the one-time respawns dropped
      laneFailEntries.push({ lane: g.lane, role: g.role, count: s.count, countExclRespawns, windowMs: s.lastAt - s.firstAt, firstAt: new Date(s.firstAt).toISOString(), lastAt: new Date(s.lastAt).toISOString(), zeroTurnExits: 0, kind: "fail" });
    }
    for (const s of findStorms(g.zeroExits, ZERO_TURN_EXIT_WINDOW_MS, ZERO_TURN_EXIT_MIN)) {
      laneFailEntries.push({ lane: g.lane, role: g.role, count: s.count, countExclRespawns: g.zeroExitsExclRespawns.filter((t) => t >= s.firstAt && t <= s.lastAt).length, windowMs: s.lastAt - s.firstAt, firstAt: new Date(s.firstAt).toISOString(), lastAt: new Date(s.lastAt).toISOString(), zeroTurnExits: s.count, kind: "fail" });
    }
    const mergedFail = mergeStormEntries(laneFailEntries);
    stormEntries.push(...mergedFail);
    const failRanges = mergedFail.map((f) => [Date.parse(f.firstAt), Date.parse(f.lastAt)]);
    for (const s of findStorms(g.created, SPAWN_BURST_WINDOW_MS, SPAWN_BURST_MIN)) {
      if (failRanges.some(([lo, hi]) => s.firstAt <= hi && s.lastAt >= lo)) continue;
      const countExclRespawns = g.createdExclRespawns.filter((t) => t >= s.firstAt && t <= s.lastAt).length;
      fanOutEntries.push({ lane: g.lane, role: g.role, count: s.count, countExclRespawns, windowMs: s.lastAt - s.firstAt, firstAt: new Date(s.firstAt).toISOString(), lastAt: new Date(s.lastAt).toISOString(), zeroTurnExits: 0, kind: "fan-out" });
    }
  }
  return { spawnStorms: mergeStormEntries(stormEntries), spawnFanOut: mergeStormEntries(fanOutEntries) };
}

/** usa-50 (idea-788): index agents by (team, lane), sorted by createdAt, so each merged unit's implementer can look up its
 * dispatch burst by binary search (no O(n^2) over all agents). */
function buildDispatchBurstIndex(agents) {
  const groups = new Map();
  for (const a of agents) {
    if (a.createdAt === null || a.createdAt === undefined) continue;
    if (a.jobKind === "lead" || a.jobKind === "brainstorm") continue; // workers only
    getOrSet(groups, `${a.team ?? ""}|${a.lane ?? ""}`, () => []).push(a);
  }
  for (const g of groups.values()) g.sort((x, y) => x.createdAt - y.createdAt);
  return groups;
}

/** Burst sizes for one implementer agent: `size` = same-lane implementers (no respawnOf) created within +-SPAWN_BURST_WINDOW_MS
 * of it, itself included (solo = 1); `all` = same rule over any worker jobKind. Both null when the implementer isn't on disk. */
function dispatchBurstFor(index, implementer) {
  if (!implementer || implementer.createdAt === null || implementer.createdAt === undefined) return { size: null, all: null };
  const g = index.get(`${implementer.team ?? ""}|${implementer.lane ?? ""}`) ?? [];
  const lo = implementer.createdAt - SPAWN_BURST_WINDOW_MS, hi = implementer.createdAt + SPAWN_BURST_WINDOW_MS;
  let a = 0, b = g.length; // first index with createdAt >= lo
  while (a < b) { const m = (a + b) >> 1; if (g[m].createdAt < lo) a = m + 1; else b = m; }
  let size = 0, all = 0, selfSeen = false;
  for (let i = a; i < g.length && g[i].createdAt <= hi; i++) {
    const x = g[i];
    if (x === implementer) selfSeen = true;
    if (x.respawnOf && x !== implementer) continue;
    all += 1;
    if (x.jobKind === "implementer") size += 1;
  }
  if (!selfSeen) { size += 1; all += 1; }
  return { size, all };
}

// ---------------------------------------------------------------- benchmark ledger, A/B workflow, savings, cohorts, floor (usa-10)

const WF_TAG_RE = /\[wf:([^\]]+)\]/i;
const WF_SOURCE_ORDER = ["tag", "label", "derived"];
/** Collapse a group's source set into a deterministic string ("tag", "tag+label", …) in precedence order. */
const wfSourceOf = (set) => [...set].sort((a, b) => WF_SOURCE_ORDER.indexOf(a) - WF_SOURCE_ORDER.indexOf(b)).join("+");
// usa-31: Opus 5.5 tier rates ($ per million tokens) for the all-Opus routing baseline.
const OPUS_FRESH_IN_PER_MT = 5;
const OPUS_CACHE_READ_PER_MT = 0.5;
const OPUS_CACHE_WRITE_PER_MT = 6.25;
const OPUS_OUT_PER_MT = 25;
const OPUS_BLENDED_IN_FALLBACK_PER_MT = 0.85; // ~90% cache-read blend, used when no Opus rows exist
const OPUS_MODEL_RE = /^claude-(?:opus|fable)/i;
const BRIEF_TOKENS = 5000; // isolated workers each carry a <5k brief (spec)

/** The reviewer run attributed to a merged unit (idea-300): the reviewer run(s) in the unit's worktree (else the lane's
 * cwd-less reviewer runs created between the implementer and the merge), most recent first. Returns the agent, or null
 * when no reviewer run can be attributed. */
function attributeReviewerAgent(unit, implementer, index) {
  const mergedAtMs = tsMs(unit.mergedAt);
  const isRev = (a) => a.jobKind === "reviewer" && sameSquad(unit, a);
  let revs = typeof unit.unit === "string" && unit.unit ? workersOfUnit(index ?? {byUnit:new Map()}, unit.unit.toLowerCase()).filter(isRev) : [];
  if (!revs.length && unit.lane && mergedAtMs !== null && implementer) {
    revs = (index?.byLane.get(unit.lane) ?? []).filter((a) => isRev(a) && !unitNameOfCwd(a.cwd) && a.createdAt !== null && a.createdAt >= (implementer.createdAt ?? 0) && a.createdAt <= mergedAtMs);
  }
  if (!revs.length) return null;
  return revs.slice().sort((x, y) => (y.createdAt ?? 0) - (x.createdAt ?? 0))[0];
}

const legacyReviewerId = Object.keys(MODEL_FAMILIES).find(id => MODEL_FAMILIES[id].workflow?.legacyReviewerFallback);
const legacyReviewerFamily = legacyReviewerId ? `${legacyReviewerId}-review` : "unknown-review";

/** usa-86: the one reviewer-less shim: an "unknown-review" unit keeps the legacy "gemini-review" name in workflow modes and byWorkflow groups. */
function wfReviewerFamily(reviewerFamily) { return reviewerFamily === "unknown-review" ? legacyReviewerFamily : reviewerFamily; }

/** Reviewer family for a merged unit: the attributed reviewer run's provider -> `${usageWorkflowFamily}-review`. No reviewer run found:
 * "unknown-review" when the unit was reviewed (reviewRounds > 0) or the implementer is known (usa-86: no longer assumed Gemini, so a
 * Gemini-written unit is not counted as Gemini x Gemini self-review), else "no-review". */
function attributeReviewerFamily(unit, implementer, reviewer) {
  if (reviewer) {
    const fam = usageWorkflowFamily(reviewer.provider, reviewer.model);
    if (fam) return `${fam}-review`;
  }
  return (unit.reviewRounds ?? 0) > 0 || implementer ? "unknown-review" : "no-review";
}

/** Workflow mode precedence (usa-34): (1) explicit `[wf:<mode>]` tag in the merge subject (pilot tags kept verbatim),
 * (2) the attributed implementer run's `wf` label (stamped at dispatch by wf-label.mjs), (3) derived dynamically as
 * `${implModel} · ${stakes} -> ${reviewerFamily}` (usa-29). No tag and no implementer = "unattributed". An empty or
 * "unknown" wf label falls through to derived. Returns `{ mode, source }` with source "tag" | "label" | "derived". */
function classifyWorkflow(unit, implementer, reviewerFamily = legacyReviewerFamily) {
  const m = WF_TAG_RE.exec(unit?.subject ?? "");
  if (m) return { mode: m[1].trim().toLowerCase() || "unattributed", source: "tag" };
  if (!implementer) return { mode: "unattributed", source: "derived" };
  const wf = normalizeWfLabel(implementer.wfLabel);
  if (wf && wf !== "unknown") return { mode: wf, source: "label" };
  return { mode: `${implementer.model ? baseModel(implementer.model) : (usageWorkflowFamily(implementer.provider, implementer.model) || "unknown")} · ${implementer.stakes ?? "normal"} -> ${reviewerFamily}`, source: "derived" };
}

/** String form for the per-unit ledger field; `classifyWorkflow` is the single source of the precedence logic. */
function classifyWorkflowMode(unit, implementer, reviewerFamily = legacyReviewerFamily) {
  return classifyWorkflow(unit, implementer, reviewerFamily).mode;
}

/** usa-68: how a merged unit splits across implementer profiles. Units with implementerShares weight units/first-try/rounds/fix
 * by s.share and cost by s.costUsd (each model bills its own spend); others are one whole part. Fields fall back to the unit's. */
function unitParts(u, implementer) {
  const sh = Array.isArray(u.implementerShares) && u.implementerShares.length > 1 ? u.implementerShares : null;
  if (!sh) return [{ w: 1, cost: Number.isFinite(u.costUsd) ? u.costUsd : 0, inputTokens: u.inputTokens ?? 0, outputTokens: u.outputTokens ?? 0, turns: u.turns ?? null, workflowMode: null, family: u.implementerFamily ?? implementer?.family ?? null, provider: u.implementerProvider ?? null, whole: true }];
  const wsum = sh.reduce((n, x) => n + (x.share ?? 0), 0);
  return sh.map((x) => ({ w: wsum > 0 ? (x.share ?? 0) / wsum : 1 / sh.length, cost: x.costUsd ?? 0, inputTokens: x.inputTokens ?? 0, outputTokens: x.outputTokens ?? 0, turns: x.turns ?? 0, workflowMode: x.workflowMode ?? null, family: x.family ?? u.implementerFamily ?? null, provider: x.provider ?? u.implementerProvider ?? null, whole: false }));
}

/** A/B workflow rollup. Cost/tokens per unit come from the attributed implementer (one worker ≈ one unit). */
function buildByWorkflow(merged, agentById) {
  const groups = new Map();
  const r6 = (n) => Math.round(n * 1e6) / 1e6; // usa-68: fractional units carry float noise
  for (const u of merged) {
    const implementer = u.implementerAgentId ? agentById.get(u.implementerAgentId) : null;
    const unitMode = u.workflowMode ?? classifyWorkflowMode(u, implementer);
    const ft = unitFirstTry(u);
    for (const p of unitParts(u, implementer)) {
      const w = p.w;
      const workflowMode = p.workflowMode ?? unitMode;
      const g = getOrSet(groups, workflowMode, () => ({
        workflowMode, implementerModel: u.implementerModel ?? (implementer?.model ? baseModel(implementer.model) : null), stakes: u.stakes ?? (implementer ? (implementer.stakes ?? "normal") : null),
        // usa-86 (lead decision, keep): same wfReviewerFamily shim as the mode name, so reviewer-less units stay "-> gemini-review"
        // and the owner's era cohorts do not split; the unit's own reviewerFamily still says "unknown-review".
        reviewerFamily: wfReviewerFamily(u.reviewerFamily) ?? null,
        wfSources: new Set(),
        families: new Map(),
        units: 0, firstTryPassCount: 0, firstTryKnown: 0, reviewRoundsSum: 0, costUsd: 0,
        inputTokens: 0, outputTokens: 0, locAdded: 0, locDeleted: 0, unitCycleSum: 0, unitCycleCount: 0,
        fixAfterMergeCount: 0, knownCostUnits: 0, costUnits: 0,
      }));
      g.wfSources.add(u.wfSource ?? "derived");
      g.units += w;
      if (ft !== null) { g.firstTryKnown += w; if (ft) g.firstTryPassCount += w; }
      g.reviewRoundsSum += (u.reviewRounds ?? 0) * w;
      const cost = p.cost;
      if (!u.implementerShared) g.costUnits += w; // usa-58: a shared (identity-only) credit carries no cost: not a $0 unit
      g.costUsd += cost;
      g.inputTokens += p.inputTokens;
      g.outputTokens += p.outputTokens;
      g.locAdded += (u.locAdded ?? 0) * w;
      g.locDeleted += (u.locDeleted ?? 0) * w;
      if (cost > 0) g.knownCostUnits += w;
      if (u.unitCycleMs !== null && u.unitCycleMs !== undefined) { g.unitCycleSum += u.unitCycleMs * w; g.unitCycleCount += w; }
      if (u.fixAfterMerge) g.fixAfterMergeCount += w;
      // usa-65: quota family sub-breakdown inside each workflow arm (pre-R10 / absent -> "unlabeled")
      const fam = familyKeyOf(p.family);
      const fg = getOrSet(g.families, fam, () => ({ family: fam, units: 0, turns: 0, costUsd: 0, costUnits: 0, firstTryPassCount: 0, firstTryKnown: 0 }));
      fg.units += w;
      fg.turns += p.turns ?? (!u.implementerShared ? implementer?.turns : 0) ?? 0;
      if (!u.implementerShared) fg.costUnits += w;
      fg.costUsd += cost;
      if (ft !== null) { fg.firstTryKnown += w; if (ft) fg.firstTryPassCount += w; }
    }
  }
  for (const g of groups.values()) {
    for (const k of ["units", "firstTryPassCount", "firstTryKnown", "reviewRoundsSum", "fixAfterMergeCount", "knownCostUnits", "costUnits"]) g[k] = r6(g[k]);
    for (const f of g.families.values()) for (const k of ["units", "costUnits", "firstTryPassCount", "firstTryKnown"]) f[k] = r6(f[k]);
  }
  return [...groups.values()].map((g) => {
    const totalLoc = g.locAdded + g.locDeleted;
    return {
      workflowMode: g.workflowMode,
      wfSource: wfSourceOf(g.wfSources),
      implementerModel: g.implementerModel, stakes: g.stakes, reviewerFamily: g.reviewerFamily,
      units: g.units,
      firstTryPassRate: g.firstTryKnown ? Math.round((g.firstTryPassCount / g.firstTryKnown) * 1000) / 1000 : (g.units ? null : 0),
      unknownReviewUnits: g.units - g.firstTryKnown,
      avgReviewRounds: g.units ? Math.round((g.reviewRoundsSum / g.units) * 100) / 100 : 0,
      costUsd: g.costUsd,
      costPerUnit: g.costUnits ? g.costUsd / g.costUnits : null,
      costPer100Loc: totalLoc > 0 ? (g.costUsd / totalLoc) * 100 : null,
      tokensPerUnit: g.costUnits ? Math.round(((g.inputTokens + g.outputTokens) / g.costUnits) * 100) / 100 : 0,
      avgUnitCycleMs: g.unitCycleCount ? Math.round(g.unitCycleSum / g.unitCycleCount) : null,
      fixAfterMergeRate: g.units ? Math.round((g.fixAfterMergeCount / g.units) * 1000) / 1000 : 0,
      costCoverage: g.costUnits ? Math.round((g.knownCostUnits / g.costUnits) * 1000) / 1000 : 0,
      byFamily: [...g.families.values()].map((f) => ({
        family: f.family,
        units: f.units,
        turns: f.turns,
        costUsd: f.costUsd,
        costPerUnit: f.costUnits ? f.costUsd / f.costUnits : null,
        firstTryPassCount: f.firstTryPassCount,
        firstTryKnown: f.firstTryKnown,
        firstTryPassRate: f.firstTryKnown ? Math.round((f.firstTryPassCount / f.firstTryKnown) * 1000) / 1000 : null,
      })).sort((a, b) => b.units - a.units || b.costUsd - a.costUsd || a.family.localeCompare(b.family)),
    };
  }).sort((a, b) => b.units - a.units || a.workflowMode.localeCompare(b.workflowMode));
}

/**
 * idea-2759 r3: ONE normalizer for the cohort join and export. A model id registered for this provider (agy claude-sonnet-5-5-medium) is kept exactly;
 * otherwise the effort suffix (-high / [medium]) strips. Pool-prefixed where the provider's pool qualifies ids (grok-sub/grok-4.5).
 * mergedUnitV2 stamps `implementerModelId` through this, so the merge row and the run agree on the same string.
 */
function exportModelId(provider, m) {
  if (!m) return "";
  const raw = String(m).replace(/\[[^\]]*\]$/, "");
  const reg = registryRow(raw);
  const base = reg && String(reg.id).toLowerCase() === raw.toLowerCase() && (!reg.provider || reg.provider === provider) ? raw : baseModel(raw);
  const prefix = ROUTE_POOLS[poolOfRun(provider, base)]?.modelPrefix ?? "";
  return prefix && !base.toLowerCase().startsWith(prefix) ? `${prefix}${base}` : base;
}

/** idea-2759 (B0): measured cohorts for @mod role scores. Pure; one row per merged unit, joined one-to-one to its single implementer
 * run. Cell key `<role>|<stakes>|<tier>` from the run's logged vs.route role=/stakes=/tier=. n = units with a recorded first PASS/FAIL
 * verdict, a positive merge cost and a positive run cost, so n == firstVerdictKnown and pass <= n. Everything else lands in
 * excluded.byReason. Deterministic: sorted, fixed rounding, asOf = newest merge in the window (never wall clock). Units are read from
 * rows (never archived day totals). `historyAvailable:false` -> cells [] (not zero cells).
 * Pricing: the merge row's cost IS the implementer run's own summary cost (both come from the same turn_done sums), so there is no
 * independent per-run source to cross-check here; we only require both to be finite and > 0 and make no agreement claim.
 * Ambiguity is excluded, never resolved by order: conflicting copies of one SHA, or one run matched by several merges, drop every
 * involved merge (as the frozen 12-16 replay did), so output never depends on input order.
 * Reason mapping (keys are fixed): shared = identity-only credit, or one run matched by >1 merge; multi-implementer = several
 * implementer shares, or conflicting copies of one SHA; missing-route-role = no run with a logged route role, OR the single run
 * fails the worktree/provider/model join (no verified run for this unit). Model identity is the registry id (pool-prefixed, e.g.
 * grok-sub/grok-4.5) and cells key on provider too, so two providers' same-named model never merge. */
export const MEASURED_COHORT_REASONS = ["missing-route-role", "shared", "multi-implementer", "unpriced", "no-verdict", "unknown-stakes"];
export function matchedCohorts({ merged = [], agentById = new Map(), since = null, until = null, historyAvailable = true } = {}) {
  const r6 = (n) => Math.round(n * 1e6) / 1e6;
  const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
  const dayMs = (d) => (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? Date.parse(`${d}T00:00:00Z`) : null);
  const untilStart = dayMs(until);
  const win = { since: iso(dayMs(since)), untilExclusive: untilStart === null ? null : iso(untilStart + 86400_000) };
  const byReason = Object.fromEntries(MEASURED_COHORT_REASONS.map((k) => [k, 0]));
  const out = { version: 1, asOf: null, window: win, historyAvailable: !!historyAvailable, cells: [], excluded: { byReason, total: 0 } };
  if (!historyAvailable) return out;
  const lo = dayMs(since), hi = untilStart === null ? null : untilStart + 86400_000;
  const stable = (u) => JSON.stringify(Object.keys(u).sort().map((k) => [k, u[k]]));
  const copies = new Map(); // sha -> Map(stable json -> row): identical replays collapse, differing copies are ambiguous
  for (const u of merged) {
    if (!u || !u.sha) continue;
    getOrSet(copies, u.sha, () => new Map()).set(stable(u), u);
  }
  const uniq = []; // [{ u, ambiguous }]
  for (const variants of copies.values()) {
    const rows = [...variants.values()];
    if (rows.length === 1) uniq.push({ u: rows[0], ambiguous: false });
    else uniq.push({ u: rows.slice().sort((x, y) => (Number(y.mergedAtMs) || 0) - (Number(x.mergedAtMs) || 0))[0], ambiguous: true, any: rows });
  }
  const placed = (ms) => Number.isFinite(ms) && !(lo !== null && ms < lo) && !(hi !== null && ms >= hi); // undated merges can never be placed in a window
  const inWindow = uniq.filter((e) => (e.ambiguous ? e.any.some((r) => placed(r.mergedAtMs)) : placed(e.u.mergedAtMs)));
  inWindow.sort((a, b) => (a.u.mergedAtMs - b.u.mergedAtMs) || String(a.u.sha).localeCompare(String(b.u.sha)));
  const newest = inWindow.reduce((m, e) => Math.max(m, ...(e.ambiguous ? e.any : [e.u]).map((r) => (placed(r.mergedAtMs) ? r.mergedAtMs : -Infinity))), -Infinity);
  if (Number.isFinite(newest)) out.asOf = iso(newest);
  // A run matched by several (distinct-sha, non-shared) merges is ambiguous: none of them may claim it. Counted over every merge, not just the window.
  const runMerges = new Map(); // run -> distinct merge shas; counted over every copy of every merge, before any dropping
  for (const e of uniq) {
    for (const u of e.ambiguous ? e.any : [e.u]) {
      if (u.implementerShared || (Array.isArray(u.implementerShares) && u.implementerShares.length > 1) || !u.implementerAgentId) continue;
      getOrSet(runMerges, u.implementerAgentId, () => new Set()).add(u.sha);
    }
  }
  const modelId = exportModelId;
  const cells = new Map();
  const skip = (reason) => { byReason[reason] += 1; out.excluded.total += 1; };
  for (const e of inWindow) {
    const u = e.u;
    if (e.ambiguous) { skip("multi-implementer"); continue; }
    if (u.implementerShared) { skip("shared"); continue; }
    if (Array.isArray(u.implementerShares) && u.implementerShares.length > 1) { skip("multi-implementer"); continue; }
    if (u.implementerMultiRun) { skip("multi-implementer"); continue; } // several same-profile runs worked; the unit is costed with one
    const a = u.implementerAgentId ? agentById.get(u.implementerAgentId) : null;
    if (!a || !a.routeRole) { skip("missing-route-role"); continue; }
    if ((runMerges.get(a.agentId)?.size ?? 0) > 1) { skip("shared"); continue; }
    const model = modelId(a.provider, a.model);
    const unitName = typeof u.unit === "string" ? u.unit.toLowerCase() : "";
    const joined = a.provider && u.implementerProvider === a.provider && model && modelId(u.implementerProvider, u.implementerModelId ?? u.implementerModel) === model && unitName && unitNameOfCwd(a.cwd) === unitName;
    if (!joined) { skip("missing-route-role"); continue; } // join mismatch: no verified run for this unit
    if (!a.stakesLogged || !a.routeTier) { skip("unknown-stakes"); continue; }
    if (!(Number.isFinite(u.costUsd) && r6(u.costUsd) > 0 && Number.isFinite(a.costUsd) && a.costUsd > 0)) { skip("unpriced"); continue; }
    if (u.firstReviewVerdict !== "PASS" && u.firstReviewVerdict !== "FAIL") { skip("no-verdict"); continue; }
    const cell = `${a.routeRole}|${a.stakes}|${a.routeTier}`;
    const key = `${cell}\u0000${a.provider}\u0000${model}`;
    const c = getOrSet(cells, key, () => ({ cell, role: a.routeRole, stakes: a.stakes, tier: a.routeTier, model, provider: a.provider, n: 0, pass: 0, firstVerdictKnown: 0, usd: 0, rounds: 0, fixAfterMerge: 0, newest: 0, unitIds: [] }));
    c.n += 1; c.firstVerdictKnown += 1;
    if (u.firstReviewVerdict === "PASS") c.pass += 1;
    c.usd += u.costUsd;
    c.rounds += u.reviewRounds ?? 0;
    if (u.fixAfterMerge) c.fixAfterMerge += 1;
    c.newest = Math.max(c.newest, u.mergedAtMs);
    c.unitIds.push(u.unit);
  }
  const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  out.cells = [...cells.values()].map((c) => ({
    cell: c.cell, role: c.role, stakes: c.stakes, tier: c.tier, model: c.model, provider: c.provider,
    n: c.n, pass: c.pass, firstVerdictKnown: c.firstVerdictKnown, usd: r6(c.usd), roundsAvg: r6(c.rounds / c.n),
    fixAfterMerge: c.fixAfterMerge, newestMergeAt: iso(c.newest), unitIds: c.unitIds.sort(),
  })).sort((x, y) => cmp(x.cell, y.cell) || cmp(x.model, y.model) || cmp(x.provider, y.provider));
  return out;
}

function hasCompleteLoc(unit) {
  return !unit.locIncomplete && Number.isSafeInteger(unit.locAdded) && unit.locAdded >= 0
    && Number.isSafeInteger(unit.locDeleted) && unit.locDeleted >= 0;
}

/** Counterfactual savings vs a solo monolithic Opus workflow. Baselines are commented inline. */
function buildSavings(merged, totals, lanes, agents, rows, { dated, unknownMergeDate, coverage = null }) {
  const inputTokens = totals.inputTokens ?? 0;
  const outputTokens = totals.outputTokens ?? 0;
  // (a) Role-tier routing savings (usa-31): price non-Opus tokens at Opus 5.5 tier rates and compare against actual spend.
  // Rows already on Opus/Fable save $0 (baseline = their actual cost). Cache reads/writes are priced at their own rates;
  // historical events without a split use the empirical Opus blended input rate (fallback when no Opus rows exist).
  const n0 = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  let opusCost = 0, opusIn = 0, opusOut = 0;
  for (const r of rows) {
    if (OPUS_MODEL_RE.test(r.model ?? "") && n0(r.costUsd) > 0 && n0(r.inputTokens) > 0) { opusCost += r.costUsd; opusIn += r.inputTokens; opusOut += n0(r.outputTokens); }
  }
  const empiricalOpusInPerMt = opusIn > 0
    ? Math.min(OPUS_FRESH_IN_PER_MT, Math.max(OPUS_CACHE_READ_PER_MT, ((opusCost - (opusOut * OPUS_OUT_PER_MT) / 1e6) * 1e6) / opusIn))
    : OPUS_BLENDED_IN_FALLBACK_PER_MT;
  const priceAtOpus = (s) => {
    const fresh = n0(s.freshInputTokens), read = n0(s.cacheReadTokens), write = n0(s.cacheWriteTokens);
    const unsplit = Math.max(0, n0(s.inputTokens) - fresh - read - write);
    return (fresh * OPUS_FRESH_IN_PER_MT + read * OPUS_CACHE_READ_PER_MT + write * OPUS_CACHE_WRITE_PER_MT + unsplit * empiricalOpusInPerMt + n0(s.outputTokens) * OPUS_OUT_PER_MT) / 1e6;
  };
  let soloOpusBaselineUsd = 0;
  const resid = { turns: 0, costUsd: totals.costUsd ?? 0, inputTokens, outputTokens, freshInputTokens: totals.freshInputTokens ?? 0, cacheReadTokens: totals.cacheReadTokens ?? 0, cacheWriteTokens: totals.cacheWriteTokens ?? 0 };
  for (const r of rows) {
    const cost = n0(r.costUsd);
    soloOpusBaselineUsd += OPUS_MODEL_RE.test(r.model ?? "") ? (cost > 0 ? cost : priceAtOpus(r)) : Math.max(cost, priceAtOpus(r));
    for (const k of ["costUsd", "inputTokens", "outputTokens", "freshInputTokens", "cacheReadTokens", "cacheWriteTokens"]) resid[k] -= n0(r[k]);
  }
  // Remainder = ledger-folded days (no per-model detail) or a totals-only call: price as non-Opus, floored at its actual cost.
  for (const k of Object.keys(resid)) resid[k] = Math.max(0, resid[k]);
  soloOpusBaselineUsd += Math.max(resid.costUsd, priceAtOpus(resid));
  const actualCostUsd = totals.costUsd ?? 0;
  const routingSavingsUsd = Math.max(0, soloOpusBaselineUsd - actualCostUsd);
  const routingSavingsPct = soloOpusBaselineUsd > 0 ? routingSavingsUsd / soloOpusBaselineUsd : null;

  // (b) Context-isolation savings: a monolithic session re-sends every prior assistant output each turn (+ a brief),
  // so its input ≈ Σ_turns (brief + prior outputs). Isolated workers only pay the brief once and never re-send peers'
  // output. Model uniform output per turn: monolithicInput_lane = turns*brief + outputTokens*(turns-1)/2.
  let monolithicBaselineTokens = 0;
  for (const l of lanes) {
    const t = l.turns ?? 0;
    if (!t) continue;
    monolithicBaselineTokens += t * BRIEF_TOKENS + ((l.outputTokens ?? 0) * (t - 1)) / 2;
  }
  const contextSavingsTokens = Math.max(0, monolithicBaselineTokens - inputTokens);

  // (c) Parallelism speedup: total active-agent working time over the wall-clock active span (first active ts -> last).
  let activeAgentWorkMs = 0;
  let minFirst = null;
  let maxLast = null;
  for (const a of agents) {
    activeAgentWorkMs += a.workingMs ?? 0;
    if (a.firstTs !== null && a.firstTs !== undefined && (minFirst === null || a.firstTs < minFirst)) minFirst = a.firstTs;
    if (a.lastTs !== null && a.lastTs !== undefined && (maxLast === null || a.lastTs > maxLast)) maxLast = a.lastTs;
  }
  const wallClockActiveSpanMs = minFirst !== null && maxLast !== null ? Math.max(0, maxLast - minFirst) : 0;
  const parallelSpeedup = wallClockActiveSpanMs > 0 ? activeAgentWorkMs / wallClockActiveSpanMs : null;

  const totalLocChanged = merged.reduce((s, u) => s + (u.locAdded ?? 0) + (u.locDeleted ?? 0), 0);
  const mergedUnits = merged.length;
  // Keep the historical best-effort calculation for undated requests. A partial LOC sum
  // is still useful for display, but cannot support a dated cost per 100 LOC.
  // usa-119: a known unit coverage gap in the window suppresses both unit and LOC ratios.
  const unitCoverageGap = Boolean(coverage?.hasUnitGap);
  const unitGapDays = unitCoverageGap ? (coverage.gapDays ?? []).filter((g) => g.reasons.includes("stale-day-count")).map((g) => g.day) : [];
  const incompleteLoc = dated && (!merged.every(hasCompleteLoc) || Boolean(coverage?.hasLocGap));
  let ratioNote;
  if (unknownMergeDate) ratioNote = "Both ratios are unavailable because some merge dates are unknown. LOC counts only known merges in the window.";
  else if (unitCoverageGap) ratioNote = `Both ratios are unavailable because ledger unit coverage is incomplete on ${unitGapDays.join(", ")}.`;
  else if (dated && !mergedUnits) ratioNote = "Both ratios are unavailable because no units merged in the window.";
  else if (incompleteLoc) ratioNote = "Cost per 100 LOC is unavailable because LOC data is incomplete. The LOC total includes only recorded changes.";
  else if (dated && !totalLocChanged) ratioNote = "Cost per 100 LOC is unavailable because the merged units changed zero lines.";
  return {
    routingSavingsUsd,
    soloOpusBaselineUsd,
    cacheReadTokens: totals.cacheReadTokens ?? 0,
    cacheWriteTokens: totals.cacheWriteTokens ?? 0,
    effectiveOpusInPerMt: Math.round(empiricalOpusInPerMt * 100) / 100,
    actualCostUsd,
    routingSavingsPct: routingSavingsPct === null ? null : Math.round(routingSavingsPct * 1000) / 1000,
    contextSavingsTokens: Math.round(contextSavingsTokens),
    monolithicBaselineTokens: Math.round(monolithicBaselineTokens),
    parallelSpeedup: parallelSpeedup === null ? null : Math.round(parallelSpeedup * 100) / 100,
    activeAgentWorkMs: Math.round(activeAgentWorkMs),
    wallClockActiveSpanMs: Math.round(wallClockActiveSpanMs),
    totalLocChanged,
    costPer100Loc: !unknownMergeDate && !unitCoverageGap && !incompleteLoc && totalLocChanged > 0 ? (actualCostUsd / totalLocChanged) * 100 : null,
    costPerMergedUnit: !unknownMergeDate && !unitCoverageGap && mergedUnits > 0 ? actualCostUsd / mergedUnits : null,
    ...(unitCoverageGap && { coverageGap: true }),
    ...(ratioNote && { ratioNote }),
  };
}

function cohortOf(units) {
  const n = units.length;
  if (!n) return { units: 0, firstTryPassRate: null, avgReviewRounds: null, costPerUnit: null, tokensPerUnit: null, avgUnitCycleMs: null, fixAfterMergeRate: null };
  const ftt = firstTryTally(units);
  let rounds = 0, cost = 0, tokens = 0, cycSum = 0, cycCount = 0, fix = 0, costN = 0;
  for (const u of units) {
    if (!u.implementerShared) costN += 1; // usa-58: shared credits have no cost: kept out of the cost/token averages
    rounds += u.reviewRounds ?? 0;
    cost += Number.isFinite(u.costUsd) ? u.costUsd : 0;
    tokens += (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
    if (u.unitCycleMs !== null && u.unitCycleMs !== undefined) { cycSum += u.unitCycleMs; cycCount += 1; }
    if (u.fixAfterMerge) fix += 1;
  }
  return {
    units: n,
    firstTryPassRate: ftt.known ? round2(ftt.yes / ftt.known) : null,
    unknownReviewUnits: ftt.unknown,
    avgReviewRounds: round2(rounds / n),
    costPerUnit: costN ? round2(cost / costN) : null,
    tokensPerUnit: costN ? round2(tokens / costN) : null,
    avgUnitCycleMs: cycCount ? Math.round(cycSum / cycCount) : null,
    fixAfterMergeRate: round2(fix / n),
  };
}

const BURST_DEFS = [{ key: "1", label: "Solo (1)", test: (n) => n === 1 }, { key: "2-3", label: "2\u20133", test: (n) => n >= 2 && n <= 3 }, { key: "4+", label: "4+", test: (n) => n >= 4 }];
const BURST_STAKES_ORDER = ["normal", "tierA-security", "tierA-invariant", "mechanical", "unknown"];

/** One burst cell: units + the usa-51 metrics, nulled (`insufficient`) under PLAN_SCORE_MIN_N units. */
function burstCell(def, us) {
  const insufficient = us.length < PLAN_SCORE_MIN_N;
  const c = cohortOf(us);
  return { key: def.key, label: def.label, units: us.length, insufficient, firstTryPassRate: insufficient ? null : c.firstTryPassRate, avgReviewRounds: insufficient ? null : c.avgReviewRounds, fixAfterMergeRate: insufficient ? null : c.fixAfterMergeRate, costPerUnit: insufficient ? null : c.costPerUnit };
}
function burstIndex(u) {
  const n = u.dispatchBurstSize;
  return !Number.isFinite(n) || n < 1 ? -1 : BURST_DEFS.findIndex((d) => d.test(n));
}

/** usa-51: merged units bucketed by dispatchBurstSize (1 solo, 2-3, 4+). A null/invalid burst counts toward `unjoined`.
 * A bucket under PLAN_SCORE_MIN_N units keeps its count but nulls the metrics (`insufficient`, shown as n<5).
 * usa-59: `byStakes` / `byLane` cross-split the same buckets by the implementer's stakes label / the unit's lane. Each row is
 * `{ key, units, buckets: [3 cells, same shape as `buckets`] }` over joined units only; empty rows are dropped. */
export function buildBurstCohorts(merged) {
  const groups = BURST_DEFS.map(() => []);
  const byStakes = new Map(), byLane = new Map();
  let unjoined = 0;
  const add = (map, key, i, u) => { if (!map.has(key)) map.set(key, BURST_DEFS.map(() => [])); map.get(key)[i].push(u); };
  for (const u of merged) {
    const i = burstIndex(u);
    if (i < 0) { unjoined += 1; continue; }
    groups[i].push(u);
    add(byStakes, typeof u.stakes === "string" && u.stakes ? u.stakes : "unknown", i, u);
    add(byLane, typeof u.lane === "string" && u.lane ? u.lane : "unknown", i, u);
  }
  const rows = (map, order) => [...map.entries()].map(([key, g]) => ({ key, units: g.reduce((t, x) => t + x.length, 0), buckets: BURST_DEFS.map((d, i) => burstCell(d, g[i])) }))
    .sort(order);
  const rank = (k) => { const i = BURST_STAKES_ORDER.indexOf(k); return i < 0 ? BURST_STAKES_ORDER.length : i; };
  return {
    buckets: BURST_DEFS.map((d, i) => burstCell(d, groups[i])), unjoined, minN: PLAN_SCORE_MIN_N,
    byStakes: rows(byStakes, (a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key)),
    byLane: rows(byLane, (a, b) => b.units - a.units || a.key.localeCompare(b.key)),
  };
}

/** Last ≤10 merged units (recent) vs the preceding ≤10 (prior); delta = recent - prior per metric.
 * usa-119: when a known unit-coverage gap overlaps either cohort's UTC date span, hold the comparison deltas. */
function buildCohorts(merged, coverage = null) {
  const sorted = [...merged].sort((a, b) => (a.mergedAtMs ?? 0) - (b.mergedAtMs ?? 0));
  const recentUnits = sorted.slice(-10);
  const priorUnits = sorted.slice(-20, -10);
  const recent = cohortOf(recentUnits);
  const prior = cohortOf(priorUnits);
  const unitGapDays = coverage?.hasUnitGap
    ? (coverage.gapDays ?? []).filter((g) => g.reasons.includes("stale-day-count")).map((g) => g.day)
    : [];
  const spanDays = (us) => {
    const ds = us.map((u) => (u.mergedAtMs != null ? dayOf(u.mergedAtMs) : typeof u.mergedAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(u.mergedAt) ? u.mergedAt.slice(0, 10) : null)).filter(Boolean).sort();
    return ds.length ? [ds[0], ds[ds.length - 1]] : null;
  };
  const spans = [spanDays(priorUnits), spanDays(recentUnits)].filter(Boolean);
  const overlappingGapDays = unitGapDays.filter((d) => (!spans.length ? true : spans.some(([lo, hi]) => d >= lo && d <= hi)));
  const comparisonHeld = overlappingGapDays.length > 0;
  const delta = {};
  for (const k of ["firstTryPassRate", "avgReviewRounds", "costPerUnit", "tokensPerUnit", "avgUnitCycleMs", "fixAfterMergeRate"]) {
    delta[k] = comparisonHeld || recent[k] === null || prior[k] === null ? null : round2(recent[k] - prior[k]);
  }
  return { recent, prior, delta, ...(comparisonHeld && { comparisonHeld: true, gapDays: overlappingGapDays }) };
}

/**
 * Clean-Run Floor: split total spend into "clean shipping" vs four waste buckets. usa-79: each bucket books only the OVERHEAD
 * portion of the spend, never the whole agent/unit (whole-cost booking read ~53% waste live).
 *   reworkCostUsd            = extra review rounds (r2+) of merged units: the fix-spawn implementer runs' measured cost when the unit has
 *                              them, else the implementer cost x (R-1)/R (APPROXIMATION: rounds assumed equal-cost); plus the attributed
 *                              reviewer run's cost x (R-1)/R (the re-reviews; first review is clean). Round 1 stays clean.
 *   fixAfterMergeCostUsd     = Σ costUsd of merged units flagged fixAfterMerge, whole unit at any round count (usa-95), plus their fix-spawn
 *                              runs; their re-review share (R>=2) stays in rework, since reviewer runs are not in u.costUsd
 *   loopAndAbandonedCostUsd  = abandoned implementer workers (turns>0, !pass, never merged): whole cost. Loop-flagged (> LOOP_TURN_THRESHOLD turns,
 *                              !pass) implementers whose work merged: only the turns beyond the threshold (APPROXIMATION: cost x excess/turns,
 *                              capped at what rework did not already book for that run).
 *   restartOverheadCostUsd   = measured catch-up cost per run (successor catch-up turns + predecessor lingering turns, see catchupCostUsd),
 *                              plus, for each extra (non-first, non-handoff) lead/brainstorm per lane, its first turn (APPROXIMATION: re-onboarding).
 * Known overlap (kept): a handoff-successor's catch-up turns in a rework unit can count in both restart and rework (APPROXIMATION).
 * cleanCostUsd = total - Σ buckets (clamped >= 0), so clean + buckets === total by construction.
 */
function buildFloor(merged, agents, totals) {
  const agentById = new Map(agents.map((a) => [a.agentId, a]));
  const money = (n) => (Number.isFinite(n) ? n : 0);
  let rework = 0, fixCost = 0;
  const fixAgentIds = new Set();
  const reworkImpl = new Map(); // agentId -> implementer cost already booked as rework (so loop overhead does not double count it)
  const reviewerSeen = new Set();
  for (const u of merged) {
    const c = money(u.costUsd);
    const R = u.reviewRounds ?? 0;
    const implRuns = () => (u.implementerShares?.length ? u.implementerShares.map((s) => [s.agentId, s.share]) : (u.implementerAgentId ? [[u.implementerAgentId, 1]] : []));
    if (u.fixAfterMerge) {
      // usa-95: a post-merge fix is waste as a whole, whatever its review rounds: implementer cost + its measured fix-spawn runs.
      // Its implementer runs are fully booked, so loop overhead on them adds nothing (cap below reads cost - booked = 0).
      fixCost += c;
      for (const [id, w] of implRuns()) reworkImpl.set(id, (reworkImpl.get(id) ?? 0) + c * (Number.isFinite(w) ? w : 0));
      for (const f of u.fixSpawns ?? []) {
        const a = agentById.get(f.agentId);
        if (!a || fixAgentIds.has(a.agentId)) continue;
        fixAgentIds.add(a.agentId); fixCost += money(a.costUsd);
      }
    }
    if (R >= 2) {
      const extra = (R - 1) / R;
      const rev = u.reviewerAgentId && !reviewerSeen.has(u.reviewerAgentId) ? agentById.get(u.reviewerAgentId) : null;
      if (rev) { reviewerSeen.add(rev.agentId); rework += money(rev.costUsd) * extra; } // re-reviews: not part of u.costUsd
      if (u.fixAfterMerge) continue;
      const fixRuns = (u.fixSpawns ?? []).map((f) => agentById.get(f.agentId)).filter(Boolean);
      let impl;
      if (fixRuns.length) { // a fix agent listed in two units' fixSpawns books once (first unit wins)
        impl = 0;
        for (const a of fixRuns) { if (fixAgentIds.has(a.agentId)) continue; fixAgentIds.add(a.agentId); impl += money(a.costUsd); }
      } else {
        impl = c * extra;
        // every implementer run of the unit (primary + usa-68 share runs) carries its slice, so loop overhead on any of them is capped by it
        for (const [id, w] of implRuns()) reworkImpl.set(id, (reworkImpl.get(id) ?? 0) + impl * (Number.isFinite(w) ? w : 0));
      }
      rework += impl;
    }
  }
  // usa-68: every share run is part of a merged unit (its spend is in u.costUsd), never abandoned waste
  const implementerIds = new Set(merged.flatMap((u) => [u.implementerAgentId, ...(u.implementerShares ?? []).map((s) => s.agentId)]).filter(Boolean));
  let loopAbandoned = 0, restart = 0;
  const firstCoord = new Set();
  for (const a of agents) {
    if (fixAgentIds.has(a.agentId)) continue; // already booked as rework (the extra-round fix run)
    const cost = money(a.costUsd);
    if (a.jobKind === "implementer" && a.loop) { // usa-29: digests/scouts/reviewers are not abandoned-worker waste
      if (implementerIds.has(a.agentId)) loopAbandoned += Math.max(0, Math.min(cost * ((a.turns - LOOP_TURN_THRESHOLD) / a.turns), cost - (reworkImpl.get(a.agentId) ?? 0))); // merged: only the turns past the threshold
      else loopAbandoned += cost;
      continue;
    }
    if (a.jobKind === "implementer" && a.role === "worker" && a.turns > 0 && !a.pass && !implementerIds.has(a.agentId)) { loopAbandoned += cost; continue; }
    restart += Math.min(cost, money(a.catchupCostUsd));
    if (!a.handoff && COORDINATION_ROLES.has(a.role) && (a.turns > 0 || a.costUsd > 0)) {
      const key = `${a.lane}|${a.role}`;
      if (firstCoord.has(key)) restart += Math.max(0, Math.min(money(a.firstTurnCostUsd), cost - Math.min(cost, money(a.catchupCostUsd))));
      else firstCoord.add(key);
    }
  }
  const totalCostUsd = totals.costUsd ?? 0;
  const totalTokens = (totals.inputTokens ?? 0) + (totals.outputTokens ?? 0);
  const waste = rework + fixCost + loopAbandoned + restart;
  const cleanCostUsd = Math.max(0, totalCostUsd - waste);
  const cleanShare = totalCostUsd > 0 ? cleanCostUsd / totalCostUsd : null;
  const mergedUnits = merged.length;
  return {
    cleanCostUsd,
    cleanShare: cleanShare === null ? null : round2(cleanShare),
    wasteShare: cleanShare === null ? null : round2(1 - cleanShare),
    cleanCostPerUnit: mergedUnits > 0 ? cleanCostUsd / mergedUnits : null,
    cleanTokensPerUnit: mergedUnits > 0 && cleanShare !== null ? (totalTokens * cleanShare) / mergedUnits : null,
    reworkCostUsd: rework,
    loopAndAbandonedCostUsd: loopAbandoned,
    fixAfterMergeCostUsd: fixCost,
    restartOverheadCostUsd: restart,
  };
}

// ---- durable ledger: <home>/runner/usage-ledger.jsonl (one JSON line per record)

const usageLedgerPath = (home) => join(home || vibesquadHome(), "runner", "usage-ledger.jsonl");

/** Ledger identity: unit records by sha, day records by day; null = not keyed (kept as-is, never superseded). */
const ledgerKey = (r) => (r?.kind === "unit" && r.sha ? `unit\u0000${r.sha}` : r?.kind === "day" && r.day ? `day\u0000${r.day}` : null);
/** A unit record whose cost is still unknown (a re-fold may supersede it once its implementer log is readable). */
const ledgerCostMissing = (r) => !(Number.isFinite(r?.costUsd) && r.costUsd > 0);

/** usage-ledger.jsonl -> records (newest last). Missing file / bad lines tolerated. usa-42: the file is append-only, so a
 * later line for the same unit sha / day supersedes the earlier one (last wins, kept at the first line's position). */
export function readUsageLedger(home, { strict = false } = {}) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return [];
  let text = "";
  try { text = readFileSync(usageLedgerPath(dir), "utf8"); } catch (err) {
    if (strict && err.code !== "ENOENT") throw err;
    return [];
  }
  const out = [];
  const at = new Map(); // ledgerKey -> index in out
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch (err) { if (strict) throw err; continue; /* bad line */ }
    const k = ledgerKey(r);
    if (k !== null && at.has(k)) { out[at.get(k)] = r; continue; }
    if (k !== null) at.set(k, out.length);
    out.push(r);
  }
  return out;
}

/** Idempotently append snapshot records (kind "unit" keyed by sha, "day" keyed by day) missing from the ledger.
 * Day records are only written once their day has fully completed (day < today UTC), so the archived day is the
 * end-of-day total rather than the first partial snapshot of an in-progress day. Never writes the real home under a
 * test runner (isForbiddenRealHome). Returns the number of new lines appended.
 * usa-42 re-fold: a unit already in the ledger without a cost (written while its implementer's agent log was missing, e.g. the
 * forge cutover before runner/agents-archive was imported) is superseded by appending the fresh record once that record has a
 * cost (readUsageLedger keeps the last line per sha). Units that already have a cost are never rewritten, so this is idempotent.
 * usa-54 re-fold: `excluded` (Map sha -> reason, from mergedUnitsSteps) marks a stale unit row that turned out not to be a unit
 * (back-merge, branch-to-branch merge) by appending a copy with `excluded: <reason>`; rows are never deleted. A unit row
 * written with `unit: null` (a GitHub PR merge before the subject parse) gets the branch the fresh record names (a row that
 * already has a cost keeps every other field). Both only fire while the newest row still differs, so re-runs append nothing. */
export function syncUsageLedger(home, snapshot, now = Date.now, { excluded = null } = {}) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return 0;
  const todayUtc = new Date(now()).toISOString().slice(0, 10);
  const existing = readUsageLedger(dir);
  const keys = new Set(existing.map((r) => `${r.kind}\u0000${r.sha ?? r.unit ?? r.day ?? ""}`));
  const costless = new Set(existing.filter((r) => r.kind === "unit" && r.sha && ledgerCostMissing(r)).map((r) => r.sha));
  const unitBySha = new Map(existing.filter((r) => r.kind === "unit" && r.sha).map((r) => [r.sha, r]));
  const dayByDate = new Map(existing.filter((r) => r.kind === "day" && typeof r.day === "string").map((r) => [r.day, r]));
  const effectiveUnits = new Map(unitBySha);
  const lines = [];
  if (excluded?.size) {
    for (const r of unitBySha.values()) {
      const why = excluded.get(r.sha);
      if (why && r.excluded !== why) {
        const updated = { ...r, excluded: why };
        lines.push(JSON.stringify(updated) + "\n");
        effectiveUnits.set(r.sha, updated);
      }
    }
  }
  const keepCompleteLoc = (next, prev) => {
    if (!prev || !hasCompleteLoc(prev) || hasCompleteLoc(next)) return next;
    const out = { ...next, locAdded: prev.locAdded, locDeleted: prev.locDeleted };
    if (Number.isSafeInteger(prev.filesChanged) && prev.filesChanged >= 0) out.filesChanged = prev.filesChanged;
    delete out.locIncomplete;
    return out;
  };
  const dayRecs = [];
  for (const rec of snapshot) {
    if (rec.kind === "day") { dayRecs.push(rec); continue; }
    const key = `${rec.kind}\u0000${rec.sha ?? rec.unit ?? rec.day ?? ""}`;
    if (keys.has(key)) {
      if (rec.kind === "unit" && costless.has(rec.sha) && !ledgerCostMissing(rec)) {
        const old = effectiveUnits.get(rec.sha) ?? unitBySha.get(rec.sha);
        const updated = keepCompleteLoc(rec, old);
        costless.delete(rec.sha);
        lines.push(JSON.stringify(updated) + "\n");
        effectiveUnits.set(rec.sha, updated);
      } else if (rec.kind === "unit") {
        const old = effectiveUnits.get(rec.sha) ?? unitBySha.get(rec.sha);
        if (old && !old.excluded) {
          const needUnit = Boolean(rec.unit && old.unit == null);
          const needLoc = !hasCompleteLoc(old) && hasCompleteLoc(rec);
          if (needUnit || needLoc) {
            let updated;
            if (needUnit && ledgerCostMissing(old)) {
              updated = keepCompleteLoc(rec, old);
            } else {
              updated = { ...old };
              if (needUnit) updated.unit = rec.unit;
              if (needLoc) {
                updated.locAdded = rec.locAdded;
                updated.locDeleted = rec.locDeleted;
                if (Number.isSafeInteger(rec.filesChanged) && rec.filesChanged >= 0) updated.filesChanged = rec.filesChanged;
                delete updated.locIncomplete;
              }
            }
            lines.push(JSON.stringify(updated) + "\n");
            effectiveUnits.set(rec.sha, updated);
          }
        }
      }
      continue;
    }
    keys.add(key);
    lines.push(JSON.stringify(rec) + "\n");
    if (rec.kind === "unit" && rec.sha) effectiveUnits.set(rec.sha, rec);
  }
  // usa-119 (idea-2621): aggregate verified non-excluded unit contributions per UTC day from the effective unit set.
  const effByDay = new Map();
  for (const u of effectiveUnits.values()) {
    if (u.excluded || typeof u.ts !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(u.ts)) continue;
    const day = u.ts.slice(0, 10);
    const s = getOrSet(effByDay, day, () => ({ units: 0, loc: 0, locIncompleteUnits: 0 }));
    s.units += 1;
    s.loc += (Number.isFinite(u.locAdded) && u.locAdded > 0 ? u.locAdded : 0) + (Number.isFinite(u.locDeleted) && u.locDeleted > 0 ? u.locDeleted : 0);
    if (!hasCompleteLoc(u)) s.locIncompleteUnits += 1;
  }
  const withDayCoverage = (base, unitsMerged, locChanged, locIncompleteUnits) => {
    const out = { ...base, unitsMerged, locChanged };
    if (locIncompleteUnits > 0) {
      out.locIncomplete = true;
      out.locIncompleteUnits = locIncompleteUnits;
    } else {
      delete out.locIncomplete;
      delete out.locIncompleteUnits;
    }
    return out;
  };
  for (const rec of dayRecs) {
    if (typeof rec.day === "string" && rec.day >= todayUtc) continue; // in-progress day: skip until it completes
    const key = `day\u0000${rec.day ?? ""}`;
    if (keys.has(key)) continue;
    keys.add(key);
    const eff = typeof rec.day === "string" ? effByDay.get(rec.day) : null;
    const recUnits = Number.isFinite(rec.unitsMerged) ? rec.unitsMerged : 0;
    const recLoc = Number.isFinite(rec.locChanged) ? rec.locChanged : 0;
    const written = eff && (eff.units > recUnits || (eff.units === recUnits && eff.loc > recLoc))
      ? withDayCoverage(rec, Math.max(recUnits, eff.units), Math.max(recLoc, eff.loc), eff.locIncompleteUnits)
      : rec;
    lines.push(JSON.stringify(written) + "\n");
    if (typeof written.day === "string") dayByDate.set(written.day, written);
  }
  // Tier A append-only day-row repair: only completed UTC dates (day < todayUtc) with verified missing unit/LOC contributions.
  // Preserves day cost, tokens, attribution and every other existing field byte-identical; monotonic (never decreases totals).
  for (const day of [...dayByDate.keys()].sort()) {
    if (day >= todayUtc) continue;
    const oldDay = dayByDate.get(day);
    const eff = effByDay.get(day);
    if (!oldDay || !eff) continue;
    const oldUnits = Number.isFinite(oldDay.unitsMerged) ? oldDay.unitsMerged : 0;
    const oldLoc = Number.isFinite(oldDay.locChanged) ? oldDay.locChanged : 0;
    const oldLocInc = Number.isFinite(oldDay.locIncompleteUnits) ? oldDay.locIncompleteUnits : 1;
    const locFixed = Boolean(oldDay.locIncomplete) && eff.locIncompleteUnits < oldLocInc;
    if (!(eff.units > oldUnits || (eff.units === oldUnits && (eff.loc > oldLoc || locFixed)))) continue;
    const repaired = withDayCoverage(oldDay, Math.max(oldUnits, eff.units), Math.max(oldLoc, eff.loc), eff.locIncompleteUnits);
    lines.push(JSON.stringify(repaired) + "\n");
  }
  if (!lines.length) return 0;
  try {
    mkdirSync(join(dir, "runner"), { recursive: true });
    appendFileSync(usageLedgerPath(dir), lines.join(""));
  } catch { /* best-effort: a failed append must not lose usage */ }
  return lines.length;
}

/** usa-119 (idea-2621): assess ledger day/unit coverage over an optional inclusive UTC [since, until] window.
 * Distinguishes confirmed zero (0 archived, 0 effective, no gap flag) from incomplete coverage (stale archived day count
 * or incomplete LOC on one or more units). */
export function assessLedgerCoverage(ledger = [], { since = null, until = null, merged = null } = {}) {
  const inRange = (day) => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) && (!since || day >= since) && (!until || day <= until);
  const unitBySha = new Map();
  const dayByDate = new Map();
  for (const r of ledger ?? []) {
    if (r?.kind === "unit" && r.sha) {
      if (r.excluded) unitBySha.delete(r.sha);
      else unitBySha.set(r.sha, r);
    } else if (r?.kind === "day" && typeof r.day === "string") {
      dayByDate.set(r.day, r);
    }
  }
  for (const u of merged ?? []) {
    if (!u?.sha || u.excluded || unitBySha.has(u.sha)) continue;
    const ts = u.ts ?? u.mergedAt ?? null;
    unitBySha.set(u.sha, { ...u, ts });
  }
  const unitByDay = new Map();
  for (const u of unitBySha.values()) {
    const ts = u.ts ?? u.mergedAt ?? null;
    if (typeof ts !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(ts)) continue;
    const day = ts.slice(0, 10);
    if (!inRange(day)) continue;
    const s = getOrSet(unitByDay, day, () => ({ units: 0, locIncompleteUnits: 0 }));
    s.units += 1;
    if (!hasCompleteLoc(u)) s.locIncompleteUnits += 1;
  }
  const candidateDays = new Set();
  for (const day of dayByDate.keys()) if (inRange(day)) candidateDays.add(day);
  for (const [day, s] of unitByDay.entries()) if (s.locIncompleteUnits > 0) candidateDays.add(day);
  const gapDays = [];
  for (const day of [...candidateDays].sort()) {
    const dayRow = dayByDate.get(day) ?? null;
    const uStat = unitByDay.get(day) ?? { units: 0, locIncompleteUnits: 0 };
    const reasons = [];
    if (dayRow && Number.isFinite(dayRow.unitsMerged) && uStat.units > dayRow.unitsMerged) reasons.push("stale-day-count");
    const locInc = Math.max(Number.isFinite(dayRow?.locIncompleteUnits) ? dayRow.locIncompleteUnits : 0, uStat.locIncompleteUnits);
    if (dayRow?.locIncomplete || locInc > 0) reasons.push("loc-incomplete");
    if (!reasons.length) continue;
    gapDays.push({
      day,
      status: "incomplete",
      reasons,
      archivedUnits: Number.isFinite(dayRow?.unitsMerged) ? dayRow.unitsMerged : null,
      effectiveUnits: uStat.units,
      locIncompleteUnits: locInc,
    });
  }
  const hasUnitGap = gapDays.some((g) => g.reasons.includes("stale-day-count"));
  const hasLocGap = gapDays.some((g) => g.reasons.includes("loc-incomplete"));
  const hasGap = gapDays.length > 0;
  const note = hasGap
    ? `Incomplete ledger coverage on ${gapDays.map((g) => `${g.day} (${g.reasons.join(", ")})`).join(", ")}.`
    : null;
  return { status: hasGap ? "incomplete" : "complete", hasGap, hasUnitGap, hasLocGap, gapDays, note };
}

/** usa-129 (idea-2835): team-log handoff / NO-VERDICT index + done restart requests for the unit stage fields. Missing or forbidden home -> logIndex
 * null (every log-sourced field stays null, never 0), restarts []. */
function readStageSources(home) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return { logIndex: null, restarts: [] };
  let logIndex = null;
  try {
    const teams = join(dir, "teams");
    if (existsSync(teams)) {
      const entries = [];
      for (const t of readdirSync(teams)) {
        const p = join(teams, t, "log.jsonl");
        if (!existsSync(p)) continue;
        for (const e of logLines(p)) if (e.type === "handoff" || (e.type === "done" && e.refs)) entries.push({ ...e, team: t });
      }
      logIndex = indexStageLogEntries(entries);
    }
  } catch { logIndex = null; }
  let restarts = [];
  try { const f = join(dir, "restart-request.json"); if (existsSync(f)) restarts = restartDoneList(JSON.parse(readFileSync(f, "utf8"))); } catch { restarts = []; }
  return { logIndex, restarts };
}

/** usa-128 E1: the merged tip is the merge's 2nd-parent head = first walked side commit (branchShas[0] is the merge itself). Qualifying
 * PASS = the LATEST recorded verdict naming that tip is PASS (same "latest recorded wins" rule as verdict.mjs evaluateMergeVerdicts, read-only).
 * tipPass: true = PASS on tip, false = merged without one (override / unreviewed), null = tip unknown (log truncated). */
function tipPassOf(branchShas, verdicts, subject = "") {
  const gated = isUnitMergeSubject(subject); // the push gate only binds `Merge unit-*` / `Merge branch 'unit-*'` merges (verdict.mjs UNIT_MERGE_RE)
  const tip = Array.isArray(branchShas) && branchShas.length > 1 ? String(branchShas[1]).toLowerCase() : null;
  if (!tip) return { tip: null, tipPass: null, gated, reason: "tip-unknown" };
  const onTip = verdicts.filter((v) => tip.startsWith(String(v.hash ?? "").toLowerCase()))
    .sort((a, b) => ((a.atMs ?? a.tsMs ?? 0) - (b.atMs ?? b.tsMs ?? 0)) || (a.verdict === b.verdict ? 0 : a.verdict === "FAIL" ? 1 : -1)); // tie: FAIL last = wins (fail closed)
  if (onTip.length) { const last = onTip[onTip.length - 1].verdict; return { tip, tipPass: last === "PASS", gated, reason: last === "PASS" ? "pass-on-tip" : "latest-verdict-fail" }; }
  return { tip, tipPass: false, gated, reason: verdicts.length ? "verdict-not-on-tip" : "no-verdict" };
}

/** usa-128 E1: claims joining agent runs to merged units, then the pure accounting (usage-accounting.mjs). Reads only the per-request
 * indexes; every run can win at most one claim there, so no usage event is counted twice. */
function* acceptedUnitAccountingSteps({ merged, agents, workerIndex, acctExtras, rows, aggAgents, scoped, nowMs, logTokens, ledgerNames }) {
  const agentById = new Map(agents.map((a) => [a.agentId, a]));
  const claims = new Map();
  const add = (sha, c) => getOrSet(claims, sha, () => []).push(c);
  const units = [];
  let step = 0;
  for (const u of merged) {
    if (++step % 100 === 0) yield;
    const x = acctExtras.get(u.sha);
    if (!x || u.fromLedger) continue; // ledger-archived units have no run evidence left
    units.push({ sha: u.sha, unit: u.unit, lane: u.lane, squad: u.squad, tipPass: x.tipPass, gated: x.gated, reason: x.reason, mergedAtMs: tsMs(u.mergedAt) });
    const mergedAtMs = tsMs(u.mergedAt);
    const firstFailMs = x.verdicts.find((v) => v.verdict === "FAIL" && v.tsMs !== null)?.tsMs ?? null;
    const implRole = (a) => (firstFailMs !== null && a.createdAt !== null && a.createdAt !== undefined && a.createdAt > firstFailMs ? "fix" : "implement");
    const want = typeof u.unit === "string" && u.unit ? u.unit.toLowerCase() : "";
    for (const a of want ? workersOfUnit(workerIndex, want).filter((w) => sameSquad(u, w)) : []) {
      if (a.jobKind === "implementer") add(u.sha, { agentId: a.agentId, role: implRole(a), basis: "worktree" });
      else if (a.jobKind === "reviewer") add(u.sha, { agentId: a.agentId, role: "review", basis: "worktree" });
      else if (a.jobKind === "digest") add(u.sha, { agentId: a.agentId, role: "digest", basis: "worktree" });
    }
    if (u.implementerAgentId && !u.implementerShared) {
      const a = agentById.get(u.implementerAgentId);
      if (a) add(u.sha, { agentId: a.agentId, role: implRole(a), basis: "attribution" });
    }
    for (const sh of u.implementerShares ?? []) if (agentById.has(sh.agentId)) add(u.sha, { agentId: sh.agentId, role: implRole(agentById.get(sh.agentId)), basis: "attribution" });
    for (const f of u.fixSpawns ?? []) if (agentById.has(f.agentId)) add(u.sha, { agentId: f.agentId, role: "fix", basis: "attribution" });
    for (const v of x.verdicts) {
      const a = agentById.get(v.reviewer);
      if (a && a.jobKind === "reviewer") add(u.sha, { agentId: a.agentId, role: "review", basis: "verdict" });
    }
    const implCreated = (u.implementerAgentId ? agentById.get(u.implementerAgentId)?.createdAt : null) ?? null;
    const winStart = implCreated ?? (u.firstBranchCtMs ?? null);
    if (u.lane && mergedAtMs !== null && winStart !== null) {
      for (const a of workerIndex.byLane.get(u.lane) ?? []) {
        if (a.jobKind === "reviewer" && sameSquad(u, a) && !unitNameOfCwd(a.cwd) && a.createdAt !== null && a.createdAt !== undefined && a.createdAt >= winStart && a.createdAt <= mergedAtMs) add(u.sha, { agentId: a.agentId, role: "review", basis: "lane-window" });
      }
    }
  }
  yield;
  // lane + time proximity (weakest claim): a worker run outside any unit worktree that finished/ran in a lane is credited to the lane's
  // first merged unit within PROXIMITY_MS after it started. Runs in a worktree are never guessed (they have their own name evidence).
  const PROXIMITY_MS = 12 * 3600_000;
  const lanesU = new Map();
  for (const u of merged) {
    const ms = tsMs(u.mergedAt);
    if (!acctExtras.has(u.sha) || u.fromLedger || !u.lane || ms === null) continue;
    getOrSet(lanesU, `${u.squad ?? ""}|${u.lane}`, () => []).push({ sha: u.sha, ms });
  }
  for (const l of lanesU.values()) l.sort((x, y) => x.ms - y.ms);
  const claimed = new Set();
  for (const list of claims.values()) for (const c of list) claimed.add(c.agentId);
  for (const a of agents) {
    if (++step % USAGE_STEP_EVERY === 0) yield;
    if (a.role !== "worker" || claimed.has(a.agentId) || isWorktreeCwd(a.cwd) || a.createdAt === null || a.createdAt === undefined || !a.lane) continue;
    const role = a.jobKind === "implementer" ? "implement" : a.jobKind === "reviewer" ? "review" : a.jobKind === "digest" ? "digest" : null;
    if (!role) continue;
    if (!a.team) continue; // usa-128 r3: no squad evidence -> never guessed (lane ids repeat across Squads)
    const l = lanesU.get(`${a.team}|${a.lane}`);
    const inWin = (l ?? []).filter((m) => m.ms >= a.createdAt && m.ms - a.createdAt <= PROXIMITY_MS);
    if (inWin.length === 1) add(inWin[0].sha, { agentId: a.agentId, role, basis: "lane-proximity" }); // same squad + a unique merge in the window; ambiguity stays unassigned
  }
  // worker runs in a worktree whose unit name never merged: explained buckets. Only `abandoned` is numerator.
  const oldestBySquad = new Map();
  let oldestAny = Infinity;
  for (const u of merged) { const ms = tsMs(u.mergedAt); if (ms === null || u.fromLedger) continue; oldestAny = Math.min(oldestAny, ms); const k = u.squad ?? ""; oldestBySquad.set(k, Math.min(oldestBySquad.get(k) ?? Infinity, ms)); }
  const IN_FLIGHT_MS = 48 * 3600_000;
  const wtLive = new Map();
  const liveWorktree = (cwd) => { // a still-present unit worktree: the unit is open (or awaiting sweep), not abandoned
    if (typeof cwd !== "string" || !cwd) return false;
    let v = wtLive.get(cwd);
    if (v === undefined) { try { v = existsSync(cwd); } catch { v = false; } wtLive.set(cwd, v); }
    return v;
  };
  const sortedTokens = [...(logTokens ?? [])].sort();
  const hasPrefixToken = (pre) => { // some log token starts with `pre` (e.g. worktree `art-raid-aim` -> PR branch `art-raid-aim-a1`)
    let lo = 0, hi = sortedTokens.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (sortedTokens[m] < pre) lo = m + 1; else hi = m; }
    return lo < sortedTokens.length && sortedTokens[lo].startsWith(pre);
  };
  const DOCS_PLAIN_RE = /^(?:unit-)?(?:docs?|plans?|research|notes?|spec|brief)(?:-|$)/i; // docs units are committed plainly, no merge commit to find
  const attempts = new Map();
  yield;
  for (const a of agents) {
    if (++step % USAGE_STEP_EVERY === 0) yield;
    if (a.role !== "worker" || !isWorktreeCwd(a.cwd)) continue;
    const name = unitNameOfCwd(a.cwd);
    if (!name || workerIndex.mergedNames?.has(name) || workerIndex.mergedNames?.has(`unit-${name}`)) continue;
    const role = a.jobKind === "implementer" ? "implement" : a.jobKind === "reviewer" ? "review" : a.jobKind === "digest" ? "digest" : null;
    if (!role) continue;
    const start = a.createdAt ?? a.firstTs ?? null;
    const floorMs = oldestBySquad.get(a.team ?? "") ?? oldestAny;
    const bare = name.replace(/^unit-/, "");
    let bucket = "abandoned";
    const recent = (a.lastTs ?? start ?? 0) >= nowMs - IN_FLIGHT_MS;
    if (recent && (!a.exited || liveWorktree(a.cwd))) bucket = "inFlight"; // usa-128 r3: active within 48h, or exited recently with its worktree still on disk; an old exited run is abandoned even if the dir lingers
    else if (ledgerNames?.has(name) || ledgerNames?.has(bare) || ledgerNames?.has(`unit-${bare}`)) bucket = "outsideWindow"; // merged per the durable ledger, its merge rolled off the git log
    else if (DOCS_PLAIN_RE.test(name) || logTokens?.has(name) || logTokens?.has(bare) || logTokens?.has(`unit-${bare}`) || (bare.length >= 8 && hasPrefixToken(`${bare}-`))) bucket = "plainCommit"; // docs / plain-commit / merged under another or an integration name: the log names it
    else if (start === null || start < floorMs || !Number.isFinite(floorMs)) bucket = "outsideWindow"; // started before the git log's oldest merge: the merge may be out of window
    attempts.set(a.agentId, { role, bucket, name: `${a.team ?? ""}/${name}` });
  }
  yield;
  let rowsTotals = null;
  if (!scoped) {
    const days = buildLedgerSnapshot([], rows, aggAgents).filter((r) => r.kind === "day");
    const tot = { inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0 };
    const byPool = {};
    for (const d of days) {
      for (const k of Object.keys(tot)) tot[k] += d[k] ?? 0;
      for (const [pk, p] of Object.entries(d.byPool ?? {})) {
        const t = byPool[pk] ??= { inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0 };
        for (const k of Object.keys(t)) t[k] += p[k] ?? 0;
      }
    }
    rowsTotals = { totals: tot, byPool };
  }
  yield;
  // Pool and worktree lookups repeat for thousands of runs: one answer per distinct model / folder within this pass.
  const poolMemo = new Map();
  const wtMemo = new Map();
  return buildAcceptedUnitAccounting({
    agents, units, claims, attempts, rowsTotals, windowFromMs: nowMs - 7 * 86400_000,
    poolOf: (a) => getOrSet(poolMemo, `${a.provider}\u0000${a.model ?? ""}`, () => spawnFamily(a.provider, String(a.model ?? "").trim().toLowerCase()) || a.provider),
    reasonOf: (a) => {
      const k = a.jobKind ?? "unknown";
      if (a.role !== "worker") return k;
      if (getOrSet(wtMemo, a.cwd, () => isWorktreeCwd(a.cwd))) return `${k}: worktree of a unit with no claim (squad mismatch / no merge match)`;
      if (!a.lane || a.lane === "unknown") return `${k}: no lane label`;
      return `${k}: lane run with no merged unit within 12h`;
    },
  });
}

/** Build the ledger snapshot: one "unit" record per merged unit and one "day" record per day (aggregated from rows). */
export function buildLedgerSnapshot(merged, rows, agentIdsByRow = null) {
  const units = merged.map((u) => ({
    kind: "unit",
    unit: u.unit ?? null,
    sha: u.sha,
    ts: u.mergedAt ?? null,
    lane: u.lane ?? null,
    ...(u.laneSource && u.laneSource !== "none" ? { laneSource: u.laneSource } : {}),
    ...(u.squad ? { squad: u.squad } : {}),
    ...(u.repo ? { repo: u.repo } : {}),
    implementerProfile: u.implementerProfile ?? null,
    implementerProvider: u.implementerProvider ?? null,
    ...(u.implementerModel ? { implementerModel: u.implementerModel } : {}),
    ...(u.implementerFamily ? { implementerFamily: u.implementerFamily } : {}),
    ...(u.implementerShares ? { implementerShares: u.implementerShares } : {}),
    ...(u.implementerArm ? { implementerArm: u.implementerArm } : {}),
    ...(u.implementerArmReason ? { implementerArmReason: u.implementerArmReason } : {}),
    ...(u.stakes ? { stakes: u.stakes } : {}),
    ...(u.reviewerFamily ? { reviewerFamily: u.reviewerFamily } : {}),
    workflowMode: u.workflowMode ?? classifyWorkflowMode(u, null),
    reviewRounds: u.reviewRounds ?? 0,
    firstTryPass: unitFirstTry(u),
    reviewVerdicts: u.reviewVerdicts ?? 0,
    firstReviewVerdict: u.firstReviewVerdict ?? null,
    ...(u.anyFailVerdict ? { anyFailVerdict: true } : {}),
    reviewSource: u.reviewSource ?? null,
    ...(u.reviewVerdictOrigin ? { reviewVerdictOrigin: u.reviewVerdictOrigin } : {}),
    fixRounds: u.fixRounds ?? 0,
    ...(u.fixProfiles?.length ? { fixProfiles: u.fixProfiles } : {}),
    costUsd: u.costUsd ?? null,
    totalTokens: (u.inputTokens ?? 0) + (u.outputTokens ?? 0),
    inputTokens: u.inputTokens ?? 0,
    outputTokens: u.outputTokens ?? 0,
    turns: u.turns ?? 0,
    cycleMs: u.unitCycleMs ?? null,
    dispatchBurstSize: u.dispatchBurstSize ?? null,
    dispatchBurstAll: u.dispatchBurstAll ?? null,
    locAdded: u.locAdded ?? 0,
    locDeleted: u.locDeleted ?? 0,
    ...(!hasCompleteLoc(u) && { locIncomplete: true }),
    filesChanged: u.filesChanged ?? 0,
    fixedAfterMerge: !!u.fixAfterMerge,
    stageTimes: u.stageTimes ?? null, reviewerFamilyOutcome: u.reviewerFamilyOutcome ?? null, verdictFormatFails: u.verdictFormatFails ?? null, // usa-129: null = no source (old rows predate the fields)
    ...(u.acct ? { acct: u.acct } : {}), // usa-128 E1: versioned native-token role breakdown (new rows only; the ledger never rewrites a row)
  }));
  const byDay = new Map();
  const poolAgentIds = new Map(); // day|pool -> Set of agent ids
  for (const r of rows) {
    if (!r.day) continue;
    const g = getOrSet(byDay, r.day, () => ({ day: r.day, costUsd: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0, byProvider: {}, byPool: {}, costByFamily: {} }));
    g.costUsd += r.costUsd;
    g.inputTokens += r.inputTokens;
    g.outputTokens += r.outputTokens;
    g.freshInputTokens += r.freshInputTokens ?? 0;
    g.cacheReadTokens += r.cacheReadTokens ?? 0;
    g.cacheWriteTokens += r.cacheWriteTokens ?? 0;
    g.totalTokens += r.inputTokens + r.outputTokens;
    g.turns += r.turns;
    const p = g.byProvider[r.provider] ?? (g.byProvider[r.provider] = { turns: 0, costUsd: 0, totalTokens: 0 });
    p.turns += r.turns;
    p.costUsd += r.costUsd;
    p.totalTokens += r.inputTokens + r.outputTokens;
    // usa-94: pool split (G1 poolOfRun, else the runner id) so Go vs DeepSeek API vs qwen/llama survive agent-log pruning; additive, byProvider unchanged
    // Keys are cap/pool keys (spawnFamily: opencode-go / opencode-qwen / opencode-llama / agy-claude, else the runner id), so a
    // deepseek/ direct-key run is `opencode` (matches rowCap), NOT the usa-93 sub-account id (`deepseek`): never join byPool to subAccountOfRun ids.
    const poolKey = spawnFamily(r.provider, String(r.model ?? "").trim().toLowerCase()) || r.provider;
    // usa-100 r1: costByFamily {family: usd}, same spawnFamily key as byPool; Opus line split out as "<family>/opus" (all roles). New rows only.
    const famKey = /opus/i.test(String(r.model ?? "")) ? `${poolKey}/opus` : poolKey;
    g.costByFamily[famKey] = (g.costByFamily[famKey] ?? 0) + r.costUsd;
    const pl = g.byPool[poolKey] ?? (g.byPool[poolKey] = { turns: 0, costUsd: 0, totalTokens: 0, runs: 0, inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    // runs = distinct agent ids in the pool that day (rows are provider|model|lane|day buckets, so an agent can span several); only the count is persisted
    const ids = agentIdsByRow?.get(`${r.provider}|${r.model}|${r.lane}|${r.day}`);
    const poolIds = getOrSet(poolAgentIds, `${r.day}|${poolKey}`, () => new Set());
    if (ids) for (const id of ids) poolIds.add(id); else for (let i = 0; i < (r.agents ?? 1); i++) poolIds.add(`${poolKey}:${r.lane}:${r.model}:${i}`); // no ids: best-effort fallback
    pl.turns += r.turns;
    if (r.unpricedTurns) pl.unpricedTurns = (pl.unpricedTurns ?? 0) + r.unpricedTurns;
    pl.costUsd += r.costUsd;
    pl.totalTokens += r.inputTokens + r.outputTokens;
    // usa-126 M3: the pool's own token split, so API-equivalent pricing never borrows another provider's mix
    pl.inputTokens += r.inputTokens; pl.outputTokens += r.outputTokens;
    pl.freshInputTokens += r.freshInputTokens ?? 0; pl.cacheReadTokens += r.cacheReadTokens ?? 0; pl.cacheWriteTokens += r.cacheWriteTokens ?? 0;
    pl.runs = poolIds.size;
  }
  const unitsByDay = new Map();
  const locByDay = new Map();
  const locIncompleteByDay = new Map();
  for (const u of merged) {
    const day = u.mergedAt ? u.mergedAt.slice(0, 10) : null;
    if (!day) continue;
    unitsByDay.set(day, (unitsByDay.get(day) ?? 0) + 1);
    locByDay.set(day, (locByDay.get(day) ?? 0) + (u.locAdded ?? 0) + (u.locDeleted ?? 0));
    if (!hasCompleteLoc(u)) locIncompleteByDay.set(day, (locIncompleteByDay.get(day) ?? 0) + 1);
  }
  const days = [...byDay.values()].map((g) => ({
    kind: "day",
    day: g.day,
    costUsd: g.costUsd,
    totalTokens: g.totalTokens,
    inputTokens: g.inputTokens,
    outputTokens: g.outputTokens,
    freshInputTokens: g.freshInputTokens,
    cacheReadTokens: g.cacheReadTokens,
    cacheWriteTokens: g.cacheWriteTokens,
    turns: g.turns,
    unitsMerged: unitsByDay.get(g.day) ?? 0,
    locChanged: locByDay.get(g.day) ?? 0,
    ...(locIncompleteByDay.get(g.day) ? { locIncomplete: true, locIncompleteUnits: locIncompleteByDay.get(g.day) } : {}),
    byProvider: g.byProvider,
    byPool: g.byPool,
    costByFamily: g.costByFamily,
  }));
  return [...units, ...days];
}

// ---- usa-126 (idea-2818): cheap-pool savings tracker. Reads only ledger day rows (byPool) and unit rows; no new collector.
// API-equivalent baselines ($ per million tokens). Assumed list mid-tier rates, labelled in the export (`rates`).
const CHEAP_POOL_SUBSCRIPTION = OPENCODE_GO_POOL;
const CHEAP_POOLS = Object.freeze([OPENCODE_GO_POOL, usageWorkflowDirectProvider("dsp")]); // Go sub-account + legacy direct DeepSeek key (registry-derived ids)
const CHEAP_CLAUDE_MODEL = "claude-sonnet-5-5";
const CHEAP_CLAUDE_KEY = registryRow(CHEAP_CLAUDE_MODEL)?.family; // rates key in the export (registry family id)
const CHEAP_POOL_SMALL_N = 5;
const CHEAP_GPT_BASELINE_MODEL = "gpt-6.2-sol"; // repo mid-tier implementer (M4); rates come from the list-price table
function cpGptBaseline() {
  const p = listPriceFor(CHEAP_GPT_BASELINE_MODEL, Date.now(), { exact: true });
  return Object.freeze({ model: CHEAP_GPT_BASELINE_MODEL, freshIn: p.input, cacheRead: p.cachedRead ?? p.input, cacheWrite: p.input, out: p.output });
}
const CHEAP_BASELINE_RATES = Object.freeze({
  [CHEAP_CLAUDE_KEY]: Object.freeze({ model: CHEAP_CLAUDE_MODEL, freshIn: 3, cacheRead: 0.3, cacheWrite: 3.75, out: 15 }),
  gpt: cpGptBaseline(),
});
const cpDayMs = (d) => Date.parse(`${String(d ?? "").slice(0, 10)}T00:00:00Z`);
const cpR2 = (n) => (n === null ? null : Math.round(n * 100) / 100);
const cpR3 = (n) => (n === null ? null : Math.round(n * 1000) / 1000);
const cpWeekStartMs = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * 86400_000; };

/** $/token of one pool's own token mix at a baseline's rates. Pool split when the row has one; else the day split only when this is
 * the day's sole pool (the day mix is then the pool's mix). null when unknown: never another provider's tokens. */
function cpPoolRatePerToken(day, pk, rates) {
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  const p = day.byPool?.[pk];
  const hasSplit = p && ["freshInputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens"].some((f) => Number.isFinite(p[f]));
  const src = hasSplit ? p : Object.keys(day.byPool ?? {}).length === 1 ? day : null;
  if (!src) return null;
  const fresh = n(src.freshInputTokens), read = n(src.cacheReadTokens), write = n(src.cacheWriteTokens), out = n(src.outputTokens), input = n(src.inputTokens);
  const total = hasSplit ? n(p.totalTokens) || input + out : n(src.totalTokens);
  if (total <= 0 || !Number.isFinite(src.outputTokens)) return null;
  // usa-126 r2 M2: a known zero is a price, not an unknown. Input is unknown only when input tokens exist but have no fresh/cache split.
  if (input > 0 && !(fresh || read || write)) return null;
  const unsplit = Math.max(0, input - fresh - read - write);
  return (((fresh + unsplit) * rates.freshIn + read * rates.cacheRead + write * rates.cacheWrite + out * rates.out) / 1e6) / total;
}

/** Per ISO week (last 4, current one flagged partial): cheap-pool runs/tokens, priced against Claude/GPT mid-tier at the day's token mix,
 * plus first-try review PASS rate over units those pools implemented. Unknown inputs give null, never 0. Deterministic order. */
export function buildCheapPool({ ledger = [], runnerDays = [], subscriptions = new Map(), limits = [], now = Date.now(), since = null, until = null, squad = null } = {}) {
  const cur = cpWeekStartMs(now);
  const weeks = [];
  // usa-126 r3 M1: runner day rows (same shape as ledger day rows) fill missing per-pool token splits when the pool's total tokens reconcile.
  const runnerByDay = new Map();
  for (const r of runnerDays) if (r?.kind === "day" && r.day && r.byPool && typeof r.byPool === "object" && !runnerByDay.has(r.day)) runnerByDay.set(r.day, r);
  for (let k = 3; k >= 0; k--) {
    const from = cur - k * 7 * 86400_000, to = from + 7 * 86400_000;
    const inW = (ms) => Number.isFinite(ms) && ms >= from && ms < to;
    const days = ledger.filter((r) => r?.kind === "day" && inW(cpDayMs(r.day)) && (!since || r.day >= since) && (!until || r.day <= until));
    const metered = { go: 0, direct: 0 }; // integer micro-dollars: order-independent sums, rounded once (L1)
    let runs = 0, tokens = 0, peak = 0, turns = 0, unpricedGo = false, unpricedDirect = false, claude = 0, gpt = 0, planDay = false, equivKnown = true, any = false, missing = 0, filled = 0;
    const filledDays = new Set();
    const pools = {};
    const sub = subscriptions.get(CHEAP_POOL_SUBSCRIPTION);
    for (const d of days) {
      if (!d.byPool || typeof d.byPool !== "object") { missing++; continue; }
      let dayRuns = 0;
      for (const pk of CHEAP_POOLS) {
        const p = d.byPool[pk];
        if (!p) continue;
        any = true;
        const pr = Number(p.runs) || 0, pt = Number(p.totalTokens) || 0;
        runs += pr; dayRuns += pr; tokens += pt; turns += Number(p.turns) || 0;
        const agg = pools[pk] ?? (pools[pk] = { runs: 0, tokens: 0 });
        agg.runs += pr; agg.tokens += pt;
        const goPool = pk === CHEAP_POOL_SUBSCRIPTION;
        // usa-126 r2 M1: the plan covers Go usage on days at/after its `since` (end of that UTC day), decided per usage day; Go's own $ is API-equivalent and never stacks on it.
        const covered = goPool && !!sub && Date.parse(sub.since) <= cpDayMs(d.day) + 86400_000 - 1;
        if (covered) planDay = true;
        else {
          if (Number(p.costUsd) > 0) metered[goPool ? "go" : "direct"] += Math.round(Number(p.costUsd) * 1e6);
          else if (pt > 0) { if (goPool) unpricedGo = true; else unpricedDirect = true; } // tokens with no recorded $ = unknown actual, not free
          if (p.unpricedTurns) { if (goPool) unpricedGo = true; else unpricedDirect = true; }
        }
        if (pt > 0) {
          let cr = cpPoolRatePerToken(d, pk, CHEAP_BASELINE_RATES[CHEAP_CLAUDE_KEY]), gr = cpPoolRatePerToken(d, pk, CHEAP_BASELINE_RATES.gpt);
          if (cr === null || gr === null) {
            const rp = runnerByDay.get(d.day)?.byPool?.[pk];
            if (rp && Number(rp.totalTokens) === pt) { // reconciled: same day/pool total, so the runner split prices the ledger's count (never added on top)
              const rd = { byPool: { [pk]: { ...rp, totalTokens: pt } } };
              const cr2 = cpPoolRatePerToken(rd, pk, CHEAP_BASELINE_RATES[CHEAP_CLAUDE_KEY]), gr2 = cpPoolRatePerToken(rd, pk, CHEAP_BASELINE_RATES.gpt);
              if (cr2 !== null && gr2 !== null) { cr = cr2; gr = gr2; filled++; filledDays.add(d.day); }
            }
          }
          if (cr === null || gr === null) equivKnown = false; else { claude += Math.round(pt * cr * 1e6); gpt += Math.round(pt * gr * 1e6); } // integer micro-dollars: order-independent (r2 L1)
        }
      }
      peak = Math.max(peak, dayRuns);
    }
    const subShare = planDay ? sub.usdPerMonth * (12 / 52) : 0;
    let actual = null;
    if (any) actual = unpricedGo || unpricedDirect ? null : subShare + (metered.go + metered.direct) / 1e6;
    const claudeEquiv = any && equivKnown ? claude / 1e6 : null, gptEquiv = any && equivKnown ? gpt / 1e6 : null;
    const reviewed = ledger.filter((r) => r?.kind === "unit" && !r.excluded && (!squad || r.squad === squad) && (!since || String(r.ts ?? "").slice(0, 10) >= since) && (!until || String(r.ts ?? "").slice(0, 10) <= until) && inW(Date.parse(r.ts ?? "")) && CHEAP_POOLS.includes(spawnFamily(r.implementerProvider, String(r.implementerModel ?? "").trim().toLowerCase()) || r.implementerProvider) && (r.firstTryPass === true || r.firstTryPass === false));
    const n = reviewed.length;
    weeks.push({
      week: isoWeek(from), partial: k === 0 || missing > 0,
      coverage: { ledgerDays: days.length, daysMissingPoolSplit: missing, daysRunnerFilled: filledDays.size },
      pricing: filled > 0 ? "runner-filled" : "ledger-only",
      peakDailyAgents: any ? peak : null, runs: any ? runs : null, tokens: any ? tokens : null,
      pools: Object.fromEntries(Object.keys(pools).sort().map((k2) => [k2, pools[k2]])),
      actualUsd: actual === null ? null : cpR2(actual),
      claudeEquivUsd: claudeEquiv === null ? null : cpR2(claudeEquiv),
      gptEquivUsd: gptEquiv === null ? null : cpR2(gptEquiv),
      savedUsd: actual !== null && claudeEquiv !== null ? cpR2(claudeEquiv - actual) : null,
      firstTryPassRate: n ? cpR3(reviewed.filter((r) => r.firstTryPass === true).length / n) : null,
      reviewedUnits: n, n, smallSample: n < CHEAP_POOL_SMALL_N,
    });
  }
  const poolLimits = limits
    .filter((l) => CHEAP_POOLS.includes(l?.pool ?? l?.provider) && /^(weekly|monthly)/.test(String(l.window ?? "")) && Number.isFinite(Number(l.usedPct)))
    .map((l) => ({ pool: l.pool ?? l.provider, window: String(l.window), usedPct: Number(l.usedPct) }))
    .sort((a, b) => (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : a.window < b.window ? -1 : a.window > b.window ? 1 : 0));
  return {
    scope: { since: since ?? null, until: until ?? null, squad: squad ?? null, activity: squad ? "all-squads" : "scoped", passRate: squad ? `squad ${squad}` : "all-squads" },
    pools: [...CHEAP_POOLS], baseline: "API-equivalent", rates: CHEAP_BASELINE_RATES, weeks, poolLimits,
    note: "peakDailyAgents = max over days of the sum of each pool's daily distinct agents (archived day rows cannot give distinct weekly agents); runs = agent-days (sum of daily distinct agents). A week is partial when it is the current week or any ledger day lacks a pool split (coverage.daysMissingPoolSplit). Equivalent $ = pool tokens at the day's token mix priced at the baseline rates. actualUsd = amortized subscription share (+ metered) when entered, else row $, null when unpriced. n<5 reviewed units = small sample.",
  };
}

function usageSubscriptions(home) {
  const { data } = readJsonFileWithBom(settingsPath(home), { rewriteBom: false, recordWarning: false });
  return new Map(normalizeUsageSubscriptions(data?.usage?.subscriptions).map((e) => [e.pool, e]));
}

const SMALL_KPI_WINDOW_N = 5;

const unitMergedAtMs = (x) =>
  typeof x?.mergedAtMs === "number" && Number.isFinite(x.mergedAtMs) ? x.mergedAtMs : tsMs(x?.mergedAt);

/** KPI snapshot over a merged-unit list (`cleanShare` omitted: floor needs agent/total spend, not per-unit). */
function kpisForUnits(merged = []) {
  const n = merged.length;
  const rounds = merged.reduce((s, x) => s + (x.reviewRounds ?? 0), 0);
  const ftt = firstTryTally(merged);
  const cost = merged.reduce((s, x) => s + (Number.isFinite(x.costUsd) ? x.costUsd : 0), 0);
  const fix = merged.filter((x) => x.fixAfterMerge).length;
  return {
    firstTryPassRate: ftt.known ? round2(ftt.yes / ftt.known) : null,
    avgReviewRounds: n ? round2(rounds / n) : null,
    costPerUnit: n ? round2(cost / n) : null,
    fixAfterMergeRate: n ? round2(fix / n) : null,
    unitsMerged: n,
  };
}

/** usage KPI snapshot (used on each review record + for closed-loop deltas). Accepts a unit list or usage payload. */
function usageKpis(u) {
  if (Array.isArray(u)) return kpisForUnits(u);
  const k = kpisForUnits(u?.merged?.units ?? []);
  return {
    firstTryPassRate: k.firstTryPassRate,
    avgReviewRounds: k.avgReviewRounds,
    costPerUnit: k.costPerUnit,
    cleanShare: u?.floor?.cleanShare ?? null,
    fixAfterMergeRate: k.fixAfterMergeRate,
    unitsMerged: k.unitsMerged,
  };
}

/** usa-85 r1: lifetime KPIs over reviewed units only, the same basis as usageKpisSince, so window-vs-lifetime compares like with like. */
function usageKpisReviewed(u) {
  return kpisForUnits((u?.merged?.units ?? []).filter((x) => unitFirstTry(x) !== null));
}

/** Windowed KPI snapshot for units merged strictly after `sinceAt` (or null when `sinceAt` is missing/invalid). */
function usageKpisSince(u, sinceAt) {
  const cutoff = toMs(sinceAt);
  if (cutoff === null) return null;
  const merged = (u?.merged?.units ?? []).filter((x) => {
    const m = unitMergedAtMs(x);
    return m !== null && m > cutoff;
  });
  // usa-85: only units with a known review outcome count as merged; the rest are reported apart so unreviewed repo
  // merges cannot inflate the count or dilute avgReviewRounds / cost / fix rates.
  const reviewed = merged.filter((x) => unitFirstTry(x) !== null);
  return { ...kpisForUnits(reviewed), unitsUnreviewed: merged.length - reviewed.length };
}

// ---------------------------------------------------------------- periodic Opus + Gemini usage review (usa-7)
// One-shot `claude -p --model claude-opus-5-5` and `agy -p` run in parallel (no MCP sidecars), 60s timeout each, and
// append one record to <runner home>/usage-reviews.jsonl. Scheduled runs fire from getUsage() (fire-and-forget) and
// refuse to spawn under a test runner unless the review runners are injected.
let usageReviewInFlight = null; // the in-flight runUsageReview promise, else null

const usageReviewsPath = (home) => join(home || vibesquadHome(), "runner", "usage-reviews.jsonl");
const USAGE_REVIEW_SCOPE = Symbol("usage review rollup scope");

/** usage-reviews.jsonl -> records, newest last. Missing file / bad lines tolerated. */
export function readUsageReviews(home) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return [];
  let text = "";
  try { text = readFileSync(join(dir, "runner", "usage-reviews.jsonl"), "utf8"); } catch { return []; }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* bad line */ }
  }
  return out;
}

/** Latest review record, else null. */
const latestUsageReview = (home) => {
  const history = readUsageReviews(home);
  return history.length ? history[history.length - 1] : null;
};

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const clip = (s, n = 200) => { const t = String(s ?? ""); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export const AUTONOMY_UNITS_PER_TOUCH_NOTE =
  'Note: units/touch = in-coverage merges ÷ owner touches (merges before a squad\'s first log entry are excluded; "-" = no in-coverage merges).';

export const formatMergedCount = (r) =>
  r?.mergedInCoverage !== undefined && r?.mergedInCoverage !== null && r?.mergedInCoverage !== r?.mergedUnits
    ? `${r.mergedUnits} (in-cov ${r.mergedInCoverage})`
    : `${r?.mergedUnits ?? 0}`;

export const USAGE_REVIEW_PROMPT_REL_PATH = join("docs", "lanes", "perfection", "USAGE_REVIEW_PROMPT.md");
export const DEFAULT_USAGE_REVIEW_PROMPT =
  "First, grade in one line whether the previous review's recommendations improved the KPIs (or note there is no prior review). Then give 3-5 concise, actionable bullets covering (1) Profile/Provider routing, (2) Loops/Tool friction, and (3) Handoffs/Review rounds. One line per bullet, no preamble.";

let usageReviewPromptFallbackWarned = false;
export const resetUsageReviewPromptWarnForTest = () => {
  usageReviewPromptFallbackWarned = false;
};

/**
 * Resolve docs/lanes/perfection/USAGE_REVIEW_PROMPT.md against the live VibeSquad repo checkout rather than REPO_ROOT.
 * Why: server/sync-runtime.mjs (syncRuntimeDir: TRACKED_ENTRIES + BUILT_ENTRIES) only copies dist/, public/, server/, cli/, runner/ into
 * %LOCALAPPDATA%\VibeSquad\runtime — it never copies docs/ — and writes build-stamp.json with `repo: "<liveRepo>/.git"`.
 * Resolving via gitRepoRoot() (VIBESQUAD_ROOT -> build-stamp.json repo -> REPO_ROOT) reads the live repo's file even when
 * the server runs from the runtime copy, so Workflows (@perfection) edits take effect on the next review without a sync.
 */
export function resolveUsageReviewPromptPath({ runtimeRoot = REPO_ROOT, envRoot = process.env.VIBESQUAD_ROOT } = {}) {
  return join(gitRepoRoot({ runtimeRoot, envRoot }), USAGE_REVIEW_PROMPT_REL_PATH);
}

/**
 * Load the reviewer instruction text from docs/lanes/perfection/USAGE_REVIEW_PROMPT.md. Falls back to
 * DEFAULT_USAGE_REVIEW_PROMPT when the file is missing, unreadable, or blank, logging a warning once per process.
 */
export function loadUsageReviewPrompt({ promptPath, runtimeRoot, envRoot, warn = console.warn } = {}) {
  const file = promptPath ?? resolveUsageReviewPromptPath({ runtimeRoot, envRoot });
  try {
    const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim();
    if (raw) return raw;
    if (!usageReviewPromptFallbackWarned) {
      usageReviewPromptFallbackWarned = true;
      warn(`usage-review: prompt file is empty at ${file}; using built-in fallback`);
    }
  } catch (err) {
    if (!usageReviewPromptFallbackWarned) {
      usageReviewPromptFallbackWarned = true;
      warn(`usage-review: failed to read prompt file at ${file} (${err?.code ?? err?.message ?? err}); using built-in fallback`);
    }
  }
  return DEFAULT_USAGE_REVIEW_PROMPT;
}

/** Cap on the spawn-storm list inlined into the review prompt: an unbounded list only grows the prompt toward the argv
 * cap it must never ride (idea-580), and more than this many storms carry no extra signal for the reviewer. */
const SPAWN_STORM_LIST_CAP = 20;

const routeDay = (v) => (typeof v === "string" && v ? dayOf(v) : null);
function formatRouteChangedLine(rc) {
  if (!rc || typeof rc !== "object") return null;
  const parts = [];
  let maxDay = null;
  for (const f of ROUTING_FILES) {
    const name = basename(f);
    const d = routeDay(rc[f] ?? rc[name]);
    if (!d) continue;
    parts.push(`${name} ${d}`);
    if (!maxDay || d > maxDay) maxDay = d;
  }
  const latest = routeDay(rc.latest) ?? maxDay;
  if (!latest) return null;
  parts.push(`latest ${latest}`);
  return `Routing last changed: ${parts.join(", ")} (window routing findings from latest; do not run git).`;
}

function reviewerPrecisionInput(row) {
  const { failsConfirmed: confirmed = null, failsFalse: falseCount = null, failsUnknown: unknown = null, successBasis: basis = null } = row;
  const n = confirmed === null || falseCount === null ? null : confirmed + falseCount;
  const precision = n > 0 && basis === FAIL_PRECISION_BASIS ? row.successRate ?? null : null;
  return { basis, precision, confirmed, false: falseCount, unknown, n };
}

function reviewerPrecisionText({ precision, confirmed, false: falseCount, unknown, n }) {
  if (n === null) return "FAIL precision no signal (counts unavailable)";
  return `FAIL precision ${precision ?? "no signal"} (n = ${n}, ${confirmed} confirmed, ${falseCount} false). Unknown FAILs = ${unknown ?? "unavailable"}`;
}

export function buildUsageReviewPrompt(usage, options) {
  return buildUsageReviewInput(usage, options).prompt;
}

/** Compact prompt from the usage payload: totals, limits, loops, spawn storms, by-profile and per-lane review rounds, plus
 * usa-9 context — recent @usa/usage-lane notes, friction signals, mcp-alias counts, recent agent errors, the active
 * profile catalog and runner turn caps — so Opus and Gemini see *why* friction happened. `home` + `sinceMs` scope the
 * log-signal harvest (sinceMs = lastReview.at, so only entries since the prior review are shown). */
function buildUsageReviewInput(usage, { home, sinceMs, previousReview, promptPath, runtimeRoot, envRoot, warn } = {}) {
  const u = usage ?? {};
  const totals = u.totals ?? {};
  const { since = null, until = null } = u[USAGE_REVIEW_SCOPE] ?? {};
  const reviewerInputs = {
    scoringVersion: FAIL_PRECISION_SCORING_VERSION,
    scope: { squad: u.squad ?? null, since, until },
    rows: [],
  };
  const out = [];
  out.push(`Usage snapshot: ${totals.turns ?? 0} turns, $${round2(totals.costUsd ?? 0)} cost, ${totals.inputTokens ?? 0} in / ${totals.outputTokens ?? 0} out tokens.`);
  const limits = u.limits ?? [];
  if (limits.length) out.push(`Limits: ${limits.map((l) => `${l.provider} ${l.window} ${l.usedPct}% (resets ${l.resetsAt ?? "?"})`).join("; ")}.`);
  const loops = u.loops?.flagged ?? [];
  if (loops.length) out.push(`Loops flagged: ${loops.map((l) => `${l.agentId} (${l.lane}/${l.role}) ${l.turns}t`).join("; ")}.`);
  const storms = (u.spawnStorms ?? []).filter((s) => s.kind !== "fan-out");
  if (storms.length) {
    const shown = storms.slice(0, SPAWN_STORM_LIST_CAP);
    const omitted = storms.length - shown.length;
    out.push(`Spawn storms: ${shown.map((s) => `${s.lane}/${s.role} x${s.count}`).join("; ")}${omitted > 0 ? ` (+${omitted} more)` : ""}.`);
  }
  const fanOut = u.spawnFanOut ?? [];
  if (fanOut.length) {
    const totalSpawns = fanOut.reduce((sum, f) => sum + (f.count ?? 0), 0);
    out.push(`Parallel dispatch fan-out (normal, not storms — do not recommend a storm cap for these): ${fanOut.length} burst${fanOut.length === 1 ? "" : "s"} (${totalSpawns} spawns).`);
  }
  const bp = u.byProfile ?? [];
  out.push("Never rank reviewers on FAIL precision alone. Writers may edit cited files even when a finding was unwarranted. Report FAIL precision (confirmed / n) with n = confirmed + false. Report unknown FAILs separately. PASS share and legacy PASS-line rates are informational only.");
  out.push("By provider/profile/role (runs | turns | costUsd | successRate (basis) | costPerMergedUnit | avgReviewRounds | fixAfterMergeRate):");
  for (const g of bp.slice(0, 30)) {
    let success;
    if (g.jobKind === "reviewer" || g.successBasis === "reviewer-pass-lines" || g.successBasis === FAIL_PRECISION_BASIS) {
      const row = {
        provider: g.provider ?? null, model: g.model ?? null, profile: g.profile ?? null,
        stakes: g.stakes ?? null, role: g.role ?? null, ...reviewerPrecisionInput(g),
      };
      reviewerInputs.rows.push(row);
      success = reviewerPrecisionText(row);
    } else {
      success = `${g.successRate ?? "-"} (${g.successBasis ?? "no-signal"})`;
    }
    out.push(`- ${g.provider} | ${g.profile} | ${g.role} | ${g.runs} | ${g.turns} | ${round2(g.costUsd)} | ${success} | ${g.costPerMergedUnit ?? "-"} | ${g.avgReviewRounds} | ${g.fixAfterMergeRate}`);
  }
  const perLane = u.merged?.perLane ?? [];
  const lanes = u.lanes ?? [];
  const handoffByLane = new Map(lanes.map((l) => [l.lane, l.handoffs ?? 0]));
  out.push("Per-lane (mergedUnits | reviewRounds | costPerMergedUnit | handoffs | workPct | fixAfterMergeRate):");
  for (const l of perLane.slice(0, 30)) {
    const la = lanes.find((x) => x.lane === l.lane);
    out.push(`- ${l.lane} | ${l.mergedUnits} | ${l.reviewRounds} | ${round2(l.costPerMergedUnit)} | ${handoffByLane.get(l.lane) ?? 0} | ${la?.workPct ?? "-"} | ${l.fixAfterMergeRate}`);
  }

  // usa-9 context: why friction happened (harvested since the prior review, bounded).
  const signals = readUsageLogSignals(home, { sinceMs });
  if (signals.notes.length) {
    out.push("Recent @usa / usage-lane log notes:");
    for (const n of signals.notes) out.push(`- [${n.type}]${n.lane ? ` (${n.lane})` : ""} ${clip(n.text)}`);
  }
  if (signals.friction.length) {
    out.push("Recent friction signals:");
    for (const f of signals.friction) out.push(`- [${f.type}]${f.lane ? ` (${f.lane})` : ""} ${clip(f.text)}`);
  }
  if (signals.spawnHygiene.length) out.push(`Spawn hygiene (team/lane fixes): ${signals.spawnHygiene.slice(0, 12).map((h) => `${h.kind} ${h.team}${h.lane ? `/${h.lane}` : ""} x${h.count}`).join(", ")}.`);
  if (signals.templateDrift.length) out.push(`Template drift (unresolved): ${signals.templateDrift.map((d) => `${d.team}: ${d.rules.join(",")}`).join("; ")}.`);
  const lifeCapTotal = Object.values(u.compaction?.lifeCapCount ?? {}).reduce((x, y) => x + y, 0);
  if (lifeCapTotal) out.push(`Compaction life-cap crossings (fell to handoff): ${lifeCapTotal} (${Object.entries(u.compaction.lifeCapCount).map(([k, n]) => `${k} x${n}`).join(", ")}).`);
  if (signals.mcpAlias.length) out.push(`mcp-alias tool hits: ${signals.mcpAlias.map((m) => `${m.tool}@${m.lane || "-"} x${m.count}`).join(", ")}.`);
  const recentErrors = u.recentErrors ?? [];
  if (recentErrors.length) {
    out.push("Recent agent errors:");
    for (const e of recentErrors) {
      const label = e.profile && e.profile !== "unknown"
        ? e.profile
        : (e.role && e.role !== "unknown" ? e.role : "unknown");
      const actual = e.provider && e.provider !== "unknown"
        ? ` [${e.provider}${e.model && e.model !== "unknown" ? `/${e.model}` : ""}]`
        : "";
      const stopNote = e.stoppedBy && !String(e.message ?? "").includes(e.stoppedBy) ? ` (stopped by ${e.stoppedBy})` : "";
      out.push(`- ${label}${actual} (${e.agentId}): ${clip(e.message)}${stopNote}`);
    }
  }
  const profiles = profileList(home);
  out.push(`Active profiles: ${profiles.map((p) => `${p.name} (${p.role}/${p.provider}/${p.model})`).join("; ")}.`);
  const caps = turnCapsFromEnv();
  out.push(`Runner turn caps: ${Object.entries(caps).map(([k, v]) => `${k}=${v}`).join(" ")}.`);
  const routeLine = formatRouteChangedLine(u.routing?.routeChangedAt);
  if (routeLine) out.push(routeLine);
  out.push(...lifecyclePromptLines(u.lifecyclePerDay)); // usa-131 idea-2881: 14-day per-day lifecycle table + >=2x shift flags (wording: USAGE_REVIEW_PROMPT.md "Lifecycle drift check")

  // ---- usa-10 closed loop: grade whether the previous review moved the KPIs before proposing next actions.
  const bw = u.byWorkflow ?? [];
  if (bw.length) {
    out.push(`A/B workflows (mode | units | firstTryPassRate | costPerUnit | costPer100Loc | fixAfterMergeRate):`);
    for (const w of bw.slice(0, 12)) out.push(`- ${w.workflowMode} | ${w.units} | ${w.firstTryPassRate ?? "-"} | ${w.costPerUnit ?? "-"} | ${w.costPer100Loc ?? "-"} | ${w.fixAfterMergeRate}`);
  }
  const cohorts = u.cohorts;
  if (cohorts?.recent?.units) {
    const d = cohorts.delta ?? {};
    out.push(`Cohorts (Last ${cohorts.recent.units} vs Prior ${cohorts.prior?.units ?? 0}): firstTryPass ${cohorts.recent.firstTryPassRate ?? "-"} vs ${cohorts.prior?.firstTryPassRate ?? "-"} (Δ${d.firstTryPassRate ?? "-"}), cost/unit $${cohorts.recent.costPerUnit} vs $${cohorts.prior?.costPerUnit ?? "-"} (Δ${d.costPerUnit ?? "-"}), fix rate ${cohorts.recent.fixAfterMergeRate} vs ${cohorts.prior?.fixAfterMergeRate ?? "-"}.`);
  }
  const floor = u.floor;
  if (floor) {
    out.push(`Clean-Run Floor: cleanShare ${floor.cleanShare ?? "-"}, cleanCostPerUnit $${floor.cleanCostPerUnit ?? "-"}, waste (overhead only) extra-round rework=$${floor.reworkCostUsd} loops/abandoned (merged loops: turns past threshold only)=$${floor.loopAndAbandonedCostUsd} post-merge-fix=$${floor.fixAfterMergeCostUsd} restart/handoff=$${floor.restartOverheadCostUsd}.`);
  }
  const prevKpis = previousReview?.kpis;
  if (previousReview) {
    const opusText = previousReview.opus?.text ?? previousReview.opus?.error ?? "";
    const geminiText = previousReview.gemini?.text ?? previousReview.gemini?.error ?? "";
    if (opusText) out.push(`Previous review Opus said: ${clip(opusText, 400)}`);
    if (geminiText) out.push(`Previous review Gemini said: ${clip(geminiText, 400)}`);
    const cur = usageKpisReviewed(u);
    const allCur = usageKpis(u);
    const sinceKpis = usageKpisSince(u, previousReview.at);
    if (sinceKpis) {
      const n = sinceKpis.unitsMerged;
      if (n === 0) {
        out.push(`Since last review (0 reviewed units merged since ${previousReview.at}${sinceKpis.unitsUnreviewed ? `, ${sinceKpis.unitsUnreviewed} unreviewed` : ""}): no reviewed units merged.`);
      } else {
        const sampleTag = n < SMALL_KPI_WINDOW_N ? " (small sample)" : "";
        out.push(`Since last review (${n} reviewed unit${n === 1 ? "" : "s"} merged since ${previousReview.at}${sinceKpis.unitsUnreviewed ? `, +${sinceKpis.unitsUnreviewed} unreviewed excluded` : ""}): firstTryPassRate ${sinceKpis.firstTryPassRate ?? "-"} (lifetime ${cur.firstTryPassRate ?? "-"}), avgReviewRounds ${sinceKpis.avgReviewRounds ?? "-"} (lifetime ${cur.avgReviewRounds ?? "-"}), costPerUnit ${sinceKpis.costPerUnit ?? "-"} (lifetime ${cur.costPerUnit ?? "-"}), fixAfterMergeRate ${sinceKpis.fixAfterMergeRate ?? "-"} (lifetime ${cur.fixAfterMergeRate ?? "-"})${sampleTag}.`);
      }
    }
    if (prevKpis) {
      const delta = {};
      for (const k of ["firstTryPassRate", "avgReviewRounds", "costPerUnit", "cleanShare", "fixAfterMergeRate"]) {
        delta[k] = prevKpis[k] === null || allCur[k] === null ? null : round2(allCur[k] - prevKpis[k]);
      }
      out.push(`KPI delta since last review (lifetime, ${allCur.unitsMerged} unit${allCur.unitsMerged === 1 ? "" : "s"}): firstTryPassRate ${prevKpis.firstTryPassRate ?? "-"}->${allCur.firstTryPassRate ?? "-"} (Δ${delta.firstTryPassRate ?? "-"}), avgReviewRounds ${prevKpis.avgReviewRounds ?? "-"}->${allCur.avgReviewRounds ?? "-"} (Δ${delta.avgReviewRounds ?? "-"}), costPerUnit ${prevKpis.costPerUnit ?? "-"}->${allCur.costPerUnit ?? "-"} (Δ${delta.costPerUnit ?? "-"}), cleanShare ${prevKpis.cleanShare ?? "-"}->${allCur.cleanShare ?? "-"} (Δ${delta.cleanShare ?? "-"}), fixAfterMergeRate ${prevKpis.fixAfterMergeRate ?? "-"}->${allCur.fixAfterMergeRate ?? "-"}.`);
    }
  }

  const au = u.autonomy;
  if (au?.bySquad?.length) {
    out.push("Autonomy by squad (squad | merged | ownerTouches | units/touch | longestUnassistedStreak | stalls | medianUnblockMs | costPerUnit):");
    out.push(AUTONOMY_UNITS_PER_TOUCH_NOTE);
    for (const r of au.bySquad.slice(0, 12)) out.push(`- ${r.squad} | ${formatMergedCount(r)} | ${r.ownerTouches} | ${r.unitsPerOwnerTouch ?? "-"} | ${r.longestUnassistedStreak} | ${r.stalls} | ${r.medianUnblockMs ?? "-"} | ${r.costPerUnit === null ? "-" : round2(r.costPerUnit)}`);
    out.push(`Autonomy scope${u.squad ? ` (${u.squad})` : " (all)"}: touches ${au.ownerTouches.total} (needs-you ${au.ownerTouches.needsYou}, you ${au.ownerTouches.you}, xsquad ${au.ownerTouches.xsquadInput}), streak ${au.unassistedStreak.current}/${au.unassistedStreak.longest}, units/handoff ${au.planAutonomy.unitsPerHandoff ?? "-"}.`);
  }
  out.push(loadUsageReviewPrompt({ promptPath, runtimeRoot, envRoot, warn }));
  return { prompt: out.join("\n"), reviewerInputs };
}

/** One-shot CLI run, stdout captured, killTree timeout (default 60s; runUsageReview passes runner.usageReview.timeoutMs).
 * The prompt never rides argv (Windows caps a command line near 32k chars -> spawn ENAMETOOLONG on a 33k usage-review prompt).
 * Default: the prompt is written to the child's stdin (`claude -p` reads it). promptFile mode (`agy -p` requires an argument and
 * ignores stdin): the prompt is written to prompt.md in a private temp dir, the child runs with that dir as cwd and a short argv
 * instruction to read it; the dir is removed when the run finishes. */
export function oneShotReviewRun(cmd, args, { promptFile = false } = {}) {
  return ({ prompt, spawnImpl, timeoutMs = 60_000, captureFailureOutput = false }) =>
    new Promise((resolve) => {
      if (!spawnImpl && underTestRunner()) return resolve({ ok: false, error: `refusing to spawn the real ${cmd} under a test runner`, ms: 0 });
      const started = Date.now();
      let dir = null;
      // Windows: the killed child can still hold its cwd (EPERM/EBUSY) -> keep dir and retry on the child's exit/close.
      const cleanup = () => { if (dir) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); dir = null; } catch { /* retried on exit/close */ } } };
      let child;
      try {
        let childArgs = args;
        let cwd;
        if (promptFile) {
          dir = mkdtempSync(join(tmpdir(), "vs-review-"));
          writeFileSync(join(dir, "prompt.md"), String(prompt ?? ""));
          childArgs = [...args, "Read the file prompt.md in the current directory and follow its instructions exactly. Output only your answer."];
          cwd = dir;
        }
        child = spawnNoShell(cmd, childArgs, { env: process.env, ...(cwd ? { cwd } : {}), ...(spawnImpl ? { resolved: { file: cmd, args: [] } } : {}) }, spawnImpl);
      } catch (e) {
        cleanup();
        return resolve({ ok: false, error: String(e?.message ?? e), ms: Date.now() - started });
      }
      let out = "";
      let err = "";
      let done = false;
      const finish = (r) => { if (done) return; done = true; clearTimeout(timer); cleanup(); resolve({ ...r, ms: Date.now() - started }); };
      const timer = setTimeout(() => { killTree(child); finish({ ok: false, timedOut: true, error: `timed out after ${timeoutMs}ms` }); }, timeoutMs);
      timer.unref?.();
      child.stdout?.on("data", (d) => { out += d; });
      child.stderr?.on("data", (d) => { err = (err + d).slice(-2000); }); // bounded tail: an unread stderr pipe can stall the child
      child.on("error", (e) => finish({ ok: false, error: String(e?.message ?? e) }));
      child.on(captureFailureOutput ? "close" : "exit", (code) => finish(code === 0
        ? { ok: true, text: out.trim() }
        : { ok: false, error: err || `exit ${code}`, ...(captureFailureOutput && { text: out.trim() }) }));
      child.on("exit", cleanup);
      child.on("close", cleanup);
      if (child.stdin) {
        child.stdin.on?.("error", (e) => finish({ ok: false, error: `stdin: ${String(e?.message ?? e)}` })); // EPIPE: child exited before reading
        try { child.stdin.end(promptFile ? undefined : String(prompt ?? "")); } catch (e) { finish({ ok: false, error: `stdin: ${String(e?.message ?? e)}` }); }
      }
    });
}
const usageReviewRunners = Object.values(REGISTRY_PROVIDERS).flatMap(({ cli, usageReview }) => {
  if (!usageReview) return [];
  const { recordKey, overrideOption, args, modelKey } = usageReview;
  const run = oneShotReviewRun(cli, modelKey ? [...args, modelIdByKey(modelKey)] : args, usageReview);
  return [{ recordKey, overrideOption, run }];
});

// ---------------------------------------------------------------- usa-15 / usa-19: auto-route review bullets to perfection inbox

const REVIEW_BULLET_LEAD_RE = /^(?:[-*•+]\s+|\d+[.)]\s+)+/;
const REVIEW_GRADE_RE = /^grade\b|previous review|no prior review/i;
// idea-320: the prompt asks for `[target] change -> where -> expected effect -> evidence`. `[engine-bug]` routes to the
// @bug lane (`bug-chaser`); every other target (or no tag) routes to perfection (Workflows).
const REVIEW_TARGET_RE = /^[\s`*]*\[([a-z][a-z-]*)\]\s*/i; // reviewers often wrap the whole bullet in backticks
/** Lane a review bullet routes to based on its `[target]` tag. */
function reviewBulletLane(bullet) {
  const m = String(bullet ?? "").match(REVIEW_TARGET_RE);
  return m && String(m[1]).toLowerCase() === "engine-bug" ? "bug-chaser" : "perfection";
}

/** A bare section label (e.g. "Profile/Provider routing", "Loops/Tool friction:", "Handoffs/Review rounds:"). */
function isReviewHeading(line) {
  if (/^(?:profile\/provider\s*routing|loops?\/tool\s*friction|handoffs?\/review\s*rounds?|review\s*rounds?|routing|loops?|handoffs?|tool\s*friction|friction)\s*$/i.test(line)) return true;
  if (/[:：]\s*$/.test(line)) {
    const words = line.replace(/[:：]\s*$/, "").trim().split(/\s+/).filter(Boolean);
    if (words.length <= 5) return true;
  }
  return false;
}

/**
 * Split a review response into actionable bullets: strip leading `-`, `*`, `•`, `+` and `1.` markers, drop empty lines
 * and bare section headings, and skip the closed-loop KPI self-grade line (a `/^grade\b|previous review|no prior review/i`
 * match, or the first line of a multi-line reply). Each bullet is capped at `maxLen` (default 2000: enough to keep the
 * evidence, but bounded so a runaway bullet cannot make a huge card body; the card title is shortened separately by
 * `buildConciseTitle`). The list is capped at `max`.
 */
export function parseReviewBullets(text, { max = 5, maxLen = 2000 } = {}) {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (REVIEW_GRADE_RE.test(raw)) continue;
    if (i === 0 && lines.length > 1) continue; // first line is the self-grade line
    const line = raw.replace(REVIEW_BULLET_LEAD_RE, "").trim();
    if (!line) continue;
    if (isReviewHeading(line)) continue;
    out.push(clip(line, maxLen));
    if (out.length >= max) break;
  }
  return out;
}

/** Near-duplicate within the bullet's own lane: distinct bugs sharing a couple of words are not merged. */
const isNearDuplicate = ({ shared, jaccard }) => shared >= 3 && jaccard >= 0.5;
/** idea-1884: the same finding reworded, matched across lanes. Tuned on the real re-filed Check-Haiku cards
 * (idea-1588/1844/1882: shared 7-19, Jaccard 0.28-0.73); the template words alone stay far below both. */
const isSameFinding = ({ shared, jaccard }) => shared >= 7 && jaccard >= 0.27;
/** A line recordReviewRepeat appended to a card (a triage merge may have bulleted it). */
const REVIEW_RESEEN_LINE_RE = /^(?:- )?\+ re-seen by usage review \d{4}-\d\d-\d\d \([^)]*\): /;
/** A handed-off card stops blocking a refile after this long: the bug has come back. */
const REVIEW_HANDED_OFF_BLOCK_MS = 14 * 24 * 60 * 60 * 1000;
/** Max `+ re-seen` lines kept on one card; past it only the summaryNote count moves. */
const REVIEW_RESEEN_MAX_LINES = 5;
const handedOffSince = (c) => c.handedOffAt || c.updatedAt || c.deliveredAt;
/** A missing/invalid hand-off timestamp counts as expired, so it never blocks a refile forever. */
const handedOffExpired = (c, nowMs) => {
  const ts = Date.parse(handedOffSince(c));
  return !Number.isFinite(ts) || nowMs - ts >= REVIEW_HANDED_OFF_BLOCK_MS;
};
/**
 * A card's whole text plus each of its lines, so a merged multi-bullet card does not dilute the overlap. Appended
 * re-seen / reopen lines are left out, so a card never drifts toward the findings folded into it.
 */
const cardTexts = (c) => {
  const lines = String(c.text || "").split("\n").filter((l) => !REVIEW_RESEEN_LINE_RE.test(l) && !REOPEN_LINE_RE.test(l));
  return [`${c.title || ""} ${lines.join(" ")}`.trim(), ...lines].filter(Boolean);
};
const matchesAny = (bullet, texts, rule) => texts.some((t) => rule(significantTokenOverlap(bullet, t)));

/**
 * The existing card a bullet repeats, or null. Any non-archived, non-rejected card of the Squad (any lane: parked,
 * accepted, bounced, recently handed off) matches on isSameFinding; open cards in the target lane also on
 * isNearDuplicate. Alpha-tester cards never match: their text is shown back to the tester.
 */
function findReviewMatch(bullet, targetLane, cards, nowMs) {
  const live = cards.filter((c) => c && c.status !== "archived" && c.status !== "rejected" && !c.testerDeviceId
    && !(c.status === "handed-off" && handedOffExpired(c, nowMs))
    && String(c.teamId || "vibesquad").toLowerCase() === "vibesquad");
  const inTarget = (c) => {
    const lane = String(c.laneId || "").toLowerCase();
    return targetLane === "bug-chaser" ? isBugLaneId(lane) : lane === targetLane;
  };
  return live.find((c) => isOpenCard(c) && inTarget(c) && matchesAny(bullet, cardTexts(c), isNearDuplicate))
    ?? live.find((c) => matchesAny(bullet, cardTexts(c), isSameFinding))
    ?? null;
}

export const REVIEW_RESEEN_RE = /\n?re-seen by usage review x(\d+), last [^\n]*/;

/**
 * Keep the repeated bullet's wording on the matched card (text, so the owning lane sees it), count the sighting and
 * emit the `usage-review-dedupe` metric (best-effort). A sighting is one per card per UTC day, whatever the source: a same-day rerun adds
 * nothing. A held card (status "parked" with parkedAt) without a future parkUntil re-seen on a later UTC day than it
 * was parked is reopened atomically under the inbox lock (parkedAt cleared, one plain reason line appended); same-day
 * repeats and cards with a future parkUntil stay held (still counting the sighting), and rejected/archived/handed-off
 * cards never reopen. `sameRun` = this run already filed or counted the card, so only a differently worded bullet is
 * appended.
 */
async function recordReviewRepeat(card, { bullet, source, dir, nowMs, sameRun }) {
  try {
    const date = new Date(nowMs).toISOString().slice(0, 10);
    const nowIso = new Date(nowMs).toISOString();
    const clipped = clip(bullet);
    let found = false;
    let reopened = false;
    let skippedClosed = false;
    await updateInboxCards(dir, (cards) => {
      const current = cards.find((c) => c.id === card.id);
      if (!current) return;
      if (current.status === "archived" || current.status === "rejected") {
        skippedClosed = true;
        return;
      }
      found = true;
      const text = String(current.text || "");
      const note = String(current.summaryNote || "");
      const lines = text.split("\n");
      const known = lines.filter((l) => !REOPEN_LINE_RE.test(l)).map((l) => l.replace(REVIEW_RESEEN_LINE_RE, ""));
      // One sighting per card per UTC day, whatever the source: the day lives in summaryNote, not in a text line.
      const sighted = !sameRun && (note.includes(`last ${date} (`) || text.includes(`re-seen by usage review ${date} (`)
        || (String(current.source || "").startsWith("usage-review:") && String(current.createdAt).slice(0, 10) === date));
      let changed = false;
      if (!sighted) {
        const novel = !matchesAny(bullet, known, isNearDuplicate);
        if (novel && lines.filter((l) => REVIEW_RESEEN_LINE_RE.test(l)).length < REVIEW_RESEEN_MAX_LINES) {
          current.text = `${current.text ?? ""}\n+ re-seen by usage review ${date} (${source}): ${clipped}`;
          changed = true;
        }
        if (!sameRun) {
          const count = Number(note.match(REVIEW_RESEEN_RE)?.[1] ?? 0) + 1;
          const line = `re-seen by usage review x${count}, last ${date} (${source})`;
          const kept = note.replace(REVIEW_RESEEN_RE, "").trim();
          current.summaryNote = kept ? `${kept}\n${line}` : line;
          changed = true;
        }
      }
      const parkedMs = parkedByTriage(current) ? Date.parse(current.parkedAt) : NaN;
      const untilMs = parkUntilMs(current.parkUntil);
      const holdUntilFuture = Number.isFinite(untilMs) && untilMs > nowMs;
      if (!holdUntilFuture && Number.isFinite(parkedMs) && date > new Date(parkedMs).toISOString().slice(0, 10)) {
        if (reopenParkedCard(current, { date, reason: `seen again by usage review (${source}).` })) {
          reopened = true;
          changed = true;
        }
      }
      if (changed) {
        // This write bumps updatedAt: pin the hand-off time first so the 14-day window does not restart.
        if (current.status === "handed-off" && !current.handedOffAt) {
          current.handedOffAt = handedOffSince(current);
        }
        current.updatedAt = nowIso;
      }
    });
    if (!found || skippedClosed) return;
    const metric = `usage-review-dedupe: matched=${card.id} lane=${card.laneId}${reopened ? " reopened=1" : ""}`;
    console.log(metric);
    if (resolve(dir) === resolve(vibesquadHome())) {
      const { appendVsLogEntry } = await import("./brainstorm.mjs");
      appendVsLogEntry({ teamId: "vibesquad", laneId: "perfection", agent: "vibesquad-server", type: "metric", text: metric });
    }
  } catch (e) {
    console.error(`usage-review: failed to record a repeat on ${card.id}: ${e?.message ?? e}`);
  }
}

/** True when an inbox card is open (status "parked" or "accepted", or legacy unset status). */
const isOpenCard = (c) => Boolean(c) && (!c.status || c.status === "parked" || c.status === "accepted");
/** True when a lane id is one of the bug lane fallbacks (bug-runner, bug-chaser). */
const isBugLaneId = (laneId) => BUG_LANE_FALLBACK_IDS.includes(String(laneId || "").toLowerCase());

/**
 * Best-effort: parse the review's actionable bullets and enqueue them into the target lane's inbox. A bullet that repeats
 * an existing card (findReviewMatch), including one filed earlier in this run, is recorded on that card instead.
 * Returns { sentCardIds, inboxError } (never throws).
 */
async function routeReviewToInbox(results, dir, nowMs) {
  const sent = [];
  const errors = [];
  if (!dir || isForbiddenRealHome(dir)) return { sentCardIds: sent, inboxError: null };
  const thisRun = new Set(); // card ids filed or counted by this run: both models reporting a finding is one sighting
  let existingCards;
  const process = async (result, source) => {
    if (!result?.ok || typeof result.text !== "string") return;
    for (const bullet of parseReviewBullets(result.text)) {
      if (existingCards === undefined) {
        try {
          existingCards = readInboxCards(dir);
        } catch (e) {
          const msg = `failed to read inbox.json; skipping inbox routing: ${e?.message ?? e}`;
          console.error(`usage-review: ${msg}`);
          errors.push(msg);
          return;
        }
      }
      const laneId = reviewBulletLane(bullet);
      const match = findReviewMatch(bullet, laneId, existingCards, nowMs);
      if (match) {
        await recordReviewRepeat(match, { bullet, source, dir, nowMs, sameRun: thisRun.has(match.id) });
        thisRun.add(match.id);
        continue;
      }
      try {
        const res = await addInboxCardsAsync({ ideas: [bullet], laneId, teamId: "vibesquad", source, baseHome: dir });
        const added = res.added ?? [];
        for (const c of added) {
          sent.push(c.id);
          thisRun.add(c.id);
          existingCards.push(c);
        }
      } catch (e) {
        const msg = `failed to route ${source} bullets to ${laneId} inbox: ${e?.message ?? e}`;
        console.error(`usage-review: ${msg}`);
        errors.push(msg);
      }
    }
  };
  for (const [name, result] of results) {
    await process(result, `usage-review:${name}`);
    if (errors.length && existingCards === undefined) break;
  }
  return { sentCardIds: sent, inboxError: errors.length ? errors.join("; ") : null };
}

/**
 * Run the registered usage reviewers in parallel. `runOpus`/`runGemini` default to the real CLIs and refuse
 * under a test runner; inject fakes in tests. One provider failing never loses the other. Appends one record to
 * usage-reviews.jsonl. A second call while one is running returns the in-flight promise (never a second spawn).
 */
export function runUsageReview({ home, trigger = "manual", usage, promptPath, now = Date.now, ...options } = {}) {
  if (usageReviewInFlight) return usageReviewInFlight;
  usageReviewInFlight = (async () => {
    try {
      const { interval, timeoutMs } = loadRunnerSettings(home).usageReview;
      const last = latestUsageReview(home);
      const sinceMs = last ? toMs(last.at) : null;
      const { prompt, reviewerInputs } = buildUsageReviewInput(usage, { home, sinceMs, previousReview: last, promptPath });
      // idea-319 fix1: retry a provider call once, only on an explicit `timedOut` flag from the killTree timer (never by
      // matching error text), and give the retry half the original budget so the two attempts total <= 1.5x timeoutMs.
      const withTimeoutRetry = (run) => async ({ prompt, timeoutMs }) => {
        const attempt = (budgetMs) => run({ prompt, timeoutMs: budgetMs }).catch((e) => ({ ok: false, error: String(e?.message ?? e), ms: 0 }));
        const first = await attempt(timeoutMs);
        if (first.ok || first.timedOut !== true) return first;
        return attempt(Math.floor(timeoutMs / 2));
      };
      const results = await Promise.all(usageReviewRunners.map(async ({ recordKey, overrideOption, run }) => [
        recordKey,
        await withTimeoutRetry(options[overrideOption] ?? run)({ prompt, timeoutMs }),
      ]));
      for (const [name, r] of results) {
        console.log(`usage-review: ${name} ${r?.ok ? "ok" : "failed"} ms=${r?.ms ?? 0} timeoutMs=${timeoutMs} promptChars=${prompt.length}${r?.ok ? "" : ` error=${String(r?.error ?? "").slice(0, 120)}`}`);
      }
      const dir = home || vibesquadHome();
      let sentCardIds = [];
      let inboxError = null;
      try {
        ({ sentCardIds, inboxError } = await routeReviewToInbox(results, dir, now()));
      } catch (e) {
        inboxError = `failed to route review to inbox: ${e?.message ?? e}`;
        console.error(`usage-review: ${inboxError}`);
      }
      const record = {
        at: new Date(now()).toISOString(),
        trigger,
        interval,
        turnsAtRun: usage?.totals?.turns ?? 0,
        kpis: usageKpis(usage),
        kpisSinceLast: usageKpisSince(usage, last?.at),
        window: { since: sinceMs === null ? null : new Date(sinceMs).toISOString(), until: new Date(now()).toISOString() },
        reviewerInputs,
        ...Object.fromEntries(results),
        sentCardIds,
        ...(inboxError ? { inboxError } : {}),
      };
      try {
        if (!isForbiddenRealHome(dir)) {
          mkdirSync(join(dir, "runner"), { recursive: true });
          appendFileSync(usageReviewsPath(dir), JSON.stringify(record) + "\n");
        }
      } catch (e) {
        console.error(`usage-review: failed to write review record: ${e?.message ?? e}`);
      }
      return record;
    } finally {
      usageReviewInFlight = null;
    }
  })();
  return usageReviewInFlight;
}

/** UI-facing review state (no run is triggered). `usage` (optional) supplies turns for waitingForTurns/nextAt. */
function usageReviewState(home, usage, { now = Date.now } = {}) {
  const interval = loadRunnerSettings(home).usageReview.interval;
  const history = readUsageReviews(home);
  const last = history.length ? history[history.length - 1] : null;
  const ms = intervalMs(interval);
  const turns = usage?.totals?.turns;
  const lastAt = last ? toMs(last.at) : null;
  let nextAt = null;
  let waitingForTurns = false;
  if (ms !== null) {
    if (lastAt === null) {
      waitingForTurns = (turns ?? 0) <= 0; // first run needs at least one turn
    } else {
      nextAt = new Date(lastAt + ms).toISOString();
      waitingForTurns = now() >= lastAt + ms && (turns ?? 0) <= (last?.turnsAtRun ?? 0);
    }
  }
  return {
    interval,
    inFlight: Boolean(usageReviewInFlight),
    last,
    nextAt,
    waitingForTurns,
    history: history.slice(-5),
  };
}

/** Fire-and-forget scheduled check called from getUsage(); never throws into getUsage(). */
function maybeScheduleUsageReview(usage, home, opts = {}) {
  try {
    if (opts.suppressSchedule) return;
    const interval = loadRunnerSettings(home).usageReview.interval;
    if (interval === "off") return;
    const ms = intervalMs(interval);
    if (ms === null) return;
    if (usageReviewInFlight) return;
    if (underTestRunner() && !opts.runOpus && !opts.runGemini) return; // never a real spawn under test
    const last = latestUsageReview(home);
    const lastAt = last ? toMs(last.at) : null;
    const nowMs = opts.now ? opts.now() : Date.now();
    if (lastAt !== null && nowMs - lastAt < ms) return; // not due
    if (!(usage.totals.turns > (last?.turnsAtRun ?? 0))) return; // no new turns
    runUsageReview({ home, trigger: "scheduled", usage, runOpus: opts.runOpus, runGemini: opts.runGemini, now: opts.now }).catch((e) => {
      console.error(`usage-review: scheduled run failed: ${e?.message ?? e}`);
    });
  } catch (e) {
    console.error(`usage-review: schedule check failed: ${e?.message ?? e}`);
  }
}

/** usa-22: fold `boot-size` metrics (vs logs, deduped like readUsageLogSignals) into avg/p90 chars + estTok per role/provider/lane.
 * Entries without a breakdown (pre usa-22: `role chars`) count as total-only under provider "unknown". Never throws. */
const BOOT_PARTS = ["sys", "plugin", "artifact", "brief", "first", "firstPacket", "firstArtifact", "firstBrief", "firstPlan"];
const bootKv = (text) => Object.fromEntries([...String(text ?? "").matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));
export function foldBootSizes(entries) {
  const groups = new Map();
  for (const e of entries) {
    const kv = e.kv ?? bootKv(e.text); // readBootSizes passes the parse memoised on the cached log record
    const total = Number(kv.total ?? kv.chars);
    if (!Number.isFinite(total)) continue;
    const key = `${kv.role || "unknown"}|${kv.provider || "unknown"}|${kv.lane || e.lane || "-"}`;
    const g = getOrSet(groups, key, () => ({ role: kv.role || "unknown", provider: kv.provider || "unknown", lane: kv.lane || e.lane || "-", totals: [], toks: [], parts: Object.fromEntries(BOOT_PARTS.map((p) => [p, 0])) }));
    g.totals.push(total);
    g.toks.push(Number.isFinite(Number(kv.estTok)) ? Number(kv.estTok) : Math.ceil(total / 4));
    for (const p of BOOT_PARTS) if (Number.isFinite(Number(kv[p]))) g.parts[p] += Number(kv[p]);
  }
  const avg = (a) => Math.round(a.reduce((s, x) => s + x, 0) / a.length);
  const p90 = (a) => { const v = [...a].sort((x, y) => x - y); return v[Math.min(v.length - 1, Math.ceil(v.length * 0.9) - 1)]; };
  return [...groups.values()].map((g) => ({
    role: g.role, provider: g.provider, lane: g.lane, count: g.totals.length,
    avgChars: avg(g.totals), p90Chars: p90(g.totals), avgEstTok: avg(g.toks), p90EstTok: p90(g.toks),
    avgParts: Object.fromEntries(BOOT_PARTS.map((p) => [p, Math.round(g.parts[p] / g.totals.length)])),
  })).sort((a, b) => b.avgChars - a.avgChars || a.role.localeCompare(b.role) || a.provider.localeCompare(b.provider) || a.lane.localeCompare(b.lane));
}

export function readBootSizes(home, range = {}) { return drainSync(bootSizesSteps(home, range)); }
function* bootSizesSteps(home, { since, until } = {}) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return [];
  const files = [];
  try { const logs = join(dir, "logs"); if (existsSync(logs)) for (const n of readdirSync(logs)) if (n.endsWith(".jsonl")) files.push(join(logs, n)); } catch { /* none */ }
  try { const teams = join(dir, "teams"); if (existsSync(teams)) for (const t of readdirSync(teams)) { const p = join(teams, t, "log.jsonl"); if (existsSync(p)) files.push(p); } } catch { /* none */ }
  const seen = new Set();
  const hits = [];
  let n = 0;
  for (const file of files) {
    for (const e of logLines(file)) {
      if (++n % USAGE_STEP_EVERY === 0) yield;
      if (e.type !== "metric" || typeof e.text !== "string" || !e.text.startsWith("boot-size ")) continue;
      const t = e.t;
      if (t === null) continue;
      const day = new Date(t).toISOString().slice(0, 10);
      if ((since && day < since) || (until && day > until)) continue;
      const key = `${e.lane ?? ""}|${t}|${e.text.slice(0, 60)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ lane: typeof e.lane === "string" ? e.lane : "", text: e.text, kv: (e.kv ??= bootKv(e.text)) });
    }
  }
  return foldBootSizes(hits);
}

// heap-stall-1114: GET /usage ran getUsage() synchronously on the server's event loop: ~3 s per request warm, ~19 s for the first
// one after a restart (it folds all ~4k agent logs, ~370 MB), and clients asked every few seconds, so the server sat blocked
// (3-4 s loop drifts, 15 s at boot) and the owner's app dropped. The HTTP path now refreshes the per-file caches in slices (stats
// on the threadpool, folds yield every USAGE_SLICE_MS), then runs the aggregate on warm caches; concurrent identical requests
// share one computation.
const USAGE_SLICE_MS = 10;
const USAGE_STAT_BATCH = 64;
const USAGE_STEP_EVERY = 500;
const LOG_WARM_SLICE_BYTES = 512 * 1024; // records/agent logs between yield points inside a step loop
const usageInflight = new Map(); // request key -> Promise<usage>
const yieldLoop = () => new Promise((r) => setImmediate(r));

/** The vs-log files the usage readers fold (teams/<t>/log.jsonl and logs/*.jsonl). */
function vsLogFiles(dir) {
  const files = [];
  try { const teams = join(dir, "teams"); if (existsSync(teams)) for (const t of readdirSync(teams)) { const p = join(teams, t, "log.jsonl"); if (existsSync(p)) files.push(p); } } catch { /* none */ }
  try { const logs = join(dir, "logs"); if (existsSync(logs)) for (const n of readdirSync(logs)) if (n.endsWith(".jsonl")) files.push(join(logs, n)); } catch { /* none */ }
  return files;
}

/** usa-42: the agents-archive listing for a home (sync: getUsage). `folded` = a pass already folded every listed file. */
function archiveListingSync(homeDir) {
  const dir = join(homeDir, "runner", "agents-archive");
  let s;
  try { s = statSync(dir); } catch { archiveIndex.delete(homeDir); return { dir, names: [], folded: true }; }
  const c = archiveIndex.get(homeDir);
  if (c && c.mtimeMs === s.mtimeMs) return { dir, ...c, entry: c };
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".jsonl")); } catch { /* raced away */ }
  return { dir, ...newArchiveEntry(homeDir, s.mtimeMs, names) };
}
/** Async twin of archiveListingSync for the warm path (stat + readdir on the threadpool). */
async function archiveListingAsync(homeDir, strict) {
  const dir = join(homeDir, "runner", "agents-archive");
  let s;
  try { s = await statAsync(dir); } catch (err) {
    if (strict && err.code !== "ENOENT") throw err;
    archiveIndex.delete(homeDir);
    return { dir, names: [], folded: true };
  }
  const c = archiveIndex.get(homeDir);
  if (!strict && c && c.mtimeMs === s.mtimeMs) return { dir, ...c, entry: c };
  let names = [];
  try { names = (await readdirAsync(dir)).filter((n) => n.endsWith(".jsonl")); } catch (err) { if (strict) throw err; }
  // A guest can start in the same directory clock tick as the last listing.
  if (c && c.mtimeMs === s.mtimeMs && names.length === c.names.length && names.every((n, i) => n === c.names[i]))
    return { dir, ...c, entry: c };
  return { dir, ...newArchiveEntry(homeDir, s.mtimeMs, names) };
}
function newArchiveEntry(homeDir, mtimeMs, names) {
  archiveScans += 1;
  const entry = { mtimeMs, names, folded: false };
  archiveIndex.set(homeDir, entry);
  return { ...entry, entry };
}
/** Agent logs to fold: live runner/agents first, then archived ids not present live. -> [{ n, file, archived }] + the listing. */
function agentLogSources(dir, liveNames, arch) {
  const out = liveNames.map((n) => ({ n, file: join(dir, n), archived: false }));
  if (arch.names.length) {
    const live = new Set(liveNames);
    for (const n of arch.names) if (!live.has(n)) out.push({ n, file: join(arch.dir, n), archived: true });
  }
  return out;
}

/** Brings usageFiles (agent logs) and logLineFiles (vs logs) up to date without holding the loop; returns the agent files folded (path -> entry).
 * A budget check may run beside a warm-up: each file is folded in one synchronous step, so whichever gets there first reads it
 * and the other only stats it. No log is read twice.
 * An aborted `signal` ends the read early and leaves the archive listing not folded, so the next request finishes it. */
async function warmUsageCaches(home, { forBudget = false, retryMove = true, signal } = {}) {
  const homeDir = home || vibesquadHome();
  const warmed = new Map();
  if (isForbiddenRealHome(homeDir)) return warmed;
  const dir = join(homeDir, "runner", "agents");
  let names = [];
  try { names = (await readdirAsync(dir)).filter((n) => n.endsWith(".jsonl")); } catch (err) {
    if (forBudget && err.code !== "ENOENT") throw err;
  }
  const arch = await archiveListingAsync(homeDir, forBudget);
  const sources = agentLogSources(dir, names, arch);
  // A folded archive listing needs no stats: its files are immutable and already in usageFiles (a missing one is refolded by usageSteps).
  let toStat = sources;
  if (arch.folded) {
    toStat = [];
    for (const x of sources) { const st = x.archived ? usageFiles.get(x.file) : null; if (st && !st.pendingMeter) warmed.set(x.file, st); else toStat.push(x); }
  }
  if (!arch.folded && arch.names.length) archiveFolds += 1;
  for (let i = 0; i < toStat.length; i += USAGE_STAT_BATCH) {
    if (signal?.aborted) return warmed;
    const files = toStat.slice(i, i + USAGE_STAT_BATCH).map((x) => x.file);
    const stats = await Promise.all(files.map((f) => statAsync(f).catch(() => null)));
    let sliceStart = performance.now();
    for (let k = 0; k < files.length; k++) {
      if (signal?.aborted) return warmed;
      const s = stats[k];
      if (!s) continue;
      const cur = usageFiles.get(files[k]);
      // A concurrent warm already folded a newer state: an older stat must not read as a truncation (refreshFile would refold from 0).
      if (cur && s.mtimeMs < cur.mtimeMs) { warmed.set(files[k], cur); continue; }
      try { warmed.set(files[k], refreshFile(files[k], s)); } catch { /* unreadable now: getUsage retries it */ }
      if (performance.now() - sliceStart > USAGE_SLICE_MS) { await yieldLoop(); sliceStart = performance.now(); }
    }
  }
  if (arch.entry && !arch.folded && archiveIndex.get(homeDir) === arch.entry) arch.entry.folded = true;
  if (forBudget) {
    if (warmed.size !== sources.length) {
      // A live log can move to the archive between readdir and stat/read.
      // Relist both sides once, including on coarse directory mtimes. Never
      // silently drop a vanished log or accept a still-incomplete second pass.
      if (!retryMove) throw new Error("Incomplete runner usage");
      archiveIndex.delete(homeDir);
      const retry = await warmUsageCaches(homeDir, { forBudget, retryMove: false });
      const found = new Set([...retry.keys()].map(file => basename(file)));
      if (sources.some(x => !found.has(x.n))) throw new Error("Missing runner usage");
      return retry;
    }
    return warmed;
  }
  const logFiles = vsLogFiles(homeDir);
  const liveLogs = new Set(logFiles);
  const homePrefix = homeDir + sep;
  for (const k of [...logLineFiles.keys()]) if (k.startsWith(homePrefix) && !liveLogs.has(k)) logLineFiles.delete(k); // log removed: forget it (as usageFiles does)
  for (const file of logFiles) { while (!signal?.aborted && !logLinesStep(file, LOG_WARM_SLICE_BYTES)) await yieldLoop(); if (signal?.aborted) return warmed; await yieldLoop(); } // 6 MB cold = ~200 ms in one go
  return warmed;
}

// Preserve known spend. A reconciliation covers specific unknown turns plus
// the corresponding per-day counts that survive pruning in the UTC ledger.
const adjustmentsPath = home => join(home, "runner", "pool-reconciliations.json");

async function poolTotals(home, pool, now, session) {
  const today = dayOf(now);
  const month = today.slice(0, 7);
  const inMonth = day => day >= month + "-01" && day <= today;
  const totals = new Map(), counts = new Map(), unknown = [];
  const matches = b => inMonth(b.day) && spawnFamily(b.provider, b.model) === pool;
  let baseline = 0;
  function add(day, row, ledger = false) {
    const count = row.unpricedTurns ?? 0;
    if (!Number.isFinite(row.costUsd) || row.costUsd < 0 || !Number.isSafeInteger(count) || count < 0)
      throw new Error("Invalid pool usage");
    // A closed day may be present in both sources. Keep the larger total.
    const combine = ledger ? Math.max : (a, b) => a + b;
    totals.set(day, combine(totals.get(day) ?? 0, row.costUsd));
    counts.set(day, combine(counts.get(day) ?? 0, count));
  }
  for (const [file, folded] of await warmUsageCaches(home, { forBudget: true })) {
    const st = usageFiles.get(file) ?? folded; // a rollup beside this check may just have dropped a file newer than its listing
    if (session?.id && session.sessionId && basename(file) === session.id + ".jsonl" && session.sessionId === st.meterSession)
      baseline = st.prevCost;
    for (const b of st.buckets.values()) if ((b.costUsd !== 0 || b.unpricedTurns) && matches(b)) add(b.day, b);
    for (const [key, b] of st.unknownMeters ?? []) {
      if (matches(b)) unknown.push(JSON.stringify([basename(file), b.day, key]));
    }
  }
  for (const row of readUsageLedger(home, { strict: true })) {
    if (row.kind === "day" && inMonth(row.day) && row.byPool?.[pool]) add(row.day, row.byPool[pool], true);
  }
  const known = [...totals.values()].reduce((sum, usd) => sum + usd, 0);
  return { month, known, baseline, unknown, counts };
}

function adjustedSpend(records, pool, { month, known, unknown, counts }) {
  if (!Array.isArray(records)) throw new Error("Invalid pool reconciliations");
  const covered = new Set(), days = new Map();
  let spent = known;
  for (const r of records) {
    if (r.pool !== pool || r.month !== month) continue;
    if (!Number.isFinite(r.usd) || r.usd < 0) throw new Error("Invalid pool reconciliation");
    spent += r.usd;
    for (const id of r.unknown) covered.add(id);
    for (const [day, count] of r.counts) days.set(day, Math.max(days.get(day) ?? 0, count));
  }
  const pending = unknown.filter(id => !covered.has(id));
  const increases = [...counts].filter(([day, n]) => n > (days.get(day) ?? 0));
  return { spent, unresolved: pending.length > 0 || increases.length > 0, pending, increases };
}

export async function poolSpendSnapshot(home, pool, now, session) {
  const totals = await poolTotals(home, pool, now, session);
  let records = [];
  try { records = JSON.parse(readFileSync(adjustmentsPath(home), "utf8")); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
  const { spent, unresolved } = adjustedSpend(records, pool, totals);
  if (unresolved) throw Object.assign(new Error("Unpriced pool usage"), { code: "UNPRICED_TURN", spent });
  return { spent, baseline: totals.baseline };
}

export async function monthlyPoolSpend(home, pool, now = Date.now()) {
  return (await poolSpendSnapshot(home, pool, now)).spent;
}

export async function reconcilePoolSpend(body, home = vibesquadHome(), now = Date.now()) {
  const { pool, usd } = body ?? {};
  if (typeof pool !== "string" || !ROUTE_POOLS[pool]?.budgetRequired || !Number.isFinite(usd) || usd < 0)
    throw Object.assign(new Error("Expected a metered pool and non-negative additional USD"), { status: 400 });
  const totals = await poolTotals(home, pool, now);
  let result;
  await updateJsonFile(adjustmentsPath(home), records => {
    const { spent, unresolved, pending, increases } = adjustedSpend(records, pool, totals);
    if (!unresolved) throw Object.assign(new Error("No unknown spend to reconcile"), { status: 409 });
    const { month } = totals;
    records.push({ pool, month, usd, at: new Date(now).toISOString(), unknown: pending, counts: increases });
    result = { pool, month, usd, spentUsd: spent + usd };
  }, { fallback: [] });
  return result;
}

/** Drives a usage step generator to completion in one go (the synchronous getUsage() contract). */
function drainSync(it) {
  for (;;) { const r = it.next(); if (r.done) return r.value; }
}
/** Drives a usage step generator, yielding the event loop once a slice has run USAGE_SLICE_MS. */
async function drainSliced(it) {
  let sliceStart = performance.now();
  let value;
  for (;;) {
    const r = it.next(value);
    if (r.done) return r.value;
    value = r.value === undefined ? undefined : await r.value;
    if (performance.now() - sliceStart > USAGE_SLICE_MS) { await yieldLoop(); sliceStart = performance.now(); }
  }
}

// Results per request key are reused for USAGE_RESULT_TTL_MS (a reconnect burst asks for the same rollup several times); the
// usageReview block is re-read on a hit. Bypassed when git is injected (tests) or cacheMs: 0; clearUsageCache() drops it.
const USAGE_RESULT_TTL_MS = 5_000;
const usageResults = new Map(); // request key -> { at, value }
let usageQueue = Promise.resolve(); // one computation at a time: the sliced steps share the module caches

/** The read phase of a rollup: folds the logs and refreshes git history into the module caches. Only reads; returns the folded files. */
async function warmUsageInputs({ home, now, git, signal } = {}) {
  // git runs in its own processes, one at a time: beside the log read it adds almost nothing to the wait (17 s after it, 12-24).
  const gitWarm = async () => {
    if (git || signal?.aborted) return; // an injected git (tests) keeps the sync single-repo path
    await warmPooledMergedUnits(home, now, { signal });
    if (!signal?.aborted) await warmRouteChangedAt(now);
  };
  // Both settle before the queue moves on, also when one fails: nothing keeps reading behind the next rollup.
  const [logs, history] = await Promise.allSettled([warmUsageCaches(home, { signal }), gitWarm()]);
  for (const r of [logs, history]) if (r.status === "rejected") throw r.reason;
  return logs.value;
}

/** Runs only the read phase, in the same queue as getUsageAsync, so the next rollup starts from warm caches. It never adds
 * anything up: no ledger write, no usage review. A request that arrives meanwhile waits for this read instead of repeating it.
 * Aborting opts.signal ends the read at the next pause (it resolves); what was read so far stays cached. */
export function warmUsageOnce(opts = {}) {
  const p = usageQueue.then(async () => { if (!opts.signal?.aborted) await warmUsageInputs(opts); });
  usageQueue = p.catch(() => {});
  return p;
}

const USAGE_WARM_DELAY_MS = 5_000; // lets the server answer its first page loads before ~20 s of background reading
/** Boot: one background warmUsageOnce() after `delayMs`. A failure is logged and the first Usage open reads the logs itself.
 * stop() cancels the timer and ends a read in progress. */
export function startUsageWarm({ delayMs = USAGE_WARM_DELAY_MS, warm = warmUsageOnce, log = (m) => console.warn(m) } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(async () => {
    try { await warm({ signal: ac.signal }); } catch (err) { log(`usage warm-up failed: ${err?.message ?? err}`); }
  }, delayMs);
  timer.unref?.();
  return { stop: () => { clearTimeout(timer); ac.abort(); } };
}

/** getUsage() for request paths: warm caches off the loop, then the aggregate in slices. Same result as getUsage(opts). */
export function getUsageAsync(opts = {}) {
  const key = JSON.stringify([opts.home ?? null, opts.since ?? null, opts.until ?? null, opts.squad ?? null, clampLeadLongThreshold(opts.leadLongThreshold), !!opts.usageReview?.suppressSchedule, !!opts.forExport, !!opts.includeReviewVerdictEvidence]);
  const ttl = opts.git ? 0 : (opts.cacheMs ?? USAGE_RESULT_TTL_MS);
  const cached = usageResults.get(key);
  const clock = opts.now ?? Date.now;
  if (ttl > 0 && cached && clock() - cached.at < ttl) {
    return Promise.resolve({ ...cached.value, usageReview: usageReviewState(opts.home, cached.value, opts.usageReview ?? {}) });
  }
  const hit = usageInflight.get(key);
  if (hit) return hit;
  const p = usageQueue.then(async () => {
    const startedAt = clock(); // before the read: a day that ends while the logs are read is not archived from a partial fold
    const warmed = await warmUsageInputs(opts);
    const value = await drainSliced(usageSteps({ ...opts, now: () => startedAt, warmed, noSyncGit: true })); // idea-518: steps read the warmed cache only
    if (ttl > 0) usageResults.set(key, { at: clock(), value });
    return value;
  }).finally(() => usageInflight.delete(key));
  usageQueue = p.catch(() => {});
  usageInflight.set(key, p);
  return p;
}

export function getUsage(opts = {}) { return drainSync(usageSteps(opts)); }

/** Test seam only (heap-stall-1114 regression tests, test/usage-heap-stall.test.mjs): the internals the /usage speedups rewrote. */
export const usageTestHooks = {
  computeAutonomy: (entries, mergedUnits) => drainSync(autonomySteps(entries, mergedUnits)),
  attributeImplementer,
  resolveImplementer,
  indexWorkers,
  buildPlanScores,
  buildBurstCohorts,
  usageSteps,
  warmUsageCaches,
  agentV2,
  foldEvent,
};

// ---------------------------------------------------------------- usa-80: getUsage().providers[]
const PROVIDER_ROW_LIVE_MS = 24 * 3600_000; // a not-ended run counts as live only if its log moved in the last day (a crashed run never writes `exited`)
const PROVIDER_ROW_WINDOW_DAYS = 7;
const FAILOVER_WHYS = new Set(["failover", "soft", "all-capped"]);
const round4 = (n) => Math.round(n * 1e4) / 1e4;

/** Registry provider id for a run's / limit row's provider string (agy-claude pool rows read as their runner, antigravity-cli). */
function providerRowId(raw, ids) {
  const head = String(raw ?? "").trim().toLowerCase().split("/")[0];
  const fam = normalizeProviderFamily(head);
  if (ids.has(fam)) return fam;
  if (ids.has(head)) return head;
  return capKin(fam).find((k) => ids.has(k)) ?? null; // deepseek credits / caps join the opencode row (capKin)
}

/**
 * usa-93: billing sub-accounts of a registry row, keyed by the model's route prefix, never the model name: an
 * `opencode-go/claude-…` run is billed under OpenCode Go (its review family stays claude). Qwen / Llama follow the same
 * rule (whichever account served them). `pool` = the G1 cap / pool key (poolOfRun); a pool cap caps only its own sub-row.
 * `credit` = the prepaid credit provider shown on the sub-row; `limitProvider` = the limits.jsonl provider of its windows;
 * `rowCap` = the row's own cap key (opencode / deepseek) is this sub-account's cap.
 */
export const PROVIDER_SUB_ACCOUNTS = Object.freeze(Object.fromEntries(
  PROVIDER_IDS.filter(id => REGISTRY_PROVIDERS[id].subAccounts).map(id => [id, REGISTRY_PROVIDERS[id].subAccounts]),
));

/** The sub-account a run on registry row `rowId` is billed to (G1 poolOfRun first, then the model's route prefix), or null. */
export function subAccountOfRun(rowId, provider, model) {
  const subs = PROVIDER_SUB_ACCOUNTS[rowId];
  if (!subs) return null;
  const m = String(model ?? "").trim().toLowerCase();
  if (!m) return null;
  const pool = poolOfRun(normalizeProviderFamily(provider), m);
  return subs.find((s) => s.pool && s.pool === pool) ?? subs.find((s) => m.startsWith(s.prefix)) ?? null;
}

/** usa-93: the sub-account (of any row) whose limit windows are recorded under limits.jsonl provider `raw`. */
function subAccountOfLimit(raw) {
  const p = String(raw ?? "").trim().toLowerCase();
  for (const [rowId, subs] of Object.entries(PROVIDER_SUB_ACCOUNTS)) for (const s of subs) if (s.limitProvider && s.limitProvider === p) return { rowId, sub: s };
  return null;
}

/** Reviewer family word ("gemini-review", "claude-review", "dsp-review", "codex-review") -> provider id. */
function reviewerFamilyProvider(reviewerFamily, ids) {
  const fam = String(reviewerFamily ?? "").replace(/-review$/, "");
  if (!fam || fam === "no") return null;
  const direct = usageWorkflowDirectProvider(fam);
  if (direct && ids.has(direct)) return direct;
  return providerRowId(fam, ids);
}

/** A role key's default provider (its chain's first hop). Route labels carry no from-provider, so failover "out" is derived from it. */
const roleDefaultProvider = (role) => ROLE_PROVIDER_CHAINS[role]?.[0] ?? null;

/** The provider a failover/soft spawn skipped: a Claude run with family=claude walked past agy-claude (runs on the agy runner);
 * otherwise approximate the skipped pool from the current role and logged tier.
 * Older labels can lack one or both, so retain the generic chain fallback. `rungHeads` = one caller's memo: the ranking is
 * registry-only, so it is the same for every run with that role, tier and stakes. */
const failoverFromProvider = (a, rungHeads = new Map()) => {
  const head = MODEL_FAMILIES[a.family]?.workflow?.failoverHead
    ?? (a.routeTier ? getOrSet(rungHeads, `${a.routeRole}|${a.routeTier}|${a.stakes}`, () => defaultRankedRungs(a.routeRole, a.routeTier, a.stakes)[0]?.pool) : undefined)
    ?? TIER_PROVIDER_CHAINS[a.routeTier]?.[0] ?? roleDefaultProvider(a.routeRole);
  // Usage rows and self-hop checks use runner ids, even when the chain starts on a quota pool.
  return ROUTE_POOLS[head]?.runner ?? head;
};

const ROUTING_FAILOVER_LIMIT = 200;
const ROUTING_ALLCAPPED_LIMIT = 500; // every all-capped row in 7d is kept (rare, matters most); this is only a sanity bound

/**
 * usa-81: getUsage().routing health. Built from the already-folded agents + merged units (squad filter applies upstream).
 *   roleProvider7d: [{ role, provider, runs, costUsd, turns }] runs created in the last 7 days, role = vs.route role= (else the run role).
 *   failoverTotals: { total7d, byWhy: {failover, soft, all-capped}, byMove: [{ from, to, why, n }] } over every 7d spawn (not the list slice).
 *   shadowMismatch: { count7d, recent: [{ at, agentId, profile, shadow }] } legacy-name spawns with `shadow=` on vs.route (walk != resolveRoute replay), newest 5, 7d.
 *   reviewMatrix7d: reviewMatrix over units merged in the last 7 days.
 *   failovers: 7d spawns with why=failover|soft|all-capped, newest 200 plain failovers, newest 200 soft, and every all-capped row (cap 500): { at, agentId, lane, role, why, from, to, tier } (from null when unknown;
 *     all-capped ran on `to` though capped, from = to).
 *   reviewMatrix: { [writerFamily]: { [reviewerFamily]: units } } over reviewed merged units (each unit counted once; since/until windowed).
 */
const ROUTING_SHADOW_RECENT = 5;
function buildRoutingHealth({ agents, merged, now, since, until }) {
  const ids = new Set(poolIds([], "runners"));
  const idOf = (raw) => providerRowId(raw, ids) ?? (String(raw ?? "").trim().toLowerCase().split("/")[0] || "unknown");
  const weekAgo = now - PROVIDER_ROW_WINDOW_DAYS * 86400_000;
  const rp = new Map();
  const fo = [];
  const rungHeads = new Map();
  for (const a of agents) {
    if (a.createdAt === null || a.createdAt === undefined) continue;
    if (a.createdAt >= weekAgo) {
      const role = a.routeRole || a.role || "unknown";
      const provider = idOf(a.provider);
      const g = getOrSet(rp, `${role}\u0000${provider}`, () => ({ role, provider, runs: 0, costUsd: 0, turns: 0 }));
      g.runs += 1; g.costUsd += a.costUsd ?? 0; g.turns += a.turns ?? 0;
    }
    if (FAILOVER_WHYS.has(a.routeWhy)) {
      const to = idOf(a.provider);
      const hop = failoverFromProvider(a, rungHeads) ?? null;
      const from = a.routeWhy === "all-capped" ? to : (hop && hop !== to ? hop : null); // usa-95: no self-hop, as in buildProviderOverview
      fo.push({ at: a.createdAt, agentId: a.agentId, lane: a.lane ?? null, role: a.routeRole || a.role || "unknown", why: a.routeWhy, from, to, tier: a.routeTier || null });
    }
  }
  // idea-2743: legacy-name spawns whose walk disagreed with resolveRoute's replay (`shadow=` on vs.route), same 7d window.
  const shadowRows = agents
    .filter((a) => a.routeShadow && a.createdAt !== null && a.createdAt !== undefined && a.createdAt >= weekAgo && a.createdAt <= now)
    .sort((x, y) => y.createdAt - x.createdAt);
  const shadowMismatch = {
    count7d: shadowRows.length,
    recent: shadowRows.slice(0, ROUTING_SHADOW_RECENT).map((a) => ({ at: new Date(a.createdAt).toISOString(), agentId: a.agentId, profile: a.profile, shadow: a.routeShadow })),
  };
  const roleProvider7d = [...rp.values()].map((g) => ({ ...g, costUsd: round4(g.costUsd) })).sort((x, y) => x.role.localeCompare(y.role) || y.runs - x.runs || x.provider.localeCompare(y.provider));
  // usa-84 r1 M1: totals cover the whole 7d window; the list keeps the newest 200 plain failovers, the newest 200 soft, and every
  // all-capped row (cap 500), each bucket bounded, 7d only.
  const fo7 = fo.filter((f) => f.at >= weekAgo);
  const byWhy = { failover: 0, soft: 0, "all-capped": 0 };
  const moves = new Map();
  for (const f of fo7) {
    byWhy[f.why] = (byWhy[f.why] ?? 0) + 1;
    const mk = `${f.from ?? ""}\u0000${f.to}\u0000${f.why}`;
    getOrSet(moves, mk, () => ({ from: f.from, to: f.to, why: f.why, n: 0 })).n += 1;
  }
  const failoverTotals = { total7d: fo7.length, byWhy, byMove: [...moves.values()].sort((x, y) => y.n - x.n || String(x.from).localeCompare(String(y.from)) || x.to.localeCompare(y.to)) };
  const newest = (rows, n = ROUTING_FAILOVER_LIMIT) => rows.sort((x, y) => y.at - x.at).slice(0, n);
  // usa-84 r2 M1: three buckets (plain failover / soft / all-capped) so a soft flood cannot push out all-capped rows.
  const failovers = [
    ...newest(fo7.filter((f) => f.why === "failover")),
    ...newest(fo7.filter((f) => f.why === "soft")),
    ...newest(fo7.filter((f) => f.why === "all-capped"), ROUTING_ALLCAPPED_LIMIT),
  ].sort((x, y) => y.at - x.at).map((f) => ({ ...f, at: new Date(f.at).toISOString() }));
  const matrixOf = (keep) => {
    const mx = {};
    const seen = new Set();
    for (const u of merged) {
      if (!keep(u)) continue;
      if (!u.reviewerFamily || u.reviewerFamily === "no-review") continue;
      const key = u.sha ?? `${u.repo ?? ""}|${u.unit ?? ""}|${u.mergedAt ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const writer = usageWorkflowFamily(u.implementerProvider, u.implementerModel) ?? "unknown";
      const reviewer = String(u.reviewerFamily).replace(/-review$/, "");
      const row = (mx[writer] ??= {});
      row[reviewer] = (row[reviewer] ?? 0) + 1;
    }
    return mx;
  };
  const reviewMatrix = matrixOf((u) => {
    if (!since && !until) return true;
    const d = typeof u.mergedAt === "string" && u.mergedAt.length >= 10 ? u.mergedAt.slice(0, 10) : null;
    return !!d && !(since && d < since) && !(until && d > until);
  });
  // usa-84 r1 m2: the same matrix over units merged in the last 7 days (the window the grid uses), ignoring since/until.
  const reviewMatrix7d = matrixOf((u) => { const t = Date.parse(u.mergedAt); return Number.isFinite(t) && t >= weekAgo && t <= now; });
  return { roleProvider7d, failovers, failoverTotals, reviewMatrix, reviewMatrix7d, shadowMismatch };
}

function providerUsageTotals() {
  return { today: 0, week: 0, total: 0, byDay: new Map(), tokensToday: 0, tokens7d: 0, tokens: 0 };
}

function providerUsageFields(acc, dayList) {
  return {
    spendTodayUsd: round4(acc.today), spend7dUsd: round4(acc.week), spendUsd: round4(acc.total),
    spendByDay: dayList.map((day) => {
      const daily = acc.byDay.get(day);
      return { day, costUsd: round4(daily?.costUsd ?? 0), tokens: daily?.tokens ?? 0 };
    }),
    tokensToday: acc.tokensToday, tokens7d: acc.tokens7d, tokens: acc.tokens,
  };
}

/**
 * usa-93: a row's billing sub-accounts. Each has its own status chip (a Go cap or a Go `rate-limited` meter never caps the
 * DeepSeek API sub-row, and the reverse), its own limits / credits and its own spend:
 *   { id, prefix, label, billing: api|plan, status: ok|capped|no data, statusDetail, limits[], credits[],
 *     limitStatus (Go poll outcome: ok|rate-limited|no-key|not-found|bad-shape|http-error|timeout|error, null = never polled),
 *     limitCheckedAt, agents: { live, byRole }, spendTodayUsd, spend7dUsd, spendUsd, spendByDay }.
 * `rate-limited` from the Go endpoint only shows the chip as capped here; the cap file stays @mod G1's job.
 */
function buildSubAccounts({ id, r, rowCapped, subCaps, subAcc, dayList, planUsage, now }) {
  return PROVIDER_SUB_ACCOUNTS[id].map((s) => {
    const acc = subAcc.get(`${id}|${s.id}`) ?? { ...providerUsageTotals(), live: 0, byRole: {} };
    const limits = r.limits.filter((l) => l.pool === s.id);
    const credits = s.credit ? r.credits.filter((c) => String(c.provider).toLowerCase() === s.credit) : [];
    const poll = planUsage[s.pool] ?? null;
    const cap = s.pool ? subCaps.find((c) => c.id === s.pool) : null;
    const liveRateLimit = poll?.status === "rate-limited"
      ? (poll.rateLimited ?? []).find((w) => { const t = Date.parse(w.resetsAt ?? ""); return !Number.isFinite(t) || t > now; }) ?? null
      : null;
    const full = limits.find((l) => l.usedPct >= 100);
    const credit = credits.find((c) => c.capped && Number.isFinite(c.balance));
    let status = "ok", statusDetail = "";
    if (cap) { status = "capped"; statusDetail = cap.reason; }
    else if (s.rowCap && rowCapped) { status = "capped"; statusDetail = credit ? `credit ${credit.balance < 0 ? "−" : ""}$${Math.abs(credit.balance).toFixed(2)}` : "capped"; }
    else if (liveRateLimit) { status = "capped"; statusDetail = `rate-limited (${liveRateLimit.window})`; }
    else if (full) { status = "capped"; statusDetail = `${full.window} window at ${full.usedPct}%`; }
    else if (!limits.length && !credits.some((c) => c.status !== "no-key")) status = "no data";
    return {
      id: s.id, prefix: s.prefix, label: s.label, billing: s.billing, status, statusDetail, limits, credits,
      limitStatus: poll?.reason ?? poll?.status ?? null, limitCheckedAt: poll?.checkedAt ?? null,
      agents: { live: acc.live, byRole: acc.byRole },
      ...providerUsageFields(acc, dayList),
    };
  });
}

/**
 * One row per registry provider (PROVIDER_IDS + customProviders()). Built from the passes getUsage already ran (agents, rows,
 * providerFamilies, merged, readyTime) plus the small limits/credits/caps reads, so it adds no log scan.
 * Row: { id, label, family, custom, status: ok|capped|off|stale|not installed, statusDetail, limits[], credits[],
 *   agents: { live, byRole }, spendTodayUsd, spend7dUsd, spendUsd, units, costPerUnit, firstTryPassRate,
 *   reviews: { given, received }, failovers: { in, out, allCapped, windowDays }, readyTime }.
 * Spend / units follow the (squad-filtered, since/until-windowed) rollup; limits, credits and status are global.
 * Failovers count runs created in the last 7 days whose vs.route says why=failover|soft (in = landed here, out = the role's
 * default provider was skipped) or all-capped (ran here though capped).
 */
function buildProviderOverview({ agents, rows, providerFamilies, merged, readyTime, limits, credits, home, now, probed, since, until, planUsage = {}, codexPlanType = null }) {
  const customs = customProviders();
  const defs = poolIds([], "runners").map(id => {
    const row = REGISTRY_PROVIDERS[id] ?? customs.get(id);
    return { id, label: row.label || id, family: row.family ?? id, custom: customs.has(id) };
  });
  const ids = new Set(defs.map((d) => d.id));
  const today = dayOf(now);
  const weekAgo = dayOf(now - (PROVIDER_ROW_WINDOW_DAYS - 1) * 86400_000);
  const failSince = now - PROVIDER_ROW_WINDOW_DAYS * 86400_000;
  const profilesPath = join(home, "profiles.json");
  const caps = readLiveCreditCaps({ home, now });
  const cappedIds = new Map();
  // usa-87 f1: a pool cap ("opencode-qwen", "opencode-llama") belongs to a registry row by its "<row>-" prefix but is NOT the row's own cap:
  // it is listed as that row's subCaps and never sets the row's status (pool-exclusion rule).
  const subCapsOf = new Map();
  for (const [k, v] of Object.entries(caps)) {
    const id = providerRowId(k, ids);
    if (id) { cappedIds.set(id, v); continue; }
    const key = String(k).trim().toLowerCase();
    // `vs cap add qwen` stores "qwen" as typed: its capKin reaches the "opencode-qwen" pool, so it belongs to the same row
    const pool = [key, ...capKin(key)].find((kin) => [...ids].some((i) => kin.startsWith(`${i}-`)));
    const owner = pool ? [...ids].filter((i) => pool.startsWith(`${i}-`)).sort((a, b) => b.length - a.length)[0] : null;
    if (owner && !(subCapsOf.get(owner) ?? []).some((x) => x.sub === pool.slice(owner.length + 1))) subCapsOf.set(owner, [...(subCapsOf.get(owner) ?? []), { id: pool, sub: pool.slice(owner.length + 1), reason: String((v && typeof v === "object" ? v.reason : v) ?? "capped") || "capped" }]);
  }
  const by = new Map(defs.map((d) => [d.id, {
    ...d, limits: [], credits: [], live: 0, byRole: {}, ...providerUsageTotals(), units: 0, implCost: 0, costUnits: 0, ftPass: 0, ftKnown: 0,
    given: 0, received: 0, fin: 0, fout: 0, allCapped: 0,
  }]));
  const at = (raw) => by.get(providerRowId(raw, ids));
  // usa-93: per-row sub-account accumulators (spend / live agents by route prefix); a sub-account's limit rows (opencode-go)
  // join its parent row as a pool limit, so they never set the parent's status.
  const subAcc = new Map();
  const subOf = (rowId, provider, model) => {
    const s = subAccountOfRun(rowId, provider, model);
    return s ? getOrSet(subAcc, `${rowId}|${s.id}`, () => ({ ...providerUsageTotals(), live: 0, byRole: {} })) : null;
  };
  for (const l of limits) { const sa = subAccountOfLimit(l.provider); const r = sa ? by.get(sa.rowId) : at(l.provider); if (r) r.limits.push({ provider: l.provider, pool: sa ? sa.sub.id : String(l.provider).includes("/") ? String(l.provider).split("/").slice(1).join("/") : undefined, window: l.window, usedPct: l.usedPct, resetsAt: l.resetsAt, burnPctPerHour: l.burnPctPerHour, etaToCap: l.etaToCap, checkedAt: l.checkedAt }); }
  for (const c of credits) { const r = at(c.provider); if (r) r.credits.push(c); }
  for (const w of rows) {
    const r = at(w.provider);
    if (!r) continue;
    const sub = subOf(r.id, w.provider, w.model);
    // usa-93 (lead 12-12): a flat-plan account's API-equivalent $ (OpenCode Go) is not real spend, so it stays off the
    // parent row's today / 7d $ and only shows on its own sub-row as "~$X API-equivalent · plan".
    const planOnly = sub && subAccountOfRun(r.id, w.provider, w.model)?.billing === "plan";
    const tokens = w.inputTokens + w.outputTokens;
    for (const t of sub ? (planOnly ? [sub] : [r, sub]) : [r]) {
      t.total += w.costUsd;
      t.tokens += tokens;
      if (w.day === today) {
        t.today += w.costUsd;
        t.tokensToday += tokens;
      }
      if (w.day >= weekAgo && w.day <= today) {
        t.week += w.costUsd;
        t.tokens7d += tokens;
        const daily = getOrSet(t.byDay, w.day, () => ({ costUsd: 0, tokens: 0 }));
        daily.costUsd += w.costUsd;
        daily.tokens += tokens;
      }
    }
  }
  // usa-83 r1: last PROVIDER_ROW_WINDOW_DAYS days oldest first (zero days kept so the sparkline has a fixed width)
  const dayList = Array.from({ length: PROVIDER_ROW_WINDOW_DAYS }, (_, i) => dayOf(now - (PROVIDER_ROW_WINDOW_DAYS - 1 - i) * 86400_000));
  const agentById = new Map();
  const rungHeads = new Map();
  for (const a of agents) {
    agentById.set(a.agentId, a);
    const r = at(a.provider);
    if (!r) continue;
    if (!a.ended && a.lastTs !== null && now - a.lastTs < PROVIDER_ROW_LIVE_MS) {
      r.live += 1; r.byRole[a.role] = (r.byRole[a.role] ?? 0) + 1;
      const sub = subOf(r.id, a.provider, a.model);
      if (sub) { sub.live += 1; sub.byRole[a.role] = (sub.byRole[a.role] ?? 0) + 1; }
    }
    if (FAILOVER_WHYS.has(a.routeWhy) && a.createdAt !== null && a.createdAt >= failSince) {
      if (a.routeWhy === "all-capped") r.allCapped += 1;
      else {
        r.fin += 1;
        const from = failoverFromProvider(a, rungHeads);
        const out = from && from !== r.id ? by.get(from) : null;
        if (out) out.fout += 1;
      }
    }
  }
  for (const [prov, fams] of providerFamilies) {
    const r = at(prov);
    if (!r) continue;
    for (const f of fams) { r.units += f.units; r.implCost += f.implementerCostUsd; r.costUnits += f.costUnits ?? 0; r.ftPass += f.firstTryPassCount; r.ftKnown += f.firstTryKnown; }
  }
  for (const u of merged) {
    if (since || until) {
      const d = typeof u.mergedAt === "string" && u.mergedAt.length >= 10 ? u.mergedAt.slice(0, 10) : null;
      if (!d || (since && d < since) || (until && d > until)) continue;
    }
    if (!u.reviewerFamily || u.reviewerFamily === "no-review") continue;
    const rev = u.reviewerAgentId ? agentById.get(u.reviewerAgentId) : null;
    const given = (rev ? at(rev.provider) : null) ?? by.get(reviewerFamilyProvider(u.reviewerFamily, ids));
    if (given) given.given += 1;
    const recv = u.implementerProvider ? at(u.implementerProvider) : null;
    if (recv) recv.received += 1;
  }
  const readyOf = (id) => (readyTime?.byProvider ?? []).find((g) => providerRowId(g.provider, ids) === id) ?? null;
  return defs.map(({ id }) => {
    const r = by.get(id);
    let status = "ok", statusDetail = "";
    // pool rows (antigravity-cli/claude-gpt) belong to the agy-claude family: shown on the row, never counted toward its status
    const own = r.limits.filter((l) => !l.pool);
    const isStale = (l) => {
      const c = Date.parse(l.checkedAt);
      if (!Number.isFinite(c)) return true; // missing or unparsable checkedAt: never treat as fresh (mirrors limits-read.mjs)
      const reset = Date.parse(l.resetsAt);
      const winMs = QUOTA_WINDOW_MS[l.window] ?? 0;
      const held = Number.isFinite(reset) && reset > now && winMs > QUOTA_READING_MAX_AGE_MS && reset - now <= winMs; // limits-read.mjs: a long window with resetsAt ahead stays valid
      return now - c > (held ? winMs : QUOTA_READING_MAX_AGE_MS);
    };
    const stale = own.length > 0 && own.every(isStale);
    const full = own.find((l) => l.usedPct >= 100 && !isStale(l)); // usa-95: a stale 100% reading (usageFromLimits drops it) never caps
    if (isProviderDisabled(id, { profilesPath })) { status = "off"; statusDetail = "disabled in profiles.json"; }
    else if (probed.get(id)?.available === false) { status = "not installed"; statusDetail = probed.get(id).error ?? ""; }
    else if (cappedIds.has(id)) {
      status = "capped";
      const cap = cappedIds.get(id);
      statusDetail = String((cap && typeof cap === "object" ? cap.reason : cap) ?? "capped") || "capped";
      const credit = r.credits.find(c => c.capped && Number.isFinite(c.balance));
      if (credit) {
        const key = String(credit.provider).toLowerCase();
        const label = MODEL_FAMILIES[key]?.label ?? REGISTRY_PROVIDERS[key]?.label ?? credit.provider;
        const balance = Number(credit.balance);
        statusDetail += ` · ${label} credit ${balance < 0 ? "−" : ""}$${Math.abs(balance).toFixed(2)}`;
      }
    }
    else if (full) { status = "capped"; statusDetail = `${full.window} window at ${full.usedPct}%`; }
    else if (stale) { status = "stale"; statusDetail = "no limit reading in the last 5h"; }
    const rt = readyOf(id);
    return {
      id, label: r.label, family: r.family, custom: r.custom, status, statusDetail,
      ...(id === CODEX_LIMITS_PROVIDER && codexPlanType ? { planType: codexPlanType } : {}),
      limits: r.limits, credits: r.credits, subCaps: subCapsOf.get(id) ?? [],
      ...(PROVIDER_SUB_ACCOUNTS[id] ? { subAccounts: buildSubAccounts({ id, r, rowCapped: cappedIds.has(id), subCaps: subCapsOf.get(id) ?? [], subAcc, dayList, planUsage, now }) } : {}),
      agents: { live: r.live, byRole: r.byRole },
      ...providerUsageFields(r, dayList),
      units: Math.round(r.units * 1e6) / 1e6,
      costPerUnit: r.costUnits ? round4(r.implCost / r.costUnits) : null,
      firstTryPassRate: r.ftKnown ? Math.round((r.ftPass / r.ftKnown) * 1000) / 1000 : null,
      reviews: { given: r.given, received: r.received },
      failovers: { in: r.fin, out: r.fout, allCapped: r.allCapped, windowDays: PROVIDER_ROW_WINDOW_DAYS },
      readyTime: rt ? { count: rt.count, medianFirstResponseExclQueueMs: rt.medianFirstResponseExclQueueMs, p90FirstResponseExclQueueMs: rt.p90FirstResponseExclQueueMs, medianQueuedMs: rt.medianQueuedMs } : null,
    };
  });
}

/** The small files behind every limit on the Usage page: windows, credits, plan polls. No agent log is read. */
function readLimitInputs(home, now) {
  const rawCredits = readCredits(home);
  const liveCaps = rawCredits.length ? readLiveCreditCaps({ home, now }) : {};
  return {
    limits: readLimits(home, { now }),
    credits: rawCredits.map((c) => (isProviderDeliberatelyCapped(c.provider, liveCaps) ? { ...c, capped: true } : c)),
    creditThresholdUsd: loadRunnerSettings(home).creditGuard.thresholdUsd,
    planUsage: { [OPENCODE_GO_POOL]: readGoUsageState(home), [GROK_SUB_POOL]: readGrokUsageState(home, { now }) },
    codexPlanType: readCodexPlanType(home),
  };
}

/** Provider limits without the log scan, for the Usage page while getUsageAsync is still adding up a cold start.
 * Same provider rows as getUsage(), except that every figure taken from runs (spend, units, live agents) is empty: costsPending says so. */
export function getUsageLimits({ home, now = Date.now } = {}) {
  const inputs = readLimitInputs(home, now());
  const providers = buildProviderOverview({
    ...inputs, agents: [], rows: [], providerFamilies: new Map(), merged: [], readyTime: null,
    home: home || vibesquadHome(), now: now(), probed: probeSeen,
  });
  return { costsPending: true, providers, creditThresholdUsd: inputs.creditThresholdUsd };
}

/** Test seam (test/usage-provider-rows.test.mjs). */
export const providerOverviewTestHooks = { buildProviderOverview, buildRoutingHealth };

/** list.map(fn) with a yield point every `every` items. */
function* mapSteps(list, fn, every = USAGE_STEP_EVERY) {
  const out = [];
  for (const x of list) {
    out.push(fn(x));
    if (out.length % every === 0) yield;
  }
  return out;
}

/** The /usage rollup as steps: `yield` marks a point where the async path may hand the loop back (no other effect). */
function* usageSteps(opts = {}) {
  const startedAt = (opts.now ?? Date.now)(); // one clock reading per rollup, before the logs: a run that crosses UTC midnight keeps the day it started on
  const homeDir = opts.home || vibesquadHome();
  return yield* withLogView(isForbiddenRealHome(homeDir) ? [] : vsLogFiles(homeDir), usageRollupSteps({ ...opts, now: () => startedAt }));
}
function* usageRollupSteps({ home, since, until, git, laneCodes, usageReview, squad: squadOpt, leadLongThreshold, now, warmed, noSyncGit = false, forExport = false, includeReviewVerdictEvidence = false }) {
  const homeDir = home || vibesquadHome();
  const meteredSpend = forExport ? new Map() : null;
  const weekEnd = forExport ? Math.min(now(), until ? Date.parse(until) + 86400_000 - 1 : Infinity) : 0;
  const weekStartDay = forExport ? dayOf(weekEnd - 6 * 86400_000) : null;
  const weekEndDay = forExport ? dayOf(weekEnd) : null;
  const squad = typeof squadOpt === "string" && squadOpt.trim() ? squadOpt.trim() : null; // usa-24: optional per-Squad filter
  const laneTeams = readLaneTeams(home);
  const dir = join(homeDir, "runner", "agents");
  const seen = new Set();
  const agg = new Map();
  const aggAll = new Map(); // usa-126 r4 M1: all-Squad day rows (only filled when a Squad filter is active) so cheapPool reconciles against the same scope as the ledger
  const aggAgentsAll = new Map();
  const aggAgents = new Map(); // agg key -> Set of agent files (one agent spans several buckets when its role changes mid-day)
  const providerFamily = new Map(); // usa-65: provider|family -> { provider, family, runs, units, turns, costUsd, costUnits, firstTryPassCount, firstTryKnown }
  const providerFamilyAgents = new Map(); // provider|family -> Set of agent file names
  const laneRole = new Map(); // lane|role -> stats (day-filtered)
  const laneAgents = new Map(); // lane -> { agents, handoffs, byRole: Map<role, count> }
  const loops = [];
  const agentStates = []; // { st, agentId } for whole-log v2 rollups
  const allAgentSquads = []; // unfiltered { st, squad } for the autonomy bySquad comparison
  let names = [];
  if (!isForbiddenRealHome(homeDir)) try { names = readdirSync(dir).filter((n) => n.endsWith(".jsonl")); } catch { /* no runner yet */ }
  const arch = isForbiddenRealHome(homeDir) ? { names: [], folded: true } : archiveListingSync(homeDir); // usa-42
  if (!arch.folded && arch.names.length) archiveFolds += 1;
  let step = 0;
  for (const { n, file, archived } of agentLogSources(dir, names, arch)) {
    if (++step % USAGE_STEP_EVERY === 0) yield;
    seen.add(file);
    let st;
    // warmed: getUsageAsync just folded it; archived + folded listing: immutable, reuse the fold without a stat
    try { st = warmed?.get(file) || (archived && arch.folded && !usageFiles.get(file)?.pendingMeter && usageFiles.get(file)) || refreshFile(file, statSync(file)); } catch { continue; }
    const agentSquad = st.team ?? laneTeams.get(st.lane) ?? null;
    allAgentSquads.push({ st, squad: agentSquad, agentId: n.slice(0, -6) });
    if (meteredSpend) {
      for (const b of st.buckets.values()) {
        if (!b.costUsd || b.day < weekStartDay || b.day > weekEndDay) continue;
        const pool = meteredPoolOfRun(b.provider, b.model);
        if (pool) meteredSpend.set(pool, (meteredSpend.get(pool) ?? 0) + b.costUsd);
      }
    }
    if (squad) {
      for (const b of st.buckets.values()) {
        if ((since && b.day < since) || (until && b.day > until)) continue;
        const k = `${b.provider}|${b.model}|${b.lane}|${b.day}`;
        const a = getOrSet(aggAll, k, () => ({ provider: b.provider, model: b.model, lane: b.lane, day: b.day, ...zeroStats(), agents: 0 }));
        addStats(a, b);
        a.agents = getOrSet(aggAgentsAll, k, () => new Set()).add(n).size;
      }
    }
    if (squad && agentSquad !== squad) continue;
    agentStates.push({ st, agentId: n.slice(0, -6), squad: agentSquad, archived });
    const la = getOrSet(laneAgents, st.lane, () => ({ agents: 0, handoffs: 0, byRole: new Map() }));
    la.agents += 1;
    if (st.handoff) la.handoffs += 1;
    la.byRole.set(st.role, (la.byRole.get(st.role) ?? 0) + 1);
    if (st.turns > LOOP_TURN_THRESHOLD && !st.pass) loops.push({ agentId: n.slice(0, -6), lane: st.lane, role: st.role, title: st.title, turns: st.turns });
    const stIsImplementer = classifyJobKind(st) === "implementer";
    for (const b of st.buckets.values()) {
      if ((since && b.day < since) || (until && b.day > until)) continue;
      const a = getOrSet(agg, `${b.provider}|${b.model}|${b.lane}|${b.day}`, () => ({ provider: b.provider, model: b.model, lane: b.lane, day: b.day, ...zeroStats(), agents: 0 }));
      addStats(a, b);
      const aKey = `${b.provider}|${b.model}|${b.lane}|${b.day}`;
      a.agents = getOrSet(aggAgents, aKey, () => new Set()).add(n).size;
      addStats(getOrSet(laneRole, `${b.lane}|${b.role}`, () => ({ lane: b.lane, role: b.role, ...zeroStats() })), b);
      // usa-65: provider x quota family split (day-filtered like byProvider; implementerCostUsd isolates $/unit from lead/Buddy/reviewer spend)
      const pfFam = familyKeyOf(st.family);
      const pfKey = `${b.provider}|${pfFam}`;
      const pf = getOrSet(providerFamily, pfKey, () => ({ provider: b.provider, family: pfFam, runs: 0, units: 0, turns: 0, costUsd: 0, implementerCostUsd: 0, costUnits: 0, firstTryPassCount: 0, firstTryKnown: 0 }));
      pf.turns += b.turns;
      pf.costUsd += b.costUsd;
      if (stIsImplementer) pf.implementerCostUsd += b.costUsd;
      pf.runs = getOrSet(providerFamilyAgents, pfKey, () => new Set()).add(n).size;
    }
  }
  for (const f of [...usageFiles.keys()]) if (!seen.has(f)) usageFiles.delete(f); // file removed: forget it
  if (arch.entry && !arch.folded && archiveIndex.get(homeDir) === arch.entry) arch.entry.folded = true;
  const rows = [...agg.values()].sort((a, b) => b.day.localeCompare(a.day) || b.costUsd - a.costUsd);
  const by = (k) => {
    const m = new Map();
    for (const r of rows) addStats(getOrSet(m, r[k], () => ({ [k]: r[k], ...zeroStats() })), r);
    return [...m.values()].sort((a, b) => b.costUsd - a.costUsd);
  };
  const totals = rows.reduce((t, r) => addStats(t, r), zeroStats());

  // role / lane x role / coordination vs execution
  const lrRows = [...laneRole.values()].map(withAvg).sort((a, b) => a.lane.localeCompare(b.lane) || ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role));
  const roleMap = new Map();
  for (const r of lrRows) addStats(getOrSet(roleMap, r.role, () => ({ role: r.role, ...zeroStats() })), r);
  const split = (list) => {
    let coord = 0, exec = 0;
    for (const r of list) {
      if (COORDINATION_ROLES.has(r.role)) coord += r.inputTokens + r.outputTokens;
      else exec += r.inputTokens + r.outputTokens;
    }
    return { coordinationTokens: coord, executionTokens: exec, coordinationShare: coord + exec ? Math.round((coord / (coord + exec)) * 1000) / 1000 : 0 };
  };
  const laneIds = [...new Set([...lrRows.map((r) => r.lane), ...laneAgents.keys()])].sort();
  const lanes = laneIds.map((lane) => {
    const mine = lrRows.filter((r) => r.lane === lane);
    const la = laneAgents.get(lane) ?? { agents: 0, handoffs: 0, byRole: new Map() };
    // restarts = extra lead/brainstorm instances in the lane (each replaced an earlier one); handoffs = agents carrying vs.handoff-from.
    const restarts = [...COORDINATION_ROLES].reduce((s, r) => s + Math.max(0, (la.byRole.get(r) ?? 0) - 1), 0);
    return {
      lane, ...withAvg(mine.reduce((t, r) => addStats(t, r), zeroStats())), agents: la.agents, restarts, handoffs: la.handoffs,
      byRole: Object.fromEntries(mine.map((r) => [r.role || "unknown", withAvg(addStats(zeroStats(), r))])),
      ...split(mine),
    };
  });

  // merged units; cost per merged unit = lane cost / lane merged units. Lane via the (@code) tag -> teams.json lane code/id.
  const codes = laneCodes ? new Map(Object.entries(laneCodes).map(([k, v]) => [k.toLowerCase(), v])) : readLaneCodes(home);
  // usa-61: the (@code tag resolves inside the repo's own Squads (not the flat last-Squad-wins map); a code that means
  // different lanes there is ambiguous -> no lane (the backfill below may still find real evidence). An unmapped tag stays raw.
  const laneOf = (u, teams) => {
    if (!u.code) return null;
    const r = resolveLaneCode(codes, u.code, teams);
    return r.ambiguous ? null : (r.lane ?? (r.elsewhere ? null : u.code));
  };
  // Injected git (tests) keeps the single-repo path; otherwise pool every Squad repo (usa-20).
  yield;
  const mergedSrc = git ? readMergedUnits(git) : null;
  const cachedMerged = git ? mergedCache.get(git) : null;
  const routeChangedAt = git ? readRouteChangedAt(git, { head: cachedMerged?.units === mergedSrc ? cachedMerged?.head : undefined }) : readRouteChangedAtForRepo(now, { spawn: !noSyncGit });
  const mergedRawAll = mergedSrc ? mergedSrc.map((u) => { const lane = laneOf(u); return { ...u, lane, repo: null, squad: (lane && laneTeams.get(lane)) || null }; }) : readPooledMergedUnits(home, laneOf, now, { spawn: !noSyncGit, laneTeams });
  const gitSource = mergedSrc ? (mergedSrc.source ? [{ repo: null, ...mergedSrc.source }] : []) : (mergedRawAll.gitSource ?? []);
  const mergedExcluded = (mergedSrc ?? mergedRawAll).excluded ?? new Map(); // usa-54: sha -> reason, for the ledger re-fold
  const squadCanon = new Map(readLaneTeamIds(home).map((id) => [id.toLowerCase(), id]));
  const canonSquad = (s) => (s ? (squadCanon.get(String(s).toLowerCase()) ?? s) : null);
  // usa-61: lane backfill for units whose subject has no (@code tag. Evidence only, in order: the attributed run's lane label,
  // the unit-<code>-* name prefix (only when <code> is an existing lane code/id in teams.json), the ledger row for the sha.
  yield;
  const ledgerLaneBySha = new Map();
  for (const r of readUsageLedger(home)) if (r.kind === "unit" && r.sha && typeof r.lane === "string" && r.lane) ledgerLaneBySha.set(r.sha, r);
  const backfillLane = (u, implementer) => {
    if (u.lane) return { lane: u.lane, laneSource: "subject" };
    const scope = u.scopeTeams?.length ? u.scopeTeams : null; // the unit's repo Squads; null = injected git / unscoped: unique codes only
    const rl = typeof implementer?.lane === "string" ? implementer.lane : "";
    if (rl && rl.toLowerCase() !== "unknown" && !(scope && !(implementer.team && scope.includes(implementer.team)))) { // usa-61: with a repo scope the run must carry a team label inside it; no label or another Squad = fall through
      const r = resolveLaneCode(codes, rl, scope);
      if (r.lane) return { lane: r.lane, laneSource: "run" };
      if (!r.ambiguous && !r.elsewhere) return { lane: rl, laneSource: "run" }; // a label no Squad maps: the run's own claim
    }
    const pre = /^unit-([a-z0-9]+)-/i.exec(typeof u.unit === "string" ? u.unit : "")?.[1];
    const pr = pre ? resolveLaneCode(codes, pre, scope) : null;
    if (pr?.lane) return { lane: pr.lane, laneSource: "unit-prefix" };
    const row = ledgerLaneBySha.get(u.sha);
    if (row) return { lane: row.lane, laneSource: row.laneSource && row.laneSource !== "none" ? row.laneSource : "ledger" };
    return { lane: null, laneSource: "none" };
  };
  const backfilledSquadOf = (u, bf) => {
    const lane = u.lane ?? bf?.lane ?? null;
    const laneTeam = lane ? laneTeams.get(lane) ?? null : null;
    const scopedLaneTeam = laneTeam && (!u.scopeTeams?.length || u.scopeTeams.includes(laneTeam)) ? laneTeam : null;
    return (!u.lane && scopedLaneTeam)
      ? scopedLaneTeam
      : (u.squad ?? scopedLaneTeam ?? bf?.squad ?? ledgerLaneBySha.get(u.sha)?.squad ?? null);
  };
  const uniqueSquadOfLane = (rawLane) => {
    if (!rawLane || !codes.byTeam) return null;
    const key = String(rawLane).toLowerCase();
    const owners = new Set();
    for (const [teamId, tm] of codes.byTeam) if (teamId && tm.has(key)) owners.add(teamId);
    return owners.size === 1 ? [...owners][0] : null;
  };
  const ledgerRowSquad = (r) => canonSquad(r.squad) ?? (r.lane ? canonSquad(uniqueSquadOfLane(r.lane)) : null);
  const unitSquad = (u) => canonSquad(backfilledSquadOf(u, u.lane ? null : backfillLane(u, null)));
  const squadTarget = canonSquad(squad);
  const laneCost = new Map(lanes.map((l) => [l.lane, l.costUsd]));

  // ---- v2: per-agent summaries, implementer attribution, unit cycles, fix-after-merge (usa-5)
  yield;
  const agents = yield* mapSteps(agentStates, ({ st, agentId, archived }) => agentV2(st, agentId, archived));
  yield;
  const workerIndex = indexWorkers(agents);
  yield;
  workerIndex.mergesByName = new Map(); // usa-44: `${squad}|${unit name}` -> merges ascending by time (see attributeImplementer)
  workerIndex.mergedNames = new Set(); // lowercase names of every merged unit
  for (const u of mergedRawAll) {
    const n = typeof u.unit === "string" ? u.unit.toLowerCase() : "";
    const ms = tsMs(u.mergedAt);
    if (!n || ms === null) continue;
    workerIndex.mergedNames.add(n);
    getOrSet(workerIndex.mergesByName, `${u.squad ?? ""}|${n}`, () => []).push({ ms, sha: u.sha });
  }
  for (const l of workerIndex.mergesByName.values()) l.sort((x, y) => x.ms - y.ms);
  yield;
  const dispatchIndex = buildDispatchBurstIndex(agents);
  yield;
  const reviewerRuns = allAgentSquads.filter((a) => classifyJobKind(a.st) === "reviewer");
  const reviewExportLog = includeReviewVerdictEvidence ? { overrides: new Map(), findings: new Map(), sha256: [] } : null;
  const verdictIndex = buildReviewVerdictIndex(home, reviewerRuns, reviewExportLog, canonSquad); // usa-60
  const reviewVerdictEvidence = reviewExportLog && (yield* exportReviewVerdictEvidence(
    verdictIndex, reviewerRuns, reviewExportLog, mergedRawAll, mergedRawAll.commitParentsByRepo,
    { home, now, since, until, squad: squadTarget, canonSquad },
  ));
  /** usa-60: a unit's review outcome (shared by merged.units and the unfiltered autonomy.bySquad rows). */
  const reviewOutcomeOf = (u) => {
    const verdicts = unitReviewVerdicts(verdictIndex, u.branchShas);
    const subjectRounds = u.reviewRounds ?? 0;
    const anyFailVerdict = verdicts.some((v) => v.verdict === "FAIL");
    return { verdicts, subjectRounds, reviewRounds: Math.max(subjectRounds, verdicts.length), firstReviewVerdict: verdicts[0]?.verdict ?? null, ...(anyFailVerdict ? { anyFailVerdict: true } : {}), reviewSource: verdicts.length ? (subjectRounds > 0 ? "both" : "verdict-log") : (subjectRounds > 0 ? "subject" : "none") };
  };
  const merged = [];
  yield;
  const stageSources = readStageSources(home); // usa-129
  const commitParentsByRepo = (mergedSrc ?? mergedRawAll).commitParentsByRepo ?? null;
  const restartAncestorsByRepo = commitParentsByRepo
    ? new Map([...commitParentsByRepo].map(([repoName, parents]) => [repoName, buildRestartAncestorMap(stageSources.restarts, parents, { repo: repoName })]))
    : null;
  const restartAncestors = restartAncestorsByRepo ? null : buildRestartAncestorMap(stageSources.restarts, (mergedSrc ?? mergedRawAll).commitParents ?? null); // idea-2901
  const emptyRestartAncestors = restartAncestorsByRepo ? buildRestartAncestorMap([], new Map()) : null;
  yield;
  const stageAgentById = new Map(agents.map((a) => [a.agentId, a]));
  const fixUnits = new Set();
  const acctExtras = new Map(); // usa-128 E1: sha -> { tip, verdicts, tipPass } (branchShas is stripped from the enriched unit)
  for (const u of mergedRawAll) {
    if (squadTarget && u.lane && unitSquad(u) !== squadTarget) continue;
    if (merged.length % 25 === 24) yield;
    const m = mergedUnitV2(u);
    if (squadTarget && canonSquad(m.squad) !== squadTarget) {
      fixUnits.delete(u.sha);
      acctExtras.delete(u.sha);
      continue;
    }
    merged.push(m);
  }
  function mergedUnitV2(u) {
    const mergedAtMs = tsMs(u.mergedAt);
    const { implementer: found, miss: attributionMiss, shared, shareCands, multiRun } = resolveImplementer(u, agents, workerIndex);
    const implementer = found;
    const reviewer = attributeReviewerAgent(u, implementer, workerIndex);
    const reviewerFamily = attributeReviewerFamily(u, implementer, reviewer);
    // usa-86: the derived workflow-mode name keeps the legacy "-> gemini-review" suffix when no reviewer run was found, so existing
    // byWorkflow cohort keys (and persisted ledger modes) do not split; only the unit's reviewerFamily field says "unknown-review".
    const workflow = classifyWorkflow(u, implementer, wfReviewerFamily(reviewerFamily));
    const startMs = implementer?.createdAt ?? u.firstBranchCtMs ?? null;
    const unitCycleMs = startMs !== null && startMs !== undefined && mergedAtMs !== null ? Math.max(0, mergedAtMs - startMs) : null;
    const isFixUnit = (typeof u.unit === "string" && /^(fix|hotfix)-/i.test(u.unit)) || (typeof u.subject === "string" && FIX_UNIT_RE.test(u.subject));
    const fixAfterMerge = false; // usa-61: computed after the loop, once every unit's lane is backfilled
    if (isFixUnit) fixUnits.add(u.sha);
    const burst = dispatchBurstFor(dispatchIndex, implementer);
    // usa-60: review outcomes + fix rounds. reviewRounds stays max(subject `review rN`, verdict count): VS numbers don't move.
    const { branchShas, scopeTeams, ...unitRest } = u;
    const { verdicts, reviewRounds: outRounds, firstReviewVerdict: outFirst, anyFailVerdict, reviewSource } = reviewOutcomeOf(u);
    const fixSpawns = unitFixSpawns(u, verdicts, workerIndex, mergedAtMs);
    const fixProfiles = [];
    for (const f of fixSpawns) {
      let g = fixProfiles.find((x) => x.provider === f.provider && x.profile === f.profile && x.model === f.model);
      if (!g) fixProfiles.push((g = { provider: f.provider, model: f.model, profile: f.profile, n: 0, passN: 0 }));
      g.n += 1;
      if (f.next === "PASS") g.passN += 1;
    }
    // usa-68: several implementer profiles before the first FAIL split the unit pro-rata by spend; spawns after the first FAIL are fix rounds.
    const firstFailMs = verdicts.find((v) => v.verdict === "FAIL" && v.tsMs !== null)?.tsMs ?? null;
    const shareRuns = shareCands && !shared ? shareCands.filter((a) => a === implementer || firstFailMs === null || a.createdAt === null || a.createdAt === undefined || a.createdAt <= firstFailMs) : [];
    let implementerShares = null;
    if (shareRuns.length > 1) {
      const total = shareRuns.reduce((n, a) => n + (a.costUsd ?? 0), 0);
      implementerShares = shareRuns.map((a) => ({
        agentId: a.agentId, provider: a.provider, profile: a.profile, family: a.family ?? null,
        model: a.model ? baseModel(a.model) : null, workflowMode: classifyWorkflowMode(u, a, wfReviewerFamily(reviewerFamily)),
        costUsd: a.costUsd ?? 0, inputTokens: a.inputTokens ?? 0, outputTokens: a.outputTokens ?? 0, turns: a.turns ?? 0,
        share: total > 0 ? (a.costUsd ?? 0) / total : 1 / shareRuns.length,
      }));
    }
    const tipInfo = tipPassOf(u.branchShas, verdicts, u.subject);
    acctExtras.set(u.sha, { verdicts, ...tipInfo });
    // usa-129: stage times / reviewer outcome / verdict-format fails. Reviewer runs of the unit = worktree reviewers + the attributed one + verdict run ids.
    const unitRevRuns = new Map();
    if (typeof u.unit === "string" && u.unit) for (const w of workersOfUnit(workerIndex, u.unit.toLowerCase())) if (w.jobKind === "reviewer" && sameSquad(u, w)) unitRevRuns.set(w.agentId, w);
    if (reviewer) unitRevRuns.set(reviewer.agentId, reviewer);
    for (const v of verdicts) { const a = stageAgentById.get(v.reviewer); if (a && a.jobKind === "reviewer") unitRevRuns.set(a.agentId, a); }
    const famOf = (a) => usageWorkflowFamily(a.provider, a.model) || null;
    const reviewerFamilies = new Map();
    for (const v of verdicts) {
      const a = stageAgentById.get(v.reviewer);
      if (a) { reviewerFamilies.set(v.reviewer, famOf(a)); continue; }
      const fams = new Set([...unitRevRuns.values()].filter((r) => v.reviewer && r.profile === v.reviewer).map(famOf)); // attested lines name a profile: only a single-family match counts
      if (fams.size === 1 && !fams.has(null)) reviewerFamilies.set(v.reviewer, [...fams][0]);
    }
    const unitRestartAncestors = restartAncestorsByRepo ? (restartAncestorsByRepo.get(u.repo) ?? emptyRestartAncestors) : restartAncestors;
    const stageFields = buildUnitStageFields({ sha: u.sha, mergedAtMs, repo: u.repo ?? null, squad: u.squad ?? null, lane: u.lane ?? null, implementer: implementer ? { createdAt: implementer.createdAt, lastTs: implementer.workLastTs ?? implementer.lastTs, ended: implementer.ended } : null, verdicts, tip: tipInfo.tip, tipPass: tipInfo.tipPass, reviewerFamilies, reviewerIds: new Set(unitRevRuns.keys()), logIndex: stageSources.logIndex, restarts: stageSources.restarts, restartAncestors: unitRestartAncestors });
    const sumOf = (k) => (implementerShares ? shareRuns.reduce((n, a) => n + (a[k] ?? 0), 0) : implementer?.[k]);
    const { lane: unitLane, laneSource } = backfillLane(u, implementer);
    const unitSq = backfilledSquadOf(u, { lane: unitLane });
    return {
      ...unitRest, mergedAtMs,
      lane: unitLane, laneSource, squad: unitSq,
      reviewRounds: outRounds,
      reviewVerdicts: verdicts.length,
      firstReviewVerdict: outFirst,
      ...(anyFailVerdict ? { anyFailVerdict: true } : {}),
      reviewSource,
      reviewVerdictOrigin: verdicts.length ? (verdicts.some((v) => v.origin === "attested") ? "attested" : "runner-record") : null,
      fixRounds: fixSpawns.length, fixProfiles, fixSpawns,
      dispatchBurstSize: burst.size, dispatchBurstAll: burst.all,
      implementerProfile: implementer ? implementer.profile : null,
      implementerProvider: implementer ? implementer.provider : null,
      implementerModel: implementer?.model ? baseModel(implementer.model) : null,
      implementerModelId: implementer?.model ? exportModelId(implementer.provider, implementer.model) : null, // idea-2759 r3: registry-exact id for the cohort join; implementerModel unchanged for other consumers
      implementerFamily: implementer ? (implementer.family ?? null) : null,
      implementerArm: implementer ? (implementer.arm ?? null) : null,
      implementerArmReason: implementer ? (implementer.armReason ?? null) : null,
      stakes: implementer ? (implementer.stakes ?? "normal") : null,
      implementerAgentId: implementer ? implementer.agentId : null,
      attributionMiss: implementer ? null : attributionMiss,
      ...(implementerShares ? { implementerShares } : {}),
      reviewerAgentId: reviewer ? reviewer.agentId : null,
      ...(multiRun && !shared ? { implementerMultiRun: true } : {}),
      implementerShared: !!shared, // usa-58: the run's primary unit owns its cost; this merge is credited identity only
      costUsd: implementer && !shared ? sumOf("costUsd") : null,
      inputTokens: implementer && !shared ? sumOf("inputTokens") : 0,
      outputTokens: implementer && !shared ? sumOf("outputTokens") : 0,
      turns: implementer && !shared ? sumOf("turns") : 0,
      reviewerFamily,
      workflowMode: workflow.mode,
      wfSource: workflow.source,
      unitCycleMs, fixAfterMerge,
      ...stageFields,
    };
  }
  yield;
  for (const u of merged) {
    if (!fixUnits.has(u.sha) || !u.lane || u.mergedAtMs === null) continue;
    u.fixAfterMerge = merged.some((p) => p !== u && p.lane === u.lane && p.squad === u.squad && p.mergedAtMs !== null && p.mergedAtMs < u.mergedAtMs && u.mergedAtMs - p.mergedAtMs <= FIX_AFTER_MERGE_WINDOW_MS);
  }
  yield;
  const mergedByLane = new Map(); // usa-60: the enriched units (reviewRounds includes verdict counts), not the raw git rows
  for (const u of merged) if (u.lane) getOrSet(mergedByLane, u.lane, () => []).push(u);
  const attributionCoverage = buildAttributionCoverage(merged);

  const failCounts = yield* reviewerFailCounts(verdictIndex, reviewerRuns,
    new Set(agents.filter((a) => a.jobKind === "reviewer").map((a) => a.agentId)), { home, since, until, git, noSyncGit, now });
  const roleSuccess = (g) => {
    const rate = (n, d) => Math.round((n / d) * 1000) / 1000;
    const judged = g.failsConfirmed + g.failsFalse;
    if (g.jobKind === "reviewer" && judged) return { successRate: rate(g.failsConfirmed, judged), successBasis: FAIL_PRECISION_BASIS };
    if (g.jobKind === "implementer") return g.firstTryKnown ? { successRate: rate(g.firstTryCount, g.firstTryKnown), successBasis: "implementer-first-try-pass" } : { successRate: null, successBasis: "no-signal" };
    return { successRate: null, successBasis: "no-signal" };
  };

  // byProfile: group agents by (provider, profile, role); fold in attributed merged units.
  // usa-29: keyed by (provider, model, stakes, jobKind); the legacy profile name is NOT in the key (old profiles -> Model x Stakes x Kind rows).
  const profileKey = (a) => `${a.provider}|${baseModel(a.model)}|${a.stakes}|${a.jobKind}`;
  const profileMap = new Map();
  for (const a of agents) {
    const g = getOrSet(profileMap, profileKey(a), () => ({ provider: a.provider, model: baseModel(a.model), stakes: a.stakes, jobKind: a.jobKind, profile: `${baseModel(a.model)} · ${a.stakes} (${a.jobKind})`, role: a.role, runs: 0, turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, workingMs: 0, idleMs: 0, passCount: 0, blockedCount: 0, loopCount: 0, errorCount: 0, mergedUnits: 0, firstTryCount: 0, firstTryKnown: 0, fixRounds: 0, fixPassN: 0, reviewRounds: 0, unitCycleSum: 0, unitCycleCount: 0, fixAfterMergeCount: 0, reviewedUnits: 0, reviewedReviewRounds: 0, reviewedFixAfterMergeCount: 0, families: new Map() }));
    if (a.jobKind === "reviewer") {
      const counts = (g.failCounts ??= emptyFailCounts());
      const run = failCounts.get(a.agentId);
      if (run) for (const key of Object.keys(counts)) counts[key] += run[key];
    }
    g.runs += 1;
    g.turns += a.turns;
    g.inputTokens += a.inputTokens;
    g.outputTokens += a.outputTokens;
    g.costUsd += a.costUsd;
    g.workingMs += a.workingMs;
    g.idleMs += a.idleMs;
    if (a.pass) g.passCount += 1;
    if (a.blocked) g.blockedCount += 1;
    if (a.loop) g.loopCount += 1;
    g.errorCount += a.errors ?? 0;
    const fam = familyKeyOf(a.family);
    const fg = getOrSet(g.families, fam, () => ({ family: fam, runs: 0, units: 0, reviewedUnits: 0, turns: 0, costUsd: 0, firstTryPassCount: 0, firstTryKnown: 0 }));
    fg.runs += 1;
    fg.turns += a.turns;
    fg.costUsd += a.costUsd;
  }
  yield;
  const agentById = new Map(agents.map((a) => [a.agentId, a])); // agentId = log file name, unique
  for (const u of merged) {
    if (!u.implementerAgentId) continue;
    const a = agentById.get(u.implementerAgentId);
    if (!a) continue;
    const ft = unitFirstTry(u);
    // usa-68: a split unit adds fractionally to each share's profile row (weights sum to 1: units over profiles == merged units)
    const parts = u.implementerShares?.length > 1 ? u.implementerShares.map((s) => ({ a: agentById.get(s.agentId), w: s.share })).filter((x) => x.a) : [];
    const wsum = parts.reduce((n, x) => n + x.w, 0);
    const list = parts.length > 1 && wsum > 0 ? parts.map((x) => ({ a: x.a, w: x.w / wsum })) : [{ a, w: 1 }];
    for (const { a: pa, w } of list) {
      const g = profileMap.get(profileKey(pa));
      if (!g) continue;
      g.mergedUnits += w;
      if (ft !== null) { g.firstTryKnown += w; if (ft) g.firstTryCount += w; } // usa-60: unknown outcomes are not first-try PASSes
      g.reviewRounds += u.reviewRounds * w;
      if (u.unitCycleMs !== null) { g.unitCycleSum += u.unitCycleMs * w; g.unitCycleCount += w; }
      if (u.fixAfterMerge) g.fixAfterMergeCount += w;
      const fg = g.families.get(familyKeyOf(pa.family));
      if (fg) {
        fg.units += w;
        if (ft !== null) { fg.firstTryKnown += w; if (ft) fg.firstTryPassCount += w; }
      }
    }
  }
  // usa-60 (idea-988): fix rounds by the fixer's own profile row: spawns after the unit's first FAIL, and how often the next verdict passed.
  for (const u of merged) {
    for (const f of u.fixSpawns ?? []) {
      const a = agentById.get(f.agentId);
      const g = a ? profileMap.get(profileKey(a)) : null;
      if (!g) continue;
      g.fixRounds += 1;
      if (f.next === "PASS") g.fixPassN += 1;
    }
  }
  // idea-300: attribute reviewed (merged) units to reviewer rows — reviewer cost per reviewed unit, review rounds, fix-after-merge.
  for (const u of merged) {
    if (!u.reviewerAgentId) continue;
    const a = agentById.get(u.reviewerAgentId);
    if (!a) continue;
    const g = profileMap.get(profileKey(a));
    if (!g) continue;
    g.reviewedUnits += 1;
    g.reviewedReviewRounds += u.reviewRounds;
    if (u.fixAfterMerge) g.reviewedFixAfterMergeCount += 1;
    const fg = g.families.get(familyKeyOf(a.family));
    if (fg) fg.reviewedUnits += 1;
  }
  const byProfile = [...profileMap.values()].map((g) => {
    const isReviewer = g.jobKind === "reviewer";
    const r6 = (n) => Math.round(n * 1e6) / 1e6; // usa-68: fractional units carry float noise
    const mergedUnits = isReviewer ? g.reviewedUnits : r6(g.mergedUnits);
    return {
      provider: g.provider, model: g.model, stakes: g.stakes, jobKind: g.jobKind, profile: g.profile, role: g.role,
      runs: g.runs, turns: g.turns, avgTurnsPerRun: g.runs ? Math.round((g.turns / g.runs) * 100) / 100 : 0,
      costPerRun: g.runs ? g.costUsd / g.runs : null,
      tokensPerRun: g.runs ? Math.round((g.inputTokens + g.outputTokens) / g.runs) : 0,
      inputTokens: g.inputTokens, outputTokens: g.outputTokens, costUsd: g.costUsd,
      workingMs: g.workingMs, idleMs: g.idleMs,
      passCount: g.passCount, blockedCount: g.blockedCount, passRate: g.runs ? Math.round((g.passCount / g.runs) * 1000) / 1000 : 0,
      ...roleSuccess({ ...g, ...g.failCounts }),
      ...(isReviewer && {
        ...g.failCounts,
        passShare: g.runs > g.blockedCount ? Math.round((g.passCount / (g.runs - g.blockedCount)) * 1000) / 1000 : null,
      }),
      loopCount: g.loopCount,
      errorCount: g.errorCount,
      reviewedUnits: isReviewer ? g.reviewedUnits : 0,
      mergedUnits,
      firstTryCount: r6(g.firstTryCount),
      firstTryKnown: r6(g.firstTryKnown),
      unknownReviewUnits: isReviewer ? 0 : r6(g.mergedUnits - g.firstTryKnown),
      fixRounds: g.fixRounds,
      fixPassRate: g.fixRounds ? Math.round((g.fixPassN / g.fixRounds) * 1000) / 1000 : null,
      reviewRounds: isReviewer ? g.reviewedReviewRounds : r6(g.reviewRounds),
      avgReviewRounds: mergedUnits ? Math.round(((isReviewer ? g.reviewedReviewRounds : g.reviewRounds) / mergedUnits) * 100) / 100 : 0,
      costPerMergedUnit: mergedUnits ? g.costUsd / mergedUnits : null,
      fixAfterMergeCount: isReviewer ? g.reviewedFixAfterMergeCount : r6(g.fixAfterMergeCount),
      fixAfterMergeRate: mergedUnits ? Math.round(((isReviewer ? g.reviewedFixAfterMergeCount : g.fixAfterMergeCount) / mergedUnits) * 1000) / 1000 : 0,
      avgUnitCycleMs: g.unitCycleCount ? Math.round(g.unitCycleSum / g.unitCycleCount) : null,
      byFamily: [...g.families.values()].map((f) => {
        const fUnits = isReviewer ? f.reviewedUnits : r6(f.units);
        return {
          family: f.family,
          runs: f.runs,
          units: fUnits,
          turns: f.turns,
          costUsd: f.costUsd,
          costPerUnit: fUnits ? f.costUsd / fUnits : null,
          firstTryPassCount: r6(f.firstTryPassCount),
          firstTryKnown: r6(f.firstTryKnown),
          firstTryPassRate: f.firstTryKnown ? Math.round((f.firstTryPassCount / f.firstTryKnown) * 1000) / 1000 : null,
        };
      }).sort((a, b) => b.units - a.units || b.costUsd - a.costUsd || b.runs - a.runs || a.family.localeCompare(b.family)),
    };
  }).sort((a, b) => b.costUsd - a.costUsd || a.profile.localeCompare(b.profile) || a.role.localeCompare(b.role));

  yield;
  // per-lane v2 aggregates: working/idle time, unit cycle, fix rate, and plan cycle from handoff log entries.
  const workByLane = new Map();
  for (const a of agents) {
    const g = getOrSet(workByLane, a.lane, () => ({ workingMs: 0, idleMs: 0 }));
    g.workingMs += a.workingMs;
    g.idleMs += a.idleMs;
  }
  const unitByLane = new Map();
  for (const u of merged) {
    if (!u.lane) continue;
    const g = getOrSet(unitByLane, u.lane, () => ({ sum: 0, count: 0, fixCount: 0, mergedCount: 0 }));
    g.mergedCount += 1;
    if (u.fixAfterMerge) g.fixCount += 1;
    if (u.unitCycleMs !== null) { g.sum += u.unitCycleMs; g.count += 1; }
  }
  const mergesByLaneMs = new Map();
  for (const u of merged) if (u.lane && u.mergedAtMs !== null) getOrSet(mergesByLaneMs, u.lane, () => []).push(u.mergedAtMs);
  for (const arr of mergesByLaneMs.values()) arr.sort((a, b) => a - b);
  const handoffsByLane = new Map();
  for (const h of readHandoffs(home)) getOrSet(handoffsByLane, h.lane, () => []).push(h.ts);
  yield;
  const planByLane = new Map();
  for (const [lane, hts] of handoffsByLane) {
    const cycles = planCycles(hts, mergesByLaneMs.get(lane) ?? []);
    planByLane.set(lane, { cycles, avg: cycles.length ? Math.round(cycles.reduce((s, c) => s + c, 0) / cycles.length) : null });
  }
  const laneV2 = new Map();
  for (const lane of laneIds) {
    const work = workByLane.get(lane) ?? { workingMs: 0, idleMs: 0 };
    const cyc = unitByLane.get(lane) ?? { sum: 0, count: 0, fixCount: 0, mergedCount: 0 };
    const plan = planByLane.get(lane) ?? { cycles: [], avg: null };
    const total = work.workingMs + work.idleMs;
    laneV2.set(lane, {
      workingMs: work.workingMs, idleMs: work.idleMs,
      workPct: total ? Math.round((work.workingMs / total) * 1000) / 1000 : 0,
      avgUnitCycleMs: cyc.count ? Math.round(cyc.sum / cyc.count) : null,
      planCycleMs: plan.avg, planCycles: plan.cycles,
      fixAfterMergeCount: cyc.fixCount, fixAfterMergeRate: cyc.mergedCount ? Math.round((cyc.fixCount / cyc.mergedCount) * 1000) / 1000 : 0,
    });
  }

  const perLane = [...mergedByLane].map(([lane, us]) => {
    const rounds = us.reduce((s, u) => s + u.reviewRounds, 0);
    const cost = laneCost.get(lane) ?? 0;
    const cyc = unitByLane.get(lane) ?? { sum: 0, count: 0, fixCount: 0, mergedCount: 0 };
    return { lane, mergedUnits: us.length, reviewRounds: rounds, avgReviewRounds: Math.round((rounds / us.length) * 100) / 100, costUsd: cost, costPerMergedUnit: cost / us.length, avgUnitCycleMs: cyc.count ? Math.round(cyc.sum / cyc.count) : null, fixAfterMergeCount: cyc.fixCount, fixAfterMergeRate: cyc.mergedCount ? Math.round((cyc.fixCount / cyc.mergedCount) * 1000) / 1000 : 0 };
  }).sort((a, b) => b.mergedUnits - a.mergedUnits);

  // Recent agent errors (most recent first, capped at 10) for the usage review prompt.
  const recentErrors = agents
    .filter((a) => (a.errors ?? 0) > 0)
    .sort((a, b) => (b.lastErrorTs ?? 0) - (a.lastErrorTs ?? 0))
    .slice(0, 10)
    .map((a) => ({
      agentId: a.agentId,
      profile: a.profile,
      provider: a.provider,
      role: a.role,
      lane: a.lane,
      message: a.lastError ?? "",
      errors: a.errors,
      ...(a.model && a.model !== "unknown" ? { model: a.model } : {}),
      ...(a.lastStopCause ? { stoppedBy: a.lastStopCause } : {}),
    }));

  yield;
  const acceptedUnitAccounting = yield* acceptedUnitAccountingSteps({ merged, agents, workerIndex, acctExtras, rows, aggAgents, scoped: !!(since || until || squad), nowMs: now(), logTokens: (mergedSrc ?? mergedRawAll).logTokens ?? new Set(), ledgerNames: new Set(readUsageLedger(homeDir).filter((r) => r.kind === "unit" && typeof r.unit === "string" && r.unit).map((r) => r.unit.toLowerCase())) });
  yield;
  const acctBySha = new Map(acceptedUnitAccounting.units.map((r) => [r.sha, r]));
  for (const u of merged) { // per-unit breakdown rides the unit row (legacy fields untouched)
    const r = acctBySha.get(u.sha);
    if (r) u.acct = { v: ACCOUNTING_VERSION, status: r.status, reviewShared: r.reviewShared ?? 0, roles: Object.fromEntries(Object.entries(r.roles).map(([k, t]) => [k, { runs: t.runs, turns: t.turns, inputTokens: t.inputTokens, outputTokens: t.outputTokens, freshInputTokens: t.freshInputTokens, cacheReadTokens: t.cacheReadTokens, cacheWriteTokens: t.cacheWriteTokens, unknownRuns: t.unknownRuns }])) };
  }
  // ---- usa-10: durable ledger sync + fold archived entries (units/days absent from raw), then benchmark rollups.
  // Exports only read the ledger. A squad view would archive partial data.
  if (!squad && !forExport) {
    const snapshot = buildLedgerSnapshot(merged, rows, aggAgents);
    yield;
    syncUsageLedger(homeDir, snapshot, now, { excluded: mergedExcluded }); // its read + append stay in one step
  }
  yield;
  const ledger = readUsageLedger(homeDir);
  yield;
  const rawShas = new Set(mergedRawAll.map((u) => u.sha));
  const rawDays = new Set(rows.map((r) => r.day));
  // Fold only when the raw source is present but partial: units when git returned a (non-empty) bounded log whose older
  // merges fell off MAX_COMMITS, days when agent logs were pruned (respect the since/until day filter like rows do).
  // usa-54: a row the re-fold marked `excluded` (a back-merge / branch-to-branch merge, not a unit) stays in the file but never folds.
  // Fold only when git returned a non-empty bounded log (even if the current Squad had no merges in that window):
  // never revive stale/archived rows when git returns no merges or throws (test contract: providers-catalog.test.mjs:357).
  // Excluded rows (usa-54) stay in the file but never fold.
  const foldedUnits = mergedRawAll.length > 0
    ? ledger.filter((r) => r.kind === "unit" && r.sha && !r.excluded && !rawShas.has(r.sha) && (!squadTarget || ledgerRowSquad(r) === squadTarget))
    : [];
  const foldedDays = squad ? [] : ledger.filter((r) => r.kind === "day" && r.day && !rawDays.has(r.day) && (!since || r.day >= since) && (!until || r.day <= until));
  for (const r of foldedUnits) {
    merged.push({
      sha: r.sha, unit: r.unit ?? null, code: null, reviewRounds: r.reviewRounds ?? 0,
      mergedAt: r.ts ?? null, mergedAtMs: toMs(r.ts), firstBranchCtMs: null, subject: "",
      locAdded: r.locAdded ?? 0, locDeleted: r.locDeleted ?? 0, filesChanged: r.filesChanged ?? 0,
      ...(!hasCompleteLoc(r) && { locIncomplete: true }),
      lane: r.lane ?? null, laneSource: r.lane ? (r.laneSource && r.laneSource !== "none" ? r.laneSource : "ledger") : "none", squad: ledgerRowSquad(r), repo: r.repo ?? null,
      implementerProfile: r.implementerProfile ?? null, implementerProvider: r.implementerProvider ?? null, implementerAgentId: null, ...(Array.isArray(r.implementerShares) ? { implementerShares: r.implementerShares } : {}),
      // usa-58: ledger rows keep the profile, not the run id, so they can never count as attributed: say why (every miss carries a reason)
      attributionMiss: r.implementerProfile ? "ledger-archived-no-agent" : "ledger-archived-unattributed",
      implementerModel: r.implementerModel ?? null, implementerFamily: r.implementerFamily ?? null, implementerArm: r.implementerArm ?? null, implementerArmReason: r.implementerArmReason ?? null, stakes: r.stakes ?? null, reviewerFamily: r.reviewerFamily ?? null,
      costUsd: r.costUsd ?? null, inputTokens: r.inputTokens ?? 0, outputTokens: r.outputTokens ?? 0, turns: r.turns ?? 0,
      reviewVerdicts: r.reviewVerdicts ?? 0, firstReviewVerdict: r.firstReviewVerdict ?? null, ...(r.anyFailVerdict ? { anyFailVerdict: true } : {}), reviewSource: r.reviewSource ?? undefined, reviewVerdictOrigin: r.reviewVerdictOrigin ?? null, fixRounds: r.fixRounds ?? 0, fixProfiles: r.fixProfiles ?? [],
      workflowMode: r.workflowMode ?? "unattributed", unitCycleMs: r.cycleMs ?? null, fixAfterMerge: !!r.fixedAfterMerge,
      dispatchBurstSize: r.dispatchBurstSize ?? null, dispatchBurstAll: r.dispatchBurstAll ?? null,
      stageTimes: r.stageTimes ?? null, reviewerFamilyOutcome: r.reviewerFamilyOutcome ?? null, verdictFormatFails: r.verdictFormatFails ?? null,
      ...(r.acct ? { acct: r.acct } : {}),
      fromLedger: true,
    });
  }
  const foldedDayRows = foldedDays.map((r) => ({ day: r.day, turns: r.turns ?? 0, costUsd: r.costUsd ?? 0, inputTokens: r.inputTokens ?? 0, outputTokens: r.outputTokens ?? 0, freshInputTokens: r.freshInputTokens ?? 0, cacheReadTokens: r.cacheReadTokens ?? 0, cacheWriteTokens: r.cacheWriteTokens ?? 0 }));
  let totalsFinal = totals;
  if (foldedDayRows.length) {
    totalsFinal = { ...totals };
    for (const d of foldedDayRows) addStats(totalsFinal, d);
  }
  const byDayFinal = by("day");
  if (foldedDayRows.length) for (const d of foldedDayRows) byDayFinal.push({ day: d.day, ...addStats(zeroStats(), d) });
  yield;
  const byWorkflow = buildByWorkflow(merged, agentById);
  yield;
  const measuredCohorts = matchedCohorts({ merged, agentById, since, until, historyAvailable: merged.length > 0 && agentById.size > 0 });
  yield;
  // Raw and ledger units are already Squad-filtered. Share the inclusive UTC window
  // between provider families and Savings, leaving the historical merge list intact.
  const dated = !!(since || until);
  let unknownMergeDate = false;
  const windowUnits = dated ? merged.filter((u) => {
    const day = u.mergedAtMs === null ? null : dayOf(u.mergedAtMs);
    if (!day) {
      unknownMergeDate = true;
      return false;
    }
    return !(since && day < since) && !(until && day > until);
  }) : merged;
  for (const u of windowUnits) {
    if (!u.implementerProvider) continue;
    const ft = unitFirstTry(u);
    for (const p of unitParts(u, null)) { // usa-68: a split unit credits each share's own provider/family and spend
      const fam = familyKeyOf(p.family);
      const prov = p.provider ?? u.implementerProvider;
      const pfKey = `${prov}|${fam}`;
      const pf = getOrSet(providerFamily, pfKey, () => ({ provider: prov, family: fam, runs: 0, units: 0, turns: 0, costUsd: 0, implementerCostUsd: 0, costUnits: 0, firstTryPassCount: 0, firstTryKnown: 0 }));
      pf.units += p.w;
      if (!u.implementerShared) {
        pf.costUnits += p.w;
        if (u.fromLedger && Number.isFinite(p.cost)) pf.implementerCostUsd += p.cost;
      }
      if (ft !== null) { pf.firstTryKnown += p.w; if (ft) pf.firstTryPassCount += p.w; }
    }
  }
  for (const pf of providerFamily.values()) for (const k of ["units", "costUnits", "firstTryPassCount", "firstTryKnown"]) pf[k] = Math.round(pf[k] * 1e6) / 1e6;
  const providerFamiliesByProvider = new Map();
  for (const f of providerFamily.values()) {
    getOrSet(providerFamiliesByProvider, f.provider, () => []).push({
      family: f.family,
      runs: f.runs,
      units: f.units,
      turns: f.turns,
      costUsd: f.costUsd,
      implementerCostUsd: f.implementerCostUsd,
      costUnits: f.costUnits,
      costPerUnit: f.costUnits ? f.implementerCostUsd / f.costUnits : null,
      firstTryPassCount: f.firstTryPassCount,
      firstTryKnown: f.firstTryKnown,
      firstTryPassRate: f.firstTryKnown ? Math.round((f.firstTryPassCount / f.firstTryKnown) * 1000) / 1000 : null,
    });
  }
  for (const list of providerFamiliesByProvider.values()) {
    list.sort((a, b) => b.units - a.units || b.costUsd - a.costUsd || b.runs - a.runs || a.family.localeCompare(b.family));
  }
  yield;
  const ledgerCoverage = assessLedgerCoverage(ledger, { since, until, merged: windowUnits });
  const gapByDay = new Map(ledgerCoverage.gapDays.map((g) => [g.day, g]));
  for (const d of byDayFinal) {
    const gap = gapByDay.get(d.day);
    if (!gap) continue;
    d.coverageGap = true;
    d.coverageReasons = gap.reasons;
    if (gap.reasons.includes("loc-incomplete")) d.locIncomplete = true;
  }
  const savings = buildSavings(windowUnits, totalsFinal, lanes, agents, rows, { dated, unknownMergeDate, coverage: ledgerCoverage });
  yield;
  const cohortsCoverage = dated ? assessLedgerCoverage(ledger, { merged }) : ledgerCoverage; // idea-3531 L4: cohorts span all history
  const cohorts = buildCohorts(merged, cohortsCoverage);
  const burstCohorts = buildBurstCohorts(merged);
  yield;
  const floor = buildFloor(merged, agents, totalsFinal);
  yield;
  const compactEvents = readCompactStepEvents(home, { squad, laneTeams });
  const lifeCapEvents = readCompactLifeCapEvents(home, { squad, laneTeams });
  yield;

  // ---- usa-24: Squad filter + autonomy scorecard (bySquad always compares every Squad, unfiltered)
  const rawEntries = yield* autonomyEntriesSteps(home, laneTeams);
  const entries = rawEntries.map((e) => ({ ...e, squad: canonSquad(e.squad) }));
  yield;
  const backfilledLaneBySha = new Map();
  for (const u of merged) if (u.sha && u.lane) backfilledLaneBySha.set(u.sha, { lane: u.lane, squad: u.squad ?? null });
  const autonomyMerged = yield* mapSteps(mergedRawAll, (u) => {
    const bf = backfilledLaneBySha.get(u.sha) ?? (u.lane ? null : backfillLane(u, null));
    const lane = u.lane ?? bf?.lane ?? null;
    const sq = canonSquad(backfilledSquadOf(u, bf));
    const out = reviewOutcomeOf(u);
    return { squad: sq, lane, mergedAtMs: tsMs(u.mergedAt), reviewRounds: out.reviewRounds, reviewVerdicts: out.verdicts.length, reviewSource: out.reviewSource, firstReviewVerdict: out.firstReviewVerdict, ...(out.anyFailVerdict ? { anyFailVerdict: true } : {}) };
  });
  const autonomyAgents = yield* mapSteps(allAgentSquads, ({ st, squad: sq }) => { const a = agentV2(st, ""); return { squad: canonSquad(sq), turns: a.turns, costUsd: a.costUsd }; });
  yield;
  const squads = [...new Set([...laneTeams.values(), ...entries.map((e) => e.squad), ...autonomyAgents.map((a) => a.squad), ...autonomyMerged.map((u) => u.squad)].filter(Boolean))].sort();
  yield;
  const autonomy = yield* buildAutonomySteps({ entries, squads, squad: canonSquad(squad), merged: autonomyMerged, agents: autonomyAgents });
  yield;
  const { spawnStorms, spawnFanOut } = computeSpawnStorms(agents);
  yield;
  const leadLongTurns = buildLeadLongTurns(allAgentSquads, leadLongThreshold);
  yield;
  const turnTriggers = buildTurnTriggers(agentStates);
  yield;
  const postHandoffCost = buildPostHandoffCost(agentStates);
  yield;
  const readyTime = buildReadyTime(agents);
  yield;
  const bootSize = yield* bootSizesSteps(home, { since, until });
  yield;

  const limitInputs = readLimitInputs(home, now());
  const { limits: limitRows, credits: creditRows, creditThresholdUsd } = limitInputs;
  const providers = buildProviderOverview({ ...limitInputs, agents, rows, providerFamilies: providerFamiliesByProvider, merged, readyTime, home: homeDir, now: now(), probed: probeSeen, since, until });
  yield;
  const planScores = buildPlanScores(entries, { now: now(), squad, roleByAgent: new Map(allAgentSquads.map((a) => [a.agentId, a.st.role])) });
  yield;
  const compaction = buildCompaction(agents, floor, compactEvents, lifeCapEvents);
  yield;
  const lifecyclePerDay = readLifecyclePerDay(home, now(), { squad, laneTeams }); // usa-131 idea-2881
  yield;
  const daySnapshot = squad ? buildLedgerSnapshot(merged, [...aggAll.values()].sort((a, b) => b.day.localeCompare(a.day) || b.costUsd - a.costUsd), aggAgentsAll) : buildLedgerSnapshot(merged, rows, aggAgents);
  yield;
  const cheapPool = buildCheapPool({ ledger, runnerDays: daySnapshot.filter((r) => r.kind === "day"), subscriptions: usageSubscriptions(home), limits: limitRows, now: now(), since, until, squad });
  yield;
  const routingHealth = buildRoutingHealth({ agents, merged, now: now(), since, until });
  yield;
  const { spawnHygiene, templateDrift } = yield* usageLogSignalsSteps(home, { sinceMs: now() - 7 * 86400_000, squad }); // idea-2743: same 7d window as the rest of routing health
  yield;
  const result = {
    squad, squads, autonomy, gitSource,
    [USAGE_REVIEW_SCOPE]: { since, until },
    ...(meteredSpend && { meteredSpend, [EXPORT_SCOPE]: { since, until, weekStartDay, weekEndDay, weekEnd } }),
    ...(reviewVerdictEvidence && { reviewVerdictEvidence }),
    providers,
    planScores,
    note: "Cost is summed from turn_done.costUsd; token counts come from adapter usage events and are 0 for logs that have none.",
    files: seen.size,
    totals: totalsFinal,
    byProvider: by("provider").map((p) => ({ ...p, byFamily: providerFamiliesByProvider.get(p.provider) ?? [] })),
    byModel: by("model"),
    byLane: by("lane"),
    byDay: byDayFinal,
    rows,
    limits: withPoolAgents(limitRows, agents),
    credits: creditRows,
    creditThresholdUsd,
    quotaAlerts: activeQuotaAlerts(limitRows, home, { now: now() }),
    byRole: [...roleMap.values()].map(withAvg).sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role)).map((r) => {
      // Pool on the same evidence denominator as the selected profile basis.
      const gs = byProfile.filter((p) => p.role === r.role && p.successRate !== null);
      const basis = gs.find((p) => p.successBasis === "implementer-first-try-pass") ? "implementer-first-try-pass" : gs[0]?.successBasis;
      const use = gs.filter((p) => p.successBasis === basis);
      const num = basis === "implementer-first-try-pass" ? use.reduce((t, p) => t + p.firstTryCount, 0) : use.reduce((t, p) => t + p.failsConfirmed, 0);
      const den = basis === "implementer-first-try-pass" ? use.reduce((t, p) => t + p.firstTryKnown, 0) : use.reduce((t, p) => t + p.failsConfirmed + p.failsFalse, 0);
      return { ...r, successRate: den ? Math.round((num / den) * 1000) / 1000 : null, successBasis: den ? basis : "no-signal" };
    }),
    lanes: lanes.map((l) => ({ ...l, ...(laneV2.get(l.lane) ?? {}) })),
    laneRole: lrRows,
    coordination: split(lrRows),
    merged: { units: merged, perLane },
    ledgerCoverage,
    attributionCoverage,
    acceptedUnitAccounting: (({ units: unitRows, ...rest }) => ({ ...rest, unitRows }))(acceptedUnitAccounting), // usa-128 E1
    loops: { threshold: LOOP_TURN_THRESHOLD, flagged: loops.sort((a, b) => b.turns - a.turns) },
    byProfile,
    spawnStorms,
    spawnFanOut,
    leadLongTurns,
    turnTriggers,
    postHandoffCost,
    readyTime,
    compaction,
    lifecyclePerDay,
    bootSize,
    recentErrors,
    byWorkflow,
    measuredCohorts,
    savings,
    cheapPool,
    cohorts,
    burstCohorts,
    floor,
    routing: { routeChangedAt, ...routingHealth, spawnHygiene, templateDrift },
  };
  if (!squad) maybeScheduleUsageReview(result, home, usageReview ?? {}); // the periodic review always audits the full rollup
  return { ...result, usageReview: usageReviewState(home, result, usageReview ?? {}) };
}

// Keep the exact subscription cutoff with the metered buckets through cache hits and object spreads.
const EXPORT_SCOPE = Symbol("usage export scope");

// Match @per's W1_SCORECARD.md baseline. Both audit libraries default to all history.
const SCORECARD_BASELINE = "2026-12-01";
const SCORECARD_TTL_MS = 10 * 60_000;
const scorecardCache = new Map();
const providerIdSet = new Set(PROVIDER_IDS);
const ACTUAL_COST_UNSET = "actual $: unset (owner enters plan prices)";

function meteredPoolOfRun(provider, model) {
  const rowId = providerRowId(provider, providerIdSet);
  const sub = subAccountOfRun(rowId, provider, model);
  if (sub?.billing === "api") return sub.pool ?? spawnFamily(provider, model);
  // Legacy runner logs can name the API account as the provider directly.
  const legacy = !sub && PROVIDER_SUB_ACCOUNTS[rowId]?.find((entry) => entry.billing === "api" && entry.credit === provider);
  return legacy ? legacy.pool ?? rowId : null;
}

function exportScorecards({ home, since, until, now }, clock) {
  const key = JSON.stringify([home, since, until]);
  const cached = scorecardCache.get(key);
  if (cached && clock() < cached.expiresAt) return cached.promise;
  for (const [key, entry] of scorecardCache) {
    if (clock() >= entry.expiresAt) scorecardCache.delete(key);
  }
  if ([...scorecardCache.values()].filter((entry) => entry.expiresAt === Infinity).length >= 2) {
    throw Object.assign(new Error("Usage export scorecards are busy. Try again shortly."), { status: 503 });
  }
  const entry = { expiresAt: Infinity };
  entry.promise = new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./usage-export-worker.mjs", import.meta.url), {
      workerData: { home, since, until: until ?? now + 1, now },
      execArgv: [],
    });
    const timeout = setTimeout(() => {
      reject(Object.assign(new Error("Usage export scorecard scan timed out. Try a shorter date range."), { status: 503 }));
      void worker.terminate();
    }, 120_000);
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Usage export scorecard worker exited (${code})`));
    });
  }).then((value) => {
    entry.expiresAt = clock() + SCORECARD_TTL_MS;
    return value;
  }, (error) => {
    scorecardCache.delete(key);
    throw error;
  });
  scorecardCache.set(key, entry);
  return entry.promise;
}

const HISTORICAL_EXPORT_NOTE = `For until dates before the scorecard baseline (${SCORECARD_BASELINE}), supply an explicit since date on or before until.`;
const TOTALS_NOTE = "Totals count usage by activity date, including work on units that have not merged.";
const DATED_SAVINGS_NOTE = "Savings uses spend in this window and units merged in it, including their added and deleted lines. Parallel speedup uses all history.";

function exportRange(from, to) {
  if (!from && !to) return "all history";
  if (from === to) return `${from} (UTC)`;
  if (from && to) return `${from} through ${to} (UTC, inclusive)`;
  return `${from ? `since ${from}` : `through ${to}`} (UTC, inclusive)`;
}

function exportScope(label, window) {
  return window ? `${label} · ${exportRange(window.since, window.until)}` : label;
}

function exportSquadLabel(home, squad) {
  if (!squad) return "all Squads";
  const { data } = readJsonFileWithBom(usageTeamsFile(home), { rewriteBom: false, recordWarning: false });
  const name = Array.isArray(data?.teams) ? data.teams.find((team) => team?.id === squad)?.name : null;
  return (typeof name === "string" && name.trim().replace(/\s+/g, " ")) || `Squad ${squad}`;
}

function markdownHeadingText(text) {
  return text.replace(/\s+/g, " ").replace(/[\\`*_[\]<>&~:#|.@]/g, "\\$&");
}

// Server observers refresh against the full home, never a date/squad slice.
const usageRefreshListeners = new Set();
export function onUsageRefresh(listener) {
  usageRefreshListeners.add(listener);
  return () => usageRefreshListeners.delete(listener);
}

/** Build the benchmark payload. Date filters use inclusive UTC days. */
export async function getUsageExport({ home, since, until, now = Date.now, usageReview, markdown = false, ...opts } = {}) {
  home = resolve(home || vibesquadHome());
  const snapshot = now();
  const day = (value) => {
    if (!value) return undefined;
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed) || dayOf(parsed) !== value) {
      throw Object.assign(new Error("Expected YYYY-MM-DD usage export dates"), { status: 400 });
    }
    return parsed;
  };
  const scorecardStart = day(since || SCORECARD_BASELINE);
  const endDay = day(until);
  const end = endDay === undefined ? undefined : endDay + 86400_000;
  if (scorecardStart >= (end ?? snapshot + 1)) {
    const message = !since && end !== undefined
      ? HISTORICAL_EXPORT_NOTE
      : `Usage export since (default ${SCORECARD_BASELINE} for scorecards) must precede the end of the window`;
    throw Object.assign(new Error(message), { status: 400 });
  }
  const { meteredSpend, ...usage } = await getUsageAsync({
    ...opts, home, since, until, now: () => snapshot, forExport: true, includeReviewVerdictEvidence: !markdown,
    usageReview: { ...usageReview, suppressSchedule: true },
  });
  // Trust is a current, all-history snapshot. A date or Squad filter must never hide a reset.
  const [scorecards, earnedTrust] = await Promise.all([
    exportScorecards({ home, since: scorecardStart, until: end, now: snapshot }, now),
    markdown ? undefined : readEarnedTrust(home),
  ]);
  const { data } = readJsonFileWithBom(settingsPath(home), { rewriteBom: false, recordWarning: false });
  for (const notify of usageRefreshListeners) notify(home);
  const subscriptions = new Map(normalizeUsageSubscriptions(data?.usage?.subscriptions).map((entry) => [entry.pool, entry]));
  const { weekStartDay, weekEndDay, weekEnd } = usage[EXPORT_SCOPE];
  const scope = { ...usage[EXPORT_SCOPE], label: exportSquadLabel(home, usage.squad) };
  const actualCostByPool = SUBSCRIPTION_POOL_IDS.map((pool) => {
    const subscription = subscriptions.get(pool);
    const meteredSpendUsd = meteredSpend.get(pool) ?? 0;
    const paidUsd = subscription && Date.parse(subscription.since) <= weekEnd
      ? subscription.usdPerMonth * (12 / 52) + meteredSpendUsd
      : null;
    return { pool, meteredSpendUsd, paidUsd, note: paidUsd === null ? ACTUAL_COST_UNSET : null };
  });
  return {
    ...usage, ...scorecards, earnedTrust, actualCostByPool, paidWeek: { weekStartDay, weekEndDay },
    [EXPORT_SCOPE]: scope,
    note: usage.note + ` Totals and Savings cover ${exportScope(scope.label, scope)}. ${TOTALS_NOTE}`
      + (since || until ? ` ${DATED_SAVINGS_NOTE}` : "")
      + " savings.actualCostUsd is API-equivalent. Weekly paidUsd includes the amortized subscription and metered API spend."
      + " paidWeek and actualCostByPool cover all Squads even with a Squad filter."
      + " paidWeek covers seven inclusive UTC dates (YYYY-MM-DD) ending on the rollup day or until, whichever is earlier."
      + ` ${HISTORICAL_EXPORT_NOTE}`,
  };
}

/** One-click benchmark export as Markdown (GET /__vibesquad/providers/usage-export?format=md). */
export function usageToMarkdown(u) {
  const lines = [];
  const t = u.totals ?? {};
  lines.push("# VibeSquad usage benchmark");
  lines.push(`Exported ${new Date().toISOString()}`);
  lines.push("");
  const { since, until, weekStartDay, weekEndDay } = u[EXPORT_SCOPE] ?? {};
  const label = u[EXPORT_SCOPE]?.label ?? (u.squad ? `Squad ${u.squad}` : "all Squads");
  const scope = exportScope(markdownHeadingText(label), u[EXPORT_SCOPE]);
  const globalScope = u.squad ? " (all Squads)" : "";
  lines.push(`## Totals — ${scope}`);
  lines.push(`- turns: ${t.turns ?? 0}`);
  lines.push(`- API-equivalent cost: $${round2(t.costUsd ?? 0)}`);
  lines.push(`- tokens: ${t.inputTokens ?? 0} in / ${t.outputTokens ?? 0} out`);
  if (Array.isArray(u.gitSource) && u.gitSource.length) {
    const refs = u.gitSource.filter((g) => g?.sha).map((g) => `${g.repo ? `${g.repo}: ` : ""}${g.ref ?? "HEAD"}@${String(g.sha).slice(0, 12)}${g.locIncomplete ? " (LOC incomplete)" : ""}`);
    if (refs.length) lines.push(`- git refs: ${refs.join("; ")}`);
  }
  if (u[EXPORT_SCOPE]) {
    lines.push("", TOTALS_NOTE);
    if (!since) lines.push("", HISTORICAL_EXPORT_NOTE);
  }
  const reviewers = (u.byProfile ?? []).filter((row) => row.failsConfirmed !== undefined);
  if (reviewers.length) {
    lines.push("", `## Reviewer FAIL precision — ${scope}`);
    for (const row of reviewers) lines.push(`- ${markdownHeadingText(row.profile)} (${markdownHeadingText(row.provider)}): ${reviewerPrecisionText(reviewerPrecisionInput(row))}`);
  }
  if (u.ledgerCoverage?.hasGap) {
    lines.push("", "## Coverage gaps");
    lines.push(`- ${u.ledgerCoverage.note}`);
    for (const g of u.ledgerCoverage.gapDays) {
      const counts = g.archivedUnits === null ? `effective ${g.effectiveUnits}` : `archived ${g.archivedUnits} / effective ${g.effectiveUnits}`;
      const locNote = g.locIncompleteUnits ? `, incomplete LOC ${g.locIncompleteUnits}` : "";
      lines.push(`- ${g.day}: ${g.reasons.join(", ")} (${counts}${locNote})`);
    }
  }
  if (u.actualCostByPool) {
    lines.push("", `## Actual paid by pool${globalScope} — weekly subscription share + metered API`);
    if (weekStartDay && weekEndDay) lines.push(`- week: ${exportRange(weekStartDay, weekEndDay)}`);
    for (const row of u.actualCostByPool) {
      lines.push(`- ${row.pool} — ${row.note ?? `$${round2(row.paidUsd)}`} (metered API: $${round4(row.meteredSpendUsd)})`);
    }
  }
  // Keep the bounds from the cached audit, even when exported again minutes later.
  const windowLine = ({ since, untilExclusive }) => `- window: since \`${since}\`, untilExclusive \`${untilExclusive}\``;
  if (u.trust) {
    lines.push("", `## Trust audit${globalScope}`, windowLine(u.trust.window), `- reopened judgments: ${u.trust.reopenedJudgments.total}`, `- repeated clarifications: ${u.trust.repeatedClarifications}`);
  }
  if (u.w1) {
    lines.push("", `## Workflow #1 scorecard${globalScope}`, windowLine(u.w1.window), `- starting cohort: ${u.w1.startingCohort}`, `- Done PASS: ${u.w1.donePassCount}`, `- pushed: ${u.w1.pushedCount}`);
  }
  const s = u.savings;
  if (s) {
    lines.push("");
    lines.push(`## Savings vs solo workflow — ${scope}`);
    if (since || until) lines.push(DATED_SAVINGS_NOTE);
    lines.push(`- routed usage (API-equivalent): $${round2(s.actualCostUsd)}`);
    lines.push(`- routing saved: $${round2(s.routingSavingsUsd ?? 0)} vs all-Opus $${round2(s.soloOpusBaselineUsd ?? 0)}${s.routingSavingsPct === null ? "" : ` (${Math.round(s.routingSavingsPct * 100)}%)`}`);
    lines.push(`- context tokens saved: ${s.contextSavingsTokens} (monolithic baseline ${s.monolithicBaselineTokens})`);
    lines.push(`- parallel speedup: ${s.parallelSpeedup === null ? "-" : `${s.parallelSpeedup}x`}`);
    lines.push(`- $/unit: ${s.costPerMergedUnit === null ? "-" : `$${round2(s.costPerMergedUnit)}`} | $/100 LOC: ${s.costPer100Loc === null ? "-" : `$${round2(s.costPer100Loc)}`}`);
    if (s.ratioNote) lines.push("", s.ratioNote);
  }
  const cheap = u.cheapPool;
  if (cheap) {
    lines.push("", "## Cheap-pool savings (per ISO week)");
    lines.push(`- pools: ${cheap.pools.join(", ")}; baseline ${cheap.baseline} (Claude ${cheap.rates.claude.model} $${cheap.rates.claude.freshIn}/${cheap.rates.claude.out} per Mtok, GPT $${cheap.rates.gpt.freshIn}/${cheap.rates.gpt.out})`);
    lines.push("", "| week | peak daily agents (not distinct weekly) | runs | tokens | actual $ | Claude-equiv $ | GPT-equiv $ | saved $ | first-try PASS | reviewed units |", "|---|---|---|---|---|---|---|---|---|---|");
    const d = (v) => (v === null || v === undefined ? "-" : v);
    for (const w of cheap.weeks) lines.push(`| ${w.week}${w.partial ? " (partial)" : ""}${w.coverage?.daysMissingPoolSplit ? ` (${w.coverage.daysMissingPoolSplit} day(s) lack pool split)` : ""} | ${d(w.peakDailyAgents)} | ${d(w.runs)} | ${d(w.tokens)} | ${d(w.actualUsd)} | ${d(w.claudeEquivUsd)} | ${d(w.gptEquivUsd)} | ${d(w.savedUsd)} | ${d(w.firstTryPassRate)}${w.smallSample && w.n ? " (small sample)" : ""} | ${w.reviewedUnits} |`);
    if (cheap.poolLimits.length) lines.push(`- pool limits: ${cheap.poolLimits.map((l) => `${l.pool} ${l.window} ${l.usedPct}%`).join(", ")}`);
    lines.push(`- pricing: ${cheap.weeks.map((w) => `${w.week} ${w.pricing ?? "-"}`).join(", ")}`);
    lines.push("", cheap.note);
    if (cheap.scope?.activity === "all-squads") lines.push(`- scope: runs/tokens/$ come from per-day ledger rows that cannot be split by Squad, so they cover all Squads; first-try PASS covers ${cheap.scope.passRate} only.`);
    if (cheap.scope?.since || cheap.scope?.until) lines.push(`- cheap-pool range: ${cheap.scope.since ?? "start"} to ${cheap.scope.until ?? "now"} (UTC dates)`);
  }
  const f = u.floor;
  if (f) {
    lines.push("");
    lines.push("## Clean-run floor & waste");
    lines.push(`- clean: $${f.cleanCostUsd}${f.cleanShare === null ? "" : ` (${Math.round(f.cleanShare * 100)}%)`}`);
    lines.push(`- rework (extra review rounds r2+, overhead only): $${f.reworkCostUsd}`);
    lines.push(`- loops/abandoned (merged loops: turns past threshold only): $${f.loopAndAbandonedCostUsd}`);
    lines.push(`- post-merge fixes: $${f.fixAfterMergeCostUsd}`);
    lines.push(`- restart/handoff (catch-up overhead only): $${f.restartOverheadCostUsd}`);
  }
  const c = u.cohorts;
  if (c?.recent?.units) {
    lines.push("");
    lines.push("## Cohort trend (last vs prior)");
    if (c.comparisonHeld) lines.push(`- comparison held: incomplete unit coverage on ${(c.gapDays ?? []).join(", ")}`);
    lines.push(`- first-try PASS: ${c.recent.firstTryPassRate ?? "-"} vs ${c.prior?.firstTryPassRate ?? "-"} (Δ${c.delta?.firstTryPassRate ?? "-"})`);
    lines.push(`- rev rounds/unit: ${c.recent.avgReviewRounds} vs ${c.prior?.avgReviewRounds ?? "-"} (Δ${c.delta?.avgReviewRounds ?? "-"})`);
    lines.push(`- cost/unit: $${c.recent.costPerUnit} vs $${c.prior?.costPerUnit ?? "-"} (Δ${c.delta?.costPerUnit ?? "-"})`);
    lines.push(`- tokens/unit: ${c.recent.tokensPerUnit} vs ${c.prior?.tokensPerUnit ?? "-"}`);
    lines.push(`- fix rate: ${c.recent.fixAfterMergeRate} vs ${c.prior?.fixAfterMergeRate ?? "-"}`);
  }
  const bw = u.byWorkflow ?? [];
  if (bw.length) {
    lines.push("");
    lines.push("## A/B workflow comparison");
    lines.push("| mode | units | 1st-pass | rev/unit | $/unit | $/100LOC | tok/unit | fix rate |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const w of bw) lines.push(`| ${w.workflowMode} | ${w.units} | ${w.firstTryPassRate ?? "-"} | ${w.avgReviewRounds} | ${w.costPerUnit ?? "-"} | ${w.costPer100Loc ?? "-"} | ${w.tokensPerUnit} | ${w.fixAfterMergeRate} |`);
  }
  const pl = u.merged?.perLane ?? [];
  if (pl.length) {
    lines.push("");
    lines.push("## Per lane");
    lines.push("| lane | merged | cost/unit | fix rate |");
    lines.push("|---|---|---|---|");
    for (const l of pl) lines.push(`| ${l.lane} | ${l.mergedUnits} | $${l.costPerMergedUnit} | ${l.fixAfterMergeRate} |`);
  }
  const stageUnits = (u.merged?.units ?? []).filter((x) => x.stageTimes !== undefined);
  if (stageUnits.length) { // usa-129 (idea-2835): per-unit stage times; "-" = no source (never estimated)
    const cov = stageCoverage(stageUnits);
    lines.push("");
    lines.push("## Unit stage times (idea-2835)");
    lines.push(`- coverage over ${cov.units} units: ${Object.entries(cov.stages).map(([k, n]) => `${k} ${n}`).join(" | ")} | reviewer outcome ${cov.withReviewerOutcome} | verdict-format fails known ${cov.withVerdictFormatFails} (total ${cov.verdictFormatFailsTotal})`);
    lines.push("- tests_done and tryable have no recorded source today (always -); plan_done = lane handoff before the implementer started; live = first completed restart containing the merge (- when restart history does not reach back far enough)");
    lines.push("| unit | plan_done | impl_done | review_done | tests_done | tryable | live | reviewer rounds | fmt fails |");
    lines.push("|---|---|---|---|---|---|---|---|---|");
    for (const x of stageUnits.slice().sort((a, b) => (b.mergedAtMs ?? 0) - (a.mergedAtMs ?? 0)).slice(0, 10)) {
      const st = x.stageTimes ?? {};
      const rf = (x.reviewerFamilyOutcome ?? []).map((r) => `${r.family ?? "?"}:${r.verdict}`).join(" > ");
      lines.push(`| ${markdownHeadingText(String(x.unit ?? x.sha).slice(0, 60))} | ${["plan_done", "impl_done", "review_done", "tests_done", "tryable", "live"].map((k) => st[k] ?? "-").join(" | ")} | ${markdownHeadingText(rf) || "-"} | ${x.verdictFormatFails ?? "-"} |`);
    }
  }
  const au = u.autonomy;
  if (au) {
    lines.push("");
    lines.push(`## Autonomy scorecard${u.squad ? ` (${markdownHeadingText(u.squad)})` : ""}`);
    const o = au.ownerTouches, st = au.stalls, pa = au.planAutonomy;
    lines.push(`- owner touches: ${o.total} (needs-you ${o.needsYou}, you ${o.you}, xsquad input ${o.xsquadInput}) | per unit ${o.perMergedUnit ?? "-"} | units/touch ${o.unitsPerOwnerTouch ?? "-"} | per handoff ${o.perHandoff ?? "-"}`);
    lines.push(`- unassisted merge streak: current ${au.unassistedStreak.current}, longest ${au.unassistedStreak.longest}`);
    lines.push(`- stalls: ${st.total} (blockers ${st.blockers}, FAIL runs ${st.failRuns}) | median unblock ${st.medianUnblockMs ?? "-"}ms | p90 ${st.p90UnblockMs ?? "-"}ms`);
    lines.push(`- plan autonomy: ${pa.handoffs} handoffs -> ${pa.mergedUnits} units (${pa.unitsPerHandoff ?? "-"}/handoff) | avg plan cycle ${pa.avgPlanCycleMs ?? "-"}ms`);
    if (au.bySquad.length) {
      lines.push("");
      lines.push(AUTONOMY_UNITS_PER_TOUCH_NOTE);
      lines.push("| squad | merged | turns | cost | 1st-pass | rev/unit | $/unit | touches | units/touch | longest streak | stalls | median unblock ms |");
      lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
      for (const r of au.bySquad) lines.push(`| ${r.squad} | ${formatMergedCount(r)} | ${r.turns} | $${round2(r.costUsd)} | ${r.firstTryPassRate ?? "-"} | ${r.avgReviewRounds ?? "-"} | ${r.costPerUnit === null ? "-" : `$${round2(r.costPerUnit)}`} | ${r.ownerTouches} | ${r.unitsPerOwnerTouch ?? "-"} | ${r.longestUnassistedStreak} | ${r.stalls} | ${r.medianUnblockMs ?? "-"} |`);
    }
  }
  const pv = u.providers ?? [];
  if (pv.length) {
    const usd = (n) => `$${round2(n)}`;
    lines.push("");
    lines.push("## Providers");
    lines.push("| provider | status | live | spend today | spend 7d | $/unit | 1st-pass | reviews given/received | failovers in/out | limits |");
    lines.push("|---|---|---|---|---|---|---|---|---|---|");
    for (const p of pv) lines.push(`| ${p.label} (${p.id}) | ${p.status} | ${p.agents.live} | ${usd(p.spendTodayUsd)} | ${usd(p.spend7dUsd)} | ${p.costPerUnit === null ? "-" : usd(p.costPerUnit)} | ${p.firstTryPassRate ?? "-"} | ${p.reviews.given}/${p.reviews.received} | ${p.failovers.in}/${p.failovers.out} | ${p.limits.length ? p.limits.map((l) => `${l.pool ? `${l.pool} ` : ""}${l.window} ${l.usedPct}%`).join(", ") : "-"} |`);
  }
  const rtg = u.routing;
  if (rtg?.roleProvider7d?.length || rtg?.failovers?.length || Object.keys(rtg?.reviewMatrix ?? {}).length) {
    lines.push("");
    lines.push("## Routing health");
    if (rtg.roleProvider7d?.length) {
      lines.push("| role | provider | runs 7d | cost | turns |");
      lines.push("|---|---|---|---|---|");
      for (const g of rtg.roleProvider7d) lines.push(`| ${g.role} | ${g.provider} | ${g.runs} | $${round2(g.costUsd)} | ${g.turns} |`);
    }
    const mx = Object.entries(rtg.reviewMatrix ?? {});
    if (mx.length) {
      lines.push("");
      lines.push("Review matrix (writer -> reviewer: units):");
      for (const [w, r] of mx) lines.push(`- ${w}: ${Object.entries(r).map(([k, n]) => `${k} ${n}`).join(", ")}`);
    }
    if (rtg.failovers?.length) {
      lines.push("");
      lines.push(`Failovers (newest ${Math.min(rtg.failovers.length, 20)} of ${rtg.failoverTotals?.total7d ?? rtg.failovers.length}, 7d):`);
      for (const f of rtg.failovers.slice(0, 20)) lines.push(`- ${f.at} ${f.lane ?? "-"} ${f.role} ${f.why}: ${f.from ?? "?"} -> ${f.to}`);
    }
  }
  const rt = u.readyTime;
  if (rt?.overall?.count) {
    const sec = (ms) => (ms === null || ms === undefined ? "-" : `${round2(ms / 1000)}s`);
    const o = rt.overall;
    lines.push("");
    lines.push("## Ready time (spawn -> first response)");
    lines.push(`- runner spawn ${rt.baseline.runnerSpawnMedianMs}ms vs Paseo ${rt.baseline.paseoSpawnMedianMs}ms`);
    lines.push(`- 1st response median/p90: ${sec(o.medianFirstResponseMs)}/${sec(o.p90FirstResponseMs)} incl queue, ${sec(o.medianFirstResponseExclQueueMs)}/${sec(o.p90FirstResponseExclQueueMs)} excl | queued ${o.queuedCount}/${o.count}`);
    lines.push("| provider | runs | 1st resp excl Q med/p90 | 1st resp incl Q med/p90 | 1st text excl Q med/p90 | queue wait med/p90 |");
    lines.push("|---|---|---|---|---|---|");
    for (const g of rt.byProvider) lines.push(`| ${g.provider} | ${g.count} | ${sec(g.medianFirstResponseExclQueueMs)}/${sec(g.p90FirstResponseExclQueueMs)} | ${sec(g.medianFirstResponseMs)}/${sec(g.p90FirstResponseMs)} | ${sec(g.medianReadyExclQueueMs)}/${sec(g.p90ReadyExclQueueMs)} | ${sec(g.medianQueuedMs)}/${sec(g.p90QueuedMs)} |`);
  }
  const cp = u.compaction;
  const lifeCapTotal = Object.values(cp?.lifeCapCount ?? {}).reduce((x, y) => x + y, 0);
  if (cp && (cp.runs || cp.attempts || cp.handoffRuns || lifeCapTotal)) {
    lines.push("");
    lines.push("## Compaction vs handoff");
    lines.push(`- compactions: ${cp.runs} | $${round2(cp.totalCostUsd)} total, ${cp.avgCostUsd === null ? "-" : `$${round2(cp.avgCostUsd)}`} avg | ${cp.totalTokens} tokens | saved ${cp.tokensSaved}`);
    lines.push(`- handoffs: ${cp.handoffRuns} | avg $${cp.avgHandoffCostUsd === null ? "-" : round2(cp.avgHandoffCostUsd)} | restart overhead $${round2(cp.restartOverheadCostUsd)}`);
    lines.push(`- outcomes: ${cp.attempts} attempts (${cp.okRate === null ? "-" : `${Math.round(cp.okRate * 100)}%`} ok) | ok ${cp.okCount} / failed ${cp.failedCount} / timeout ${cp.timeoutCount} / still-over ${cp.stillOverCount}`);
    if (lifeCapTotal) lines.push(`- life-cap crossings (fell to handoff, not attempts): ${lifeCapTotal} (${Object.entries(cp.lifeCapCount).map(([k, n]) => `${k} x${n}`).join(", ")})`);
    lines.push(`- ok cost: mean $${cp.meanOkCostUsd === null ? "-" : round2(cp.meanOkCostUsd)} | failed $${round2(cp.failedCostUsd)}`);
    lines.push(`- token drop (ok): median ${cp.medianBeforeTokens ?? "-"} -> ${cp.medianAfterTokens ?? "-"}${cp.medianDropPct === null ? "" : ` (${Math.round(cp.medianDropPct * 100)}%)`}`);
    lines.push(`- successor 1st turn: $${cp.meanSuccessorFirstTurnCostUsd === null ? "-" : round2(cp.meanSuccessorFirstTurnCostUsd)} | predecessor wrap-up: $${cp.meanPredecessorWrapUpCostUsd === null ? "-" : round2(cp.meanPredecessorWrapUpCostUsd)} | handoff overhead $${cp.meanHandoffOverheadCostUsd === null ? "-" : round2(cp.meanHandoffOverheadCostUsd)}`);
  }
  const bs = u.bootSize ?? [];
  if (bs.length) {
    lines.push("");
    lines.push("## Boot size (chars / est tokens per spawn)");
    lines.push("| role | provider | lane | n | avg chars | p90 chars | avg tok | p90 tok | avg sys/plugin/artifact/brief/first |");
    lines.push("|---|---|---|---|---|---|---|---|---|");
    for (const b of bs) lines.push(`| ${b.role} | ${b.provider} | ${b.lane} | ${b.count} | ${b.avgChars} | ${b.p90Chars} | ${b.avgEstTok} | ${b.p90EstTok} | ${BOOT_PARTS.map((p) => b.avgParts[p]).join("/")} |`);
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------- HTTP
/** Handles /__vibesquad/providers*. Writes (settings/usage-review POST) are owner-gated by the caller (vibesquad-api.mjs). */
export async function handleProvidersApi(req, res, { sendJson, readBody, home, usageReview, ...probeOpts }) {
  try {
    const url = new URL(req.url, "http://x");
    const sub = url.pathname.slice("/__vibesquad/providers".length).replace(/^\/+|\/+$/g, "");
    const opts = { home, refresh: url.searchParams.get("refresh") === "1", ...probeOpts };
    if (sub === "settings") {
      if (req.method === "GET") return sendJson(res, 200, { ok: true, path: settingsPath(home), runner: loadRunnerSettings(home) });
      if (req.method === "POST" || req.method === "PUT") {
        const body = await readBody(req);
        return sendJson(res, 200, { ok: true, runner: saveRunnerSettings(body?.runner ?? body, home) });
      }
      return sendJson(res, 405, { error: "method not allowed" });
    }
    if (sub === "usage-review") {
      if (req.method === "GET") {
        return sendJson(res, 200, { ok: true, usageReview: usageReviewState(home, undefined, usageReview ?? {}) });
      }
      if (req.method === "POST" || req.method === "PUT") {
        const body = await readBody(req);
        if (body?.interval !== undefined && !USAGE_REVIEW_INTERVALS.includes(body.interval)) {
          return sendJson(res, 400, { ok: false, error: `bad interval "${body.interval}"` });
        }
        if (body?.interval !== undefined) saveRunnerSettings({ usageReview: { interval: body.interval } }, home);
        let usage;
        if (body?.runNow === true && !usageReviewInFlight) {
          // Compute the usage snapshot with the scheduled check suppressed, so a manual Run-now is always recorded as manual.
          usage = await getUsageAsync({ home, git: probeOpts.git, usageReview: { ...usageReview, suppressSchedule: true } });
          runUsageReview({ home, trigger: "manual", usage, runOpus: usageReview?.runOpus, runGemini: usageReview?.runGemini, now: usageReview?.now }).catch((e) => {
            console.error(`usage-review: manual run failed: ${e?.message ?? e}`);
          });
        }
        return sendJson(res, 200, { ok: true, usageReview: usageReviewState(home, usage, usageReview ?? {}) });
      }
      return sendJson(res, 405, { error: "method not allowed" });
    }
    if (sub === "usage-export") {
      if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
      const format = url.searchParams.get("format") ?? "json";
      if (format !== "md" && format !== "json") return sendJson(res, 400, { error: `bad format "${format}"` });
      const usage = await getUsageExport({ home, markdown: format === "md", since: url.searchParams.get("since") || undefined, until: url.searchParams.get("until") || undefined, squad: url.searchParams.get("squad") || undefined, leadLongThreshold: url.searchParams.get("leadLongThreshold") ?? undefined, git: probeOpts.git, usageReview });
      if (format === "json") return sendJson(res, 200, { ok: true, exportedAt: new Date().toISOString(), ...usage });
      return sendJson(res, 200, { ok: true, markdown: usageToMarkdown(usage) });
    }
    if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
    if (sub === "") return sendJson(res, 200, await getProviders(opts));
    if (sub === "offered-models") {
      const lists = await probeModelLists({ refresh: opts.refresh, execImpl: probeOpts.modelExecImpl ?? probeOpts.execImpl, resolveImpl: probeOpts.resolveImpl, ...(probeOpts.modelTimeout ? { timeout: probeOpts.modelTimeout } : {}) });
      const catalog = buildCatalog({ home });
      const out = {};
      for (const [id, cat] of Object.entries(catalog)) {
        out[id] = { models: cat.models, probed: Boolean(MODEL_LIST_COMMANDS[id]), source: lists[id]?.source ?? "static", at: lists[id]?.at ?? null, ...(lists[id]?.error ? { error: lists[id].error } : {}) };
      }
      return sendJson(res, 200, { ok: true, providers: out });
    }
    if (sub === "models") return sendJson(res, 200, await getModels(url.searchParams.get("provider") ?? "", opts));
    if (sub === "modes") return sendJson(res, 200, await getModes(url.searchParams.get("provider") ?? "", opts));
    // Light route for the banner poll: limits.jsonl + the alert state only, no usage fold.
    if (sub === "quota-alerts") {
      const limits = readLimits(home);
      return sendJson(res, 200, { quotaAlerts: activeQuotaAlerts(limits, home), tripwireAlerts: activeTripwireAlerts(home, { limits }) });
    }
    if (sub === "usage-limits") return sendJson(res, 200, getUsageLimits({ home }));
    if (sub === "usage") {
      const full = await getUsageAsync({ home, since: url.searchParams.get("since") || undefined, until: url.searchParams.get("until") || undefined, squad: url.searchParams.get("squad") || undefined, leadLongThreshold: url.searchParams.get("leadLongThreshold") ?? undefined, git: probeOpts.git, usageReview });
      if (url.searchParams.get("summary") === "1") {
        const { note, files, totals, byProvider, byModel, byLane, byDay } = full;
        return sendJson(res, 200, { note, files, totals, byProvider, byModel, byLane, byDay });
      }
      return sendJson(res, 200, full);
    }
    return sendJson(res, 404, { error: "not found" });
  } catch (err) {
    // idea-242 L1: an fs fault (settings write/rename, usage scan) names the host path; it goes to the server log only.
    // Our own path-free refusals (SETTINGS_UNREADABLE) and body errors (413 / bad JSON) keep their message.
    if (err?.code === "SETTINGS_UNREADABLE") return sendJson(res, 409, { error: String(err.message) });
    if (err?.status === 400 || err?.status === 413 || err?.status === 503) return sendJson(res, err.status, { error: String(err.message ?? err) });
    if (err instanceof SyntaxError) return sendJson(res, 400, { error: err.message });
    console.warn(`[vibesquad] providers ${req.method} ${String(req.url ?? "").split("?")[0]} failed: ${err?.message ?? err}`);
    return sendJson(res, 500, { error: "providers request failed; see the server log" });
  }
}
