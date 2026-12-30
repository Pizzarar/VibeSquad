import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Modal } from "./TeamActions";
import { Ago } from "./ui";
import {
  PAIR_START_TIMEOUT_MS,
  fetchPairStartWithTimeout,
  formatLanCertNotice,
  lanCertHeading,
  lanCertNoticeParts,
  lanCertRetryLabel,
  pairStartInit,
  type DeviceRole,
  type LanCertAction,
} from "./phonePairLogic";
export { formatLanCertNotice };
// Referenced by test/pair-modal-apk.test.mjs (which appends `export { formatDeviceRoleBadge, pairStartInit }`).
void pairStartInit;

// E6c: same rules as defaultTesterTeams / formatDeviceRoleBadge / pairStartInit in phonePairLogic.ts (which PhonePairSheet imports).
// Kept inline because test/pair-modal-apk.test.mjs transpiles this file alone and only stubs ./TeamActions and ./ui.
const OWNER_ROLE_LABEL = "Owner (full access)";
const PLAYTEST_ROLE_LABEL = "Playtest (Godot addon)";
const TESTER_ROLE_LABEL = "Alpha Tester (Log Bug + Bug Desk chat only)";
const defaultTesterTeams = (teams: Array<{ id: string }>): string[] =>
  teams.some((t) => t.id === "efi") ? ["efi"] : teams.length ? [teams[0].id] : [];
const formatDeviceRoleBadge = (d: { role?: string; allowedTeams?: string[] | null }): string | null =>
  d.role === "owner-playtest" ? "PLAYTEST" : d.role === "bug-tester" ? (d.allowedTeams?.length ? `TESTER · ${d.allowedTeams.join(", ")}` : "TESTER") : null;

function friendlyPairError(raw: string, action: "mint" | "approve" | "revoke", deviceName?: string): string {
  const msg = raw.trim();
  const lower = msg.toLowerCase();
  const target = deviceName ? `"${deviceName}"` : "this device";
  if (/ca missing|cert.*missing|certificate.*missing/.test(lower)) {
    return "Could not create a pairing code because this computer's security certificate is missing. Restart VibeSquad on the host computer and try again.";
  }
  if (/failed to fetch|networkerror|load failed|fetch failed/.test(lower)) {
    return action === "revoke"
      ? `Could not remove ${target} because VibeSquad could not be reached. It is still connected. Check your connection and try again.`
      : "Could not reach VibeSquad. Check that it is running and try again.";
  }
  if (/401|403|forbidden|unauthorized|not allowed|owner/.test(lower)) {
    return action === "revoke"
      ? `Could not remove ${target}: VibeSquad did not allow this action. Make sure you are signed in as the owner and try again.`
      : "VibeSquad did not allow this action. Make sure you are signed in as the owner and try again.";
  }
  const detail = msg ? ` (${msg})` : "";
  if (action === "revoke") {
    return `Could not remove ${target}${detail}. It is still connected. Try again in a moment.`;
  }
  if (action === "approve") {
    return `Could not update the pairing request${detail}. Try again in a moment.`;
  }
  return `Could not create a pairing code${detail}. Try again in a moment.`;
}

type Fingerprint = { full: string | null; short: string | null };

type PairedDevice = {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
  /** E6a: owner (default / older servers) or bug-tester scoped to allowedTeams. */
  role?: DeviceRole;
  allowedTeams?: string[] | null;
};

type PairStartResponse = {
  code: string;
  pairUrl: string | null;
  pairIpUrl: string | null;
  lanIp?: string | null;
  lanCertCovered?: boolean | null;
  lanCertReason?: string | null;
  lanCertOldIp?: string | null;
  lanCertAction?: LanCertAction | null;
  lanCertNextStep?: string | null;
  lanCertDirectRefused?: boolean | null;
  lanCertCaMismatch?: boolean | null;
  lanHttpsUrl?: string | null;
  lanCaUrl?: string | null;
  lanDesktopInstallerUrl?: string | null;
  lanPairUrl?: string | null;
  lanQrSvg?: string | null;
  lanAndroidApkUrl?: string | null;
  androidApkHttpUrl?: string | null;
  androidApkAvailable?: boolean;
  caHttpUrl: string | null;
  desktopSetupHttpUrl?: string | null;
  caFingerprint: Fingerprint;
  lanCaFingerprint?: Fingerprint | null;
  lanCaMode?: "primary" | "lan" | null;
  /** idea-384: SHA-256 of the file each download link serves (null until hashed / not built). */
  desktopInstallerSha256?: Fingerprint | null;
  androidApkSha256?: Fingerprint | null;
  meshnetHost: string;
  meshnetIp: string;
  expiresAt: number;
  qrSvg: string | null;
  qrSvgIp: string | null;
  /** E4b: true when this browser is itself a remote paired device, so the redeem waits for Approve below. */
  requiresApproval?: boolean;
  /** E5 §7 item 8: present only while the PC's outbound relay is running (settings.json relay.endpoint, wss://). The same code redeems inside the E2EE channel. */
  relay?: { endpoint: string; hostId: string; connected: boolean; link: string; qrSvg: string; browserLink?: string } | null;
  error?: string;
};

type PendingPair = { pendingId: string; name: string; ip: string; createdAt: string; expiresInMs: number; role?: DeviceRole; allowedTeams?: string[] | null };

type DevicesResponse = {
  devices: PairedDevice[];
  caFingerprint: Fingerprint;
  lanCaFingerprint?: Fingerprint | null;
  lanCaMode?: "primary" | "lan" | null;
  meshnetHost: string;
  meshnetIp: string | null;
  lanIp?: string | null;
  lanCertCovered?: boolean | null;
  lanCertReason?: string | null;
  lanCertOldIp?: string | null;
  lanCertAction?: LanCertAction | null;
  lanCertNextStep?: string | null;
  lanCertDirectRefused?: boolean | null;
  lanCertCaMismatch?: boolean | null;
  port: number;
  caHttpUrl: string | null;
  desktopSetupHttpUrl?: string | null;
  androidApkHttpUrl?: string | null;
  lanHttpsUrl?: string | null;
  lanCaUrl?: string | null;
  lanDesktopInstallerUrl?: string | null;
  lanAndroidApkUrl?: string | null;
  androidApkAvailable?: boolean;
  desktopInstallerSha256?: Fingerprint | null;
  androidApkSha256?: Fingerprint | null;
};

/**
 * idea-384 / idea-3773: Windows desktop installer (.exe) links stay HTTPS-only (a plain-HTTP first install can be
 * swapped by a LAN MITM). An http:// installer link from an older server is upgraded to https on the same host:port;
 * the LAN listener serves both schemes on one port. Android APK links use plain HTTP per idea-3773 (verified by their
 * out-of-band SHA-256 fingerprint).
 */
export const httpsArtifactUrl = (u?: string | null) => (u ? u.trim().replace(/^http:\/\//i, "https://") : "");

/**
 * idea-69: Meshnet-IP-first default. Its CA survives LAN-IP changes, so pairing over it never forces a re-pair; Home LAN is
 * the default only when no Meshnet IP is available. The user can still pick Home LAN explicitly.
 */
export function defaultPairNetworkMode(
  meshnetIp?: string | null,
  lanIp?: string | null,
  lanCertCovered?: boolean | null,
): "lan" | "meshnet" {
  return !(meshnetIp ?? "").trim() && (lanIp ?? "").trim() && lanCertCovered !== false ? "lan" : "meshnet";
}

export type LanCertMeta = {
  lanIp: string | null;
  lanCertCovered: boolean | null;
  lanCertReason: string | null;
  lanCertOldIp: string | null;
  lanCertAction?: LanCertAction | null;
  lanCertNextStep?: string | null;
  lanCertDirectRefused?: boolean | null;
  lanCertCaMismatch?: boolean | null;
};

/**
 * Keeps a late or pre-cert /__vibesquad/devices answer from flashing unavailable while pair/start is in flight
 * or overriding a settled pair/start LAN certificate result. Once no mint is in flight and pair/start has not
 * settled (network error, 500, early 503, or role switch to tester), deferred /devices coverage is applied so an
 * uncovered address never comes back as usable.
 */
export function mergeDevicesLanCert({
  pairSettled,
  mintInFlight = false,
  pairLanCert,
  prevMeta,
  devices,
}: {
  pairSettled: boolean;
  mintInFlight?: boolean;
  pairLanCert?: Partial<LanCertMeta> | null;
  prevMeta?: Partial<LanCertMeta> | null;
  devices: Partial<LanCertMeta>;
}): LanCertMeta {
  if (pairSettled) {
    return {
      lanIp: pairLanCert?.lanIp ?? prevMeta?.lanIp ?? devices.lanIp ?? null,
      lanCertCovered: pairLanCert?.lanCertCovered ?? prevMeta?.lanCertCovered ?? null,
      lanCertReason: pairLanCert ? (pairLanCert.lanCertReason ?? null) : (prevMeta?.lanCertReason ?? null),
      lanCertOldIp: pairLanCert ? (pairLanCert.lanCertOldIp ?? null) : (prevMeta?.lanCertOldIp ?? null),
      lanCertAction: pairLanCert ? (pairLanCert.lanCertAction ?? null) : (prevMeta?.lanCertAction ?? null),
      lanCertNextStep: pairLanCert ? (pairLanCert.lanCertNextStep ?? null) : (prevMeta?.lanCertNextStep ?? null),
      lanCertDirectRefused: pairLanCert ? (pairLanCert.lanCertDirectRefused ?? null) : (prevMeta?.lanCertDirectRefused ?? null),
      lanCertCaMismatch: pairLanCert ? (pairLanCert.lanCertCaMismatch ?? null) : (prevMeta?.lanCertCaMismatch ?? null),
    };
  }
  const devCovered = devices.lanCertCovered ?? null;
  if (devCovered === false && mintInFlight) {
    return {
      lanIp: devices.lanIp ?? prevMeta?.lanIp ?? null,
      lanCertCovered: null,
      lanCertReason: null,
      lanCertOldIp: null,
      lanCertAction: null,
      lanCertNextStep: null,
      lanCertDirectRefused: null,
      lanCertCaMismatch: null,
    };
  }
  return {
    lanIp: devices.lanIp ?? prevMeta?.lanIp ?? null,
    lanCertCovered: devCovered,
    lanCertReason: devices.lanCertReason ?? null,
    lanCertOldIp: devices.lanCertOldIp ?? null,
    lanCertAction: devices.lanCertAction ?? null,
    lanCertNextStep: devices.lanCertNextStep ?? null,
    lanCertDirectRefused: devices.lanCertDirectRefused ?? null,
    lanCertCaMismatch: devices.lanCertCaMismatch ?? null,
  };
}

function urlMatchesHost(u: string | null | undefined, host: string): boolean {
  if (!u || !host) return false;
  try {
    return new URL(u.trim()).hostname === host;
  } catch {
    return false;
  }
}

export function resolvePairModalUrls({
  pair,
  meta,
  networkMode,
  useIpMode,
}: {
  pair: Partial<PairStartResponse> | null;
  meta: {
    meshnetHost?: string | null;
    meshnetIp?: string | null;
    lanIp?: string | null;
    lanCertCovered?: boolean | null;
    lanCertReason?: string | null;
    lanCertOldIp?: string | null;
    lanCertAction?: LanCertAction | null;
    lanCertNextStep?: string | null;
    lanCertDirectRefused?: boolean | null;
    lanCertCaMismatch?: boolean | null;
    port?: number | null;
    caHttpUrl?: string | null;
    lanCaUrl?: string | null;
    lanDesktopInstallerUrl?: string | null;
    lanAndroidApkUrl?: string | null;
    androidApkHttpUrl?: string | null;
    androidApkAvailable?: boolean;
  } | null;
  networkMode: "lan" | "meshnet";
  useIpMode: boolean;
}) {
  const meshnetHost = (pair?.meshnetHost || meta?.meshnetHost || "").trim();
  const ip = (pair?.meshnetIp || meta?.meshnetIp || "").trim();
  const host = meshnetHost || ip;
  const rawLanIp = (pair?.lanIp || meta?.lanIp || "").trim();
  const lanCertCoveredRaw = pair?.lanCertCovered ?? meta?.lanCertCovered;
  const lanCertBlocked = Boolean(rawLanIp) && lanCertCoveredRaw === false;
  const lanCertReason = (pair?.lanCertReason || meta?.lanCertReason || "").trim();
  const lanCertOldIp = (pair?.lanCertOldIp || meta?.lanCertOldIp || "").trim();
  const lanCertAction = (pair?.lanCertAction ?? meta?.lanCertAction ?? null) as LanCertAction | null;
  const lanCertNextStep = (pair?.lanCertNextStep || meta?.lanCertNextStep || "").trim();
  const lanCertDirectRefused = Boolean(pair?.lanCertDirectRefused ?? meta?.lanCertDirectRefused ?? false);
  const lanCertCaMismatch = Boolean(pair?.lanCertCaMismatch ?? meta?.lanCertCaMismatch ?? false);
  const lanIp = lanCertBlocked ? "" : rawLanIp;
  const port = meta?.port || 4180;
  const isLan = networkMode === "lan" && Boolean(lanIp);
  const effectiveIpMode = useIpMode || !meshnetHost;

  const hasUsableUrlHost = (u?: string | null) =>
    Boolean(u && !/^https?:\/\/(?=:|\s|\/|$)/i.test(u.trim()) && !(lanCertBlocked && urlMatchesHost(u, rawLanIp)));

  const rawCaUrl = isLan
    ? pair?.lanCaUrl || meta?.lanCaUrl || `http://${lanIp}:${port}/ca.crt`
    : pair?.caHttpUrl || meta?.caHttpUrl || (ip ? `http://${ip}:${port}/ca.crt` : "");
  const caUrl = hasUsableUrlHost(rawCaUrl) ? rawCaUrl : ip ? `http://${ip}:${port}/ca.crt` : "";

  const rawSetupUrl = httpsArtifactUrl(
    isLan
      ? pair?.lanDesktopInstallerUrl || meta?.lanDesktopInstallerUrl || `https://${lanIp}:${port}/VibeSquad-setup.exe`
      : pair?.desktopSetupHttpUrl || (ip ? `https://${ip}:${port}/VibeSquad-setup.exe` : ""),
  );
  const setupUrl = hasUsableUrlHost(rawSetupUrl) ? rawSetupUrl : ip ? `https://${ip}:${port}/VibeSquad-setup.exe` : "";

  // idea-3773 (U6): Android APK links stay plain http:// so phone browsers that reject our self-signed CA can still
  // download it; the APK SHA-256 is displayed out of band right below the download button.
  const rawApkUrl = isLan
    ? pair?.lanAndroidApkUrl || meta?.lanAndroidApkUrl || (lanIp ? `http://${lanIp}:${port}/VibeSquad.apk` : "")
    : pair?.androidApkHttpUrl || meta?.androidApkHttpUrl || (ip ? `http://${ip}:${port}/VibeSquad.apk` : "");
  const apkUrl = hasUsableUrlHost(rawApkUrl) ? rawApkUrl : ip ? `http://${ip}:${port}/VibeSquad.apk` : "";
  const androidApkAvailable = Boolean((pair?.androidApkAvailable || meta?.androidApkAvailable) && apkUrl);

  const rawFallbackPairUrl =
    pair?.pairUrl && host ? pair.pairUrl.replace(/^https:\/\/(?=:|\s|$)/, `https://${host}`) : pair?.pairUrl || "";
  const fallbackPairUrl = hasUsableUrlHost(rawFallbackPairUrl) ? rawFallbackPairUrl : "";
  const candidatePairIpUrl = hasUsableUrlHost(pair?.pairIpUrl) ? pair!.pairIpUrl! : "";
  const candidateLanPairUrl = !lanCertBlocked && hasUsableUrlHost(pair?.lanPairUrl) ? pair!.lanPairUrl! : "";

  const activePairUrl = pair
    ? isLan && candidateLanPairUrl
      ? candidateLanPairUrl
      : !isLan && !host
        ? ""
        : effectiveIpMode
          ? candidatePairIpUrl || fallbackPairUrl
          : fallbackPairUrl || candidatePairIpUrl
    : "";

  const activeQrSvg =
    pair && activePairUrl
      ? isLan && pair.lanQrSvg
        ? pair.lanQrSvg
        : effectiveIpMode
          ? (candidatePairIpUrl ? pair.qrSvgIp : pair.qrSvg) || pair.qrSvg || ""
          : (fallbackPairUrl ? pair.qrSvg : pair.qrSvgIp) || ""
      : "";

  return {
    meshnetHost,
    ip,
    host,
    lanIp,
    rawLanIp,
    lanCertBlocked,
    lanCertReason,
    lanCertOldIp,
    lanCertAction,
    lanCertNextStep,
    lanCertDirectRefused,
    lanCertCaMismatch,
    port,
    isLan,
    effectiveIpMode,
    caUrl,
    setupUrl,
    androidApkAvailable,
    apkUrl,
    activePairUrl,
    activeQrSvg,
  };
}

/** idea-384: a download's SHA-256 in the CA-fingerprint pattern (short form + "Show full fingerprint" toggle). Full = Get-FileHash output. */
function ArtifactSha({ label, sha, testId }: { label: string; sha?: Fingerprint | null; testId: string }) {
  const [showFull, setShowFull] = useState(false);
  return (
    <div className="muted small pair-artifact-sha" data-testid={testId}>
      <span>{label} file fingerprint:</span>
      <code className="pair-code-accent">{sha?.short ?? "not available yet"}</code>
      {sha?.full && (
        <button type="button" className="btn ghost small" onClick={() => setShowFull((v) => !v)}>
          {showFull ? "Hide full fingerprint" : "Show full fingerprint"}
        </button>
      )}
      {showFull && sha?.full && (
        <code className="small pair-fp-full">{renderGroupedFingerprint(sha.full)}</code>
      )}
    </div>
  );
}

/** Splits a fingerprint into non-breaking groups so lines wrap between pairs, never inside one. */
function renderGroupedFingerprint(full: string) {
  const parts = full.includes(":")
    ? full.split(":").map((part, i, arr) => (i < arr.length - 1 ? `${part}:` : part))
    : (full.match(/.{1,4}/g) ?? [full]);
  return parts.map((chunk, i) => (
    <span key={i} className="pair-fp-group">{chunk}</span>
  ));
}

function AllowFromSourceList() {
  return (
    <div className="muted small pair-unknown-sources" data-testid="pair-unknown-sources">
      <div className="pair-unknown-sources-title">If Android asks to allow installing apps from this source:</div>
      <ol className="pair-unknown-sources-list">
        <li>Tap <b>Settings</b></li>
        <li>Turn on <b>Allow from this source</b></li>
        <li>Go back and tap <b>Install</b></li>
      </ol>
    </div>
  );
}

export type AndroidReleaseInfo = {
  available: boolean;
  version?: string;
  url?: string;
  sha256?: string;
  qrSvg?: string;
  reason?: string;
};

// Matches DEFAULT_RELEASE_REPO in server/release.mjs (imported by server/android-release.mjs).
// Kept inline so client builds and standalone modal tests never import server code.
export const PINNED_RELEASE_REPO = "Pizzarar/VibeSquad";
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const SAFE_SVG_TAGS = new Set(["svg", "path", "rect", "g", "title", "desc"]);

// Refuses any `%2e` or `%25` on purpose (fail closed): GitHub release URLs never use encoded dots or percent
// signs, so dot-encoded or double-encoded tags like `v1%2e0` are refused too.
function hasUnsafeEncodedSegment(value: string): boolean {
  let cur = value;
  for (let i = 0; i < 6; i++) {
    if (/\.\.|%2e|%25/i.test(cur)) return true;
    let next: string;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return true;
    }
    if (next === cur) return false;
    cur = next;
  }
  return true;
}

export function isCleanPinnedGithubApkUrl(rawUrl: string): boolean {
  if (!rawUrl || /\s/.test(rawUrl) || rawUrl.includes("/./") || hasUnsafeEncodedSegment(rawUrl)) return false;
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.hostname.toLowerCase() !== "github.com") return false;
  if (u.search || u.hash || u.username || u.password || u.port) return false;
  const prefix = `/${PINNED_RELEASE_REPO}/releases/download/`;
  if (!u.pathname.toLowerCase().startsWith(prefix.toLowerCase())) return false;
  if (!u.pathname.endsWith("/VibeSquad.apk")) return false;
  const tagPart = u.pathname.slice(prefix.length, -"/VibeSquad.apk".length);
  if (!tagPart || tagPart.includes("/") || tagPart.includes("..")) return false;
  let decodedTag: string;
  try {
    decodedTag = decodeURIComponent(tagPart);
  } catch {
    return false;
  }
  if (
    !decodedTag ||
    decodedTag === "." ||
    decodedTag === ".." ||
    decodedTag.includes("/") ||
    decodedTag.includes("\\") ||
    decodedTag.includes("..") ||
    /[\s\x00-\x1f]/.test(decodedTag)
  ) {
    return false;
  }
  return true;
}

export function isSafeQrSvg(rawSvg: string): boolean {
  const s = rawSvg.trim();
  if (!/^<svg\b/i.test(s) || !/<\/svg>$/i.test(s)) return false;
  if (/<!--|<!doctype|<!entity|<!\[cdata\[|<\?|&#/i.test(s)) return false;
  // Allow only simple geometric QR SVG tags (no script, foreignObject, image, use, style, a, animate, etc.).
  for (const m of s.matchAll(/<\/?\s*([a-zA-Z0-9:_-]+)/g)) {
    if (!SAFE_SVG_TAGS.has(m[1].toLowerCase())) return false;
  }
  // Reject event handlers, inline styles, and external/active references.
  const withoutStdNs = s.replace(/\sxmlns=(["'])http:\/\/www\.w3\.org\/2000\/svg\1/gi, "");
  if (/\bon[a-z0-9_-]*\s*=/i.test(withoutStdNs)) return false;
  if (/\b(?:xlink:href|href|src|style|formaction|action|poster|background)\s*=/i.test(withoutStdNs)) return false;
  if (/javascript:|vbscript:|data:|https?:|\/\/|url\s*\(/i.test(withoutStdNs)) return false;
  return true;
}

export function validGithubRelease(rel?: AndroidReleaseInfo | null): { version: string; url: string; sha256: string; qrSvg: string } | null {
  if (!rel || !rel.available) return null;
  const url = typeof rel.url === "string" ? rel.url.trim() : "";
  const sha = typeof rel.sha256 === "string" ? rel.sha256.trim().toLowerCase() : "";
  const qr = typeof rel.qrSvg === "string" ? rel.qrSvg.trim() : "";
  const version = typeof rel.version === "string" ? rel.version.trim() : "";
  if (!version || !isCleanPinnedGithubApkUrl(url) || !HEX_SHA256_RE.test(sha) || !isSafeQrSvg(qr)) return null;
  return { version, url, sha256: sha, qrSvg: qr };
}

export function PairDeviceModal({
  onClose,
  initialPair = null,
  initialRole = "owner",
  initialNetworkMode,
  initialRelease,
}: {
  onClose: () => void;
  initialPair?: PairStartResponse | null;
  /** Test seam: renders the modal pre-selected to a role. Production callers omit it (defaults to "owner"). */
  initialRole?: DeviceRole;
  /** Test seam: renders the modal as if the user had tapped Home LAN / Meshnet. Production callers omit it (idea-69 default). */
  initialNetworkMode?: "lan" | "meshnet";
  /** Test seam: pre-seeds the public GitHub release APK lookup. Production callers omit it (fetched from server). */
  initialRelease?: AndroidReleaseInfo | null;
}) {
  const [pair, setPair] = useState<PairStartResponse | null>(initialPair);
  const [release, setRelease] = useState<AndroidReleaseInfo | null>(initialRelease ?? null);
  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [meta, setMeta] = useState<{
    caFingerprint: Fingerprint;
    lanCaFingerprint?: Fingerprint | null;
    lanCaMode?: "primary" | "lan" | null;
    meshnetHost: string;
    meshnetIp: string | null;
    lanIp: string | null;
    lanCertCovered?: boolean | null;
    lanCertReason?: string | null;
    lanCertOldIp?: string | null;
    lanCertAction?: LanCertAction | null;
    lanCertNextStep?: string | null;
    lanCertDirectRefused?: boolean | null;
    port: number;
    caHttpUrl: string | null;
    lanCaUrl: string | null;
    lanDesktopInstallerUrl: string | null;
    lanAndroidApkUrl: string | null;
    androidApkHttpUrl: string | null;
    androidApkAvailable: boolean;
    desktopInstallerSha256: Fingerprint | null;
    androidApkSha256: Fingerprint | null;
  } | null>(null);
  const [networkMode, setNetworkModeState] = useState<"lan" | "meshnet">(() =>
    initialPair?.lanCertCovered === false
      ? "meshnet"
      : initialNetworkMode ?? defaultPairNetworkMode(initialPair?.meshnetIp, initialPair?.lanIp, initialPair?.lanCertCovered),
  );
  // An explicit Home LAN / Meshnet tap wins over later auto-defaults (a re-mint on role switch must not undo it).
  const modePickedRef = useRef(Boolean(initialNetworkMode));
  // Tracks whether pair/start has settled so a late /devices read cannot override coverage or flash unavailable.
  const pairSettledRef = useRef(Boolean(initialPair));
  const mintInFlightRef = useRef(false);
  const pendingDevicesLanCertRef = useRef<LanCertMeta | null>(null);
  const [pairChecked, setPairChecked] = useState(Boolean(initialPair));
  const pairLanCertRef = useRef<LanCertMeta | null>(
    initialPair
      ? {
          lanIp: initialPair.lanIp ?? null,
          lanCertCovered: initialPair.lanCertCovered ?? null,
          lanCertReason: initialPair.lanCertReason ?? null,
          lanCertOldIp: initialPair.lanCertOldIp ?? null,
          lanCertAction: initialPair.lanCertAction ?? null,
          lanCertNextStep: initialPair.lanCertNextStep ?? null,
          lanCertDirectRefused: initialPair.lanCertDirectRefused ?? null,
        }
      : null,
  );
  const flushPendingDevicesLanCert = useCallback(() => {
    const pendingDev = pendingDevicesLanCertRef.current;
    if (!pendingDev || pairSettledRef.current || mintInFlightRef.current) return;
    pendingDevicesLanCertRef.current = null;
    setMeta((prev) =>
      prev
        ? {
            ...prev,
            lanIp: pendingDev.lanIp ?? prev.lanIp,
            lanCertCovered: pendingDev.lanCertCovered,
            lanCertReason: pendingDev.lanCertReason,
            lanCertOldIp: pendingDev.lanCertOldIp,
            lanCertAction: pendingDev.lanCertAction ?? null,
            lanCertNextStep: pendingDev.lanCertNextStep ?? null,
            lanCertDirectRefused: pendingDev.lanCertDirectRefused ?? null,
            lanCaUrl: pendingDev.lanCertCovered === false ? null : prev.lanCaUrl,
            lanDesktopInstallerUrl: pendingDev.lanCertCovered === false ? null : prev.lanDesktopInstallerUrl,
            lanAndroidApkUrl: pendingDev.lanCertCovered === false ? null : prev.lanAndroidApkUrl,
          }
        : prev,
    );
    if (pendingDev.lanCertCovered === false) {
      setNetworkModeState("meshnet");
    }
  }, []);
  const pickNetworkMode = useCallback((mode: "lan" | "meshnet") => {
    modePickedRef.current = true;
    setNetworkModeState(mode);
  }, []);
  const applyDefaultNetworkMode = useCallback((meshnetIp?: string | null, lanIp?: string | null, lanCertCovered?: boolean | null) => {
    if (!lanIp || lanCertCovered === false) setNetworkModeState("meshnet");
    else if (!modePickedRef.current) setNetworkModeState(defaultPairNetworkMode(meshnetIp, lanIp, lanCertCovered));
  }, []);
  // idea-69: Meshnet pairs by IP (pairIpUrl / qrSvgIp) by default, not by host name.
  const [useIpMode, setUseIpMode] = useState(true);
  const [showFullFp, setShowFullFp] = useState(false);
  const [showOptions, setShowOptions] = useState(false);
  const [showQrWithoutApp, setShowQrWithoutApp] = useState(false);
  const [showWinHelp, setShowWinHelp] = useState(false);
  const [showAndroidHelp, setShowAndroidHelp] = useState(false);
  const browserDetailsRef = useRef<HTMLDetailsElement | null>(null);
  const qrBoxRef = useRef<HTMLDivElement | null>(null);
  const focusQrRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartMsg, setRestartMsg] = useState("");
  const [restartErr, setRestartErr] = useState("");
  const [revokeErr, setRevokeErr] = useState("");
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const revokeCancelRef = useRef<HTMLButtonElement | null>(null);
  const revokeTriggersRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // E6c: DEVICE ACCESS ROLE. A tester invite is never auto-minted: switching role or toggling a Squad clears the old code.
  const [role, setRole] = useState<DeviceRole>(initialRole);
  const [squads, setSquads] = useState<Array<{ id: string; name?: string }>>([]);
  const [testerTeams, setTesterTeams] = useState<string[]>([]);

  const loadDevices = useCallback(async () => {
    try {
      const r = await fetch("/__vibesquad/devices");
      if (!r.ok) return;
      const data = (await r.json()) as DevicesResponse;
      setDevices(data.devices ?? []);
      const devicesLan: LanCertMeta = {
        lanIp: data.lanIp ?? null,
        lanCertCovered: data.lanCertCovered ?? null,
        lanCertReason: data.lanCertReason ?? null,
        lanCertOldIp: data.lanCertOldIp ?? null,
        lanCertAction: data.lanCertAction ?? null,
        lanCertNextStep: data.lanCertNextStep ?? null,
        lanCertDirectRefused: data.lanCertDirectRefused ?? null,
        lanCertCaMismatch: data.lanCertCaMismatch ?? null,
      };
      if (!pairSettledRef.current && mintInFlightRef.current && devicesLan.lanCertCovered === false) {
        pendingDevicesLanCertRef.current = devicesLan;
      } else if (!pairSettledRef.current && !mintInFlightRef.current) {
        pendingDevicesLanCertRef.current = null;
      }
      setMeta((prev) => {
        const mergedLan = mergeDevicesLanCert({
          pairSettled: pairSettledRef.current,
          mintInFlight: mintInFlightRef.current,
          pairLanCert: pairLanCertRef.current,
          prevMeta: prev,
          devices: devicesLan,
        });
        return {
          caFingerprint: data.caFingerprint,
          lanCaFingerprint: data.lanCaFingerprint ?? null,
          lanCaMode: data.lanCaMode ?? null,
          meshnetHost: data.meshnetHost,
          meshnetIp: data.meshnetIp,
          ...mergedLan,
          port: data.port,
          caHttpUrl: data.caHttpUrl,
          lanCaUrl: mergedLan.lanCertCovered === false ? null : data.lanCaUrl ?? null,
          lanDesktopInstallerUrl: mergedLan.lanCertCovered === false ? null : data.lanDesktopInstallerUrl ?? null,
          lanAndroidApkUrl: mergedLan.lanCertCovered === false ? null : data.lanAndroidApkUrl ?? null,
          androidApkHttpUrl: data.androidApkHttpUrl ?? null,
          androidApkAvailable: data.androidApkAvailable ?? false,
          desktopInstallerSha256: data.desktopInstallerSha256 ?? null,
          androidApkSha256: data.androidApkSha256 ?? null,
        };
      });
      // Never override a user-picked network or a settled pair/start decision from /devices, and never force Meshnet while pair/start is in flight on an unverified false.
      if (!pairSettledRef.current && !modePickedRef.current && (!mintInFlightRef.current || data.lanCertCovered !== false)) {
        applyDefaultNetworkMode(data.meshnetIp, data.lanIp, data.lanCertCovered);
      }
    } catch {}
  }, [applyDefaultNetworkMode]);

  // Monotonic mint id: a role switch / Squad toggle / newer mint invalidates any pair/start still in flight, so a stale
  // owner (or wrong-Squad) code can never land under the other role.
  const mintSeqRef = useRef(0);
  const pairStartAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => pairStartAbortRef.current?.abort(), []);
  const startPairing = useCallback(async (mintRole: DeviceRole = "owner", mintTeams: string[] = []) => {
    const seq = ++mintSeqRef.current;
    pairStartAbortRef.current?.abort();
    const controller = new AbortController();
    pairStartAbortRef.current = controller;
    // idea-3778: reset settled/cert refs at each startPairing so a failed re-mint cannot keep an old covered result.
    pairSettledRef.current = false;
    pairLanCertRef.current = null;
    pendingDevicesLanCertRef.current = null;
    mintInFlightRef.current = true;
    setBusy(true);
    setErr("");
    try {
      const res = await fetchPairStartWithTimeout<PairStartResponse>(fetch, mintRole, mintTeams, {
        timeoutMs: PAIR_START_TIMEOUT_MS,
        parentSignal: controller.signal,
        init: pairStartInit(mintRole, mintTeams),
      });
      if (res.aborted || seq !== mintSeqRef.current) return;
      if (res.timedOut) {
        setPair(null);
        pairSettledRef.current = true;
        pendingDevicesLanCertRef.current = null;
        pairLanCertRef.current = {
          lanIp: null,
          lanCertCovered: false,
          lanCertReason: "Could not verify pairing setup in time.",
          lanCertOldIp: null,
          lanCertAction: "unverified",
          lanCertNextStep: null,
          lanCertDirectRefused: null,
          lanCertCaMismatch: null,
        };
        setMeta((prev) => ({
          caFingerprint: prev?.caFingerprint ?? { full: null, short: null },
          lanCaFingerprint: null,
          lanCaMode: null,
          meshnetHost: prev?.meshnetHost ?? "",
          meshnetIp: prev?.meshnetIp ?? null,
          lanIp: prev?.lanIp ?? null,
          lanCertCovered: false,
          lanCertReason: "Could not verify pairing setup in time.",
          lanCertOldIp: prev?.lanCertOldIp ?? null,
          lanCertAction: "unverified",
          lanCertNextStep: null,
          lanCertDirectRefused: null,
          lanCertCaMismatch: null,
          port: prev?.port ?? 4180,
          caHttpUrl: prev?.caHttpUrl ?? null,
          lanCaUrl: null,
          lanDesktopInstallerUrl: null,
          lanAndroidApkUrl: null,
          androidApkHttpUrl: prev?.androidApkHttpUrl ?? null,
          androidApkAvailable: prev?.androidApkAvailable ?? false,
          desktopInstallerSha256: prev?.desktopInstallerSha256 ?? null,
          androidApkSha256: prev?.androidApkSha256 ?? null,
        }));
        setErr(friendlyPairError("Timed out checking available connections.", "mint"));
        return;
      }
      const data = res.data;
      if (!res.ok || !data) {
        if (data?.lanCertCovered === false) {
          setPair(null);
          pairSettledRef.current = true;
          pendingDevicesLanCertRef.current = null;
          pairLanCertRef.current = {
            lanIp: data.lanIp ?? null,
            lanCertCovered: false,
            lanCertReason: data.lanCertReason ?? null,
            lanCertOldIp: data.lanCertOldIp ?? null,
            lanCertAction: data.lanCertAction ?? null,
            lanCertNextStep: data.lanCertNextStep ?? null,
            lanCertDirectRefused: data.lanCertDirectRefused ?? null,
            lanCertCaMismatch: data.lanCertCaMismatch ?? null,
          };
          setMeta((prev) => ({
            caFingerprint: prev?.caFingerprint ?? { full: null, short: null },
            lanCaFingerprint: null,
            lanCaMode: null,
            meshnetHost: prev?.meshnetHost ?? "",
            meshnetIp: prev?.meshnetIp ?? null,
            lanIp: data.lanIp ?? prev?.lanIp ?? null,
            lanCertCovered: false,
            lanCertReason: data.lanCertReason ?? null,
            lanCertOldIp: data.lanCertOldIp ?? null,
            lanCertAction: data.lanCertAction ?? null,
            lanCertNextStep: data.lanCertNextStep ?? null,
            lanCertDirectRefused: data.lanCertDirectRefused ?? null,
            lanCertCaMismatch: data.lanCertCaMismatch ?? null,
            port: prev?.port ?? 4180,
            caHttpUrl: prev?.caHttpUrl ?? null,
            lanCaUrl: null,
            lanDesktopInstallerUrl: null,
            lanAndroidApkUrl: null,
            androidApkHttpUrl: prev?.androidApkHttpUrl ?? null,
            androidApkAvailable: prev?.androidApkAvailable ?? false,
            desktopInstallerSha256: prev?.desktopInstallerSha256 ?? null,
            androidApkSha256: prev?.androidApkSha256 ?? null,
          }));
          setNetworkModeState("meshnet");
        }
        setErr(
          data?.lanCertCovered === false && data?.error
            ? data.error
            : friendlyPairError(data?.error || `HTTP ${res.status}`, "mint"),
        );
        return;
      }
      pairSettledRef.current = true;
      pendingDevicesLanCertRef.current = null;
      pairLanCertRef.current = {
        lanIp: data.lanIp ?? null,
        lanCertCovered: data.lanCertCovered ?? null,
        lanCertReason: data.lanCertReason ?? null,
        lanCertOldIp: data.lanCertOldIp ?? null,
        lanCertAction: data.lanCertAction ?? null,
        lanCertNextStep: data.lanCertNextStep ?? null,
        lanCertDirectRefused: data.lanCertDirectRefused ?? null,
        lanCertCaMismatch: data.lanCertCaMismatch ?? null,
      };
      setPair(data);
      setMeta((prev) =>
        prev
          ? {
              ...prev,
              lanCaFingerprint: data.lanCaFingerprint ?? null,
              lanCaMode: data.lanCaMode ?? null,
              lanIp: data.lanIp ?? prev.lanIp,
              lanCertCovered: data.lanCertCovered ?? prev.lanCertCovered,
              lanCertReason: data.lanCertReason ?? null,
              lanCertOldIp: data.lanCertOldIp ?? null,
              lanCertAction: data.lanCertAction ?? null,
              lanCertNextStep: data.lanCertNextStep ?? null,
              lanCertDirectRefused: data.lanCertDirectRefused ?? null,
              lanCertCaMismatch: data.lanCertCaMismatch ?? null,
            }
          : prev,
      );
      applyDefaultNetworkMode(data.meshnetIp, data.lanIp, data.lanCertCovered);
    } catch (e) {
      if (seq === mintSeqRef.current) setErr(friendlyPairError(String((e as Error)?.message ?? e), "mint"));
    } finally {
      if (seq === mintSeqRef.current) {
        mintInFlightRef.current = false;
        setBusy(false);
        setPairChecked(true);
        flushPendingDevicesLanCert();
      }
    }
  }, [applyDefaultNetworkMode, flushPendingDevicesLanCert]);

  useEffect(() => {
    void loadDevices();
    void startPairing();
  }, [loadDevices, startPairing]);

  useEffect(() => {
    if (initialRelease !== undefined) return;
    let live = true;
    void (async () => {
      try {
        const r = await fetch("/__vibesquad/android/release", { cache: "no-store" });
        if (!r.ok) return;
        const data = (await r.json()) as AndroidReleaseInfo;
        if (live) setRelease(data);
      } catch {
        // offline or unavailable: fall back cleanly to the local copy
      }
    })();
    return () => {
      live = false;
    };
  }, [initialRelease]);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const r = await fetch("/api/teams", { cache: "no-store" });
        if (!r.ok) return;
        const data = (await r.json()) as { teams?: Array<{ id: string; name?: string }> };
        const list = (data.teams ?? []).filter((t) => t && typeof t.id === "string");
        if (!live) return;
        setSquads(list);
        setTesterTeams((cur) => (cur.length ? cur : defaultTesterTeams(list)));
      } catch {}
    })();
    return () => {
      live = false;
    };
  }, []);

  const changeRole = (next: DeviceRole) => {
    if (next === role) return;
    mintSeqRef.current++;
    setBusy(false);
    setRole(next);
    setPair(null); // never leave the other role's code on screen
    setErr("");
    if (next === "owner" || next === "owner-playtest") {
      void startPairing(next);
    } else {
      mintInFlightRef.current = false;
      setPairChecked(true);
      flushPendingDevicesLanCert();
    }
  };

  const toggleSquad = (id: string) => {
    mintSeqRef.current++;
    mintInFlightRef.current = false;
    setBusy(false);
    setPairChecked(true);
    flushPendingDevicesLanCert();
    setTesterTeams((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
    setPair(null); // the old invite carried a different Squad scope
  };

  const mintCurrent = () => void startPairing(role, testerTeams);
  const isOwnerRole = role === "owner";
  const isTesterRole = role === "bug-tester";
  const isPlaytestRole = role === "owner-playtest";
  const testerBlocked = role === "bug-tester" && testerTeams.length === 0;

  // E4b (X1 L5): a remote paired browser mints approval-required codes; the redeemed device waits for Approve here.
  const [pending, setPending] = useState<PendingPair[]>([]);
  useEffect(() => {
    if (!pair?.requiresApproval) return;
    const poll = async () => {
      try {
        const r = await fetch("/__vibesquad/pair/pending");
        if (!r.ok) return;
        const data = (await r.json()) as { pending?: PendingPair[] };
        setPending(data.pending ?? []);
      } catch {}
    };
    void poll();
    const id = setInterval(() => void poll(), 2000);
    return () => clearInterval(id);
  }, [pair?.requiresApproval]);

  const decidePending = async (pendingId: string, approve: boolean) => {
    try {
      const r = await fetch("/__vibesquad/pair/approve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pendingId, approve }),
      });
      const data = (await r.json().catch(() => null)) as { pending?: PendingPair[]; error?: string } | null;
      if (!r.ok) setErr(friendlyPairError(data?.error || `HTTP ${r.status}`, "approve"));
      if (Array.isArray(data?.pending)) setPending(data.pending);
      if (r.ok && approve) void loadDevices();
    } catch (e) {
      setErr(friendlyPairError(String((e as Error)?.message ?? e), "approve"));
    }
  };

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Keep the capture listener in sync with the question's DOM so it cannot swallow Escape after the row disappears.
  useLayoutEffect(() => {
    if (!confirmRevokeId) return;
    revokeCancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const id = confirmRevokeId;
      setConfirmRevokeId(null);
      revokeTriggersRef.current.get(id)?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [confirmRevokeId]);

  useLayoutEffect(() => {
    if (!revokeErr || revokingId !== null || document.activeElement !== document.body) return;
    // Wait for the confirmation buttons to be enabled again before returning focus.
    (revokeCancelRef.current ?? closeButtonRef.current)?.focus({ preventScroll: true });
  }, [revokeErr, revokingId]);

  const closeRevokeConfirm = (id: string) => {
    setConfirmRevokeId(null);
    revokeTriggersRef.current.get(id)?.focus();
  };

  const revoke = async (device: PairedDevice) => {
    setRevokingId(device.id);
    setRevokeErr("");
    setErr("");
    try {
      const r = await fetch("/__vibesquad/devices/revoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: device.id }),
      });
      const data = (await r.json().catch(() => null)) as { devices?: PairedDevice[]; error?: string } | null;
      if (!r.ok) {
        const msg = friendlyPairError(data?.error || `HTTP ${r.status}`, "revoke", device.name);
        setRevokeErr(msg);
        setErr(msg);
        return;
      }
      // Removing the row can strand focus on the page. Keep focus in this dialog so Escape returns to Settings.
      const focused = document.activeElement;
      if (focused === document.body || revokeCancelRef.current?.parentElement?.contains(focused)) {
        closeButtonRef.current?.focus({ preventScroll: true });
      }
      if (Array.isArray(data?.devices)) {
        setDevices(data.devices);
      }
      setConfirmRevokeId(null);
    } catch (e) {
      const msg = friendlyPairError(String((e as Error)?.message ?? e), "revoke", device.name);
      setRevokeErr(msg);
      setErr(msg);
    } finally {
      setRevokingId(null);
    }
  };

  const copyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied((c) => (c === label ? null : c)), 1800);
    } catch {
      // UX R1 #9: say so instead of failing silently (the link text above is selectable as a whole).
      setCopied(`!${label}`);
      setTimeout(() => setCopied((c) => (c === `!${label}` ? null : c)), 4000);
    }
  };

  const {
    host,
    ip,
    lanIp,
    rawLanIp,
    lanCertBlocked,
    lanCertReason,
    lanCertOldIp,
    lanCertAction,
    lanCertNextStep,
    lanCertDirectRefused,
    lanCertCaMismatch,
    port,
    isLan,
    effectiveIpMode,
    caUrl,
    setupUrl,
    androidApkAvailable,
    apkUrl,
    activePairUrl,
    activeQrSvg,
  } = resolvePairModalUrls({ pair, meta, networkMode, useIpMode });

  // P1 (pto v1.2b): the Godot dock's server URL. Prefer the Meshnet host for remote;
  // fall back to LAN only when no Meshnet host/IP exists (and LAN is covered by the leaf certificate).
  const playtestServerUrl = host ? `https://${host}:${port}` : lanIp ? `https://${lanIp}:${port}` : "";

  const primaryFp = pair?.caFingerprint?.short ? pair.caFingerprint : meta?.caFingerprint;
  const lanFp = pair?.lanCaFingerprint?.short ? pair.lanCaFingerprint : meta?.lanCaFingerprint;
  const fp = isLan && lanFp?.short ? lanFp : primaryFp;
  const installerSha = pair?.desktopInstallerSha256?.short ? pair.desktopInstallerSha256 : meta?.desktopInstallerSha256;
  const apkSha =
    pair?.androidApkSha256?.full && HEX_SHA256_RE.test(pair.androidApkSha256.full)
      ? pair.androidApkSha256
      : meta?.androidApkSha256?.full && HEX_SHA256_RE.test(meta.androidApkSha256.full)
        ? meta.androidApkSha256
        : null;
  const hasLocalApk = Boolean(androidApkAvailable && apkUrl && apkSha);
  const ghRelease = validGithubRelease(release);
  const hasAnyApkDownload = Boolean(ghRelease || hasLocalApk);
  const hasMeshnet = Boolean(host || ip);
  const hasAnyNetwork = Boolean(lanIp || hasMeshnet);
  const remainingSec = pair ? Math.max(0, Math.floor((pair.expiresAt - now) / 1000)) : 0;
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  const hasRelayOffer = Boolean(pair?.relay?.link && remainingSec > 0);
  const showCertNotice =
    lanCertBlocked ||
    lanCertAction === "starting" ||
    lanCertAction === "ca-key-problem" ||
    lanCertAction === "meshnet-ip-changed" ||
    lanCertAction === "meshnet-new" ||
    lanCertAction === "meshnet-uncovered" ||
    lanCertAction === "lan-uncovered" ||
    lanCertAction === "lan-off" ||
    lanCertAction === "restart-listener" ||
    (lanCertAction === "unverified" && lanCertDirectRefused);
  const nothingUsable = pairChecked && !hasAnyNetwork && !hasRelayOffer;
  const relayOnly = pairChecked && !hasAnyNetwork && hasRelayOffer;
  const lanBannerNeutral =
    hasMeshnet ||
    hasRelayOffer ||
    lanCertAction === "starting" ||
    ((lanCertAction === "meshnet-ip-changed" ||
      lanCertAction === "meshnet-new" ||
      lanCertAction === "meshnet-uncovered" ||
      lanCertAction === "restart-listener") &&
      Boolean(lanIp));
  const lanCertInput = {
    lanCertAction,
    lanCertNextStep,
    hasMeshnet,
    hasLan: Boolean(lanIp),
    hasRelay: hasRelayOffer,
    directRefused: lanCertDirectRefused,
    caMismatch: lanCertCaMismatch,
    surface: "modal" as const,
  };
  const lanCertParts = lanCertNoticeParts(lanCertInput);
  const lanCertMessage = formatLanCertNotice(lanCertInput);
  const lanBannerHeading = lanCertHeading({
    lanCertAction: showCertNotice ? lanCertAction : null,
    lanCertBlocked,
    hasLan: Boolean(lanIp),
    hasMeshnet,
    hasRelay: hasRelayOffer,
    directRefused: lanCertDirectRefused,
  });
  const roleSummaryLabel = isPlaytestRole ? PLAYTEST_ROLE_LABEL : isTesterRole ? TESTER_ROLE_LABEL : OWNER_ROLE_LABEL;
  const networkSummaryLabel = !pairChecked
    ? "Checking…"
    : !hasAnyNetwork
      ? hasRelayOffer
        ? "Relay only"
        : null
      : isLan
        ? "Home Wi-Fi"
        : "NordVPN Meshnet";
  const summaryAttention = pairChecked && ((Boolean(err) && !nothingUsable && !relayOnly) || !isOwnerRole || testerBlocked);
  const optionsOpen = showOptions || testerBlocked;
  const showPairingQrBlock = hasAnyApkDownload || showQrWithoutApp;
  const showNoNetworkBanner = pairChecked && !hasAnyNetwork && !showCertNotice && !hasRelayOffer;
  const showLanBanner = showCertNotice || showNoNetworkBanner;
  const lanUnavailable = lanCertBlocked || !lanIp;
  const meshnetUnavailable = !hasMeshnet;
  const showFooterErr = Boolean(err) && !nothingUsable && !relayOnly && !showLanBanner;

  useEffect(() => {
    if (showQrWithoutApp && focusQrRef.current) {
      focusQrRef.current = false;
      qrBoxRef.current?.focus({ preventScroll: true });
    }
  }, [showQrWithoutApp]);

  const openBrowserSection = () => {
    const el = browserDetailsRef.current;
    if (!el) return;
    el.open = true;
    el.scrollIntoView({ behavior: "smooth", block: "start" });
    const summary = el.querySelector("summary");
    if (summary instanceof HTMLElement) summary.focus({ preventScroll: true });
    else el.focus({ preventScroll: true });
  };

  const psCmd = `Invoke-WebRequest ${caUrl} -OutFile $env:TEMP\\vs-ca.crt; Import-Certificate -FilePath $env:TEMP\\vs-ca.crt -CertStoreLocation Cert:\\CurrentUser\\Root`;

  const safeActiveQrSvg = activeQrSvg && isSafeQrSvg(activeQrSvg) ? activeQrSvg : "";
  const safeRelayQrSvg = pair?.relay?.qrSvg && isSafeQrSvg(pair.relay.qrSvg) ? pair.relay.qrSvg : "";

  const securityCodeNode = (
    <div className="pair-fp-row" data-testid="pair-security-code">
      <span className="field-label">SECURITY CODE</span>
      <code className="pair-code-accent">{fp?.short ?? "generating…"}</code>
      {fp?.full && (
        <button type="button" className="btn ghost small" onClick={() => setShowFullFp((v) => !v)}>
          {showFullFp ? "Hide full security code" : "Show full security code"}
        </button>
      )}
      {showFullFp && fp?.full && (
        <code className="small pair-fp-full">{renderGroupedFingerprint(fp.full)}</code>
      )}
    </div>
  );

  const requestHostRestart = useCallback(async () => {
    setRestarting(true);
    setRestartErr("");
    try {
      const r = await fetch("/__vibesquad/restart-host", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "urgent", reason: "pairing restart from Pair a device" }),
      });
      const data = (await r.json().catch(() => null)) as { ok?: boolean; status?: string; error?: string } | null;
      if (!r.ok) {
        setRestartErr(data?.error || `Restart request failed (HTTP ${r.status}).`);
        return;
      }
      setConfirmRestart(false);
      setRestartMsg(data?.status ? `Restart requested (${data.status}).` : "Restart requested — VibeSquad will restart shortly.");
    } catch (e) {
      setRestartErr(String((e as Error)?.message ?? e));
    } finally {
      setRestarting(false);
    }
  }, []);

  const canOfferHostRestart =
    isOwnerRole &&
    showCertNotice &&
    (lanCertAction === "restart" || lanCertAction === "restart-listener" || lanCertAction === "meshnet-new");

  useEffect(() => {
    if (!canOfferHostRestart) setConfirmRestart(false);
  }, [canOfferHostRestart]);

  const relayCardNode = pair?.relay?.link && remainingSec > 0 ? (
    <div className="preview pair-relay-card" data-testid="relay-pair-card">
      <div className="field-label">RELAY PAIRING LINK (WORKS ANYWHERE · END-TO-END ENCRYPTED)</div>
      <div className="muted small pair-relay-help">
        For the VibeSquad app on your phone — works anywhere, on or off home Wi-Fi. Same one-time code; it never reaches a server log.
      </div>
      <div className="pair-relay-row">
        <div className="pair-relay-qr-wrap">
          {safeRelayQrSvg ? (
            <div className="pair-relay-qr" dangerouslySetInnerHTML={{ __html: safeRelayQrSvg }} />
          ) : (
            <div className="pair-relay-qr pair-qr-invalid" role="alert" data-testid="relay-qr-invalid">
              <span className="muted small">QR unavailable — use the link.</span>
            </div>
          )}
          <span className="muted small" data-testid="relay-qr-caption">
            Scan with the VibeSquad app
          </span>
        </div>
        <div className="pair-relay-body">
          <span className={`pair-relay-state${pair.relay.connected ? "" : " off"}`} data-testid="relay-pair-state">
            {pair.relay.connected ? "● relay connected" : "○ relay not connected yet (link works once it is)"}
          </span>
          <span className="muted small">via {pair.relay.endpoint}</span>
          <code className="small pair-relay-link" data-testid="relay-pair-link">
            {pair.relay.link}
          </code>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button className="btn ghost small" data-testid="relay-app-copy" onClick={() => copyText("relay", pair.relay!.link)}>
              {copied === "relay" ? "✓ Copied App Link" : copied === "!relay" ? "Couldn't copy: select the link above" : "Copy App Link (phone)"}
            </button>
          </div>
          {pair.relay.browserLink && (
            <div data-testid="relay-browser-card" style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
              <span className="field-label">OPEN ON ANOTHER COMPUTER (ANY BROWSER, NO APP)</span>
              <span className="muted small">Open on another computer: paste into any browser, no app needed. Same one-time code.</span>
              <code className="small pair-relay-link" data-testid="relay-browser-link">
                {pair.relay.browserLink}
              </code>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button className="btn ok small" data-testid="relay-browser-copy" onClick={() => copyText("relay-browser", pair.relay!.browserLink!)}>
                  {copied === "relay-browser" ? "✓ Copied Computer Link" : copied === "!relay-browser" ? "Couldn't copy: select the link above" : "Copy Computer Link"}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  ) : null;

  return (
    <Modal
      title="Pair a device"
      onClose={onClose}
      wide
      className="pair-modal-dialog"
      footer={
        <>
          {showFooterErr && <span className="stat-alert small" role="alert" data-testid="pair-error">{err}</span>}
          <button ref={closeButtonRef} className="btn ghost" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      <div className="pair-modal">
        {/* When only the relay works, surface a one-line heading + the relay card first so both sit above the fold at 390px */}
        {pairChecked && !isPlaytestRole && relayOnly && showLanBanner && (
          <div className="pair-relay-only-heading small" data-testid="pair-relay-only-heading">
            <b>{lanBannerHeading}</b>
          </div>
        )}
        {pairChecked && !isPlaytestRole && relayOnly && relayCardNode}

        {/* Compact single-line summary bar showing current network & role, with Change toggle */}
        <div
          className={`preview pair-summary-bar${summaryAttention ? " is-attention" : ""}`}
          data-testid="pair-summary-bar"
        >
          <span className="pair-summary-text" data-testid="pair-summary-text">
            {networkSummaryLabel && (
              <>
                <b>{networkSummaryLabel}</b>
                <span className="muted" aria-hidden="true"> · </span>
              </>
            )}
            <span className={!isOwnerRole ? "pair-summary-role-highlight" : ""}>{roleSummaryLabel}</span>
            {testerBlocked && <span className="stat-alert small"> — pick a project</span>}
            {pairChecked && showFooterErr && <span className="stat-alert small"> — error</span>}
          </span>
          <button
            type="button"
            className="btn ghost small pair-summary-toggle"
            aria-expanded={optionsOpen}
            aria-controls="pair-options-panel"
            aria-label={optionsOpen ? "Done changing network or role" : "Change network or role"}
            data-testid="pair-options-toggle"
            onClick={() => setShowOptions((v) => !v)}
          >
            {optionsOpen ? "Done" : "Change"}
          </button>
        </div>

        {showLanBanner && (
          <div
            className={`preview pair-lan-unavailable${showCertNotice && lanBannerNeutral ? " is-info" : ""}`}
            role="status"
            data-testid="pair-lan-unavailable"
          >
            <div className="pair-lan-unavailable-row">
              <div className="pair-lan-unavailable-copy">
                <div className="field-label" data-testid="pair-lan-unavailable-heading">
                  {lanBannerHeading}
                </div>
                <div className="small" id="pair-lan-unavailable-text" data-testid="pair-lan-unavailable-text">
                  {showCertNotice ? (
                    lanCertParts.command ? (
                      lanCertParts.secondaryCommand ? (
                        <div className="pair-lan-cmd-notice">
                          <div className="pair-lan-cmd-lead" data-testid="pair-lan-command-lead">
                            <b>{lanCertParts.lead}</b>
                          </div>
                          <div className="pair-lan-cmd-detail">Run this command in a terminal to see why:</div>
                          <div className="pair-lan-cmd-row">
                            <code className="pair-lan-cmd" data-testid="pair-lan-command">{lanCertParts.command}</code>
                            <button
                              type="button"
                              className="btn ghost small"
                              data-testid="pair-lan-command-copy"
                              onClick={() => copyText("tls-show", lanCertParts.command!)}
                            >
                              {copied === "tls-show" ? "Copied" : copied === "!tls-show" ? "Couldn't copy" : "Copy"}
                            </button>
                          </div>
                          <div className="pair-lan-cmd-detail">Replaces the certificate (phones pair again):</div>
                          <div className="pair-lan-cmd-row">
                            <code className="pair-lan-cmd" data-testid="pair-lan-command-secondary">{lanCertParts.secondaryCommand}</code>
                            <button
                              type="button"
                              className="btn ghost small"
                              data-testid="pair-lan-command-secondary-copy"
                              onClick={() => copyText("tls-renew", lanCertParts.secondaryCommand!)}
                            >
                              {copied === "tls-renew" ? "Copied" : copied === "!tls-renew" ? "Couldn't copy" : "Copy"}
                            </button>
                          </div>
                          {lanCertParts.alt && <div className="pair-lan-cmd-detail">{lanCertParts.alt}</div>}
                        </div>
                      ) : lanCertParts.commandLabel ? (
                        <div className="pair-lan-cmd-notice">
                          <div className="pair-lan-cmd-lead" data-testid="pair-lan-command-lead">
                            <b>{lanCertParts.lead}</b>
                          </div>
                          <div className="pair-lan-cmd-detail">
                            {[lanCertParts.detail, lanCertParts.alt].filter(Boolean).join(" ")}
                          </div>
                          <div className="pair-lan-cmd-detail">
                            <b>{lanCertParts.commandLabel}</b> {lanCertParts.commandLead}
                          </div>
                          <div className="pair-lan-cmd-row">
                            <code className="pair-lan-cmd" data-testid="pair-lan-command">{lanCertParts.command}</code>
                            <button
                              type="button"
                              className="btn ghost small"
                              data-testid="pair-lan-command-copy"
                              onClick={() => copyText("tls-renew", lanCertParts.command!)}
                            >
                              {copied === "tls-renew" ? "Copied" : copied === "!tls-renew" ? "Couldn't copy" : "Copy"}
                            </button>
                          </div>
                          {(lanCertParts.rePairNote || lanCertParts.backupNote) && (
                            <div className="pair-lan-cmd-detail">
                              {[lanCertParts.rePairNote, lanCertParts.backupNote].filter(Boolean).join(" ")}
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="pair-lan-cmd-notice">
                          <div className="pair-lan-cmd-lead" data-testid="pair-lan-command-lead">
                            <b>{lanCertParts.lead}</b>
                          </div>
                          <div className="pair-lan-cmd-row">
                            <code className="pair-lan-cmd" data-testid="pair-lan-command">{lanCertParts.command}</code>
                            <button
                              type="button"
                              className="btn ghost small"
                              data-testid="pair-lan-command-copy"
                              onClick={() => copyText("tls-renew", lanCertParts.command!)}
                            >
                              {copied === "tls-renew" ? "Copied" : copied === "!tls-renew" ? "Couldn't copy" : "Copy"}
                            </button>
                          </div>
                          <div className="pair-lan-cmd-detail">
                            {[lanCertParts.detail, lanCertParts.rePairNote, lanCertParts.alt, lanCertParts.backupNote].filter(Boolean).join(" ")}
                          </div>
                        </div>
                      )
                    ) : (
                      lanCertMessage
                    )
                  ) : (
                    "No LAN or Meshnet address detected. Connect to Wi-Fi or NordVPN Meshnet, then try again."
                  )}
                </div>
              </div>
              {canOfferHostRestart && (
                <div className="pair-restart-action" data-testid="pair-restart-action">
                  {confirmRestart ? (
                    <div className="pair-restart-confirm" data-testid="pair-restart-confirm">
                      <span className="small">
                        Restart VibeSquad on this PC now?
                        {(lanCertCaMismatch || lanCertAction === "restart" || lanCertAction === "meshnet-new")
                          ? " Paired phones will need to pair again after the restart."
                          : ""}
                      </span>
                      <button
                        type="button"
                        className="btn warn small"
                        data-testid="pair-restart-confirm-btn"
                        disabled={restarting}
                        onClick={() => void requestHostRestart()}
                      >
                        {restarting ? "Restarting…" : "Confirm restart"}
                      </button>
                      <button
                        type="button"
                        className="btn ghost small"
                        data-testid="pair-restart-cancel-btn"
                        disabled={restarting}
                        onClick={() => setConfirmRestart(false)}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="btn ok small"
                        data-testid="pair-restart-btn"
                        disabled={restarting || Boolean(restartMsg)}
                        onClick={() => {
                          setRestartErr("");
                          setConfirmRestart(true);
                        }}
                      >
                        Restart VibeSquad
                      </button>
                      {restartMsg && <span className="muted small" data-testid="pair-restart-status">{restartMsg}</span>}
                    </div>
                  )}
                  {restartErr && <span className="stat-alert small" role="alert" data-testid="pair-restart-error">{restartErr}</span>}
                </div>
              )}
              {!hasAnyNetwork && (
                <button
                  type="button"
                  className="btn ok small pair-lan-unavailable-retry"
                  data-testid="pair-lan-unavailable-retry"
                  disabled={busy}
                  onClick={() => {
                    void loadDevices();
                    if (!testerBlocked) mintCurrent();
                  }}
                >
                  {busy ? "Checking…" : lanCertRetryLabel(showCertNotice ? lanCertAction : null)}
                </button>
              )}
            </div>
          </div>
        )}

        {optionsOpen && (
          <div className="pair-options-panel" id="pair-options-panel" data-testid="pair-options-panel">
            {/* Network Mode Switcher: Home Wi-Fi vs NordVPN Meshnet */}
            <div className="preview pair-option-box" data-testid="pair-network-mode-bar">
              <div>
                <div className="field-label">HOW TO CONNECT (same 6-digit code works either way)</div>
                {!lanCertBlocked && (
                  <div className="muted small" style={{ marginTop: 2 }}>
                    Use <b>Home Wi-Fi</b> on the same Wi-Fi/Ethernet{lanIp ? ` (${lanIp}:${port})` : ""}, or <b>NordVPN Meshnet</b> when away{hasMeshnet ? ` (${host}:${port})` : ""}.
                  </div>
                )}
              </div>
              <div className="seg pair-option-seg">
                <button
                  type="button"
                  className={isLan ? "on" : lanUnavailable ? "is-unavailable" : ""}
                  disabled={lanUnavailable}
                  aria-disabled={lanUnavailable || undefined}
                  aria-describedby={lanUnavailable && showCertNotice ? "pair-lan-unavailable-text" : undefined}
                  onClick={() => {
                    if (!lanUnavailable) pickNetworkMode("lan");
                  }}
                  data-testid="mode-home-lan"
                >
                  Home Wi-Fi ({lanCertBlocked ? "unavailable" : lanIp ? `${lanIp}:${port}` : "unavailable"})
                </button>
                <button
                  type="button"
                  className={!isLan && hasMeshnet ? "on" : meshnetUnavailable ? "is-unavailable" : ""}
                  disabled={meshnetUnavailable}
                  aria-disabled={meshnetUnavailable || undefined}
                  aria-describedby={meshnetUnavailable && showCertNotice ? "pair-lan-unavailable-text" : undefined}
                  onClick={() => {
                    if (!meshnetUnavailable) pickNetworkMode("meshnet");
                  }}
                  data-testid="mode-meshnet"
                >
                  NordVPN Meshnet ({hasMeshnet ? `${host}:${port}` : "unavailable"})
                </button>
              </div>
              {!isLan && hasMeshnet && (
                <div className="seg pair-option-seg" data-testid="pair-meshnet-addr-mode">
                  <button type="button" className={!effectiveIpMode ? "on" : ""} onClick={() => setUseIpMode(false)}>
                    Meshnet Host
                  </button>
                  <button type="button" className={effectiveIpMode ? "on" : ""} onClick={() => setUseIpMode(true)}>
                    Meshnet IP
                  </button>
                </div>
              )}
            </div>

            <div className="preview pair-option-box" data-testid="pair-role-select">
              <div className="field-label">DEVICE ACCESS ROLE</div>
              <div className="muted small" style={{ marginTop: 2 }}>Choose what this device can open.</div>
              <div className="seg pair-option-seg" style={{ marginTop: 4 }}>
                <button type="button" className={isOwnerRole ? "on" : ""} data-testid="pair-role-owner" onClick={() => changeRole("owner")}>
                  {OWNER_ROLE_LABEL}
                </button>
                <button type="button" className={isPlaytestRole ? "on" : ""} data-testid="pair-role-playtest" onClick={() => changeRole("owner-playtest")}>
                  {PLAYTEST_ROLE_LABEL}
                </button>
                <button type="button" className={isTesterRole ? "on" : ""} data-testid="pair-role-tester" onClick={() => changeRole("bug-tester")}>
                  {TESTER_ROLE_LABEL}
                </button>
              </div>
              {role === "bug-tester" && (
                <div style={{ marginTop: 6 }} data-testid="pair-tester-squads">
                  <div className="muted small">Projects this tester can report bugs for:</div>
                  <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 4 }}>
                    {squads.map((t) => (
                      <label key={t.id} className="small" style={{ display: "flex", gap: 4, alignItems: "center" }}>
                        <input type="checkbox" data-testid={`pair-tester-squad-${t.id}`} checked={testerTeams.includes(t.id)} onChange={() => toggleSquad(t.id)} />
                        {t.name || t.id}
                      </label>
                    ))}
                    {squads.length === 0 && <span className="muted small">No projects found.</span>}
                  </div>
                  {testerBlocked && <div className="stat-alert small">Pick at least one project to create a tester invite.</div>}
                </div>
              )}
            </div>
          </div>
        )}

        {!pairChecked && (
          <div className="preview" role="status" data-testid="pair-checking">
            <span className="muted small">Checking available connections…</span>
          </div>
        )}

        {pairChecked && isPlaytestRole && (
          <div
            className="preview"
            style={{ marginBottom: 0, border: "1px solid var(--cyan)" }}
            data-testid="playtest-panel"
          >
            <div className="field-label" style={{ color: "var(--cyan-t)" }}>🎮 GODOT PLAYTEST DOCK</div>

            <div className="field-label" style={{ marginTop: 10 }}>SERVER URL</div>
            {playtestServerUrl ? (
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 2 }}>
                <code style={{ color: "var(--cyan-t)", fontWeight: 700, wordBreak: "break-all" }} data-testid="playtest-server-url">
                  {playtestServerUrl}
                </code>
                <button type="button" className="btn ok small" onClick={() => copyText("playtest-url", playtestServerUrl)}>
                  {copied === "playtest-url" ? "✓ Copied" : "Copy URL"}
                </button>
              </div>
            ) : (
              <div className="muted small" style={{ marginTop: 2 }}>
                {lanCertBlocked ? lanCertMessage : "No LAN or Meshnet address detected."}
              </div>
            )}

            <div className="field-label" style={{ marginTop: 10 }}>SECURITY CODE</div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 2 }}>
              <code style={{ color: "var(--cyan-t)", fontWeight: 700 }} data-testid="playtest-fingerprint">
                {fp?.short ?? "generating…"}
              </code>
              {fp?.full && (
                <button type="button" className="btn ghost small" onClick={() => setShowFullFp((v) => !v)}>
                  {showFullFp ? "Hide full security code" : "Show full security code"}
                </button>
              )}
            </div>
            {showFullFp && fp?.full && (
              <div className="pair-fp-full-wrap">
                <code className="small pair-fp-full">{renderGroupedFingerprint(fp.full)}</code>
              </div>
            )}

            <div className="field-label" style={{ marginTop: 10 }}>6-DIGIT CODE</div>
            {pair && remainingSec > 0 ? (
              <>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    flexWrap: "wrap",
                    marginTop: 2,
                    padding: "8px 12px",
                    background: "var(--well)",
                    border: "1px solid var(--cyan)",
                  }}
                >
                  <code
                    style={{ fontSize: 24, fontWeight: 700, letterSpacing: 6, color: "var(--cyan-t)" }}
                    data-testid="pairing-code-display"
                  >
                    {pair.code}
                  </code>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button type="button" className="btn ok small" onClick={() => copyText("code", pair.code)}>
                      {copied === "code" ? "✓ Copied Code" : "Copy Code"}
                    </button>
                    <button type="button" className="btn ghost small" disabled={busy} onClick={mintCurrent}>
                      {busy ? "…" : "↻ New Code"}
                    </button>
                  </div>
                </div>
                <div className="small" style={{ marginTop: 4 }}>
                  Expires in{" "}
                  <b style={{ color: remainingSec < 60 ? "var(--pink-t)" : "var(--cyan-t)" }}>
                    {mins}:{String(secs).padStart(2, "0")}
                  </b>
                </div>
              </>
            ) : (
              <div className="muted small" style={{ marginTop: 2, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <span>{busy ? "Generating 6-digit pairing code…" : "Pairing code expired."}</span>
                <button type="button" className="btn ok small" disabled={busy} onClick={mintCurrent}>
                  {busy ? "…" : "↻ New Code"}
                </button>
              </div>
            )}

            <div className="field-label" style={{ marginTop: 10 }}>STEPS</div>
            <ol className="muted small" style={{ margin: "4px 0 0 18px", padding: 0 }}>
              <li>In Godot, press F4 to open the VS dock and paste the URL.</li>
              <li>Confirm the fingerprint matches.</li>
              <li>Type the 6-digit code.</li>
            </ol>
          </div>
        )}

        {pairChecked && !isPlaytestRole && (
        <div className="pair-phone-stack">
          {!nothingUsable && !relayOnly && (
          <div className="preview pair-phone-card" data-testid="pair-phone-card">
            <div className="muted small pair-phone-lead" data-testid="pair-no-cert-note">
              The VibeSquad app needs no security certificate — it checks automatically when you scan.
            </div>

            <ol className="pair-phone-steps" data-testid="pair-phone-steps">
              <li className="pair-phone-step" data-testid="pair-step-install">
                <div className="pair-phone-step-title">Install the app</div>
                {ghRelease && (
                  <div className="pair-phone-step-box pair-github-release" data-testid="android-github-release">
                    <div className="pair-github-row">
                      <div className="pair-download-qr-wrap">
                        <div className="pair-qr-label pair-qr-label-download" data-testid="android-github-qr-label">
                          Scan with your phone camera to get the app
                        </div>
                        <div
                          className="pair-download-qr"
                          data-testid="android-github-qr"
                          dangerouslySetInnerHTML={{ __html: ghRelease.qrSvg }}
                        />
                      </div>
                      <div className="pair-github-body">
                        <div className="pair-phone-apk-actions">
                          <a
                            className="btn ok small"
                            data-testid="download-android-github"
                            href={ghRelease.url}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            ⬇ Download VibeSquad.apk (v{ghRelease.version})
                          </a>
                          <button type="button" className="btn ghost small" onClick={() => copyText("gh-apk", ghRelease.url)}>
                            {copied === "gh-apk" ? "✓ Copied Download URL" : "Copy Download URL"}
                          </button>
                        </div>
                        <AllowFromSourceList />
                        <ArtifactSha
                          label="Release APK"
                          sha={{ full: ghRelease.sha256, short: ghRelease.sha256.slice(0, 16) }}
                          testId="android-github-sha256"
                        />
                      </div>
                    </div>
                  </div>
                )}

                {(() => {
                  const localApkNode = hasLocalApk ? (
                    <div className="pair-phone-step-box" data-testid="android-apk-card">
                      <div className="pair-phone-apk-row">
                        <div className="pair-phone-apk-copy">
                          <div className="pair-phone-apk-actions">
                            <a
                              className="btn ok small"
                              data-testid="download-android-apk"
                              href={apkUrl}
                              download="VibeSquad.apk"
                            >
                              ⬇ Download VibeSquad.apk (Android)
                            </a>
                            <button type="button" className="btn ghost small" onClick={() => copyText("apk", apkUrl)}>
                              {copied === "apk" ? "✓ Copied APK URL" : "Copy APK URL"}
                            </button>
                          </div>
                          <div className="muted small pair-phone-browser-note">
                            Downloads over your local network without needing a browser certificate — verify the APK file fingerprint below.
                          </div>
                          <AllowFromSourceList />
                          <ArtifactSha label="APK" sha={apkSha} testId="android-apk-sha256" />
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="pair-phone-step-box pair-no-app-box" data-testid="android-apk-missing">
                      <span className="small">The phone app isn&apos;t published yet. Use a browser for now.</span>
                      {isOwnerRole && (
                        <button
                          type="button"
                          className="btn ok small"
                          data-testid="pair-no-app-browser-btn"
                          onClick={openBrowserSection}
                        >
                          Use a browser instead
                        </button>
                      )}
                    </div>
                  );

                  if (ghRelease) {
                    if (!hasLocalApk) return null;
                    return (
                      <details className="pair-local-apk-details" data-testid="android-local-fallback">
                        <summary className="pair-local-apk-summary" data-testid="android-local-fallback-toggle">
                          Use the copy on this computer instead
                        </summary>
                        <div className="pair-local-apk-body">{localApkNode}</div>
                      </details>
                    );
                  }
                  if (hasLocalApk) {
                    return (
                      <>
                        <div className="muted small pair-github-fallback-note" data-testid="android-github-unavailable">
                          No public GitHub app release for this version yet — using the copy on this computer.
                        </div>
                        {localApkNode}
                      </>
                    );
                  }
                  return localApkNode;
                })()}
              </li>

              <li className="pair-phone-step" data-testid="pair-step-scan">
                <div className="pair-phone-step-title">Scan the code in the app</div>

                {!showPairingQrBlock ? (
                  <div className="pair-have-app-row">
                    <button
                      type="button"
                      className="btn ghost small"
                      data-testid="pair-have-app-btn"
                      onClick={() => {
                        focusQrRef.current = true;
                        setShowQrWithoutApp(true);
                      }}
                    >
                      I already have the app
                    </button>
                  </div>
                ) : (
                  <div className="pair-phone-step-box" data-testid="pair-qr-box" ref={qrBoxRef} tabIndex={-1}>
                    <div className="pair-qr-label pair-qr-label-pair" data-testid="pair-qr-label">
                      Scan inside the VibeSquad app
                    </div>

                    {pair && remainingSec > 0 && activePairUrl ? (
                      <div className="pair-phone-qr-row">
                        {safeActiveQrSvg ? (
                          <div
                            className="pair-phone-qr"
                            dangerouslySetInnerHTML={{ __html: safeActiveQrSvg }}
                          />
                        ) : (
                          <div className="pair-phone-qr pair-qr-invalid" role="alert" data-testid="pair-qr-invalid">
                            <span className="muted small">QR unavailable — use the pairing link.</span>
                          </div>
                        )}
                        <div className="pair-phone-qr-meta">
                          <div className="small">
                            Expires in{" "}
                            <b style={{ color: remainingSec < 60 ? "var(--pink-t)" : "var(--cyan-t)" }}>
                              {mins}:{String(secs).padStart(2, "0")}
                            </b>
                          </div>
                          <div className="pair-phone-apk-actions">
                            <button type="button" className="btn ok small" onClick={() => copyText("pair", activePairUrl)}>
                              {copied === "pair" ? "✓ Copied Link" : "Copy Pairing Link"}
                            </button>
                            <button type="button" className="btn ghost small" disabled={busy || testerBlocked} onClick={mintCurrent}>
                              {busy ? "Generating…" : "↻ New QR Code"}
                            </button>
                            <a
                              href={activePairUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="small pair-direct-link"
                              data-testid="active-pair-url"
                            >
                              Open pairing link
                            </a>
                          </div>
                          {securityCodeNode}
                        </div>
                      </div>
                    ) : (
                      <div className="pair-qr-expired-col">
                        <div className="pair-qr-expired-row">
                          <span className="muted small" data-testid="pair-qr-status">
                            {busy
                              ? "Generating QR code…"
                              : isTesterRole && !pair
                                ? "Pick at least one project, then create a tester invite."
                                : pair && remainingSec > 0 && !activePairUrl
                                  ? lanCertBlocked
                                    ? lanCertMessage
                                    : "No LAN or Meshnet address available for pairing."
                                  : "QR code expired"}
                          </span>
                          <button type="button" className="btn ok small" data-testid={isTesterRole && !pair ? "pair-generate" : undefined} disabled={busy || testerBlocked} onClick={mintCurrent}>
                            {isTesterRole && !pair ? "Create tester invite" : "↻ New QR Code"}
                          </button>
                        </div>
                        {securityCodeNode}
                      </div>
                    )}
                  </div>
                )}
              </li>

              <li className="pair-phone-step" data-testid="pair-step-pair">
                <div className="pair-phone-step-title">Tap Pair</div>
                <div className="muted small">Tap Pair on your phone to finish connecting.</div>
              </li>
            </ol>

            {!showPairingQrBlock && securityCodeNode}
          </div>
          )}

          {!relayOnly && relayCardNode && (
            <details className="preview pair-browser-details pair-relay-details" data-testid="relay-pair-details">
              <summary className="pair-browser-summary" data-testid="relay-pair-toggle">
                Not on home Wi-Fi? Use relay
              </summary>
              <div className="pair-relay-details-body">{relayCardNode}</div>
            </details>
          )}

          {isOwnerRole && !nothingUsable && !relayOnly && (
            <details className="preview pair-browser-details" data-testid="pair-browser-details" ref={browserDetailsRef}>
              <summary className="pair-browser-summary" data-testid="pair-browser-toggle">
                Use a browser instead
              </summary>
              <div className="pair-browser-body" data-testid="pair-browser-body">
                <div className="field-label">BROWSER OR iPHONE — TRUST THIS COMPUTER FIRST (ONE-TIME)</div>
                <div className="muted small" style={{ margin: "4px 0 8px" }}>
                  {lanCertBlocked ? (
                    hasAnyNetwork ? (
                      <>On Meshnet, download the security certificate first so your browser trusts VibeSquad. Home Wi-Fi is unavailable right now.</>
                    ) : (
                      <>Home Wi-Fi is unavailable right now, and no Meshnet address is set up.</>
                    )
                  ) : (
                    <>On {isLan ? "Home Wi-Fi" : "Meshnet"}, download the security certificate first so your browser trusts VibeSquad. App installers always download securely. If you installed an older certificate before Home Wi-Fi mode, install it again once.</>
                  )}
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 8 }}>
                  <a className="btn ok small" href="/ca.crt" download="vibesquad-ca.crt">
                    ⬇ Download security certificate
                  </a>
                  {caUrl && (
                    <>
                      <a className="btn ghost small" href={caUrl} target="_blank" rel="noreferrer" data-testid="ca-http-link">
                        {caUrl}
                      </a>
                      <button type="button" className="btn ghost small" onClick={() => copyText("ca", caUrl)}>
                        {copied === "ca" ? "✓ Copied" : "Copy URL"}
                      </button>
                    </>
                  )}
                </div>
                <div className="muted small" style={{ marginBottom: 8 }}>
                  Verify the certificate matches the security code above (<code>{fp?.short ?? "generating…"}</code>).
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <button type="button" className="btn ghost small" onClick={() => setShowWinHelp((v) => !v)}>
                    {showWinHelp ? "▾" : "▸"} Windows browser install steps (not needed for Desktop App)
                  </button>
                  {showWinHelp && (
                    <div style={{ padding: "6px 8px", background: "var(--navy)", border: "1px solid var(--line)" }}>
                      <div className="muted small">PowerShell (CurrentUser Root store, no admin prompt needed):</div>
                      <pre style={{ margin: "4px 0", whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: 11, color: "var(--cyan-t)" }}>
                        {psCmd}
                      </pre>
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        <button type="button" className="btn ghost small" onClick={() => copyText("ps", psCmd)}>
                          {copied === "ps" ? "✓ Copied PowerShell" : "Copy PowerShell"}
                        </button>
                        <span className="muted small">
                          or <code>certutil -user -addstore Root vibesquad-ca.crt</code>
                        </span>
                      </div>
                    </div>
                  )}

                  <button type="button" className="btn ghost small" onClick={() => setShowAndroidHelp((v) => !v)}>
                    {showAndroidHelp ? "▾" : "▸"} Android / iPhone install steps ({isLan ? "Home Wi-Fi" : "Meshnet"})
                  </button>
                  {showAndroidHelp && (
                    <div className="muted small" style={{ padding: "6px 8px", background: "var(--navy)", border: "1px solid var(--line)" }}>
                      1. On your phone connected to {isLan ? "Home Wi-Fi" : "NordVPN Meshnet"}, open <code>{caUrl}</code> in Chrome/Safari to download <code>vibesquad-ca.crt</code>.<br />
                      2. <b>Android:</b> Settings → Security → Encryption &amp; credentials → Install a certificate → CA certificate (Tap &ldquo;Install anyway&rdquo;).<br />
                      3. Verify the SHA-256 fingerprint starts with <code>{fp?.short ?? ""}</code>, then scan the pairing QR code above!
                    </div>
                  )}
                </div>
              </div>
            </details>
          )}
        </div>
        )}

        {pairChecked && isOwnerRole && (
        <details className="preview pair-browser-details pair-desktop-details" data-testid="desktop-pair-hero">
          <summary className="pair-browser-summary pair-desktop-summary" data-testid="desktop-pair-toggle">
            <span>Windows Desktop App</span>
            <span className="badge" data-testid="desktop-pair-badge">
              {lanCertBlocked && hasAnyNetwork
                ? "Meshnet only right now"
                : !hasAnyNetwork
                  ? "Unavailable right now"
                  : "Found automatically on your network"}
            </span>
          </summary>
          <div className="pair-browser-body" data-testid="desktop-pair-body">
            <div className="muted small" style={{ marginBottom: 10 }}>
              {lanCertBlocked
                ? hasAnyNetwork
                  ? "Install the app, open it, and enter this 6-digit code over Meshnet (Home Wi-Fi is unavailable right now)."
                  : "Home Wi-Fi is unavailable right now, and no Meshnet address is set up."
                : !hasAnyNetwork
                  ? "No covered Home Wi-Fi or Meshnet address is available right now."
                  : "Install the app, open it, and enter this 6-digit code — auto-discovers Home Wi-Fi first, then falls back to Meshnet."}
            </div>
            <div className="na-grid" style={{ alignItems: "stretch" }}>
              <div className="pair-desktop-card">
                <div>
                  <div className="field-label">DOWNLOAD INSTALLER</div>
                  <div className="muted small" style={{ marginTop: 4 }}>
                    {lanCertBlocked
                      ? hasAnyNetwork
                        ? "Single installer file with the security certificate built in (Meshnet; Home Wi-Fi is unavailable right now), tray icon, and notifications."
                        : "Single installer file with the security certificate built in, tray icon, and notifications. Download links are unavailable until a covered network address is active."
                      : !hasAnyNetwork
                        ? "Single installer file with the security certificate built in, tray icon, and notifications. Download links are unavailable until a covered network address is active."
                        : "Single installer file with the security certificate built in (Home Wi-Fi + Meshnet), tray icon, and notifications."}
                  </div>
                </div>
                {setupUrl ? (
                  <div className="pair-phone-apk-actions">
                    <a
                      className="btn ok"
                      href={setupUrl}
                      download="VibeSquad-setup.exe"
                      data-testid="download-desktop-app"
                    >
                      ⬇ Download VibeSquad Desktop App (Windows)
                    </a>
                    <button type="button" className="btn ghost small" onClick={() => copyText("setup", setupUrl)}>
                      {copied === "setup" ? "✓ Copied URL" : "Copy Installer URL"}
                    </button>
                  </div>
                ) : (
                  <div className="muted small" data-testid="desktop-installer-unavailable">
                    Installer download isn&apos;t available right now without a covered network address.
                  </div>
                )}
                <ArtifactSha label="Installer" sha={installerSha} testId="desktop-installer-sha256" />
              </div>

              <div className="pair-desktop-card">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <span className="field-label">ENTER 6-DIGIT PAIRING CODE</span>
                  {pair && remainingSec > 0 && (
                    <span className="small">
                      Expires in{" "}
                      <b style={{ color: remainingSec < 60 ? "var(--pink-t)" : "var(--cyan-t)" }}>
                        {mins}:{String(secs).padStart(2, "0")}
                      </b>
                    </span>
                  )}
                </div>
                {pair && remainingSec > 0 ? (
                  <>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 12,
                        padding: "8px 12px",
                        background: "var(--well)",
                        border: "1px solid var(--cyan)",
                      }}
                    >
                      <code
                        style={{
                          fontSize: 24,
                          fontWeight: 700,
                          letterSpacing: 6,
                          color: "var(--cyan-t)",
                        }}
                        data-testid="pairing-code-display"
                      >
                        {pair.code}
                      </code>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button type="button" className="btn ok small" onClick={() => copyText("code", pair.code)}>
                          {copied === "code" ? "✓ Copied Code" : "Copy Code"}
                        </button>
                        <button type="button" className="btn ghost small" disabled={busy || testerBlocked} onClick={mintCurrent}>
                          {busy ? "…" : "↻ New Code"}
                        </button>
                      </div>
                    </div>
                    <div className="muted small">
                      {lanCertBlocked ? (
                        hasAnyNetwork ? (
                          <>Server address in app: <code>{host}:{port}</code> (Meshnet — Home Wi-Fi is unavailable right now)</>
                        ) : (
                          <>No usable server address right now (Home Wi-Fi is unavailable, and no Meshnet address is set up).</>
                        )
                      ) : !hasAnyNetwork ? (
                        <>No usable server address right now (no covered Home Wi-Fi or Meshnet address is active).</>
                      ) : (
                        <>Server address in app: <code>{lanIp}:{port}</code> (Home Wi-Fi) or <code>{host}:{port}</code> (Meshnet)</>
                      )}
                    </div>
                  </>
                ) : (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                    <span className="muted small">
                      {busy
                        ? "Generating 6-digit pairing code…"
                        : !hasAnyNetwork
                          ? "Pairing isn't available right now without a covered network address."
                          : "Pairing code expired."}
                    </span>
                    <button type="button" className="btn ok small" data-testid="pair-generate" disabled={busy || testerBlocked || !hasAnyNetwork} onClick={mintCurrent}>
                      ↻ New Code
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div className="pair-server-addresses-row" data-testid="pair-server-addresses">
              <div className="field-label">SERVER ADDRESSES</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center", marginTop: 4 }}>
                {lanCertBlocked ? (
                  <>
                    {(host || ip) && (
                      <>
                        <code>{host}:{port}</code>
                        {ip && ip !== host && (
                          <>
                            <span className="muted">or</span>
                            <code>{ip}:{port}</code>
                          </>
                        )}
                        <span className="muted">(Meshnet)</span>
                        <span className="muted">·</span>
                      </>
                    )}
                    <span className="muted small" data-testid="pair-server-lan-unavailable">
                      Home Wi-Fi ({rawLanIp}:{port}) — unavailable (certificate doesn&apos;t cover it)
                    </span>
                  </>
                ) : (
                  <>
                    {lanIp && (
                      <>
                        <code>{lanIp}:{port}</code>
                        <span className="muted">(Home Wi-Fi)</span>
                      </>
                    )}
                    {(host || ip) && (
                      <>
                        {lanIp && <span className="muted">·</span>}
                        <code>{host}:{port}</code>
                        {ip && ip !== host && (
                          <>
                            <span className="muted">or</span>
                            <code>{ip}:{port}</code>
                          </>
                        )}
                        <span className="muted">(Meshnet)</span>
                      </>
                    )}
                    {!lanIp && !host && !ip && <span className="muted small">No LAN or Meshnet address detected.</span>}
                  </>
                )}
              </div>
              <div className="muted small" style={{ marginTop: 4 }}>
                {lanCertBlocked
                  ? hasAnyNetwork
                    ? "Use the Meshnet address above in the Desktop App's Server Address field along with the 6-digit code."
                    : "Phone and Desktop pairing aren't available right now without a covered network address."
                  : !hasAnyNetwork
                    ? "Phone and Desktop pairing aren't available right now without a covered network address."
                    : "Type either address into the Desktop App's Server Address field along with the 6-digit code above."}
              </div>
            </div>
          </div>
        </details>
        )}

        {pair?.requiresApproval && (
          <div className="preview pair-pending" data-testid="pair-pending">
            <span className="field-label">WAITING FOR YOUR APPROVAL ({pending.length})</span>
            <div className="muted small">
              This browser is a paired device, so a device that opens this code waits until you approve it here (60 s).
            </div>
            {pending.map((p) => (
              <div key={p.pendingId} className="pair-pending-item" data-testid="pair-pending-item">
                <b>{p.name}</b>
                {formatDeviceRoleBadge(p) && <span className="badge" data-testid="pair-role-badge">{formatDeviceRoleBadge(p)}</span>}
                <span className="muted small">
                  from {p.ip} · {Math.ceil(p.expiresInMs / 1000)} s left
                </span>
                <button className="btn small" data-testid="pair-pending-approve" onClick={() => void decidePending(p.pendingId, true)}>
                  Approve
                </button>
                <button className="btn ghost small" data-testid="pair-pending-deny" onClick={() => void decidePending(p.pendingId, false)}>
                  Deny
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="preview" style={{ marginBottom: 0 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <span className="field-label">PAIRED DEVICES ({devices.length})</span>
            <button className="btn ghost small" onClick={loadDevices}>
              ↻ Refresh
            </button>
          </div>
          {revokeErr && (
            <div className="team-save-error small" role="alert" data-testid="pair-revoke-error">
              {revokeErr}
            </div>
          )}
          {devices.length === 0 ? (
            <div className="muted small" style={{ marginTop: 6 }}>
              No paired devices yet. Enter the 6-digit code in the Desktop App or scan the QR code on your phone.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
              {devices.map((d) => {
                const asking = confirmRevokeId === d.id;
                const removing = revokingId === d.id;
                return (
                  <div
                    key={d.id}
                    data-testid={`pair-device-row-${d.id}`}
                    style={{
                      padding: "5px 8px",
                      background: "var(--navy)",
                      border: "1px solid var(--line)",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px 10px" }}>
                      <b style={{ color: d.current ? "var(--cyan-t)" : "var(--text)" }}>{d.name}</b>
                      {d.current && <span className="badge">THIS DEVICE</span>}
                      {formatDeviceRoleBadge(d) && <span className="badge" data-testid="pair-role-badge">{formatDeviceRoleBadge(d)}</span>}
                      <span className="muted small" style={{ marginLeft: "auto" }}>
                        last seen <Ago iso={d.lastSeenAt} /> ago
                      </span>
                      <button
                        type="button"
                        className="btn warn small"
                        data-testid={`pair-revoke-btn-${d.id}`}
                        disabled={removing}
                        ref={(el) => {
                          if (el) revokeTriggersRef.current.set(d.id, el);
                          else revokeTriggersRef.current.delete(d.id);
                        }}
                        onClick={() => {
                          setRevokeErr("");
                          setConfirmRevokeId(asking ? null : d.id);
                        }}
                      >
                        Remove
                      </button>
                    </div>
                    {asking && (
                      <div
                        className={`pair-revoke-confirm small${d.current ? " current" : ""}`}
                        role="alertdialog"
                        aria-label={`Remove ${d.name}?`}
                        data-testid="pair-revoke-confirm"
                        data-page-question=""
                        data-owns-escape=""
                      >
                        <span>
                          <b>Remove &ldquo;{d.name}&rdquo;?</b>{" "}
                          {d.current
                            ? "This is the device you are using right now. Removing it signs you out immediately, and you will need a new pairing code from the host computer to get back in."
                            : "It will be signed out right away and will need a new pairing code to connect again."}
                        </span>
                        <button
                          type="button"
                          className="btn warn small"
                          data-testid="pair-revoke-confirm-yes"
                          disabled={removing}
                          onClick={() => void revoke(d)}
                        >
                          {removing ? "Removing…" : d.current ? "Remove this device" : "Remove device"}
                        </button>
                        <button
                          type="button"
                          ref={revokeCancelRef}
                          className="btn ghost small"
                          data-testid="pair-revoke-confirm-cancel"
                          disabled={removing}
                          onClick={() => closeRevokeConfirm(d.id)}
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
