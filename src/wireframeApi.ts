// @Dra wireframe-store: thin client for /__vibesquad/wireframes (owner-only, same-origin). Mirrors src/mockApi.ts.
import type { ScreenData, WireframeRecord } from "./wireframeStationLogic";

const BASE = "/__vibesquad/wireframes";

export type WireframeSummary = {
  screenId: string;
  name: string;
  cols: number;
  rows: number;
  version: number;
  etag: string;
  updatedAt: string;
  pinned: boolean;
  boxCount: number;
};

export class WireframeApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "WireframeApiError";
    this.status = status;
    this.code = code;
  }
}

export class WireframeConflictError extends WireframeApiError {
  current: WireframeRecord | null;
  constructor(message: string, current: WireframeRecord | null) {
    super(409, "CONFLICT", message);
    this.name = "WireframeConflictError";
    this.current = current;
  }
}

async function call<T>(url: string, init?: RequestInit, f: typeof fetch = fetch): Promise<T> {
  const res = await f(url, init);
  let data: any = null;
  try { data = await res.json(); } catch { /* non-JSON error page */ }
  if (res.status === 409 && data?.error === "CONFLICT") {
    throw new WireframeConflictError(data?.message || "Screen was updated elsewhere", data?.current ?? null);
  }
  if (!res.ok || !data?.ok) {
    throw new WireframeApiError(res.status, data?.error || "REQUEST_FAILED", data?.message || data?.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export const listWireframes = async (project: string, f?: typeof fetch): Promise<WireframeSummary[]> =>
  (await call<{ screens: WireframeSummary[] }>(`${BASE}?project=${encodeURIComponent(project)}`, undefined, f)).screens;

export async function getWireframe(project: string, screenId: string, f: typeof fetch = fetch): Promise<WireframeRecord | null> {
  const res = await f(`${BASE}/${encodeURIComponent(screenId)}?project=${encodeURIComponent(project)}`);
  let data: any = null;
  try { data = await res.json(); } catch { /* non-JSON error page */ }
  if (res.status === 404 && data?.error === "SCREEN_NOT_FOUND") return null;
  if (!res.ok || !data?.ok) {
    throw new WireframeApiError(res.status, data?.error || "REQUEST_FAILED", data?.message || data?.error || `Request failed (${res.status})`);
  }
  return {
    screenId: data.screenId,
    version: data.version,
    etag: data.etag,
    updatedAt: data.updatedAt,
    data: data.data,
  };
}

export const putWireframe = (
  project: string,
  screenId: string,
  data: ScreenData,
  opts?: { expectedVersion?: number; expectedEtag?: string | null },
  f?: typeof fetch,
): Promise<WireframeRecord> => {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts?.expectedEtag) headers["if-match"] = `"${opts.expectedEtag}"`;
  return call<WireframeRecord>(
    `${BASE}/${encodeURIComponent(screenId)}`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        project,
        data,
        ...(opts?.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : null),
        ...(opts?.expectedEtag !== undefined && opts.expectedEtag !== null ? { expectedEtag: opts.expectedEtag } : null),
      }),
    },
    f,
  );
};
