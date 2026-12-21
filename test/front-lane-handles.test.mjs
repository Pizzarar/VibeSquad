import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";
import { findLaneInRegistry as srv, resolveAgentIdentity as srvResolve } from "../server/identity.mjs";
import { findLaneInRegistry as front, resolveAgentIdentity as frontResolve } from "../src/identity.ts";
import { assignAgentToLane, getTeams, refreshTeams } from "../src/teams.ts";

// idea-1220: src/identity.ts mirrors the server's live-first lane handle rule (idea-1215).
const lane = (id, name, extra = {}) => ({ id, name, ...extra });
const both = (q, teams, pref = "") => [front(q, teams, pref)?.lane.id ?? null, srv(q, teams, pref)?.lane.id ?? null];

test("removed lane never shadows a live lane's code (frontend mirrors server)", () => {
  const teams = [{ id: "s", name: "S", lanes: [lane("release-0-2", "Release 0.2.0", { state: "removed", code: "Rel" }), lane("release-desk", "Release Desk")] }];
  const [f, s] = both("@rel", teams, "s");
  assert.equal(f, "release-desk");
  assert.equal(s, "release-desk");
  // Same bumped live lane with empty preferTeamId
  assert.deepEqual(both("@rel", teams), ["release-desk", "release-desk"]);
});

test("resolveAgentIdentity forwards preferTeamId across Squads sharing a code", () => {
  const teams = [
    { id: "alpha", name: "Alpha", lanes: [lane("alpha-rel", "Release Alpha", { code: "Rel" })] },
    { id: "beta", name: "Beta", lanes: [lane("beta-rel", "Release Beta", { code: "Rel" })] },
  ];
  const fBeta = frontResolve({ labels: { lane: "@rel", team: "beta" } }, { teams });
  const sBeta = srvResolve({ labels: { lane: "@rel", team: "beta" } }, { teams });
  assert.equal(fBeta.teamId, "beta");
  assert.equal(fBeta.laneId, "beta-rel");
  assert.equal(fBeta.teamMismatch, false);
  assert.equal(sBeta.teamId, "beta");
  assert.equal(sBeta.laneId, "beta-rel");
  assert.equal(sBeta.teamMismatch, false);
});

test("live lane beats removed lane with same code across Squads", () => {
  const teams = [
    { id: "a", name: "A", lanes: [lane("old", "Old", { removedAt: 1, code: "Zed" })] },
    { id: "b", name: "B", lanes: [lane("new", "New", { code: "Zed" })] },
  ];
  assert.deepEqual(both("zed", teams), ["new", "new"]);
});

test("two live lanes claiming one code in a Squad fail closed", () => {
  const teams = [{ id: "s", name: "S", lanes: [lane("x1", "X One", { code: "Xx" }), lane("x2", "X Two", { code: "Xx" })] }];
  assert.deepEqual(both("xx", teams, "s"), [null, null]);
  assert.deepEqual(both("@xx", teams), [null, null]);
});

test("a tag only a removed lane holds still names it", () => {
  const teams = [{ id: "s", name: "S", lanes: [lane("gone", "Gone", { state: "removed", code: "Gon" })] }];
  assert.deepEqual(both("gon", teams, "s"), ["gone", "gone"]);
});

// idea-1228 (1): BoringAgentHeader passes preferTeamId (agent's Squad) in both readableLeadTitle and headerLaneCode.
const hdrDir = mkdtempSync(join(tmpdir(), "vs-hdr-preferteam-"));
after(() => rmSync(hdrDir, { recursive: true, force: true }));
const reactUrl = import.meta.resolve("react");
const identityUrl = pathToFileURL(resolve(import.meta.dirname, "..", "src", "identity.ts")).href;
const readSrc = (f) => readFileSync(resolve(import.meta.dirname, "..", "src", f), "utf8");
const stub = (name, body) => writeFileSync(join(hdrDir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);
stub("roleSpawn.mjs", "export const drawerSoftReason = () => null;\nexport const drawerSpawnWhy = () => null;");
stub("RoleModelChip.mjs", "export const RoleModelChip = () => null;");
stub("paseo.mjs", "export const stopAgent = async () => {};\nexport const archiveAgent = async () => {};\nexport const markAgentRead = async () => {};\nexport const markAgentUnread = async () => {};\nexport const sendMessage = async () => {};");
stub("demoFlag.mjs", "export const DEMO = false;");
stub("attentionLocal.mjs", "export const isLocallyHidden = () => false;\nexport const isMarkedUnread = () => false;");
stub("runnerBridge.mjs", "export const runnerReloadTimeline = () => {};");
stub("QuickWinsUi.mjs", "export const AgentTitleEdit = ({ children }) => React.createElement('span', null, children);");
stub("IdeaInbox.mjs", "export const isImeComposing = () => false;\nexport const shouldComposerSubmit = () => false;");
stub("ui.mjs", "export const ConfirmButton = () => null;\nexport const ago = () => 'now';\nexport const shortPath = (p) => p;\nexport const useTick = () => 0;");
stub("userName.mjs", "export const LEGACY_NEEDS_LABEL = 'needs-you-legacy';");
stub(
  "teams.mjs",
  `export const AGENT_TYPE_LABEL = { worker: 'Worker', lead: 'Lead', brainstorm: 'Brainstorm' };
export const TEAMS = [
  { id: 'alpha', name: 'Alpha', lanes: [{ id: 'release-alpha', name: 'Release Alpha' }] },
  { id: 'beta', name: 'Beta', lanes: [{ id: 'release-beta', name: 'Release Beta' }] },
];
export const isHubLane = (team, lane) => lane.hub === true || (!team.lanes.some((l) => l.hub === true) && lane.id === team.id);
export const isHubLaneId = () => false;
export const kindOf = (a) => a.labels?.role ?? 'worker';`,
);
writeFileSync(join(hdrDir, "identity.mjs"), `export * from ${JSON.stringify(identityUrl)};\n`);
writeFileSync(
  join(hdrDir, "boringLocation.mjs"),
  transformSync("boringLocation.ts", readSrc("boringLocation.ts"), { lang: "ts" }).code.replace("./teams.ts", "./teams.mjs"),
);
writeFileSync(join(hdrDir, "utilityIconsLogic.mjs"), transformSync("utilityIconsLogic.ts", readSrc("utilityIconsLogic.ts"), { lang: "ts" }).code);
writeFileSync(join(hdrDir, "utilityIcons.mjs"), `import React from ${JSON.stringify(reactUrl)};\n` + transformSync("utilityIcons.tsx", readSrc("utilityIcons.tsx"), { lang: "tsx", jsx: { runtime: "classic" } }).code.replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`));
stub("pixel.mjs", "export const providerSpec = () => ({ name: 'Test' });");
stub("BoringAde.mjs", "export const boringStateGlyph = () => 'idle';");
stub("DrawerHeader.mjs", "export const AttachFiles = () => null;\nexport const HardeningBar = () => null;\nexport const NeedsYouControls = () => null;\nexport const SessionActions = () => null;\nexport const formatCostUsd = (n) => `$${n}`;");
stub("useAgentConfig.mjs", "export const useAgentConfig = () => ({ providerSelect: null, modelControl: null, modeSelect: null, thinkingSelect: null, providerSwitchBtn: null, staged: null, modelError: '', reloadError: '', setReloadError() {}, effectiveProv: { name: 'Test' } });");
stub("FeaturesMenu.mjs", "export const FeaturesMenu = () => null;");
stub("ContextChip.mjs", "export const AgentContextChip = () => null;");
stub("SandboxView.mjs", "export const SandboxView = () => null;");
stub("antigravity.mjs", "export const CANCEL_AND_RESUME_PROMPT = () => '';\nexport const auditAntigravityAgent = () => ({ a5ReadBlocked: false, a3HungTool: null });");
stub("pinActions.mjs", "export const openBriefEditor = () => {};");
stub("boringHeaderStrip.mjs", "export const BORING_CTX_WARN_PCT = 72;\nexport const boringHeaderStrip = () => [];\nexport const boringNeedsYouStall = () => null;\nexport const formatToolMinutes = (s) => `${s}`;\nexport const shortToolName = (n) => n;");
stub("attentionItems.mjs", "export const openToolOf = () => null;");
stub("profiles.mjs", "export const useProfiles = () => ({ roles: undefined });\nexport const roleNameFor = () => null;\nexport const shortModel = (m) => String(m ?? '');");
writeFileSync(
  join(hdrDir, "BoringAgentHeader.mjs"),
  transformSync("BoringAgentHeader.tsx", readSrc("BoringAgentHeader.tsx"), { lang: "tsx", jsx: { runtime: "classic" } })
    .code.replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
    .replace(/from "\.\.\/server\/([\w-]+\.mjs)"/g, (_m, f) => `from ${JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "..", "server", f)).href)}`)
    .replace(/from "react"/g, `from ${JSON.stringify(reactUrl)}`)
    .replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`),
);
const { BoringAgentHeader, readableLeadTitle } = await import(pathToFileURL(join(hdrDir, "BoringAgentHeader.mjs")).href);

const baseHeaderProps = {
  agentType: "lead", used: 0, budget: undefined, isBs: false, bsPct: 0, warnTokens: 1000, bsUsedTokens: 0,
  restarting: false, planHandedOff: false, doRestart: async () => {}, toggleSummary() {}, summaryOpen: false,
  setInboxPopoverOpen() {}, inboxPopoverOpen: false, inboxDumpText: "", setInboxDumpText() {}, inboxParking: false,
  inboxToast: "", parkToInbox() {}, summaryText: "", setSummaryText() {}, summaryPath: "", summaryLoading: false,
  summarySaving: false, saveSummary: async () => {}, laneId: "release-beta", att: null, dockOpen: false, onToggleDock() {},
  onClose() {}, chatOnly: true, entries: [], active: true, restartedFrom: "", feedbackDismissed: true, onFeedback: async () => {},
};

test("BoringAgentHeader passes preferTeamId in readableLeadTitle and headerLaneCode across Squads sharing a code", () => {
  const betaLead = {
    id: "rn-beta-lead",
    status: "idle",
    title: "fallback",
    cwd: "/tmp/beta",
    updatedAt: "2026-11-30T00:00:00Z",
    labels: { role: "lead", lane: "@rel", team: "beta", ord: "7" },
    pendingPermissions: [],
  };
  assert.equal(readableLeadTitle(betaLead), "Release Beta · Lead 7");

  const leadHtml = renderToStaticMarkup(React.createElement(BoringAgentHeader, { ...baseHeaderProps, agent: betaLead, agentType: "lead" }));
  assert.match(leadHtml, /data-testid="boring-agent-name"[^>]*><span>Release Beta · Lead 7<\/span>/);
  assert.match(leadHtml, /data-testid="boring-agent-role"[^>]*>Lead · @release-beta</);
  assert.doesNotMatch(leadHtml, /Release Alpha|@release-alpha/);

  const betaWorker = {
    ...betaLead,
    id: "rn-beta-worker",
    title: "Worker 1",
    labels: { role: "worker", lane: "@rel", team: "beta" },
  };
  const workerHtml = renderToStaticMarkup(React.createElement(BoringAgentHeader, { ...baseHeaderProps, agent: betaWorker, agentType: "worker" }));
  assert.match(workerHtml, /data-testid="boring-agent-role"[^>]*>Worker · @release-beta</);
  assert.doesNotMatch(workerHtml, /@release-alpha/);
});

// idea-1228 (2): assignAgentToLane reports an ambiguous lane code naming the matching live lanes.
async function withTeamsRegistry(teams, fn) {
  const prevTeams = getTeams();
  const load = async (list) => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ teams: list, revision: "t" }) });
    try {
      await refreshTeams();
    } finally {
      globalThis.fetch = prevFetch;
    }
  };
  await load(teams);
  try {
    await fn();
  } finally {
    await load(prevTeams);
  }
}

test("assignAgentToLane reports ambiguous live lane codes instead of Unknown lane", async () => {
  const teams = [
    {
      id: "s",
      name: "S",
      color: "#0ff",
      paths: [],
      lanes: [
        lane("alpha-x", "Alpha X", { code: "Xx" }),
        lane("beta-x", "Beta X", { code: "Xx" }),
      ],
    },
  ];
  const orphan = { id: "rn-orph", status: "idle", title: "Orphan", cwd: "/tmp", updatedAt: "2026-11-30T00:00:00Z", labels: { orphan: "1" } };
  await withTeamsRegistry(teams, async () => {
    await assert.rejects(
      () => assignAgentToLane(orphan, "@xx"),
      (err) => {
        assert.match(err.message, /ambiguous/i);
        assert.match(err.message, /@xx/);
        assert.match(err.message, /2 live lanes/);
        assert.match(err.message, /alpha-x, beta-x/);
        assert.doesNotMatch(err.message, /Unknown lane/);
        return true;
      },
    );
    await assert.rejects(
      () => assignAgentToLane(orphan, "xx"),
      /Lane code @xx is ambiguous: matches 2 live lanes \(alpha-x, beta-x\)/,
    );
    await assert.rejects(() => assignAgentToLane(orphan, "@nope"), /Unknown lane "@nope"/);
    const ok = await assignAgentToLane(orphan, "alpha-x");
    assert.equal(ok.laneId, "alpha-x");
    assert.equal(ok.teamId, "s");
  });
});
