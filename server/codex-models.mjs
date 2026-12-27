// codex-model-list-refresh: the codex model picker list. Codex keeps its account catalog in <CODEX_HOME|~/.codex>/models_cache.json
// (`{ models: [{ slug, display_name, visibility: "list"|"hide", ... }] }`, written by the codex CLI); the picker offers the
// `visibility: "list"` rows only. When the file is missing or unreadable the typed fallback below (the census's listed
// gpt-6.x ids, MODEL_CENSUS_1212.md) is offered. Hidden / retiring ids (gpt-5.6-sol, gpt-reserve ...) are never listed but
// still run when asked for by id.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CODEX_LISTED_FALLBACK } from "./provider-registry.mjs";

export { CODEX_LISTED_FALLBACK };

export const codexModelsCachePath = (env = process.env) => join(env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json");

/** Parse the cache JSON text: [{ id, label }] of the `visibility: "list"` rows in file order; [] when unusable. */
export function parseCodexModelsCache(text) {
  let j;
  try { j = JSON.parse(String(text ?? "").replace(/^﻿/, "")); } catch { return []; }
  const seen = new Set();
  const out = [];
  for (const m of Array.isArray(j?.models) ? j.models : []) {
    const id = typeof m?.slug === "string" ? m.slug.trim() : "";
    if (!id || id.length > 128 || m.visibility !== "list" || seen.has(id) || !/^[A-Za-z0-9][\w.:/@+-]*$/.test(id)) continue;
    seen.add(id);
    const label = typeof m.display_name === "string" ? m.display_name.trim().slice(0, 128) : "";
    const levels = Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels
          .map((l) => (typeof l?.effort === "string" ? l.effort.trim() : ""))
          .filter((e, i, arr) => e && e.length <= 32 && arr.indexOf(e) === i)
      : [];
    out.push({
      id,
      label: label || id,
      ...(levels.length ? { thinkingOptions: levels.map((e) => ({ id: e, label: e })) } : {}),
    });
  }
  return out;
}

const fileCache = new Map(); // path -> { mtimeMs, size, models }

/** The picker's codex list: the cache file's listed rows, else the typed fallback. Never throws. */
export function codexListedModels({ path = codexModelsCachePath() } = {}) {
  try {
    const st = statSync(path);
    if (st.size > 2 * 1024 * 1024) return fallbackModels();
    const hit = fileCache.get(path);
    let models = hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size ? hit.models : null;
    if (!models) {
      models = parseCodexModelsCache(readFileSync(path, "utf8"));
      fileCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, models });
    }
    if (models.length) return { models, source: "codex cache" };
  } catch { /* missing / unreadable: fall through */ }
  return fallbackModels();
}

function fallbackModels() {
  return { models: CODEX_LISTED_FALLBACK.map((id) => ({ id, label: id })), source: "fallback" };
}
