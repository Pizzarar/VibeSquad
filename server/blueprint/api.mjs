import { resolve } from "node:path";
import { confineReq } from "../file-search.mjs";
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
  let graph;
  try {
    graph = scanBlueprint(confined.cwd, { refresh: searchParams.get("refresh") === "1" });
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return fail(400, "cwd is not a directory");
    if (["EACCES", "EPERM"].includes(error.code)) return fail(403, "cwd is not allowed");
    throw error;
  }
  return sendJson(res, 200, graph);
}
