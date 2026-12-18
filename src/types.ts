export {
  BRAINSTORM_WARN_DEFAULT,
  BRAINSTORM_RESTART_DEFAULT,
  getBrainstormThresholds,
  isBrainstormAgent,
  isTopicBrainstorm,
  topicOfBrainstorm,
  brainstormUsedTokens,
  teamForAgent,
  type LaneDef,
  type TeamDef,
  type TeamConfig,
  type Kind,
  type AgentType,
  type Attention,
  type Member,
  type TeamView,
} from "./teams";

export type InboxScope = "art" | "mechanic" | "plugin" | "UI" | "infra" | "docs" | "other";
export type InboxStatus = "parked" | "handed-off" | "archived" | "accepted" | "rejected";

export interface InboxCard {
  id: string;             // e.g. "idea-1" or short id
  text: string;           // raw idea text
  title: string;          // concise 3-7 word title
  teamId: string;         // e.g. "vibesquad" | "acme-app"
  laneId: string;         // e.g. "vibesquad" | "main-game" | "ui-lab" | "plugins" | "site-polish"
  scope: InboxScope;
  relatedCardId?: string | null; // "goes with card X" suggestion from sorter
  relatedReason?: string | null;
  mergedFromIds?: string[];      // if lead merged multiple cards into one feature card
  status: InboxStatus;
  parkedAt?: string;
  topicAgentId?: string | null;  // for P3 topic brainstorms
  topicTitle?: string | null;
  topicOpenedAt?: string | null;
  deliveredTo?: string | null;      // agent id the Send landed on (lane Buddy, lane lead, or the Overlord)
  deliveredLane?: string | null;
  deliveredToTitle?: string | null;
  deliveredAt?: string | null;
  handedOffAt?: string | null;
  summaryNote?: string | null;
  source?: string;        // "ui" | "brainstorm-dump" | "cli"
  /** B8: optional typed card; absent = plain idea card. */
  cardType?: "bug" | "pref" | "owner-confirm";
  payload?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}
