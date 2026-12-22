// One Chat fold F0 (idea-3240): slash verbs typed in the One Chat composer. Each calls the route its old input used and leaves a
// receipt in the chat; none is forwarded to the agent. An unknown `/x` is not a verb and goes to the agent as before.
import { defaultSpawnConfigFor } from "./antigravity";
import { bustRoleForAgent } from "./boringBusts";
import { buildPacket, COUNCIL_ASK_EVENT, DEFAULT_LIMITS, fetchCouncilSeats, postCouncilAsk, type CouncilSeat } from "./councilAsk";
import { parkIdeasInInbox } from "./IdeaInbox";
import type { PaseoAgent } from "./agentTypes";
import { getPaseoState, spawnTeamAgent } from "./paseo";
import { DEMO_LADDER, DEMO_ROLES, fetchRoles, visibleRoleKeys } from "./profiles";
import { buildRoleSpawn } from "./roleSpawn";
import { watchSeats } from "./seatWatch";
import { buildName } from "./TeamActions";
import { LOG_LIMIT, postLog, UI_LOG_TYPES, type UiLogType } from "./TeamFeed";
import { getTeams, isTopicBrainstorm, ordOf } from "./teams";

export type OneChatVerb = "idea" | "log" | "council" | "spawn";
export type VerbContext = {
  teamId: string;
  laneId: string;
  cwd: string;
  /** Add a receipt to this chat. Also usable after the handler has returned. */
  note: (text: string, tone?: "ok" | "err") => void;
  /** Open the lead successor dialog with this prompt. Throws when this chat can't replace its lead now. */
  replaceLead: (prompt: string) => void;
};
/** Resolve when handled. "keep" leaves the typed text in the box. Reject to put it back and show the error. */
export type VerbHandler = (text: string, ctx: VerbContext) => Promise<void | "keep">;

export const ONE_CHAT_VERBS: ReadonlyArray<{ verb: OneChatVerb; usage: string; hint: string }> = [
  { verb: "idea", usage: "<text> (or --new-team <name> <text>)", hint: "Park an idea in the Inbox, or pin a new team" },
  { verb: "log", usage: "<type> <text>", hint: "Add a line to the Squad log" },
  { verb: "council", usage: "<question>", hint: "Ask a second model" },
  { verb: "spawn", usage: "<role> <prompt>", hint: "Start an agent" },
];
export const ONE_CHAT_VERB_COMMANDS = ONE_CHAT_VERBS.map(v => `/${v.verb}`);
export const verbInfo = (command: string) => ONE_CHAT_VERBS.find(v => `/${v.verb}` === command);

export function parseOneChatVerb(text: string): { verb: OneChatVerb; text: string } | null {
  const m = /^\s*\/(idea|log|council|spawn)(?=\s|$)([\s\S]*)$/i.exec(text);
  return m ? { verb: m[1]!.toLowerCase() as OneChatVerb, text: m[2]!.trim() } : null;
}

const firstWord = (text: string): [string, string] => {
  const m = /^(\S+)\s*([\s\S]*)$/.exec(text);
  return m ? [m[1]!, m[2]!] : ["", ""];
};
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** `--new-team [--profile <id>] <name> <text>` (F12): the name is one word or "quoted words"; with no text the name is the idea, as in the old box.
 * Throws on a malformed name (empty "", unclosed quote, a quote inside a word) rather than guessing where it ends. */
export function parseNewTeam(text: string): { name: string; idea: string; profile?: string } | null {
  const head = /^--new-team(?=\s|$)\s*([\s\S]*)$/.exec(text.trim());
  if (!head) return null;
  let rest = head[1]!;
  let profile: string | undefined;
  const pf = /^--profile(?=\s|$)\s*(?:"([^"]*)"|(\S*))\s*([\s\S]*)$/.exec(rest);
  if (pf) {
    const id = (pf[1] ?? pf[2] ?? "").trim();
    if (!id || id.startsWith("-")) throw new Error('Name the Buddy profile: --profile <id> (use "quotes" for a name with spaces)');
    profile = id;
    rest = pf[3]!;
  }
  let name = "";
  if (rest.startsWith('"')) {
    const q = /^"([^"]*)"(?=\s|$)\s*([\s\S]*)$/.exec(rest);
    if (!q) throw new Error('The team name has an unclosed or misplaced quote. Use "two words" with one pair of quotes around the name.');
    name = q[1]!.trim();
    if (!name) throw new Error('The team name in quotes is empty. Name the team: /idea --new-team "two words" <text>');
    rest = q[2]!;
  } else {
    const w = /^(\S+)\s*([\s\S]*)$/.exec(rest);
    if (w) {
      if (w[1]!.includes('"')) throw new Error('The team name has a stray quote. Put the whole name in one pair of quotes, or use one word.');
      name = w[1]!;
      rest = w[2]!;
    }
  }
  return { name, idea: rest.trim() || name, ...(profile ? { profile } : {}) };
}

/** The text the "Start it in chat" button leaves in the composer. Carries the chosen Buddy profile so the verb starts the same Buddy the box would. */
export const newTeamVerbDraft = (name: string, profile?: string): string => {
  const n = name.replace(/"/g, " ").replace(/\s+/g, " ").trim();
  const pr = (profile ?? "").replace(/"/g, " ").replace(/\s+/g, " ").trim();
  const p = pr && !pr.startsWith("-") ? `--profile ${/\s/.test(pr) ? `"${pr}"` : pr} ` : "";
  return `/idea --new-team ${p}${n ? (/\s/.test(n) ? `"${n}"` : n) + " " : ""}`;
};

const idea: VerbHandler = async (text, ctx) => {
  const nt = parseNewTeam(text);
  if (nt) {
    if (!nt.name) throw new Error('Name the team: /idea --new-team <name> <text>  (use "quotes" for a name with spaces)');
    // The route the old "New idea" box used for a new team: pin it, then start its Buddy.
    // Loaded here: the pin modules need the browser, and most verbs never pin.
    const [{ createPin, getLastBrainstormProfile }, { spinUpPin }] = await Promise.all([import("./pinActions"), import("./pinFocus")]);
    const profile = nt.profile || getLastBrainstormProfile("");
    const fellBack: string[] = [];
    const pin = await createPin(ctx.teamId, nt.name, nt.idea, { lastProfile: profile || undefined, onBriefFallback: id => fellBack.push(id) });
    // The old box's toast also warned when the brief landed in the app folder; here the receipt carries it. (The old box's onQuickStart(pin)
    // opened the Spin Up picker; the verb has already chosen a profile, so spinUpPin below is the only start.)
    const warn = fellBack.length ? (await import("./PinIdeas")).briefFallbackWarning(fellBack) : "";
    ctx.note([`Pinned ${pin.lane.name}: ${nt.idea}`, warn].filter(Boolean).join(" · "), warn ? "err" : "ok");
    await spinUpPin(pin, profile || undefined);
    return;
  }
  const res = await parkIdeasInInbox({ text, splitDump: true, defaultLaneId: ctx.laneId, teamId: ctx.teamId, source: "ui" });
  ctx.note(res.summary);
};

const log: VerbHandler = async (text, ctx) => {
  const [word, body] = firstWord(text);
  const type = word.toLowerCase() as UiLogType;
  if (!UI_LOG_TYPES.includes(type)) throw new Error(`"${word}" is not a log type. Use one of: ${UI_LOG_TYPES.join(", ")}.`);
  if (!body) throw new Error(`Add the text to log: /log ${type} <text>`);
  if (body.length > LOG_LIMIT) throw new Error(`That is ${body.length} characters. A log line holds ${LOG_LIMIT}.`);
  await postLog(ctx.teamId, { type, text: body });
  ctx.note(`Logged as ${type}: ${body}`);
};

/** The first guest that can answer, waiting while seats are still being checked. */
const firstSeat = () => new Promise<CouncilSeat>((resolve, reject) => {
  watchSeats(signal => fetchCouncilSeats(signal), {
    onReply: reply => {
      const seat = reply.seats.find(s => s.available && !s.pending);
      if (seat) resolve(seat);
      else if (!reply.seats.some(s => s.pending)) reject(new Error("no second model is available right now"));
    },
    onError: reject,
    onGiveUp: () => reject(new Error("the guest models are still being checked")),
  });
});

/** The RiffBot a `/council` question is asked through. Throws when the question is too long or nobody can ask it. */
export function councilRiffBot(question: string, teamId: string): PaseoAgent {
  if (question.length > DEFAULT_LIMITS.maxQuestionChars) throw new Error(`That question is ${question.length} characters. The limit is ${DEFAULT_LIMITS.maxQuestionChars}.`);
  const riffBot = [...getPaseoState().agents.values()].find(a =>
    !a.archivedAt && a.status !== "closed" && a.labels?.team === teamId && bustRoleForAgent(a) === "riffbot" && !isTopicBrainstorm(a));
  if (!riffBot) throw new Error("RiffBot isn't running in this project, so there is nobody to ask through.");
  return riffBot;
}

const council: VerbHandler = async (question, ctx) => {
  const riffBot = councilRiffBot(question, ctx.teamId);
  ctx.note(`Asking a second model: ${question}`);
  // An answer can take 90s: finish in the background so the composer stays usable.
  void (async () => {
    try {
      const seat = await firstSeat();
      // Only the question goes out. Sharing chat messages with a guest model stays a choice made in the dialog.
      const packet = buildPacket([{ id: "q", who: "owner", text: question }], new Set(["q"]));
      const r = await postCouncilAsk({ agentId: riffBot.id, guest: { provider: seat.provider, model: seat.model }, packet, question, lane: "RiffBot" });
      if (r.ask) window.dispatchEvent(new CustomEvent(COUNCIL_ASK_EVENT, { detail: { agentId: riffBot.id, ask: r.ask } }));
      if (!r.ok) throw new Error(r.ask?.status === "timeout" ? `${seat.label} did not answer in time` : r.ask?.error || r.error || "the ask failed");
      ctx.note(`${seat.label} answered. Read it in RiffBot's chat.`);
    } catch (e) {
      ctx.note(`Second model not reached: ${errorText(e)}. You asked: ${question}`, "err");
    }
  })();
};

const ROLE_ALIASES: Record<string, string> = { buddy: "brainstorm" };

/** Role names can be two words ("ux review"), so the longer match wins. */
export function parseSpawn(text: string, roleKeys: readonly string[]): { roleKey: string; prompt: string } | null {
  const [one, rest] = firstWord(text);
  const [two, tail] = firstWord(rest);
  for (const [name, prompt] of [[`${one}-${two}`, tail], [one, rest]] as const) {
    const key = name.toLowerCase();
    const roleKey = ROLE_ALIASES[key] ?? key;
    if (roleKeys.includes(roleKey)) return { roleKey, prompt };
  }
  return null;
}

const SPAWN_TIMEOUT_MS = 90_000;

const spawn: VerbHandler = async (text, ctx) => {
  const state = await fetchRoles();
  const roles = state.roles ?? DEMO_ROLES;
  const keys = visibleRoleKeys(roles);
  const parsed = parseSpawn(text, keys);
  if (!parsed) throw new Error(`"${firstWord(text)[0]}" is not a role. Use one of: ${keys.join(", ")}.`);
  const { roleKey, prompt } = parsed;
  if (roleKey === "lead") {
    ctx.replaceLead(prompt); // the dialog can be cancelled, so the text stays until the new lead exists
    return "keep";
  }
  // A brainstorm without a topic would retire the lane's current Buddy, so its prompt is never optional.
  if (!prompt) throw new Error(`Say what it should do: /spawn ${roleKey} <prompt>`);
  const role = roles[roleKey]!;
  const pick = buildRoleSpawn({ roleKey, role, ladder: state.ladder ?? DEMO_LADDER });
  const lane = getTeams().find(t => t.id === ctx.teamId)?.lanes.find(l => l.id.toLowerCase() === ctx.laneId);
  const laneId = lane?.id ?? ctx.laneId;
  const lead = [...getPaseoState().agents.values()].find(a =>
    !a.archivedAt && a.status !== "closed" && a.labels?.team === ctx.teamId && a.labels.role === "lead" && a.labels.lane?.toLowerCase() === ctx.laneId);
  // Same topic = same Buddy (the older one is retired), so a topic keeps more of the prompt than a job title needs.
  const subject = clip(prompt.replace(/\s+/g, " "), roleKey === "brainstorm" ? 80 : 32);
  const { title, labels } = buildName({
    team: ctx.teamId, laneId, laneName: lane?.name ?? laneId, role: roleKey === "brainstorm" ? "brainstorm" : "worker",
    profile: pick.profile, ord: lead ? String(ordOf(lead)) : "", topic: subject, task: "", job: subject,
  });
  const { approvalPolicy, sandbox, shareMcp } = defaultSpawnConfigFor(pick.provider);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      spawnTeamAgent({ provider: pick.provider, approvalPolicy, sandbox, shareMcp, title, labels: { ...labels, ...pick.labels }, prompt, cwd: ctx.cwd }),
      new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("No reply after 90s. The agent may still have started: check the agent list before you retry.")), SPAWN_TIMEOUT_MS); }),
    ]);
  } finally { clearTimeout(timer); }
  ctx.note(`Started ${role.name} in ${lane?.name ?? laneId}: ${title}`);
};

const handlers: Record<OneChatVerb, VerbHandler> = { idea, log, council, spawn };
const uis = new Map<OneChatVerb, VerbHandler>();

/** Let a surface answer a verb with its own UI instead of the built-in handler. Returns an unregister function. */
export function registerVerbUi(verb: OneChatVerb, ui: VerbHandler): () => void {
  uis.set(verb, ui);
  return () => { if (uis.get(verb) === ui) uis.delete(verb); };
}

export async function runOneChatVerb({ verb, text }: { verb: OneChatVerb; text: string }, ctx: VerbContext): Promise<void | "keep"> {
  const ui = uis.get(verb);
  if (ui) return ui(text, ctx);
  if (!text) throw new Error(`Usage: /${verb} ${verbInfo(`/${verb}`)!.usage}`);
  return handlers[verb](text, ctx);
}
