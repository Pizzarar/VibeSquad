// Conference guest over ACP (idea-2831, Grok Build `grok agent stdio`). Its own strict ask-mode setup, the same as the
// runner's readOnlyModes path (runner/adapters/acp.mjs strictMode; Grok Review/Pre-check run default mode instead since
// idea-2839, so Windows is the only place they still take it): session/set_mode ask, EVERY session/request_permission answered cancelled,
// mcpServers [], a fresh empty throwaway cwd, hard timeout + killTree. No MCP, no client fs/terminal capabilities.
// Read scope is NOT confined (canary: docs/lanes/model-agnostic-ops/GROK_GUEST_PROBE_1218.md, outside-cwd read_file works
// without a permission request; write / shell are only model restraint). The owner accepted that for read-only roles 12-18.
// POSIX-only: on win32 `taskkill /T` returns 128 once the leader exited and descendants cannot be identified, so the seat is
// unavailable there (guestSeats, GROK_WIN32_REASON) until Windows process-tree tracking exists; an unconfirmed kill keeps the dir.
// Returns the plain answer text (parseGuestOutput plain form). Implemented Grok guest seat — Thanks to Paseo by Mohamed
// Boudra (ACP spawn pattern).
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modeConfirmed, replyMode } from "../runner/acp-mode-confirm.mjs";
import { requireGrokLogin } from "../runner/adapters/acp.mjs";
import { killPidTreeWait, killTree, spawnNoShell } from "../runner/spawn.mjs";
import { grokBuildModelId } from "./provider-registry.mjs";
import { underTestRunner } from "./test-guard.mjs";

const REQUEST_TIMEOUT_MS = 60_000;
const MODE_CONFIRM_MS = 1000;
const CLOSE_WAIT_MS = 5000;
const GUEST_ACP_STDERR_CLASSIFY_BYTES = 4096;
export const GUEST_ACP_MAX_RAW_BYTES = 16 * 1024 * 1024;

function quotaErrorFrom(quota) {
  const err = new Error(quota.error);
  err.errorCode = quota.code;
  if (quota.ttlMs) err.quotaTtlMs = quota.ttlMs;
  if (quota.faultKind) err.quotaKind = quota.faultKind;
  if (Array.isArray(quota.families)) err.quotaFamilies = quota.families;
  return err;
}

// Kill the whole process tree (even after the leader exited: descendants outlive it in its group) and wait for it to close.
// Returns true only when the child is confirmed closed; false = the bounded wait expired (caller must not delete the dir).
function treeAlive(pid, treeOpts) {
  const probe = treeOpts?.posix?.aliveImpl;
  if (probe) return !!probe(pid);
  if ((treeOpts?.platform ?? process.platform) === "win32") return false;
  for (const target of [-pid, pid]) { try { process.kill(target, 0); return true; } catch (e) { if (e?.code === "EPERM") return true; } }
  return false;
}

export async function reapChild(child, { closeWaitMs = CLOSE_WAIT_MS, treeOpts } = {}) {
  if (!child) return true;
  if (child.pid) {
    // Leader exit is not tree closure: only a confirmed-closed kill result (closed | timeout | failed) lets the caller delete the dir.
    const status = await killPidTreeWait(child.pid, { timeoutMs: closeWaitMs, ...(treeOpts ?? {}) });
    // A prior kill (abort) may already have taken the leader and group: "failed" with nothing left alive is closed, not unconfirmed.
    // win32: a failed taskkill (exit 5 denied, 128 leader gone with descendants unknown) is never confirmation.
    if (status === "failed") { if ((treeOpts?.platform ?? process.platform) === "win32" || treeAlive(child.pid, treeOpts)) return false; }
    else if (status !== "closed") return false;
  } else killTree(child);
  if (child.exitCode !== null && child.exitCode !== undefined || child.signalCode) return true;
  return await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), closeWaitMs);
    const closed = () => { clearTimeout(timer); resolve(true); };
    child.once("close", closed);
    child.once("exit", closed);
  });
}

async function removeRoot(root, log) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try { rmSync(root, { recursive: true, force: true }); return; }
    catch (e) {
      if (attempt === 3) { try { log("cleanup-failed", { dir: root, error: String(e?.message ?? e).slice(0, 200) }); } catch { /* logging only */ } return; }
      await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
    }
  }
}

// Only what the CLI needs to find its own login. Provider keys never pass (the seat uses the plan login).
function acpGuestEnv(extra = {}) {
  const env = { TERM: "dumb" };
  for (const key of ["PATH", "Path", "HOME", "USERPROFILE", "LANG", "TMPDIR", "TEMP", "TMP", "SHELL", "SystemRoot"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

export function checkBeforeSend(beforeSend, signal) {
  if (signal?.aborted) return { ok: false, error: "aborted" };
  if (typeof beforeSend !== "function") return { ok: true };
  const verdict = beforeSend();
  if (verdict === true || verdict === undefined) return { ok: true };
  if (verdict === false) return { ok: false, error: "aborted" };
  if (verdict && typeof verdict === "object") {
    if (verdict.ok === false) {
      return { ok: false, error: typeof verdict.error === "string" && verdict.error.trim() ? verdict.error : "aborted" };
    }
    return { ok: true };
  }
  return { ok: Boolean(verdict), error: "aborted" };
}

export function beforeSendAbortError(error) {
  const err = new Error(error || "aborted");
  err.beforeSendAborted = true;
  err.cancelled = true;
  return err;
}

/** spec = registry oneShotGuest ({ kind: "acp", cli, args, mode }); log(event, data) records every denied request / tool call. */
export async function runGuestAcp(entry, model, { prompt, spawnImpl, signal, onDispatch, beforeSend, log = () => {}, env, tmpRoot, closeWaitMs, treeOpts, maxRawBytes = GUEST_ACP_MAX_RAW_BYTES, loginCheck = requireGrokLogin, classifyError } = {}) {
  if (!spawnImpl && underTestRunner()) throw new Error("refusing to spawn a real guest under a test runner");
  const spec = entry.oneShotGuest;
  const modelId = grokBuildModelId(model);
  if (!modelId) throw new Error("guest ACP seat requires a concrete model id");
  loginCheck(acpGuestEnv(env)); // subscription login required before anything is spawned or prompted (same guard as the Review adapter)
  const root = mkdtempSync(join(tmpRoot ?? tmpdir(), "vs-guest-acp-"));
  const cwd = join(root, "cwd");
  let child, abort, reaping;
  // ONE teardown operation per run: abort, fail paths and cleanup all share it, and its confirmed result decides dir removal.
  const teardown = () => (reaping ??= reapChild(child, { closeWaitMs: closeWaitMs ?? CLOSE_WAIT_MS, treeOpts }));
  try {
    mkdirSync(cwd);
    const preSpawn = checkBeforeSend(beforeSend, signal);
    if (!preSpawn.ok) throw beforeSendAbortError(preSpawn.error);
    child = spawnNoShell(spec.cli ?? entry.cli, spec.args, {
      cwd, env: acpGuestEnv(env),
      ...(spawnImpl ? { resolved: { file: spec.cli ?? entry.cli, args: [] } } : {}),
    }, spawnImpl);
    if (child.pid) onDispatch?.();
    else child.once("spawn", () => onDispatch?.());
    return await new Promise((resolve, reject) => {
      let sessionId, armed = false, nextId = 1, text = "", stderrBytes = 0, stderrChunks = [], stderrTailLen = 0, done = false, reportedMode, wakeMode, latestMode, modeSeq = 0;
      const dropStderr = () => { stderrChunks = []; stderrTailLen = 0; };
      const pending = new Map();
      const fail = (e) => { if (!done) { done = true; dropStderr(); reject(e); } };
      abort = () => { fail(signal.reason ?? new Error("aborted")); void teardown(); };
      signal?.addEventListener("abort", abort, { once: true });
      const write = (obj) => { try { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n"); } catch (e) { fail(e); } };
      const request = (method, params, ms = REQUEST_TIMEOUT_MS, onResult) => new Promise((res, rej) => {
        const id = nextId++;
        const timer = setTimeout(() => { pending.delete(id); rej(new Error(`${method} timed out`)); }, ms);
        timer.unref?.();
        pending.set(id, { method, seq: modeSeq, onResult, res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
        write({ id, method, params });
      });
      const onLine = (line) => {
        let m; try { m = JSON.parse(line); } catch { return; }
        if (!m || typeof m !== "object" || Array.isArray(m)) return;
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
          if (u?.sessionUpdate === "current_mode_update") {
            if (!sessionId || m.params?.sessionId !== sessionId) return;
            reportedMode = u.currentModeId; latestMode = u.currentModeId; modeSeq++; wakeMode?.();
            // Mid-turn (also after prompt dispatch): leaving the required mode ends the run and kills the tree (runner/adapters/acp.mjs).
            if (armed && !done && u.currentModeId !== (spec.mode ?? "ask")) { fail(new Error(`guest ACP left required mode ${spec.mode ?? "ask"} (now ${u.currentModeId ?? "unknown"})`)); void teardown(); }
          }
          else if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text += u.content.text ?? "";
          else if (u?.sessionUpdate === "tool_call") log("tool-call", { id: String(u.toolCallId ?? ""), tool: typeof u.title === "string" ? u.title.slice(0, 200) : null, kind: u.kind ?? null });
        } else if (m.id !== undefined && pending.has(m.id)) {
          const p = pending.get(m.id); pending.delete(m.id);
          // Mode state is updated strictly in stdout receive order (replies and notifications alike), with a sequence number.
          // session/new: latch the session id the moment its reply is read, so a mode update later in the same chunk counts.
          if (!m.error) { try { p.onResult?.(m.result); } catch { /* handled by the caller's checks */ } }
          const rm = m.error ? undefined : replyMode(m.result);
          // A reply issued before a newer mode notification is stale: it can't overwrite that notification (a reply's mode only counts if no notification arrived since its request was sent).
          // Mode evidence scope: only the session/new result (our session id) and set_mode / set_model replies; never initialize or other replies.
          const scoped = (p.method === "session/new" && m.result?.sessionId === sessionId) || ((p.method === "session/set_mode" || p.method === "session/set_model") && (m.result?.sessionId == null || m.result.sessionId === sessionId));
          if (rm && scoped && (p.seq === modeSeq || rm !== (spec.mode ?? "ask"))) { latestMode = rm; modeSeq++; }
          if (m.error) {
            const rawMsg = typeof m.error.message === "string" ? m.error.message : "";
            const quota = classifyError?.(rawMsg) ?? null;
            if (quota) p.rej(quotaErrorFrom(quota));
            else p.rej(new Error(`ACP error${Number.isInteger(m.error.code) ? ` (${m.error.code})` : ""}`));
          } else p.res(m.result ?? {});
        }
      };
      // Bounded line reader: the byte limit is checked before a chunk is buffered or parsed.
      let rawBytes = 0, buf = "";
      child.stdout.setEncoding?.("utf8");
      child.stdout.on("data", (chunk) => {
        if (done) return;
        rawBytes += Buffer.byteLength(chunk);
        if (rawBytes > maxRawBytes) { buf = ""; fail(new Error(`guest output exceeded ${maxRawBytes} bytes`)); void teardown(); return; }
        buf += chunk;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, ""); buf = buf.slice(i + 1);
          if (line) { try { onLine(line); } catch (e) { fail(e); void teardown(); return; } }
        }
      });
      child.stderr?.on("data", (d) => {
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
        stderrBytes += buf.length;
        if (buf.length === 0) return;
        if (buf.length >= GUEST_ACP_STDERR_CLASSIFY_BYTES) {
          stderrChunks = [Buffer.from(buf.subarray(buf.length - GUEST_ACP_STDERR_CLASSIFY_BYTES))];
          stderrTailLen = GUEST_ACP_STDERR_CLASSIFY_BYTES;
          return;
        }
        stderrChunks.push(buf);
        stderrTailLen += buf.length;
        while (stderrTailLen > GUEST_ACP_STDERR_CLASSIFY_BYTES && stderrChunks.length) {
          const overflow = stderrTailLen - GUEST_ACP_STDERR_CLASSIFY_BYTES;
          const head = stderrChunks[0];
          if (head.length <= overflow) {
            stderrChunks.shift();
            stderrTailLen -= head.length;
          } else {
            stderrChunks[0] = head.subarray(overflow);
            stderrTailLen -= overflow;
          }
        }
      });
      child.once("error", fail);
      child.once("exit", (code) => {
        const chunks = stderrChunks;
        const truncated = stderrBytes > GUEST_ACP_STDERR_CLASSIFY_BYTES;
        dropStderr();
        let stderrText = chunks.length ? Buffer.concat(chunks).toString("utf8") : "";
        if (truncated) {
          const nl = stderrText.indexOf("\n");
          stderrText = nl >= 0 ? stderrText.slice(nl + 1) : "";
        }
        const quota = classifyError?.(stderrText) ?? null;
        if (code !== 0 || pending.size || !done) {
          console.warn(`[vibesquad] guest ${spec.cli ?? entry.cli} exited with code ${code} (${stderrBytes} stderr bytes withheld)`);
        }
        const err = quota ? quotaErrorFrom(quota) : new Error(`grok exited (${code}) before answering`);
        for (const p of pending.values()) p.rej(quota ? quotaErrorFrom(quota) : new Error(`exit ${code}`));
        pending.clear();
        fail(err);
      });
      child.stdin.on?.("error", fail);
      (async () => {
        await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
        const s = await request("session/new", { cwd, mcpServers: [] }, REQUEST_TIMEOUT_MS, (r) => { if (typeof r?.sessionId === "string" && r.sessionId) sessionId = r.sessionId; });
        if (!sessionId) throw new Error("ACP session/new returned no sessionId");
        const mode = spec.mode ?? "ask";
        if (!(s.modes?.availableModes ?? []).some((x) => x.id === mode)) throw new Error(`guest ACP does not offer mode ${mode}`);
        // Positive confirmation only (runner/adapters/acp.mjs readOnlyWorker): the reply or a current_mode_update must name `mode`.
        if (latestMode !== mode) {
          reportedMode = undefined;
          const state = await request("session/set_mode", { sessionId, modeId: mode });
          const current = replyMode(state);
          if (!current && !reportedMode) {
            await new Promise((resolve) => { const t = setTimeout(resolve, MODE_CONFIRM_MS); t.unref?.(); wakeMode = () => { clearTimeout(t); resolve(); }; });
            wakeMode = undefined;
          }
          if (done) return;
          if (!modeConfirmed({ mode, reported: reportedMode, state, sessionId })) throw new Error(`guest ACP did not confirm mode ${mode}`);
        }
        armed = true;
        if (s.models?.currentModelId !== modelId) {
          if (!(s.models?.availableModels ?? []).some((x) => x.modelId === modelId)) throw new Error(`guest ACP model ${modelId} unavailable`);
          await request("session/set_model", { sessionId, modelId });
        }
        // Last step before the prompt: the latest mode known for our session (any update or reply) must still be `mode`,
        // and the caller's synchronous pre-send guard must still authorize dispatch.
        if (done) return;
        if (latestMode !== mode) throw new Error(`guest ACP mode is ${latestMode ?? "unknown"} before prompt, not ${mode}; prompt refused`);
        const prePrompt = checkBeforeSend(beforeSend, signal);
        if (!prePrompt.ok) throw beforeSendAbortError(prePrompt.error);
        // The prompt is the only open-ended wait: the hard timeout (abort) is its bound.
        const r = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: String(prompt ?? "") }] }, 2_147_000_000);
        if (r?.stopReason === "cancelled") throw new Error("guest turn cancelled");
        if (!done) { done = true; resolve(text); }
      })().catch(fail);
    });
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
    const closed = await teardown();
    if (closed) await removeRoot(root, log);
    else { try { log("cleanup-deferred", { dir: root, reason: "guest process tree not confirmed closed; dir left in place for retry" }); } catch { /* logging only */ } console.error(`guest-acp: process tree not confirmed closed, leaving ${root} in place`); }
  }
}
