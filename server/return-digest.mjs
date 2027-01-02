import { join } from "node:path";
import { isOurPreview, listPreviews } from "./branch-preview.mjs";
import { projectBudget, studioBudgetLabel } from "./desk-budget.mjs";
import { collectOpenDecisions, readSquadLog } from "./decisions.mjs";
import { listEvidence } from "./evidence.mjs";
import { readInboxCards } from "./inbox.mjs";
import { isOwnerPlaytestCard, isTesterCard } from "./tester-thread.mjs";
import { listJudgments } from "./judgments.mjs";
import { PLAN_PATH_RE, planPathInText } from "./plan-log.mjs";
import { getJudgingSession, isValidProjectSlug, listVersions } from "./playable-versions.mjs";
import { probeProject } from "./storybook/api.mjs";
import { fixedCards } from "./try-builds.mjs";
import { inQuietWindow, readQuietHoursConfig } from "./quiet-hours.mjs";
import { loadRegistry, registryFault } from "./registry-resolve.mjs";
import { projectPause, readSchedulerState } from "./studio-scheduler.mjs";
import { directionOf, readTeamsConfig, vibesquadHome } from "./teams-file.mjs";
import { entryVerdict, extractVerdictLine, isTargetVerdictRecord } from "./verdict.mjs";

const DAY_MS = 24 * 60 * 60_000;
const ISO_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i;
const timeOf = value => typeof value === "number" ? value : Date.parse(value);

function webUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function playtestNoteCounts(homeDir) {
  try {
    const counts = new Map();
    for (const card of readInboxCards(homeDir)) {
      const versionId = card.telemetry?.versionId;
      if (card.intent !== "note" || !versionId || !card.teamId || !(isTesterCard(card) || isOwnerPlaytestCard(card))) continue;
      const key = JSON.stringify([card.teamId.toLowerCase(), versionId]);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return { counts, error: null };
  } catch (err) {
    const msg = `inbox.json could not be read; playtest note counts are unavailable (${err?.message ?? err})`;
    console.warn(`[vibesquad] return digest: ${msg}`);
    return { counts: null, error: msg };
  }
}

async function playableResults(team, since, options, teams, noteCounts, portfolio = false) {
  const project = team.id;
  const versions = listVersions(project, options).filter(version => timeOf(version.createdAt) > since);
  if (versions.length) {
    const session = getJudgingSession(project, options);
    const reviewVersion = session.pinnedVersionId ?? session.lastPlayedVersionId;
    const evidence = listEvidence(project, {}, options);
    const judgments = listJudgments(project, {}, options);
    // A branch build is playable only while its own server runs. The registry alone cannot tell.
    const previews = new Map(versions.some(version => version.meta?.preview)
      ? listPreviews(project, { home: options.homeDir }).filter(isOurPreview).map(preview => [preview.versionId, preview]) : []);
    const results = versions.map(version => {
      const preview = previews.get(version.versionId);
      const records = evidence.filter(record => record.versionId === version.versionId);
      const verdicts = judgments.filter(judgment => judgment.versionId === version.versionId);
      return {
        kind: "version", versionId: version.versionId, label: version.meta?.title || version.label || version.versionId,
        status: version.status, createdAt: version.createdAt,
        ...(portfolio && (noteCounts
          ? { noteCount: noteCounts.get(JSON.stringify([project.toLowerCase(), version.versionId])) ?? 0 }
          : { noteCount: null, noteCountUnavailable: true })),
        ...(preview && { branch: version.branch, commit: version.commit, fixes: fixedCards(project, version.commit, preview.repoRoot, { home: options.homeDir }) }),
        href: version.status === "ready" ? webUrl(version.meta?.playtestUrl) ?? webUrl(preview?.url) ??
          records.filter(record => record.kind === "playable" && record.status === "active")
            .map(record => webUrl(record.uri)).find(Boolean) ?? null : null,
        reviewPosition: version.versionId === reviewVersion ? session.reviewPosition : null,
        contextRefs: version.versionId === reviewVersion ? session.contextRefs : [],
        evidence: records,
        verdicts,
        rejectHistory: verdicts.filter(judgment => judgment.kind === "reject"),
      };
    });
    if (!portfolio || results.some(item => item.href)) return results;
  }

  const links = [];
  const playtest = webUrl(team.playtestUrl);
  if (playtest) links.push({ kind: "playtest", label: "Playtest", href: playtest });
  try {
    if (await probeProject(project, { rootDir: options.rootDir, teams })) {
      links.push({ kind: "storybook", label: "Storybook", href: `/?sb=${encodeURIComponent(project)}` });
    }
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  return links;
}

function meaningfulChanges(entries, since) {
  const groups = new Map();
  for (const entry of entries) {
    if (!(timeOf(entry.ts) > since) || typeof entry.text !== "string") continue;
    const text = entry.text.trim();
    if (!text) continue;
    const merge = entry.type === "merge" || (["done", "decision", "metric"].includes(entry.type) &&
      /^(?:(?:PASS|\[merge\])[:\s]+)?(?:merge[ds]?\b|merged\b)/i.test(text));
    const recorded = entry.type === "done" ? entryVerdict(entry) : null;
    if (isTargetVerdictRecord(entry) || isTargetVerdictRecord(entry.verdict) || isTargetVerdictRecord(recorded)) continue;
    if (entry.type === "done" && /^(?:TARGET-SCOPED|UNVERIFIED)\b/i.test(text)) continue;
    const unattestedReviewerText = entry.type === "done" && !recorded && (Boolean(extractVerdictLine(text)) || /\breviewer=/i.test(text));
    const pass = entry.type === "done" && (
      recorded ? recorded.verdict === "PASS" : (!unattestedReviewerText && (entry.pass === true || /\bPASS\b/.test(text)))
    );
    if (!merge && !pass) continue;
    const plan = PLAN_PATH_RE.test(entry.plan ?? "") ? entry.plan :
      planPathInText(text) || (Array.isArray(entry.refs) && entry.refs.map(planPathInText).find(Boolean)) || null;
    const key = plan?.toLowerCase() ?? null;
    if (!groups.has(key)) groups.set(key, { plan, entries: [] });
    const firstLine = text.split(/\r?\n/, 1)[0].trim();
    groups.get(key).entries.push({
      kind: merge ? "merge" : "pass", at: new Date(timeOf(entry.ts)).toISOString(), text: firstLine,
    });
  }
  return [...groups.values()];
}

// Walk the Squad log newest-first so turning the exemption off in the morning
// doesn't erase last night's setting. This reports permission, not completed work.
export function keptBuildingOvernight(config, key, entries, since, now) {
  if (!config?.enabled || config.startMin === config.endMin) return false;
  function overlaps(from, to) {
    to = Math.min(to, config.untilMs ?? Infinity);
    if (from >= to) return false;
    if (inQuietWindow(from, config.startMin, config.endMin)) return true;
    const start = Math.floor(from / DAY_MS) * DAY_MS + config.startMin * 60_000;
    return (start < from ? start + DAY_MS : start) < to;
  }
  let enabled = config.exemptSquads.includes(key);
  let end = now;
  for (const entry of entries) {
    if (entry.type !== "metric" || entry.agent !== "desk" ||
        (entry.text !== "keep-building:on" && entry.text !== "keep-building:off")) continue;
    const at = timeOf(entry.ts);
    if (!(at >= since && at <= end)) continue;
    if (enabled && overlaps(at, end)) return true;
    enabled = entry.text === "keep-building:off";
    end = at;
  }
  return enabled && overlaps(since, end);
}

export async function buildReturnDigest({ since, project, portfolio = false, rootDir, homeDir, backend, env, now = Date.now() }) {
  const cutoff = since == null ? now - DAY_MS : ISO_TIMESTAMP.test(since) ? Date.parse(since) : NaN;
  if (!Number.isFinite(cutoff)) throw Object.assign(new Error("Invalid since timestamp"), { status: 400 });
  if (project != null && !isValidProjectSlug(project)) {
    throw Object.assign(new Error("Invalid project slug"), { status: 400 });
  }

  const config = readTeamsConfig(rootDir);
  const teams = config.teams.filter(team => isValidProjectSlug(team.id));
  const selected = project == null ? teams : teams.filter(team => team.id.toLowerCase() === project.toLowerCase());
  if (project != null && selected.length === 0) throw Object.assign(new Error("Unknown project"), { status: 404 });
  const options = { rootDir, homeDir };
  const scheduler = readSchedulerState(options);
  const registry = loadRegistry(config);
  const { counts: noteCounts, error: inboxWarning } = portfolio ? playtestNoteCounts(homeDir) : { counts: null, error: null };
  let agents = [];
  try {
    agents = await backend.listAgents();
  } catch (error) {
    console.warn(`[vibesquad] return digest: agent list failed: ${error?.message ?? error}`);
  }
  const decisions = await collectOpenDecisions({ teams, selectedTeams: selected, agents, now, homeDir });
  const { config: quiet } = readQuietHoursConfig({ file: join(homeDir || vibesquadHome(), "settings.json") });
  const cards = await Promise.all(selected.map(async team => {
    const id = team.id;
    const key = id.toLowerCase();
    const [entries, playable] = await Promise.all([
      readSquadLog(join(homeDir || vibesquadHome(), "teams", id, "log.jsonl"), cutoff),
      playableResults(team, portfolio ? -Infinity : cutoff, options, teams, noteCounts, portfolio),
    ]);
    const direction = directionOf(team);
    const pause = projectPause(scheduler, registry, id);
    const projectState = Object.hasOwn(scheduler.projects ?? {}, key) ? scheduler.projects[key] : null;
    const work = Object.values(scheduler.work ?? {}).filter(item => item.project.toLowerCase() === key);
    const budget = projectBudget(scheduler, id, { env });
    const budgetTracked = Boolean(budget.cap || budget.spend);
    const stoppedAtBudget = work.some(item =>
      ["held", "evidence-ready"].includes(item.state) && item.stopReason === "spend-cap");
    const blocked = work.filter(item => item.state === "blocked").length;
    const open = decisions.filter(item => item.squad.toLowerCase() === key);
    return {
      projectId: id, name: team.name || id, playable, changes: meaningfulChanges(entries, cutoff),
      decisions: { openCount: open.length, recentCount: open.filter(item => item.ts > cutoff).length },
      status: {
        keptBuildingOvernight: keptBuildingOvernight(quiet, key, entries, cutoff, now),
        // The pause rule is projectPause's alone (W2-2 I6); posture/held/asleep are display badges read off its reasons.
        paused: pause.paused, pauseReasons: pause.reasons,
        posture: pause.reasons.some(r => r === "direction-park" || r === "posture-park") ? "park"
          : direction.priority ?? projectState?.posture ?? team.posture ?? null,
        asleep: pause.reasons.includes("asleep"),
        held: pause.reasons.some(r => r === "direction-hold" || r === "held") || work.some(item => item.state === "held"),
        ...(portfolio && { running: work.some(item => item.state === "active") }),
        blockedCount: blocked,
        budgetTracked, budget: budget.label || "not tracked yet",
        stoppedAtBudget: budgetTracked || stoppedAtBudget ? stoppedAtBudget : null,
      },
    };
  }));
  return {
    since: new Date(cutoff).toISOString(), generatedAt: new Date(now).toISOString(),
    studioBudget: studioBudgetLabel(scheduler, { env }), registryFault: registryFaultCard(registry),
    ...(inboxWarning ? { inboxWarning } : {}),
    projects: cards,
  };
}

// A whole-registry fault (W2-2 rebuild note §2) freezes allocation for every Squad, so it is ONE loud card for the
// whole digest, never one per project. The project cards still render; a colliding Squad's pause can't be read.
export function registryFaultCard(registry) {
  const fault = registryFault(registry);
  if (!fault) return null;
  const names = fault.collisions.join("; ");
  return {
    kind: "registry-fault", code: fault.code, collisions: fault.collisions,
    title: "New work is stopped for every project",
    text: `The Squad list (teams.json) has names that differ only by capital letters: ${names}. ` +
      "No new work starts anywhere until one of each pair is renamed. Work already running keeps going.",
  };
}
