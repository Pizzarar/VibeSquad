import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  clearAndroidReleaseCache,
  fetchGithubAndroidRelease,
  isCleanGithubAssetUrl,
  releaseTagForVersion,
  resolveGithubAndroidRelease,
} from "../server/android-release.mjs";
import { DEFAULT_RELEASE_REPO } from "../server/release.mjs";

const FAKE_SHA = "12".repeat(32);
const FAKE_VER = "0.4.1-beta.1";
const FAKE_QR = async (text) => `<svg data-qr-text="${text}"></svg>`;
const FAKE_APK_URL = `https://github.com/${DEFAULT_RELEASE_REPO}/releases/download/beta/VibeSquad.apk`;
const FAKE_SHA_URL = `https://github.com/${DEFAULT_RELEASE_REPO}/releases/download/beta/VibeSquad.apk.sha256`;

describe("android-release: GitHub release lookup (fake responses, no network)", () => {
  test("releaseTagForVersion matches server/release.mjs convention", () => {
    assert.equal(releaseTagForVersion("0.4.1-beta.1"), "beta");
    assert.equal(releaseTagForVersion("v0.4.1-beta.2"), "beta");
    assert.equal(releaseTagForVersion("0.4.1"), "v0.4.1");
    assert.equal(releaseTagForVersion("v1.2.3"), "v1.2.3");
  });

  test("isCleanGithubAssetUrl rejects query strings, fragments, wrong host, and wrong repo", () => {
    assert.equal(isCleanGithubAssetUrl(FAKE_APK_URL, DEFAULT_RELEASE_REPO, "VibeSquad.apk"), true);
    assert.equal(isCleanGithubAssetUrl(`${FAKE_APK_URL}?code=123456`, DEFAULT_RELEASE_REPO, "VibeSquad.apk"), false);
    assert.equal(isCleanGithubAssetUrl(`${FAKE_APK_URL}#token`, DEFAULT_RELEASE_REPO, "VibeSquad.apk"), false);
    assert.equal(isCleanGithubAssetUrl("https://evil.example/Pizzarar/VibeSquad/releases/download/beta/VibeSquad.apk", DEFAULT_RELEASE_REPO, "VibeSquad.apk"), false);
    assert.equal(isCleanGithubAssetUrl("https://github.com/other/repo/releases/download/beta/VibeSquad.apk", DEFAULT_RELEASE_REPO, "VibeSquad.apk"), false);
    assert.equal(isCleanGithubAssetUrl("http://github.com/Pizzarar/VibeSquad/releases/download/beta/VibeSquad.apk", DEFAULT_RELEASE_REPO, "VibeSquad.apk"), false);
  });

  test("release has the APK for this version with asset.digest sha256", async () => {
    clearAndroidReleaseCache();
    const seen = [];
    const fakeFetch = async (url, init) => {
      seen.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: "beta",
          name: `VibeSquad v${FAKE_VER} (beta)`,
          assets: [
            { name: "VibeSquad.apk", browser_download_url: FAKE_APK_URL, digest: `sha256:${FAKE_SHA.toUpperCase()}` },
          ],
        }),
      };
    };

    const res = await fetchGithubAndroidRelease({
      currentVersion: FAKE_VER,
      fetchFn: fakeFetch,
      renderQr: FAKE_QR,
      useCache: false,
    });
    assert.equal(res.available, true);
    assert.equal(res.version, FAKE_VER);
    assert.equal(res.url, FAKE_APK_URL);
    assert.equal(res.sha256, FAKE_SHA);
    assert.equal(res.qrSvg, `<svg data-qr-text="${FAKE_APK_URL}"></svg>`);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, `https://api.github.com/repos/${DEFAULT_RELEASE_REPO}/releases/tags/beta`);
    assert.deepEqual(seen[0].init.headers, { Accept: "application/vnd.github+json" });
  });

  test("release has the APK with companion VibeSquad.apk.sha256 sidecar (no digest)", async () => {
    const fakeFetch = async (url, init) => {
      assert.equal(url, FAKE_SHA_URL);
      assert.deepEqual(init.headers, { Accept: "text/plain" });
      return { ok: true, status: 200, text: async () => `${FAKE_SHA}  VibeSquad.apk\n` };
    };
    const res = await resolveGithubAndroidRelease({
      currentVersion: FAKE_VER,
      fetchFn: fakeFetch,
      renderQr: FAKE_QR,
      release: {
        tag_name: "beta",
        name: `VibeSquad v${FAKE_VER} (beta)`,
        assets: [
          { name: "VibeSquad.apk", browser_download_url: FAKE_APK_URL },
          { name: "VibeSquad.apk.sha256", browser_download_url: FAKE_SHA_URL },
        ],
      },
    });
    assert.equal(res.available, true);
    assert.equal(res.sha256, FAKE_SHA);
  });

  test("stable version queries tags/v<version>", async () => {
    const seenUrls = [];
    const fakeFetch = async (url) => {
      seenUrls.push(url);
      return { ok: false, status: 404 };
    };
    const res = await fetchGithubAndroidRelease({
      currentVersion: "0.5.0",
      fetchFn: fakeFetch,
      renderQr: FAKE_QR,
      useCache: false,
    });
    assert.deepEqual(seenUrls, [`https://api.github.com/repos/${DEFAULT_RELEASE_REPO}/releases/tags/v0.5.0`]);
    assert.deepEqual(res, { available: false, reason: "no-release" });
  });

  test("release has no Android APK asset -> unavailable (no fallback dead link)", async () => {
    const res = await resolveGithubAndroidRelease({
      currentVersion: FAKE_VER,
      renderQr: FAKE_QR,
      release: {
        tag_name: "beta",
        name: `VibeSquad v${FAKE_VER} (beta)`,
        assets: [{ name: "VibeSquad-setup.exe", browser_download_url: `https://github.com/${DEFAULT_RELEASE_REPO}/releases/download/beta/VibeSquad-setup.exe` }],
      },
    });
    assert.deepEqual(res, { available: false, reason: "no-apk" });
  });

  test("release has APK for a different version -> unavailable", async () => {
    const res = await resolveGithubAndroidRelease({
      currentVersion: FAKE_VER,
      renderQr: FAKE_QR,
      release: {
        tag_name: "beta",
        name: "VibeSquad v0.3.9-beta.1 (beta)",
        assets: [{ name: "VibeSquad.apk", browser_download_url: FAKE_APK_URL, digest: `sha256:${FAKE_SHA}` }],
      },
    });
    assert.deepEqual(res, { available: false, reason: "version-mismatch" });
  });

  test("release has APK without any release sha256 -> unavailable", async () => {
    const res = await resolveGithubAndroidRelease({
      currentVersion: FAKE_VER,
      renderQr: FAKE_QR,
      release: {
        tag_name: "beta",
        name: `VibeSquad v${FAKE_VER} (beta)`,
        assets: [{ name: "VibeSquad.apk", browser_download_url: FAKE_APK_URL }],
      },
    });
    assert.deepEqual(res, { available: false, reason: "no-sha256" });
  });

  test("release lookup HTTP error or offline throw -> unavailable (never throws)", async () => {
    const httpErr = await fetchGithubAndroidRelease({
      currentVersion: FAKE_VER,
      fetchFn: async () => ({ ok: false, status: 503 }),
      renderQr: FAKE_QR,
      useCache: false,
    });
    assert.deepEqual(httpErr, { available: false, reason: "lookup-failed" });

    const offline = await fetchGithubAndroidRelease({
      currentVersion: FAKE_VER,
      fetchFn: async () => { throw new TypeError("fetch failed"); },
      renderQr: FAKE_QR,
      useCache: false,
    });
    assert.deepEqual(offline, { available: false, reason: "offline" });
  });

  test("release asset URL with query params/code is rejected", async () => {
    const res = await resolveGithubAndroidRelease({
      currentVersion: FAKE_VER,
      renderQr: FAKE_QR,
      release: {
        tag_name: "beta",
        name: `VibeSquad v${FAKE_VER} (beta)`,
        assets: [{ name: "VibeSquad.apk", browser_download_url: `${FAKE_APK_URL}?code=123456`, digest: `sha256:${FAKE_SHA}` }],
      },
    });
    assert.deepEqual(res, { available: false, reason: "no-apk" });
  });
});
