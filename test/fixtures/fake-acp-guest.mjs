// Fake `grok agent stdio` for test/guest-acp.test.mjs. FAKE_MODE: ok | perm | hang | nomode | wrongmode | json | big | tree | treeexit. FAKE_OUT: file the agent writes its facts to.
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import readline from "node:readline";
const mode = process.env.FAKE_MODE || "ok";
const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
const note = (o) => process.env.FAKE_OUT && appendFileSync(process.env.FAKE_OUT, JSON.stringify(o) + "\n");
let sessionId = "s1", permId = null, promptId = null;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, ...(mode === "initmode" ? { modes: { currentModeId: "ask" } } : {}) } });
  else if (m.method === "session/new") {
    note({ cwd: process.cwd(), paramsCwd: m.params.cwd, mcpServers: m.params.mcpServers });
    if (mode === "junk") process.stdout.write('null\n42\n"x"\n[]\ntrue\n');
    const upd = (id) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: id } } }) + "\n";
    if (mode === "samechunk-ask" || mode === "samechunk-default") {
      const first = mode === "samechunk-ask" ? "default" : "ask", then = mode === "samechunk-ask" ? "ask" : "default";
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId, modes: { currentModeId: first, availableModes: [{ id: "default" }, { id: "ask" }] }, models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7" }] } } }) + "\n" + upd(then));
      continue;
    }
    out({ id: m.id, result: { sessionId, modes: { availableModes: [{ id: "default" }, { id: "ask" }] }, models: { currentModelId: mode === "modeflip" || mode === "modeorder" ? "other" : "grok-4.7", availableModels: [{ modelId: "grok-4.7" }, { modelId: "other" }] } } });
  } else if (m.method === "session/set_mode") {
    note({ mode: m.params.modeId });
    if (mode === "wrongmode") out({ id: m.id, result: { modes: { currentModeId: "default" } } });
    else if (mode === "otherses") { out({ id: m.id, result: {} }); out({ method: "session/update", params: { sessionId: "other", update: { sessionUpdate: "current_mode_update", currentModeId: m.params.modeId } } }); }
    else if (mode === "conflict") { out({ id: m.id, result: { modes: { currentModeId: "default" } } }); out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: m.params.modeId } } }); }
    else if (mode === "nomode") out({ id: m.id, result: {} });
    else { out({ id: m.id, result: {} }); out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: m.params.modeId } } }); }
  }
  else if (m.method === "session/set_model") {
    if (mode === "modeorder") { out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "default" } } }); out({ id: m.id, result: { modes: { currentModeId: "ask" } } }); }
    else out({ id: m.id, result: mode === "modeflip" ? { modes: { currentModeId: "default" } } : {} });
  }
  else if (m.method === "session/prompt") {
    promptId = m.id;
    note({ prompted: true });
    if (mode === "tree" || mode === "treeexit") {
      const d = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
      note({ descendant: d.pid });
      if (mode === "treeexit") { setTimeout(() => process.exit(1), 100); }
      continue;
    }
    if (mode === "big") { out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(Number(process.env.FAKE_BIG || 4096)) } } } }); continue; }
    if (mode === "json") {
      out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: '{"result":"x"}' } } } });
      out({ id: promptId, result: { stopReason: "end_turn" } });
      continue;
    }
    if (mode === "midturn") {
      note({ hung: process.pid });
      out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "default" } } });
      continue;
    }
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
