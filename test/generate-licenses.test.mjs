import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const rootDir = resolve(import.meta.dirname, "..");
const script = resolve(rootDir, "server", "generate-licenses.mjs");
const run = (out, env = {}) => {
  execFileSync(process.execPath, [script], { env: { ...process.env, VIBESQUAD_LICENSES_OUT: out, ...env }, stdio: "pipe" });
  return readFileSync(out, "utf8");
};

const compareStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function sectionLines(text, header) {
  const start = text.indexOf(header);
  assert.ok(start >= 0, `missing section ${header}`);
  const out = [];
  for (const line of text.slice(start).split("\n").slice(2)) {
    if (!line.trim()) break;
    out.push(line);
  }
  return out;
}

test("generate-licenses is deterministic across runs, independent of ~/.cargo, and matches tracked file", () => {
  const dir = mkdtempSync(join(tmpdir(), "licenses-"));
  try {
    const out1 = join(dir, "a.txt");
    const out2 = join(dir, "b.txt");
    const first = run(out1);
    assert.equal(run(out1), first, "second run to same path differs");
    assert.equal(run(out2), first, "run to fresh path differs");
    const emptyCargo = join(dir, "cargo");
    mkdirSync(emptyCargo);
    assert.equal(run(out2, { CARGO_HOME: emptyCargo }), first, "output depends on local cargo registry");

    const tracked = readFileSync(join(rootDir, "public", "THIRD-PARTY-LICENSES.txt"), "utf8").replace(/\r\n/g, "\n");
    assert.equal(first, tracked, "tracked public/THIRD-PARTY-LICENSES.txt is out of date with generator");

    const npmLines = sectionLines(first, "Production npm packages");
    const npmKeys = npmLines.map((l) => l.split("  ")[0]);
    assert.equal(new Set(npmKeys).size, npmKeys.length, "duplicate npm package entries");
    const npmSorted = [...npmKeys].sort((a, b) => {
      const [na, va] = [a.slice(0, a.lastIndexOf("@")), a.slice(a.lastIndexOf("@") + 1)];
      const [nb, vb] = [b.slice(0, b.lastIndexOf("@")), b.slice(b.lastIndexOf("@") + 1)];
      return compareStr(na, nb) || compareStr(va, vb);
    });
    assert.deepEqual(npmKeys, npmSorted, "npm packages not stably sorted");
    assert.ok(npmKeys.includes("node-pty@1.2.0-beta.15"), "optional production dep node-pty missing");

    const cargoLines = sectionLines(first, "Rust crates (src-tauri/Cargo.lock");
    const cargoKeys = cargoLines.map((l) => l.split("  ")[0]);
    assert.equal(new Set(cargoKeys).size, cargoKeys.length, "duplicate Rust crate entries");
    const cargoSorted = [...cargoKeys].sort((a, b) => {
      const [na, va] = [a.slice(0, a.lastIndexOf("@")), a.slice(a.lastIndexOf("@") + 1)];
      const [nb, vb] = [b.slice(0, b.lastIndexOf("@")), b.slice(b.lastIndexOf("@") + 1)];
      return compareStr(na, nb) || compareStr(va, vb);
    });
    assert.deepEqual(cargoKeys, cargoSorted, "Rust crates not stably sorted");

    assert.ok(!/[A-Z]:\\|\/Users\//.test(first), "absolute path leaked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generate-licenses output is identical whether optional platform deps are installed or absent", () => {
  const dir = mkdtempSync(join(tmpdir(), "licenses-fixture-"));
  try {
    const fixtureRoot = join(dir, "repo");
    mkdirSync(join(fixtureRoot, "src-tauri"), { recursive: true });
    mkdirSync(join(fixtureRoot, "server"), { recursive: true });

    const lock = {
      name: "fixture",
      lockfileVersion: 3,
      packages: {
        "": { name: "fixture", version: "1.0.0" },
        "node_modules/req-pkg": { version: "1.0.0", license: "MIT" },
        "node_modules/nested/node_modules/req-pkg": { version: "1.0.0", license: "MIT" },
        "node_modules/@fixture/linux-x64": { version: "2.0.0", license: "MIT", optional: true, os: ["linux"] },
        "node_modules/@fixture/win32-x64": { version: "2.0.0", license: "Apache-2.0", optional: true, os: ["win32"] },
        "node_modules/dev-only": { version: "9.9.9", license: "GPL-3.0", dev: true },
      },
    };
    writeFileSync(join(fixtureRoot, "package-lock.json"), JSON.stringify(lock, null, 2));
    writeFileSync(
      join(fixtureRoot, "src-tauri", "Cargo.lock"),
      [
        "version = 4",
        "",
        "[[package]]",
        'name = "vibesquad-desktop"',
        'version = "0.1.0"',
        "",
        "[[package]]",
        'name = "mapped-crate"',
        'version = "1.0.0"',
        "",
        "[[package]]",
        'name = "unmapped-crate"',
        'version = "0.2.0"',
        "",
      ].join("\n"),
    );
    writeFileSync(join(fixtureRoot, "server", "cargo-licenses.json"), JSON.stringify({ "mapped-crate@1.0.0": "MIT" }, null, 2));

    const installPkg = (relPath, pkgJson, licenseText) => {
      const p = join(fixtureRoot, relPath);
      mkdirSync(p, { recursive: true });
      writeFileSync(join(p, "package.json"), JSON.stringify(pkgJson));
      if (licenseText) writeFileSync(join(p, "LICENSE"), licenseText);
    };

    const resetNodeModules = () => {
      rmSync(join(fixtureRoot, "node_modules"), { recursive: true, force: true });
      installPkg("node_modules/req-pkg", { name: "req-pkg", version: "1.0.0", license: "MIT" }, "MIT Copyright req-pkg");
    };

    // Case 1: Linux optional dep present
    resetNodeModules();
    installPkg("node_modules/@fixture/linux-x64", { name: "@fixture/linux-x64", version: "2.0.0", license: "MIT" }, "Linux opt license");
    const outLinux = run(join(dir, "linux.txt"), { VIBESQUAD_LICENSES_ROOT: fixtureRoot });

    // Case 2: Windows optional dep present, Linux absent
    resetNodeModules();
    installPkg("node_modules/@fixture/win32-x64", { name: "@fixture/win32-x64", version: "2.0.0", license: "Apache-2.0" }, "Windows opt license");
    const outWin = run(join(dir, "win.txt"), { VIBESQUAD_LICENSES_ROOT: fixtureRoot });

    // Case 3: No optional deps installed (--omit=optional)
    resetNodeModules();
    const outNoOpt = run(join(dir, "no-opt.txt"), { VIBESQUAD_LICENSES_ROOT: fixtureRoot });

    // Case 4: Nested duplicate hoisting + populated CARGO_HOME with extra Cargo.toml
    resetNodeModules();
    installPkg("node_modules/nested/node_modules/req-pkg", { name: "req-pkg", version: "1.0.0", license: "MIT" }, "MIT Copyright req-pkg");
    const fakeCargo = join(dir, "fake-cargo");
    const fakeCrateDir = join(fakeCargo, "registry", "src", "index.crates.io-test", "unmapped-crate-0.2.0");
    mkdirSync(fakeCrateDir, { recursive: true });
    writeFileSync(join(fakeCrateDir, "Cargo.toml"), '[package]\nname = "unmapped-crate"\nversion = "0.2.0"\nlicense = "Apache-2.0"\n');
    const outHoistedAndCargo = run(join(dir, "hoisted.txt"), {
      VIBESQUAD_LICENSES_ROOT: fixtureRoot,
      CARGO_HOME: fakeCargo,
    });

    assert.equal(outWin, outLinux, "Windows vs Linux optional deps produced different output");
    assert.equal(outNoOpt, outLinux, "Absent vs present optional deps produced different output");
    assert.equal(outHoistedAndCargo, outLinux, "Nested hoisting or local CARGO_HOME changed output");

    const npmLines = sectionLines(outLinux, "Production npm packages");
    assert.deepEqual(npmLines, [
      "@fixture/linux-x64@2.0.0  MIT",
      "@fixture/win32-x64@2.0.0  Apache-2.0",
      "req-pkg@1.0.0  MIT",
    ]);
    assert.ok(!outLinux.includes("dev-only"), "dev dependency leaked into output");

    const cargoLines = sectionLines(outLinux, "Rust crates (src-tauri/Cargo.lock");
    assert.deepEqual(cargoLines, ["mapped-crate@1.0.0  MIT", "unmapped-crate@0.2.0"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
