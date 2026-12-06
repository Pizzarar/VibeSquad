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

/** VibeSquad-generic words that appear in nearly every brief and ground nothing (on top of ideaWords' stop words). */
export const SCAN_STOPLIST = new Set(
  "lead leads merge restart buddy lane agent vs tiny flag first running commit confirm".split(" "),
);
/** A word matching more than this share of ls-files (or of commit subjects) is too generic to ground on. */
export const GENERIC_WORD_SHARE = 0.25;
/** Below this many items the share is noise (2 commits: 1 hit = 50%), so the rarity rule is not applied. */
const MIN_SAMPLE = 8;
const CODE_DIRS = ["server/", "cli/", "src/", "test/"];

const wordsOf = (text) => [...new Set(ideaWords(text))].filter((w) => w.length >= 3 && !SCAN_STOPLIST.has(w));

/** Token match, not substring: "cli" must not hit "client". A token equals the word, its plural, or (word >= 5 chars) extends it. */
const tokens = (text) => String(text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const hasWord = (toks, w) => toks.some((t) => t === w || t === `${w}s` || (w.length >= 5 && t.startsWith(w)));

/** Words that match at most GENERIC_WORD_SHARE of `items` (lowercased strings); all words when the sample is tiny. */
function groundingWords(words, items) {
  if (items.length < MIN_SAMPLE) return words;
  return words.filter((w) => items.filter((i) => hasWord(tokens(i), w)).length <= items.length * GENERIC_WORD_SHARE);
}

/** A word is rare when it matches fewer than this share of ls-files (paths) or of the last commit subjects (commits). */
export const RARE_WORD_SHARE = 0.02;
/** A word seen in at most one item is always rare: 2% of a tiny list rounds to nothing. */
const isRare = (w, items) => {
  const n = items.filter((i) => hasWord(tokens(i), w)).length;
  return n <= 1 || n < items.length * RARE_WORD_SHARE;
};
export const COMMIT_SAMPLE = 500;

/**
 * Precision over recall: list a path only when it hits >=2 distinct request words, or its basename hits one RARE word.
 * Score: basename hit 3, directory-segment hit 1. Ties: code dirs first, then alphabetical. Empty when nothing qualifies.
 */
export function rankPaths(files, words, max = MAX_PATHS) {
  const lowered = files.map((f) => f.toLowerCase());
  const rare = new Set(words.filter((w) => isRare(w, lowered)));
  const scored = [];
  for (let i = 0; i < files.length; i++) {
    const lower = lowered[i];
    const base = tokens(lower.slice(lower.lastIndexOf("/") + 1));
    const dirs = tokens(lower.slice(0, lower.lastIndexOf("/") + 1));
    let score = 0;
    let hits = 0;
    let rareBase = false;
    for (const w of words) {
      if (hasWord(base, w)) {
        score += 3;
        hits++;
        if (rare.has(w)) rareBase = true;
      } else if (hasWord(dirs, w)) {
        score += 1;
        hits++;
      }
    }
    if (hits >= 2 || rareBase) scored.push({ f: files[i], score, code: CODE_DIRS.some((d) => lower.startsWith(d)) ? 0 : 1 });
  }
  scored.sort((a, b) => b.score - a.score || a.code - b.code || (a.f < b.f ? -1 : a.f > b.f ? 1 : 0));
  return scored.slice(0, max).map((x) => x.f);
}

/** Commits need >=2 distinct non-generic request words, at least one rare among the subjects; own idea ids excluded. */
export function rankCommits(log, words, ownIdeas = [], max = MAX_COMMITS) {
  const lines = log.filter((l) => !ownIdeas.some((id) => l.toLowerCase().includes(id))).slice(0, COMMIT_SAMPLE);
  const subj = lines.map((l) => l.toLowerCase());
  const rare = new Set(words.filter((w) => isRare(w, subj)));
  const out = [];
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const toks = tokens(subj[i]);
    const hits = words.filter((w) => hasWord(toks, w));
    if (hits.length >= 2 && hits.some((w) => rare.has(w))) out.push(lines[i]);
  }
  return out;
}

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
    const words = wordsOf(idea).slice(0, 8);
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
      const pathWords = groundingWords(words, files.map((f) => f.toLowerCase()));
      const paths = pathWords.length ? rankPaths(files, pathWords) : [];
      if (paths.length) parts.push(`Repo paths matching the request (git ls-files):\n${paths.map((p) => `- ${p}`).join("\n")}`);
      const log = runGit(root, ["log", `-${COMMIT_SAMPLE}`, "--format=%h %s"]).split("\n").filter(Boolean);
      const ownIdeas = [...new Set([...String(summaryContent ?? "").matchAll(/idea-\d+/gi)].map((m) => m[0].toLowerCase()))];
      const commits = rankCommits(log, words, ownIdeas);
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
