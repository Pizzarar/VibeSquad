import { inspectSpawn, routingFixture } from "./fixtures/inspect-spawn.mjs";
// B3 (PLAN_MODEL_AGNOSTIC_1211, owner 12-11): Review never dead-ends. Table test over writer family x capped set for all six
// review families: a reviewer of another family is found whenever one is up; the writer's own family reviews (cross-line /
// idea-2217 self) only when every other review-chain family is capped; a same-model self-review only under the 2217 rules;
// unresolved writers fail closed; tierA never lands on a family's weakest line. Plus one hook-level non-Claude cross-line run.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CLAUDE_CROSS_LABEL, crossLineBlocker, crossLineVerdict, familyReviewLines, formatReviewWaits, parseClaudeCrossLabel, claudeCrossLabelText, reviewFamilyOf, writerFamiliesOfRun } from "../server/review-writer.mjs";
import { GROK_SUB_POOL, OPENCODE_GO_POOL, automaticRung, rungModels, REVIEW_FAMILY_IDS, ROLE_PROVIDER_CHAINS, ROUTE_POOLS, crossLineProviderOf, familyLines, routesOfFamily } from "../server/provider-registry.mjs";
import { ROUTE_OVERRIDE_LABEL, roleSpawnConfig, roleSpawnProfile, routeOverrideLabel } from "../server/spawn-route.mjs";
import { DEFAULT_TIER_LADDER, stakesTier } from "../server/stakes-ladder.mjs";
import { resolveProfileWithFailover } from "../server/provider-failover.mjs";
import { DEFAULT_PACK_PROFILES, loadProfiles } from "../server/profiles.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { recordVerdict } from "./helpers/recorded-verdict.mjs";

// Review-chain families (the ones a Review can run on) and every route a family runs on (claude = claude + agy-claude).
const CHAIN = ROLE_PROVIDER_CHAINS.review.filter(pool => DEFAULT_TIER_LADDER[pool]);
const goFamily = reviewFamilyOf(OPENCODE_GO_POOL, DEFAULT_TIER_LADDER[OPENCODE_GO_POOL].mid.model);
const CHAIN_FAMS = REVIEW_FAMILY_IDS.filter((f) => routesOfFamily(f).some((r) => CHAIN.includes(r)));
const capsOf = (fams) => [...new Set(fams.flatMap(routesOfFamily))];
const subsets = (xs) => xs.reduce((acc, x) => acc.concat(acc.map((s) => [...s, x])), [[]]);
const STAKES = ["", "mechanical", "tierA-invariant"];

/** A writer record that used the family's first review line only (another line is free at normal stakes). */
const oneLine = (fam) => {
  // A historical Flash writer leaves Neon free at all stakes.
  const l = fam === "gemini" ? "flash" : familyLines(fam).reviewLines[0];
  return l ? { models: [l], records: [[l]], modelsKnown: true } : null;
};
const route = (writer, capped, stakes, data = oneLine(writer), extra = {}) =>
  roleSpawnProfile("Review", {
    writerFamilies: [writer],
    crossLines: data ? { [writer]: data } : {},
    caps: capsOf(capped),
    stakes,
    ...extra,
  });

test("B3 table: CHAIN_FAMS are the active Review-chain families; GLM has no Review-chain route", () => {
  assert.deepEqual([...CHAIN_FAMS].sort(), ["claude", "codex", "gemini", "grok", goFamily, "minimax"].sort());
  assert.ok(REVIEW_FAMILY_IDS.includes("glm"));
  assert.deepEqual(routesOfFamily("glm"), []);
});

test("B3 table: writer family x capped set x stakes -> another family when one is up, else own-family cross-line, else wait", () => {
  let rows = 0;
  for (const writer of REVIEW_FAMILY_IDS) {
    for (const capped of subsets(CHAIN_FAMS)) {
      for (const stakes of STAKES) {
        rows++;
        const why = `writer=${writer} capped=${capped.join("+") || "none"} stakes=${stakes || "normal"}`;
        const r = route(writer, capped, stakes);
        const tier = stakesTier(stakes) ?? "mid";
        const eligibleAt = (t) => CHAIN_FAMS.filter(f => routesOfFamily(f).some(pool =>
          rungModels(DEFAULT_TIER_LADDER[pool]?.[t]).some(({ model }) =>
            reviewFamilyOf(pool, model) === f && automaticRung(pool, t, "review", model))));
        const eligible = eligibleAt(tier);
        // One cap stops every lineage on that meter.
        const upAt = (fams) => fams.filter(f => f !== writer && routesOfFamily(f).some(p => !capsOf(capped).includes(p)));
        let up = upAt(eligible);
        // idea-2951: a mechanical Review with no independent cheap route steps up to the mid tier once.
        if (!up.length && tier === "cheap") up = upAt(eligibleAt("mid"));
        if (up.length) {
          // (1) a reviewer is found whenever >= 1 other family is up, and it is one of the up families (never the writer's).
          assert.equal(r.reviewWaits, undefined, why);
          const fam = reviewFamilyOf(r.route.provider, r.profile.model);
          assert.ok(up.includes(fam), `${why}: landed ${fam} (${r.route.provider}/${r.profile.model})`);
          assert.equal(r.route.crossLine, undefined, why);
          continue;
        }
        // (2) every other chain family is capped: only the writer's own family, on its own provider, under the cross-line rule.
        const own = eligible.includes(writer) && !capped.includes(writer) && oneLine(writer);
        if (!own) {
          assert.ok(r.reviewWaits, `${why}: expected wait, got ${r.route?.provider}/${r.profile?.model}`);
          assert.equal(r.route?.crossLine, undefined, why);
          continue;
        }
        assert.equal(r.reviewWaits, undefined, why);
        const cl = r.route.crossLine;
        assert.ok(cl, why);
        assert.equal(cl.family, writer, why);
        assert.equal(reviewFamilyOf(r.route.provider, r.profile.model), writer, why);
        // The route agrees with the verdict it was judged by.
        const d = oneLine(writer);
        const v = crossLineVerdict({ family: writer, writers: [writer], writerModels: d.models, records: d.records, writerModelsKnown: true, caps: capsOf(capped), stakes, reviewerModel: r.profile.model });
        assert.ok(v.ok, `${why}: ${v.reason}`);
        assert.equal(v.mode, cl.mode, why);
        // (3) tierA never lands on the weakest line.
        if (stakes === "tierA-invariant") assert.notEqual(cl.reviewer, familyLines(writer).weakest, why);
        // (4) the writer's only line is free of nobody at tierA (it is the only tierA line for gemini/deepseek): a binding
        // self-review; at other stakes a free line exists, so the reviewer is that line (cross), never the writer's.
        if (cl.mode === "cross") assert.ok(!d.models.includes(cl.reviewer), why);
        else assert.equal(stakes, "tierA-invariant", `${why}: self while a line was free`);
      }
    }
  }
  assert.equal(rows, REVIEW_FAMILY_IDS.length * 2 ** CHAIN_FAMS.length * STAKES.length);
});

test("B3 table: Claude writer under the generic path matches the idea-1798 claudeCross route byte for byte", () => {
  for (const capped of subsets(CHAIN_FAMS)) {
    for (const stakes of STAKES) {
      for (const models of [["sonnet"], ["opus"], ["opus", "sonnet"], ["opus", "sonnet", "haiku"]]) {
        const data = { models, records: [models], modelsKnown: true };
        const a = roleSpawnProfile("Review", { writerFamilies: ["claude"], claudeCross: data, caps: capsOf(capped), stakes });
        const b = roleSpawnProfile("Review", { writerFamilies: ["claude"], crossLines: { claude: data }, caps: capsOf(capped), stakes });
        assert.deepEqual(b, a, `${capped.join("+")} ${stakes} ${models}`);
      }
    }
  }
});

test("B3 self-review rules (idea-2217) hold for every family with lines", () => {
  for (const fam of ["claude", "gemini", "deepseek", "codex"]) {
    const reviewLines = familyReviewLines(fam, "normal");
    const [x, y] = reviewLines;
    const caps = capsOf(CHAIN_FAMS.filter((f) => f !== fam));
    const v = (reviewer, opts) => crossLineVerdict({ family: fam, writers: [fam], caps, reviewerModel: reviewer, ...opts });
    const model = (line) => ({ claude: `claude-${line}-5-5`, gemini: line === "neon" ? "gemini-4-neon" : "gemini-3.8-flash", deepseek: line === "pro" ? "deepseek/deepseek-v4-pro" : "deepseek/deepseek-flash", codex: line === "main" ? "gpt-5.4" : `gpt-5.4-${line}` })[fam];
    // Sanity: the model ids name the lines.
    assert.equal(v(model(x), { writerModels: [y], records: [[y]], writerModelsKnown: true }).reviewer, x, fam);
    // Same model never reviews itself while another line is free.
    const same = v(model(x), { writerModels: [x], records: [[x]], writerModelsKnown: true });
    assert.equal(same.ok, false, fam);
    assert.match(same.reason, new RegExp(`^same-model:${x} free=`), fam);
    // A free line reviews (cross).
    assert.deepEqual([v(model(y), { writerModels: [x], records: [[x]], writerModelsKnown: true }).mode], ["cross"], fam);
    // A label naming the other line never turns the same-model refusal into a grant (labels/cwd never grant).
    assert.equal(v(model(x), { writerModels: [x, y], records: [[x]], writerModelsKnown: true }).ok, false, fam);
    // No records array: a writer line never self-reviews.
    assert.equal(v(model(x), { writerModels: [x], writerModelsKnown: true }).reason, "writer-record-unknown", fam);
    // Records that disagree wait (ambiguous-scope) once no line is free.
    const two = reviewLines.length === 2 ? [[x], [y]] : null;
    if (two) assert.match(v(model(x), { writerModels: [x, y], records: two, writerModelsKnown: true }).reason, /^ambiguous-scope/, fam);
    // One record alone covering every review line: binding self (normal stakes).
    assert.deepEqual([v(model(x), { writerModels: reviewLines, records: [reviewLines], writerModelsKnown: true }).mode], ["self"], fam);
    // Unreadable caps = uncapped: never a grant.
    assert.match(crossLineVerdict({ family: fam, writers: [fam], caps: [], reviewerModel: model(y), writerModels: [x], records: [[x]], writerModelsKnown: true }).reason, /^uncapped:/, fam);
  }
});

test("B3 tierA never lands on the weakest line for gemini, deepseek and codex (and claude)", () => {
  for (const [fam, weakModel] of [["gemini", "gemini-3.8-flash"], ["deepseek", "deepseek/deepseek-flash"], ["codex", "gpt-5.4-mini"], ["claude", "claude-haiku-5-5"]]) {
    const { weakest, reviewLines } = familyLines(fam);
    const writers = reviewLines.filter((l) => l !== weakest);
    const caps = capsOf(CHAIN_FAMS.filter((f) => f !== fam));
    const base = { family: fam, writers: [fam], caps, writerModels: writers, records: [writers], writerModelsKnown: true, reviewerModel: weakModel };
    assert.equal(crossLineVerdict({ ...base, stakes: "tierA-invariant" }).reason, `tierA-no-${weakest}`, fam);
    assert.equal(crossLineVerdict({ ...base, stakes: "tierA-security" }).reason, `tierA-no-${weakest}`, fam);
    assert.deepEqual([crossLineVerdict({ ...base, stakes: "" }).ok, crossLineVerdict({ ...base, stakes: "" }).mode], [true, "cross"], fam);
  }
});

test("B3 tierA: only a tierA review line (or a tierAArms line) reviews; codex nano, gemini carbon/argon refused (rn-f91a6592780e M1)", () => {
  // [family, reviewer model, writer lines, tierA ok?]. Opus and Fable require Tier A.
  const rows = [
    ["codex", "gpt-5.4-nano", ["pro"], false],
    ["codex", "gpt-5.4-mini", ["pro"], false],
    ["codex", "gpt-5.4", ["pro"], true],
    ["gemini", "gemini-3-carbon", ["neon"], false],
    ["gemini", "gemini-3.5-argon", ["neon"], false],
    ["gemini", "gemini-3.8-flash", ["neon"], false],
    ["deepseek", "deepseek/deepseek-flash", ["pro"], false],
    // Claude: decisions as before B3 (haiku refused; fable kept its old tierA grant).
    ["claude", "claude-haiku-5-5", ["sonnet"], false],
    ["claude", "claude-fable-5-1", ["sonnet"], true],
    ["claude", "claude-opus-5-5", ["sonnet"], true],
  ];
  for (const [fam, model, writers, tierAOk] of rows) {
    const caps = capsOf(CHAIN_FAMS.filter((f) => f !== fam));
    const base = { family: fam, writers: [fam], caps, writerModels: writers, records: [writers], writerModelsKnown: true, reviewerModel: model };
    const line = crossLineVerdict({ ...base, stakes: "" }).reviewer;
    for (const stakes of ["tierA-invariant", "tierA-security"]) {
      const v = crossLineVerdict({ ...base, stakes });
      assert.deepEqual([v.ok, v.reason, v.mode], tierAOk ? [true, "", "cross"] : [false, `tierA-no-${line}`, ""], `${fam} ${model} ${stakes}`);
    }
    for (const stakes of ["", "mechanical"]) {
      const v = crossLineVerdict({ ...base, stakes });
      const restricted = fam === "claude" && tierAOk;
      assert.deepEqual([v.ok, v.reason, v.mode], restricted ? [false, "opus-review-tierA-only", ""] : [true, "", "cross"], `${fam} ${model} ${stakes || "normal"}`);
    }
  }
});

test("B3 fail closed: unresolved writer runs and line-less families never get a same-family review", () => {
  // B6: agy's GPT pool now resolves to codex (agy-gpt-codex-family). A GPT id on a provider with no GPT row (opencode)
  // resolves to "" but counts as codex by lineage; an unknown provider counts as every family.
  assert.deepEqual(writerFamiliesOfRun({ provider: "antigravity-cli", model: "gpt-6" }), { families: ["codex"], unresolved: false });
  assert.deepEqual(writerFamiliesOfRun({ provider: "opencode", model: "gpt-6" }), { families: ["codex"], unresolved: true });
  const any = writerFamiliesOfRun({ provider: "mystery-cli", model: "m-1" });
  assert.equal(any.unresolved, true);
  assert.deepEqual([...any.families].sort(), [...REVIEW_FAMILY_IDS].sort());
  for (const fam of CHAIN_FAMS) {
    const others = CHAIN_FAMS.filter((f) => f !== fam);
    assert.equal(crossLineBlocker({ family: fam, writers: [fam], writersUnresolved: true, caps: capsOf(others) }), "writer-family-unknown", fam);
    for (const stakes of STAKES) {
      const r = route(fam, others, stakes, oneLine(fam), { writersUnresolved: true });
      assert.ok(r.reviewWaits, `${fam} ${stakes}`);
      assert.equal(r.route?.crossLine, undefined, fam);
    }
  }
  // Qwen / Llama (B6: lines now, but their routes are opencode pools, not provider ids): their work still waits once every
  // chain family is capped (no same-family fallback provider exists; a line only counts when a reviewer is pinned).
  for (const fam of ["qwen", "llama"]) assert.ok(route(fam, CHAIN_FAMS, "", null).reviewWaits, fam);
});

test("B3 formatReviewWaits names the refusing family's lines (Claude text unchanged)", () => {
  const claude = formatReviewWaits({ writer: ["claude"], pinned: "claude/claude-sonnet-5-5", crossReason: "same-model:sonnet free=opus+haiku" });
  assert.match(claude, /pin a Claude line no writer used \(opus or haiku\), or unpin\.$/);
  assert.equal(formatReviewWaits({ writer: ["claude"], pinned: "x", crossReason: "same-model:sonnet free=opus", family: "claude" }), formatReviewWaits({ writer: ["claude"], pinned: "x", crossReason: "same-model:sonnet free=opus" }));
  const gem = formatReviewWaits({ writer: ["gemini"], pinned: "antigravity-cli/gemini-4-neon", crossReason: "same-model:neon free=flash", family: "gemini" });
  assert.match(gem, /pin a Gemini line no writer used \(flash\), or unpin\.$/);
  assert.match(formatReviewWaits({ writer: ["deepseek"], waitingOn: ["claude"], crossReason: "ambiguous-scope: x", family: "deepseek" }), / DeepSeek self-review refused: ambiguous-scope: x\./);
  // The role route carries the refusing family for the hint (claude keeps the idea-2217 shape: no crossFamily key).
  const pinned = roleSpawnProfile("Review", { writerFamilies: ["gemini"], crossLines: { gemini: { models: ["neon"], records: [["neon"]], modelsKnown: true } }, caps: capsOf(["claude", "codex", goFamily, "grok"]), override: { provider: "antigravity-cli", model: "gemini-4-neon" } });
  assert.equal(pinned.reviewWaits?.kind, "pinned");
  assert.equal(pinned.reviewWaits.crossFamily, "gemini");
  assert.match(pinned.reviewWaits.crossReason, /^same-model:neon free=flash/);
});

test("B3 failover: Review - Gemini with gemini and claude capped cannot spill to direct DeepSeek", () => {
  const usage = [
    ...["antigravity-cli", "claude", "agy-claude"].map((id) => ({ id, status: "exhausted", usedPct: 100 })),
    { id: "opencode", status: "ok", usedPct: 5, remainingPct: 95 },
  ];
  for (const name of ["Review - Gemini"]) {
    const r = resolveProfileWithFailover(name, DEFAULT_PACK_PROFILES, usage);
    assert.equal(r.failedOver, false, name);
    assert.equal(reviewFamilyOf(r.profile.provider, r.profile.model), "gemini", `${name} -> ${r.profile.name}`);
  }
});

test("B3 cross-line label round-trips its family; claude labels keep the idea-1798 text", () => {
  const info = { reviewer: "carbon", mode: "cross", model: "gemini-3.8-flash", writers: ["neon"], scope: "branch", branch: "b", tip: "abc1234" };
  const gem = claudeCrossLabelText({ ...info, family: "gemini" });
  assert.match(gem, / family=gemini$/);
  assert.equal(parseClaudeCrossLabel(gem).family, "gemini");
  const cl = claudeCrossLabelText({ ...info, family: "claude" });
  assert.doesNotMatch(cl, /family=/);
  assert.equal(parseClaudeCrossLabel(cl).family, "claude");
  assert.equal(parseClaudeCrossLabel(`${cl} family=nope`), null);
});

// ---- hook level: a Gemini-written branch while claude and codex are capped -> Gemini Flash cross-line reviewer.

const UNIT = "unit-b3-gem";
const T0 = Date.parse("2026-12-06T12:00:00Z");
const MIN = 60 * 1000;
function git(cwd, args, ms) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
  if (ms !== undefined) env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = `@${Math.floor(ms / 1000)} +0000`;
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=master", ...args], { cwd, env, encoding: "utf8" }).trim();
}
function commit(cwd, name, ms) {
  writeFileSync(join(cwd, name), `${name}\n`);
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-q", "-m", name], ms);
  return git(cwd, ["rev-parse", "HEAD"]);
}

/**
 * Hook fixture: each writer has a closed run with a recorded commit on branch UNIT.
 * Claude, Codex and Go start capped by default.
 */
async function withHook(writers, fn, caps = ["claude", "agy-claude", OPENCODE_GO_POOL, "codex", GROK_SUB_POOL], availableUsage = []) {
  const dir = mkdtempSync(join(tmpdir(), "vs-b3-route-"));
  const vsHome = join(dir, ".vibesquad");
  mkdirSync(vsHome, { recursive: true });
  const teamsFile = join(vsHome, "teams.json");
  writeFileSync(teamsFile, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }), "utf8");
  const profilesPath = join(vsHome, "profiles.json");
  writeFileSync(profilesPath, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }), "utf8");
  const saved = { ...process.env };
  Object.assign(process.env, { VIBESQUAD_HOME: vsHome, VIBESQUAD_TEAMS_FILE: teamsFile, VIBESQUAD_PROFILES_PATH: profilesPath, VIBESQUAD_CAPPED_PROVIDERS_PATH: join(vsHome, "capped-providers.json") });
  const before = new Map();
  const on = new Map();
  const server = { before: (n, fn) => (before.set(n, fn), () => before.delete(n)), on: (n, fn) => (on.set(n, fn), () => on.delete(n)) };
  const cards = [];
  const logs = [];
  const usage = [...availableUsage, ...caps.map(id => ({ id, status: "exhausted", usedPct: 100 }))];
  if (!caps.includes("antigravity-cli")) usage.push({ id: "antigravity-cli", status: "ok", usedPct: 10, remainingPct: 90 });
  const cappedProviders = Object.fromEntries(caps.map(id => [id, { capped: true }]));
  const stop = createPlugin({ usageProviders: () => usage, cappedProviders, log: () => {}, queueInboxCard: async (body, scope) => (cards.push({ body, scope }), { ok: true }) })(server);
  // The hook's own log() (legacy-review-* lines) writes "[vibesquad] <msg>" to console.log / console.error.
  const keep = { log: console.log, error: console.error };
  const grab = (orig) => (...a) => {
    const t = a.map(String).join(" ");
    if (t.startsWith("[vibesquad] ")) logs.push(t.slice(12));
    else orig(...a);
  };
  console.log = grab(keep.log);
  console.error = grab(keep.error);
  try {
    const repo = join(dir, "worktrees", UNIT);
    mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-q"]);
    const base = commit(repo, "root.txt", T0 - 60 * MIN);
    git(repo, ["checkout", "-q", "-b", UNIT]);
    const agentsDir = join(vsHome, "runner", "agents");
    mkdirSync(agentsDir, { recursive: true });
    const commits = [];
    const agents = [writers].flat().map((writer, index) => {
      const start = T0 + index * 20 * MIN;
      const file = `writer-${index}.txt`;
      const id = `rn-b3-writer-${index}`;
      commits.push(commit(repo, file, start + 5 * MIN));
      writeFileSync(join(agentsDir, `${id}.jsonl`), [
        { ts: start, type: "created", cwd: repo },
        { ts: start + 4 * MIN, type: "tool", phase: "call", kind: "edit", name: `File ${file}` },
        { ts: start + 5 * MIN, type: "tool", phase: "call", kind: "execute", name: "git commit", command: "git commit -am writer" },
        { ts: start + 10 * MIN, type: "turn_done" },
      ].map(record => JSON.stringify(record)).join("\n"));
      return { id, ...writer, cwd: repo, status: "closed", title: "Impl", labels: { role: "worker", branch: UNIT } };
    });
    const tip = commits.at(-1);
    const paseo = {
      agents: {
        list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
        ref: () => ({ send: async () => {}, setLabels: async () => {}, archive: async () => {} }),
        get: async () => null,
        setLabels: async () => {},
      },
    };
    try {
      await on.get("agent.created")?.({ agent: { id: "rn-attach", labels: {}, cwd: "/tmp/none" } }, { paseo });
    } catch {
      // only the stored client matters
    }
    const create = async (config, labels, { authorized = true } = {}) => {
      const req = { config: { title: "Rev", cwd: repo, ...config }, prompt: "review this diff", labels: { team: "vibesquad", lane: "vibesquad", role: "worker", ...labels } };
      try {
        const hook = before.get("agent.create");
        return await inspectSpawn(authorized ? routingFixture(hook) : hook, req);
      } catch (e) {
        return { refused: e };
      }
    };
    const created = (agent) => on.get("agent.created")?.({ agent }, { paseo });
    const logFile = join(vsHome, "teams", "vibesquad", "log.jsonl");
    const metrics = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "metric").map((e) => e.text) : []);
    await fn({ create, created, cards, logs, metrics, repo, base, commits, tip });
  } finally {
    console.log = keep.log;
    console.error = keep.error;
    stop?.();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
}
const GEM_NEON = { provider: "antigravity-cli", model: "gemini-4-neon" };
const GEM_FLASH = { provider: "antigravity-cli", model: "gemini-3.8-flash" }; // historical flash-line writer: neon (the cheap tier) is the free line

test("B3 hook: an unresolved GPT writer permits independent normal review, Tier A still requires verified history", async () => {
  await withHook({ provider: "opencode", model: "gpt-6" }, async ({ create, metrics }) => {
    const config = { provider: "antigravity-cli" };
    const out = await create(config, { profile: "Review", stakes: "normal" });
    assert.ifError(out.refused);
    assert.equal(out.config.provider, GEM_NEON.provider);
    assert.equal(out.config.model, GEM_NEON.model);
    assert.equal(out.labels[CLAUDE_CROSS_LABEL], undefined);
    assert.ok(metrics().some(m => m.includes("review-writer=branch:codex")));
    // The separate cumulative history check runs before routing for Tier A.
    const elevated = await create({}, { profile: "Review", stakes: "tierA-invariant" }, { authorized: false });
    assert.equal(elevated.refused?.message, "Unknown Tier A writer family");
  }, ["claude", "agy-claude", OPENCODE_GO_POOL]);
});

test("B3 hook: Gemini Flash-written + independent reviewers capped -> Gemini neon-line cross-line reviewer, family label, metric, one card", async () => {
  await withHook(GEM_FLASH, async ({ create, created, cards, metrics, repo, tip }) => {
    const out = await create({ provider: "antigravity-cli" }, { profile: "Review" });
    assert.equal(out.config.provider, "antigravity-cli", JSON.stringify(out.config));
    assert.equal(out.config.model, "gemini-4-neon");
    const stamp = String(out.labels[CLAUDE_CROSS_LABEL] ?? "");
    assert.equal(stamp, `reviewer=neon mode=cross model=gemini-4-neon writers=flash scope=branch branch=${UNIT} tip=${tip} family=gemini`);
    const m = metrics();
    assert.ok(m.includes(`review-writer: cross-line family=gemini mode=cross reviewer=neon(gemini-4-neon) writers=flash scope=branch caps=claude,${OPENCODE_GO_POOL},codex,${GROK_SUB_POOL} branch=${UNIT} tip=${tip}`), m.join("\n"));
    const reviewer = { id: "rn-b3-rev", provider: "antigravity-cli", model: "gemini-4-neon", cwd: repo, title: "Rev", labels: out.labels };
    await created(reviewer);
    await created(reviewer);
    // A Claude agent carrying the gemini label queues nothing (the reviewer must be of the label's family).
    await created({ ...reviewer, id: "rn-b3-cl", provider: "claude", model: "claude-opus-5-5" });
    assert.equal(cards.length, 1, JSON.stringify(cards));
    assert.equal(cards[0].scope.source, "cross-line");
    assert.deepEqual(cards[0].scope.meta.crossLine, { family: "gemini", branch: UNIT, tip, reviewerId: "rn-b3-rev", reviewer: "neon", mode: "cross", writers: ["flash"] });
    assert.match(cards[0].body.ideas[0], /^Cross-family spot-check after merge \(B3 Gemini cross-line\)/);
  });
});

// rn-f91a6592780e m4: the non-Claude old-name paths (agent-duties idea-1517 block) and the unresolved-reviewer refusal.

test("B3 hook old name: Review - Sonnet (claude capped) on a Gemini-written branch -> Gemini cross-line route, legacy-review-cross-line", async () => {
  await withHook(GEM_FLASH, async ({ create, logs, tip }) => {
    const out = await create({ provider: "claude", model: "claude-sonnet-5-5" }, { profile: "Review - Sonnet" });
    assert.equal(out.refused, undefined, String(out.refused?.message));
    assert.equal(out.config.provider, "antigravity-cli", JSON.stringify(out.config));
    assert.equal(out.config.model, "gemini-4-neon");
    assert.ok(logs.some((l) => /^legacy-review-cross-line: family=gemini Review - Sonnet -> .* model=gemini-4-neon mode=cross$/.test(l)), logs.join("\n"));
    assert.ok(!logs.some((l) => l.startsWith("legacy-review-claude-cross:")), logs.join("\n"));
    assert.equal(String(out.labels[CLAUDE_CROSS_LABEL] ?? ""), `reviewer=neon mode=cross model=gemini-4-neon writers=flash scope=branch branch=${UNIT} tip=${tip} family=gemini`);
  });
});

test("B3 hook old name: Review - Gemini (Neon) on a Flash-written branch stays a pin (crossLegacy); on a Neon-written one it is refused", async () => {
  await withHook({ provider: "antigravity-cli", model: "gemini-3.8-flash" }, async ({ create, logs, tip }) => {
    const out = await create({ provider: "antigravity-cli", model: "gemini-4-neon" }, { profile: "Review - Gemini" });
    assert.equal(out.refused, undefined, String(out.refused?.message));
    assert.equal(out.config.provider, "antigravity-cli");
    assert.equal(out.config.model, "gemini-4-neon");
    assert.ok(!logs.some((l) => l.startsWith("legacy-review-")), logs.join("\n"));
    assert.equal(String(out.labels[CLAUDE_CROSS_LABEL] ?? ""), `reviewer=neon mode=cross model=gemini-4-neon writers=flash scope=branch branch=${UNIT} tip=${tip} family=gemini`);
  });
  await withHook(GEM_NEON, async ({ create, metrics }) => {
    const out = await create({ provider: "antigravity-cli", model: "gemini-4-neon" }, { profile: "Review - Gemini" });
    assert.ok(out.refused, JSON.stringify(out.config ?? out));
    assert.equal(out.refused.code, "REVIEW_WAITS_WRITER_FAMILY");
    assert.match(out.refused.message, /pin a Gemini line no writer used \(flash\), or unpin\.$/);
    assert.ok(metrics().some((m) => /^review-writer: refused Review - Gemini writer=gemini .* legacy=Review - Gemini pinned$/.test(m)), metrics().join("\n"));
  });
});

test("B3 hook final check: a pinned reviewer of unresolved family that may be the writer's is refused (finalMaybeWriter)", async () => {
  // An unregistered provider may be any family (gemini included); a GPT id on opencode (no GPT row: B6 moved agy GPT to a
  // resolved codex) may be codex (a codex writer).
  for (const [writer, pin, maybe] of [
    [GEM_FLASH, { provider: "mystery-cli", model: "m-1" }, "gemini"],
    [{ provider: "codex", model: "gpt-5.4-pro" }, { provider: "opencode", model: "gpt-6" }, "codex"],
  ]) {
    await withHook(writer, async ({ create, metrics }) => {
      const out = await create(pin, { profile: "Review", "profile-override": "1" });
      assert.ok(out.refused, `${maybe}: ${JSON.stringify(out.config ?? out)}`);
      assert.equal(out.refused.code, "REVIEW_WAITS_WRITER_FAMILY", maybe);
      assert.ok(metrics().some((m) => m.includes(" reviewer-family-unknown maybe=") && m.split("maybe=")[1].split(" ")[0].split("+").includes(maybe)), `${maybe}\n${metrics().join("\n")}`);
    });
  }
  // A GPT id on opencode may only be codex: on a Gemini-written branch the final check does not refuse it as a maybe-writer.
  await withHook(GEM_NEON, async ({ create, metrics }) => {
    await create({ provider: "opencode", model: "gpt-6" }, { profile: "Review", "profile-override": "1" });
    assert.ok(!metrics().some((m) => m.includes("reviewer-family-unknown")), metrics().join("\n"));
  });
});

test("B3 hook: Gemini Neon writer can use Hydrogen as the other line with Claude and Codex capped", async () => {
  await withHook(GEM_NEON, async ({ create }) => {
    const out = await create({ provider: "antigravity-cli" }, { profile: "Review" });
    assert.equal(out.config.model, "gemini-helium-medium");
    assert.match(out.labels[CLAUDE_CROSS_LABEL], /reviewer=flash mode=cross/);
  });
});

test("Claude-written work uses only eligible review lines after cross-family quotas are exhausted", () => {
  const data = { models: ["sonnet"], records: [["sonnet"]], modelsKnown: true };
  const ladder = { ...DEFAULT_TIER_LADDER, claude: { ...DEFAULT_TIER_LADDER.claude, cheap: {} } };
  for (const role of ["Review", "UX Review"]) {
    for (const stakes of ["normal", "mechanical", "tierA-security", "tierA-invariant"]) {
      const opts = { stakes, writerFamilies: ["claude"], claudeCross: data };
      const up = roleSpawnProfile(role, { ...opts, caps: ["opencode"] });
      assert.equal(reviewFamilyOf(up.route.provider, up.profile.model), "gemini");
      assert.equal(up.route.crossLine, undefined);
      for (const writer of ["", "unknown"]) {
        assert.equal(roleSpawnProfile(role, { ...opts, writerFamilies: [writer] }).reviewWaits.kind, "unknown");
      }
      const capped = { ...opts, caps: ["antigravity-cli", "codex", OPENCODE_GO_POOL, GROK_SUB_POOL] };
      const fallback = roleSpawnProfile(role, capped);
      const tierA = stakes.startsWith("tierA");
      assert.equal(fallback.route.crossLine.mode, "cross");
      // idea-3138: Tier A UX Review is the spatial pin (Opus 5.6 first rung); Review keeps 5.5, non-Tier-A keeps Haiku.
      assert.equal(fallback.profile.model, tierA ? (role === "UX Review" ? "claude-opus-5-6" : "claude-opus-5-5") : "claude-haiku-5-5");
      if (!tierA) {
        assert.equal(roleSpawnProfile(role, { ...capped, ladder }).reviewWaits.kind, "capped");
        assert.throws(() => roleSpawnConfig(role, { stakes, override: { model: "opus" } }), {
          code: "OPUS_REVIEW_TIERA_ONLY",
        });
      }
    }
  }
});

test("Review crosses Gemini and Codex at normal and Tier A stakes with Claude disabled and Go capped", t => {
  const dir = mkdtempSync(join(tmpdir(), "review-cutover-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profilesPath = join(dir, "profiles.json");
  const profileOptions = { autoSeed: false, paseoProfiles: [] };
  const defaultNotes = () => loadProfiles(profilesPath, profileOptions).profiles.map(({ notes }) => notes);
  const enabledNotes = defaultNotes();
  const { spawnCfg: enabledReview } = roleSpawnConfig("Review", { profilesPath, stakes: "normal", writerFamilies: ["gemini"] });
  assert.equal(reviewFamilyOf(enabledReview.provider, enabledReview.model), "claude");
  writeFileSync(profilesPath, JSON.stringify({ providers: { disabled: ["claude"] } }));
  assert.deepEqual(defaultNotes(), enabledNotes, "disabling Claude leaves the baked notes intact");
  for (const [stakes, codexModel, effort, tier] of [
    ["normal", "gpt-6.2-sol", "medium", "mid"],
    ["tierA-security", "gpt-6.2-sol", "high", "top"],
    ["tierA-invariant", "gpt-6.2-sol", "high", "top"],
  ]) {
    for (const [writer, provider, model] of [
      ["gemini", "codex", codexModel],
      ["codex", "antigravity-cli", "gemini-4-neon"],
    ]) {
      const { route, spawnCfg } = roleSpawnConfig("Review", { profilesPath, usageList: [{ id: OPENCODE_GO_POOL, status: "exhausted", usedPct: 100 }], stakes, writerFamilies: [writer] });
      assert.deepEqual([spawnCfg.provider, spawnCfg.model, spawnCfg.modeId, spawnCfg.thinkingOptionId, route.tier],
        [provider, model, "default", effort, tier], `${stakes}: ${writer}`);
    }
  }
});

test("Tier A Review automatically spills to independent Sol when agy and Claude are capped", async () => {
  await withHook(GEM_NEON, async ({ create, metrics }) => {
    for (const stakes of ["tierA-security", "tierA-invariant"]) {
      const out = await create({}, { profile: "Review", stakes }, { authorized: false });
      assert.ifError(out.refused);
      assert.deepEqual([out.config.provider, out.config.model, out.config.thinkingOptionId], ["codex", "gpt-6.2-sol", "high"]);
    }
    assert.ok(!metrics().some(metric => metric.startsWith("review-override-")));
  }, ["antigravity-cli", "agy-claude", "claude", OPENCODE_GO_POOL]);
});

test("the spawn hook dispatches Grok Build when all other automatic Review peers are capped", async () => {
  const writers = [GEM_NEON, { provider: "codex", model: "gpt-6.2-sol" }, { provider: "claude", model: "claude-sonnet-5-5" }];
  const caps = ["antigravity-cli", "agy-claude", "claude", "codex", OPENCODE_GO_POOL];
  const usage = [{ id: GROK_SUB_POOL, usedPct: 10, checkedAt: Date.now() }];
  await withHook(writers, async ({ create }) => {
    for (const [stakes, effort] of [["normal", "medium"], ["tierA-security", "high"], ["tierA-invariant", "high"]]) {
      const out = await create({}, { profile: "Review", stakes }, { authorized: false });
      assert.ifError(out.refused);
      const { provider, model, modeId, thinkingOptionId } = out.config;
      assert.deepEqual([provider, model, modeId, thinkingOptionId], ["grok", "grok-4.7", "default", effort], stakes);
    }
  }, caps, usage);
});

test("Tier A Review excludes every recorded writer family across base..tip", async () => {
  const gpt = { provider: "codex", model: "gpt-6.2-sol" };
  const caps = ["agy-claude", OPENCODE_GO_POOL];
  await withHook([gpt, GEM_NEON], async ({ create, repo, base, commits, tip }) => {
    const labels = { profile: "Review", stakes: "tierA-invariant", reviewRange: `${commits[0]}..${tip}` };
    // idea-3177: with no binding PASS on the delta base the whole base..tip stays in scope (both writers excluded).
    const full = await create({}, labels, { authorized: false });
    assert.ifError(full.refused);
    assert.deepEqual([full.config.provider, full.config.model], ["claude", "claude-opus-5-5"]);
    assert.equal(full.labels["vs.review-base"], base);
    // idea-3162: once the delta base has a binding PASS for this branch from its fork, the delta narrows the stamp to its
    // own base and keeps its range label.
    recordVerdict(repo, { tip: commits[0], branch: UNIT, base });
    const out = await create({}, labels, { authorized: false });
    assert.ifError(out.refused);
    assert.deepEqual([out.config.provider, out.config.model], ["claude", "claude-opus-5-5"]);
    assert.equal(out.labels["vs.review-base"], commits[0]);
    assert.notEqual(commits[0], base);
    assert.equal(out.labels.reviewRange, `${commits[0]}..${tip}`);
  }, caps);
  await withHook([gpt, GEM_NEON], async ({ create, base, tip }) => {
    const out = await create({}, { profile: "Review", stakes: "tierA-invariant" }, { authorized: false });
    assert.ifError(out.refused);
    assert.match(String(out.labels["vs.claude-cross"] ?? ""), /\bmode=pair\b/);
    assert.equal(out.labels["vs.review-base"], base);
    assert.equal(out.labels["vs.review-tip"], tip);
  }, [...caps, "claude"]);
  await withHook([gpt, GEM_NEON], async ({ create }) => {
    const out = await create({}, { profile: "Review", stakes: "tierA-security" }, { authorized: false });
    assert.equal(out.refused?.code, "REVIEW_WAITS_WRITER_FAMILY");
  }, [...caps, "claude"]);
});

test("Astra and Fable Review pins require authorization and an independent Tier A writer family", async () => {
  const pins = [
    { provider: "codex", model: "gpt-6.3-astra" },
    { provider: "claude", model: "claude-fable-5-2" },
  ];
  const labels = { profile: "Review", stakes: "tierA-invariant" };
  await withHook(GEM_NEON, async ({ create }) => {
    for (const pin of pins) {
      const request = { ...labels, [ROUTE_OVERRIDE_LABEL]: routeOverrideLabel(pin) };
      const unauthorized = await create({}, request, { authorized: false });
      assert.equal(unauthorized.refused?.code, "REVIEW_OVERRIDE_UNAUTHORIZED", pin.model);
      const authorized = await create({}, request);
      assert.ifError(authorized.refused);
      assert.deepEqual([authorized.config.provider, authorized.config.model], [pin.provider, pin.model]);
    }
  }, []);
  for (const pin of pins) {
    await withHook(pin, async ({ create }) => {
      const out = await create({}, { ...labels, [ROUTE_OVERRIDE_LABEL]: routeOverrideLabel(pin) });
      assert.equal(out.refused?.code, "REVIEW_WAITS_WRITER_FAMILY", pin.model);
    }, []);
  }
});

// idea-3379 (@bug, owner rule ny-4313066e): the live 13:20Z refusal. Claude-written, codex + antigravity capped, grok-sub and
// opencode-go uncapped but with no UX Review rung: the hook grants the binding same-family review instead of refusing.
test("idea-3379 hook: UX Review with only rung-less grok-sub/opencode-go up -> Claude same-family review; tierA-security still refused", async () => {
  const CLAUDE_OPUS = { provider: "claude", model: "claude-opus-5-5" };
  const up = [GROK_SUB_POOL, OPENCODE_GO_POOL].map(id => ({ id, status: "ok", usedPct: 10, remainingPct: 90, checkedAt: Date.now() }));
  await withHook(CLAUDE_OPUS, async ({ create, metrics }) => {
    const out = await create({}, { profile: "UX Review", stakes: "normal" });
    assert.ifError(out.refused);
    assert.equal(out.config.provider, "claude", JSON.stringify(out.config));
    assert.match(String(out.labels[CLAUDE_CROSS_LABEL] ?? ""), /mode=(cross|self)/);
    assert.ok(metrics().some(m => /review-writer: claude-cross mode=(cross|self)/.test(m)), metrics().join("\n"));
  }, ["antigravity-cli", "agy-claude", "codex"], up);
  // Every independent family capped: normal UX Review falls back, tierA-security Review keeps failing closed.
  await withHook(CLAUDE_OPUS, async ({ create }) => {
    const ux = await create({}, { profile: "UX Review", stakes: "normal" });
    assert.ifError(ux.refused);
    assert.equal(ux.config.provider, "claude");
    const sec = await create({}, { profile: "Review", stakes: "tierA-security" }, { authorized: false });
    assert.ok(sec.refused, JSON.stringify(sec.config ?? {}));
    assert.match(sec.refused.message, /independent|review waits/i);
  }, ["antigravity-cli", "agy-claude", "codex", GROK_SUB_POOL, OPENCODE_GO_POOL]);
});

// idea-3379 Hub54 live case (12-22, Overlord override 13:34:13Z): UX Review at normal stakes, Claude Sonnet 5.5 writer,
// codex + antigravity capped, grok-sub / opencode-go up but rung-less for UX Review.
test("idea-3379 Hub54 live case: UX Review normal, Sonnet writer -> unpinned and Haiku-pinned same-family pass; Grok pin refused", async () => {
  const SONNET = { provider: "claude", model: "claude-sonnet-5-5" };
  const up = [GROK_SUB_POOL, OPENCODE_GO_POOL].map(id => ({ id, status: "ok", usedPct: 10, remainingPct: 90, checkedAt: Date.now() }));
  const labels = { profile: "UX Review", stakes: "normal" };
  await withHook(SONNET, async ({ create }) => {
    // No pin: the binding same-family Claude review.
    const plain = await create({}, labels);
    assert.ifError(plain.refused);
    assert.equal(plain.config.provider, "claude", JSON.stringify(plain.config));
    assert.match(String(plain.labels[CLAUDE_CROSS_LABEL] ?? ""), /mode=(cross|self)/);
    // An authorized Haiku pin: every other family is capped or has no UX Review rung, so the pin is allowed.
    const haiku = await create({}, { ...labels, [ROUTE_OVERRIDE_LABEL]: routeOverrideLabel({ provider: "claude", model: "claude-haiku-5-5" }) });
    assert.ifError(haiku.refused);
    assert.deepEqual([haiku.config.provider, haiku.config.model], ["claude", "claude-haiku-5-5"]);
    assert.match(String(haiku.labels[CLAUDE_CROSS_LABEL] ?? ""), /^reviewer=haiku mode=(cross|self) /);
    // idea-3382: the authorized Opus pin at normal stakes runs as pinned: a Claude line the Sonnet writer did not use.
    const opusPin = { ...labels, [ROUTE_OVERRIDE_LABEL]: routeOverrideLabel({ provider: "claude", model: "claude-opus-5-5" }) };
    const opus = await create({}, opusPin);
    assert.ifError(opus.refused);
    assert.deepEqual([opus.config.provider, opus.config.model], ["claude", "claude-opus-5-5"]);
    assert.match(String(opus.labels[CLAUDE_CROSS_LABEL] ?? ""), /^reviewer=opus mode=cross /);
    // Without the hook's own grant the same pin is still refused.
    const opusNoGrant = await create({}, opusPin, { authorized: false });
    assert.equal(opusNoGrant.refused?.code, "REVIEW_OVERRIDE_UNAUTHORIZED", JSON.stringify(opusNoGrant.config ?? {}));
    // A Grok pin: no grok-sub UX Review rung, refused.
    const grok = await create({}, { ...labels, [ROUTE_OVERRIDE_LABEL]: routeOverrideLabel({ provider: GROK_SUB_POOL, model: "grok-4.7" }) });
    assert.ok(grok.refused, JSON.stringify(grok.config ?? {}));
    assert.match(String(grok.refused.message), /inactive-or-role-tier|No eligible pool/);
  }, ["antigravity-cli", "agy-claude", "codex"], up);
});

// idea-3379 (owner rule ny-4313066e): tierA-invariant takes the binding same-family review with the spot-check after merge;
// an effective tierA-security (vs.min-stakes floor over stakes=tierA-invariant) still fails closed.
test("idea-3379 hook: tierA-invariant Claude self-review queues the spot-check; a tierA-security floor still refuses", async () => {
  const OPUS = { provider: "claude", model: "claude-opus-5-5" };
  const allCapped = ["antigravity-cli", "agy-claude", "codex", GROK_SUB_POOL, OPENCODE_GO_POOL];
  await withHook(OPUS, async ({ create, created, cards, metrics }) => {
    for (const profile of ["Review", "UX Review"]) {
      const out = await create({}, { profile, stakes: "tierA-invariant", stakesReason: "lock state machine" });
      assert.ifError(out.refused);
      assert.equal(out.config.provider, "claude", profile);
      assert.notEqual(out.config.model, "claude-haiku-5-5", profile);
      assert.match(String(out.labels[CLAUDE_CROSS_LABEL] ?? ""), /mode=(cross|self)/, profile);
      assert.match(String(out.config.systemPrompt ?? ""), /Binding same-family/, profile);
      await created({ ...out.config, labels: out.labels, id: `rn-inv-${profile.replace(" ", "")}` });
    }
    assert.equal(cards.length, 2, JSON.stringify(cards));
    for (const c of cards) assert.match(c.body.ideas[0], /spot-check after merge/);
    assert.ok(metrics().some(m => /spot-check queued/.test(m)), metrics().join("\n"));
    const floor = await create({}, { profile: "Review", stakes: "tierA-invariant", stakesReason: "lock state machine", "vs.min-stakes": "tierA-security" }, { authorized: false });
    assert.ok(floor.refused, JSON.stringify(floor.config ?? {}));
    assert.equal(floor.refused.code, "REVIEW_WAITS_WRITER_FAMILY", floor.refused.message);
    assert.match(floor.refused.message, /independent/i);
  }, allCapped);
});

// idea-3384 (Grok Bug108 rn-f3a38a6d6702 M1, owner rule ny-4313066e): a studio-scheduler Review (`vs.scheduler-attempt`) follows
// the same independence rule as any other Review: tierA-invariant takes the same-family line, tierA-security fails closed.
test("idea-3384 hook: scheduler-attempt Review at tierA-invariant takes the same-family line; tierA-security still refused", async () => {
  const OPUS = { provider: "claude", model: "claude-opus-5-5" };
  const allCapped = ["antigravity-cli", "agy-claude", "codex", GROK_SUB_POOL, OPENCODE_GO_POOL];
  await withHook(OPUS, async ({ create, metrics }) => {
    // The fixture has no studio state, so an admitted attempt stops at the later studio gate (which runs after the
    // independence + claude-cross checks): reaching it proves the same-family line was granted.
    // idea-3401 (Bug112 L1): a valid studio state needs a one-chat controller, an authorized promise and a pending dispatch
    // attempt, so the grant is read from the hook's own metrics (route + claude-cross lines written before the studio gate).
    for (const stakes of ["tierA-invariant", "normal"]) {
      const seen = metrics().length;
      const out = await create({}, { profile: "Review", stakes, stakesReason: "lock state machine", "vs.scheduler-attempt": "pending" });
      assert.ok(out.refused, stakes);
      assert.equal(out.refused.code, "STUDIO_STATE_INVALID", `${stakes}: ${out.refused.message}`);
      assert.match(String(out.refused.message), /studio spawn refused/, stakes);
      const fresh = metrics().slice(seen);
      assert.ok(fresh.some(m => /^route: .*model=claude-/.test(m)), `${stakes}: ${fresh.join("\n")}`);
      assert.ok(fresh.some(m => /^review-writer: claude-cross mode=(cross|self) reviewer=\S+\(claude-/.test(m)), `${stakes}: ${fresh.join("\n")}`);
    }
    const sec = await create({}, { profile: "Review", stakes: "tierA-security", "vs.scheduler-attempt": "pending" }, { authorized: false });
    assert.ok(sec.refused, JSON.stringify(sec.config ?? {}));
    assert.equal(sec.refused.code, "REVIEW_WAITS_WRITER_FAMILY", sec.refused.message);
    assert.match(sec.refused.message, /independent/i);
  }, allCapped);
});

test("idea-3384 hook: scheduler-attempt Review with an unknown writer still waits at normal stakes", async () => {
  await withHook([], async ({ create }) => {
    const out = await create({}, { profile: "Review", stakes: "normal", "vs.scheduler-attempt": "pending" }, { authorized: false });
    assert.ok(out.refused, JSON.stringify(out.config ?? {}));
    assert.equal(out.refused.code, "REVIEW_WAITS_WRITER_FAMILY", out.refused.message);
    // idea-3401 (Bug112 L2): no writer run at all refuses at the earlier writer-family check, before routing.
    assert.match(out.refused.message, /^refused Review spawn: writer family unknown\. /);
  }, ["antigravity-cli", "agy-claude", "codex", GROK_SUB_POOL, OPENCODE_GO_POOL]);
});

// idea-3401 (Bug112 L2): an unresolved writer (a GPT id on opencode reads as codex, unverified) passes the early writer
// check and routes, then stops at the scheduler clause (agent-duties.ts `vs.scheduler-attempt` + reviewWriter.unresolved).
test("idea-3401 hook: scheduler-attempt Review with an unresolved writer waits at the scheduler clause", async () => {
  await withHook({ provider: "opencode", model: "gpt-6" }, async ({ create, metrics }) => {
    const out = await create({}, { profile: "Review", stakes: "normal", "vs.scheduler-attempt": "pending" });
    assert.ok(out.refused, JSON.stringify(out.config ?? {}));
    assert.equal(out.refused.code, "REVIEW_WAITS_WRITER_FAMILY", out.refused.message);
    assert.equal(out.refused.message, "Scheduler requires an independent reviewer");
    assert.ok(metrics().some(m => m.includes("review-writer=branch:codex")), metrics().join("\n"));
    // Without the scheduler label the same spawn is admitted (the clause, not routing, refused it).
    const plain = await create({}, { profile: "Review", stakes: "normal" });
    assert.ifError(plain.refused);
  }, ["claude", "agy-claude", OPENCODE_GO_POOL]);
});

// idea-3401 (Bug112 L3): a reviewer pin whose launch family does not resolve (`mystery/m-1`: reviewFamilyOf "" and every
// family possible) waits at the final invariant (`!finalFam`): it may be the writer's own family, and at tierA-security it is
// never independent. The scheduler clause's !finalFam arm is the same rule; a scheduler attempt refuses every pin earlier.
test("idea-3401 hook: a Review pinned to an unresolved reviewer family waits, at normal and Tier A", async () => {
  assert.equal(reviewFamilyOf("mystery", "m-1"), "");
  assert.equal(writerFamiliesOfRun({ provider: "mystery", model: "m-1" }).unresolved, true);
  await withHook({ provider: "claude", model: "claude-opus-5-5" }, async ({ create, metrics }) => {
    for (const stakes of ["normal", "tierA-invariant", "tierA-security"]) {
      const seen = metrics().length;
      const out = await create({}, { profile: "Review", stakes, stakesReason: "lock state machine", [ROUTE_OVERRIDE_LABEL]: routeOverrideLabel({ provider: "mystery", model: "m-1" }) });
      assert.ok(out.refused, `${stakes}: ${JSON.stringify(out.config ?? {})}`);
      assert.equal(out.refused.code, "REVIEW_WAITS_WRITER_FAMILY", `${stakes}: ${out.refused.message}`);
      const refusedLines = metrics().slice(seen).filter(m => /^review-writer: refused /.test(m));
      if (stakes === "tierA-security") {
        // The final invariant's needsIndependent arm: no resolved reviewer family is never independent.
        assert.match(out.refused.message, /^Tier A requires an independent reviewer \(writer=claude\)$/, stakes);
      } else {
        // The final invariant's unknown-family arm (finalFam "" and claude among its possible families).
        assert.match(out.refused.message, /pinned provider "mystery\/m-1"/, stakes);
        assert.deepEqual(
          refusedLines,
          [`review-writer: refused Review writer=claude source=branch${stakes === "tierA-invariant" ? " scope=promise" : ""} final=mystery/m-1 reviewer-family-unknown maybe=claude`],
          stakes,
        );
      }
    }
  }, ["antigravity-cli", "agy-claude", "codex", GROK_SUB_POOL]);
});

test("idea-3430: crossLineRoute surfaces refusal reasons and formatReviewWaits names the blocker", () => {
  // writer-family-unknown: crossLineRoute returns { refused: "writer-family-unknown" } instead of silent null.
  const unresolved = roleSpawnProfile("Review", {
    writerFamilies: ["claude"],
    writersUnresolved: true,
    crossLines: { claude: { models: ["sonnet"], records: [["sonnet"]], modelsKnown: true } },
    caps: capsOf(["gemini", "codex", goFamily, "grok"]),
  });
  assert.equal(unresolved.reviewWaits?.crossReason, "writer-family-unknown");
  assert.match(formatReviewWaits({ ...unresolved.reviewWaits }), /Claude self-review refused: writer-family-unknown\./);

  // uncapped:* on pinned same-family review: crossReason names the uncapped peer instead of silent null.
  const uncapped = roleSpawnProfile("Review", {
    writerFamilies: ["claude"],
    crossLines: { claude: { models: ["sonnet"], records: [["sonnet"]], modelsKnown: true } },
    caps: [],
    override: { provider: "claude", model: "claude-sonnet-5-5" },
  });
  assert.match(uncapped.reviewWaits?.crossReason ?? "", /^uncapped:/);
  assert.match(formatReviewWaits({ ...uncapped.reviewWaits }), /Claude self-review refused: uncapped:/);

  // unpinned same-model:* / writer-record-unknown surfaced in formatReviewWaits.
  assert.match(
    formatReviewWaits({ writer: ["claude"], waitingOn: ["gemini", "codex"], crossReason: "same-model:sonnet free=opus" }),
    /Claude self-review refused: same-model:sonnet free=opus\./,
  );
  assert.match(
    formatReviewWaits({ writer: ["gemini"], waitingOn: ["claude", "codex"], crossReason: "writer-record-unknown", family: "gemini" }),
    /Gemini self-review refused: writer-record-unknown\./,
  );
});

test("Solid756 M1: explicit cross-line pin only reports the targeted family's refusal", () => {
  const crossLines = {
    claude: { models: ["sonnet"], records: [["sonnet"]], modelsKnown: true },
    gemini: { models: ["neon"], records: [["neon"]], modelsKnown: true },
  };
  // With both Claude and Gemini writers and all non-Gemini review families capped, a Neon pin must report Gemini's refusal.
  const neonRefused = roleSpawnProfile("Review", {
    writerFamilies: ["claude", "gemini"],
    crossLines,
    caps: capsOf(["claude", "codex", goFamily, "grok"]),
    override: { provider: "antigravity-cli", model: "gemini-4-neon" },
  });
  assert.equal(neonRefused.reviewWaits?.crossFamily, "gemini");
  assert.equal(neonRefused.reviewWaits?.crossReason, "same-model:neon free=flash");
  assert.match(
    formatReviewWaits({ ...neonRefused.reviewWaits, family: neonRefused.reviewWaits?.crossFamily }),
    /pin a Gemini line no writer used \(flash\), or unpin\.$/,
  );

  // When Claude is still uncapped, a Neon pin still reports Gemini's uncapped:claude blocker, never Claude's uncapped:antigravity-cli.
  const neonUncapped = roleSpawnProfile("Review", {
    writerFamilies: ["claude", "gemini"],
    crossLines,
    caps: capsOf(["codex", goFamily, "grok"]),
    override: { provider: "antigravity-cli", model: "gemini-4-neon" },
  });
  assert.equal(neonUncapped.reviewWaits?.crossFamily, "gemini");
  assert.equal(neonUncapped.reviewWaits?.crossReason, "uncapped:claude");
  assert.match(
    formatReviewWaits({ ...neonUncapped.reviewWaits, family: neonUncapped.reviewWaits?.crossFamily }),
    /Gemini self-review refused: uncapped:claude/,
  );
});

test("unpinned Review with Claude+Gemini writers, capped peers, and conflicting Gemini records reports ambiguous-scope", () => {
  const res = roleSpawnProfile("Review", {
    writerFamilies: ["claude", "gemini"],
    crossLines: {
      claude: { models: ["sonnet"], records: [["sonnet"]], modelsKnown: true },
      gemini: { models: ["neon"], records: [["neon"], ["flash"]], modelsKnown: true },
    },
    caps: capsOf(["claude", "codex", goFamily, "grok"]),
  });
  assert.equal(res.reviewWaits?.crossFamily, "gemini");
  assert.match(res.reviewWaits?.crossReason ?? "", /^ambiguous-scope: records disagree .*fix branch\/unit labels$/);
  assert.match(
    formatReviewWaits({ ...res.reviewWaits, family: res.reviewWaits?.crossFamily }),
    /Gemini self-review refused: ambiguous-scope: records disagree .*fix branch\/unit labels\./,
  );
});
