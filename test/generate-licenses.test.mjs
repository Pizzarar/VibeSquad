import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const rootDir = resolve(import.meta.dirname, "..");
const script = resolve(rootDir, "server", "generate-licenses.mjs");
const run = (out, env = {}, args = []) => {
  execFileSync(process.execPath, [script, ...args], {
    env: { ...process.env, VIBESQUAD_LICENSES_OUT: out, ...env },
    stdio: "pipe",
  });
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
    assert.ok(npmKeys.includes("node-addon-api@7.1.1"), "optional production dep node-addon-api missing");

    // Vendored license texts for optional npm deps carry their copyright notices deterministically.
    assert.ok(first.includes("--- node-pty@1.2.0-beta.15 (MIT) ---"), "node-pty license text section missing");
    assert.ok(first.includes("Copyright (c) 2018 - present Microsoft Corporation"), "node-pty copyright missing");
    assert.ok(first.includes("--- node-addon-api@7.1.1 (MIT) ---"), "node-addon-api license text section missing");
    assert.ok(first.includes("Copyright (c) 2017 [Node.js API collaborators]"), "node-addon-api copyright missing");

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

test("server/cargo-licenses.json covers every crate in real src-tauri/Cargo.lock", () => {
  const lockText = readFileSync(join(rootDir, "src-tauri", "Cargo.lock"), "utf8").replace(/\r\n/g, "\n");
  const snapshot = JSON.parse(readFileSync(join(rootDir, "server", "cargo-licenses.json"), "utf8"));
  const missing = [];
  for (const block of lockText.split(/\n\[\[package\]\]\n/).slice(1)) {
    const name = block.match(/^name = "(.+)"/m)?.[1];
    const version = block.match(/^version = "(.+)"/m)?.[1];
    if (name && version && name !== "vibesquad-desktop") {
      const key = `${name}@${version}`;
      if (typeof snapshot[key] !== "string" || !snapshot[key].trim()) missing.push(key);
    }
  }
  assert.deepEqual(missing, [], `Cargo.lock crates missing from server/cargo-licenses.json: ${missing.join(", ")}`);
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
      ].join("\n"),
    );
    writeFileSync(
      join(fixtureRoot, "server", "cargo-licenses.json"),
      JSON.stringify({ "mapped-crate@1.0.0": "MIT", "stale-crate@0.1.0": "Apache-2.0" }, null, 2),
    );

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

    // Case 4: Nested duplicate hoisting + populated CARGO_HOME with conflicting Cargo.toml
    resetNodeModules();
    installPkg("node_modules/nested/node_modules/req-pkg", { name: "req-pkg", version: "1.0.0", license: "MIT" }, "MIT Copyright req-pkg");
    const fakeCargo = join(dir, "fake-cargo");
    const fakeCrateDir = join(fakeCargo, "registry", "src", "index.crates.io-test", "mapped-crate-1.0.0");
    mkdirSync(fakeCrateDir, { recursive: true });
    writeFileSync(join(fakeCrateDir, "Cargo.toml"), '[package]\nname = "mapped-crate"\nversion = "1.0.0"\nlicense = "Apache-2.0"\n');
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

    // Stale snapshot entries are ignored during normal runs.
    const cargoLines = sectionLines(outLinux, "Rust crates (src-tauri/Cargo.lock");
    assert.deepEqual(cargoLines, ["mapped-crate@1.0.0  MIT"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collectCargo throws loudly when a Cargo.lock crate is missing from server/cargo-licenses.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "licenses-missing-cargo-"));
  try {
    const fixtureRoot = join(dir, "repo");
    mkdirSync(join(fixtureRoot, "src-tauri"), { recursive: true });
    mkdirSync(join(fixtureRoot, "server"), { recursive: true });
    writeFileSync(
      join(fixtureRoot, "package-lock.json"),
      JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture", version: "1.0.0" } } }),
    );
    writeFileSync(
      join(fixtureRoot, "src-tauri", "Cargo.lock"),
      [
        "version = 4",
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
    writeFileSync(join(fixtureRoot, "server", "cargo-licenses.json"), JSON.stringify({ "mapped-crate@1.0.0": "MIT" }));

    // Even when CARGO_HOME has the crate's Cargo.toml, normal runs must not read it and must fail loudly.
    const fakeCargo = join(dir, "fake-cargo");
    const fakeCrateDir = join(fakeCargo, "registry", "src", "index.crates.io-test", "unmapped-crate-0.2.0");
    mkdirSync(fakeCrateDir, { recursive: true });
    writeFileSync(join(fakeCrateDir, "Cargo.toml"), '[package]\nname = "unmapped-crate"\nversion = "0.2.0"\nlicense = "Apache-2.0"\n');

    assert.throws(
      () => run(join(dir, "out.txt"), { VIBESQUAD_LICENSES_ROOT: fixtureRoot, CARGO_HOME: fakeCargo }),
      (err) => {
        const stderr = String(err.stderr || err.message);
        assert.match(stderr, /unmapped-crate@0\.2\.0/);
        assert.match(stderr, /npm run licenses:refresh-cargo/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--refresh-cargo-licenses handles license, license.workspace, license-file, and prunes stale entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "licenses-refresh-cargo-"));
  try {
    const fixtureRoot = join(dir, "repo");
    mkdirSync(join(fixtureRoot, "src-tauri"), { recursive: true });
    mkdirSync(join(fixtureRoot, "server"), { recursive: true });
    writeFileSync(
      join(fixtureRoot, "package-lock.json"),
      JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture", version: "1.0.0" } } }),
    );
    writeFileSync(
      join(fixtureRoot, "src-tauri", "Cargo.toml"),
      '[workspace.package]\nlicense = "MIT OR Apache-2.0"\n',
    );
    writeFileSync(
      join(fixtureRoot, "src-tauri", "Cargo.lock"),
      [
        "version = 4",
        "",
        "[[package]]",
        'name = "direct-crate"',
        'version = "1.0.0"',
        "",
        "[[package]]",
        'name = "ws-crate"',
        'version = "1.0.0"',
        "",
        "[[package]]",
        'name = "file-mit-crate"',
        'version = "1.0.0"',
        "",
        "[[package]]",
        'name = "file-custom-crate"',
        'version = "1.0.0"',
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(fixtureRoot, "server", "cargo-licenses.json"),
      JSON.stringify({ "stale-crate@9.9.9": "MIT" }, null, 2),
    );

    const fakeCargo = join(dir, "fake-cargo");
    const indexDir = join(fakeCargo, "registry", "src", "index.crates.io-test");
    const addCrate = (dirName, toml, extraFile) => {
      const p = join(indexDir, dirName);
      mkdirSync(p, { recursive: true });
      writeFileSync(join(p, "Cargo.toml"), toml);
      if (extraFile) writeFileSync(join(p, extraFile.name), extraFile.content);
    };
    addCrate("direct-crate-1.0.0", '[package]\nname = "direct-crate"\nversion = "1.0.0"\nlicense = "ISC"\n');
    addCrate("ws-crate-1.0.0", '[package]\nname = "ws-crate"\nversion = "1.0.0"\nlicense.workspace = true\n');
    addCrate(
      "file-mit-crate-1.0.0",
      '[package]\nname = "file-mit-crate"\nversion = "1.0.0"\nlicense-file = "LICENSE"\n',
      { name: "LICENSE", content: "MIT License\nPermission is hereby granted, free of charge..." },
    );
    addCrate(
      "file-custom-crate-1.0.0",
      '[package]\nname = "file-custom-crate"\nversion = "1.0.0"\nlicense-file = "COPYING.txt"\n',
      { name: "COPYING.txt", content: "Custom permissive terms." },
    );

    const out = run(
      join(dir, "out.txt"),
      { VIBESQUAD_LICENSES_ROOT: fixtureRoot, CARGO_HOME: fakeCargo },
      ["--refresh-cargo-licenses"],
    );
    const updatedMap = JSON.parse(readFileSync(join(fixtureRoot, "server", "cargo-licenses.json"), "utf8"));
    assert.deepEqual(updatedMap, {
      "direct-crate@1.0.0": "ISC",
      "file-custom-crate@1.0.0": "SEE LICENSE IN COPYING.txt",
      "file-mit-crate@1.0.0": "MIT",
      "ws-crate@1.0.0": "MIT OR Apache-2.0",
    });
    assert.equal("stale-crate@9.9.9" in updatedMap, false, "stale entry was not pruned");
    assert.deepEqual(sectionLines(out, "Rust crates (src-tauri/Cargo.lock"), [
      "direct-crate@1.0.0  ISC",
      "file-custom-crate@1.0.0  SEE LICENSE IN COPYING.txt",
      "file-mit-crate@1.0.0  MIT",
      "ws-crate@1.0.0  MIT OR Apache-2.0",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--refresh-cargo-licenses distinguishes BSD-2-Clause from standard and variant BSD-3-Clause license files", () => {
  const dir = mkdtempSync(join(tmpdir(), "licenses-bsd-detect-"));
  try {
    const fixtureRoot = join(dir, "repo");
    mkdirSync(join(fixtureRoot, "src-tauri"), { recursive: true });
    mkdirSync(join(fixtureRoot, "server"), { recursive: true });
    writeFileSync(
      join(fixtureRoot, "package-lock.json"),
      JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture", version: "1.0.0" } } }),
    );
    writeFileSync(
      join(fixtureRoot, "src-tauri", "Cargo.lock"),
      [
        "version = 4",
        "",
        "[[package]]",
        'name = "bsd2-crate"',
        'version = "1.0.0"',
        "",
        "[[package]]",
        'name = "bsd3-std-crate"',
        'version = "1.0.0"',
        "",
        "[[package]]",
        'name = "bsd3-variant-crate"',
        'version = "1.0.0"',
        "",
      ].join("\n"),
    );
    writeFileSync(join(fixtureRoot, "server", "cargo-licenses.json"), "{}\n");

    const fakeCargo = join(dir, "fake-cargo");
    const indexDir = join(fakeCargo, "registry", "src", "index.crates.io-test");
    const addCrate = (name, licenseText) => {
      const p = join(indexDir, `${name}-1.0.0`);
      mkdirSync(p, { recursive: true });
      writeFileSync(
        join(p, "Cargo.toml"),
        `[package]\nname = "${name}"\nversion = "1.0.0"\nlicense-file = "LICENSE"\n`,
      );
      writeFileSync(join(p, "LICENSE"), licenseText);
    };

    const bsdHeader = [
      "Redistribution and use in source and binary forms, with or without",
      "modification, are permitted provided that the following conditions are met:",
      "1. Redistributions of source code must retain the above copyright notice.",
      "2. Redistributions in binary form must reproduce the above copyright notice.",
    ].join("\n");

    addCrate("bsd2-crate", bsdHeader + "\n");
    addCrate(
      "bsd3-std-crate",
      [
        bsdHeader,
        "3. Neither the name of the copyright holder nor the names of its contributors",
        "may be used to endorse or promote products derived from this software without",
        "specific prior written permission.",
      ].join("\n"),
    );
    addCrate(
      "bsd3-variant-crate",
      [
        bsdHeader,
        "3. The name of the author may not be used to endorse or",
        "promote products derived from this software without specific prior written permission.",
      ].join("\n"),
    );

    run(
      join(dir, "out.txt"),
      { VIBESQUAD_LICENSES_ROOT: fixtureRoot, CARGO_HOME: fakeCargo },
      ["--refresh-cargo-licenses"],
    );
    const updatedMap = JSON.parse(readFileSync(join(fixtureRoot, "server", "cargo-licenses.json"), "utf8"));
    assert.deepEqual(updatedMap, {
      "bsd2-crate@1.0.0": "BSD-2-Clause",
      "bsd3-std-crate@1.0.0": "BSD-3-Clause",
      "bsd3-variant-crate@1.0.0": "BSD-3-Clause",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
