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

export const PAIR_START_TIMEOUT_MS = 15_000;

/** Fetch init for pair/start: always JSON, so owner and tester mints share one path. */
export function pairStartInit(role: DeviceRole, allowedTeams: string[] = [], signal?: AbortSignal): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(buildPairStartBody(role, allowedTeams)),
    ...(signal ? { signal } : {}),
  };
}

/**
 * Runs POST /__vibesquad/pair/start with a timeout (idea-3777). Distinguishes a timeout (timedOut=true) from a
 * caller-initiated cancellation via parentSignal (aborted=true) so the UI can leave "Checking available connections…"
 * and show the unverified notice instead of hanging forever.
 */
export async function fetchPairStartWithTimeout<T>(
  fetchFn: typeof fetch,
  role: DeviceRole,
  allowedTeams: string[] = [],
  { timeoutMs = PAIR_START_TIMEOUT_MS, parentSignal, init }: { timeoutMs?: number; parentSignal?: AbortSignal; init?: RequestInit } = {},
): Promise<{ ok: boolean; status: number; data: T | null; timedOut: boolean; aborted: boolean }> {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      return { ok: false, status: 0, data: null, timedOut: false, aborted: true };
    }
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const reqInit = init ? { ...init, signal: controller.signal } : pairStartInit(role, allowedTeams, controller.signal);
    const r = await fetchFn("/__vibesquad/pair/start", reqInit);
    const data = (await r.json().catch(() => null)) as T | null;
    return { ok: r.ok, status: r.status, data, timedOut: false, aborted: Boolean(parentSignal?.aborted) };
  } catch (err) {
    if (timedOut) return { ok: false, status: 0, data: null, timedOut: true, aborted: false };
    if (parentSignal?.aborted) return { ok: false, status: 0, data: null, timedOut: false, aborted: true };
    throw err;
  } finally {
    clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
  }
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

export type LanCertAction = "starting" | "lan-off" | "turn-on-meshnet" | "meshnet-ip-changed" | "meshnet-new" | "meshnet-uncovered" | "lan-uncovered" | "restart" | "restart-listener" | "ca-key-problem" | "unverified";
export type LanCertNoticeSurface = "modal" | "phone";

export const TLS_RENEW_COMMAND = "vs tls renew";
export const TLS_SHOW_COMMAND = "vs tls show";
export const RE_PAIR_AFTER_RESTART = "Phones already paired will need to pair again after the restart.";
export const FIX_MESHNET_LATER = "To fix Meshnet later:";
export const FIX_HOME_WIFI_LATER = "To fix Home Wi-Fi later:";

export type LanCertNoticeParts = {
  /** Single next step — shown first and in bold on command notices. */
  lead: string;
  /** Label shown before the command block when pairing already works (e.g. "To fix Meshnet later:"). */
  commandLabel: string | null;
  /** Shell command to render on its own line in code style with a Copy button. */
  command: string | null;
  /** Optional second shell command (e.g. `vs tls renew` alongside `vs tls show`). */
  secondaryCommand: string | null;
  /** Lead-in shown right before the command row(s) when separated from `lead`. */
  commandLead: string | null;
  /** Plain explanation of the problem / next step. */
  detail: string;
  /** Exact re-pairing sentence, only when the CA really changes. */
  rePairNote: string | null;
  /** Working fallback option for now, if any. */
  alt: string | null;
  /** Backup exception (ca-key-problem only, always last). */
  backupNote: string | null;
};

export type LanCertNoticeInput = {
  lanIp?: string | null;
  lanCertOldIp?: string | null;
  lanCertAction?: LanCertAction | string | null;
  lanCertNextStep?: string | null;
  hasMeshnet: boolean;
  hasLan?: boolean;
  hasRelay?: boolean;
  directRefused?: boolean;
  caMismatch?: boolean;
  surface?: LanCertNoticeSurface;
  retryLabel?: string;
};

function normalizeLanCertAction(lanCertAction: LanCertAction | string | null | undefined): LanCertAction | null {
  return lanCertAction === "starting" ||
    lanCertAction === "lan-off" ||
    lanCertAction === "turn-on-meshnet" ||
    lanCertAction === "meshnet-ip-changed" ||
    lanCertAction === "meshnet-new" ||
    lanCertAction === "meshnet-uncovered" ||
    lanCertAction === "lan-uncovered" ||
    lanCertAction === "restart" ||
    lanCertAction === "restart-listener" ||
    lanCertAction === "ca-key-problem" ||
    lanCertAction === "unverified"
    ? lanCertAction
    : null;
}

/** Structured plain-language notice parts for both the PC pairing modal and phone sheet. */
export function lanCertNoticeParts({
  lanCertAction,
  lanCertNextStep,
  hasMeshnet,
  hasLan = false,
  hasRelay = false,
  directRefused = false,
  caMismatch = false,
  surface = "modal",
  retryLabel = "New code",
}: LanCertNoticeInput): LanCertNoticeParts {
  const action = normalizeLanCertAction(lanCertAction);
  const step = (lanCertNextStep ?? "").trim();
  const btn = (retryLabel ?? "").trim() || "New code";
  const pcPoss = surface === "phone" ? "your PC's" : "this PC's";
  const onPc = surface === "phone" ? "on your PC" : "on this PC";
  const none: LanCertNoticeParts = {
    lead: "",
    commandLabel: null,
    command: null,
    secondaryCommand: null,
    commandLead: null,
    detail: "",
    rePairNote: null,
    alt: null,
    backupNote: null,
  };
  const lanAlt = hasRelay ? "Use Home Wi-Fi or the relay link below for now." : "Use Home Wi-Fi for now.";
  const meshOnlyAlt = hasRelay ? "Use NordVPN Meshnet or the relay link below for now." : "Use NordVPN Meshnet for now.";
  const relayAlt = hasRelay ? "Use the relay link below for now." : null;
  const cmdLead = `Run this command in a terminal ${onPc}, then restart VibeSquad:`;
  const backupNote = `Only if you kept a backup of ${pcPoss} phone security key file (ca.key), restore that instead.`;

  if (action === "starting") {
    if (hasLan && hasMeshnet) {
      return {
        ...none,
        lead: "Pairing works now.",
        detail: `VibeSquad is still starting ${onPc}; try again in a moment.`.replace(" on this PC;", ";"),
        alt: hasRelay ? "The relay link below works too." : null,
      };
    }
    if (hasLan) {
      return {
        ...none,
        lead: "Pairing works now.",
        detail: "VibeSquad is still starting NordVPN Meshnet pairing; try again in a moment.",
        alt: lanAlt,
      };
    }
    if (hasMeshnet) {
      return {
        ...none,
        lead: "Pairing works now.",
        detail: "VibeSquad is still starting Home Wi-Fi pairing; try again in a moment.",
        alt: meshOnlyAlt,
      };
    }
    return {
      ...none,
      detail: surface === "phone" ? "VibeSquad is still starting on your PC. Try again in a moment." : "VibeSquad is still starting. Try again in a moment.",
      alt: relayAlt,
    };
  }

  if (action === "lan-off") {
    const detail =
      surface === "phone"
        ? hasRelay
          ? "Direct pairing is off on your PC. In Settings on your PC, turn on Allow other devices (Home LAN / Meshnet)."
          : `Direct pairing is off on your PC. In Settings on your PC, turn on Allow other devices (Home LAN / Meshnet), then tap ${btn} here.`
        : "Direct pairing is off. In Settings, turn on Allow other devices (Home LAN / Meshnet).";
    return { ...none, detail, alt: relayAlt };
  }

  if (action === "meshnet-ip-changed") {
    const detail = `${pcPoss[0].toUpperCase()}${pcPoss.slice(1)} Meshnet address changed, so the Meshnet link won't work.`;
    if (hasLan && !hasMeshnet) {
      return {
        ...none,
        lead: "Pairing works now.",
        detail,
        alt: lanAlt,
        commandLabel: FIX_MESHNET_LATER,
        commandLead: cmdLead,
        command: TLS_RENEW_COMMAND,
        rePairNote: RE_PAIR_AFTER_RESTART,
      };
    }
    return { ...none, lead: cmdLead, command: TLS_RENEW_COMMAND, detail, rePairNote: RE_PAIR_AFTER_RESTART, alt: relayAlt };
  }

  if (action === "meshnet-uncovered") {
    const detail = `${pcPoss[0].toUpperCase()}${pcPoss.slice(1)} certificate doesn't cover its Meshnet address, so the Meshnet link won't work.`;
    if (hasLan && !hasMeshnet) {
      return {
        ...none,
        lead: "Pairing works now.",
        detail,
        alt: lanAlt,
        commandLabel: FIX_MESHNET_LATER,
        commandLead: cmdLead,
        command: TLS_RENEW_COMMAND,
        rePairNote: RE_PAIR_AFTER_RESTART,
      };
    }
    return { ...none, lead: cmdLead, command: TLS_RENEW_COMMAND, detail, rePairNote: RE_PAIR_AFTER_RESTART, alt: relayAlt };
  }

  if (action === "lan-uncovered") {
    const detail = `${pcPoss[0].toUpperCase()}${pcPoss.slice(1)} certificate doesn't cover its Home Wi-Fi address, so the Home Wi-Fi link won't work.`;
    if (hasMeshnet && !hasLan) {
      return {
        ...none,
        lead: "Pairing works now.",
        detail,
        alt: meshOnlyAlt,
        commandLabel: FIX_HOME_WIFI_LATER,
        commandLead: cmdLead,
        command: TLS_RENEW_COMMAND,
        rePairNote: RE_PAIR_AFTER_RESTART,
      };
    }
    return { ...none, lead: cmdLead, command: TLS_RENEW_COMMAND, detail, rePairNote: RE_PAIR_AFTER_RESTART, alt: relayAlt };
  }

  if (action === "meshnet-new") {
    if (hasLan && !hasMeshnet) {
      return {
        ...none,
        lead: "Pairing works now.",
        detail: `Meshnet pairing starts after VibeSquad is restarted ${onPc}.`,
        rePairNote: RE_PAIR_AFTER_RESTART,
        alt: lanAlt,
      };
    }
    const detail =
      surface === "phone"
        ? hasRelay
          ? "Meshnet pairing starts after VibeSquad is restarted on your PC. On your PC, restart VibeSquad when ready."
          : `Meshnet pairing starts after VibeSquad is restarted on your PC. On your PC, restart VibeSquad, then tap ${btn} here.`
        : "Meshnet pairing starts after VibeSquad is restarted on this PC.";
    return { ...none, detail, rePairNote: RE_PAIR_AFTER_RESTART, alt: relayAlt };
  }

  if (action === "turn-on-meshnet") {
    if (hasLan && !hasMeshnet) {
      return {
        ...none,
        lead: "Pairing works now.",
        detail: `NordVPN Meshnet is off; turn NordVPN Meshnet back on and restart VibeSquad ${onPc} to use Meshnet.`,
        alt: lanAlt,
      };
    }
    if (hasRelay) {
      return {
        ...none,
        detail:
          surface === "phone"
            ? "Home Wi-Fi pairing is unavailable while NordVPN Meshnet is off. On your PC: turn NordVPN Meshnet back on and restart VibeSquad."
            : "Home Wi-Fi pairing is unavailable while NordVPN Meshnet is off. Turn NordVPN Meshnet back on and restart VibeSquad on this PC.",
        alt: relayAlt,
      };
    }
    return {
      ...none,
      detail:
        surface === "phone"
          ? `Home Wi-Fi pairing is unavailable while NordVPN Meshnet is off. On your PC: turn NordVPN Meshnet back on, restart VibeSquad, then tap ${btn} here.`
          : "Home Wi-Fi pairing is unavailable while NordVPN Meshnet is off. Turn NordVPN Meshnet back on and restart VibeSquad on this PC.",
    };
  }

  if (action === "restart") {
    if (hasMeshnet && !hasLan) {
      return {
        ...none,
        detail: `Home Wi-Fi pairing needs a VibeSquad restart ${onPc}.`,
        rePairNote: RE_PAIR_AFTER_RESTART,
        alt: meshOnlyAlt,
      };
    }
    if (hasLan && !hasMeshnet) {
      return {
        ...none,
        lead: "Pairing works now.",
        detail: `NordVPN Meshnet pairing needs a VibeSquad restart ${onPc}.`,
        rePairNote: RE_PAIR_AFTER_RESTART,
        alt: lanAlt,
      };
    }
    if (hasLan && hasMeshnet) {
      return {
        ...none,
        lead: "Pairing works now.",
        detail: `VibeSquad needs a restart ${onPc} to refresh pairing settings.`,
        rePairNote: RE_PAIR_AFTER_RESTART,
        alt: hasRelay ? "The relay link below works too." : null,
      };
    }
    if (hasRelay) {
      return {
        ...none,
        detail:
          surface === "phone"
            ? `On your PC: restart VibeSquad, then tap ${btn} here.`
            : "Home Wi-Fi pairing needs a VibeSquad restart on this PC.",
        rePairNote: RE_PAIR_AFTER_RESTART,
        alt: relayAlt,
      };
    }
    return {
      ...none,
      detail:
        surface === "phone"
          ? `On your PC: restart VibeSquad, then tap ${btn} here.`
          : "Restart VibeSquad on this PC.",
      rePairNote: RE_PAIR_AFTER_RESTART,
    };
  }

  if (action === "restart-listener") {
    const rePair = caMismatch ? RE_PAIR_AFTER_RESTART : null;
    if (hasMeshnet && !hasLan) {
      return {
        ...none,
        detail: `Home Wi-Fi pairing needs a VibeSquad restart ${onPc}. Phone pairing over NordVPN Meshnet works now; no need to wait.`,
        rePairNote: rePair,
        alt: hasRelay ? "The relay link below works too." : null,
      };
    }
    if (hasLan && !hasMeshnet) {
      return {
        ...none,
        lead: "Pairing works now.",
        detail:
          surface === "phone"
            ? "Meshnet pairing starts after VibeSquad is restarted on your PC."
            : "Restart VibeSquad on this PC to start Meshnet pairing.",
        rePairNote: rePair,
        alt: lanAlt,
      };
    }
    if (hasLan && hasMeshnet) {
      return {
        ...none,
        lead: "Pairing works now.",
        detail: `Restart VibeSquad ${onPc} to finish starting direct pairing.`,
        rePairNote: rePair,
        alt: hasRelay ? "The relay link below works too." : null,
      };
    }
    if (hasRelay) {
      return {
        ...none,
        detail:
          surface === "phone"
            ? `Direct pairing is waiting for a restart. On your PC, restart VibeSquad, then tap ${btn} here.`
            : "Restart VibeSquad on this PC to start direct pairing again.",
        rePairNote: rePair,
        alt: relayAlt,
      };
    }
    return {
      ...none,
      detail:
        surface === "phone"
          ? `Direct pairing is waiting for a restart. On your PC, restart VibeSquad, then tap ${btn} here.`
          : "Restart VibeSquad on this PC to start direct pairing again.",
      rePairNote: rePair,
    };
  }

  if (action === "ca-key-problem") {
    if (hasLan && !hasMeshnet) {
      return {
        ...none,
        lead: "Pairing works now.",
        detail: `${pcPoss[0].toUpperCase()}${pcPoss.slice(1)} phone security key is damaged, so NordVPN Meshnet pairing can't be updated until it's replaced.`,
        alt: hasRelay ? "Home Wi-Fi and the relay link below work now." : "Home Wi-Fi works now.",
        commandLabel: FIX_MESHNET_LATER,
        commandLead: cmdLead,
        command: TLS_RENEW_COMMAND,
        rePairNote: RE_PAIR_AFTER_RESTART,
        backupNote,
      };
    }
    if (hasMeshnet && !hasLan) {
      return {
        ...none,
        lead: cmdLead,
        command: TLS_RENEW_COMMAND,
        detail: `${pcPoss[0].toUpperCase()}${pcPoss.slice(1)} phone security key is damaged, so new phones can't pair over home Wi-Fi.`,
        rePairNote: RE_PAIR_AFTER_RESTART,
        alt: hasRelay ? "NordVPN Meshnet and the relay link below work now." : "NordVPN Meshnet works now.",
        backupNote,
      };
    }
    if (hasLan && hasMeshnet) {
      return {
        ...none,
        lead: cmdLead,
        command: TLS_RENEW_COMMAND,
        detail: `${pcPoss[0].toUpperCase()}${pcPoss.slice(1)} phone security key is damaged, so pairing addresses can't be updated until it's replaced.`,
        rePairNote: RE_PAIR_AFTER_RESTART,
        alt: hasRelay ? "Home Wi-Fi, NordVPN Meshnet, and the relay link below work now." : "Home Wi-Fi and NordVPN Meshnet work now.",
        backupNote,
      };
    }
    const scope = directRefused ? "can't pair directly" : "can't pair over home Wi-Fi";
    const detail = `${pcPoss[0].toUpperCase()}${pcPoss.slice(1)} phone security key is damaged, so new phones ${scope}.`;
    return {
      ...none,
      lead: cmdLead,
      command: TLS_RENEW_COMMAND,
      detail,
      rePairNote: RE_PAIR_AFTER_RESTART,
      alt: relayAlt,
      backupNote,
    };
  }

  if (action === "unverified" && directRefused) {
    const where = surface === "phone" ? "in a terminal on your PC" : "in a terminal";
    return {
      ...none,
      lead: `Direct pairing couldn't start ${onPc}.`,
      command: TLS_SHOW_COMMAND,
      secondaryCommand: TLS_RENEW_COMMAND,
      detail: `Run ${TLS_SHOW_COMMAND} ${where} to see why; ${TLS_RENEW_COMMAND} replaces the certificate (phones pair again).`,
      alt: relayAlt,
    };
  }

  // Fallback for unverified (non-refused) or unknown action: never call a working path unavailable.
  if (hasMeshnet && hasLan) {
    return {
      ...none,
      lead: "Pairing works now.",
      detail: hasRelay ? "Home Wi-Fi, NordVPN Meshnet, and the relay link below work now." : "Home Wi-Fi and NordVPN Meshnet work now.",
    };
  }
  if (hasMeshnet) {
    return {
      ...none,
      detail: hasRelay
        ? `Home Wi-Fi pairing isn't available ${onPc} right now. Use NordVPN Meshnet or the relay link below for now.`
        : `Home Wi-Fi pairing isn't available ${onPc} right now. Use NordVPN Meshnet instead.`,
    };
  }
  if (hasLan) {
    return {
      ...none,
      detail: hasRelay
        ? `NordVPN Meshnet pairing isn't available ${onPc} right now. Use Home Wi-Fi or the relay link below for now.`
        : `NordVPN Meshnet pairing isn't available ${onPc} right now. Use Home Wi-Fi instead.`,
    };
  }
  if (hasRelay) {
    return { ...none, detail: "Home Wi-Fi pairing isn't available right now.", alt: relayAlt };
  }
  if (action === "unverified") {
    return {
      ...none,
      detail:
        surface === "phone"
          ? `Home Wi-Fi pairing isn't available right now because your PC's pairing setup couldn't be verified. Tap ${btn} here to try again; if it stays, check your PC's network connection or turn NordVPN Meshnet on.`
          : "Home Wi-Fi pairing isn't available right now because this PC's pairing setup couldn't be verified. Close and reopen this window; if it stays, check your network connection or turn NordVPN Meshnet on.",
    };
  }
  if (surface === "modal" && step) {
    return { ...none, detail: step };
  }
  return {
    ...none,
    detail:
      surface === "phone"
        ? `Home Wi-Fi pairing isn't available right now. Tap ${btn} here to try again; if it stays, check your PC's network connection.`
        : "Home Wi-Fi pairing isn't available right now. Close and reopen this window; if it stays, check your network connection.",
  };
}

/**
 * Plain-language notice when Home Wi-Fi isn't covered by the PC's current certificate (no "certificate phones trust" jargon).
 * Chooses wording by surface ("modal" vs "phone") from the server's structured `lanCertAction` state — never by string-replacing
 * sentences.
 */
export function formatLanCertNotice(input: LanCertNoticeInput): string {
  const parts = lanCertNoticeParts(input);
  if (parts.secondaryCommand) {
    return [parts.lead, parts.detail, parts.alt].filter(Boolean).join(" ");
  }
  if (parts.commandLabel && parts.command) {
    const cmdLine = `${parts.commandLabel} ${parts.commandLead ?? ""} ${parts.command}.`.replace(/\s+/g, " ");
    return [parts.lead, parts.detail, parts.alt, cmdLine, parts.rePairNote, parts.backupNote].filter(Boolean).join(" ");
  }
  const head = parts.command ? `${parts.lead} ${parts.command}.` : parts.lead;
  return [head, parts.detail, parts.rePairNote, parts.alt, parts.backupNote].filter(Boolean).join(" ");
}

/** Label for the pairing banner's re-check button when no direct network is usable. */
export function lanCertRetryLabel(action: LanCertAction | string | null | undefined): string {
  if (action === "lan-off" || action === "starting") return "Check again";
  if (
    action === "restart-listener" ||
    action === "meshnet-new" ||
    action === "meshnet-ip-changed" ||
    action === "meshnet-uncovered" ||
    action === "lan-uncovered" ||
    action === "restart" ||
    action === "turn-on-meshnet" ||
    action === "ca-key-problem"
  ) {
    return "I've restarted, check again";
  }
  return "Retry";
}

/** Heading for the pairing notice banner; distinguishes partial availability from total failure. */
export function lanCertHeading({
  lanCertAction,
  lanCertBlocked = false,
  hasLan = false,
  hasMeshnet = false,
  hasRelay = false,
  directRefused = false,
}: {
  lanCertAction?: LanCertAction | string | null;
  lanCertBlocked?: boolean;
  hasLan?: boolean;
  hasMeshnet?: boolean;
  hasRelay?: boolean;
  directRefused?: boolean;
}): string {
  const action = normalizeLanCertAction(lanCertAction);
  if (action === "starting") {
    if (hasLan && hasMeshnet) return "Starting up · Pairing works";
    if (hasLan) return "Starting up · Home Wi-Fi works";
    if (hasMeshnet) return "Starting up · Meshnet works";
    return hasRelay ? "Starting up · Relay works" : "STARTING UP";
  }
  if (action === "unverified" && directRefused) {
    return hasRelay ? "Direct pairing couldn't start · Relay works" : "PHONE PAIRING UNAVAILABLE";
  }
  if (action === "ca-key-problem") {
    if (hasLan && hasMeshnet) return "Phone security key damaged · Pairing works";
    if (hasLan) return "Phone security key damaged · Home Wi-Fi works";
    if (hasMeshnet) return "Phone security key damaged · Meshnet works";
    if (hasRelay) return "Phone security key damaged · Relay works";
    return "Phone security key damaged";
  }
  if (action === "lan-off") {
    return hasRelay ? "Direct pairing off · Relay works" : "DIRECT PAIRING OFF";
  }
  if (action === "meshnet-new") {
    return hasLan
      ? "Meshnet needs a restart · Home Wi-Fi works"
      : hasRelay
        ? "Meshnet needs a restart · Relay works"
        : "PHONE PAIRING UNAVAILABLE";
  }
  if (action === "meshnet-ip-changed") {
    return hasLan
      ? "Meshnet address changed · Home Wi-Fi works"
      : hasRelay
        ? "Meshnet address changed · Relay works"
        : "PHONE PAIRING UNAVAILABLE";
  }
  if (action === "meshnet-uncovered") {
    return hasLan
      ? "Meshnet needs renewal · Home Wi-Fi works"
      : hasRelay
        ? "Meshnet needs renewal · Relay works"
        : "PHONE PAIRING UNAVAILABLE";
  }
  if (action === "lan-uncovered") {
    return hasMeshnet
      ? "Home Wi-Fi needs renewal · Meshnet works"
      : hasRelay
        ? "Home Wi-Fi needs renewal · Relay works"
        : "PHONE PAIRING UNAVAILABLE";
  }
  if (action === "restart") {
    if (hasLan && hasMeshnet) return "Pairing needs a restart · Pairing works";
    if (hasMeshnet && !hasLan) return "Home Wi-Fi needs a restart · Meshnet works";
    if (hasLan && !hasMeshnet) return "Meshnet needs a restart · Home Wi-Fi works";
    if (hasRelay) return "Home Wi-Fi needs a restart · Relay works";
    return "PHONE PAIRING UNAVAILABLE";
  }
  if (action === "restart-listener") {
    if (hasLan && hasMeshnet) return "Direct pairing needs a restart · Pairing works";
    if (!hasMeshnet && hasLan) return "Meshnet needs a restart · Home Wi-Fi works";
    if (!hasLan && hasMeshnet) return "Home Wi-Fi needs a restart · Meshnet works";
    if (hasRelay) return "Direct pairing needs a restart · Relay works";
    return "PHONE PAIRING UNAVAILABLE";
  }
  if (action === "turn-on-meshnet") {
    return hasMeshnet || hasRelay ? "HOME WI-FI UNAVAILABLE" : "PHONE PAIRING UNAVAILABLE";
  }
  if (action === "unverified" && !directRefused) {
    return hasMeshnet || hasRelay ? "HOME WI-FI UNAVAILABLE" : "PHONE PAIRING UNAVAILABLE";
  }
  if (lanCertBlocked) {
    return hasMeshnet || hasRelay ? "HOME WI-FI UNAVAILABLE" : "PHONE PAIRING UNAVAILABLE";
  }
  return "NO NETWORK AVAILABLE";
}
