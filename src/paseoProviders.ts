// Provider catalog wrappers. Everything reads /__vibesquad/providers* (server/providers-catalog.mjs); no daemon.
import { cachedLoader } from "./cachedLoad";
import type { CatalogMode, CatalogModel, CatalogProvider } from "./paseoProvidersLogic";

export type ProvidersAvailable = { providers: CatalogProvider[] };
export type ProviderModelsPayload = { models: CatalogModel[]; error?: string | null };
export type ProviderModesPayload = { modes: CatalogMode[]; error?: string | null };

const BASE = "/__vibesquad/providers";

async function catalogGet<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `providers ${res.status}`);
  return body as T;
}

export const listAvailableProviders = () => catalogGet<ProvidersAvailable>("");
export interface OfferedModels { models: { id: string; label: string; source?: string }[]; probed: boolean; source: "probe" | "cache" | "static"; at: number | null; error?: string }
/** Offered models per provider; refresh=true re-runs the CLI probe (`agy models`) server-side. */
export const loadOfferedModels = (refresh = false) => catalogGet<{ ok: boolean; providers: Record<string, OfferedModels> }>(`/offered-models${refresh ? "?refresh=1" : ""}`);
export const listProviderModels = (provider: string) => catalogGet<ProviderModelsPayload>(`/models?provider=${encodeURIComponent(provider)}`);
export const listProviderModes = (provider: string) => catalogGet<ProviderModesPayload>(`/modes?provider=${encodeURIComponent(provider)}`);

export type RoutingMode = "active" | "manual-only" | "off";

export interface RoutingModel {
  id: string;
  label: string;
  registryStatus: string;
  registryCeiling: RoutingMode;
  configuredMode: RoutingMode;
  effectiveMode: RoutingMode;
  tiers: string[];
  bestRoles: { role: string; stakes: string; thinking: string | null }[];
  guestCapable: boolean;
}

export interface RoutingProvider {
  id: string;
  label: string;
  kind: "provider" | "pool";
  runner?: string;
  family?: string;
  mode: RoutingMode;
  effectiveMode: RoutingMode;
  models: RoutingModel[];
}

export interface ProviderRoutingModes {
  ok: true;
  providers: RoutingProvider[];
  modes: Record<string, RoutingMode>;
  modelModes: Record<string, RoutingMode>;
  disabled: string[];
}

export interface RoutingModeUpdate {
  target: "provider" | "model";
  id: string;
  mode: RoutingMode;
}

function checkedRoutingModes(body: ProviderRoutingModes): ProviderRoutingModes {
  if (!Array.isArray(body?.providers)) throw new Error("Invalid routing modes response");
  return body;
}

export const fetchProviderModes = () => catalogGet<ProviderRoutingModes>("/modes").then(checkedRoutingModes);

export async function updateProviderMode(update: RoutingModeUpdate): Promise<ProviderRoutingModes> {
  const res = await fetch(`${BASE}/modes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(update),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `Routing modes HTTP ${res.status}`);
  return checkedRoutingModes(body as ProviderRoutingModes);
}

export interface RunnerProviderSettings {
  enabled?: boolean;
  models?: string[];
  modes?: string[];
  defaultModel?: string;
  defaultMode?: string;
}
export interface RunnerSettings { providers: Record<string, RunnerProviderSettings> }

export const loadRunnerSettings = () => catalogGet<{ ok: boolean; path: string; runner: RunnerSettings }>("/settings");
export async function saveRunnerSettings(runner: { providers: Record<string, RunnerProviderSettings | null> }) {
  const res = await fetch(`${BASE}/settings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runner }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `settings ${res.status}`);
  return (body as { runner: RunnerSettings }).runner;
}

/** B2: `providers.disabled` of ~/.vibesquad/profiles.json: providers no role chain may route to (permanent, like a cap). */
export async function loadDisabledProviders(): Promise<string[]> {
  const body = await (await fetch(`${BASE}/disabled`)).json().catch(() => ({}));
  return Array.isArray((body as { disabled?: string[] }).disabled) ? (body as { disabled: string[] }).disabled : [];
}
export async function saveDisabledProviders(disabled: string[]): Promise<string[]> {
  const res = await fetch(`${BASE}/disabled`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ disabled }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `disabled ${res.status}`);
  return (body as { disabled: string[] }).disabled;
}

export interface UsageTotals { turns: number; costUsd: number }
export interface RunnerUsage {
  note: string;
  files: number;
  totals: UsageTotals;
  byProvider: (UsageTotals & { provider: string })[];
  byModel: (UsageTotals & { model: string })[];
  byLane: (UsageTotals & { lane: string })[];
  byDay: (UsageTotals & { day: string })[];
}
/** Shared by the sidebar poll, the runner-up refetch and the settings chip: one in-flight call, reused for 30s (idea-239).
 * Uses ?summary=1 (~52KB) instead of the full 12MB+ usage payload. */
export const loadRunnerUsage: (force?: boolean) => Promise<RunnerUsage> = cachedLoader(() => catalogGet<RunnerUsage>("/usage?summary=1"), 30_000);
