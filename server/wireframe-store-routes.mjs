// Pure HTTP handlers over server/wireframe-store.mjs (mirroring server/mock-artifacts-routes.mjs).
// Each handler returns { status, body, headers? } and never throws.
import { isFileLockError } from "./file-lock.mjs";
import {
  WireframeStoreError, getWireframe, listWireframes, putWireframe,
} from "./wireframe-store.mjs";

const STATUS = {
  INVALID_PROJECT: 400,
  INVALID_SCREEN_ID: 400,
  INVALID_STORE_PATH: 400,
  INVALID_VERSION: 400,
  INVALID_JSON: 400,
  SCREEN_NOT_FOUND: 404,
  CONFLICT: 409,
  SCREEN_TOO_LARGE: 413,
  INVALID_DATA: 422,
  PRECONDITION_REQUIRED: 428,
};

const ok = (body, status = 200, headers = undefined) => (headers ? { status, body, headers } : { status, body });
const err = (e) => {
  if (e instanceof WireframeStoreError) {
    const body = { error: e.code, message: e.message };
    if (e.code === "CONFLICT" && "current" in e) body.current = e.current;
    return { status: STATUS[e.code] ?? 400, body };
  }
  if (isFileLockError(e)) {
    return { status: 503, body: { error: "STORE_BUSY", message: "Wireframe store is busy; please retry" } };
  }
  return { status: 500, body: { error: "INTERNAL", message: String(e?.message ?? e) } };
};
async function guard(fn) { try { return await fn(); } catch (e) { return err(e); } }

export const listWireframesHandler = (project, options) =>
  guard(async () => ok({ screens: listWireframes(project, options) }));

export const getWireframeHandler = (project, screenId, options) =>
  guard(async () => {
    const found = getWireframe(project, screenId, options);
    if (!found) return err(new WireframeStoreError("SCREEN_NOT_FOUND", "Unknown wireframe screen"));
    return ok(found, 200, { etag: `"${found.etag}"` });
  });

export const putWireframeHandler = (project, screenId, { data, expectedVersion, expectedEtag, ifMatch } = {}, options) =>
  guard(async () => {
    const saved = await putWireframe(project, screenId, data, { expectedVersion, expectedEtag, ifMatch }, options);
    return ok(saved, saved.version === 1 ? 201 : 200, { etag: `"${saved.etag}"` });
  });
