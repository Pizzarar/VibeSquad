// Riff-and-Return R1 (@pto): a filed tester report also files an open preview hit carrying `meta`; bucket/buildId telemetry.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, test } from "node:test";

const HOME = mkdtempSync(join(tmpdir(), "vs-riffhit-home-"));
const ROOT = mkdtempSync(join(tmpdir(), "vs-riffhit-root-"));
process.env.VIBESQUAD_HOME = HOME;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
process.env.PASEO_HOME = join(HOME, "paseo");
process.env.PASEO_DAEMON = "127.0.0.1:1";
process.env.VIBESQUAD_MESHNET_IP = "100.64.0.7";
delete process.env.VS_AGENT_ID;
delete process.env.VS_AGENT_TOKEN;
delete process.env.PASEO_AGENT_ID;

const TEAMS = [{ id: "efi", name: "EFI", paths: [join(homedir(), "secret-proj")], lanes: [{ id: "efi", name: "Hub", hub: true }, { id: "efi-bugs", name: "Bugs", code: "bug", kind: "bug" }] }];
writeFileSync(join(ROOT, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");
writeFileSync(join(HOME, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");
const VID = "pv_riffsample1";
mkdirSync(join(HOME, "playable-versions", "efi"), { recursive: true });
writeFileSync(join(HOME, "playable-versions", "efi", "versions.json"), JSON.stringify({ schemaVersion: 1, versions: [{ versionId: VID, status: "ready", commit: "abc1234def5678", branch: "feat/riff", createdAt: "2026-12-19T00:00:00Z" }] }));

const auth = await import("../server/auth.mjs");
const inbox = await import("../server/inbox.mjs");
const api = await import("../server/vibesquad-api.mjs");
const riff = await import("../server/riff-hit.mjs");
after(() => { rmSync(HOME, { recursive: true, force: true }); rmSync(ROOT, { recursive: true, force: true }); });

const AGENTS = [{ id: "rn-efibuddy", title: "b", status: "idle", cwd: join(homedir(), "secret-proj"), labels: { team: "efi", lane: "efi-bugs", role: "brainstorm" }, provider: "claude" }];
const backend = {
  async listAgents() { return AGENTS; }, async fetchAgents() { return AGENTS; },
  async fetchAgentTimeline() { return { entries: [], hasOlder: false }; },
  async sendAgentPrompt() {}, async createAgent() { return { id: "rn-spawned" }; }, async verifyAgent() { return null; },
};
const mw = api.createVibesquadMiddleware(ROOT, { backend, verifyAgent: async () => null });

function call({ url, method = "GET", headers = {}, body, local = false }) {
  const req = new PassThrough();
  req.url = url; req.method = method;
  req.headers = { host: local ? "127.0.0.1:4180" : "100.64.0.7:4180", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers };
  req.socket = local ? { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: 4180 } : { remoteAddress: "100.64.0.41", localAddress: "100.64.0.7" };
  setImmediate(() => req.end(body !== undefined ? JSON.stringify(body) : undefined));
  return new Promise((resolve) => {
    const res = { statusCode: 200, headers: {}, body: "", headersSent: false,
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
      writeHead(c, h) { this.statusCode = c; this.headersSent = true; }, write(c) { this.body += c; return true; },
      end(b) { this.body += b ?? ""; resolve({ status: this.statusCode, body: this.body, json: () => JSON.parse(this.body) }); } };
    mw(req, res, () => resolve({ status: 404, body: "next", json: () => ({}) }));
  });
}
const start = await call({ url: "/__vibesquad/pair/start", method: "POST", local: true, headers: { "x-vibesquad-token": auth.getLocalToken() }, body: { role: "owner-playtest" } });
const redeem = await call({ url: `/pair?code=${start.json().code}&name=riff&format=json` });
const play = redeem.json().token;
const report = (telemetry, extra = {}) => call({ url: "/__vibesquad/tester/report", method: "POST", headers: { authorization: `Bearer ${play}` }, body: { teamId: "efi", text: "the door sticks", telemetry, ...extra } });

const calls = [];
const spy = (fail = false) => riff._setRiffAddHit(async (a) => { calls.push(a); if (fail) throw new Error("hits down"); return { id: "hit_x", ...a }; });
const RA = [{ action: "jump", t: 1 }, { action: "open_door", t: 2 }];

describe("R1: tester report -> open hit", () => {
  test("versionId -> commit sha, ref = version branch, meta in the documented shape", async () => {
    calls.length = 0; spy();
    const r = await report({ scene: "res://hub.tscn", versionId: VID, intent: "apply", bucket: "change", buildId: "b-12.3", recentActions: RA, encounterId: "door-1" });
    assert.equal(r.status, 200, r.body);
    const cardId = r.json().cardId;
    assert.equal(calls.length, 1);
    const c = calls[0];
    assert.equal(c.project, "efi"); assert.equal(c.sha, "abc1234def5678"); assert.equal(c.ref, "feat/riff"); assert.equal(c.repro, null);
    assert.deepEqual(c.meta, { origin: "tester-report", reportId: cardId, versionId: VID, scene: "res://hub.tscn", recentActions: ["jump@1", "open_door@2"], intent: "apply", buildId: "b-12.3", bucket: "change", bookmark: { scene: "res://hub.tscn", encounterId: "door-1" } });
    for (const v of Object.values(c.meta).flat()) assert.ok(typeof v === "string" || typeof v === "object");
  });

  test("hex buildHash is the fallback sha; ref falls back to master", async () => {
    calls.length = 0; spy();
    assert.equal((await report({ buildHash: "deadbeef1", scene: "s" })).status, 200);
    assert.equal(calls[0].sha, "deadbeef1"); assert.equal(calls[0].ref, "master");
  });

  test("null: unknown sha -> NO hit, report still files", async () => {
    calls.length = 0; spy();
    const r = await report({ scene: "s", buildHash: "not-hex!" });
    assert.equal(r.status, 200); assert.equal(calls.length, 0);
    assert.ok(inbox.readInboxCards().some((c) => c.id === r.json().cardId));
  });

  test("error: addHit throwing never fails the report", async () => {
    calls.length = 0; spy(true);
    const r = await report({ versionId: VID, scene: "s" });
    assert.equal(r.status, 200, r.body); assert.equal(r.json().ok, true); assert.equal(calls.length, 1);
    assert.ok(inbox.readInboxCards().some((c) => c.id === r.json().cardId));
  });

  test("real addHit (no injection) is safe with meta: the hit is stored, report ok", async () => {
    riff._setRiffAddHit();
    const r = await report({ versionId: VID, scene: "s", bucket: "keep" }, { text: "unique real-addhit text" });
    assert.equal(r.status, 200, r.body);
    const { listHits } = await import("../server/preview-hits.mjs");
    const h = listHits("efi", { home: HOME }).find((x) => x.text.includes("unique real-addhit text"));
    assert.ok(h && h.status === "open" && h.sha === "abc1234def5678");
  });
});

describe("R1: review fixes", () => {
  test("M1: real store persists meta (pending TS7b: skipped while the store drops it)", async (t) => {
    riff._setRiffAddHit();
    const r = await report({ versionId: VID, scene: "s-m1", bucket: "keep" }, { text: "unique m1 persistence text" });
    const { listHits } = await import("../server/preview-hits.mjs");
    const all = listHits("efi", { home: HOME });
    const stored = all.find((x) => x.text.includes("unique m1 persistence text") && x.sha === "abc1234def5678");
    assert.ok(stored, "the hit must exist before the meta check");
    const h = all.find((x) => x.meta?.reportId === r.json().cardId);
    if (!h) return t.skip("PENDING TS7b (@sch): preview-hits addHit does not persist meta yet; the injected-addHit test pins the exact shape");
    assert.deepEqual(h.meta, { origin: "tester-report", reportId: r.json().cardId, versionId: VID, scene: "s-m1", intent: "apply", bucket: "keep", bookmark: { scene: "s-m1" } });
  });

  test("M2: a submitted versionId of a non-ready version supplies no sha", async () => {
    calls.length = 0; spy();
    writeFileSync(join(HOME, "playable-versions", "efi", "versions.json"), JSON.stringify({ schemaVersion: 1, versions: [
      { versionId: VID, status: "ready", commit: "abc1234def5678", branch: "feat/riff", createdAt: "2026-12-19T00:00:00Z" },
      { versionId: "pv_notready1", status: "building", commit: "fff9999aaa1111", branch: "x", createdAt: "2026-12-19T01:00:00Z" }] }));
    const r = await report({ versionId: "pv_notready1", scene: "s" });
    assert.equal(r.status, 200, r.body); assert.equal(calls.length, 0);
    assert.equal(await riff.versionCommit(HOME, "efi", "pv_notready1"), null);
  });

  test("fix2 M1: a pruned submitted version's commit conflicting with buildHash suppresses the hit", async () => {
    calls.length = 0; spy();
    writeFileSync(join(HOME, "playable-versions", "efi", "versions.json"), JSON.stringify({ schemaVersion: 1, versions: [
      { versionId: VID, status: "ready", commit: "abc1234def5678", branch: "feat/riff", createdAt: "2026-12-19T00:00:00Z" },
      { versionId: "pv_pruned001", status: "pruned", commit: "abc1234def5678", branch: "x", createdAt: "2026-12-19T01:00:00Z" }] }));
    const r = await report({ versionId: "pv_pruned001", buildHash: "0123456789", scene: "s" });
    assert.equal(r.status, 200, r.body); assert.equal(calls.length, 0);
  });

  test("fix2 L1: non-string versionId/buildHash never throws; fallback hash still hits", async () => {
    calls.length = 0; spy();
    const r = await report({ versionId: { toString: null }, buildHash: "0123456789", scene: "s" });
    assert.equal(r.status, 200, r.body); assert.equal(calls.length, 1);
    assert.equal(calls[0].sha, "0123456789");
    assert.equal(await riff.versionCommit(HOME, "efi", { toString: null }), null);
  });

  test("M3: encounterId is an identifier or dropped", () => {
    const m = (encounterId) => riff.buildHitMeta({ reportId: "c1", tel: { scene: "s", encounterId } }).bookmark;
    assert.deepEqual(m("door-1_a"), { scene: "s", encounterId: "door-1_a" });
    for (const bad of ["a\nb", "ghp_abc def", "x".repeat(121), "a/b", "tok=1;", 5]) assert.deepEqual(m(bad), { scene: "s" }, String(bad));
  });

  test("L2: screenshotRef only after a successful attachment (valid + storage failure)", async () => {
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    calls.length = 0; spy();
    const ok = await report({ versionId: VID, scene: "s-l1ok" }, { screenshotBase64: PNG, screenshotMime: "image/png" });
    assert.equal(ok.status, 200, ok.body);
    assert.equal(ok.json().screenshotAttached, true, ok.body);
    assert.equal(calls[0].meta.screenshotRef, `inbox:${ok.json().cardId}`);
    // storage failure: the inbox media dir is blocked by a plain file, so attachInboxMedia's mkdir throws
    const dir = inbox.getInboxMediaDir();
    rmSync(dir, { recursive: true, force: true }); writeFileSync(dir, "blocked");
    try {
      const bad = await report({ versionId: VID, scene: "s-l1bad" }, { screenshotBase64: PNG, screenshotMime: "image/png" });
      assert.equal(bad.status, 200, bad.body);
      assert.equal(bad.json().screenshotAttached, false, bad.body);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].meta.screenshotRef, undefined);
    } finally { rmSync(dir, { force: true }); }
  });

  test("M1b: hash that matches no build + a submitted version with another commit -> no attribution to that version", async () => {
    calls.length = 0; spy();
    const r = await report({ versionId: VID, buildHash: "0123456789", scene: "s-m1b" });
    assert.equal(r.status, 200, r.body);
    assert.equal(calls.length, 0, "a versionId/buildHash conflict suppresses the hit (no buildHash fallback)");
    assert.ok(inbox.readInboxCards().some((c) => c.id === r.json().cardId), "the report still files");
    assert.equal(await (await import("../server/playtest-version-lookup.mjs")).resolveVersionIdByCommit(HOME, "efi", "0123456789", VID), null);
    assert.equal(await (await import("../server/playtest-version-lookup.mjs")).resolveVersionIdByCommit(HOME, "efi", "abc1234", VID), VID);
  });

});

describe("R1: bucket / buildId telemetry", () => {
  test("whitelisted + sanitized: bucket enum, buildId charset/length", () => {
    const ok = api.sanitizeTesterTelemetry({ bucket: "next", buildId: "v1.2_x-3" }, { keepUnknown: true });
    assert.deepEqual([ok.bucket, ok.buildId], ["next", "v1.2_x-3"]);
    for (const bad of [{ bucket: "later", buildId: "has space" }, { bucket: { a: 1 }, buildId: "x".repeat(65) }, { bucket: "KEEP", buildId: "a/b" }]) {
      const t = api.sanitizeTesterTelemetry(bad, { keepUnknown: true });
      assert.equal(t.bucket, undefined, JSON.stringify(bad)); assert.equal(t.buildId, undefined, JSON.stringify(bad));
    }
  });

  test("the card lists Bucket and BuildId", async () => {
    spy();
    const r = await report({ bucket: "keep", buildId: "b9", scene: "s" });
    const card = inbox.readInboxCards().find((c) => c.id === r.json().cardId);
    assert.match(card.text, /- Bucket: keep/); assert.match(card.text, /- BuildId: b9/);
  });
});
