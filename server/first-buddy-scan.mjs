import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BOOT_CONTEXT_BUDGET } from "./boot-roster.mjs";
import { isOpenInboxCard, readInboxCards } from "./inbox.mjs";
import { ideaWords, isFreshPinBrief, openIdeaOfBrief } from "./pin-ideas.mjs";
import { defangPromptFences } from "./write-guards.mjs";

/** The scan may use at most this share of BOOT_CONTEXT_BUDGET beyond the brief itself. */
export const FIRST_SCAN_BUDGET = BOOT_CONTEXT_BUDGET;
const MAX_PATHS = 15;
const MAX_COMMITS = 5;
const MAX_CARDS = 8;
const FILE_CAP = 1200;

const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n)}...` : String(s));

function readIfPresent(path, cap) {
  try {
    if (!existsSync(path)) return "";
    return clip(readFileSync(path, "utf8").trim(), cap);
  } catch {
    return "";
  }
}

function git(cwd, args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 4000, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
}

/**
 * First Buddy of a fresh lane: the brief is still the pin template and no Buddy of this lane ever ran
 * (`hasFormerBuddy`), and it is not a hub lane. Restarts and existing lanes return false.
 */
export function isFirstBuddyBoot({ summaryContent, hasFormerBuddy = false, isHub = false }) {
  return !isHub && !hasFormerBuddy && isFreshPinBrief(summaryContent);
}

/**
 * The boot-path gate (server/brainstorm.mjs): scan only a fresh pin lane's first Buddy. Not for auto restarts, restarts of an
 * existing Buddy (agentId other than start-brainstorm), lanes with a former-brainstorm in the roster, hub lanes, or briefs with
 * any recorded decision / in-flight line.
 */
export function shouldFirstBuddyScan({ reason = "", agentId = "", liveForBoot = null, teamId = "", laneId = "", isHub = false, summaryContent = "" }) {
  if (String(reason).startsWith("auto")) return false;
  const same = (x, y) => String(x ?? "").toLowerCase() === String(y ?? "").toLowerCase();
  const hasFormerBuddy =
    agentId !== "start-brainstorm" ||
    (Array.isArray(liveForBoot) &&
      liveForBoot.some((a) => {
        const l = (a?.agent ?? a)?.labels ?? {};
        // Any Buddy of the lane (live or former) means this is not the first: a closed Buddy whose reopen failed is still "brainstorm".
        return (l.role === "former-brainstorm" || l.role === "brainstorm") && same(l.lane, laneId) && same(l.team, teamId) && (a?.agent ?? a)?.id !== agentId;
      }));
  return isFirstBuddyBoot({ summaryContent, hasFormerBuddy, isHub });
}

/**
 * Bounded, read-only, no-network lane scan for a fresh lane's first Buddy. Returns "" when nothing useful is found.
 * `inboxCards` / `baseHome` let callers and tests inject the inbox. Never throws.
 */
export function buildFirstBuddyScan({ summaryContent, laneId, cwd, rootDir, teamId = "", creator = "", budget = FIRST_SCAN_BUDGET, inboxCards, baseHome, runGit = git } = {}) {
  try {
    const idea = openIdeaOfBrief(summaryContent);
    const words = [...new Set(ideaWords(idea))].filter((w) => w.length >= 3).slice(0, 8);
    const root = cwd || rootDir || ".";
    const parts = [];

    parts.push(`Creating request${creator ? ` (from ${clip(creator, 60)})` : ""}, verbatim:\n${idea || "(none)"}`);

    const spec = readIfPresent(join(root, "docs", "lanes", laneId, "SPEC.md"), FILE_CAP);
    const tasks = readIfPresent(join(root, "docs", "lanes", laneId, "TASKS.json"), FILE_CAP);
    if (spec) parts.push(`docs/lanes/${laneId}/SPEC.md:\n${spec}`);
    if (tasks) parts.push(`docs/lanes/${laneId}/TASKS.json:\n${tasks}`);

    let cards = [];
    try {
      cards = inboxCards ?? readInboxCards(baseHome);
    } catch {}
    const open = (Array.isArray(cards) ? cards : [])
      .filter(
        (c) =>
          c &&
          isOpenInboxCard(c) &&
          String(c.laneId ?? "").toLowerCase() === String(laneId).toLowerCase() &&
          (!c.teamId || !teamId || String(c.teamId).toLowerCase() === String(teamId).toLowerCase()),
      )
      .slice(0, MAX_CARDS)
      .map((c) => `- ${c.id ?? "?"}: ${clip(c.title ?? c.text ?? "", 140)}`);
    if (open.length) parts.push(`Open inbox cards for this lane:\n${open.join("\n")}`);

    if (words.length) {
      const files = runGit(root, ["ls-files"]).split("\n").filter(Boolean);
      const paths = files.filter((f) => words.some((w) => f.toLowerCase().includes(w))).slice(0, MAX_PATHS);
      if (paths.length) parts.push(`Repo paths matching the request (git ls-files):\n${paths.map((p) => `- ${p}`).join("\n")}`);
      const log = runGit(root, ["log", "-300", "--format=%h %s"]).split("\n").filter(Boolean);
      const commits = log.filter((l) => words.some((w) => l.toLowerCase().includes(w))).slice(0, MAX_COMMITS);
      if (commits.length) parts.push(`Recent commits on the same words:\n${commits.map((c) => `- ${clip(c, 140)}`).join("\n")}`);
    }

    if (!idea && parts.length <= 1) return ""; // nothing to ground on: no scan, no 3-unit tail
    const head = "Lane scan (read-only, built at boot; no network):";
    let out = defangPromptFences([head, ...parts].join("\n\n"));
    if (out.length > budget) out = `${out.slice(0, Math.max(0, budget - 40))}\n[...scan truncated to budget]`;
    return out;
  } catch {
    return "";
  }
}
