import { statSync } from "node:fs";
import { resolve } from "node:path";
import { confineReq, resolveInCwd } from "../file-search.mjs";
import { scanBlueprint } from "./scanner.mjs";

export async function handleBlueprintApi(req, res, roots, sendJson) {
  const fail = (status, error) => sendJson(res, status, { ok: false, error });
  if (req.method !== "GET") return fail(405, "method not allowed");
  const { searchParams } = new URL(req.url, "http://x");
  const project = searchParams.get("project");
  if (!project || /[/\\:\p{Cc}]/u.test(project) || project.startsWith(".") || project.includes("..") ||
      project.endsWith(".") || project !== project.trim() || project.toLowerCase() === "node_modules") {
    return fail(400, "invalid project");
  }
  const cwd = searchParams.get("cwd");
  const confined = await confineReq(cwd, roots);
  if (confined.error) return fail(confined.status ?? 400, confined.error);
  if (resolve(cwd) !== confined.cwd) return fail(403, "cwd is not a known agent or team path");
  const rawFolder = searchParams.get("folder");
  let folder;
  if (rawFolder) {
    const resolved = resolveInCwd(confined.cwd, rawFolder);
    if (resolved.error) return fail(resolved.status ?? 400, resolved.error);
    if (resolved.rel && resolved.rel !== ".") {
      try {
        if (!statSync(resolved.real).isDirectory()) return fail(400, "folder is not a directory");
      } catch {
        return fail(404, "not found");
      }
      folder = resolved.rel;
    }
  }
  let graph;
  try {
    graph = scanBlueprint(confined.cwd, { refresh: searchParams.get("refresh") === "1", folder });
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP", "EINVAL"].includes(error.code)) return fail(400, error.code === "EINVAL" ? "invalid folder" : "cwd is not a directory");
    if (["EACCES", "EPERM"].includes(error.code)) return fail(403, "cwd is not allowed");
    throw error;
  }
  return sendJson(res, 200, graph);
}
