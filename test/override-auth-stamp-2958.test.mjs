import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isOverrideAuthorityStamped } from "../cli/vs.mjs";
const CLI = new URL("../cli/vs.mjs", import.meta.url).pathname;
import { fitReviewOverrideAuthText, parseReviewOverrideAuth } from "../server/route-override.mjs";

test("idea-2958: only server-stamped owner/overlord rows earn an override-auth-ref", () => {
  assert.equal(isOverrideAuthorityStamped({ reviewOverrideAuthority: "owner" }), true);
  assert.equal(isOverrideAuthorityStamped({ reviewOverrideAuthority: "overlord" }), true);
  assert.equal(isOverrideAuthorityStamped({ reviewOverrideAuthority: "lead" }), false);
  assert.equal(isOverrideAuthorityStamped({ ts: "x" }), false);
  assert.equal(isOverrideAuthorityStamped(null), false);
});

test("idea-2958 L1: tabs and outer whitespace/NBSP on bare records parse and store trimmed", () => {
  for (const t of ["review-override-auth\tcaller=a\tlane=b", " review-override-auth caller=a lane=b", "review-override-auth caller=a lane=b\t", "  review-override-auth caller=a lane=b  "]) {
    assert.deepEqual(parseReviewOverrideAuth(t), { caller: "a", lane: "b", note: "" }, JSON.stringify(t));
    assert.equal(fitReviewOverrideAuthText(t), t.trim());
  }
  assert.equal(parseReviewOverrideAuth("review-override-auth caller=a lane=b"), null);
});

// The wired CLI path: the real `vs log decision --override-*` prints the ref for stamped owner/Overlord rows and the warning otherwise.
test("idea-2958 M1: the CLI prints override-auth-ref for a stamped row and the warning for an unstamped one", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "ovr-cli-"));
  let stamp = "overlord";
  const srv = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => { b += c; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      let text = "";
      try { text = JSON.parse(b).text ?? ""; } catch { /* not a log post */ }
      res.end(JSON.stringify({ ok: true, entry: { ts: "2026-12-27T00:00:00.000Z", type: "decision", text, ...(stamp ? { reviewOverrideAuthority: stamp } : {}) } }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const run = () => new Promise((resolve, reject) => {
    const env = { ...process.env, VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(srv.address().port), VS_AGENT_ID: "rn-mock", PASEO_AGENT_ID: "rn-mock", VS_AGENT_TOKEN: "mock" };
    for (const k of ["VS_TEAM", "VS_LANE", "VS_ROLE", "VS_DIGEST"]) delete env[k];
    Object.assign(env, { VS_ROLE: "lead", VS_TEAM: "sq", VS_LANE: "art" });
    const p = spawn(process.execPath, [CLI, "log", "decision", "n", "--override-lanes", "bk-*", "--override-until", "+4h", "--team", "sq"], { env, cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr.on("data", (c) => { err += c; });
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, err }));
  });
  try {
    const ok = await run();
    assert.match(ok.err, /^override-auth-ref: 2026-12-27T00:00:00\.000Z/m, ok.err);
    stamp = "";
    const bad = await run();
    assert.match(bad.err, /warning: no override-auth-ref:/, bad.err);
    assert.doesNotMatch(bad.err, /^override-auth-ref:/m);
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
