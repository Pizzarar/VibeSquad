// idea-3618: owner-playtest and unknown non-owner roles must fail closed to "read-only" in the UI.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { beforeEach, describe, test } from "node:test";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./remoteSession.ts" && context.parentURL?.includes("userName.ts?remote=1")) {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const isAndroidUserAgent = () => false; export const isRemote = () => true;",
      };
    }
    return next(specifier, context);
  },
});

const localUn = await import("../src/userName.ts");
const remoteUn = await import("../src/userName.ts?remote=1");

describe("setLocalAccess (local mode)", () => {
  beforeEach(() => {
    localUn.setLocalAccess("owner", { role: "owner" });
  });

  test("owner-playtest fails closed to read-only and clears scoped fields", () => {
    localUn.setLocalAccess("bug-tester", { role: "bug-tester", allowedTeams: ["efi"], deviceName: "Sam" });
    localUn.setLocalAccess("owner-playtest", { role: "owner-playtest", allowedTeams: null, deviceName: "Godot" });
    assert.equal(localUn.getDeviceRole(), "read-only");
    assert.equal(localUn.getLocalReadOnly(), true);
    assert.deepEqual(localUn.getAllowedTeams(), []);
    assert.equal(localUn.getDeviceName(), null);

    // Alone without extra
    localUn.setLocalAccess("owner");
    localUn.setLocalAccess("owner-playtest");
    assert.equal(localUn.getDeviceRole(), "read-only");
    assert.equal(localUn.getLocalReadOnly(), true);

    // Conflicting extra.role: owner-playtest still fails closed
    localUn.setLocalAccess("owner");
    localUn.setLocalAccess("owner", { role: "owner-playtest" });
    assert.equal(localUn.getDeviceRole(), "read-only");
    assert.equal(localUn.getLocalReadOnly(), true);

    // Missing access with owner-playtest extra.role fails closed
    localUn.setLocalAccess("owner");
    localUn.setLocalAccess(undefined, { role: "owner-playtest" });
    assert.equal(localUn.getDeviceRole(), "read-only");
    assert.equal(localUn.getLocalReadOnly(), true);
  });

  test("unknown non-owner access or extra.role values fail closed to read-only", () => {
    for (const bad of ["admin", "full", "", "viewer", "OWNER", 123, false, {}]) {
      localUn.setLocalAccess("owner");
      localUn.setLocalAccess(bad);
      assert.equal(localUn.getDeviceRole(), "read-only", `access=${String(bad)}`);
      assert.equal(localUn.getLocalReadOnly(), true, `localReadOnly for access=${String(bad)}`);
    }
    for (const badRole of ["admin", "full", "", "viewer", "OWNER", 123, false, {}]) {
      localUn.setLocalAccess("owner");
      localUn.setLocalAccess("owner", { role: badRole });
      assert.equal(localUn.getDeviceRole(), "read-only", `role=${String(badRole)}`);
      assert.equal(localUn.getLocalReadOnly(), true, `localReadOnly for role=${String(badRole)}`);
    }
  });

  test("read-only fails closed even if extra.role claims owner or bug-tester", () => {
    localUn.setLocalAccess("read-only");
    assert.equal(localUn.getDeviceRole(), "read-only");
    assert.equal(localUn.getLocalReadOnly(), true);

    localUn.setLocalAccess("owner");
    localUn.setLocalAccess("read-only", { role: null });
    assert.equal(localUn.getDeviceRole(), "read-only");
    assert.equal(localUn.getLocalReadOnly(), true);

    localUn.setLocalAccess("owner");
    localUn.setLocalAccess("read-only", { role: "owner" });
    assert.equal(localUn.getDeviceRole(), "read-only");
    assert.equal(localUn.getLocalReadOnly(), true);

    localUn.setLocalAccess("owner");
    localUn.setLocalAccess("read-only", { role: "bug-tester", allowedTeams: ["efi"] });
    assert.equal(localUn.getDeviceRole(), "read-only");
    assert.equal(localUn.getLocalReadOnly(), true);
    assert.deepEqual(localUn.getAllowedTeams(), []);

    localUn.setLocalAccess("owner");
    localUn.setLocalAccess("owner-playtest", { role: "bug-tester", allowedTeams: ["efi"] });
    assert.equal(localUn.getDeviceRole(), "read-only");
    assert.equal(localUn.getLocalReadOnly(), true);
    assert.deepEqual(localUn.getAllowedTeams(), []);
  });

  test("bug-tester stays bug-tester and never sets localReadOnly", () => {
    localUn.setLocalAccess("bug-tester", { role: "bug-tester", allowedTeams: ["efi", "vs"], deviceName: " Sam's phone " });
    assert.equal(localUn.getDeviceRole(), "bug-tester");
    assert.equal(localUn.getLocalReadOnly(), false);
    assert.deepEqual(localUn.getAllowedTeams(), ["efi", "vs"]);
    assert.equal(localUn.getDeviceName(), "Sam's phone");

    // extra.role bug-tester with access owner
    localUn.setLocalAccess("owner", { role: "bug-tester", allowedTeams: ["efi"] });
    assert.equal(localUn.getDeviceRole(), "bug-tester");
    assert.equal(localUn.getLocalReadOnly(), false);
    assert.deepEqual(localUn.getAllowedTeams(), ["efi"]);
    assert.equal(localUn.getDeviceName(), "Sam's phone");
  });

  test("genuine owner and legacy missing/null args stay owner", () => {
    localUn.setLocalAccess("bug-tester", { role: "bug-tester", allowedTeams: ["efi"], deviceName: "Sam" });
    for (const [access, extra] of [
      ["owner", { role: "owner" }],
      ["owner", { role: null }],
      ["owner", undefined],
      ["owner", null],
      [undefined, { role: "owner" }],
      [null, { role: "owner" }],
      [undefined, undefined],
      [null, null],
      [undefined, null],
    ]) {
      localUn.setLocalAccess("read-only");
      localUn.setLocalAccess(access, extra);
      assert.equal(localUn.getDeviceRole(), "owner", `access=${String(access)} role=${String(extra?.role)}`);
      assert.equal(localUn.getLocalReadOnly(), false);
      assert.deepEqual(localUn.getAllowedTeams(), []);
      assert.equal(localUn.getDeviceName(), null);
    }
  });
});

describe("setLocalAccess (remote mode)", () => {
  test("owner-playtest and unknown roles set deviceRole to read-only while localReadOnly stays false", () => {
    remoteUn.setLocalAccess("owner", { role: "owner" });
    assert.equal(remoteUn.getDeviceRole(), "owner");
    assert.equal(remoteUn.getLocalReadOnly(), false);

    remoteUn.setLocalAccess("owner-playtest", { role: "owner-playtest", allowedTeams: null, deviceName: "Godot" });
    assert.equal(remoteUn.getDeviceRole(), "read-only");
    assert.equal(remoteUn.getLocalReadOnly(), false);

    remoteUn.setLocalAccess("unknown-role");
    assert.equal(remoteUn.getDeviceRole(), "read-only");
    assert.equal(remoteUn.getLocalReadOnly(), false);

    remoteUn.setLocalAccess("owner", { role: "owner-playtest" });
    assert.equal(remoteUn.getDeviceRole(), "read-only");
    assert.equal(remoteUn.getLocalReadOnly(), false);

    remoteUn.setLocalAccess("read-only");
    assert.equal(remoteUn.getDeviceRole(), "read-only");
    assert.equal(remoteUn.getLocalReadOnly(), false);

    remoteUn.setLocalAccess("bug-tester", { role: "bug-tester", allowedTeams: ["efi"] });
    assert.equal(remoteUn.getDeviceRole(), "bug-tester");
    assert.equal(remoteUn.getLocalReadOnly(), false);

    remoteUn.setLocalAccess("owner", { role: "owner" });
    assert.equal(remoteUn.getDeviceRole(), "owner");
    assert.equal(remoteUn.getLocalReadOnly(), false);
  });
});

describe("view-level role gating", () => {
  test("InboxStation gates actions on owner && !readOnly", () => {
    const src = read("src/stations/InboxStation.tsx");
    assert.match(src, /const role = useDeviceRole\(\);/);
    assert.match(src, /const readOnly = useLocalReadOnly\(\);/);
    assert.match(src, /const canAct = role === "owner" && !readOnly;/);
  });

  test("ReleaseStation subscribes reactively with useDeviceRole", () => {
    const src = read("src/stations/release.tsx");
    assert.match(src, /const role = useDeviceRole\(\);/);
    assert.match(src, /const ownerCanEdit = role === "owner" && !readOnly && !DEMO;/);
  });

  test("App.tsx only confirms owner when neither localAccess nor role specifies a non-owner role", () => {
    const src = read("src/App.tsx");
    assert.match(src, /setOwnerConfirmed\(h\?\.localAccess === "owner" && \(h\?\.role === undefined \|\| h\?\.role === null \|\| h\?\.role === "owner"\)\);/);
  });
});
