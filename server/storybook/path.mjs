// PR22 B7: one path model for `vs story path`, /api/storybook/:project/path and the Studio simulator.
// Pure data over the Studio index (symbols, flags, edges, records). No Node APIs: the UI bundles it.
//
// Walk semantics (exact over the authored data, unlike NAR009's over-approximation):
// - State: the current dialogue node (or none, between conversations), every declared flag's value,
//   the started quests and the taken outcomes.
// - Entering a node applies its `sets`, starts its `startsQuest` and any quest whose `trigger` it is.
// - A choice applies its `sets` and enters its `to`, if its `requires` hold. `goto` enters its target.
//   `end: true` (or a quest-starting node with no other exit) leaves the conversation.
// - A started quest offers each outcome once the quest's `requires`, every step's `completeWhen` and the
//   outcome's `requires` hold. Taking it applies `sets` and starts `unlocks`. One outcome per quest.
// - Outside a conversation, a started quest's step dialogues can be opened at their `start`.
// - A quest nothing starts (no startsQuest, trigger or unlock) is open from the beginning.
// Unresolved references never pass: a choice to a missing node is broken, an unknown flag never matches.

export const PATH_STATE_LIMIT = 20_000;

export class PathError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

const own = (object, key) => Object.prototype.hasOwnProperty.call(object ?? {}, key);
const sortedKeys = (object) => Object.keys(object).sort();
const show = (value) => JSON.stringify(value);

/** Resolve a flag key the way the adapter does: qualified `ns.key`, or a bare key unique across namespaces. */
export function resolveFlag(index, key) {
  if (own(index.flags, key)) return key;
  if (typeof key !== "string" || key.includes(".")) throw new PathError("unknown-flag", `Unknown flag ${key}.`);
  const matches = Object.keys(index.flags).filter((id) => id.endsWith("." + key)).sort();
  if (matches.length > 1) throw new PathError("ambiguous-flag", `Ambiguous flag ${key}. Use one of ${matches.join(", ")}.`);
  if (!matches.length) throw new PathError("unknown-flag", `Unknown flag ${key}.`);
  return matches[0];
}

function coerce(index, id, raw) {
  const { type } = index.flags[id].data;
  let value = raw;
  if (typeof raw === "string") {
    if (type === "bool") value = raw === "true" ? true : raw === "false" ? false : raw;
    else if (type === "int") value = /^-?\d+$/.test(raw) ? Number(raw) : raw;
  }
  const ok = type === "bool" ? typeof value === "boolean"
    : type === "int" ? Number.isSafeInteger(value)
      : type === "string" ? typeof value === "string" : value !== undefined;
  if (!ok) throw new PathError("bad-flag-value", `Flag ${id} is ${type}; ${show(raw)} is not a ${type} value.`);
  return value;
}

/**
 * Parse a flag preset: "k=v,k2=v2" (CLI/API) or an object (UI). Keys may be bare or qualified.
 * Returns `{ <flagId>: value }` with values coerced to the declared type.
 */
export function parseFlagPreset(index, preset) {
  const out = {};
  if (preset === undefined || preset === null || preset === "") return out;
  const pairs = typeof preset === "string"
    ? preset.split(",").filter((part) => part.trim()).map((part) => {
      const at = part.indexOf("=");
      if (at < 1) throw new PathError("bad-flag-preset", `Flag presets look like key=value; got ${show(part.trim())}.`);
      return [part.slice(0, at).trim(), part.slice(at + 1).trim()];
    })
    : Object.entries(preset);
  for (const [key, raw] of pairs) {
    const id = resolveFlag(index, key);
    if (own(out, id)) throw new PathError("bad-flag-preset", `Flag ${id} is set twice in the preset.`);
    out[id] = coerce(index, id, raw);
  }
  return out;
}

function studioConfig(index) {
  return (index.records ?? []).find((record) => record.kind === "studio" && record.valid)?.data ?? null;
}

/** Build the walkable model once per index. */
export function buildPathModel(index) {
  const at = new Map();
  for (const edge of index.edges ?? []) {
    const key = edge.source.id + "|" + edge.location.pointer;
    at.set(key, edge);
  }
  const bySource = new Map();
  for (const edge of index.edges ?? []) {
    if (!bySource.has(edge.source.id)) bySource.set(edge.source.id, []);
    bySource.get(edge.source.id).push(edge);
  }
  const edgesUnder = (source, prefix) => (bySource.get(source.id) ?? [])
    .filter((edge) => edge.location.pointer.startsWith(prefix + "/"));
  const target = (edge) => (edge?.status === "resolved" ? edge.target.id : null);
  function requirements(source, prefix) {
    const list = [];
    for (const edge of edgesUnder(source, prefix)) {
      const rest = edge.location.pointer.slice(prefix.length);
      if (edge.relation === "flag-read" && rest.startsWith("/flags/")) {
        list.push({ kind: "flag", flag: target(edge), ref: edge.ref, value: edge.value });
      } else if (edge.relation === "requires-quest" && rest.startsWith("/quests/")) {
        list.push({ kind: "quest", quest: target(edge), ref: edge.ref });
      }
    }
    return list;
  }
  const effects = (source, prefix) => edgesUnder(source, prefix)
    .filter((edge) => edge.relation === "flag-set" && edge.location.pointer.slice(prefix.length).startsWith("/"))
    .map((edge) => ({ flag: target(edge), ref: edge.ref, value: edge.value }));

  const defaults = {};
  for (const id of sortedKeys(index.flags ?? {})) defaults[id] = index.flags[id].data.default;

  const nodes = new Map();
  const quests = new Map();
  const triggers = new Map();
  const started = new Set();
  for (const symbol of Object.values(index.symbols ?? {})) {
    if (symbol.deleted) continue;
    if (symbol.kind === "dialogue-node") {
      const base = symbol.location.pointer;
      const data = symbol.data ?? {};
      const startsEdge = at.get(symbol.id + "|" + base + "/startsQuest");
      const gotoEdge = at.get(symbol.id + "|" + base + "/goto");
      const choices = (data.choices ?? []).map((choice, i) => {
        const pointer = base + "/choices/" + i;
        const to = at.get(symbol.id + "|" + pointer + "/to");
        return {
          index: i, text: choice.text, to: target(to), ref: to?.ref ?? choice.to, status: to?.status ?? "unresolved",
          requires: requirements(symbol, pointer + "/requires"), sets: effects(symbol, pointer + "/sets"),
        };
      });
      nodes.set(symbol.id, {
        id: symbol.id, parent: symbol.parent, text: data.text ?? "", speaker: data.speaker ?? index.symbols[symbol.parent]?.data?.speaker ?? null,
        sets: effects(symbol, base + "/sets"), startsQuest: target(startsEdge),
        goto: gotoEdge ? { to: target(gotoEdge), ref: gotoEdge.ref, status: gotoEdge.status } : null,
        end: data.end === true, choices,
      });
      if (target(startsEdge)) started.add(target(startsEdge));
    } else if (symbol.kind === "quest") {
      const data = symbol.data;
      const trigger = target(at.get(symbol.id + "|/trigger"));
      if (trigger) {
        if (!triggers.has(trigger)) triggers.set(trigger, []);
        triggers.get(trigger).push(symbol.id);
        started.add(symbol.id);
      }
      const steps = (data.steps ?? []).map((step, i) => ({
        id: symbol.id + "#" + step.id, text: step.text ?? "",
        completeWhen: requirements(symbol, "/steps/" + i + "/completeWhen"),
        dialogue: target(at.get(symbol.id + "|/steps/" + i + "/dialogue")),
      }));
      const outcomes = (data.outcomes ?? []).map((outcome, i) => {
        const pointer = "/outcomes/" + i;
        return {
          id: symbol.id + "#" + outcome.id, ending: outcome.ending === true,
          requires: requirements(symbol, pointer + "/requires"), sets: effects(symbol, pointer + "/sets"),
          unlocks: edgesUnder(symbol, pointer + "/unlocks").map(target).filter(Boolean),
        };
      });
      for (const outcome of outcomes) for (const id of outcome.unlocks) started.add(id);
      quests.set(symbol.id, { id: symbol.id, title: data.title ?? symbol.id, requires: requirements(symbol, "/requires"), steps, outcomes });
    }
  }
  for (const quest of quests.values()) quest.open = !started.has(quest.id);
  return { index, defaults, nodes, quests, triggers };
}

// ---- state ---------------------------------------------------------------------------------------

function freeze(state) {
  state.active.sort();
  state.done.sort();
  return state;
}
const keyOf = (model, state) => [state.node ?? "", ...Object.keys(model.defaults).map((id) => show(state.flags[id])),
  "|", ...state.active, "|", ...state.done].join("\u0000");
const clone = (state) => ({ node: state.node, flags: { ...state.flags }, active: [...state.active], done: [...state.done] });
const questDone = (state, quest) => state.done.some((id) => id.startsWith(quest + "#"));

function activate(state, quest) {
  if (!quest || state.active.includes(quest) || questDone(state, quest)) return;
  state.active.push(quest);
}
function applySets(state, sets) {
  for (const { flag, value } of sets) if (flag) state.flags[flag] = value;
}
function enter(model, state, nodeId) {
  state.node = nodeId;
  const node = model.nodes.get(nodeId);
  if (!node) return;
  applySets(state, node.sets);
  activate(state, node.startsQuest);
  for (const quest of model.triggers.get(nodeId) ?? []) activate(state, quest);
}

/** What a requirement list still lacks in this state. Each entry names the flag or quest and the value needed. */
export function missingFor(model, state, requires) {
  const missing = [];
  for (const need of requires) {
    if (need.kind === "flag") {
      const have = need.flag ? state.flags[need.flag] : undefined;
      if (!need.flag || have !== need.value) {
        missing.push({ kind: "flag", flag: need.flag, ref: need.ref, need: need.value, have, ...(need.flag ? {} : { unknown: true }) });
      }
    } else if (!need.quest || !questDone(state, need.quest)) {
      missing.push({ kind: "quest", quest: need.quest, ref: need.ref, need: "completed", ...(need.quest ? {} : { unknown: true }) });
    }
  }
  return missing;
}

function outcomeGate(model, quest, outcome) {
  return [...quest.requires, ...quest.steps.flatMap((step) => step.completeWhen), ...outcome.requires];
}

/** Resolve where a walk starts: `from`, else studio.yaml gameStart, else the single dialogue nothing enters. */
export function resolveStart(model, from) {
  const { index } = model;
  if (from) {
    const symbol = own(index.symbols, from) ? index.symbols[from] : null;
    if (symbol && !symbol.deleted && symbol.kind === "dialogue-node") return { id: from, node: from, source: "from" };
    if (symbol && !symbol.deleted && symbol.kind === "dialogue") {
      const node = from + "#" + symbol.data.start;
      if (model.nodes.has(node)) return { id: from, node, source: "from" };
    }
    if (symbol && !symbol.deleted && symbol.kind === "quest") return { id: from, node: null, quest: from, source: "from" };
    throw new PathError("bad-start", `Cannot start at ${from}: use a dialogue, dialogue node or quest ID.`);
  }
  const gameStart = studioConfig(index)?.gameStart;
  if (gameStart) {
    if (!model.nodes.has(gameStart)) {
      throw new PathError("bad-start", `gameStart ${gameStart} in studio.yaml is not a dialogue node.`);
    }
    return { id: gameStart, node: gameStart, source: "gameStart" };
  }
  const entered = new Set();
  for (const edge of index.edges ?? []) {
    if (edge.status === "resolved" && ["choice", "goto", "trigger"].includes(edge.relation) &&
        edge.source.id.split("#")[0] !== edge.target.id.split("#")[0]) entered.add(edge.target.id);
  }
  const candidates = Object.values(index.symbols ?? {})
    .filter((symbol) => symbol.kind === "dialogue" && !symbol.deleted)
    .map((symbol) => symbol.id + "#" + symbol.data.start)
    .filter((node) => model.nodes.has(node) && !entered.has(node)).sort();
  if (candidates.length === 1) return { id: candidates[0], node: candidates[0], source: "inferred" };
  if (!candidates.length) throw new PathError("no-start", "No dialogue can start the game. Set gameStart in studio/studio.yaml or pick a start.");
  throw new PathError("ambiguous-start",
    `Several dialogues could start the game: ${candidates.join(", ")}. Set gameStart in studio/studio.yaml or pick a start.`,
    { candidates });
}

/** The initial walk state for a start and a flag preset (`{flagId: value}`, from parseFlagPreset). */
export function initialState(model, start, preset = {}) {
  const state = { node: null, flags: { ...model.defaults, ...preset }, active: [], done: [] };
  for (const quest of model.quests.values()) if (quest.open) activate(state, quest.id);
  if (start.quest) activate(state, start.quest);
  if (start.node) enter(model, state, start.node);
  return freeze(state);
}

/** Every action in this state, locked or not. Locked/broken actions carry `missing`/`broken` and are not walkable. */
export function actionsFor(model, state) {
  const actions = [];
  const node = state.node ? model.nodes.get(state.node) : null;
  if (node) {
    for (const choice of node.choices) {
      const missing = missingFor(model, state, choice.requires);
      actions.push({ kind: "choice", index: choice.index, text: choice.text, to: choice.to, ref: choice.ref,
        broken: !choice.to, missing, available: !!choice.to && !missing.length });
    }
    if (node.goto) {
      actions.push({ kind: "goto", text: "Continue", to: node.goto.to, ref: node.goto.ref, broken: !node.goto.to,
        missing: [], available: !!node.goto.to });
    }
    if (node.end || (node.startsQuest && !node.choices.length && !node.goto)) {
      actions.push({ kind: "leave", text: "End conversation", to: null, missing: [], available: true });
    }
  }
  for (const questId of state.active) {
    const quest = model.quests.get(questId);
    if (!quest) continue;
    for (const outcome of quest.outcomes) {
      const missing = missingFor(model, state, outcomeGate(model, quest, outcome));
      actions.push({ kind: "outcome", quest: quest.id, outcome: outcome.id, text: `Complete ${quest.title}: ${outcome.id.split("#")[1]}`,
        ending: outcome.ending, missing, available: !missing.length });
    }
  }
  if (!node) {
    const seen = new Set();
    for (const questId of state.active) {
      for (const step of model.quests.get(questId)?.steps ?? []) {
        const symbol = step.dialogue ? model.index.symbols[step.dialogue] : null;
        const to = symbol ? step.dialogue + "#" + symbol.data.start : null;
        if (!to || !model.nodes.has(to) || seen.has(to)) continue;
        seen.add(to);
        actions.push({ kind: "talk", quest: questId, step: step.id, text: `Talk: ${step.text || step.id}`, to, missing: [], available: true });
      }
    }
  }
  return actions;
}

/** Take an available action. Returns the next state; throws on a locked or broken action. */
export function applyAction(model, state, action) {
  if (!action?.available) {
    const why = action?.broken ? `its target ${action.ref} does not exist` : describeMissing(action?.missing ?? []);
    throw new PathError("locked", `That action is unavailable: ${why}.`);
  }
  const next = clone(state);
  if (action.kind === "choice") {
    applySets(next, model.nodes.get(state.node).choices[action.index].sets);
    enter(model, next, action.to);
  } else if (action.kind === "goto" || action.kind === "talk") {
    enter(model, next, action.to);
  } else if (action.kind === "leave") {
    next.node = null;
  } else if (action.kind === "outcome") {
    const quest = model.quests.get(action.quest);
    const outcome = quest.outcomes.find((item) => item.id === action.outcome);
    applySets(next, outcome.sets);
    next.active = next.active.filter((id) => id !== quest.id);
    next.done.push(outcome.id);
    for (const id of outcome.unlocks) activate(next, id);
  }
  return freeze(next);
}

/** Human text for missing requirements: "beacon.has_oil = true (now false)". */
export function describeMissing(missing) {
  return missing.map((item) => item.kind === "flag"
    ? (item.unknown ? `unknown flag ${item.ref}` : `${item.flag} = ${show(item.need)} (now ${show(item.have)})`)
    : (item.unknown ? `unknown quest ${item.ref}` : `${item.quest} completed`)).join(", ");
}

/** A walk state for display: the current node, every action and the live flags. */
export function describeState(model, state) {
  const node = state.node ? model.nodes.get(state.node) : null;
  return {
    node: node ? { id: node.id, text: node.text, speaker: node.speaker } : null,
    actions: actionsFor(model, state),
    flags: { ...state.flags }, active: [...state.active], done: [...state.done],
  };
}

// ---- shortest path -------------------------------------------------------------------------------

/** Resolve a path target. Throws `missing-target` for IDs that do not exist (including unresolved references). */
export function resolveTarget(model, to) {
  const { index } = model;
  const symbol = own(index.symbols, to) ? index.symbols[to] : null;
  if (symbol?.deleted) throw new PathError("deleted-target", `${to} is deleted.`);
  if (symbol?.kind === "dialogue-node") return { id: to, kind: "node", node: to };
  if (symbol?.kind === "dialogue") return { id: to, kind: "node", node: to + "#" + symbol.data.start };
  if (symbol?.kind === "quest") return { id: to, kind: "quest", quest: to };
  const [parent, slug, ...rest] = String(to).split("#");
  const quest = !rest.length && slug ? model.quests.get(parent) : null;
  if (quest) {
    const outcome = quest.outcomes.find((item) => item.id === to);
    if (outcome) return { id: to, kind: "outcome", quest: parent, outcome: to };
    const step = quest.steps.find((item) => item.id === to);
    if (step) return { id: to, kind: "step", quest: parent, step };
  }
  if (symbol || own(index.flags, to)) {
    throw new PathError("bad-target", `Cannot walk to ${to}: use a dialogue, dialogue node, quest, quest step or outcome.`);
  }
  const refs = (index.edges ?? []).filter((edge) => edge.status !== "resolved" && edge.ref === to).map((edge) => edge.source.id);
  throw new PathError("missing-target", `Unknown path target ${to}.` +
    (refs.length ? ` It is referenced by ${[...new Set(refs)].join(", ")} but does not exist.` : ""), { referencedBy: [...new Set(refs)] });
}

function reached(model, state, target) {
  if (target.kind === "node") return state.node === target.node;
  if (target.kind === "quest") return state.active.includes(target.quest) || questDone(state, target.quest);
  if (target.kind === "outcome") return state.done.includes(target.outcome);
  return state.active.includes(target.quest) && !missingFor(model, state, target.step.completeWhen).length;
}

function prerequisiteCycle(model, quest) {
  const path = [];
  const seen = new Set();
  function visit(id) {
    if (id === quest && path.length) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    path.push(id);
    for (const need of model.quests.get(id)?.requires ?? []) {
      if (need.kind === "quest" && need.quest && visit(need.quest)) return true;
    }
    path.pop();
    return false;
  }
  return visit(quest) ? [...path, quest] : null;
}

// Why the target never became reachable: the locks on every action that would have reached it.
function blockersFor(model, states, target) {
  const found = new Map();
  const add = (item) => found.set(show(item), item);
  let questSeen = false;
  for (const state of states) {
    for (const action of actionsFor(model, state)) {
      const hits = target.kind === "node" ? action.to === target.node || action.ref === target.node
        : target.kind === "outcome" ? action.outcome === target.outcome
          : target.kind === "step" ? action.kind === "outcome" && action.quest === target.quest : false;
      if (!hits || action.available) continue;
      if (action.broken) add({ kind: "broken", at: state.node, ref: action.ref });
      for (const item of target.kind === "step" ? missingFor(model, state, target.step.completeWhen) : action.missing) add(item);
    }
    if (target.quest && (state.active.includes(target.quest) || questDone(state, target.quest))) questSeen = true;
  }
  if (target.quest && !questSeen) add({ kind: "not-started", quest: target.quest });
  for (const item of found.values()) {
    if (item.kind !== "quest" || !item.quest) continue;
    const cycle = prerequisiteCycle(model, item.quest);
    if (cycle) item.cycle = cycle;
  }
  if (!found.size) add({ kind: "unreachable" });
  return [...found.values()];
}

function stepOf(model, state, action, next) {
  const step = { kind: action.kind, at: state.node, to: next.node, text: action.text };
  if (action.kind === "choice") step.index = action.index;
  if (action.kind === "outcome") step.outcome = action.outcome;
  if (action.kind === "talk") step.quest = action.quest;
  const changed = Object.keys(next.flags).filter((id) => next.flags[id] !== state.flags[id]);
  if (changed.length) step.sets = Object.fromEntries(changed.map((id) => [id, next.flags[id]]));
  return step;
}

// Every flag value a gate on the path required, so the caller can see which preset the path depends on.
function needsAlong(model, states, actions) {
  const needs = {};
  actions.forEach((action, i) => {
    const state = states[i];
    let requires = [];
    if (action.kind === "choice") requires = model.nodes.get(state.node).choices[action.index].requires;
    if (action.kind === "outcome") {
      const quest = model.quests.get(action.quest);
      requires = outcomeGate(model, quest, quest.outcomes.find((item) => item.id === action.outcome));
    }
    for (const need of requires) if (need.kind === "flag" && need.flag) needs[need.flag] = need.value;
  });
  return needs;
}

/**
 * Shortest walk (fewest actions) from the start to `to`. Breadth-first over whole states, so cycles in
 * dialogue or quest prerequisites terminate. Returns `{ found, start, target, preset, steps, needs }`, or
 * `{ found: false, blockers }`. `limited` marks a search that hit PATH_STATE_LIMIT before finishing.
 */
export function findPath(index, { to, from, flags, limit = PATH_STATE_LIMIT, model = buildPathModel(index) } = {}) {
  if (!to) throw new PathError("bad-target", "A path needs a target (--to <id>).");
  const preset = parseFlagPreset(index, flags);
  const target = resolveTarget(model, to);
  const start = resolveStart(model, from);
  const first = initialState(model, start, preset);
  const base = { supported: true, start: { id: start.id, node: start.node, source: start.source }, target: { id: target.id, kind: target.kind }, preset };
  const seen = new Map([[keyOf(model, first), null]]);
  const queue = [first];
  const parents = new Map([[first, null]]);
  let limited = false;
  for (let i = 0; i < queue.length; i++) {
    const state = queue[i];
    if (reached(model, state, target)) {
      const chain = [];
      for (let link = parents.get(state), current = state; link; current = link.state, link = parents.get(link.state)) {
        chain.unshift({ state: link.state, action: link.action, next: current });
      }
      return { ...base, found: true, steps: chain.map(({ state: s, action, next }) => stepOf(model, s, action, next)),
        needs: needsAlong(model, chain.map((link) => link.state), chain.map((link) => link.action)), explored: queue.length };
    }
    for (const action of actionsFor(model, state)) {
      if (!action.available) continue;
      const next = applyAction(model, state, action);
      const key = keyOf(model, next);
      if (seen.has(key)) continue;
      if (seen.size >= limit) { limited = true; continue; }
      seen.set(key, null);
      parents.set(next, { state, action });
      queue.push(next);
    }
  }
  return { ...base, found: false, steps: [], blockers: blockersFor(model, queue, target), explored: queue.length, ...(limited ? { limited: true } : {}) };
}

/** One-line text for a path step, shared by the CLI and the simulator's Jump to list. */
export function describeStep(step) {
  const sets = step.sets ? " sets " + Object.entries(step.sets).map(([id, value]) => `${id}=${show(value)}`).join(", ") : "";
  if (step.kind === "choice") return `${step.at}: choose "${step.text}" → ${step.to}${sets}`;
  if (step.kind === "goto") return `${step.at}: continue → ${step.to}${sets}`;
  if (step.kind === "talk") return `talk → ${step.to}${sets}`;
  if (step.kind === "leave") return `${step.at}: end conversation`;
  return `complete ${step.outcome}${sets}`;
}

/** Human-readable blocker line. */
export function describeBlocker(item) {
  if (item.kind === "flag" || item.kind === "quest") {
    return "needs " + describeMissing([item]) + (item.cycle ? ` (prerequisite cycle ${item.cycle.join(" → ")})` : "");
  }
  if (item.kind === "broken") return `${item.at} points to ${item.ref}, which does not exist`;
  if (item.kind === "not-started") return `${item.quest} is never started`;
  return "no walk reaches it";
}

/** Flag ledger: each declared flag with its type, default, setters and readers (the same rows for CLI and UI). */
export function flagLedger(index, id) {
  const rows = new Map(sortedKeys(index.flags ?? {}).map((flagId) => {
    const flag = index.flags[flagId];
    return [flagId, { id: flagId, ...flag.data, location: flag.location, reads: [], sets: [] }];
  }));
  for (const edge of index.edges ?? []) {
    if (edge.status !== "resolved" || !["flag-read", "flag-set"].includes(edge.relation)) continue;
    rows.get(edge.target.id)?.[edge.relation === "flag-read" ? "reads" : "sets"].push(edge);
  }
  if (id === undefined) return [...rows.values()];
  return [rows.get(resolveFlag(index, id))];
}

/** Distinct source IDs of a ledger row's setters and readers, sorted (the ledger's set-by / read-by lists). */
export function ledgerSources(edges) {
  return [...new Set(edges.map((edge) => edge.source.id))].sort();
}

/**
 * Findings that belong to a ledger row: the flag's own (e.g. NAR007/NAR008), plus findings on a setter or
 * reader whose location encloses the set/read reference (e.g. NAR009 on `quest.light_beacon#lit` at
 * `/outcomes/0`, which holds `requires.flags.has_oil`). A reader's unrelated findings (a broken sibling
 * choice) stay off the row.
 */
export function flagFindings(row, findings) {
  const refs = [...row.sets, ...row.reads];
  const encloses = (finding) => refs.some((edge) => {
    const source = edge.source.id;
    const subject = finding.subject?.id ?? "";
    if (subject !== source && !subject.startsWith(source + "#") && !source.startsWith(subject + "#")) return false;
    const at = finding.location;
    if (!at) return subject === source;
    if (at.file !== edge.location.file) return false;
    return at.pointer === "" || edge.location.pointer === at.pointer || edge.location.pointer.startsWith(at.pointer + "/");
  });
  return findings.filter((finding) => finding.subject?.id === row.id || encloses(finding));
}
