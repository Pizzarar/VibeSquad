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
  /** Button-only approval cards (e.g. remote-gui launch) cannot be answered via free-text palette reply. */
  buttonOnly?: boolean;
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

type PaletteDestination =
  | { kind: "send"; agentId: string; recipientName: string; prefix: string }
  | { kind: "decision"; recipientName: string; decisionId: string };

export function resolvePaletteDestination(target: PaletteTarget, recipients: Recipients): PaletteDestination | null {
  const ref = parseObjectRef(target.objectRef ?? "");
  if (!ref) return null;

  if (ref.kind === "decision") {
    if (target.buttonOnly) return null;
    return { kind: "decision", recipientName: target.recipientName || "Decision Desk", decisionId: ref.id };
  }

  const laneKey = target.squadId && target.laneId ? `${target.squadId}/${target.laneId}` : "";
  let recipient: Recipient | undefined;
  let prefix = "";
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
      prefix = `[${ref.id}] `;
      break;
  }
  return recipient ? { kind: "send", agentId: recipient.id, recipientName: recipient.name, prefix } : null;
}

export function routePaletteAsk(target: PaletteTarget, ask: string, recipients: Recipients): PaletteRoute | null {
  const text = ask.trim();
  if (!text) return null;
  const destination = resolvePaletteDestination(target, recipients);
  if (!destination) return null;
  const { kind, recipientName } = destination;
  return kind === "decision"
    ? { kind, recipientName, answer: { id: destination.decisionId, choice: "reply", text } }
    : { kind, recipientName, agentId: destination.agentId, text: destination.prefix + text };
}
