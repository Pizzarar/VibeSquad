// @Dra wireframe-store: thin client for /__vibesquad/wireframes (owner-only, same-origin). Mirrors src/mockApi.ts.
import { parseWireframeRecord, type PutWireframePrecondition, type ScreenData, type WireframeRecord } from "./wireframeStationLogic";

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
    const current = data?.current == null ? null : parseWireframeRecord(data.current);
    throw new WireframeConflictError(data?.message || "Screen was updated elsewhere", current);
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
  const rec = parseWireframeRecord(data);
  if (!rec) throw new WireframeApiError(res.status, "INVALID_RECORD", "Server returned malformed wireframe record");
  return rec;
}

export async function putWireframe(
  project: string,
  screenId: string,
  data: ScreenData,
  opts: PutWireframePrecondition,
  f?: typeof fetch,
): Promise<WireframeRecord> {
  if (opts?.expectedVersion === undefined && (typeof opts?.expectedEtag !== "string" || !opts.expectedEtag)) {
    throw new WireframeApiError(428, "PRECONDITION_REQUIRED", "PUT requires expectedVersion or expectedEtag");
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.expectedEtag) headers["if-match"] = `"${opts.expectedEtag}"`;
  const raw = await call<unknown>(
    `${BASE}/${encodeURIComponent(screenId)}`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        project,
        data,
        ...(opts.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : null),
        ...(opts.expectedEtag !== undefined && opts.expectedEtag !== null ? { expectedEtag: opts.expectedEtag } : null),
      }),
    },
    f,
  );
  const rec = parseWireframeRecord(raw);
  if (!rec) throw new WireframeApiError(200, "INVALID_RECORD", "Server returned malformed wireframe record");
  return rec;
}
