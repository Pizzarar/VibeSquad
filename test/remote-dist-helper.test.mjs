import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { isRemoteDistFresh, prepareRemoteDist } from "./helpers/remote-dist.mjs";

const tmpRoot = mkdtempSync(join(process.env.VS_TEST_TMPDIR || process.env.TMPDIR || tmpdir(), "vs-remote-dist-helper-"));
after(() => rmSync(tmpRoot, { recursive: true, force: true }));

function makeFixture(name, { withVite = true, distMtimes = null, srcMtimeSec = 1000 } = {}) {
  const root = join(tmpRoot, name);
  const remoteDist = join(root, "dist-remote");
  const staticDir = join(tmpRoot, `${name}-static`);
  mkdirSync(join(root, "src"), { recursive: true });
  const srcFiles = [
    join(root, "index.html"),
    join(root, "try-sandbox.html"),
    join(root, "src", "main.tsx"),
  ];
  for (const f of srcFiles) {
    writeFileSync(f, "src");
    utimesSync(f, srcMtimeSec, srcMtimeSec);
  }
  if (withVite) {
    const viteBin = join(root, "node_modules", "vite", "bin", "vite.js");
    mkdirSync(join(root, "node_modules", "vite", "bin"), { recursive: true });
    writeFileSync(viteBin, "// stub");
  }
  if (distMtimes) {
    mkdirSync(remoteDist, { recursive: true });
    for (const [file, mtimeSec] of Object.entries(distMtimes)) {
      const p = join(remoteDist, file);
      writeFileSync(p, `dist:${file}`);
      utimesSync(p, mtimeSec, mtimeSec);
    }
  }
  return { root, remoteDist, staticDir };
}

describe("remote-dist test helper", () => {
  test("isRemoteDistFresh returns false when missing or incomplete", () => {
    const missing = makeFixture("missing");
    assert.equal(isRemoteDistFresh(missing.remoteDist, { root: missing.root }), false);

    const noManifest = makeFixture("no-manifest", {
      distMtimes: { "index.html": 2000, "try-sandbox.html": 2000 },
    });
    assert.equal(isRemoteDistFresh(noManifest.remoteDist, { root: noManifest.root }), false);
  });

  test("isRemoteDistFresh checks index.html, try-sandbox.html, and sri-manifest.json mtimes", () => {
    for (const staleFile of ["index.html", "try-sandbox.html", "sri-manifest.json"]) {
      const fx = makeFixture(`stale-${staleFile}`, {
        distMtimes: {
          "index.html": staleFile === "index.html" ? 900 : 2000,
          "try-sandbox.html": staleFile === "try-sandbox.html" ? 900 : 2000,
          "sri-manifest.json": staleFile === "sri-manifest.json" ? 900 : 2000,
        },
      });
      assert.equal(isRemoteDistFresh(fx.remoteDist, { root: fx.root }), false, `${staleFile} older than source must be stale`);
    }

    const fresh = makeFixture("fresh", {
      distMtimes: { "index.html": 2000, "try-sandbox.html": 2000, "sri-manifest.json": 2000 },
    });
    assert.equal(isRemoteDistFresh(fresh.remoteDist, { root: fresh.root }), true);
  });

  test("prepareRemoteDist copies fresh dist-remote without rebuilding", () => {
    const fx = makeFixture("copy-fresh", {
      distMtimes: { "index.html": 2000, "try-sandbox.html": 2000, "sri-manifest.json": 2000 },
    });
    let called = 0;
    const out = prepareRemoteDist({
      root: fx.root,
      remoteDist: fx.remoteDist,
      staticDir: fx.staticDir,
      exec: () => {
        called += 1;
      },
    });
    assert.deepEqual(out, { source: "copied", staticDir: fx.staticDir });
    assert.equal(called, 0);
    assert.equal(readFileSync(join(fx.staticDir, "try-sandbox.html"), "utf8"), "dist:try-sandbox.html");
  });

  test("prepareRemoteDist builds into staticDir when dist-remote is missing", () => {
    const fx = makeFixture("build-missing");
    let captured = null;
    const out = prepareRemoteDist({
      root: fx.root,
      remoteDist: fx.remoteDist,
      staticDir: fx.staticDir,
      exec: (bin, args, opts) => {
        captured = { bin, args, opts };
        mkdirSync(fx.staticDir, { recursive: true });
        writeFileSync(join(fx.staticDir, "try-sandbox.html"), "built");
      },
    });
    assert.deepEqual(out, { source: "built", staticDir: fx.staticDir });
    assert.equal(captured.bin, process.execPath);
    assert.deepEqual(captured.args.slice(1), ["build", "--mode", "remote", "--outDir", fx.staticDir]);
    assert.equal(captured.opts.cwd, fx.root);
    assert.equal(existsSync(join(fx.remoteDist, "try-sandbox.html")), false, "must not write into repo dist-remote");
  });

  test("prepareRemoteDist fails with npm run build:remote hint when vite is missing, build fails, or output lacks try-sandbox.html", () => {
    const noVite = makeFixture("no-vite", { withVite: false });
    assert.throws(
      () => prepareRemoteDist({ root: noVite.root, remoteDist: noVite.remoteDist, staticDir: noVite.staticDir }),
      /npm run build:remote/,
    );

    const buildFail = makeFixture("build-fail");
    assert.throws(
      () =>
        prepareRemoteDist({
          root: buildFail.root,
          remoteDist: buildFail.remoteDist,
          staticDir: buildFail.staticDir,
          exec: () => {
            const err = new Error("spawn failed");
            err.stderr = Buffer.from("boom: missing entry");
            throw err;
          },
        }),
      (err) => /npm run build:remote/.test(err.message) && /boom: missing entry/.test(err.message),
    );

    const missingSandbox = makeFixture("missing-sandbox");
    assert.throws(
      () =>
        prepareRemoteDist({
          root: missingSandbox.root,
          remoteDist: missingSandbox.remoteDist,
          staticDir: missingSandbox.staticDir,
          exec: () => {
            mkdirSync(missingSandbox.staticDir, { recursive: true });
            writeFileSync(join(missingSandbox.staticDir, "index.html"), "only index");
          },
        }),
      (err) => /try-sandbox\.html/.test(err.message) && /npm run build:remote/.test(err.message),
    );
  });
});
