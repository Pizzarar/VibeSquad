// E4b (docs/PLAN_ANDROID_END_STATE.md): pure rules behind the phone `⋯` "Pair another device / Devices" sheet.
// Kept free of React so test/sec-phone-mint-pair.test.mjs can exercise the cascade warning and formatting directly.

export type PhoneDevice = {
  id: string;
  name: string;
  createdAt?: string;
  lastSeenAt?: string;
  /** The paired device that minted this one's code (E4b), or null for PC / CLI-minted devices. */
  mintedByDeviceId: string | null;
  current?: boolean;
  /** E6a: owner (default / older servers) or bug-tester scoped to allowedTeams. */
  role?: "owner" | "bug-tester" | "owner-playtest";
  allowedTeams?: string[] | null;
};

export type PendingPair = { pendingId: string; name: string; ip: string; createdAt: string; expiresInMs: number; role?: "owner" | "bug-tester" | "owner-playtest"; allowedTeams?: string[] | null };

/** Every device whose minting chain leads back to `id` (not `id` itself). Cycle-safe; order = list order. */
export function descendantsOf(devices: PhoneDevice[], id: string): PhoneDevice[] {
  const inTree = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const d of devices) {
      if (!inTree.has(d.id) && d.mintedByDeviceId && inTree.has(d.mintedByDeviceId)) {
        inTree.add(d.id);
        grew = true;
      }
    }
  }
  return devices.filter((d) => d.id !== id && inTree.has(d.id));
}

/** The second-tap warning for a revoke that cascades, or null when nothing else goes. */
export function cascadeWarning(devices: PhoneDevice[], id: string): string | null {
  const kids = descendantsOf(devices, id);
  if (!kids.length) return null;
  const names = kids.map((d) => d.name).slice(0, 4).join(", ");
  const more = kids.length > 4 ? ` +${kids.length - 4} more` : "";
  return `Also revokes ${kids.length} device${kids.length === 1 ? "" : "s"} it paired: ${names}${more}.`;
}

/** "123456" -> "123 456" (anything else is returned as typed). */
export const formatPairCode = (code: string): string => (/^\d{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : code);

/** Whole seconds until `expiresAt` (epoch ms), never negative. */
export const secondsLeft = (expiresAt: number, now: number): number => Math.max(0, Math.ceil((expiresAt - now) / 1000));

/** Short relative time for the device list ("just now", "5m ago", "3h ago", "2d ago", "never"). */
export function agoLabel(iso: string | undefined, now: number): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "never";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

/** Name of the device that minted `d`, for the "via <name>" chip. */
export function mintedByLabel(devices: PhoneDevice[], d: PhoneDevice): string | null {
  if (!d.mintedByDeviceId) return null;
  return devices.find((x) => x.id === d.mintedByDeviceId)?.name ?? "a revoked device";
}

// E6c (docs/PLAN_E6_TESTER_ROLES.md): scoped alpha-tester invites. Pure so test/tester-invite.test.mjs can run them directly.

export type DeviceRole = "owner" | "bug-tester" | "owner-playtest";

/** Role fields E6a adds to every device / pending-ticket record (older servers omit them = owner). */
export type RoleScoped = { role?: DeviceRole | string | null; allowedTeams?: string[] | null };

/** Squads pre-checked for a new tester invite: `efi` when it exists, else the active Squad, else the first one, else none. */
export function defaultTesterTeams(teams: Array<{ id: string }>, activeTeamId?: string | null): string[] {
  if (teams.some((t) => t.id === "efi")) return ["efi"];
  if (activeTeamId && teams.some((t) => t.id === activeTeamId)) return [activeTeamId];
  return teams.length ? [teams[0].id] : [];
}

/** "TESTER · efi, vs" for a bug-tester device or ticket; null for owners (no badge). */
export function formatDeviceRoleBadge(dev: RoleScoped | null | undefined): string | null {
  if (dev?.role === "owner-playtest") return "PLAYTEST";
  if (!dev || dev.role !== "bug-tester") return null;
  const teams = Array.isArray(dev.allowedTeams) ? dev.allowedTeams.filter((t) => typeof t === "string" && t) : [];
  return teams.length ? `TESTER · ${teams.join(", ")}` : "TESTER";
}

/** JSON body for POST /__vibesquad/pair/start. A tester invite must name at least one Squad (throws otherwise). */
export function buildPairStartBody(role: DeviceRole, allowedTeams: string[] = []): { role: DeviceRole; allowedTeams?: string[] | null } {
  if (role === "owner-playtest") return { role, allowedTeams: null };
  if (role !== "bug-tester") return { role: "owner" };
  const teams = [...new Set(allowedTeams.filter((t) => typeof t === "string" && t.trim()))];
  if (!teams.length) throw new Error("Pick at least one Squad for an Alpha Tester invite.");
  return { role: "bug-tester", allowedTeams: teams };
}

/** Fetch init for pair/start: always JSON, so owner and tester mints share one path. */
export function pairStartInit(role: DeviceRole, allowedTeams: string[] = []): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(buildPairStartBody(role, allowedTeams)) };
}

export const TESTER_ROLE_LABEL = "Alpha Tester (Log Bug + Bug Desk chat only)";
export const OWNER_ROLE_LABEL = "Owner (full access)";

/** Pair-start link fields the phone sheet reads (server/auth.mjs handlePairStart). */
export type PairLinkFields = {
  pairUrl?: string | null;
  pairIpUrl?: string | null;
  lanPairUrl?: string | null;
  qrSvg?: string | null;
  qrSvgIp?: string | null;
  lanQrSvg?: string | null;
  lanIp?: string | null;
  lanCertCovered?: boolean | null;
};

function urlMatchesHost(url: string | null | undefined, host: string | null | undefined): boolean {
  if (!url || !host) return false;
  try {
    return new URL(url).hostname === host.trim();
  } catch {
    return false;
  }
}

/**
 * idea-69: the phone sheet's link + QR prefer the Meshnet IP (`pairIpUrl` / `qrSvgIp`): its CA survives LAN-IP changes, so a
 * phone paired that way never has to re-pair. Falls back to `pairUrl` / `qrSvg`, then the Home LAN pair — except when
 * `lanCertCovered === false`, where no Home LAN link or QR is ever returned (idea-3771).
 */
export function phonePairLinkAndQr(pair: PairLinkFields | null | undefined): { link: string; qr: string } {
  if (pair?.lanCertCovered === false) {
    const ipUrl = pair.pairIpUrl && !urlMatchesHost(pair.pairIpUrl, pair.lanIp) ? pair.pairIpUrl : "";
    const hostUrl = pair.pairUrl && !urlMatchesHost(pair.pairUrl, pair.lanIp) ? pair.pairUrl : "";
    const link = ipUrl || hostUrl;
    const qr = ipUrl ? pair.qrSvgIp || (hostUrl ? pair.qrSvg || "" : "") : hostUrl ? pair.qrSvg || "" : "";
    return { link, qr };
  }
  return {
    link: pair?.pairIpUrl || pair?.pairUrl || pair?.lanPairUrl || "",
    qr: pair?.qrSvgIp || pair?.qrSvg || pair?.lanQrSvg || "",
  };
}

/**
 * Plain-language notice when Home LAN isn't covered by the PC's current certificate (no "certificate phones trust" jargon).
 * Never advises a restart unless the owner-only server response explicitly supplies restart guidance (`lanCertNextStep`),
 * because restarting while a stored Meshnet CA's Meshnet is temporarily down would rotate the main CA and break paired phones.
 */
export function formatLanCertNotice({
  lanIp,
  lanCertOldIp,
  lanCertNextStep,
  hasMeshnet,
  hasRelay = false,
}: {
  lanIp?: string | null;
  lanCertOldIp?: string | null;
  lanCertNextStep?: string | null;
  hasMeshnet: boolean;
  hasRelay?: boolean;
}): string {
  const ip = (lanIp ?? "").trim();
  const oldIp = (lanCertOldIp ?? "").trim();
  const step = (lanCertNextStep ?? "").trim();
  if (hasMeshnet) {
    return oldIp && ip
      ? `This PC's home network address changed from ${oldIp} to ${ip}, so home Wi-Fi pairing is unavailable right now. Use NordVPN Meshnet instead.`
      : `Home Wi-Fi pairing isn't available for this PC's current address${ip ? ` (${ip})` : ""}. Use NordVPN Meshnet instead.`;
  }
  if (hasRelay) {
    if (step) return /relay/i.test(step) ? step : `${step} Use the relay link below for now.`;
    return "Home Wi-Fi pairing isn't available right now. Use the relay link below for now.";
  }
  if (step) {
    if (oldIp && ip && !/address changed/i.test(step) && !/couldn't be verified/i.test(step)) {
      return `This PC's home network address changed from ${oldIp} to ${ip}, so phones can't connect to it yet. ${step}`;
    }
    return step;
  }
  return `Phones can't connect to this PC's home network address${ip ? ` (${ip})` : ""} right now. Check your network settings and try again later.`;
}
