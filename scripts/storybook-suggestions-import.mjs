#!/usr/bin/env node
// Import a validated V13 Storybook suggestions JSON file into a running VibeSquad server via
// POST /api/storybook/:project/suggestions. Never edits ~/.vibesquad directly.
// Usage: node scripts/storybook-suggestions-import.mjs <file> [--project efi] [--port 4180]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateSuggestionsFile } from "../server/storybook/suggestions.mjs";
import { fetchWithLocalToken, localTokenPath } from "../server/local-token.mjs";

function parseArgs(argv) {
  let file = null;
  let project = null;
  let port = Number(process.env.VIBESQUAD_PORT || 4180);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--project" && argv[i + 1]) { project = argv[++i]; continue; }
    if (a.startsWith("--project=")) { project = a.slice("--project=".length); continue; }
    if (a === "--port" && argv[i + 1]) { port = Number(argv[++i]); continue; }
    if (a.startsWith("--port=")) { port = Number(a.slice("--port=".length)); continue; }
    if (a === "-h" || a === "--help") {
      console.log("Usage: node scripts/storybook-suggestions-import.mjs <file> [--project efi] [--port 4180]");
      process.exit(0);
    }
    if (!a.startsWith("-") && !file) { file = a; continue; }
    throw new Error(`unknown argument: ${a}`);
  }
  if (!file) throw new Error("missing <file> argument\nUsage: node scripts/storybook-suggestions-import.mjs <file> [--project efi] [--port 4180]");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid port: ${port}`);
  return { file, project, port };
}

export async function importSuggestionsFile(file, { project, port = Number(process.env.VIBESQUAD_PORT || 4180), env = process.env, fetchImpl = fetch } = {}) {
  const abs = path.resolve(file);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(abs, "utf8"));
  } catch (e) {
    throw new Error(`could not read/parse ${file}: ${e?.message ?? e}`);
  }
  const targetProject = (project || raw?.project || "efi").trim().toLowerCase();
  const v = validateSuggestionsFile(raw, { expectedProject: targetProject });
  if (!v.ok) throw new Error(`invalid suggestions file: ${v.error}`);

  const route = `/api/storybook/${encodeURIComponent(targetProject)}/suggestions`;
  const payload = JSON.stringify(v.data);
  const agentId = String(env.VIBESQUAD_AGENT_ID ?? "").trim();
  const agentToken = String(env.VIBESQUAD_AGENT_TOKEN ?? "").trim();

  let res;
  if (agentId && agentToken) {
    res = await fetchImpl(`http://127.0.0.1:${port}${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-vs-agent-id": agentId,
        "x-vs-agent-token": agentToken,
      },
      body: payload,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  } else if (agentId || agentToken) {
    throw new Error("incomplete agent credentials: both VIBESQUAD_AGENT_ID and VIBESQUAD_AGENT_TOKEN must be set");
  } else {
    const home = String(env.VIBESQUAD_HOME ?? "").trim() || undefined;
    res = await fetchWithLocalToken(route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
      port,
      ...(home ? { file: localTokenPath(home) } : {}),
      fetchImpl,
      timeoutMs: 15000,
    });
  }

  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
  return body;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { file, project, port } = parseArgs(process.argv.slice(2));
    const out = await importSuggestionsFile(file, { project, port });
    console.log(`Imported ${out.count} suggestions for ${out.project} (judge ${out.judge}, sha ${String(out.efiSha ?? "").slice(0, 8)})`);
  } catch (e) {
    console.error(`storybook-suggestions-import: ${e?.message ?? e}`);
    process.exit(1);
  }
}
