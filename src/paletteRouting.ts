import { parseObjectRef } from "./objectRef.ts";

export type PaletteTarget = {
  objectRef?: string;
  squadId?: string;
  laneId?: string;
  cardId?: string;
  decisionId?: string;
  planPath?: string;
  agentId?: string;
  recipientName?: string;
};

type Recipient = { id: string; name: string };
type Recipients = {
  agents: ReadonlyMap<string, Recipient>;
  lanes: ReadonlyMap<string, Recipient>;
  projects: ReadonlyMap<string, Recipient>;
};

export type PaletteRoute =
  | { kind: "send"; agentId: string; recipientName: string; text: string }
  | { kind: "decision"; recipientName: string; answer: { id: string; choice: "reply"; text: string } };

export function routePaletteAsk(target: PaletteTarget, ask: string, recipients: Recipients): PaletteRoute | null {
  const ref = parseObjectRef(target.objectRef ?? "");
  const text = ask.trim();
  if (!ref || !text) return null;

  if (ref.kind === "decision") {
    return { kind: "decision", recipientName: target.recipientName || "Decision Desk", answer: { id: ref.id, choice: "reply", text } };
  }

  const laneKey = target.squadId && target.laneId ? `${target.squadId}/${target.laneId}` : "";
  let recipient: Recipient | undefined;
  let message = text;
  switch (ref.kind) {
    case "agent":
      recipient = recipients.agents.get(ref.id);
      break;
    case "project":
      recipient = recipients.projects.get(ref.id);
      break;
    case "lane":
      recipient = recipients.lanes.get(ref.id);
      break;
    case "card":
    case "plan":
      recipient = recipients.lanes.get(laneKey);
      message = `[${ref.id}] ${text}`;
      break;
  }
  return recipient ? { kind: "send", agentId: recipient.id, recipientName: recipient.name, text: message } : null;
}
