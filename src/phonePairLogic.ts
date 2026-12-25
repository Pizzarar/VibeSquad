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

export type LanCertAction = "lan-off" | "turn-on-meshnet" | "meshnet-ip-changed" | "meshnet-new" | "meshnet-uncovered" | "restart" | "restart-listener" | "ca-key-problem" | "unverified";
export type LanCertNoticeSurface = "modal" | "phone";

/**
 * Plain-language notice when Home Wi-Fi isn't covered by the PC's current certificate (no "certificate phones trust" jargon).
 * Chooses wording by surface ("modal" vs "phone") from the server's structured `lanCertAction` state — never by string-replacing
 * sentences. Never advises a restart unless `lanCertAction === "restart"` (which the server sends ONLY when the stored CA is
 * LAN-only with empty `ca.ip` and `ca.host`, not ambiguous, `ca.key` is healthy and matches `ca.crt`, and the live home Wi-Fi
 * address changed) or a legacy modal-only server explicitly supplied `lanCertNextStep`.
 */
export function formatLanCertNotice({
  lanCertAction,
  lanCertNextStep,
  hasMeshnet,
  hasLan = false,
  hasRelay = false,
  directRefused = false,
  surface = "modal",
  retryLabel = "New code",
}: {
  lanIp?: string | null;
  lanCertOldIp?: string | null;
  lanCertAction?: LanCertAction | string | null;
  lanCertNextStep?: string | null;
  hasMeshnet: boolean;
  hasLan?: boolean;
  hasRelay?: boolean;
  directRefused?: boolean;
  surface?: LanCertNoticeSurface;
  retryLabel?: string;
}): string {
  const action =
    lanCertAction === "lan-off" ||
    lanCertAction === "turn-on-meshnet" ||
    lanCertAction === "meshnet-ip-changed" ||
    lanCertAction === "meshnet-new" ||
    lanCertAction === "meshnet-uncovered" ||
    lanCertAction === "restart" ||
    lanCertAction === "restart-listener" ||
    lanCertAction === "ca-key-problem" ||
    lanCertAction === "unverified"
      ? lanCertAction
      : null;
  const step = (lanCertNextStep ?? "").trim();
  const btn = (retryLabel ?? "").trim() || "New code";

  if (action === "lan-off") {
    const relay = hasRelay ? " Use the relay link below for now." : "";
    return surface === "phone"
      ? hasRelay
        ? `Direct pairing is off on your PC. In Settings on your PC, turn on Allow other devices (Home LAN / Meshnet).${relay}`
        : `Direct pairing is off on your PC. In Settings on your PC, turn on Allow other devices (Home LAN / Meshnet), then tap ${btn} here.`
      : `Direct pairing is off. In Settings, turn on Allow other devices (Home LAN / Meshnet).${relay}`;
  }

  if (action === "meshnet-ip-changed" || action === "meshnet-new" || action === "meshnet-uncovered") {
    const alt =
      hasLan && hasRelay
        ? " Use Home Wi-Fi or the relay link below for now."
        : hasLan
          ? " Use Home Wi-Fi for now."
          : hasRelay
            ? " Use the relay link below for now."
            : "";
    if (action === "meshnet-new") {
      if (surface === "phone") {
        return hasLan || hasRelay
          ? `Meshnet pairing starts after VibeSquad is restarted on your PC (phones paired over home Wi-Fi must then pair again). On your PC, restart VibeSquad when ready.${alt}`
          : `Meshnet pairing starts after VibeSquad is restarted on your PC (phones paired over home Wi-Fi must then pair again). On your PC, restart VibeSquad, then tap ${btn} here.`;
      }
      return `Meshnet pairing starts after VibeSquad is restarted on this PC (phones paired over home Wi-Fi must then pair again).${alt}`;
    }
    if (action === "meshnet-uncovered") {
      return surface === "phone"
        ? `Your PC's certificate doesn't cover its Meshnet address, so the Meshnet link won't work. On your PC, restart VibeSquad; if this message stays, run vs tls renew and restart VibeSquad (phones must pair again).${alt}`
        : `This PC's certificate doesn't cover its Meshnet address, so the Meshnet link won't work. Restart VibeSquad on this PC; if this message stays, run vs tls renew and restart VibeSquad (phones must pair again).${alt}`;
    }
    return surface === "phone"
      ? `Your PC's Meshnet address changed, so the Meshnet link won't work. On your PC, run vs tls renew, restart VibeSquad, then pair your phones again (already paired Meshnet and home Wi-Fi phones must pair again).${alt}`
      : `This PC's Meshnet address changed, so the Meshnet link won't work. Run vs tls renew on this PC, restart VibeSquad, then pair your phones again (already paired Meshnet and home Wi-Fi phones must pair again).${alt}`;
  }

  if (hasMeshnet) {
    return surface === "phone"
      ? "Home Wi-Fi pairing isn't available right now. Use NordVPN Meshnet instead."
      : "Home Wi-Fi pairing isn't available on this PC right now. Use NordVPN Meshnet instead.";
  }

  if (action === "turn-on-meshnet") {
    if (hasRelay) {
      return surface === "phone"
        ? "Home Wi-Fi pairing is unavailable while NordVPN Meshnet is off. On your PC: turn NordVPN Meshnet back on and restart VibeSquad. Use the relay link below for now."
        : "Home Wi-Fi pairing is unavailable while NordVPN Meshnet is off. Turn NordVPN Meshnet back on and restart VibeSquad on this PC. Use the relay link below for now.";
    }
    return surface === "phone"
      ? `Home Wi-Fi pairing is unavailable while NordVPN Meshnet is off. On your PC: turn NordVPN Meshnet back on, restart VibeSquad, then tap ${btn} here.`
      : "Home Wi-Fi pairing is unavailable while NordVPN Meshnet is off. Turn NordVPN Meshnet back on, restart VibeSquad on this PC, then reopen this window.";
  }

  if (action === "restart") {
    if (hasRelay) {
      return surface === "phone"
        ? `On your PC: restart VibeSquad, then tap ${btn} here. Use the relay link below for now.`
        : "Home Wi-Fi pairing needs a VibeSquad restart on this PC. Use the relay link below for now.";
    }
    return surface === "phone"
      ? `On your PC: restart VibeSquad, then tap ${btn} here. Phones you paired over home Wi-Fi will need to pair again.`
      : "Restart VibeSquad on this PC, then reopen this window. Phones you paired over home Wi-Fi will need to pair again.";
  }

  if (action === "restart-listener") {
    if (hasLan && !hasMeshnet) {
      const alt = hasRelay ? " Use Home Wi-Fi or the relay link below for now." : " Use Home Wi-Fi for now.";
      return surface === "phone"
        ? `Meshnet pairing is waiting for a restart. On your PC, restart VibeSquad, then tap ${btn} here.${alt}`
        : `Restart VibeSquad on this PC to start Meshnet pairing.${alt}`;
    }
    if (hasRelay) {
      return surface === "phone"
        ? `Direct pairing is waiting for a restart. On your PC, restart VibeSquad, then tap ${btn} here. Use the relay link below for now.`
        : "Restart VibeSquad on this PC to start direct pairing again. Use the relay link below for now.";
    }
    return surface === "phone"
      ? `Direct pairing is waiting for a restart. On your PC, restart VibeSquad, then tap ${btn} here.`
      : "Restart VibeSquad on this PC to start direct pairing again, then reopen this window.";
  }

  if (action === "ca-key-problem") {
    const scope = directRefused ? "can't pair directly" : "can't pair over home Wi-Fi";
    const relay = hasRelay ? " Use the relay link below for now." : "";
    return surface === "phone"
      ? `Your PC's phone security key is damaged, so new phones ${scope}. On your PC, run vs tls renew, restart VibeSquad, then pair your phones again.${relay} (If you have a backup of ca.key, restore it instead and restart VibeSquad; your phones may stay paired.)`
      : `This PC's phone security key is damaged, so new phones ${scope}. Run vs tls renew on this PC, restart VibeSquad, then pair your phones again.${relay} (If you have a backup of ca.key, restore it instead and restart VibeSquad; your phones may stay paired.)`;
  }

  if (action === "unverified") {
    if (hasRelay) {
      return "Home Wi-Fi pairing isn't available right now. Use the relay link below for now.";
    }
    return surface === "phone"
      ? `Home Wi-Fi pairing isn't available right now because your PC's pairing setup couldn't be verified. Tap ${btn} here to try again; if it stays, check your PC's network connection or turn NordVPN Meshnet on.`
      : "Home Wi-Fi pairing isn't available right now because this PC's pairing setup couldn't be verified. Close and reopen this window; if it stays, check your network connection or turn NordVPN Meshnet on.";
  }

  if (hasRelay) {
    return "Home Wi-Fi pairing isn't available right now. Use the relay link below for now.";
  }
  if (surface === "modal" && step) {
    return step;
  }
  return surface === "phone"
    ? `Home Wi-Fi pairing isn't available right now. Tap ${btn} here to try again; if it stays, check your PC's network connection.`
    : "Home Wi-Fi pairing isn't available right now. Close and reopen this window; if it stays, check your network connection.";
}
