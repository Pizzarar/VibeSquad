// Client for /__vibesquad/terminals/* and /__vibesquad/workspace-scripts/* (server/terminals-api.mjs): shells and
// package.json scripts keyed by directory, so runner agents (no Paseo workspaceId) get them too.
import { isRunnerId } from "./runnerBridge";
import { resumableLogStream, resumableTerminalStream, type LogStreamHandlers, type TerminalStreamHandlers } from "./terminalStream";

const T = "/__vibesquad/terminals";
const S = "/__vibesquad/workspace-scripts";

export type VsTerminal = { id: string; cwd: string; name: string; pty: boolean; exited: { code: number | null } | null };
export type VsScript = { scriptName: string; command: string; type: "script"; lifecycle: "running" | "stopped"; port: null; exitCode: number | null };


async function call<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((json as { error?: string }).error ?? `request failed (${res.status})`);
  return json as T;
}

export const vsListTerminals = (cwd: string) => call<{ terminals: VsTerminal[] }>(`${T}?cwd=${encodeURIComponent(cwd)}`).then((r) => r.terminals);
export const vsCreateTerminal = (cwd: string, name: string, cols: number, rows: number) => call<{ terminal: VsTerminal }>(T, { cwd, name, cols, rows }).then((r) => r.terminal);
export const vsTerminalInput = (id: string, data: string) => call(`${T}/${id}/input`, { data });
export const vsTerminalResize = (id: string, cols: number, rows: number) => call(`${T}/${id}/resize`, { cols, rows });
export const vsTerminalRename = (id: string, name: string) => call(`${T}/${id}/rename`, { name });
export const vsKillTerminal = (id: string) => call(`${T}/${id}/kill`, {});
export const vsTerminalOutput = (id: string) => call<{ text: string }>(`${T}/${id}/output`).then((r) => r.text);

export const vsListScripts = (cwd: string) => call<{ scripts: VsScript[] }>(`${S}?cwd=${encodeURIComponent(cwd)}`).then((r) => r.scripts);
export const vsStartScript = (cwd: string, name: string) => call(`${S}/start`, { cwd, name });
export const vsStopScript = (cwd: string, name: string) => call(`${S}/stop`, { cwd, name });
export const vsScriptLogs = (cwd: string, name: string) => call<{ text: string }>(`${S}/logs?cwd=${encodeURIComponent(cwd)}&name=${encodeURIComponent(name)}`).then((r) => r.text);
export const vsScriptLogsUrl = (cwd: string, name: string) => `${S}/logs?stream=1&cwd=${encodeURIComponent(cwd)}&name=${encodeURIComponent(name)}`;

/**
 * Reads a server-sent-event log stream (output arrives as `{d}`, an `exit` event ends it) and recovers like a terminal
 * pane (idea-2384): a refused subscribe (over the relay, a ninth live stream on one session gets 403), a 5xx or a dropped
 * stream retries with capped backoff; a 404 or LOG_STREAM_MAX_FAILURES refusals in a row stop it (onStopped). The
 * script-logs route replays the whole log on every subscribe, so onOpen means "replace what you show". Returns a stop function.
 */
export const vsStream = (url: string, h: LogStreamHandlers): (() => void) => resumableLogStream(url, h);

export const vsTerminalStreamUrl = (id: string) => `${T}/${id}/stream`;
/** A terminal's output stream that re-subscribes after a drop (src/terminalStream.ts). Returns a stop function. */
export const vsTerminalStream = (id: string, h: TerminalStreamHandlers) => resumableTerminalStream(vsTerminalStreamUrl(id), h);
