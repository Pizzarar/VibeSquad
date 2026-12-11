#!/usr/bin/env node
// A fake echo ACP agent (custom-provider-adapters, B7 fake echo ACP provider): speaks just enough ACP over stdio for one
// Runner turn. initialize -> session/new (advertises model "echo-1") -> session/prompt echoes the prompt text back and ends the turn.
// argv[2], when given, is written to the file named by ECHO_ACP_ARGV_FILE (proves the args array reached the process).
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.env.ECHO_ACP_ARGV_FILE) writeFileSync(process.env.ECHO_ACP_ARGV_FILE, JSON.stringify(process.argv.slice(2)));
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "echo-session", models: { currentModelId: "echo-1", availableModels: [{ modelId: "echo-1", name: "Echo 1" }] } } });
  else if (m.method === "session/prompt") {
    const text = (m.params?.prompt ?? []).map((b) => b?.text ?? "").join("");
    send({ method: "session/update", params: { sessionId: "echo-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `echo: ${text}` } } } });
    send({ id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
  } else if (m.id !== undefined) send({ id: m.id, result: {} });
});
