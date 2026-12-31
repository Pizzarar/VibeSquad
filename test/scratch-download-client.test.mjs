import assert from "node:assert/strict";
import { test } from "node:test";
import { bareScratchPattern, downloadScratchFile, loadScratchRoot, scratchDeliveryPath, scratchDownloadFilename, scratchRootSnapshot, subscribeScratchRoot, SCRATCH_DOWNLOAD_REFUSAL } from "../src/scratchDownload.ts";

test("recognizes literal, linked and bare paths within the server's scratch root", () => {
  const root = "/home/test/.cache/scratch+[managed]";
  const path = root + "/project/unit/report.zip";
  assert.equal(scratchDeliveryPath(path, root), path);
  assert.equal(scratchDeliveryPath(`file://localhost${root}/project/unit/report%20one.zip`, root), root + "/project/unit/report one.zip");
  const bare = bareScratchPattern(root);
  assert.deepEqual([...(`Delivery: ${path} or ${path}.`).matchAll(bare)].map((m) => m[0]), [path, path + "."]);
  assert.equal(bare.test("https://host.test" + path), false);
  for (const denied of [
    "/other/report.zip", root + "-other/report.zip", root + "/", root + "/../report.zip", root + "//report.zip",
    "https://host.test" + path, "file://host.test" + path, "file://" + root + "/%2e%2e/report.zip",
  ]) assert.equal(scratchDeliveryPath(denied, root), null, denied);
});

test("filename parameters respect quoted semicolons and prefer valid RFC 6266 extensions", () => {
  assert.equal(scratchDownloadFilename(`attachment; filename="abc; filename*=UTF-8''wrong.zip"`), "abc; filename*=UTF-8''wrong.zip");
  assert.equal(scratchDownloadFilename(`attachment; filename="abc; filename*=UTF-8''wrong.zip"; filename*=UTF-8''caf%C3%A9.zip`), "café.zip");
  assert.equal(scratchDownloadFilename(`attachment; filename="fallback.zip"; filename*=UTF-8''bad%FF.zip`), "fallback.zip");
  assert.equal(scratchDownloadFilename(`attachment; filename="escaped\\\"quote.zip"`), 'escaped"quote.zip');
  assert.equal(scratchDownloadFilename(`attachment; filename*=UTF-8''a%2Fb%00.zip`), "a_b_.zip");
  assert.equal(scratchDownloadFilename("attachment"), "download");
});

test("a refused response or an incomplete payload never triggers a browser download", async (t) => {
  const path = "/scratch/kit.zip";
  const signal = new AbortController().signal;
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  await assert.rejects(downloadScratchFile(path, signal), { message: SCRATCH_DOWNLOAD_REFUSAL });
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/__vibesquad/fs/download");
  assert.equal(init.method, "POST");
  assert.deepEqual(JSON.parse(init.body), { path });
  assert.equal(init.signal, signal);
  fetch.mock.mockImplementation(async () => new Response("short", {
    headers: { "content-disposition": 'attachment; filename="kit.zip"', "content-length": "100" },
  }));
  await assert.rejects(downloadScratchFile(path, signal), { message: "Download interrupted" });
});

test("scratch root can load after auth and transient HTTP failures", async (t) => {
  const root = "/scratch";
  const responses = [new Response(null, { status: 403 }), new Response(null, { status: 503 }), Response.json({ root })];
  const fetch = t.mock.method(globalThis, "fetch", async () => responses.shift());
  const listener = t.mock.fn();
  t.after(subscribeScratchRoot(listener));

  await loadScratchRoot();
  await loadScratchRoot();
  assert.equal(scratchRootSnapshot(), null);
  assert.equal(listener.mock.callCount(), 0);

  await Promise.all([loadScratchRoot(), loadScratchRoot()]);
  await loadScratchRoot();
  assert.equal(scratchRootSnapshot(), root);
  assert.equal(listener.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 3);
});
