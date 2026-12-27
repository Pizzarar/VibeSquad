import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Trust model (idea-3085 L4): a repo `.vibesquad/skills/*.md` recipe is repo-controlled text injected into agent prompts, so it carries
// the same trust as the repo's AGENTS.md: only open repos you trust. Recipes are instructions, never code; the home dir overrides last.
export const BUILTIN_SKILLS_PATH = "docs/skills";
const builtinRoot = fileURLToPath(new URL("..", import.meta.url));
const builtinDir = fileURLToPath(new URL("../docs/skills/", import.meta.url));
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isWithin(rootReal, targetReal) {
  const rel = relative(rootReal, targetReal);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Enumerate `.md` skill files in `dir` only when `dir` and every file are regular,
 * non-symlink entries whose resolved realpaths stay within `root` / `dir`.
 */
export function confinedSkillFiles(root, dir) {
  let realDir;
  let files;
  try {
    if (!lstatSync(dir).isDirectory()) return [];
    const realRoot = realpathSync(root);
    realDir = realpathSync(dir);
    if (!isWithin(realRoot, realDir)) return [];
    files = readdirSync(realDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!file.isFile() || !file.name.endsWith(".md")) continue;
    try {
      const filePath = join(realDir, file.name);
      const realFile = realpathSync(filePath);
      if (!lstatSync(filePath).isFile() || !isWithin(realDir, realFile)) continue;
      out.push({ name: file.name, path: realFile });
    } catch {
      continue;
    }
  }
  return out;
}

function repoFor(cwd) {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return resolve(cwd);
  }
}

function parseSkill(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!match) return null;
  const fields = Object.fromEntries([...match[1].matchAll(/^([a-z]+):[ \t]*([^\r\n]*)/gm)]
    .map(([, key, value]) => [key, value.trim()]));
  const { name, trigger, preferred } = fields;
  if (!slug.test(name ?? "") || !trigger || /[\x00-\x1f\x7f]/.test(trigger)) return null;
  const capabilities = (fields.capabilities ?? "").split(",").map(value => value.trim()).filter(Boolean);
  if (!capabilities.every(value => slug.test(value))) return null;
  return { name, trigger, capabilities, ...(preferred && { preferred }), body: match[2].trim() };
}

export function listSkills({
  cwd = process.cwd(),
  repoRoot = repoFor(cwd),
  vibesquadHome = process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad"),
} = {}) {
  const byName = new Map();
  for (const [root, dir] of [
    [builtinRoot, builtinDir],
    [repoRoot, join(repoRoot, ".vibesquad", "skills")],
    [vibesquadHome, join(vibesquadHome, "skills")],
  ]) {
    for (const file of confinedSkillFiles(root, dir)) {
      // A file may disappear while an optional override is being edited.
      let skill;
      try {
        skill = parseSkill(readFileSync(file.path, "utf8"));
      } catch { continue; }
      if (skill) byName.set(skill.name, skill);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function getSkill(name, opts) {
  return listSkills(opts).find(skill => skill.name === name) ?? null;
}

export function formatSkillIndex(skills) {
  if (!skills.length) return "";
  const prefix = "VS recipes (in-turn: vs skill show <name>): ";
  const entries = skills.map(({ name, trigger, capabilities }) =>
    `${name} — ${trigger}${capabilities.length ? ` [${capabilities.join(",")}]` : ""}`);
  const full = prefix + entries.join("; ");
  if (Buffer.byteLength(full) < 248) return full;
  const more = "more: vs skill list";
  const visible = [];
  for (const entry of entries) {
    if (Buffer.byteLength(prefix + [...visible, entry, more].join("; ")) < 248) visible.push(entry);
  }
  return prefix + [...visible, more].join("; ");
}

export async function preflightSkill(skill, opts = {}) {
  const checks = {};
  for (const capability of skill.capabilities) {
    if (capability !== "conference-seats") {
      checks[capability] = { available: false, reason: "unknown capability" };
      continue;
    }
    const { listGuestSeats } = await import("./council-ask.mjs");
    const { PROVIDERS } = await import("./provider-registry.mjs");
    const providers = opts.providers ?? PROVIDERS;
    const seats = await listGuestSeats(opts);
    const selector = skill.preferred?.toLowerCase() ?? null; // idea-3085 L3: no `preferred:` means no preference
    const matches = (provider, row) => selector != null && [provider, row.family, row.pool, row.id.toLowerCase()].includes(selector);
    const preferredSeats = seats.filter(seat =>
      providers[seat.provider].models.some(row => row.id === seat.model && matches(seat.provider, row)));
    const available = seats.filter(seat => seat.available);
    const preferredSeat = preferredSeats.find(seat => seat.available) ?? preferredSeats[0];
    const registered = Object.entries(providers).flatMap(([provider, entry]) =>
      entry.models.filter(row => matches(provider, row)).map(row => ({ provider, row })));
    const off = registered.find(({ row }) => row.status === "off");
    const preferred = preferredSeat ?? (off
      ? { provider: off.provider, model: off.row.id, available: false, reason: off.row.status }
      : { available: false, reason: selector == null ? "no preference" : "no registered Conference seat" });
    const fallbackSeats = available.filter(seat => seat !== preferredSeat);
    const recommendedSeats = preferred.available ? [preferred, ...fallbackSeats] : fallbackSeats;
    checks[capability] = { available: available.length > 0, selector, preferred, fallbackSeats, recommendedSeats };
  }
  return checks;
}

/** The `vs skill show` preflight line for the preferred seat; a recipe with no `preferred:` says so instead of printing "null". */
export function formatPreferredLine(check) {
  if (check.selector == null) return "Preferred: none (no preference)";
  const { preferred } = check;
  return `Preferred ${preferred.model ?? check.selector}: ${preferred.available ? "available" : preferred.reason}`;
}
