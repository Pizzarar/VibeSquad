import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const homes = [];
test.after(() => { for (const h of homes) { try { rmSync(h, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });

test("logServerStart appends a metric server-start line with pid, version and reason", async () => {
  const home = mkdtempSync(join(tmpdir(), "vs-start-")); homes.push(home);
  process.env.VIBESQUAD_HOME = home;
  const { logServerStart } = await import("../server/server-start.mjs");
  const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const r = logServerStart({ rootDir: root, env: { VIBESQUAD_START_REASON: "merge", VIBESQUAD_TEAM: "vibesquad" }, pid: 4242 });
  assert.ok(r, "returned an entry");
  const line = JSON.parse(readFileSync(join(home, "teams", "vibesquad", "log.jsonl"), "utf8").trim().split("\n").pop());
  assert.equal(line.type, "metric");
  assert.equal(line.agent, "server");
  assert.match(line.text, /^server-start: pid=4242 version=\d+\.\d+\.\d+\S* reason=merge$/);
  assert.ok(readdirSync(join(home, "logs")).length > 0);
});

test("logServerStart never throws", async () => {
  const { logServerStart } = await import("../server/server-start.mjs");
  assert.doesNotThrow(() => logServerStart({ rootDir: "/nonexistent", env: { VIBESQUAD_HOME: "\0bad" } }));
});

test("serve.mjs logs server-start once the listener is up", () => {
  const s = src("server/serve.mjs");
  assert.match(s, /import \{ logServerStart \} from "\.\/server-start\.mjs"/);
  assert.match(s, /serving \$\{distDir\} on \$\{url\}`\);\n\s+logServerStart\(\{ rootDir \}\);/);
});

test("Squads Home is carried in the URL (?view=squads) so a reconnect restores it", async () => {
  assert.match(src("src/pinFocus.ts"), /startOnSquadsHome[\s\S]*get\("view"\) === "squads"/);
  assert.match(src("src/CommandPalette.tsx"), /p\.set\("view", "squads"\)/);
  assert.match(src("src/App.tsx"), /squadsHome: pinLayout && pinsHome && squadsHome/);
});

test("lead pack routes server restarts to the Overlord/@bug; only the Overlord pack restarts", async () => {
  const { HUB_LEAD_RULES, LEAD_FALLBACK_PACK } = await import("../server/hooks/agent-duties.ts");
  assert.doesNotMatch(LEAD_FALLBACK_PACK, /Restart the VibeSquad server/);
  assert.match(LEAD_FALLBACK_PACK, /Hand server restarts, post-merge runtime syncs and cross-lane tree blockers/);
  assert.match(LEAD_FALLBACK_PACK, /vs inbox add --lane bug-chaser/);
  assert.match(HUB_LEAD_RULES, /restart the VibeSquad server only when a merged change needs it, log `vs log metric/);
  assert.match(HUB_LEAD_RULES, /As soon as a merge needs a restart, run `vs restart request <tip> --needs/);
  assert.match(HUB_LEAD_RULES, /immediately asks live leads across Squads to drain/);
  assert.match(HUB_LEAD_RULES, /Use `--window` only if the owner asks/);
  assert.doesNotMatch(HUB_LEAD_RULES, /non-urgent|--urgent|13:00Z|21:00Z/);
  assert.doesNotMatch(LEAD_FALLBACK_PACK, /--urgent/, "only the Overlord requests restarts");
});

test("useDraft persists composer drafts per agent in localStorage", () => {
  const s = src("src/drafts.ts");
  assert.match(s, /localStorage/);
  assert.match(s, /export function useDraft/);
});

test("popstate applies Squads Home both ways and the saved pin never beats ?view=squads", () => {
  const app = src("src/App.tsx");
  assert.match(app, /act === "squads-home"\) enterSquadsHome\(\);\s+else exitSquadsHome\(\)/);
  const pf = src("src/pinFocus.ts");
  const guardIdx = pf.indexOf("if (state.home && state.squadsHome) { restored = true; return; }");
  const loadIdx = pf.indexOf("const savedFocus = loadSavedFocus");
  assert.ok(guardIdx > 0 && loadIdx > guardIdx, "squadsHome guard returns before loadSavedFocus");
});

test("popAction: Back from a chat returns to the squad page; view=squads goes to Squads Home", async () => {
  const { popAction } = await import("../src/pinFocusLogic.ts");
  assert.equal(popAction("?team=x&agent=abc"), "agent");
  assert.equal(popAction("?team=x"), "squad-page");
  assert.equal(popAction(""), "squad-page");
  assert.equal(popAction("?view=squads"), "squads-home");
  assert.equal(popAction("?team=x&view=squads"), "squads-home");
  assert.match(src("src/App.tsx"), /const act = popAction\(location\.search\)/);
});
