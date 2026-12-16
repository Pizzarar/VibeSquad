import { makeAuditFinding } from "../../registry/audit.mjs";

const SEVERITY = {
  NAR001: "error", NAR002: "warn", NAR003: "warn", NAR004: "error",
  NAR005: "warn", NAR006: "error", NAR007: "info", NAR008: "error",
  NAR009: "warn", NAR010: "error", NAR011: "error", NAR012: "error",
};

function append(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

function reachableFrom(starts, outgoing) {
  const pending = [...starts];
  const seen = new Set(pending);
  for (const node of pending) {
    for (const next of outgoing.get(node) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push(next);
    }
  }
  return seen;
}

function checkDialogue(trees, nodes, starts, outgoing, emit) {
  // A walk from every entry also covers nodes entered through cross-tree jumps.
  const reachable = reachableFrom(starts.values(), outgoing);
  for (const tree of trees) {
    const start = starts.get(tree.id);
    // A bad start already has a reference finding. There is no root to walk.
    for (const node of nodes.get(tree.id) ?? []) {
      const { choices, goto, startsQuest, end } = node.data;
      if (!choices?.length && !goto && !startsQuest && end !== true) {
        emit("NAR001", node, node.location, `Node '${node.id}' has no exit.`);
      }
      if (start && !reachable.has(node.id)) {
        emit("NAR002", node, node.location, `Node '${node.id}' cannot be reached from any dialogue entry.`);
      }
    }
  }
}

function checkQuests(quests, edges, emit) {
  const linked = new Set();
  const prerequisites = new Map();
  for (const edge of edges) {
    if (edge.status !== "resolved" || edge.target.kind !== "quest") continue;
    if (["unlocks", "requires-quest", "starts-quest"].includes(edge.relation)) linked.add(edge.target.id);
    if (edge.relation === "requires-quest" && edge.location.pointer.startsWith("/requires/")) {
      append(prerequisites, edge.source.id, edge);
    }
  }
  const visited = new Set();
  const active = new Set();
  for (const quest of quests) {
    if (!quest.data.giver && !quest.data.trigger && !linked.has(quest.id)) {
      emit("NAR003", quest, quest.location, `Quest '${quest.id}' has no entry point or incoming quest link.`);
    }
    if (visited.has(quest.id)) continue;
    const stack = [];
    function enter(id) {
      visited.add(id);
      active.add(id);
      stack.push({ id, edges: (prerequisites.get(id) ?? []).values() });
    }
    enter(quest.id);
    while (stack.length) {
      const frame = stack.at(-1);
      const { value: edge, done } = frame.edges.next();
      if (done) {
        active.delete(frame.id);
        stack.pop();
      } else if (active.has(edge.target.id)) {
        const cycle = stack.slice(stack.findIndex(({ id }) => id === edge.target.id)).map(({ id }) => id);
        emit("NAR006", edge.source, edge.location, `Quest prerequisite cycle: ${[...cycle, edge.target.id].join(" → ")}.`);
      } else if (!visited.has(edge.target.id)) {
        enter(edge.target.id);
      }
    }
  }
}

function checkFlags(flags, flagEdges, emit) {
  const reads = new Map();
  const written = new Set();
  for (const edge of flagEdges) {
    if (edge.relation === "flag-set") written.add(edge.target.id);
    else append(reads, edge.target.id, edge.value);
  }
  for (const flag of flags) {
    const values = reads.get(flag.id) ?? [];
    if (written.has(flag.id) && values.length === 0) {
      emit("NAR007", flag, flag.location, `Flag '${flag.id}' is set but never read.`);
    }
    if (!written.has(flag.id) && values.some((value) => value !== flag.data.default)) {
      emit("NAR008", flag, flag.location, `Flag '${flag.id}' is required to differ from its default but is never set.`);
    }
  }
}

function checkFlagReachability(quests, starts, edges, flags, emit) {
  const obtainable = new Map(flags.map(({ id, data }) => [id, new Set([data.default])]));
  const reads = new Map();
  const writes = new Map();
  const transitions = new Map();
  const choiceWrites = new Map();
  // Group the B1 edges by their authored choice, outcome, node, or quest gate.
  for (const edge of edges) {
    if (edge.status !== "resolved") continue;
    const { pointer } = edge.location;
    const owner = edge.source.id;
    const localPointer = edge.source.kind === "dialogue-node" ? pointer.replace(/^\/nodes\/[^/]+/, "") : pointer;
    if (edge.relation === "flag-read") {
      append(reads, owner + localPointer.slice(0, localPointer.lastIndexOf("/flags/")), edge);
    } else if (edge.relation === "flag-set") {
      const key = owner + localPointer.slice(0, localPointer.lastIndexOf("/sets/"));
      if (localPointer.startsWith("/choices/") && !writes.has(key)) append(choiceWrites, owner, key);
      append(writes, key, edge);
    } else if (edge.relation === "choice" || edge.relation === "goto") {
      const gate = edge.relation === "choice" ? owner + localPointer.slice(0, -"/to".length) + "/requires" : null;
      append(transitions, owner, { target: edge.target.id, gate });
    }
  }
  const canPass = (gate) => (reads.get(gate) ?? []).every(({ target, value }) => obtainable.get(target.id).has(value));
  const reached = new Set(starts.values());
  const outcomes = quests.flatMap((quest) => {
    return quest.data.outcomes.map((outcome, i) => {
      const pointer = `/outcomes/${i}`;
      return { quest, outcome, pointer, key: quest.id + pointer };
    });
  });
  const possible = new Set();
  let changed;
  function grant(key) {
    for (const { target, value } of writes.get(key) ?? []) {
      const values = obtainable.get(target.id);
      if (values.has(value)) continue;
      values.add(value);
      changed = true;
    }
  }
  // Monotonic fixed point. Keep old values and allow all dialogue entries.
  // Quest completion, ordering and correlations between flags are unconstrained.
  do {
    changed = false;
    for (const node of reached) {
      grant(node);
      for (const choice of choiceWrites.get(node) ?? []) {
        if (canPass(choice + "/requires")) grant(choice);
      }
      for (const { target, gate } of transitions.get(node) ?? []) {
        if (gate && !canPass(gate)) continue;
        if (!reached.has(target)) {
          reached.add(target);
          changed = true;
        }
      }
    }
    for (const { quest, key } of outcomes) {
      if (possible.has(key) || !canPass(quest.id + "/requires") || !canPass(key + "/requires")) continue;
      possible.add(key);
      grant(key);
    }
  } while (changed);
  for (const quest of quests) {
    for (const [i, step] of quest.data.steps.entries()) {
      const pointer = `/steps/${i}`;
      if (canPass(quest.id + pointer + "/completeWhen")) continue;
      const id = quest.id + "#" + step.id;
      emit("NAR009", { kind: "quest-step", id }, { file: quest.location.file, pointer },
        `Step '${id}' requires an unobtainable flag value to complete.`);
    }
  }
  for (const { quest, outcome, pointer, key } of outcomes) {
    if (!possible.has(key)) {
      const id = quest.id + "#" + outcome.id;
      emit("NAR009", { kind: "quest-outcome", id }, { file: quest.location.file, pointer },
        `Outcome '${id}' requires an unobtainable flag value.`);
    }
  }
}

function checkInventory(index, emit) {
  const seen = new Map();
  const declarations = [
    ...index.records.filter((record) => ["entity", "quest", "dialogue"].includes(record.kind) && typeof record.data?.id === "string" && record.data.id),
    ...index.declarations.filter(({ kind }) => kind === "flag"),
  ];
  for (const record of declarations) {
    const first = seen.get(record.id);
    if (!first) seen.set(record.id, record.location.file);
    else if (first !== record.location.file) {
      emit("NAR011", record, record.location, `ID '${record.id}' is also declared in '${first}'.`);
    }
  }
  const ignore = index.folder + "/.gdignore";
  if (!index.files.includes(ignore)) {
    emit("NAR012", { kind: "file", id: ignore }, { file: ignore, pointer: "" }, "Studio requires a .gdignore file.");
  }
  for (const file of index.files) {
    const relative = file.slice(index.folder.length + 1);
    const segments = relative.toLowerCase().split("/");
    const name = segments.at(-1);
    if (segments.includes(".cache") || (segments.length > 1 && segments[0] === "cache")
      || /^(?:(?:story-)?(?:index|cache)\.json|\.story-index-.+\.tmp)$/.test(name)) {
      emit("NAR012", { kind: "file", id: file }, { file, pointer: "" }, `Derived cache file '${file}' belongs outside Studio.`);
    }
  }
}

/** Run Studio's twelve narrative rules against the working-tree index. */
export function run(index) {
  const dismissals = new Map();
  for (const record of index.records) {
    if (!record.valid || record.kind !== "dismissal") continue;
    const id = record.location.file.split("/").at(-1).split(".")[0];
    const { by, at, reason } = record.data;
    if (!dismissals.has(id)) dismissals.set(id, { by, at, reason });
  }
  const findings = new Map();
  function emit(rule, subject, location, msg) {
    const { kind } = subject;
    const id = subject.id || location.file;
    const params = new URLSearchParams({ squad: index.squad, ws: "storybook", node: id });
    const finding = makeAuditFinding({
      domain: "narrative", signal: "integrity", lane: "storybook", rule, severity: SEVERITY[rule],
      subject: { kind, id }, location, source: { path: location.file, line: null }, msg, deepLink: "?" + params,
    });
    const previous = findings.get(finding.id);
    if (previous) {
      if (!previous.message.split("\n").includes(msg)) {
        previous.msg += "\n" + msg;
        previous.message = previous.msg;
      }
      return;
    }
    finding.dismissed = dismissals.get(finding.id) ?? null;
    findings.set(finding.id, finding);
  }

  for (const { rule, subject, location, message } of index.errors) emit(rule, subject, location, message);
  const resolved = [];
  for (const edge of index.edges) {
    if (edge.status === "resolved") resolved.push(edge);
    if (edge.status === "deleted") {
      emit("NAR005", edge.source, edge.location, `Reference '${edge.ref}' points to a deleted ID.`);
    }
  }
  const symbols = Object.values(index.symbols).filter(({ deleted }) => !deleted);
  const trees = symbols.filter(({ kind, recordKind }) => kind === "dialogue" && recordKind === "dialogue");
  const quests = symbols.filter(({ recordKind }) => recordKind === "quest");
  const nodes = new Map();
  for (const node of symbols) {
    if (node.recordKind !== "dialogue" || node.parent === null) continue;
    append(nodes, node.parent, node);
  }
  const starts = new Map();
  const outgoing = new Map();
  for (const edge of resolved) {
    if (edge.relation === "start") starts.set(edge.source.id, edge.target.id);
    if (edge.relation === "goto" || edge.relation === "choice") append(outgoing, edge.source.id, edge.target.id);
  }
  const flags = Object.values(index.flags);
  checkDialogue(trees, nodes, starts, outgoing, emit);
  checkQuests(quests, resolved, emit);
  checkFlags(flags, resolved.filter(({ relation }) => relation.startsWith("flag-")), emit);
  checkFlagReachability(quests, starts, resolved, flags, emit);
  checkInventory(index, emit);
  return [...findings.values()];
}
