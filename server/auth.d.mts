import type { IncomingMessage, ServerResponse } from "node:http";
import type { NetworkInterfaceInfo } from "node:os";
import type { Duplex } from "node:stream";

export const DEVICE_COOKIE: string;
export const UNPAIRED_MESSAGE: string;

export function tlsDir(): string;
/** A networkInterfaces()-shaped snapshot (netConfig passes one, idea-518). */
export type NetInterfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;
export function detectLanIp(interfaces?: NetInterfaces | null, env?: NodeJS.ProcessEnv): string | null;
export function detectMeshnetIp(interfaces?: NetInterfaces | null, env?: NodeJS.ProcessEnv): string | null;
export function netConfig(): {
  port: number;
  meshnetIp: string | null;
  meshnetHost: string;
  lanIp: string | null;
};
export function hasDistIndex(rootDir?: string): boolean;
export function getAuthStatus(rootDir?: string): {
  ok: boolean;
  hostLabel: string;
  headless: boolean;
  restartRequest: { id: string | null; state: string; windowAt: string | null; deadlineAt: string | null; summary: string } | null;
  port: number;
  meshnetIp: string | null;
  meshnetHost: string;
  lanIp: string | null;
  detectLanIp: string | null;
  lanCertCovered: boolean;
  lanCertReason: string | null;
  distReady: boolean;
  caFingerprint: { full: string | null; short: string | null };
  lanCaFingerprint?: { full: string | null; short: string | null };
  lanCaMode?: "primary" | "lan";
  lanHttpsUrl: string | null;
  lanCaUrl: string | null;
  lanDesktopInstallerUrl: string | null;
  meshnetHttpsUrl: string | null;
  caHttpUrl: string | null;
  desktopSetupHttpUrl: string | null;
};
export function openssl(args: string[], cwd?: string): string;
export function ensureTls(
  cfg?: {
    meshnetIp?: string | null;
    meshnetHost?: string;
    lanIp?: string | null;
  },
  opts?: {
    opensslFn?: (args: string[], cwd?: string) => string;
    renameFn?: (oldPath: string, newPath: string) => void;
  },
): {
  key: Buffer;
  cert: Buffer;
  ca: Buffer;
};
export interface TlsInfo {
  dir: string;
  caFile: string;
  exists: boolean;
  usable: boolean;
  fingerprint: { full: string | null; short: string | null };
  validTo: string | null;
  metaStatus: string;
  stored: { host: string; ip: string; lanIp: string; v: number; ambiguous?: boolean } | null;
  constraints: { dns: string[]; ips: string[] } | null;
  live: { host: string; ip: string; lanIp: string };
  drift: string[];
  leaf: { exists: boolean; san: string | null };
}
export function inspectTls(
  cfg?: {
    meshnetIp?: string | null;
    meshnetHost?: string;
    lanIp?: string | null;
  },
  opts?: { opensslFn?: (args: string[], cwd?: string) => string },
): TlsInfo;
export function renewTls(
  cfg?: {
    meshnetIp?: string | null;
    meshnetHost?: string;
    lanIp?: string | null;
  },
  opts?: {
    opensslFn?: (args: string[], cwd?: string) => string;
    renameFn?: (oldPath: string, newPath: string) => void;
  },
): TlsInfo;
export function getTls(): { key: Buffer; cert: Buffer; ca: Buffer };
export function invalidateLanTlsCache(): void;
export function getLanTls(opts?: {
  lanIp?: string | null;
  primaryTls?: { key: Buffer; cert: Buffer; ca: Buffer };
  opensslFn?: (args: string[], cwd?: string) => string;
  renameFn?: (oldPath: string, newPath: string) => void;
  fsyncFn?: (fd: number, path?: string) => void;
  nowMs?: number;
  invalidate?: boolean;
}): {
  key: Buffer;
  cert: Buffer;
  ca: Buffer;
  caFingerprint: { full: string | null; short: string | null };
  mode: "primary" | "lan";
  lanIp: string | null;
};
export function setLanTlsRefused(err: unknown): void;
export function setLanListeningState(state: { enabled: boolean; starting?: boolean; ips?: string[] } | null): number;
export function setLanStarting(starting: boolean, gen?: number): boolean;
export function isLanStarting(): boolean;
export function recordLanIpListening(
  ip: string,
  owner: unknown,
  gen?: number,
  caPem?: Buffer | string | null,
  listenerMeta?: { mode?: "primary" | "lan"; certPem?: Buffer | string | null; caFingerprint?: { full: string | null; short: string | null } | null },
): boolean;
export function getBoundListenerInfo(ip: string): {
  owner: unknown;
  mode: "primary" | "lan";
  caPem: Buffer | string | null;
  certPem: Buffer | string | null;
  caFingerprint: { full: string | null; short: string | null } | null;
} | null;
export function dropLanIpListening(ip: string, owner?: unknown, gen?: number): boolean;
export function isIpListening(ip: string | null | undefined): boolean;
export function isTlsRefused(): boolean;
export function isLanDisabled(): boolean;
export function checkServedCa(): { status: "unloaded" | "match" | "mismatch" | "unknown"; diskUnreadable?: boolean; reason: string | null; fp: { full: string | null; short: string | null } | null };
export function isServedCaCurrent(): boolean;
export function resetTlsCacheForTest(): void;
export function lanCertCoverage(
  lanIp: string | null | undefined,
  meshnetIp?: string | null,
  opts?: { certPem?: Buffer | string | null; includeOldIp?: boolean },
): { covered: boolean; reason: string | null; oldIp: string | null };
export function meshnetCertCoverage(
  meshnetIp: string | null | undefined,
  opts?: { certPem?: Buffer | string | null; includeOldIp?: boolean },
): { covered: boolean; reason: string | null; oldIp: string | null };
export function caCrtPem(): Buffer | null;
export function caFingerprint(): { full: string | null; short: string | null };
export function parseCookies(header?: string): Record<string, string>;
export function authenticate(req: IncomingMessage): {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string;
  tokenHash: string;
} | null;
export function isLocal(req: IncomingMessage): boolean;
export const LOCAL_COOKIE: string;
export const READ_ONLY_ERROR: string;
export function getLocalToken(): string;
export function hasLocalTokenHeader(req: IncomingMessage): boolean;
export function mintLocalLoginNonce(ttlMs?: number): string;
export function resetLocalLoginNoncesForTest(): void;
export function handleLocalLoginNonce(req: IncomingMessage, res: ServerResponse): void;
export function lockDownVibesquadHome(deps?: Record<string, unknown>): void;
export function resetLocalTokenForTest(): void;
export function hasLocalToken(req: IncomingMessage): boolean;
export function isLocalOwner(req: IncomingMessage): boolean;
export function handleLocalLogin(req: IncomingMessage, res: ServerResponse): void;
export function trackSocket(deviceId: string, socket: Duplex): void;
export function revokeDevice(id: string, opts?: { timeoutMs?: number }): string[];
export function revokeDeviceAsync(id: string, opts?: { timeoutMs?: number }): Promise<string[]>;
export function htmlPage(title: string, message: string): string;
export function sendUnpaired(req: IncomingMessage, res: ServerResponse): void;
export const CROSS_SITE_ERROR: string;
export function ownOrigin(req: IncomingMessage): string | null;
export function cookieOriginRefusal(req: IncomingMessage): string | null;
export function cookieWriteRefusal(req: IncomingMessage): string | null;
export function cookieReadOriginRefusal(req: IncomingMessage): string | null;
export function originRefusal(req: IncomingMessage): string | null;
export function sendCrossSiteRefused(req: IncomingMessage, res: ServerResponse): void;
export function handleCaCrt(req: IncomingMessage, res: ServerResponse, opts?: { caPem?: Buffer | string | null }): void;
export function pairFpQuery(fp?: { full: string | null; short: string | null }): string;
export function handlePairStart(req: IncomingMessage, res: ServerResponse): Promise<void>;
export function handlePairRedeem(req: IncomingMessage, res: ServerResponse): Promise<void>;
export function handleDevices(req: IncomingMessage, res: ServerResponse): void;
export function handleRevoke(
  req: IncomingMessage,
  res: ServerResponse,
  readBody: (req: IncomingMessage) => Promise<any>,
): Promise<void>;
