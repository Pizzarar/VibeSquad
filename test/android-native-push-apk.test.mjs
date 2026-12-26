// Unit tests for unit-and-native-push U3 (APK receiver, actions, RemoteInput, Wear bridging,
// build-android.mjs manifest/Kotlin patching, and src/notifications.tsx APK config gating).
// Note (L-a): setDismissalId watch mirroring is UNVERIFIED on hardware.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  ensureAndroidNotificationPermission,
  ensureAndroidPushKotlin,
  ensureAndroidPushReceivers,
} from "../server/build-android.mjs";
import { createTrustClient } from "../src/vsTrust.ts";

const tmpBase = process.env.TMPDIR || join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpBase, { recursive: true });
const work = mkdtempSync(join(tmpBase, "and-push-u3-"));
after(() => { try { rmSync(work, { recursive: true, force: true }); } catch {} });

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\r\n]*/g, "");

const SAMPLE_MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application
        android:allowBackup="true"
        android:label="VibeSquad">
        <activity
            android:name=".MainActivity"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`;

describe("build-android.mjs manifest and Kotlin patching (U3)", () => {
  test("ensureAndroidNotificationPermission adds POST_NOTIFICATIONS once and is idempotent", () => {
    const manifest = join(work, "m-perm.xml");
    assert.equal(ensureAndroidNotificationPermission(manifest), false);
    writeFileSync(manifest, SAMPLE_MANIFEST, "utf8");
    assert.equal(ensureAndroidNotificationPermission(manifest), true);
    const patched = readFileSync(manifest, "utf8");
    assert.equal((patched.match(/android\.permission\.POST_NOTIFICATIONS/g) ?? []).length, 1);
    assert.ok(patched.indexOf("POST_NOTIFICATIONS") < patched.indexOf("<application"));
    assert.equal(ensureAndroidNotificationPermission(manifest), false, "idempotent");
  });

  test("ensureAndroidPushReceivers adds non-exported VsActionReceiver, UnifiedPush VsPushReceiver, and queries", () => {
    const manifest = join(work, "m-recv.xml");
    assert.equal(ensureAndroidPushReceivers(manifest), false);
    writeFileSync(manifest, SAMPLE_MANIFEST, "utf8");
    assert.equal(ensureAndroidPushReceivers(manifest), true);
    const patched = readFileSync(manifest, "utf8");

    assert.match(patched, /<queries>[\s\S]*org\.unifiedpush\.android\.distributor\.REGISTER[\s\S]*<\/queries>/);
    assert.ok(patched.indexOf("<queries>") < patched.indexOf("<application"));

    assert.match(patched, /<receiver[\s\S]*?android:name="\.VsActionReceiver"[\s\S]*?android:exported="false"/);
    assert.match(patched, /<receiver[\s\S]*?android:name="\.VsPushReceiver"[\s\S]*?android:exported="true">[\s\S]*?org\.unifiedpush\.android\.connector\.MESSAGE[\s\S]*?<\/receiver>/);
    for (const ev of ["MESSAGE", "NEW_ENDPOINT", "REGISTRATION_FAILED", "UNREGISTERED", "TEMP_UNAVAILABLE"]) {
      assert.ok(patched.includes(`org.unifiedpush.android.connector.${ev}`), `missing ${ev}`);
    }
    assert.ok(patched.lastIndexOf("</receiver>") < patched.lastIndexOf("</application>"));
    assert.equal(ensureAndroidPushReceivers(manifest), false, "idempotent");
  });

  test("ensureAndroidPushKotlin copies VsPush.kt and VsActionReceiver.kt idempotently", () => {
    const dir = join(work, "gen-java");
    assert.equal(ensureAndroidPushKotlin(dir), false);
    mkdirSync(dir, { recursive: true });
    assert.equal(ensureAndroidPushKotlin(dir), true);
    assert.equal(readFileSync(join(dir, "VsPush.kt"), "utf8"), read("src-tauri/android/VsPush.kt"));
    assert.equal(readFileSync(join(dir, "VsActionReceiver.kt"), "utf8"), read("src-tauri/android/VsActionReceiver.kt"));
    assert.equal(ensureAndroidPushKotlin(dir), false, "idempotent");
    writeFileSync(join(dir, "VsPush.kt"), "stale");
    assert.equal(ensureAndroidPushKotlin(dir), true);
    assert.equal(readFileSync(join(dir, "VsPush.kt"), "utf8"), read("src-tauri/android/VsPush.kt"));
  });

  test("buildAndroidApk calls push manifest and Kotlin patchers next to deep-link/trust anchors", () => {
    const src = read("server/build-android.mjs");
    const body = src.slice(src.indexOf("export function buildAndroidApk("));
    const anchorAt = body.indexOf("ensureAndroidDeepLinkIntentFilter(manifest);");
    assert.ok(anchorAt > 0);
    assert.ok(body.indexOf("ensureAndroidNotificationPermission(manifest);") > anchorAt);
    assert.ok(body.indexOf("ensureAndroidPushReceivers(manifest);") > anchorAt);
    assert.ok(body.indexOf("ensureAndroidPushKotlin(activityDir);") > body.indexOf("ensureAndroidTrustKotlin("));
    assert.equal(existsSync(new URL("../src-tauri/android/VsPush.kt", import.meta.url)), true);
    assert.equal(existsSync(new URL("../src-tauri/android/VsActionReceiver.kt", import.meta.url)), true);
  });
});

describe("src/vsTrust.ts and src/notifications.tsx APK push config gating", () => {
  const notificationsSrc = read("src/notifications.tsx");
  const start = notificationsSrc.indexOf("export async function syncNativePush(");
  const end = notificationsSrc.indexOf("export const PushNotificationControls");
  assert.ok(start > 0 && end > start, "syncNativePush slice found");
  const fnCode = notificationsSrc
    .slice(start, end)
    .replace("export async function syncNativePush(opts?: NativePushSyncOpts): Promise<{ enabled: boolean; registered: boolean }>", "async function syncNativePush(opts)")
    .replace("const isApk = opts?.isApk ?? (() => isRemote() && Boolean(nativeTrust()));", "const isApk = opts?.isApk ?? (() => false);")
    .replace("const n = nativeTrust();", "const n = null;")
    .replace("return n ? createTrustClient(n) : null;", "return null;");
  const syncNativePush = new Function(`${fnCode}; return syncNativePush;`)();

  test("createTrustClient sends push_sync and push_unregister ops", async () => {
    const sent = [];
    const n = {
      onmessage: null,
      postMessage(m) {
        const r = JSON.parse(m);
        sent.push(r);
        queueMicrotask(() => n.onmessage?.({ data: JSON.stringify({ id: r.id, ok: true, enabled: r.op === "push_sync" }) }));
      },
    };
    const client = createTrustClient(n);
    assert.equal(await client.pushSync("pc.example:4180"), true);
    await client.pushUnregister("pc.example:4180");
    await client.pushSync();
    await client.pushUnregister();
    assert.deepEqual(sent.map(({ id, ...r }) => r), [
      { op: "push_sync", host: "pc.example:4180" },
      { op: "push_unregister", host: "pc.example:4180" },
      { op: "push_sync" },
      { op: "push_unregister" },
    ]);
  });

  test("syncNativePush skips outside APK and never registers when config is 404 or disabled", async () => {
    const calls = [];
    const bridge = {
      pushSync: async (h) => { calls.push(["sync", h]); return true; },
      pushUnregister: async (h) => { calls.push(["unreg", h]); },
    };

    // Outside APK: no fetch, no bridge calls
    const nonApk = await syncNativePush({
      isApk: () => false,
      getBridge: () => bridge,
      fetchFn: async () => { calls.push(["fetch"]); return { ok: true, json: async () => ({ enabled: true }) }; },
    });
    assert.deepEqual(nonApk, { enabled: false, registered: false });
    assert.deepEqual(calls, []);

    // Server returns 404 NATIVE_PUSH_OFF: unregisters, never registers
    const offRes = await syncNativePush({
      isApk: () => true,
      getBridge: () => bridge,
      host: "pc.example:4180",
      fetchFn: async (url) => {
        calls.push(["fetch", url]);
        return { ok: false, status: 404, json: async () => ({ error: "NATIVE_PUSH_OFF" }) };
      },
    });
    assert.deepEqual(offRes, { enabled: false, registered: false });
    assert.deepEqual(calls, [["fetch", "/__vibesquad/push/native/config"], ["unreg", "pc.example:4180"]]);

    // Server returns 200 { enabled: false }: unregisters, never registers
    calls.length = 0;
    const falseRes = await syncNativePush({
      isApk: () => true,
      getBridge: () => bridge,
      fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ enabled: false }) }),
    });
    assert.deepEqual(falseRes, { enabled: false, registered: false });
    assert.deepEqual(calls, [["unreg", undefined]]);

    // Server returns 200 { enabled: true }: registers via pushSync
    calls.length = 0;
    const onRes = await syncNativePush({
      isApk: () => true,
      getBridge: () => bridge,
      host: "pc.example:4180",
      fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ enabled: true }) }),
    });
    assert.deepEqual(onRes, { enabled: true, registered: true });
    assert.deepEqual(calls, [["sync", "pc.example:4180"]]);

    // Network failure: resolves safely, never registers
    calls.length = 0;
    const errRes = await syncNativePush({
      isApk: () => true,
      getBridge: () => bridge,
      fetchFn: async () => { throw new Error("offline"); },
    });
    assert.deepEqual(errRes, { enabled: false, registered: false });
    assert.deepEqual(calls, []);
  });

  test("PushNotificationControls triggers syncNativePush only when isRemote()", () => {
    assert.match(notificationsSrc, /useEffect\(\(\) => \{\s*if \(isRemote\(\)\) void syncNativePush\(\);\s*\}, \[\]\);/);
  });
});

describe("Kotlin native push security and Wear OS contract (U3)", () => {
  const pushRaw = read("src-tauri/android/VsPush.kt");
  const recvRaw = read("src-tauri/android/VsActionReceiver.kt");
  const trustRaw = read("src-tauri/android/VsTrust.kt");
  const pushCode = stripComments(pushRaw);
  const recvCode = stripComments(recvRaw);
  const trustCode = stripComments(trustRaw);

  test("VsPush.kt enforces IMPORTANCE_HIGH, privacy, Wear bridging defaults, and L-a dismissalId comment", () => {
    assert.match(pushCode, /NotificationManager\.IMPORTANCE_HIGH/);
    assert.match(pushCode, /NotificationCompat\.VISIBILITY_PRIVATE/);
    assert.match(pushCode, /setPublicVersion\(buildPublicNotification\(context\)\)/);
    assert.match(pushCode, /"VibeSquad · Needs you"/);
    assert.match(pushCode, /WearableExtender\(\)\s*\.setDismissalId\("vs-card:\$\{card\.cardId\}:\$\{card\.revision\}"\)/);
    assert.match(pushRaw, /L-a:.*setDismissalId.*UNVERIFIED on hardware/i);
    assert.doesNotMatch(pushCode, /setLocalOnly\s*\(/);
    assert.doesNotMatch(pushCode, /BridgingConfig|setBridgeTag\s*\(/);
    assert.doesNotMatch(pushCode, /setOngoing\s*\(\s*true\s*\)|FLAG_NO_CLEAR/);
  });

  test("PendingIntent flags, explicit component, RemoteInput Reply, and auth on Approve ONLY (L-b)", () => {
    assert.match(pushCode, /component = ComponentName\(context, VsActionReceiver::class\.java\)/);
    assert.match(pushCode, /if \(card\.allowQuickApprove\)/);
    assert.match(pushCode, /if \(card\.allowQuickApprove \|\| card\.allowReply\)/);
    assert.match(pushCode, /if \(card\.allowReply\)/);
    assert.equal((pushCode.match(/setAuthenticationRequired\s*\(\s*true\s*\)/g) ?? []).length, 1, "setAuthenticationRequired(true) on Approve only");
    assert.match(pushCode, /ACTION_APPROVE[\s\S]*?FLAG_IMMUTABLE/);
    assert.match(pushCode, /ACTION_NOT_NOW[\s\S]*?FLAG_IMMUTABLE/);
    assert.match(pushCode, /ACTION_REPLY[\s\S]*?FLAG_MUTABLE/);
    assert.equal((pushCode.match(/FLAG_MUTABLE/g) ?? []).length, 1, "FLAG_MUTABLE used only for Reply RemoteInput");
    assert.match(recvCode, /if \(wireAction == "approve"\)[\s\S]*?isKeyguardLocked == true[\s\S]*?return/);
    assert.match(recvCode, /RemoteInput\.getResultsFromIntent\(intent\)/);
  });

  test("content-free ping check, config-gated registration, offline Open-only alert, and act result handling", () => {
    assert.match(pushCode, /CONFIG_PATH = "\/__vibesquad\/push\/native\/config"/);
    assert.match(pushCode, /PENDING_PATH = "\/__vibesquad\/push\/pending"/);
    assert.match(pushCode, /ACT_PATH = "\/__vibesquad\/push\/act"/);
    assert.match(pushCode, /optInt\("v", -1\) == 1 && obj\.optString\("type"\) == "ping"/);
    assert.match(pushCode, /VibeSquad needs you — Open to view/);
    assert.match(recvCode, /200, 409 ->[\s\S]*?cancelNotification/);
    assert.match(recvCode, /403 ->[\s\S]*?Protected — Open phone to handle/);
    assert.match(recvCode, /Open phone to retry/);
  });

  test("pinned TLS + WebView-init check before CookieManager + no secret logging", () => {
    assert.match(trustCode, /fun isWebViewReady\(/);
    assert.match(trustCode, /fun cookiesFor\([\s\S]*?if \(!isWebViewReady\(c\)\) return null[\s\S]*?CookieManager\.getInstance\(\)/);
    assert.match(trustCode, /fun openPinnedConnection\([\s\S]*?instanceFollowRedirects = false[\s\S]*?cookiesFor\(c, k\)/);
    assert.match(pushCode, /VsTrust\.openPinnedConnection\(/);
    assert.match(recvCode, /VsTrust\.openPinnedConnection\(/);
    assert.doesNotMatch(pushCode, /CookieManager|HttpsURLConnection/);
    assert.doesNotMatch(recvCode, /CookieManager|HttpsURLConnection/);
    assert.doesNotMatch(pushCode, /android\.util\.Log|\bLog\.[dievw]\(/);
    assert.doesNotMatch(recvCode, /android\.util\.Log|\bLog\.[dievw]\(/);
  });
});
