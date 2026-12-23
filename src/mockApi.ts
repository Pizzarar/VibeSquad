// @Dra M3b1: thin client for /__vibesquad/mock-artifacts (owner-only, same-origin).
import type { MockVersion, UiPackScreen } from "./mockArtifactView";
import type { WireframeSpec } from "./wireframeSpec";

const BASE = "/__vibesquad/mock-artifacts";
async function call<T>(url: string, body?: unknown, f: typeof fetch = fetch): Promise<T> {
  const res = await f(url, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  let data: any = null;
  try { data = await res.json(); } catch { /* non-JSON error page */ }
  if (!res.ok || !data?.ok) throw new Error(data?.message || data?.error || `Request failed (${res.status})`);
  return data as T;
}
export const createMock = (project: string, html: string, title?: string, f?: typeof fetch) =>
  call<{ artifactId: string; version: number }>(BASE, { project, html, title }, f);
export const addMockVersion = (project: string, id: string, html: string, f?: typeof fetch) =>
  call<{ artifactId: string; version: number }>(`${BASE}/${encodeURIComponent(id)}/versions`, { project, html }, f);
export const listMockVersions = async (project: string, id: string, f?: typeof fetch) =>
  (await call<{ versions: MockVersion[] }>(`${BASE}/${encodeURIComponent(id)}/versions?project=${encodeURIComponent(project)}`, undefined, f)).versions;
export const getMock = (project: string, id: string, version: number, f?: typeof fetch) =>
  call<MockVersion>(`${BASE}/${encodeURIComponent(id)}?project=${encodeURIComponent(project)}&version=${version}`, undefined, f);
export const pinMock = (project: string, id: string, version: number, spec: WireframeSpec, f?: typeof fetch) =>
  call<{ file: string; version: number }>(`${BASE}/${encodeURIComponent(id)}/pin`, { project, version, spec }, f);

// @Dra M3b2: seat-backed create/riff (server spawns a short-lived seat; can take minutes, server caps at ~5 min).
export const createMockFromSpec = (project: string, spec: string, title?: string, f?: typeof fetch) =>
  call<{ artifactId: string; version: number }>(`${BASE}/from-spec`, { project, spec, title }, f);
export const riffMock = (project: string, id: string, instruction: string, spec?: string, version?: number, f?: typeof fetch) =>
  call<{ artifactId: string; version: number }>(`${BASE}/${encodeURIComponent(id)}/riff`, { project, instruction, spec, version }, f);

// L1: list captured screens and start a mock from one.
export const listUiPackScreens = async (project: string, f?: typeof fetch): Promise<UiPackScreen[]> => {
  const res = await call<{ screens?: UiPackScreen[] }>(`${BASE}/screens?project=${encodeURIComponent(project)}`, undefined, f);
  return Array.isArray(res.screens) ? res.screens : [];
};
export const createMockFromScreen = (project: string, screenId: string, f?: typeof fetch) =>
  call<{ artifactId: string; version: number; screenId?: string }>(`${BASE}/from-screen`, { project, screenId }, f);
