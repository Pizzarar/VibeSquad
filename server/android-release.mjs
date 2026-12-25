// Public GitHub release lookup for the Android APK (Pair a device Step 1).
// Reuses DEFAULT_RELEASE_REPO from server/release.mjs and qrSvg from server/qr.mjs.
// Sends nothing about the user or this computer (no auth, cookies, tokens, host names, or IPs).
// Fails closed: only returns available:true when the release matches THIS app version, includes
// a VibeSquad.apk asset on GitHub (no query/fragment), AND provides a verified 64-hex SHA-256
// from the release itself (asset.digest or VibeSquad.apk.sha256).

import { qrSvg } from "./qr.mjs";
import { DEFAULT_RELEASE_REPO } from "./release.mjs";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const DIGEST_RE = /^sha256:([0-9a-f]{64})$/i;
const VERSION_RE = /(\d+\.\d+\.\d+(?:-beta\.\d+)?)/i;
const DEFAULT_TIMEOUT_MS = 4000;
const MAX_SHA_FILE_BYTES = 1024;
const HIT_TTL_MS = 5 * 60_000;
const MISS_TTL_MS = 60_000;

export function normalizeAppVersion(v) {
  return String(v ?? "").trim().replace(/^v/i, "");
}

/** Extracts the release's semver string (same rules as src/userName.ts parseGithubReleaseVersion). */
export function extractReleaseVersion(release) {
  const tagName = String(release?.tag_name ?? "").trim();
  if (/^v?\d+\.\d+\.\d+/i.test(tagName)) return normalizeAppVersion(tagName);
  const text = `${String(release?.name ?? "")}\n${String(release?.body ?? "")}`;
  const m = text.match(VERSION_RE);
  return m ? m[1] : "";
}

/** Strictly accepts only clean https://github.com/<repo>/releases/download/.../<name> URLs (no query, no fragment). */
export function isCleanGithubAssetUrl(rawUrl, repo, assetName) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.hostname.toLowerCase() !== "github.com") return false;
  if (u.search || u.hash || u.username || u.password) return false;
  const prefix = `/${repo}/releases/download/`;
  const expectedTail = `/${assetName}`;
  return u.pathname.toLowerCase().startsWith(prefix.toLowerCase()) && u.pathname.endsWith(expectedTail);
}

export function extractDigestSha256(asset) {
  const m = String(asset?.digest ?? "").trim().match(DIGEST_RE);
  return m ? m[1].toLowerCase() : "";
}

/**
 * Pure parser: resolves the GitHub Android APK info for `currentVersion` from a release JSON object.
 * Never fabricates a fallback download URL and never falls back to a local file hash.
 */
export async function resolveGithubAndroidRelease({
  release,
  currentVersion,
  repo = DEFAULT_RELEASE_REPO,
  fetchFn = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  renderQr = qrSvg,
}) {
  const wantVer = normalizeAppVersion(currentVersion);
  if (!wantVer) return { available: false, reason: "no-version" };
  if (!REPO_RE.test(repo)) return { available: false, reason: "bad-repo" };
  if (!release || typeof release !== "object") return { available: false, reason: "lookup-failed" };

  const gotVer = extractReleaseVersion(release);
  if (!gotVer || gotVer.toLowerCase() !== wantVer.toLowerCase()) {
    return { available: false, reason: "version-mismatch" };
  }

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const apkAsset = assets.find((a) => a && a.name === "VibeSquad.apk" && isCleanGithubAssetUrl(a.browser_download_url, repo, "VibeSquad.apk"));
  if (!apkAsset) return { available: false, reason: "no-apk" };

  let sha256 = extractDigestSha256(apkAsset);
  if (!sha256) {
    const shaAsset = assets.find((a) => a && a.name === "VibeSquad.apk.sha256" && isCleanGithubAssetUrl(a.browser_download_url, repo, "VibeSquad.apk.sha256"));
    if (shaAsset) {
      try {
        const r = await fetchFn(shaAsset.browser_download_url, {
          headers: { Accept: "text/plain" },
          cache: "no-store",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (r?.ok) {
          const text = String(await r.text()).slice(0, MAX_SHA_FILE_BYTES).trim();
          const first = text.split(/\s+/)[0] ?? "";
          if (SHA256_RE.test(first)) sha256 = first.toLowerCase();
        }
      } catch {
        // treat as missing hash below
      }
    }
  }
  if (!sha256) return { available: false, reason: "no-sha256" };

  const url = String(apkAsset.browser_download_url).trim();
  const qr = await renderQr(url);
  return {
    available: true,
    version: gotVer,
    url,
    sha256,
    qrSvg: qr,
  };
}

/** Tag name matching server/release.mjs: pre-release versions live under `beta`; stable under `v<version>`. */
export function releaseTagForVersion(version) {
  const clean = normalizeAppVersion(version);
  return /-/.test(clean) ? "beta" : `v${clean}`;
}

const releaseCache = new Map();

export function clearAndroidReleaseCache() {
  releaseCache.clear();
}

/**
 * Fetches the public GitHub release metadata for `currentVersion` using only anonymous public API headers
 * (no cookies, tokens, hostname, IP, or user data). Never throws.
 */
export async function fetchGithubAndroidRelease({
  currentVersion,
  repo = DEFAULT_RELEASE_REPO,
  fetchFn = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  renderQr = qrSvg,
  useCache = true,
  now = Date.now(),
}) {
  const cleanVer = normalizeAppVersion(currentVersion);
  if (!cleanVer) return { available: false, reason: "no-version" };
  if (!REPO_RE.test(repo)) return { available: false, reason: "bad-repo" };

  const cacheKey = `${repo}|${cleanVer}`;
  if (useCache) {
    const hit = releaseCache.get(cacheKey);
    if (hit && hit.expiresAt > now) return hit.value;
  }

  const tag = releaseTagForVersion(cleanVer);
  const apiUrl = `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  let value;
  try {
    const r = await fetchFn(apiUrl, {
      headers: { Accept: "application/vnd.github+json" },
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r?.ok) {
      value = { available: false, reason: r?.status === 404 ? "no-release" : "lookup-failed" };
    } else {
      const data = await r.json();
      value = await resolveGithubAndroidRelease({ release: data, currentVersion: cleanVer, repo, fetchFn, timeoutMs, renderQr });
    }
  } catch {
    value = { available: false, reason: "offline" };
  }

  if (useCache) {
    releaseCache.set(cacheKey, { value, expiresAt: now + (value.available ? HIT_TTL_MS : MISS_TTL_MS) });
  }
  return value;
}
