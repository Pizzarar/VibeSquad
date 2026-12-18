// Conference guest over ACP (idea-2831, Grok Build `grok agent stdio`). Same ask-mode setup as the Grok Review row
// (runner/adapters/acp.mjs readOnlyWorker): session/set_mode ask, EVERY session/request_permission answered cancelled,
// mcpServers [], a fresh empty throwaway cwd, hard timeout + killTree. No MCP, no client fs/terminal capabilities.
// Read scope is NOT confined (canary: docs/lanes/model-agnostic-ops/GROK_GUEST_PROBE_1218.md, outside-cwd read_file works
// without a permission request; write / shell are only model restraint). The owner accepted that for read-only roles 12-18.
// Returns the plain answer text (parseGuestOutput plain form). Implemented Grok guest seat — Thanks to Paseo by Mohamed
// Boudra (ACP spawn pattern).
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killTree, spawnNoShell } from "../runner/spawn.mjs";
import { lineReader } from "../runner/adapters/lines.mjs";
import { grokBuildModelId } from "./provider-registry.mjs";
import { underTestRunner } from "./test-guard.mjs";

const REQUEST_TIMEOUT_MS = 60_000;

// Only what the CLI needs to find its own login. Provider keys never pass (the seat uses the plan login).
function acpGuestEnv(extra = {}) {
  const env = { TERM: "dumb" };
  for (const key of ["PATH", "Path", "HOME", "USERPROFILE", "LANG", "TMPDIR", "TEMP", "TMP", "SHELL", "SystemRoot"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

/** spec = registry oneShotGuest ({ kind: "acp", cli, args, mode }); log(event, data) records every denied request / tool call. */
export async function runGuestAcp(entry, model, { prompt, spawnImpl, signal, onDispatch, log = () => {}, env, tmpRoot } = {}) {
  if (!spawnImpl && underTestRunner()) throw new Error("refusing to spawn a real guest under a test runner");
  const spec = entry.oneShotGuest;
  const modelId = grokBuildModelId(model);
  if (!modelId) throw new Error("guest ACP seat requires a concrete model id");
  const root = mkdtempSync(join(tmpRoot ?? tmpdir(), "vs-guest-acp-"));
  const cwd = join(root, "cwd");
  let child, abort;
  try {
    mkdirSync(cwd);
    child = spawnNoShell(spec.cli ?? entry.cli, spec.args, {
      cwd, env: acpGuestEnv(env),
      ...(spawnImpl ? { resolved: { file: spec.cli ?? entry.cli, args: [] } } : {}),
    }, spawnImpl);
    if (child.pid) onDispatch?.();
    else child.once("spawn", () => onDispatch?.());
    return await new Promise((resolve, reject) => {
      let nextId = 1, text = "", stderrTail = "", done = false;
      const pending = new Map();
      const fail = (e) => { if (!done) { done = true; reject(e); } };
      abort = () => { fail(signal.reason ?? new Error("aborted")); killTree(child); };
      signal?.addEventListener("abort", abort, { once: true });
      const write = (obj) => { try { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n"); } catch (e) { fail(e); } };
      const request = (method, params, ms = REQUEST_TIMEOUT_MS) => new Promise((res, rej) => {
        const id = nextId++;
        const timer = setTimeout(() => { pending.delete(id); rej(new Error(`${method} timed out`)); }, ms);
        timer.unref?.();
        pending.set(id, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
        write({ id, method, params });
      });
      lineReader(child.stdout, (line) => {
        let m; try { m = JSON.parse(line); } catch { return; }
        if (m.method && m.id !== undefined) {
          // Agent -> client request: nothing is granted. Every permission is cancelled, every other method unsupported.
          if (m.method === "session/request_permission") {
            const tc = m.params?.toolCall ?? {};
            log("permission-denied", { id: String(tc.toolCallId ?? m.id), tool: typeof tc.title === "string" ? tc.title.slice(0, 200) : null, kind: tc.kind ?? null });
            write({ id: m.id, result: { outcome: { outcome: "cancelled" } } });
          } else {
            write({ id: m.id, error: { code: -32601, message: "unsupported" } });
          }
        } else if (m.method === "session/update") {
          const u = m.params?.update;
          if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text += u.content.text ?? "";
          else if (u?.sessionUpdate === "tool_call") log("tool-call", { id: String(u.toolCallId ?? ""), tool: typeof u.title === "string" ? u.title.slice(0, 200) : null, kind: u.kind ?? null });
        } else if (m.id !== undefined && pending.has(m.id)) {
          const p = pending.get(m.id); pending.delete(m.id);
          if (m.error) p.rej(new Error(String(m.error.message ?? "ACP error"))); else p.res(m.result ?? {});
        }
      });
      child.stderr?.on("data", (d) => { stderrTail = (stderrTail + d).slice(-2000); });
      child.once("error", fail);
      child.once("exit", (code) => {
        for (const p of pending.values()) p.rej(new Error(stderrTail.trim() || `exit ${code}`));
        pending.clear();
        fail(new Error(stderrTail.trim() || `grok exited (${code}) before answering`));
      });
      child.stdin.on?.("error", fail);
      (async () => {
        await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
        const s = await request("session/new", { cwd, mcpServers: [] });
        const sessionId = s?.sessionId;
        if (!sessionId) throw new Error("ACP session/new returned no sessionId");
        const mode = spec.mode ?? "ask";
        if (!(s.modes?.availableModes ?? []).some((x) => x.id === mode)) throw new Error(`guest ACP does not offer mode ${mode}`);
        await request("session/set_mode", { sessionId, modeId: mode });
        if (s.models?.currentModelId !== modelId) {
          if (!(s.models?.availableModels ?? []).some((x) => x.modelId === modelId)) throw new Error(`guest ACP model ${modelId} unavailable`);
          await request("session/set_model", { sessionId, modelId });
        }
        // The prompt is the only open-ended wait: the hard timeout (abort) is its bound.
        const r = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: String(prompt ?? "") }] }, 2_147_000_000);
        if (r?.stopReason === "cancelled") throw new Error("guest turn cancelled");
        if (!done) { done = true; resolve(text); }
      })().catch(fail);
    });
  } catch (e) {
    if (child && !signal?.aborted && child.exitCode === null) killTree(child);
    throw e;
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
    if (child && child.exitCode === null) killTree(child);
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort; the dir is empty scratch */ }
  }
}
