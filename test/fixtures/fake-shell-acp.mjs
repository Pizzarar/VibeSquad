#!/usr/bin/env node
// A fake ACP agent with a shell tool (acp-mid-turn-drain-gate): each session/prompt's text is ONE command, run the way opencode
// runs its bash tool, `$SHELL -c <command>` (SHELL unset -> sh), announced first as an `execute` tool_call. The turn's reply is
// `rc=<exit status>` then the command's stdout and stderr, so a test sees whether the $SHELL gate refused it.
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
const update = (u) => send({ method: "session/update", params: { sessionId: "shell-session", update: u } });
createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "shell-session" } });
  else if (m.method === "session/prompt") {
    const command = (m.params?.prompt ?? []).map((b) => b?.text ?? "").join("").trim();
    update({ sessionUpdate: "tool_call", toolCallId: "t1", title: command, kind: "execute", rawInput: { command } });
    const r = spawnSync(process.env.SHELL || "sh", ["-c", command], { encoding: "utf8", timeout: 20_000 });
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: r.status === 0 ? "completed" : "failed" });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `rc=${r.status}\n${r.stdout}${r.stderr}` } });
    send({ id: m.id, result: { stopReason: "end_turn" } });
  } else if (m.id !== undefined) send({ id: m.id, result: {} });
});
