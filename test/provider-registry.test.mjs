// B1 (docs/PLAN_MODEL_AGNOSTIC_1211.md): the provider/family registry is the one source of review families.
import test from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_FAMILIES,
  PROVIDERS,
  PROBE_COMMANDS,
  ROLE_PROVIDER_CHAINS,
  canonicalFamily,
  capAliasRoute,
  providerModelRows,
} from "../server/providers-catalog.mjs";
import { OPENCODE_GO_POOL, modelRows, registryRow, validateModelRegistry, providerOfAlias, resolveModelRequest, resolveRegisteredModel } from "../server/provider-registry.mjs";
import { priceFor } from "../runner/adapters/pricing.mjs";
import { REVIEW_FAMILIES, parseWriterFamilies, reviewFamilyOf, routeFamiliesOf, writerFamiliesFromAgents } from "../server/review-writer.mjs";
import { capKin, normalizeProviderFamily, pickRoleProfile } from "../server/provider-failover.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";

test("resolveRegisteredModel skips region-gated prefix matches and preserves exact pins", () => {
  const prefix = resolveRegisteredModel("opencode", "opencode-go");
  assert.match(prefix.model, /^opencode-go\//);
  assert.equal(prefix.row?.status, "active");
  assert.equal(prefix.row.regionGated, undefined);

  const gatedId = "opencode-go/deepseek-v4-pro";
  const pin = resolveRegisteredModel("opencode", gatedId);
  assert.equal(pin.model, gatedId);
  assert.equal(pin.row?.regionGated, "china");
});

test("reviewFamilyOf: every provider x model row in the registry resolves to the row's family", () => {
  const rows = providerModelRows();
  assert.ok(rows.length >= Object.keys(PROVIDERS).length);
  assert.deepEqual(Object.keys(PROVIDERS).filter(id => !rows.some(r => r.provider === id)), []);
  for (const { provider, model, family } of rows) {
    assert.ok(MODEL_FAMILIES[family], `${provider}/${model}: ${family} is a registry family`);
    assert.equal(reviewFamilyOf(provider, model), family, `${provider} x ${model}`);
    assert.equal(reviewFamilyOf(`${provider}/${model}`), family, `${provider}/${model} as one string`);
    assert.equal(reviewFamilyOf("", model), family, `bare ${model}`);
  }
  // A bare provider id = its own family.
  for (const [id, p] of Object.entries(PROVIDERS)) assert.equal(reviewFamilyOf(id), p.family, id);
});

test("review family = model lineage, not the CLI (Decided)", () => {
  assert.equal(reviewFamilyOf("codex", "gpt-5.4"), "codex", "GPT on codex");
  assert.equal(reviewFamilyOf("codex"), "codex");
  assert.equal(reviewFamilyOf("openai"), "codex", "openai alias");
  assert.equal(reviewFamilyOf("opencode", "deepseek/deepseek-v4-pro"), "deepseek");
  assert.equal(reviewFamilyOf("opencode"), "deepseek");
  assert.equal(reviewFamilyOf("antigravity-cli", "claude-opus-5-5-high"), "claude", "agy-claude is claude");
  assert.equal(reviewFamilyOf("agy-claude"), "claude");
  assert.equal(reviewFamilyOf("antigravity-cli/claude-opus-5-5"), "claude");
  // r4 (rn-ffa6be89bd26 H1): an id naming two lineages (claude + gpt) is a partial match, unknown (was claude by prefix).
  assert.equal(reviewFamilyOf("antigravity-cli/claude-gpt"), "");
  assert.equal(reviewFamilyOf("antigravity-cli", "gemini-4-neon"), "gemini");
  assert.equal(reviewFamilyOf("antigravity-cli", "gpt-6"), "codex", "agy GPT pool is codex by lineage (agy-gpt-codex-family, B6)");
  assert.equal(reviewFamilyOf("", "qwen/qwen3-coder"), "qwen");
  assert.equal(reviewFamilyOf("", "llama-4-scout"), "llama");
  assert.equal(reviewFamilyOf("nonsense-provider"), "");
});

test("idea-2471: a provider alias prefix is stripped before the model's family is derived (agy/gpt is codex, never the CLI's default)", () => {
  // providerOfAlias: exact registered spellings only (a provider id, a routeName, a custom id); a routePrefix or a
  // model id before a "/" is not a provider head.
  assert.equal(providerOfAlias("antigravity-cli"), "antigravity-cli");
  assert.equal(providerOfAlias("antigravity"), "antigravity-cli");
  assert.equal(providerOfAlias("agy"), "antigravity-cli");
  assert.equal(providerOfAlias("gemini-4-neon"), "", "a model id is not a provider head (routePrefixes never match)");
  assert.equal(providerOfAlias("claude-opus-5-5"), "", "a routePrefix spelling of models is not a head");
  assert.equal(providerOfAlias(""), "");
  assert.equal(providerOfAlias("nonsense"), "");
  // r5 (rn-165ac79591d4 L1): prototype keys are not provider spellings (Object.hasOwn, not PROVIDERS[n]).
  assert.equal(providerOfAlias("constructor"), "");
  assert.equal(providerOfAlias("__proto__"), "");
  // The one-string "provider/model" form resolves by its model leaf at every registered spelling of the provider.
  // Before: the alias head was not stripped, so the pair fell to the provider's default family (gemini) and the r4
  // whole-id guard refused the token -> an agy GPT writer read as unknown.
  assert.equal(reviewFamilyOf("agy/gpt-6.2-sol"), "codex");
  assert.equal(reviewFamilyOf("antigravity/gpt-6.2-sol"), "codex");
  assert.equal(reviewFamilyOf("antigravity-cli/gpt-6.2-sol"), "codex");
  assert.equal(reviewFamilyOf("agy/gemini-4-neon"), "gemini");
  assert.equal(reviewFamilyOf("antigravity/gemini-4-neon"), "gemini");
  assert.equal(reviewFamilyOf("agy/gpt-5.4"), "codex");
  assert.equal(reviewFamilyOf("agy/gpt-6.2-sol-pro"), "codex");
  assert.equal(reviewFamilyOf("agy/claude-opus-5-5-high"), "claude", "agy Claude ids keep the agy-claude pool reading");
  // A bare alias keeps the provider's own family; the two-arg form resolves by the model, as before.
  assert.equal(reviewFamilyOf("agy"), "gemini");
  assert.equal(reviewFamilyOf("antigravity"), "gemini");
  assert.equal(reviewFamilyOf("agy", "gpt-6.2-sol"), "codex");
  assert.equal(reviewFamilyOf("antigravity", "gpt-6.2-sol"), "codex");
  assert.equal(reviewFamilyOf("antigravity/claude-opus-5-5"), "claude");
  // r5 (rn-165ac79591d4 M1): "gemini" is an antigravity-cli routeName AND a family id — as a head over a leaf of another
  // family the token names two families and reads "" (the r4 whole-id guard), never the leaf's family with "gemini/"
  // silently dropped (before: gemini/claude -> claude, gemini/gpt-6.2-sol -> codex). A same-family head stays neutral.
  assert.equal(reviewFamilyOf("gemini/claude"), "");
  assert.equal(reviewFamilyOf("gemini/codex"), "");
  assert.equal(reviewFamilyOf("gemini/claude-opus-5-5"), "");
  assert.equal(reviewFamilyOf("gemini/gpt-6.2-sol"), "");
  assert.equal(reviewFamilyOf("gemini/gemini-4-neon"), "gemini", "a head of the leaf's own family strips");
  // An unknown head still fails closed — and a prototype key is not a provider head either (r5 L1).
  assert.equal(reviewFamilyOf("nonsense/gpt-6.2-sol"), "");
  assert.equal(reviewFamilyOf("constructor/gpt-6.2-sol"), "");
  // Registry-driven, not a list: every provider id and routeName strips, and the one-string form reads exactly like the
  // two-arg form of the same provider, whatever the registry adds later — EXCEPT a routeName that spells a family
  // ("gemini" on the two-family antigravity-cli, r5 M1): over a leaf of another family the token names two families and
  // the r4 guard reads "" while the two-arg form resolves by the model.
  for (const [id, p] of Object.entries(PROVIDERS)) {
    for (const name of [id, ...(p.routeNames ?? [])]) {
      assert.equal(providerOfAlias(name), id, name);
      for (const model of ["gpt-6.2-sol", "claude-opus-5-5"]) {
        const pair = reviewFamilyOf(id, model);
        const why = `${name}/${model}`;
        if (canonicalFamily(name) && pair && canonicalFamily(name) !== pair) assert.equal(reviewFamilyOf(`${name}/${model}`), "", why);
        else assert.equal(reviewFamilyOf(`${name}/${model}`), pair, why);
      }
    }
  }
});

test("old family string `opencode` is an alias of deepseek wherever records and labels are read", () => {
  assert.equal(canonicalFamily("opencode"), "deepseek");
  assert.equal(canonicalFamily("deepseek"), "deepseek");
  assert.deepEqual(parseWriterFamilies("opencode"), ["deepseek"]);
  assert.deepEqual(parseWriterFamilies("claude+opencode"), ["claude", "deepseek"]);
  assert.deepEqual(routeFamiliesOf("opencode"), ["opencode"]);
  assert.deepEqual(routeFamiliesOf("deepseek"), ["opencode"]);
  assert.deepEqual(routeFamiliesOf("codex"), ["codex"]);
  // A Review on an old `opencode` writer still skips the opencode route, same as a `deepseek` writer.
  const a = roleSpawnProfile("Review", { writerFamilies: ["opencode"] });
  const b = roleSpawnProfile("Review", { writerFamilies: ["deepseek"] });
  assert.equal(a.route.provider, b.route.provider);
  assert.deepEqual(a.route.writerFamilies, ["deepseek"]);
  assert.ok(!a.route.order?.includes?.("opencode"));
});

test("a GPT-written branch has writer family codex (census 2b)", () => {
  const unit = "gpt-unit";
  const run = { id: "g1", provider: "codex", model: "gpt-5.4", cwd: `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`, title: "Implement", labels: { role: "worker", profile: "Implement" } };
  assert.deepEqual(writerFamiliesFromAgents(unit, [run]), ["codex"]);
});

test("registry tables feed the catalog, chains and cap kin unchanged", () => {
  assert.deepEqual(REVIEW_FAMILIES, Object.keys(MODEL_FAMILIES));
  assert.deepEqual(PROBE_COMMANDS, { claude: "claude", codex: "codex-acp", "antigravity-cli": "agy", opencode: "opencode", grok: "grok" });
  assert.deepEqual(ROLE_PROVIDER_CHAINS.review, ["antigravity-cli", "claude", OPENCODE_GO_POOL, "codex", "grok-sub"]);
  assert.deepEqual(capKin("opencode"), ["opencode", "deepseek"]);
  assert.deepEqual(capKin("deepseek"), ["deepseek", "opencode"]);
  assert.equal(capAliasRoute("deepseek/deepseek-v4-pro"), "opencode");
  for (const [raw, want] of [["anthropic", "claude"], ["sonnet", "claude"], ["claude-opus-5-5", "claude"], ["gemini", "antigravity-cli"], ["gemini-4-neon", "antigravity-cli"], ["antigravity", "antigravity-cli"], ["agy", "antigravity-cli"], ["antigravity-cli/claude-gpt", "agy-claude"], ["claude-sonnet-5-5-medium", "agy-claude"], ["codex", "codex"], ["deepseek", "deepseek"]]) {
    assert.equal(normalizeProviderFamily(raw), want, raw);
  }
});

test("pickRoleProfile: by role, caller's provider first, else the role chain order (no provider-named first pick)", () => {
  const P = (name, role, provider) => ({ name, role, provider, model: "m" });
  const list = [P("Senior - DSP", "lead", "opencode"), P("Lead", "lead", "antigravity-cli"), P("Lead", "lead", "claude"), P("Brainstorm", "brainstorm", "antigravity-cli")];
  assert.equal(pickRoleProfile(list, "lead").provider, "claude", "chain order: Claude first");
  assert.equal(pickRoleProfile(list, "lead", "antigravity-cli").provider, "antigravity-cli", "caller's own provider");
  assert.equal(pickRoleProfile(list, "lead", "antigravity-cli/claude-opus-5-5-high").provider, "antigravity-cli", "agy runner");
  assert.equal(pickRoleProfile(list, "lead", "codex").provider, "claude", "no codex lead -> chain");
  assert.equal(pickRoleProfile(list.filter((p) => p.provider !== "claude"), "lead").provider, "antigravity-cli", "Claude gone -> next in chain");
  assert.equal(pickRoleProfile(list, "brainstorm").name, "Brainstorm");
  assert.equal(pickRoleProfile(list, "worker"), null, "no chain for worker");
  assert.equal(pickRoleProfile([], "lead"), null);
});

test("Claude coordinator profiles and allowlist are shared across the default pack and routing", async () => {
  const { COORDINATOR_PROFILES, defaultClaudeCoordinatorProfile, isOpusCoordinatorLane } = await import("../server/coordinator-profiles.mjs");
  const { DEFAULT_PACK_PROFILES } = await import("../server/profiles.mjs");
  const { resolveRoute } = await import("../server/role-route.mjs");
  for (const [lane, opus] of [
    ["vibesquad", true], ["bug-chaser", true], ["release-desk", true],
    ["model-agnostic-ops", false], ["usage", false], ["art-direction", false], ["", false],
  ]) {
    assert.equal(isOpusCoordinatorLane(lane), opus, lane);
    for (const role of ["lead", "brainstorm"]) {
      const expectOpus = role === "lead" || opus;
      const profile = COORDINATOR_PROFILES.find(p => p.name === defaultClaudeCoordinatorProfile(role, lane));
      assert.deepEqual([profile.provider, profile.model, profile.modeId, profile.thinkingOptionId],
        ["claude", expectOpus ? "claude-opus-5-5" : "claude-sonnet-5-5", "auto", "medium"]);
      assert.equal(DEFAULT_PACK_PROFILES.find(p => p.id === profile.id)?.name, profile.name);
      assert.equal(resolveRoute({ role, lane }).provider, role === "lead" ? "claude" : "antigravity-cli");
      const route = resolveRoute({ role, lane, explicit: { provider: "claude" } });
      // 12-22 owner Lead 5.6 default: the lead ROLE route runs Opus 5.6; the pack row itself stays Opus 5.5.
      assert.deepEqual([route.provider, route.model, route.tier], [profile.provider, role === "lead" ? "claude-opus-5-6" : profile.model, expectOpus ? "top" : "mid"]);
    }
  }
});

test("Go privacy flags force off status regardless of model name", () => {
  const options = { priceFor, ladder: {}, chains: {}, tiers: {}, modelIdsSource: "" };
  const row = modelRows().find(({ id }) => id === "opencode-go/glm-5.3");
  for (const flags of [{ training: true }, { zdr: false }]) {
    for (const status of ["active", "trial", "watch"]) {
      assert.match(validateModelRegistry({ ...options, rows: [{ ...row, ...flags, status }] }).join(), /training or non-ZDR rows must be off/);
    }
    assert.deepEqual(validateModelRegistry({ ...options, rows: [{ ...row, ...flags, status: "off", bestRoles: [] }] }), []);
  }
  assert.match(validateModelRegistry({ ...options, rows: [{ ...row, zdr: "false" }] }).join(), /zdr must be boolean/);

  const blocked = modelRows().filter(({ id, training, zdr }) => id.startsWith("opencode-go/") && (training === true || zdr === false));
  assert.deepEqual(blocked.map(({ id }) => id).sort(), [
    "opencode-go/beam-contributor", "opencode-go/grok-4.7", "opencode-go/iceman-contributor-free",
    "opencode-go/muse-spark-1.2-contributor", "opencode-go/muse-spark-1.3-contributor",
  ]);
  assert.ok(blocked.every(({ status }) => status === "off"));
});

test("the owner privacy decision applies only to the active Grok Build 4.7 Review row", () => {
  const options = { ladder: {}, chains: {}, tiers: {}, modelIdsSource: "", disabledProviders: [] };
  const active = registryRow("grok-sub/grok-4.7");
  const validate = row => validateModelRegistry({ ...options, rows: [row] });
  const { privacyDecision, ...withoutDecision } = active;

  assert.match(privacyDecision, /idea-2815/);
  assert.deepEqual([active.status, active.privacyUnverified, active.zdr], ["active", true, false]);
  assert.deepEqual(validate(active), []);
  assert.deepEqual(validate({ ...withoutDecision, privacyUnverified: false, zdr: true }), []);
  assert.match(validate({ ...withoutDecision, zdr: true }).join(), /privacyUnverified rows cannot be active/);
  for (const row of [withoutDecision, { ...active, privacyDecision: " " }, { ...active, training: true },
    { ...active, bestRoles: [{ role: "pre-check", stakes: "cheap", thinking: null }] },
    { ...registryRow("grok-sub/grok-4.6"), status: "active", privacyDecision },
    { ...registryRow("xai/grok-4.7"), status: "active", priceRef: "plan", privacyDecision },
    { ...registryRow("gpt-6.2-sol"), priceRef: "plan", zdr: false },
    { ...registryRow("gpt-6.2-sol"), priceRef: "plan", zdr: false, privacyDecision },
  ]) {
    assert.match(validate(row).join(), /training or non-ZDR rows must be off/, row.id);
  }
});

test("idea-2700 I2: Claude image transport spec, its own proof, and the claude-stream-json parser id", async () => {
  const { GUEST_EFFORT, GUEST_IMAGE_MODES, GUEST_PARSERS, PROVIDERS: REG, getGuestImageSpec, hasValidToolsOffProof } = await import("../server/provider-registry.mjs");
  assert.deepEqual({ ...GUEST_PARSERS }, { result: "claude-json", resultStream: "claude-stream-json", events: "codex-jsonl", chat: "ollama-chat", stream: "agy-stream-json", plain: "plain-text" });
  assert.equal(new Set(Object.values(GUEST_PARSERS)).size, 6, "parser ids stay distinct");
  assert.deepEqual([...GUEST_IMAGE_MODES], ["stdin-stream-json"]);
  const claude = REG.claude;
  // Text transport is unchanged byte for byte.
  assert.deepEqual(claude.oneShotGuest.args, ["-p", "--model", "{model}", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--output-format", "json", "--effort", GUEST_EFFORT]);
  assert.equal(claude.oneShotGuest.parserKind, GUEST_PARSERS.result);
  // The image argv is the exact one recorded in docs/conf-2700-probe/claude-images.txt (re-probe rule).
  const spec = getGuestImageSpec(claude, "claude-opus-5-5");
  assert.deepEqual(spec, {
    mode: "stdin-stream-json", parserKind: "claude-stream-json",
    args: ["-p", "--model", "{model}", "--tools", "", "--strict-mcp-config", "--no-session-persistence",
      "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--effort", "high"],
  });
  assert.ok(!spec.args.includes("--output-format") || spec.args[spec.args.indexOf("--output-format") + 1] === "stream-json");
  spec.args.push("--x");
  assert.equal(getGuestImageSpec(claude, "claude-opus-5-5").args.includes("--x"), false, "returns a copy");
  assert.equal(hasValidToolsOffProof(claude), true);
  assert.equal(hasValidToolsOffProof(claude, "images"), true);
  assert.deepEqual(claude.oneShotToolsOff.images, { probedAt: "2026-12-19", transcriptRef: "docs/conf-2700-probe/claude-images.txt" });
  const { readFileSync } = await import("node:fs");
  const transcript = readFileSync(new URL(`../${claude.oneShotToolsOff.images.transcriptRef}`, import.meta.url), "utf8");
  for (const model of ["claude-sonnet-5-5", "claude-haiku-5-5"]) {
    const argv = getGuestImageSpec(claude, model).args.map(a => a === "{model}" ? model : a);
    assert.ok(transcript.includes(`argv: claude ${JSON.stringify(argv)}`), `transcript records the registry argv for ${model}`);
  }
  assert.match(transcript, /"subtype":"init"[^\n]*"tools":\[\]/);
  assert.doesNotMatch(transcript, /[A-Za-z0-9+/=]{200,}/, "no base64 in the transcript");
  // Other transports declare no image spec, and an image proof alone proves nothing.
  for (const [id, entry] of Object.entries(REG)) if (id !== "claude") assert.equal(getGuestImageSpec(entry, entry.models[0]?.id), null, id);
  const bare = { oneShotGuest: { ...claude.oneShotGuest }, oneShotToolsOff: { images: claude.oneShotToolsOff.images } };
  assert.equal(hasValidToolsOffProof(bare, "images"), false);
  assert.equal(getGuestImageSpec(bare, "claude-opus-5-5"), null);
});

test("idea-2923: the Codex tools-off proof is bound to the exact guest argv and generated model catalog", async () => {
  const { PROVIDERS: REG, getGuestImageSpec, getAllowedGuestTools, hasValidToolsOffProof } = await import("../server/provider-registry.mjs");
  const codex = REG.codex;
  const proof = codex.oneShotToolsOff, spec = codex.oneShotGuest;
  assert.deepEqual(proof.args, spec.args);
  assert.deepEqual(proof.modelCatalog, spec.modelCatalog);
  assert.deepEqual(proof.toolsAllowed, []);
  assert.equal(proof.transcriptRef, "docs/conf-2700-probe/codex-tools-off.txt");
  assert.equal(hasValidToolsOffProof(codex), true);
  assert.deepEqual(getAllowedGuestTools(codex, "gpt-6.2-sol"), []);
  assert.ok(spec.args.includes("--ephemeral") && spec.args.at(-1) === "-");
  assert.equal(spec.args[spec.args.indexOf("-m") + 1], "{model}");

  const clone = () => structuredClone({ ...codex, badge: undefined });
  // Drift in one argv element voids the proof (changed, dropped or added arg).
  for (const mutate of [
    e => { e.oneShotGuest.args[e.oneShotGuest.args.indexOf("code_mode_host")] = "goals"; },
    e => { e.oneShotGuest.args.splice(e.oneShotGuest.args.indexOf("--ephemeral"), 1); },
    e => { e.oneShotGuest.args.splice(-1, 0, "--image=x.png"); },
    e => { e.oneShotToolsOff.args = e.oneShotToolsOff.args.slice(0, -1); },
    e => { e.oneShotToolsOff.args = "exec"; },
  ]) {
    const e = clone(); mutate(e);
    assert.equal(hasValidToolsOffProof(e), false, String(mutate));
    assert.equal(getAllowedGuestTools(e, "gpt-6.2-sol"), null, String(mutate));
  }
  // Drift in one catalog field voids it too (spec side or proof side).
  for (const mutate of [
    e => { e.oneShotGuest.modelCatalog.entry.shell_type = "unified_exec"; },
    e => { e.oneShotGuest.modelCatalog.entry.experimental_supported_tools = ["apply_patch"]; },
    e => { e.oneShotGuest.modelCatalog.entry.tool_mode = "code"; },
    e => { e.oneShotGuest.modelCatalog.path = [".codex", "other.json"]; },
    e => { e.oneShotToolsOff.modelCatalog.entry.base_instructions += " "; },
    e => { delete e.oneShotGuest.modelCatalog; },
  ]) {
    const e = clone(); mutate(e);
    assert.equal(hasValidToolsOffProof(e), false, String(mutate));
  }
  // A transport that writes a catalog must carry a bound proof: a legacy (unbound) proof is not enough.
  const legacy = clone();
  legacy.oneShotToolsOff = { probedAt: "2026-12-13", transcriptRef: "conf-u0-probe/transcript-codex-final.txt" };
  assert.equal(hasValidToolsOffProof(legacy), false);
  const noCatalogInProof = clone();
  delete noCatalogInProof.oneShotToolsOff.modelCatalog;
  assert.equal(hasValidToolsOffProof(noCatalogInProof), false);
  // Unbound legacy proofs on transports without a catalog keep working.
  const plain = clone();
  delete plain.oneShotGuest.modelCatalog;
  plain.oneShotToolsOff = { probedAt: "2026-12-13", transcriptRef: "x" };
  assert.equal(hasValidToolsOffProof(plain), true);

  // The transcript records the bound argv for every probed model, the catalog, and the request-capture result.
  const { readFileSync } = await import("node:fs");
  const transcript = readFileSync(new URL(`../${proof.transcriptRef}`, import.meta.url), "utf8");
  for (const model of ["gpt-6.2-sol", "gpt-6.3-astra"]) {
    const argv = spec.args.map(a => a === "{model}" ? model : a);
    assert.ok(transcript.includes(`argv: codex ${JSON.stringify(argv)}\n`), `transcript records the registry argv for ${model}`);
  }
  assert.ok(transcript.includes(`catalog: ${JSON.stringify({ models: [{ ...spec.modelCatalog.entry, slug: "gpt-6.2-sol" }] })}\n`));
  assert.match(transcript, /"tools": \[\]/);
  assert.match(transcript, /NO additional_tools item/);
  assert.match(transcript, /codex-cli 0\.177\.3/);
  assert.doesNotMatch(transcript, /chatgpt-account-id:|account_id|"session_meta"/i);
  // Codex still declares no image transport.
  assert.equal(getGuestImageSpec(codex, "gpt-6.2-sol"), null);
  assert.equal(hasValidToolsOffProof(codex, "images"), false);
});

test("idea-2923 M1/M4: the Codex proof is bound to its probed slugs and CLI version", async () => {
  const { PROVIDERS: REG, getAllowedGuestTools, guestCliVersions, guestModelUnprobed, hasValidToolsOffProof } = await import("../server/provider-registry.mjs");
  const codex = REG.codex;
  const probed = ["gpt-6.2-sol", "gpt-6.3-astra"];
  assert.deepEqual(codex.oneShotToolsOff.models, probed);
  assert.deepEqual(codex.oneShotGuest.models, probed);
  assert.deepEqual(guestCliVersions(codex), ["codex-cli 0.177.3"]);
  for (const row of codex.models.filter(r => r.status === "active" || r.status === "trial")) {
    const inScope = probed.includes(row.id);
    assert.deepEqual(getAllowedGuestTools(codex, row.id), inScope ? [] : null, row.id);
    assert.equal(guestModelUnprobed(codex, row.id), !inScope, row.id);
  }
  // Providers without a slug-bound proof are never reported as "unprobed" and carry no version binding.
  assert.equal(guestModelUnprobed(REG.claude, "claude-opus-5-5"), false);
  assert.equal(guestCliVersions(REG.claude), null);

  const clone = () => structuredClone({ ...codex, badge: undefined });
  for (const mutate of [
    e => { e.oneShotGuest.models = [...probed, "gpt-6-sol"]; }, // a slug added to the transport, not the proof
    e => { delete e.oneShotGuest.models; }, // an unscoped transport admits every slug
    e => { e.oneShotToolsOff.models = ["gpt-6.2-sol"]; },
    e => { delete e.oneShotToolsOff.models; },
    e => { e.oneShotToolsOff.models = []; },
    e => { delete e.oneShotToolsOff.cliVersions; },
    e => { e.oneShotToolsOff.cliVersions = []; },
    e => { e.oneShotToolsOff.cliVersions = [""]; },
  ]) {
    const e = clone(); mutate(e);
    assert.equal(hasValidToolsOffProof(e), false, String(mutate));
    assert.equal(getAllowedGuestTools(e, "gpt-6.2-sol"), null, String(mutate));
    assert.equal(guestCliVersions(e), null, String(mutate));
  }
});

test("idea-2923 round 4 M3: a version-bound CLI guest (codex) and the grok acp guest are blocked on win32 only", async () => {
  const { PROVIDERS, guestPlatformBlocked } = await import("../server/provider-registry.mjs");
  assert.equal(guestPlatformBlocked(PROVIDERS.codex, "win32"), true);
  assert.equal(guestPlatformBlocked(PROVIDERS.codex, "linux"), false);
  assert.equal(guestPlatformBlocked(PROVIDERS.codex, "darwin"), false);
  // A CLI guest without a version-bound proof is not affected.
  assert.equal(guestPlatformBlocked(PROVIDERS.claude, "win32"), false);
  assert.equal(guestPlatformBlocked({ oneShotGuest: { kind: "cli", cli: "x" }, oneShotToolsOff: { cliVersions: [] } }, "win32"), false);
  assert.equal(guestPlatformBlocked({ oneShotGuest: { kind: "acp", cli: "grok" } }, "win32"), true);
  assert.equal(guestPlatformBlocked(undefined, "win32"), false);
});

// Grok L1/L2 rn-d39bbf225109: abbreviation expansion ranks live (active/trial) rows ahead of watch/off rows.
const offOrWatch = (prefix) => modelRows().filter((r) => ["watch", "off"].includes(r.status) && r.id.startsWith(`${prefix}-`));

test("resolveModelRequest: an abbreviation matching only watch/off rows still resolves", () => {
  const [row] = offOrWatch("gemini-pro-orchestrator");
  assert.ok(row, "precondition: a watch/off row extends gemini-pro-orchestrator-");
  assert.equal(resolveModelRequest("gemini-pro-orchestrator", [{ id: row.id }]), row.id);
  const off = modelRows().find((r) => r.status === "off" && r.id === "gpt-6.2-astra");
  assert.ok(off, "precondition: gpt-6.2-astra is off");
  assert.equal(resolveModelRequest("gpt-6.2", [{ id: "gpt-6.2-astra" }]), "gpt-6.2-astra");
});

test("resolveModelRequest: catalog-only ids keep catalog order (rank 0)", () => {
  assert.equal(resolveModelRequest("zz-synthetic", [{ id: "zz-synthetic-b" }, { id: "zz-synthetic-a" }]), "zz-synthetic-b");
  assert.equal(resolveModelRequest("zz-synthetic", [{ id: "zz-synthetic-high" }, { id: "zz-synthetic-medium" }]), "zz-synthetic-medium");
});

test("resolveModelRequest: a live variant beats a watch/off sibling regardless of catalog order", () => {
  const [w] = offOrWatch("gemini-pro-orchestrator");
  assert.ok(w);
  assert.equal(resolveModelRequest("gemini-pro-orchestrator", [{ id: w.id }, { id: "gemini-pro-orchestrator-zz" }]), "gemini-pro-orchestrator-zz");
  // live non-medium vs live medium: medium wins among live; watch/off never displaces either
  assert.equal(resolveModelRequest("gemini-pro-orchestrator", [{ id: w.id }, { id: "gemini-pro-orchestrator-zz" }, { id: "gemini-pro-orchestrator-medium" }]), "gemini-pro-orchestrator-medium");
});

test("resolveModelRequest: mixed-case advertised ids rank by their registry row", () => {
  const [w] = offOrWatch("gemini-pro-orchestrator");
  assert.ok(w);
  assert.equal(resolveModelRequest("gemini-pro-orchestrator", [{ id: w.id.toUpperCase() }, { id: "gemini-pro-orchestrator-ZZ" }]), "gemini-pro-orchestrator-ZZ");
});
