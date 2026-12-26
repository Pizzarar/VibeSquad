export const LOCAL_TOKEN_HEADER: string;
export const LOCAL_TOKEN_FILE: string;
export const SERVER_DISCOVERY_FILE: string;
export const SERVER_RECONNECT_DELAYS_MS: readonly number[];
export function localTokenPath(home?: string): string;
export function readServerPort(home?: string): number | null;
export function makeServerPortResolver(opts?: {
  port?: number;
  env?: Record<string, string | undefined>;
  home?: string | (() => string | null | undefined) | null;
  fallbackPort?: number;
  allowEnvPort?: boolean;
  readDiscovery?: boolean;
}): () => number;
export function isConnRefusedError(e: unknown): boolean;
export function retryOnConnRefused<T>(
  fn: (attempt: number) => Promise<T>,
  opts?: { delaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> },
): Promise<T>;
export function readLocalToken(file?: string): string | null;
export function localTokenHeaders(file?: string): Record<string, string>;
export function ensureLocalToken(file?: string): string;
export function requestLocalLoginUrl(opts?: {
  port?: number;
  resolvePort?: () => number;
  file?: string;
  timeoutMs?: number;
  retry?: boolean;
}): Promise<string>;
