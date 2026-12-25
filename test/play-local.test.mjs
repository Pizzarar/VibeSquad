import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const playLocalDir = resolve(import.meta.dirname, "..", "godot", "play-local");
const psTests = resolve(playLocalDir, "tests", "play-local.tests.ps1");
const gamesJson = resolve(playLocalDir, "games.json");
const hasPwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], { encoding: "utf8" }).status === 0;

test("godot/play-local games.json is valid and pins official SHA-512 without real hosts/users/IPs", () => {
  const raw = readFileSync(gamesJson, "utf8");
  const cfg = JSON.parse(raw);
  assert.equal(cfg.defaultGame, "efi");
  const efi = cfg.games.efi;
  assert.equal(efi.repoUrl, "");
  assert.equal(efi.godotVersion, "4.8-dev7");
  assert.match(efi.godotDownloadUrl, /^https:\/\/github\.com\/godotengine\/godot-builds\//);
  assert.match(efi.godotSha512, /^[0-9a-f]{128}$/);
  assert.doesNotMatch(raw, /100\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|\/home\/[a-z]/i);
});

test("godot/play-local PowerShell suite passes", { skip: !hasPwsh && "pwsh is not installed" }, () => {
  const res = spawnSync("pwsh", ["-NoProfile", "-File", psTests], {
    encoding: "utf8",
    timeout: 60000,
    env: { ...process.env, VS_TEST_TMPDIR: process.env.VS_TEST_TMPDIR || process.env.TMPDIR },
  });
  assert.equal(res.status, 0, `pwsh tests failed:\n${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /TOTAL: passed=\d+ failed=0/);
});
