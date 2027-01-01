// @desk D1 (docs/PLAN_DESK_DECISION_DESK.md): structured needs-you fields on `vs log needs-you`,
// `POST/GET /__vibesquad/log`, and `POST/GET /__vibesquad/vs-log`.
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = (p = "vs-ny-") => { const d = mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });

const HOME = tmp("vs-ny-home-");
const ROOT = tmp("vs-ny-root-");
process.env.VIBESQUAD_HOME = HOME;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
delete process.env.VS_AGENT_ID;
delete process.env.PASEO_AGENT_ID;
delete process.env.VS_AGENT_TOKEN;

writeFileSync(
  path.join(ROOT, "teams.json"),
  JSON.stringify({ teams: [{ id: "sq", name: "Squad", paths: [], lanes: [{ id: "sq", name: "Hub", hub: true }, { id: "desk", name: "Desk" }] }] }),
  "utf8",
);

const { localTokenHeaders } = await import("../server/local-token.mjs");
const { getLocalToken } = await import("../server/auth.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const { parseArgs } = await import("../cli/vs.mjs");
const {
  validateNeedsYouFields,
  LEGACY_NEEDS_YOU_GATES,
  needsYouWarnings,
  normalizeNeedsYouGate,
  NEEDS_YOU_GATES,
  NEEDS_YOU_GATE_WARNING,
  NEEDS_YOU_LETTERED_WARNING,
  NEEDS_YOU_MAX_FIELD,
  NEEDS_YOU_MAX_ALTS,
  NEEDS_YOU_CHAT_FYI_MAX_TEXT,
  NEEDS_YOU_NO_CARD_NOTICE,
  classifyNeedsYouGate,
  formatChatFyiText,
  isOrdinaryNewNeedsYou,
} = await import("../server/needs-you-fields.mjs");
const { collectOpenDecisions, createOpenAskIndex } = await import("../server/decisions.mjs");

// Ensure the local token exists on disk for owner-authenticated requests and CLI runs.
getLocalToken();

const mw = createVibesquadMiddleware(ROOT);
const srv = http.createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end("not found"); }));
srv.keepAliveTimeout = 0;
const port = await listen(srv);
after(() => close(srv));

async function reqJson(method, urlPath, body) {
  const headers = { ...localTokenHeaders(), ...(body !== undefined ? { "content-type": "application/json" } : {}) };
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

test("structured needs-you round-trips through POST and GET /__vibesquad/log with every field", async () => {
  const payload = {
    team: "sq",
    lane: "desk",
    type: "needs-you",
    text: "Make Decision Desk the default Normal landing page?",
    gate: "public-outward",
    decides: "Whether opening Normal mode lands on Decisions or Overview",
    do: "Make Decision Desk default landing",
    alt: ["Sidebar link only", "Keep Overview default"],
    kind: "yesno",
  };
  const post = await reqJson("POST", "/__vibesquad/log", payload);
  assert.equal(post.status, 200, post.text);
  assert.equal(post.json.type, "needs-you");
  assert.equal(post.json.text, payload.text);
  assert.equal(post.json.summary, payload.text);
  assert.equal(post.json.decides, payload.decides);
  assert.equal(post.json.do, payload.do);
  assert.deepEqual(post.json.alt, payload.alt);
  assert.equal(post.json.kind, "yesno");

  const get = await reqJson("GET", "/__vibesquad/log?team=sq");
  assert.equal(get.status, 200);
  const found = get.json.find((e) => e.ts === post.json.ts && e.text === payload.text);
  assert.ok(found, "stored entry returned on GET /__vibesquad/log");
  assert.equal(found.summary, payload.text);
  assert.equal(found.decides, payload.decides);
  assert.equal(found.do, payload.do);
  assert.deepEqual(found.alt, payload.alt);
  assert.equal(found.kind, "yesno");
});

test("explicit gate=none ordinary ask routes to chat FYI while missing/invalid gates fail safe with no structured keys added", async () => {
  const post = await reqJson("POST", "/__vibesquad/log", {
    team: "sq",
    lane: "desk",
    type: "needs-you",
    text: "Plain free-text escalation",
    gate: "none",
  });
  assert.equal(post.status, 200, post.text);
  assert.equal(post.json.type, "decision");
  assert.equal(post.json.chatFyi, true);
  assert.match(post.json.text, /FYI — going ahead on lean — Plain free-text escalation/);
  assert.equal(post.json.gate, "none");
  assert.equal(post.json.note, NEEDS_YOU_NO_CARD_NOTICE);
  for (const k of ["summary", "decides", "do", "alt", "kind"]) {
    assert.equal(k in post.json, false, `free-text FYI entry must not contain ${k}`);
  }
  const get = await reqJson("GET", "/__vibesquad/log?team=sq");
  const found = get.json.find((e) => e.ts === post.json.ts && e.chatFyi && e.text.includes("Plain free-text escalation"));
  assert.ok(found);
  assert.equal(found.gate, "none");
  for (const k of ["summary", "decides", "do", "alt", "kind"]) {
    assert.equal(k in found, false, `read-back free-text FYI entry must not contain ${k}`);
  }

  const missing = await reqJson("POST", "/__vibesquad/log", {
    team: "sq",
    lane: "desk",
    type: "needs-you",
    text: "Missing gate free-text escalation",
  });
  assert.equal(missing.status, 200, missing.text);
  assert.equal(missing.json.type, "needs-you");
  assert.equal(missing.json.text, "Missing gate free-text escalation");
  assert.equal(missing.json.gate, "none");
  assert.equal(missing.json.gateExplicitNone, undefined);
  assert.equal(missing.json.chatFyi, undefined);
  assert.equal(missing.json.warning, NEEDS_YOU_GATE_WARNING);
  for (const k of ["summary", "decides", "do", "alt", "kind"]) {
    assert.equal(k in missing.json, false, `missing-gate fail-safe entry must not contain ${k}`);
  }

  const invalid = await reqJson("POST", "/__vibesquad/log", {
    team: "sq",
    lane: "desk",
    type: "needs-you",
    text: "Ambiguous gate free-text escalation",
    gate: "ambiguous-gate",
  });
  assert.equal(invalid.status, 200, invalid.text);
  assert.equal(invalid.json.type, "needs-you");
  assert.equal(invalid.json.text, "Ambiguous gate free-text escalation");
  assert.equal(invalid.json.gate, "none");
  assert.equal(invalid.json.gateAmbiguous, true);
  assert.equal(invalid.json.warning, NEEDS_YOU_GATE_WARNING);
  for (const k of ["summary", "decides", "do", "alt", "kind"]) {
    assert.equal(k in invalid.json, false, `fail-safe free-text entry must not contain ${k}`);
  }
});

test("bad kind, over-long fields, and too many alts are rejected with 400", async () => {
  const base = { team: "sq", lane: "desk", type: "needs-you", text: "Need a call" };
  const badKind = await reqJson("POST", "/__vibesquad/log", { ...base, kind: "maybe" });
  assert.equal(badKind.status, 400);
  assert.match(badKind.json.error, /invalid kind/i);

  const longDecides = await reqJson("POST", "/__vibesquad/log", { ...base, decides: "d".repeat(NEEDS_YOU_MAX_FIELD + 1) });
  assert.equal(longDecides.status, 400);
  assert.match(longDecides.json.error, /decides.*limit 240/i);

  const longDo = await reqJson("POST", "/__vibesquad/log", { ...base, do: "l".repeat(NEEDS_YOU_MAX_FIELD + 1) });
  assert.equal(longDo.status, 400);
  assert.match(longDo.json.error, /do.*limit 240/i);

  const longAlt = await reqJson("POST", "/__vibesquad/log", { ...base, alt: ["ok", "a".repeat(NEEDS_YOU_MAX_FIELD + 1)] });
  assert.equal(longAlt.status, 400);
  assert.match(longAlt.json.error, /alt.*limit 240/i);

  const tooManyAlts = await reqJson("POST", "/__vibesquad/log", {
    ...base,
    alt: Array.from({ length: NEEDS_YOU_MAX_ALTS + 1 }, (_, i) => `opt ${i}`),
  });
  assert.equal(tooManyAlts.status, 400);
  assert.match(tooManyAlts.json.error, /max 6/i);

  const badAltType = await reqJson("POST", "/__vibesquad/log", { ...base, alt: 123 });
  assert.equal(badAltType.status, 400);
});

test("240-char ask with structured flags succeeds (flags do not eat into text budget)", async () => {
  const maxAsk = "a".repeat(240);
  const maxDecides = "b".repeat(240);
  const maxDo = "c".repeat(240);
  const post = await reqJson("POST", "/__vibesquad/log", {
    team: "sq",
    lane: "desk",
    type: "needs-you",
    text: maxAsk,
    gate: "public-outward",
    decides: maxDecides,
    do: maxDo,
    alt: ["d".repeat(240)],
    kind: "answer",
  });
  assert.equal(post.status, 200, post.text);
  assert.equal(post.json.text.length, 240);
  assert.equal(post.json.decides.length, 240);
  assert.equal(post.json.do.length, 240);
  assert.equal(post.json.alt[0].length, 240);
});

test("idea-4492: gate validation, normalization, warnings, HTTP storage, and Decision Desk visibility", async () => {
  assert.deepEqual(NEEDS_YOU_GATES, ["secrets", "delete", "money", "tierA-security", "irreversible", "public-outward"]);
  assert.deepEqual(LEGACY_NEEDS_YOU_GATES, ["master-push", "scope-change"]);
  for (const g of NEEDS_YOU_GATES) {
    assert.equal(normalizeNeedsYouGate(g), g);
    assert.equal(normalizeNeedsYouGate(g.toUpperCase()), g);
  }
  for (const g of LEGACY_NEEDS_YOU_GATES) {
    assert.equal(normalizeNeedsYouGate(g), "", `legacy gate ${g} rejected for new writes`);
    assert.equal(normalizeNeedsYouGate(g, { allowLegacy: true }), g, `legacy gate ${g} accepted on read`);
    assert.equal(normalizeNeedsYouGate(g.toUpperCase(), { allowLegacy: true }), g);
  }
  for (const bad of ["", "none", "bogus", null, undefined, 42]) {
    assert.equal(normalizeNeedsYouGate(bad), "");
    assert.equal(normalizeNeedsYouGate(bad, { allowLegacy: true }), "");
  }

  assert.equal(validateNeedsYouFields("done", "shipped", { gate: "secrets" }), null);
  assert.deepEqual(validateNeedsYouFields("needs-you", "Rotate key?", { gate: "secrets" }), { gate: "secrets" });
  assert.deepEqual(validateNeedsYouFields("needs-you", "Rotate key?", { gate: "bogus" }), { gate: "none", gateAmbiguous: true });
  assert.deepEqual(validateNeedsYouFields("needs-you", "Push private master?", { gate: "master-push" }), { gate: "none", gateAmbiguous: true });
  assert.deepEqual(validateNeedsYouFields("needs-you", "Tweak scope?", { gate: "scope-change" }), { gate: "none", gateAmbiguous: true });
  assert.deepEqual(validateNeedsYouFields("needs-you", "Blank gate?", { gate: "   " }), { gate: "none", gateAmbiguous: true });
  assert.deepEqual(validateNeedsYouFields("needs-you", "Rotate key?", { gate: "none" }), { gate: "none" });
  assert.deepEqual(
    validateNeedsYouFields("needs-you", "Rotate key?", { decides: "d", gate: "tiera-security" }),
    { summary: "Rotate key?", decides: "d", gate: "tierA-security" },
  );

  assert.deepEqual(needsYouWarnings("needs-you", "Rotate key?", { gate: "secrets" }), []);
  assert.deepEqual(needsYouWarnings("needs-you", "Publish release?", { gate: "public-outward" }), []);
  assert.deepEqual(needsYouWarnings("needs-you", "Drop prod DB?", { gate: "irreversible" }), []);
  assert.deepEqual(needsYouWarnings("needs-you", "Push private master?", { gate: "master-push" }), [NEEDS_YOU_GATE_WARNING]);
  assert.deepEqual(needsYouWarnings("needs-you", "Tweak scope?", { gate: "scope-change" }), [NEEDS_YOU_GATE_WARNING]);
  assert.deepEqual(needsYouWarnings("needs-you", "Rotate key?", null), [NEEDS_YOU_GATE_WARNING]);
  assert.deepEqual(needsYouWarnings("needs-you", "Rotate key?", { gate: "none" }), [NEEDS_YOU_GATE_WARNING]);
  assert.deepEqual(needsYouWarnings("needs-you", "Rotate key?", { gate: "bogus" }), [NEEDS_YOU_GATE_WARNING]);
  assert.deepEqual(needsYouWarnings("needs-you", "Pick A or B?", null), [NEEDS_YOU_GATE_WARNING, NEEDS_YOU_LETTERED_WARNING]);
  assert.deepEqual(needsYouWarnings("blocker", "Pick A or B?", null), []);

  const f = parseArgs(["log", "needs-you", "Spend money?", "--gate", "money"]);
  assert.equal(f.gate, "money");
  assert.throws(() => parseArgs(["log", "needs-you", "Ask?", "--gate", "--kind", "yesno"]), /--gate needs a value/);
  assert.throws(() => parseArgs(["log", "needs-you", "Ask?", "--gate"]), /--gate needs a value/);

  const gated = await reqJson("POST", "/__vibesquad/log", {
    team: "sq", lane: "desk", type: "needs-you", text: "Buy domain?", gate: "money",
  });
  assert.equal(gated.status, 200, gated.text);
  assert.equal(gated.json.gate, "money");
  assert.equal(gated.json.warning, undefined);
  assert.equal("summary" in gated.json, false);

  const missingGate = await reqJson("POST", "/__vibesquad/log", {
    team: "sq", lane: "desk", type: "needs-you", text: "Legacy route no gate?",
  });
  assert.equal(missingGate.status, 200, missingGate.text);
  assert.equal(missingGate.json.type, "needs-you");
  assert.equal(missingGate.json.chatFyi, undefined);
  assert.equal(missingGate.json.gate, "none");
  assert.equal(missingGate.json.warning, NEEDS_YOU_GATE_WARNING);
  assert.equal("summary" in missingGate.json, false);

  const explicitNone = await reqJson("POST", "/__vibesquad/log", {
    team: "sq", lane: "desk", type: "needs-you", text: "Explicit none route?", gate: "none",
  });
  assert.equal(explicitNone.status, 200, explicitNone.text);
  assert.equal(explicitNone.json.type, "decision");
  assert.equal(explicitNone.json.chatFyi, true);
  assert.equal(explicitNone.json.gate, "none");
  assert.equal(explicitNone.json.warning, undefined);
  assert.equal("summary" in explicitNone.json, false);

  const badGate = await reqJson("POST", "/__vibesquad/log", {
    team: "sq", lane: "desk", type: "needs-you", text: "Bad gate still logged?", gate: "nope",
  });
  assert.equal(badGate.status, 200, badGate.text);
  assert.equal(badGate.json.type, "needs-you");
  assert.equal(badGate.json.gate, "none");
  assert.equal(badGate.json.gateAmbiguous, true);
  assert.equal(badGate.json.warning, NEEDS_YOU_GATE_WARNING);
  assert.equal("summary" in badGate.json, false);

  const vsMissing = await reqJson("POST", "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "desk", type: "needs-you", text: "vs-log no gate?",
  });
  assert.equal(vsMissing.status, 200, vsMissing.text);
  assert.equal(vsMissing.json.ok, true);
  assert.ok(vsMissing.json.decisionId, "missing gate fails closed to a Decision Desk card");
  assert.equal(vsMissing.json.entry.type, "needs-you");
  assert.equal(vsMissing.json.entry.chatFyi, undefined);
  assert.equal(vsMissing.json.entry.gate, "none");
  assert.equal(vsMissing.json.warning, NEEDS_YOU_GATE_WARNING);
  assert.equal("summary" in vsMissing.json.entry, false);
  assert.equal("warning" in vsMissing.json.entry, false);

  const vsExplicitNone = await reqJson("POST", "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "desk", type: "needs-you", text: "vs-log explicit none?", gate: "none",
  });
  assert.equal(vsExplicitNone.status, 200, vsExplicitNone.text);
  assert.equal(vsExplicitNone.json.ok, true);
  assert.equal(vsExplicitNone.json.decisionId, undefined);
  assert.equal(vsExplicitNone.json.entry.type, "decision");
  assert.equal(vsExplicitNone.json.entry.chatFyi, true);
  assert.equal(vsExplicitNone.json.entry.gate, "none");
  assert.equal(vsExplicitNone.json.warning, undefined);
  assert.equal("summary" in vsExplicitNone.json.entry, false);
  assert.equal("warning" in vsExplicitNone.json.entry, false);

  const vsBad = await reqJson("POST", "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "desk", type: "needs-you", text: "vs-log bad gate?", gate: "nope",
  });
  assert.equal(vsBad.status, 200, vsBad.text);
  assert.equal(vsBad.json.ok, true);
  assert.ok(vsBad.json.decisionId, "invalid gate fails safe to a Decision Desk card");
  assert.equal(vsBad.json.entry.type, "needs-you");
  assert.equal(vsBad.json.entry.gate, "none");
  assert.equal(vsBad.json.entry.gateAmbiguous, true);
  assert.equal(vsBad.json.warning, NEEDS_YOU_GATE_WARNING);
  assert.equal("summary" in vsBad.json.entry, false);

  const vsValid = await reqJson("POST", "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "desk", type: "needs-you", text: "vs-log valid gate?", gate: "tiera-security",
  });
  assert.equal(vsValid.status, 200, vsValid.text);
  assert.equal(vsValid.json.ok, true);
  assert.ok(vsValid.json.decisionId);
  assert.equal(vsValid.json.entry.gate, "tierA-security");
  assert.equal(vsValid.json.warning, undefined);
  assert.equal("summary" in vsValid.json.entry, false);

  const logPath = path.join(HOME, "teams", "sq", "log.jsonl");
  const diskLines = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(diskLines.find((e) => e.text === "Legacy route no gate?")?.type, "needs-you");
  assert.equal(diskLines.find((e) => e.text === "vs-log no gate?")?.type, "needs-you");
  assert.equal(diskLines.find((e) => e.chatFyi && e.text.includes("Explicit none route?"))?.gate, "none");
  assert.equal(diskLines.find((e) => e.chatFyi && e.text.includes("vs-log explicit none?"))?.gate, "none");
  assert.equal(diskLines.find((e) => e.text === "vs-log bad gate?")?.gate, "none");
  assert.equal(diskLines.find((e) => e.text === "vs-log valid gate?")?.gate, "tierA-security");
  assert.equal("warning" in diskLines.find((e) => e.chatFyi && e.text.includes("vs-log explicit none?")), false);

  // Reader fallback: old log entries written without gate still read as "none" and stay open (ambiguous legacy),
  // and legacy master-push/scope-change gates stay preserved on read (idea-4603).
  writeFileSync(
    logPath,
    readFileSync(logPath, "utf8") + [
      { ts: new Date().toISOString(), agent: "you", lane: "desk", team: "sq", type: "needs-you", text: "Old entry without gate", refs: [] },
      { ts: new Date().toISOString(), agent: "you", lane: "desk", team: "sq", type: "needs-you", text: "Old master-push entry", gate: "master-push", refs: [] },
      { ts: new Date().toISOString(), agent: "you", lane: "desk", team: "sq", type: "needs-you", text: "Old scope-change entry", gate: "scope-change", refs: [] },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n",
    "utf8",
  );

  const open = await collectOpenDecisions({
    teams: [{ id: "sq", name: "Squad", lanes: [{ id: "sq", name: "Hub", hub: true }, { id: "desk", name: "Desk" }] }],
    agents: [],
    homeDir: HOME,
  });
  const openGated = open.find((i) => i.rawText === "Buy domain?");
  const openBad = open.find((i) => i.rawText === "Bad gate still logged?");
  const openVsBad = open.find((i) => i.rawText === "vs-log bad gate?");
  const openPlain = open.find((i) => i.rawText.includes("Plain free-text escalation"));
  const openMissing = open.find((i) => i.rawText === "Missing gate free-text escalation");
  const openVsMissing = open.find((i) => i.rawText === "vs-log no gate?");
  const openVsExplicitNone = open.find((i) => i.rawText.includes("vs-log explicit none?"));
  const openLegacy = open.find((i) => i.rawText === "Old entry without gate");
  const openLegacyPush = open.find((i) => i.rawText === "Old master-push entry");
  const openLegacyScope = open.find((i) => i.rawText === "Old scope-change entry");
  assert.equal(openGated?.gate, "money");
  assert.equal(openGated?.structured, false);
  assert.equal(openBad?.gate, "none");
  assert.equal(openBad?.structured, false);
  assert.equal(openVsBad?.gate, "none");
  assert.equal(openPlain, undefined);
  assert.equal(openMissing?.gate, "none");
  assert.equal(openVsMissing?.gate, "none");
  assert.equal(openVsExplicitNone, undefined);
  assert.equal(openLegacy?.gate, "none");
  assert.equal(openLegacyPush?.gate, "master-push");
  assert.equal(openLegacyScope?.gate, "scope-change");
});

test("parseArgs parses --decides, --lean, repeatable --alt, and --kind", () => {
  const f = parseArgs([
    "log", "needs-you", "Ship now?",
    "--decides", "Whether beta goes out tonight",
    "--lean", "Ship beta now",
    "--alt", "Wait for D2",
    "--alt", "Skip beta",
    "--kind", "offscreen",
  ]);
  assert.deepEqual(f._, ["log", "needs-you", "Ship now?"]);
  assert.equal(f.decides, "Whether beta goes out tonight");
  assert.equal(f.lean, "Ship beta now");
  assert.deepEqual(f.alt, ["Wait for D2", "Skip beta"]);
  assert.equal(f.kind, "offscreen");
});

test("validateNeedsYouFields ignores non-needs-you types and deduplicates alt matching do", () => {
  assert.equal(validateNeedsYouFields("done", "shipped", { decides: "x" }), null);
  assert.equal(validateNeedsYouFields("needs-you", "plain", {}), null);
  const v = validateNeedsYouFields("needs-you", "Ask?", { do: "Option A", alt: ["option a", "Option B"], kind: "YESNO" });
  assert.deepEqual(v, { summary: "Ask?", do: "Option A", alt: ["Option B"], kind: "yesno" });
});

test("CLI `vs log needs-you` writes structured entry, keeps free-text unchanged, rejects bad flags, and documents flags in --help", () => {
  const cliPath = path.resolve("cli/vs.mjs");
  const env = {
    ...process.env,
    VIBESQUAD_HOME: HOME,
    VIBESQUAD_IGNORE_HOME_TEAMS: "1",
    VIBESQUAD_PORT: String(port),
  };
  delete env.VS_AGENT_ID;
  delete env.PASEO_AGENT_ID;
  delete env.VS_AGENT_TOKEN;

  const help = spawnSync(process.execPath, [cliPath, "--help"], { env, encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /vs log needs-you.*--gate secrets\|delete\|money\|tierA-security\|irreversible\|public-outward\|none.*--decides.*--lean.*--alt.*--kind/);

  const structured = spawnSync(
    process.execPath,
    [
      cliPath, "log", "needs-you", "Publish public release after D1?",
      "--team", "sq", "--lane", "desk",
      "--gate", "public-outward",
      "--decides", "Whether the public repo gets D1 before D2 starts",
      "--lean", "Publish right after merge",
      "--alt", "Batch with D2",
      "--alt", "Hold until D4",
      "--kind", "yesno",
    ],
    { env, encoding: "utf8" },
  );
  assert.equal(structured.status, 0, structured.stderr);
  assert.doesNotMatch(structured.stderr, /warning/);
  const parsed = JSON.parse(structured.stdout.trim());
  assert.equal(parsed.type, "needs-you");
  assert.equal(parsed.summary, "Publish public release after D1?");
  assert.equal(parsed.decides, "Whether the public repo gets D1 before D2 starts");
  assert.equal(parsed.do, "Publish right after merge");
  assert.deepEqual(parsed.alt, ["Batch with D2", "Hold until D4"]);
  assert.equal(parsed.kind, "yesno");
  assert.equal(parsed.gate, "public-outward");

  const freeTextMissing = spawnSync(
    process.execPath,
    [cliPath, "log", "needs-you", "Legacy free text", "--team", "sq", "--lane", "desk"],
    { env, encoding: "utf8" },
  );
  assert.equal(freeTextMissing.status, 0, freeTextMissing.stderr);
  assert.match(freeTextMissing.stderr, /warning:.*hard gates only.*R13/);
  const freeMissingParsed = JSON.parse(freeTextMissing.stdout.trim());
  assert.equal(freeMissingParsed.type, "needs-you");
  assert.equal(freeMissingParsed.chatFyi, undefined);
  assert.equal(freeMissingParsed.text, "Legacy free text");
  assert.equal(freeMissingParsed.gate, "none");
  assert.equal("decides" in freeMissingParsed, false);
  assert.equal("kind" in freeMissingParsed, false);
  assert.equal("summary" in freeMissingParsed, false);

  const freeText = spawnSync(
    process.execPath,
    [cliPath, "log", "needs-you", "Ordinary free text", "--gate", "none", "--team", "sq", "--lane", "desk"],
    { env, encoding: "utf8" },
  );
  assert.equal(freeText.status, 0, freeText.stderr);
  assert.ok(freeText.stderr.includes(NEEDS_YOU_NO_CARD_NOTICE), freeText.stderr);
  assert.doesNotMatch(freeText.stderr, /warning:/);
  const freeParsed = JSON.parse(freeText.stdout.trim());
  assert.equal(freeParsed.type, "decision");
  assert.equal(freeParsed.chatFyi, true);
  assert.match(freeParsed.text, /FYI — going ahead on lean — Ordinary free text/);
  assert.equal("decides" in freeParsed, false);
  assert.equal("kind" in freeParsed, false);
  assert.equal("summary" in freeParsed, false);
  assert.equal(freeParsed.gate, "none");

  const unknownGate = spawnSync(
    process.execPath,
    [cliPath, "log", "needs-you", "Reversible UI tweak?", "--team", "sq", "--lane", "desk", "--gate", "bogus"],
    { env, encoding: "utf8" },
  );
  assert.equal(unknownGate.status, 0, unknownGate.stderr);
  assert.match(unknownGate.stderr, /warning:.*hard gates only.*R13/);
  const unknownParsed = JSON.parse(unknownGate.stdout.trim());
  assert.equal(unknownParsed.type, "needs-you");
  assert.equal(unknownParsed.gate, "none");
  assert.equal(unknownParsed.gateAmbiguous, true);
  assert.equal("summary" in unknownParsed, false);

  const canonGate = spawnSync(
    process.execPath,
    [cliPath, "log", "needs-you", "Auth change?", "--team", "sq", "--lane", "desk", "--gate", "tiera-security"],
    { env, encoding: "utf8" },
  );
  assert.equal(canonGate.status, 0, canonGate.stderr);
  assert.doesNotMatch(canonGate.stderr, /warning/);
  assert.equal(JSON.parse(canonGate.stdout.trim()).gate, "tierA-security");

  const legacyGate = spawnSync(
    process.execPath,
    [cliPath, "log", "needs-you", "Push private master?", "--team", "sq", "--lane", "desk", "--gate", "master-push"],
    { env, encoding: "utf8" },
  );
  assert.equal(legacyGate.status, 0, legacyGate.stderr);
  assert.match(legacyGate.stderr, /warning:.*hard gates only.*R13/);
  assert.equal(JSON.parse(legacyGate.stdout.trim()).gate, "none");

  const wrongGateType = spawnSync(
    process.execPath,
    [cliPath, "log", "decision", "Decided X", "--team", "sq", "--lane", "desk", "--gate", "public-outward"],
    { env, encoding: "utf8" },
  );
  assert.notEqual(wrongGateType.status, 0);
  assert.match(wrongGateType.stderr, /needs-you entries only/);

  const bareGateBeforeFlag = spawnSync(
    process.execPath,
    [cliPath, "log", "needs-you", "Ask?", "--team", "sq", "--lane", "desk", "--gate", "--kind", "yesno"],
    { env, encoding: "utf8" },
  );
  assert.notEqual(bareGateBeforeFlag.status, 0);
  assert.match(bareGateBeforeFlag.stderr, /--gate needs a value/);

  const bareGateAtEnd = spawnSync(
    process.execPath,
    [cliPath, "log", "needs-you", "Ask?", "--team", "sq", "--lane", "desk", "--gate"],
    { env, encoding: "utf8" },
  );
  assert.notEqual(bareGateAtEnd.status, 0);
  assert.match(bareGateAtEnd.stderr, /--gate needs a value/);

  const wrongType = spawnSync(
    process.execPath,
    [cliPath, "log", "decision", "Decided X", "--team", "sq", "--lane", "desk", "--decides", "nope"],
    { env, encoding: "utf8" },
  );
  assert.notEqual(wrongType.status, 0);
  assert.match(wrongType.stderr, /needs-you entries only/);

  const badKind = spawnSync(
    process.execPath,
    [cliPath, "log", "needs-you", "Ask?", "--team", "sq", "--lane", "desk", "--kind", "bogus"],
    { env, encoding: "utf8" },
  );
  assert.notEqual(badKind.status, 0);
  assert.match(badKind.stderr, /invalid kind/);

  // Verify the JSONL file on disk persisted the structured fields.
  const lines = readFileSync(path.join(HOME, "teams", "sq", "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const stored = lines.find((e) => e.ts === parsed.ts && e.summary === "Publish public release after D1?");
  assert.ok(stored, "structured entry persisted in log.jsonl");
  assert.equal(stored.kind, "yesno");
  assert.equal(stored.gate, "public-outward");
  const storedFree = lines.find((e) => e.ts === freeParsed.ts && e.chatFyi && e.text.includes("Ordinary free text"));
  assert.ok(storedFree, "explicit gate=none CLI FYI entry persisted in log.jsonl");
  assert.equal(storedFree.type, "decision");
  assert.equal(storedFree.gate, "none");
  const storedMissing = lines.find((e) => e.ts === freeMissingParsed.ts && e.text === "Legacy free text");
  assert.ok(storedMissing, "omitted-gate CLI ask persisted as fail-closed needs-you in log.jsonl");
  assert.equal(storedMissing.type, "needs-you");
});

test("D0a/H1 fail-closed validation: omitted gate, SPAWN HOLD, blank/ambiguous/legacy gates, malformed refs, protected topics, and system agents stay on Decide; explicit gate=none routes ordinary asks to FYI", () => {
  assert.equal(classifyNeedsYouGate(undefined), "missing");
  assert.equal(classifyNeedsYouGate(null), "missing");
  assert.equal(classifyNeedsYouGate("none"), "none");
  assert.equal(classifyNeedsYouGate("NONE"), "none");
  assert.equal(classifyNeedsYouGate("money"), "hard");
  assert.equal(classifyNeedsYouGate("public-outward"), "hard");
  assert.equal(classifyNeedsYouGate(""), "invalid");
  assert.equal(classifyNeedsYouGate("   "), "invalid");
  assert.equal(classifyNeedsYouGate(123), "invalid");
  assert.equal(classifyNeedsYouGate("master-push"), "invalid");
  assert.equal(classifyNeedsYouGate("scope-change"), "invalid");
  assert.equal(classifyNeedsYouGate("bogus"), "invalid");

  // H1 structural rule: missing gate / free-form text is NOT positive evidence that an ask is ordinary.
  for (const text of [
    "Use 6px border radius on tabs?",
    "Pushing to master now?",
    "Merge to master and deploy?",
    "Drop the prod bucket?",
    "Send email to customer?",
    "Rotate the AWS cert?",
  ]) {
    assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", text, agent: "rn-lead1" }), false, `omitted gate must fail closed: ${text}`);
    assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: null, text, agent: "rn-lead1" }), false, `null gate must fail closed: ${text}`);
  }

  // Explicit gate="none" on ordinary reversible ask -> FYI
  assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text: "Use 6px border radius on tabs?", agent: "rn-lead1" }), true);
  assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "NONE", text: "Reorder lane columns?", agent: "rn-lead1" }), true);

  // H1: SPAWN HOLD and billing/overage/balance notices never downgrade to FYI even with explicit gate="none"
  assert.equal(isOrdinaryNewNeedsYou({
    type: "needs-you",
    gate: "none",
    text: "SPAWN HOLD lane desk: last 3 worker spawns failed at start (w1, w2, w3; last: crash). spawn_worker refused until 5:00 PM EST (~10 min).",
    agent: "rn-lead1",
  }), false);
  assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text: "Raise paid overage cap?", agent: "rn-lead1" }), false);
  assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text: "Provider balance is low", agent: "rn-lead1" }), false);

  // Ambiguous/blank/legacy/hard gates fail closed
  for (const gate of ["", "   ", "bogus", "master-push", "scope-change", "money", "secrets", "delete", "tierA-security", "irreversible", "public-outward", 42]) {
    assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate, text: "Ordinary wording?", agent: "rn-lead1" }), false, `gate=${String(gate)} must fail closed`);
  }

  // Protected topics fail closed even with explicit gate="none" (defense-in-depth)
  for (const text of [
    "Push wave 4G to origin/master?",
    "Run irreversible migration?",
    "Post public-outward announcement?",
    "Message third-party vendor?",
    "Call external service webhook?",
    "Approve remote-gui launch?",
    "Revoke paired device?",
    "Approve pairing request?",
  ]) {
    assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text, agent: "rn-lead1" }), false, `protected text must fail closed: ${text}`);
  }

  // System agents, malformed refs, sensitive/button-only refs, and structural markers fail closed even with gate="none"
  for (const agent of ["vibesquad-server", "model-drift", "runner", "server"]) {
    assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text: "Ordinary wording?", agent }), false, `system agent ${agent} must fail closed`);
  }
  assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text: "Ordinary wording?", refs: "secret:key" }), false);
  assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text: "Ordinary wording?", refs: [123] }), false);
  assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text: "Ordinary wording?", refs: ["remote-gui:gui-1"] }), false);
  assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text: "Ordinary wording?", refs: ["spawn-hold:desk"] }), false);
  assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text: "Ordinary wording?", askNonce: "n1" }), false);
  assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text: "Ordinary wording?", slot: "my-slot" }), false);
  assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text: "Ordinary wording?", replaces: "ny-00000000000000000000" }), false);
  assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text: "Ordinary wording?", cardType: "owner-confirm" }), false);
  assert.equal(isOrdinaryNewNeedsYou({ type: "needs-you", gate: "none", text: "Ordinary wording?", kind: "action" }), false);

  // L2: formatChatFyiText is strictly bounded to NEEDS_YOU_CHAT_FYI_MAX_TEXT (600) on both new-ask and legacy-migration paths
  const boundedNew = formatChatFyiText("a".repeat(400), "b".repeat(400));
  assert.equal(boundedNew.length <= NEEDS_YOU_CHAT_FYI_MAX_TEXT, true, `expected <= ${NEEDS_YOU_CHAT_FYI_MAX_TEXT}, got ${boundedNew.length}`);
  assert.ok(boundedNew.endsWith("…"));
  const boundedLegacy = formatChatFyiText("a".repeat(400), "b".repeat(400), { movedFromLegacy: true });
  assert.equal(boundedLegacy.length <= NEEDS_YOU_CHAT_FYI_MAX_TEXT, true, `expected <= ${NEEDS_YOU_CHAT_FYI_MAX_TEXT}, got ${boundedLegacy.length}`);
  assert.ok(boundedLegacy.endsWith("… (moved to chat)"));
});

test("D0b legacy migration: confirmed ordinary legacy asks move to chat FYI idempotently; historical flattened/protected/ambiguous asks stay open", async () => {
  const migHome = tmp("vs-d0b-mig-");
  const teamDir = path.join(migHome, "teams", "mig");
  mkdirSync(teamDir, { recursive: true });
  const nowIso = new Date().toISOString();
  const seed = [
    // Confirmed ordinary legacy ask (explicitly stamped gateExplicitNone: true + gate: "none") -> moves to chat FYI.
    { ts: nowIso, agent: "rn-lead1", lane: "desk", team: "mig", type: "needs-you", gate: "none", gateExplicitNone: true, summary: "Use rounded corners on tabs?", do: "Use 6px radius", text: "Use rounded corners on tabs?", refs: [] },
    // Historical flattened gate: "none" (no gateExplicitNone) -> MUST stay open.
    { ts: nowIso, agent: "rn-lead1", lane: "desk", team: "mig", type: "needs-you", gate: "none", text: "Ship wave 4G?", refs: [] },
    // Pre-gate ambiguous ask (no gate field) -> MUST stay open.
    { ts: nowIso, agent: "rn-lead1", lane: "desk", team: "mig", type: "needs-you", text: "Pre-gate ambiguous ask", refs: [] },
    // Protected topic even if stamped -> MUST stay open.
    { ts: nowIso, agent: "rn-lead1", lane: "desk", team: "mig", type: "needs-you", gate: "none", gateExplicitNone: true, text: "Push wave 4G to origin/master?", refs: [] },
    // Legacy explicit master-push gate -> MUST stay open.
    { ts: nowIso, agent: "rn-lead1", lane: "desk", team: "mig", type: "needs-you", gate: "master-push", text: "Push reviewed wave?", refs: [] },
    // Legacy typed owner-confirm card with gate: "none" -> MUST stay open even if stamped.
    { ts: nowIso, agent: "rn-lead1", lane: "desk", team: "mig", type: "needs-you", gate: "none", gateExplicitNone: true, cardType: "owner-confirm", payload: { ok: true }, text: "Confirm ownership transfer", refs: [] },
    // Legacy slotted card with gate: "none" -> MUST stay open even if stamped.
    { ts: nowIso, agent: "rn-lead1", lane: "desk", team: "mig", type: "needs-you", gate: "none", gateExplicitNone: true, slot: "living-ask", text: "Living slot ask", refs: [] },
    // Legacy invalid/ambiguous gate -> MUST stay open.
    { ts: nowIso, agent: "rn-lead1", lane: "desk", team: "mig", type: "needs-you", gate: "bogus", text: "Invalid gate legacy ask", refs: [] },
    // Legacy system alert from vibesquad-server -> MUST stay open even if stamped.
    { ts: nowIso, agent: "vibesquad-server", lane: "desk", team: "mig", type: "needs-you", gate: "none", gateExplicitNone: true, text: "Relay flood lock triggered", refs: [] },
  ];
  const logPath = path.join(teamDir, "log.jsonl");
  writeFileSync(logPath, seed.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  const teams = [{ id: "mig", name: "Mig", lanes: [{ id: "desk", name: "Desk" }] }];

  const open1 = await collectOpenDecisions({ teams, agents: [], homeDir: migHome });
  const texts1 = open1.map((i) => i.rawText);
  assert.ok(!texts1.includes("Use rounded corners on tabs?"), "confirmed ordinary legacy ask leaves Decide");
  for (const keep of [
    "Ship wave 4G?",
    "Pre-gate ambiguous ask",
    "Push wave 4G to origin/master?",
    "Push reviewed wave?",
    "Confirm ownership transfer",
    "Living slot ask",
    "Invalid gate legacy ask",
    "Relay flood lock triggered",
  ]) {
    assert.ok(texts1.includes(keep), `expected protected/ambiguous legacy ask to stay open: ${keep}`);
  }

  // Verify the auditable close record was written to the log with reason "moved to chat".
  const linesAfter1 = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const closes1 = linesAfter1.filter((e) => e.type === "decision" && e.closeReason === "moved to chat");
  assert.equal(closes1.length, 1, "exactly one auditable moved-to-chat close written");
  assert.equal(closes1[0].agent, "vibesquad-server");
  assert.equal(closes1[0].chatFyi, true);
  assert.equal(closes1[0].withdrawn, true);
  assert.match(closes1[0].text, /FYI — going ahead on lean: Use 6px radius/);
  assert.match(closes1[0].text, /moved to chat/);
  assert.equal(Array.isArray(closes1[0].closes) && closes1[0].closes.length, 1);

  // Repeat collectOpenDecisions (even with empty closedIds) must be idempotent and write no duplicate close.
  const open2 = await collectOpenDecisions({ teams, agents: [], homeDir: migHome, closedIds: new Set() });
  assert.deepEqual(open2.map((i) => i.rawText), texts1);
  const linesAfter2 = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const closes2 = linesAfter2.filter((e) => e.type === "decision" && e.closeReason === "moved to chat");
  assert.equal(closes2.length, 1, "idempotent: no duplicate moved-to-chat close written");

  // M3: createOpenAskIndex().collectOpenDecisions applies the same ordinary-only migration and preserves historical flattened gate=none.
  const idxHome = tmp("vs-d0b-idx-");
  const idxTeamDir = path.join(idxHome, "teams", "mig");
  mkdirSync(idxTeamDir, { recursive: true });
  const idxLogPath = path.join(idxTeamDir, "log.jsonl");
  writeFileSync(idxLogPath, seed.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  const index = createOpenAskIndex();
  const idxOpen1 = await index.collectOpenDecisions({ teams, agents: [], homeDir: idxHome, closedIds: new Set() });
  const idxTexts1 = idxOpen1.map((i) => i.rawText);
  assert.ok(!idxTexts1.includes("Use rounded corners on tabs?"), "openAskIndex moves confirmed ordinary legacy ask");
  assert.ok(idxTexts1.includes("Ship wave 4G?"), "openAskIndex preserves historical flattened gate=none ask");
  assert.deepEqual(idxTexts1, texts1);
  const idxOpen2 = await index.collectOpenDecisions({ teams, agents: [], homeDir: idxHome, closedIds: new Set() });
  assert.deepEqual(idxOpen2.map((i) => i.rawText), texts1);
  const idxCloses = readFileSync(idxLogPath, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.type === "decision" && e.closeReason === "moved to chat");
  assert.equal(idxCloses.length, 1, "openAskIndex migration writes one idempotent close");
});
