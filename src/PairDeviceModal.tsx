import { useCallback, useEffect, useRef, useState } from "react";
import { Modal } from "./TeamActions";
import { Ago } from "./ui";
import type { DeviceRole } from "./phonePairLogic";

// E6c: same rules as defaultTesterTeams / formatDeviceRoleBadge / pairStartInit in phonePairLogic.ts (which PhonePairSheet imports).
// Kept inline because test/pair-modal-apk.test.mjs transpiles this file alone and only stubs ./TeamActions and ./ui.
const OWNER_ROLE_LABEL = "Owner (full access)";
const PLAYTEST_ROLE_LABEL = "Playtest (Godot addon)";
const TESTER_ROLE_LABEL = "Alpha Tester (Log Bug + Bug Desk chat only)";
const defaultTesterTeams = (teams: Array<{ id: string }>): string[] =>
  teams.some((t) => t.id === "efi") ? ["efi"] : teams.length ? [teams[0].id] : [];
const formatDeviceRoleBadge = (d: { role?: string; allowedTeams?: string[] | null }): string | null =>
  d.role === "owner-playtest" ? "PLAYTEST" : d.role === "bug-tester" ? (d.allowedTeams?.length ? `TESTER · ${d.allowedTeams.join(", ")}` : "TESTER") : null;
const pairStartInit = (role: DeviceRole, allowedTeams: string[]): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(role === "bug-tester" ? { role, allowedTeams } : role === "owner-playtest" ? { role, allowedTeams: null } : { role: "owner" }),
});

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
  pairUrl: string;
  pairIpUrl: string;
  lanIp?: string | null;
  lanHttpsUrl?: string | null;
  lanCaUrl?: string | null;
  lanDesktopInstallerUrl?: string | null;
  lanPairUrl?: string | null;
  lanQrSvg?: string | null;
  lanAndroidApkUrl?: string | null;
  androidApkHttpUrl?: string | null;
  androidApkAvailable?: boolean;
  caHttpUrl: string;
  desktopSetupHttpUrl?: string;
  caFingerprint: Fingerprint;
  /** idea-384: SHA-256 of the file each download link serves (null until hashed / not built). */
  desktopInstallerSha256?: Fingerprint | null;
  androidApkSha256?: Fingerprint | null;
  meshnetHost: string;
  meshnetIp: string;
  expiresAt: number;
  qrSvg: string;
  qrSvgIp: string;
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
  meshnetHost: string;
  meshnetIp: string | null;
  lanIp?: string | null;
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
 * idea-384: installer/APK links are https only (a plain-http first install can be swapped by a LAN MITM). An http:// link
 * from an older server is upgraded to https on the same host:port; the LAN listener serves both schemes on one port.
 */
export const httpsArtifactUrl = (u?: string | null) => (u ? u.trim().replace(/^http:\/\//i, "https://") : "");

/**
 * idea-69: Meshnet-IP-first default. Its CA survives LAN-IP changes, so pairing over it never forces a re-pair; Home LAN is
 * the default only when no Meshnet IP is available. The user can still pick Home LAN explicitly.
 */
export function defaultPairNetworkMode(meshnetIp?: string | null, lanIp?: string | null): "lan" | "meshnet" {
  return !(meshnetIp ?? "").trim() && (lanIp ?? "").trim() ? "lan" : "meshnet";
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
  const lanIp = (pair?.lanIp || meta?.lanIp || "").trim();
  const port = meta?.port || 4180;
  const isLan = networkMode === "lan" && Boolean(lanIp);
  const effectiveIpMode = useIpMode || !meshnetHost;

  const hasUsableUrlHost = (u?: string | null) => Boolean(u && !/^https?:\/\/(?=:|\s|\/|$)/i.test(u.trim()));

  const caUrl = isLan
    ? pair?.lanCaUrl || meta?.lanCaUrl || `http://${lanIp}:${port}/ca.crt`
    : pair?.caHttpUrl || meta?.caHttpUrl || (ip ? `http://${ip}:${port}/ca.crt` : "");

  const setupUrl = httpsArtifactUrl(
    isLan
      ? pair?.lanDesktopInstallerUrl || meta?.lanDesktopInstallerUrl || `https://${lanIp}:${port}/VibeSquad-setup.exe`
      : pair?.desktopSetupHttpUrl || (ip ? `https://${ip}:${port}/VibeSquad-setup.exe` : ""),
  );

  const rawApkUrl = httpsArtifactUrl(
    isLan
      ? pair?.lanAndroidApkUrl || meta?.lanAndroidApkUrl || (lanIp ? `https://${lanIp}:${port}/VibeSquad.apk` : "")
      : pair?.androidApkHttpUrl || meta?.androidApkHttpUrl || (ip ? `https://${ip}:${port}/VibeSquad.apk` : ""),
  );
  const apkUrl = hasUsableUrlHost(rawApkUrl) ? rawApkUrl : "";
  const androidApkAvailable = Boolean((pair?.androidApkAvailable || meta?.androidApkAvailable) && apkUrl);

  const rawFallbackPairUrl =
    pair?.pairUrl && host ? pair.pairUrl.replace(/^https:\/\/(?=:|\s|$)/, `https://${host}`) : pair?.pairUrl || "";
  const fallbackPairUrl = hasUsableUrlHost(rawFallbackPairUrl) ? rawFallbackPairUrl : "";
  const candidatePairIpUrl = hasUsableUrlHost(pair?.pairIpUrl) ? pair!.pairIpUrl! : "";
  const candidateLanPairUrl = hasUsableUrlHost(pair?.lanPairUrl) ? pair!.lanPairUrl! : "";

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
          ? pair.qrSvgIp || pair.qrSvg || ""
          : pair.qrSvg || ""
      : "";

  return {
    meshnetHost,
    ip,
    host,
    lanIp,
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

/** idea-384: a download's SHA-256 in the CA-fingerprint pattern (short form + "Full hex" toggle). Full = Get-FileHash output. */
function ArtifactSha({ label, sha, testId }: { label: string; sha?: Fingerprint | null; testId: string }) {
  const [showFull, setShowFull] = useState(false);
  return (
    <div className="muted small" data-testid={testId} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
      <span>{label} file check code:</span>
      <code style={{ color: "var(--cyan-t)", fontWeight: 700 }}>{sha?.short ?? "not available yet"}</code>
      {sha?.full && (
        <button type="button" className="btn ghost small" onClick={() => setShowFull((v) => !v)}>
          {showFull ? "Hide full code" : "Show full code"}
        </button>
      )}
      {showFull && sha?.full && <code className="small" style={{ wordBreak: "break-all", flexBasis: "100%" }}>{sha.full}</code>}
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

const GITHUB_APK_URL_RE = /^https:\/\/github\.com\/[^/?#\s]+\/[^/?#\s]+\/releases\/download\/[^?#\s]+\/VibeSquad\.apk$/i;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;

function validGithubRelease(rel?: AndroidReleaseInfo | null): { version: string; url: string; sha256: string; qrSvg: string } | null {
  if (!rel || !rel.available) return null;
  const url = typeof rel.url === "string" ? rel.url.trim() : "";
  const sha = typeof rel.sha256 === "string" ? rel.sha256.trim().toLowerCase() : "";
  const qr = typeof rel.qrSvg === "string" ? rel.qrSvg.trim() : "";
  const version = typeof rel.version === "string" ? rel.version.trim() : "";
  if (!version || !GITHUB_APK_URL_RE.test(url) || !HEX_SHA256_RE.test(sha) || !qr.startsWith("<svg")) return null;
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
    meshnetHost: string;
    meshnetIp: string | null;
    lanIp: string | null;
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
  const [networkMode, setNetworkModeState] = useState<"lan" | "meshnet">(
    () => initialNetworkMode ?? defaultPairNetworkMode(initialPair?.meshnetIp, initialPair?.lanIp),
  );
  // An explicit Home LAN / Meshnet tap wins over later auto-defaults (a re-mint on role switch must not undo it).
  const modePickedRef = useRef(Boolean(initialNetworkMode));
  const pickNetworkMode = useCallback((mode: "lan" | "meshnet") => {
    modePickedRef.current = true;
    setNetworkModeState(mode);
  }, []);
  const applyDefaultNetworkMode = useCallback((meshnetIp?: string | null, lanIp?: string | null) => {
    if (!lanIp) setNetworkModeState("meshnet");
    else if (!modePickedRef.current) setNetworkModeState(defaultPairNetworkMode(meshnetIp, lanIp));
  }, []);
  // idea-69: Meshnet pairs by IP (pairIpUrl / qrSvgIp) by default, not by host name.
  const [useIpMode, setUseIpMode] = useState(true);
  const [showFullFp, setShowFullFp] = useState(false);
  const [showWinHelp, setShowWinHelp] = useState(false);
  const [showAndroidHelp, setShowAndroidHelp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [revokeErr, setRevokeErr] = useState("");
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const revokeCancelRef = useRef<HTMLButtonElement | null>(null);
  const revokeTriggersRef = useRef<Map<string, HTMLButtonElement>>(new Map());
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
      setMeta({
        caFingerprint: data.caFingerprint,
        meshnetHost: data.meshnetHost,
        meshnetIp: data.meshnetIp,
        lanIp: data.lanIp ?? null,
        port: data.port,
        caHttpUrl: data.caHttpUrl,
        lanCaUrl: data.lanCaUrl ?? null,
        lanDesktopInstallerUrl: data.lanDesktopInstallerUrl ?? null,
        lanAndroidApkUrl: data.lanAndroidApkUrl ?? null,
        androidApkHttpUrl: data.androidApkHttpUrl ?? null,
        androidApkAvailable: data.androidApkAvailable ?? false,
        desktopInstallerSha256: data.desktopInstallerSha256 ?? null,
        androidApkSha256: data.androidApkSha256 ?? null,
      });
      applyDefaultNetworkMode(data.meshnetIp, data.lanIp);
    } catch {}
  }, [applyDefaultNetworkMode]);

  // Monotonic mint id: a role switch / Squad toggle / newer mint invalidates any pair/start still in flight, so a stale
  // owner (or wrong-Squad) code can never land under the other role.
  const mintSeqRef = useRef(0);
  const startPairing = useCallback(async (mintRole: DeviceRole = "owner", mintTeams: string[] = []) => {
    const seq = ++mintSeqRef.current;
    setBusy(true);
    setErr("");
    try {
      const r = await fetch("/__vibesquad/pair/start", pairStartInit(mintRole, mintTeams));
      const data = (await r.json().catch(() => null)) as PairStartResponse | null;
      if (seq !== mintSeqRef.current) return;
      if (!r.ok || !data) {
        setErr(friendlyPairError(data?.error || `HTTP ${r.status}`, "mint"));
        return;
      }
      setPair(data);
      applyDefaultNetworkMode(data.meshnetIp, data.lanIp);
    } catch (e) {
      if (seq === mintSeqRef.current) setErr(friendlyPairError(String((e as Error)?.message ?? e), "mint"));
    } finally {
      if (seq === mintSeqRef.current) setBusy(false);
    }
  }, [applyDefaultNetworkMode]);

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
    if (next === "owner" || next === "owner-playtest") void startPairing(next);
  };

  const toggleSquad = (id: string) => {
    mintSeqRef.current++;
    setBusy(false);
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

  // Capture-phase Escape cancels only the inline revoke question, keeping the pairing window open.
  useEffect(() => {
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
  // fall back to LAN only when no Meshnet host/IP exists. Same host/port data the rest of the dialog uses.
  const playtestServerUrl = host ? `https://${host}:${port}` : lanIp ? `https://${lanIp}:${port}` : "";

  const fp = pair?.caFingerprint?.short ? pair.caFingerprint : meta?.caFingerprint;
  const installerSha = pair?.desktopInstallerSha256?.short ? pair.desktopInstallerSha256 : meta?.desktopInstallerSha256;
  const apkSha = pair?.androidApkSha256?.short ? pair.androidApkSha256 : meta?.androidApkSha256;
  const ghRelease = validGithubRelease(release);
  const hasAnyApkDownload = Boolean(ghRelease || (androidApkAvailable && apkUrl));

  const remainingSec = pair ? Math.max(0, Math.floor((pair.expiresAt - now) / 1000)) : 0;
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;

  const psCmd = `Invoke-WebRequest ${caUrl} -OutFile $env:TEMP\\vs-ca.crt; Import-Certificate -FilePath $env:TEMP\\vs-ca.crt -CertStoreLocation Cert:\\CurrentUser\\Root`;

  return (
    <Modal
      title="📱 PAIR A DEVICE · HOME LAN &amp; NORDVPN MESHNET HTTPS"
      onClose={onClose}
      wide
      className="pair-modal-dialog"
      footer={
        <>
          {err && <span className="stat-alert small" role="alert" data-testid="pair-error">{err}</span>}
          <button className="btn ghost" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      <div className="pair-modal" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {/* Network Mode Switcher: Home LAN vs NordVPN Meshnet */}
        <div
          className="preview"
          style={{
            marginBottom: 0,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 10,
          }}
          data-testid="pair-network-mode-bar"
        >
          <div>
            <div className="field-label">HOW TO CONNECT (same 6-digit code works either way)</div>
            <div className="muted small" style={{ marginTop: 2 }}>
              Use <b>Home LAN</b> on the same Wi-Fi/Ethernet ({lanIp}:{port}), or <b>NordVPN Meshnet</b> when away ({host}:{port}).
            </div>
          </div>
          <div className="seg" style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
            <button
              type="button"
              className={isLan ? "on" : ""}
              onClick={() => pickNetworkMode("lan")}
              data-testid="mode-home-lan"
            >
              🏠 Home LAN ({lanIp}:{port})
            </button>
            <button
              type="button"
              className={!isLan ? "on" : ""}
              onClick={() => pickNetworkMode("meshnet")}
              data-testid="mode-meshnet"
            >
              🌐 NordVPN Meshnet ({host}:{port})
            </button>
          </div>
        </div>

        <div className="preview" style={{ marginBottom: 0 }} data-testid="pair-role-select">
          <div className="field-label">DEVICE ACCESS ROLE</div>
          <div className="muted small" style={{ marginTop: 2 }}>Choose what this device can open.</div>
          <div className="seg" style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 4 }}>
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

        {isPlaytestRole && (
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
              <div className="muted small" style={{ marginTop: 2 }}>No LAN or Meshnet address detected.</div>
            )}

            <div className="field-label" style={{ marginTop: 10 }}>SECURITY CODE</div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 2 }}>
              <code style={{ color: "var(--cyan-t)", fontWeight: 700 }} data-testid="playtest-fingerprint">
                {fp?.short ?? "generating…"}
              </code>
              {fp?.full && (
                <button type="button" className="btn ghost small" onClick={() => setShowFullFp((v) => !v)}>
                  {showFullFp ? "Hide full code" : "Show full code"}
                </button>
              )}
            </div>
            {showFullFp && fp?.full && (
              <div style={{ marginTop: 4, wordBreak: "break-all" }}>
                <code className="small">{fp.full}</code>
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

        {!isPlaytestRole && (
        <div className="pair-phone-stack">
          <div className="preview pair-phone-card" data-testid="pair-phone-card">
            <div className="pair-phone-head">
              <div>
                <div className="field-label pair-phone-kicker">
                  PHONE APP — NO CERTIFICATE NEEDED ({isLan ? `HOME LAN ${lanIp}` : "MESHNET"})
                </div>
                <div className="muted small pair-phone-lead" data-testid="pair-no-cert-note">
                  The VibeSquad app needs no security certificate — it checks this computer&apos;s security code automatically when you scan the QR code.
                </div>
              </div>
              {!isLan && (
                <div className="seg">
                  <button className={!effectiveIpMode ? "on" : ""} onClick={() => setUseIpMode(false)}>
                    Meshnet Host
                  </button>
                  <button className={effectiveIpMode ? "on" : ""} onClick={() => setUseIpMode(true)}>
                    Meshnet IP
                  </button>
                </div>
              )}
            </div>

            <ol className="pair-phone-steps" data-testid="pair-phone-steps">
              <li className="pair-phone-step" data-testid="pair-step-install">
                <div className="pair-phone-step-title">Install the app</div>
                {ghRelease && (
                  <div className="pair-phone-step-box pair-github-release" data-testid="android-github-release">
                    <div className="field-label pair-github-kicker">
                      DOWNLOAD FROM GITHUB RELEASE (NORMAL HTTPS · NO CERTIFICATE WARNING)
                    </div>
                    <div className="pair-github-row">
                      <div className="pair-download-qr-wrap">
                        <div
                          className="pair-download-qr"
                          data-testid="android-github-qr"
                          dangerouslySetInnerHTML={{ __html: ghRelease.qrSvg }}
                        />
                        <span className="pair-download-qr-caption" data-testid="android-github-qr-caption">
                          Download app only (not pairing)
                        </span>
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
                        <div className="muted small" style={{ wordBreak: "break-all" }}>
                          Public release link: <code>{ghRelease.url}</code>
                        </div>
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
                  const localApkNode = androidApkAvailable && apkUrl ? (
                    <div className="pair-phone-step-box" data-testid="android-apk-card">
                      <div className="pair-phone-apk-row">
                        <div className="pair-phone-apk-copy">
                          <div className="muted small">
                            Direct HTTPS link ({isLan ? "Home LAN" : "Meshnet"}): <code>{apkUrl}</code>
                          </div>
                          <div className="muted small pair-phone-browser-note">
                            Your phone&apos;s browser may warn once on the first download because this computer uses its own certificate. Verify the file check code below if unsure.
                          </div>
                          <ArtifactSha label="APK" sha={apkSha} testId="android-apk-sha256" />
                        </div>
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
                      </div>
                    </div>
                  ) : (
                    <div className="pair-phone-step-box muted small" data-testid="android-apk-missing">
                      No Android app build is available yet on this computer. Build one first, then reopen this window to download it.
                    </div>
                  );

                  if (ghRelease) {
                    return (
                      <details className="pair-local-apk-details" data-testid="android-local-fallback">
                        <summary className="pair-local-apk-summary" data-testid="android-local-fallback-toggle">
                          Use the copy on this computer instead
                        </summary>
                        <div className="pair-local-apk-body">{localApkNode}</div>
                      </details>
                    );
                  }
                  return (
                    <>
                      <div className="muted small pair-github-fallback-note" data-testid="android-github-unavailable">
                        {androidApkAvailable && apkUrl
                          ? "No public GitHub app release for this version yet — using the copy on this computer."
                          : "No public GitHub app release or local Android build is available for this version yet."}
                      </div>
                      {localApkNode}
                    </>
                  );
                })()}

                {hasAnyApkDownload && (
                  <div className="muted small pair-unknown-sources" data-testid="pair-unknown-sources">
                    When Android asks to allow installing unknown apps from this source (your browser or Files app), tap <b>Settings</b> → turn on <b>Allow from this source</b> → go back and tap <b>Install</b>.
                  </div>
                )}
              </li>

              <li className="pair-phone-step" data-testid="pair-step-scan">
                <div className="pair-phone-step-title">Scan the code in the app</div>
                <div className="pair-phone-step-box">
                  <div className="field-label">
                    PHONE — SCAN QR TO PAIR ({isLan ? `HOME LAN ${lanIp}` : "MESHNET"})
                  </div>
                  <div className="muted small" style={{ marginTop: 2 }}>
                    Open VibeSquad on your phone and scan with the in-app Scan (not the phone camera).
                  </div>

                  {pair && remainingSec > 0 && activePairUrl ? (
                    <div className="pair-phone-qr-row">
                      <div
                        className="pair-phone-qr"
                        dangerouslySetInnerHTML={{ __html: activeQrSvg }}
                      />
                      <div className="pair-phone-qr-meta">
                        <div className="small">
                          Expires in{" "}
                          <b style={{ color: remainingSec < 60 ? "var(--pink-t)" : "var(--cyan-t)" }}>
                            {mins}:{String(secs).padStart(2, "0")}
                          </b>
                        </div>
                        <div className="field-label">DIRECT PAIRING LINK ({isLan ? "HOME LAN" : "MESHNET"})</div>
                        <a
                          href={activePairUrl}
                          target="_blank"
                          rel="noreferrer"
                          style={{ color: "var(--cyan-t)", wordBreak: "break-all", fontSize: 11 }}
                          data-testid="active-pair-url"
                        >
                          {activePairUrl}
                        </a>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 2 }}>
                          <button className="btn ok small" onClick={() => copyText("pair", activePairUrl)}>
                            {copied === "pair" ? "✓ Copied Link" : "Copy Pairing Link"}
                          </button>
                          <button className="btn ghost small" disabled={busy || testerBlocked} onClick={mintCurrent}>
                            {busy ? "Generating…" : "↻ New QR Code"}
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div style={{ marginTop: 8, display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                      <span className="muted small">
                        {busy
                          ? "Generating one-time pairing code…"
                          : isTesterRole && !pair
                            ? "Pick at least one project, then create a tester invite."
                            : pair && remainingSec > 0 && !activePairUrl
                              ? "No LAN or Meshnet address available for pairing."
                              : "Pairing code expired or unavailable."}
                      </span>
                      <button className="btn ok small" data-testid={isTesterRole && !pair ? "pair-generate" : undefined} disabled={busy || testerBlocked} onClick={mintCurrent}>
                        {isTesterRole && !pair ? "Create tester invite" : "↻ New QR Code"}
                      </button>
                    </div>
                  )}
                </div>
              </li>

              <li className="pair-phone-step" data-testid="pair-step-pair">
                <div className="pair-phone-step-title">Tap Pair</div>
                <div className="muted small">Tap Pair on your phone to finish connecting.</div>
              </li>
            </ol>

            {isOwnerRole && (
              <div className="pair-fp-row" data-testid="pair-security-code">
                <span className="field-label">SECURITY CODE</span>
                <code style={{ color: "var(--cyan-t)", fontWeight: 700 }}>{fp?.short ?? "generating…"}</code>
                {fp?.full && (
                  <button type="button" className="btn ghost small" onClick={() => setShowFullFp((v) => !v)}>
                    {showFullFp ? "Hide full code" : "Show full code"}
                  </button>
                )}
                {showFullFp && fp?.full && (
                  <code className="small" style={{ wordBreak: "break-all", flexBasis: "100%" }}>{fp.full}</code>
                )}
              </div>
            )}
          </div>

          {pair?.relay?.link && remainingSec > 0 && (
            <div className="preview pair-relay-card" data-testid="relay-pair-card">
              <div className="field-label">RELAY PAIRING LINK (AWAY FROM LAN &amp; MESHNET · END-TO-END ENCRYPTED)</div>
              <div className="muted small pair-relay-help">
                For the VibeSquad app on your phone, away from home Wi-Fi and Meshnet. Same one-time code; it never reaches a server log.
              </div>
              <div className="pair-relay-row">
                <div style={{ display: "flex", flexDirection: "column", gap: 4, alignItems: "center" }}>
                  <div className="pair-relay-qr" dangerouslySetInnerHTML={{ __html: pair.relay.qrSvg }} />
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
          )}

          {isOwnerRole && (
            <details className="preview pair-browser-details" data-testid="pair-browser-details">
              <summary className="pair-browser-summary" data-testid="pair-browser-toggle">
                Use a browser instead
              </summary>
              <div className="pair-browser-body" data-testid="pair-browser-body">
                <div className="field-label">BROWSER OR iPHONE — TRUST THIS COMPUTER FIRST (ONE-TIME)</div>
                <div className="muted small" style={{ margin: "4px 0 8px" }}>
                  On {isLan ? "Home LAN" : "Meshnet"}, download the security certificate first so your browser trusts VibeSquad. App installers always download securely. If you installed an older certificate before LAN mode, install it again once.
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 8 }}>
                  <a className="btn ok small" href="/ca.crt" download="vibesquad-ca.crt">
                    ⬇ Download security certificate
                  </a>
                  <a className="btn ghost small" href={caUrl} target="_blank" rel="noreferrer" data-testid="ca-http-link">
                    {caUrl}
                  </a>
                  <button type="button" className="btn ghost small" onClick={() => copyText("ca", caUrl)}>
                    {copied === "ca" ? "✓ Copied" : "Copy URL"}
                  </button>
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
                    {showAndroidHelp ? "▾" : "▸"} Android / iPhone install steps ({isLan ? "Home LAN" : "Meshnet"})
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

        {isOwnerRole && (
        <div
          className="preview"
          style={{
            marginBottom: 0,
            border: "1px solid var(--cyan)",
            boxShadow: "0 0 18px rgba(0, 240, 255, 0.14)",
          }}
          data-testid="desktop-pair-hero"
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <div className="field-label" style={{ color: "var(--cyan-t)" }}>
              🖥️ WINDOWS DESKTOP APP (RECOMMENDED)
            </div>
            <span className="badge">Found automatically on your network</span>
          </div>
          <div className="muted small" style={{ marginTop: 4, marginBottom: 10 }}>
            Install the app, open it, and enter this 6-digit code — auto-discovers Home LAN (<code>{lanIp}:{port}</code>) first, then falls back to Meshnet (<code>{host}:{port}</code>).
          </div>
          <div className="na-grid" style={{ alignItems: "stretch" }}>
            <div
              style={{
                padding: "10px 12px",
                background: "var(--navy)",
                border: "1px solid var(--line)",
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <div>
                <div className="field-label">1. DOWNLOAD VIBESQUAD DESKTOP APP (WINDOWS)</div>
                <div className="muted small" style={{ marginTop: 4 }}>
                  Single installer file with the security certificate built in (Home LAN + Meshnet), tray icon, and notifications.
                </div>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                <a
                  className="btn ok"
                  href={setupUrl}
                  download="VibeSquad-setup.exe"
                  data-testid="download-desktop-app"
                >
                  ⬇ 1. Download VibeSquad Desktop App (Windows)
                </a>
                <button className="btn ghost small" onClick={() => copyText("setup", setupUrl)}>
                  {copied === "setup" ? "✓ Copied URL" : "Copy Installer URL"}
                </button>
              </div>
              <div className="muted small" style={{ wordBreak: "break-all" }}>
                Direct HTTPS link ({isLan ? "Home LAN" : "Meshnet"}): <code>{setupUrl}</code>
              </div>
              <ArtifactSha label="Installer" sha={installerSha} testId="desktop-installer-sha256" />
            </div>

            <div
              style={{
                padding: "10px 12px",
                background: "var(--navy)",
                border: "1px solid var(--line)",
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <span className="field-label">2. ENTER 6-DIGIT PAIRING CODE</span>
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
                      <button className="btn ok small" onClick={() => copyText("code", pair.code)}>
                        {copied === "code" ? "✓ Copied Code" : "Copy Code"}
                      </button>
                      <button className="btn ghost small" disabled={busy || testerBlocked} onClick={mintCurrent}>
                        {busy ? "…" : "↻ New Code"}
                      </button>
                    </div>
                  </div>
                  <div className="muted small">
                    Server address in app: <code>{lanIp}:{port}</code> (Home LAN) or <code>{host}:{port}</code> (Meshnet)
                  </div>
                </>
              ) : (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                  <span className="muted small">
                    {busy ? "Generating 6-digit pairing code…" : "Pairing code expired."}
                  </span>
                  <button className="btn ok small" data-testid="pair-generate" disabled={busy || testerBlocked} onClick={mintCurrent}>
                    ↻ New Code
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
        )}

        {isOwnerRole && (
        <div className="preview" style={{ marginBottom: 0 }}>
          <div className="field-label">SERVER ADDRESSES</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center", marginTop: 4 }} data-testid="pair-server-addresses">
            {lanIp && (
              <>
                <code>{lanIp}:{port}</code>
                <span className="muted">(Home LAN)</span>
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
          </div>
          <div className="muted small" style={{ marginTop: 4 }}>
            Type either address into the Desktop App&apos;s Server Address field along with the 6-digit code above.
          </div>
        </div>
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
