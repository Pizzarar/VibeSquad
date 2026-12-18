// Fake `grok agent stdio` for test/guest-acp.test.mjs. FAKE_MODE: ok | perm | hang. FAKE_OUT: file the agent writes its facts to.
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const mode = process.env.FAKE_MODE || "ok";
const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
const note = (o) => process.env.FAKE_OUT && appendFileSync(process.env.FAKE_OUT, JSON.stringify(o) + "\n");
let sessionId = "s1", permId = null, promptId = null;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === "session/new") {
    note({ cwd: process.cwd(), paramsCwd: m.params.cwd, mcpServers: m.params.mcpServers });
    out({ id: m.id, result: { sessionId, modes: { availableModes: [{ id: "default" }, { id: "ask" }] }, models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7" }] } } });
  } else if (m.method === "session/set_mode") { note({ mode: m.params.modeId }); out({ id: m.id, result: {} }); }
  else if (m.method === "session/prompt") {
    promptId = m.id;
    if (mode === "hang") { note({ hung: process.pid }); continue; }
    if (mode === "perm") {
      out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "write /etc/x", kind: "edit" } } });
      permId = 900;
      out({ id: permId, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "t1", title: "write /etc/x", kind: "edit" }, options: [{ optionId: "a", kind: "allow_once" }] } });
      continue;
    }
    out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello " } } } });
    out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "owner" } } } });
    out({ id: promptId, result: { stopReason: "end_turn" } });
  } else if (m.id === permId && permId !== null) {
    note({ permissionReply: m.result });
    out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "denied-ok" } } } });
    out({ id: promptId, result: { stopReason: "end_turn" } });
  }
}
