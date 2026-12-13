import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { DEFAULT_TIER_LADDER, PROVIDERS } from "../server/provider-registry.mjs";
import { defaultSpawnConfigFor, detectStalledAgyPermission } from "../src/antigravity.ts";
import { providerFamily, shouldExpandFolders } from "../src/projectContext.ts";
import { landingPick, ladderPick } from "../src/roleSpawn.ts";
import { familyLabel, inboxFrom } from "../src/usageHelpers.ts";

const source = readFileSync(new URL("../src/TeamSettingsModal.tsx", import.meta.url), "utf8");
const start = source.indexOf("export function settingsProviderFor");
const end = source.indexOf("\n}", source.indexOf("export function newWorkerProfileDefaults")) + 2;
const settingsModule = `
import { DEFAULT_TIER_LADDER, ROLE_PROVIDER_CHAINS, TIER_PROVIDER_CHAINS } from ${JSON.stringify(new URL("../server/provider-registry.mjs", import.meta.url).href)};
import { defaultSpawnConfigFor } from ${JSON.stringify(new URL("../src/antigravity.ts", import.meta.url).href)};
${stripTypeScriptTypes(source.slice(start, end))}
`;
const { settingsProviderFor, newWorkerProfileDefaults } = await import(
  `data:text/javascript;charset=utf-8,${encodeURIComponent(settingsModule)}`
);

test("settings previews and new profiles use enabled API providers and the configured ladder", () => {
  const acme = { id: "acme", model: "acme-standard", status: "active", disabled: false };
  const builtin = { id: Object.keys(PROVIDERS)[0], status: "active", disabled: true };
  const state = {
    providers: [builtin, acme],
    installedProviders: [builtin.id, acme.id],
    roles: { implement: { providers: [builtin.id, acme.id], tier: "mid", modes: { acme: { modeId: "work" } } } },
    ladder: { acme: { mid: { model: "acme-tuned", effort: "medium" } } },
  };
  assert.equal(settingsProviderFor(state, "lead"), acme);
  assert.deepEqual(newWorkerProfileDefaults(state), {
    provider: "acme", model: "acme-tuned", modeId: "work", thinkingOptionId: "medium",
  });
  assert.deepEqual(newWorkerProfileDefaults({ ...state, disabled: ["acme"] }), { provider: "", model: "" });
});

test("spawn defaults and permission checks follow the runner behind a registry alias", () => {
  const [, metadata] = Object.entries(PROVIDERS).find(([, provider]) => provider.featureValues?.approvalPolicy === "skip");
  const alias = metadata.routeNames[0];
  const agent = { provider: alias, status: "running", updatedAt: new Date(0).toISOString() };
  assert.deepEqual(defaultSpawnConfigFor(alias), { modeId: metadata.roleMode, approvalPolicy: "skip", shareMcp: true });
  assert.match(detectStalledAgyPermission(agent, 100_000).message, new RegExp(metadata.label.split(" ")[0]));
  assert.deepEqual(defaultSpawnConfigFor("acme"), { shareMcp: true });
  assert.equal(detectStalledAgyPermission({ ...agent, provider: "acme" }, 100_000), null);
  assert.equal(providerFamily(alias), metadata.family);
  assert.equal(shouldExpandFolders(alias), true);
});

test("a configured provider can be the sole route and disabling it clears the landing", () => {
  const role = { name: "Implement", tier: "mid", providers: ["acme"] };
  const ladder = { ...DEFAULT_TIER_LADDER, acme: { mid: { model: "acme-v1" } } };
  assert.deepEqual(ladderPick(role, ladder, "normal"), { provider: "acme", model: "acme-v1" });
  const disabled = landingPick(role, ladder, "normal", { disabled: ["acme"], override: { provider: "acme" } });
  assert.equal(disabled.provider, "");
  assert.equal(disabled.refused, true);
  assert.equal(ladderPick({ ...role, providers: [] }, ladder, "normal").provider, "");
  const lead = { name: "Lead", tier: "top", providers: ["acme"] };
  const coordinatorLadder = { acme: { top: { model: "acme-top" }, mid: { model: "acme-mid" } } };
  assert.equal(landingPick(lead, coordinatorLadder, "normal", { lane: "test-lane" }).model, "acme-top");
});

test("usage renders reviewer and family names from provider metadata or the source key", () => {
  assert.deepEqual(inboxFrom({ source: "usage-review:acme" }), { key: "acme", label: "ACME" });
  assert.equal(familyLabel("acme", [{ id: "acme", label: "Acme Cloud" }]), "Acme Cloud");
  assert.equal(familyLabel("dsp"), "DeepSeek");
});
