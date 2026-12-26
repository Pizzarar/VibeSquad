// Cross-file content checks (PLAN_CONTENT_CHECKS.md B1):
//   #20 (warn) duplicate (item_id, qty) asks across different givers (quest deliveries + relation/encouragement asks),
//              plus duplicate (item_id, qty) rows within the same giver's encouragement list.
//   #21 (warn) quest-chain shape homogeneity: >=75% of chains (when >=4 chains) share one opener type (hint, not error),
//              or >=2 chains (length >=2) share an identical task-type sequence.
//   #22 (info) uncovered locations (contiguous numbered bands collapsed into one finding) and uncovered skills
//              (collapsed into one summary finding). Gaps may be deliberate, so severity is info.
//
// Works from whatever entities/links the adapter exposes and returns [] cleanly when trader relations, skills,
// locations, or quest steps are absent. Every finding carries a stable `id` so a later dismissal can stick,
// names all sides in plain words, and includes source file:line when available.

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function fmtSource(source) {
  if (!source?.path) return "unknown source";
  return source.line != null ? `${source.path}:${source.line}` : source.path;
}

function itemLabel(registry, itemId) {
  const ent = registry.get("item", itemId);
  const display = ent?.display?.trim();
  if (!display || display.toLowerCase() === itemId.toLowerCase()) return itemId;
  return `${display} (${itemId})`;
}

function linkId(e, rel, kind) {
  return (e.links ?? []).find((l) => l.rel === rel && (!kind || l.kind === kind))?.id ?? null;
}

function pickEarlierSource(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  if (a.path !== b.path) return cmpStr(a.path, b.path) <= 0 ? a : b;
  const al = a.line ?? Number.MAX_SAFE_INTEGER;
  const bl = b.line ?? Number.MAX_SAFE_INTEGER;
  return al <= bl ? a : b;
}

function collectItemAsks(registry) {
  const asks = [];

  // 1. Quest delivery steps
  for (const s of registry.byKind("quest_step")) {
    const t = s.data?.task ?? {};
    if (t.type !== "deliver") continue;
    const itemId = String(t.item_id ?? linkId(s, "wants_item", "item") ?? "").trim();
    const qty = Number(t.qty);
    const giver = String(s.data?.trader ?? linkId(s, "trader", "trader") ?? linkId(s, "spoken_by") ?? "").trim();
    if (!itemId || !Number.isFinite(qty) || qty <= 0 || !giver) continue;
    asks.push({
      giver,
      askKind: "quest",
      id: s.id,
      itemId,
      qty,
      source: s.source ?? null,
    });
  }

  // 2. Relation / encouragement (make-up) asks.
  // Adapters may dedupe native encouragement lines into CSV twins whose `provenance` preserves the native id.
  // Collapse twins sharing the same native encouragement id and keep the earliest line number in that file.
  const encByNativeId = new Map();
  for (const e of registry.byKind("line")) {
    const isNativeEnc = e.data?.origin === "encouragement";
    const encProv = Array.isArray(e.data?.provenance)
      ? e.data.provenance.find((p) => p?.origin === "encouragement" && p?.id)
      : null;
    if (!isNativeEnc && !encProv) continue;
    const itemId = String(e.data?.item_id ?? linkId(e, "wants_item", "item") ?? "").trim();
    const qty = Number(e.data?.qty);
    const giver = String(e.data?.speakerId ?? e.data?.speaker ?? linkId(e, "spoken_by") ?? "").trim();
    if (!itemId || !Number.isFinite(qty) || qty <= 0 || !giver) continue;
    const nativeId = String(encProv?.id ?? e.id);
    const src = e.source?.path ? e.source : (encProv?.source ?? null);
    const existing = encByNativeId.get(nativeId);
    if (!existing) {
      encByNativeId.set(nativeId, {
        giver,
        askKind: "encouragement",
        id: nativeId,
        itemId,
        qty,
        source: src,
      });
    } else {
      existing.source = pickEarlierSource(existing.source, src);
    }
  }
  for (const a of encByNativeId.values()) asks.push(a);

  asks.sort((a, b) =>
    cmpStr(a.giver, b.giver)
    || cmpStr(a.askKind, b.askKind)
    || cmpStr(a.id, b.id)
    || cmpStr(a.source?.path ?? "", b.source?.path ?? "")
    || ((a.source?.line ?? 0) - (b.source?.line ?? 0)));

  return asks;
}

// #20 Duplicate (item_id, qty) asks across givers (and duplicate encouragement rows for the same giver).
export function runDuplicateAsks({ registry }) {
  const asks = collectItemAsks(registry);
  if (!asks.length) return [];

  const byItemQty = new Map();
  for (const a of asks) {
    const k = `${a.itemId}\u0000${a.qty}`;
    (byItemQty.get(k) ?? byItemQty.set(k, []).get(k)).push(a);
  }

  const out = [];
  for (const [, group] of [...byItemQty.entries()].sort(([a], [b]) => cmpStr(a, b))) {
    const { itemId, qty } = group[0];
    const label = itemLabel(registry, itemId);
    const entityRef = registry.has("item", itemId) ? { kind: "item", id: itemId } : null;

    // Cross-giver duplicates: two or more different givers ask for the exact same item + qty.
    const givers = [...new Set(group.map((a) => a.giver))].sort(cmpStr);
    if (givers.length >= 2) {
      const sides = group.map((a) => `${a.giver} (${a.askKind} ${a.id}, ${fmtSource(a.source)})`);
      const idParts = group.map((a) => `${a.giver}:${a.askKind}:${a.id}`).sort(cmpStr);
      out.push({
        id: `check:#20:dup-ask:${itemId}:${qty}:${idParts.join("+")}`,
        check: "#20",
        severity: "warn",
        entityRef,
        msg: `duplicate ask: ${label} x${qty} is asked by ${sides.join(" and ")}`,
        source: group[0].source ?? null,
      });
    }

    // Same-giver duplicate encouragement rows: clearly redundant fallback entries in one giver's relation list.
    // Quest + encouragement (or multiple quest steps) are intentionally left out.
    const encByGiver = new Map();
    for (const a of group) {
      if (a.askKind !== "encouragement") continue;
      (encByGiver.get(a.giver) ?? encByGiver.set(a.giver, []).get(a.giver)).push(a);
    }
    for (const [giver, rows] of [...encByGiver.entries()].sort(([a], [b]) => cmpStr(a, b))) {
      if (rows.length < 2) continue;
      const sides = rows.map((a) => `${a.id} at ${fmtSource(a.source)}`);
      const idParts = rows.map((a) => a.id).sort(cmpStr);
      out.push({
        id: `check:#20:dup-enc:${giver}:${itemId}:${qty}:${idParts.join("+")}`,
        check: "#20",
        severity: "warn",
        entityRef,
        msg: `duplicate ask: ${giver} asks for ${label} x${qty} twice in encouragement (${sides.join(" and ")})`,
        source: rows[0].source ?? null,
      });
    }
  }

  return out;
}

function normalizeTaskType(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  return trimmed === "dialogue_node" ? "dialogue-node" : trimmed;
}

// #21 Quest-chain shape homogeneity.
// Hint only (warn, never error): >=75% of chains (when >=4 chains) share one opener type,
// or >=2 chains (length >=2) share an identical task-type sequence.
export function runChainShapes({ registry }) {
  const steps = registry.byKind("quest_step");
  if (!steps.length) return [];

  const byChain = new Map();
  const distinctTypes = new Set();
  for (const s of steps) {
    const chainId = String(s.data?.trader ?? linkId(s, "trader", "trader") ?? "").trim();
    const type = normalizeTaskType(s.data?.task?.type);
    if (!chainId || !type) continue;
    distinctTypes.add(type);
    (byChain.get(chainId) ?? byChain.set(chainId, []).get(chainId)).push({
      id: s.id,
      index: Number.isFinite(Number(s.data?.index)) ? Number(s.data.index) : 0,
      type,
      source: s.source ?? null,
    });
  }

  const chains = [...byChain.entries()]
    .sort(([a], [b]) => cmpStr(a, b))
    .map(([chainId, list]) => {
      list.sort((a, b) => a.index - b.index || cmpStr(a.id, b.id));
      return { chainId, steps: list };
    });

  if (chains.length < 2) return [];
  const out = [];

  // 1. Shared opener (>=75% when >=4 chains)
  if (chains.length >= 4) {
    const byOpener = new Map();
    for (const c of chains) {
      const op = c.steps[0].type;
      (byOpener.get(op) ?? byOpener.set(op, []).get(op)).push(c);
    }
    for (const [opener, group] of [...byOpener.entries()].sort(([a], [b]) => cmpStr(a, b))) {
      if (group.length * 4 < chains.length * 3) continue;
      const named = group.map((c) => `${c.chainId} (${c.steps[0].id}, ${fmtSource(c.steps[0].source)})`).join(", ");
      const chainIds = group.map((c) => c.chainId).sort(cmpStr);
      const fewNote = distinctTypes.size <= 3 ? `; only ${distinctTypes.size} step types in use` : "";
      out.push({
        id: `check:#21:opener:${opener}:${group.length}of${chains.length}:${chainIds.join("+")}`,
        check: "#21",
        severity: "warn",
        entityRef: null,
        msg: `${group.length}/${chains.length} quest chains open with "${opener}" (${named})${fewNote} — hint, not an error`,
        source: group[0].steps[0].source ?? null,
      });
    }
  }

  // 2. Identical task-type sequence (>=2 chains of length >=2)
  const bySeq = new Map();
  for (const c of chains) {
    if (c.steps.length < 2) continue;
    const seqKey = c.steps.map((s) => s.type).join(">");
    (bySeq.get(seqKey) ?? bySeq.set(seqKey, []).get(seqKey)).push(c);
  }
  for (const [seqKey, group] of [...bySeq.entries()].sort(([a], [b]) => cmpStr(a, b))) {
    if (group.length < 2) continue;
    const prettySeq = seqKey.replace(/>/g, " -> ");
    const named = group.map((c) => `${c.chainId} (${c.steps[0].id}, ${fmtSource(c.steps[0].source)})`).join(", ");
    const chainIds = group.map((c) => c.chainId).sort(cmpStr);
    out.push({
      id: `check:#21:sequence:${seqKey}:${chainIds.join("+")}`,
      check: "#21",
      severity: "warn",
      entityRef: null,
      msg: `${group.length} quest chains share the same step sequence "${prettySeq}" (${named}) — hint, not an error`,
      source: group[0].steps[0].source ?? null,
    });
  }

  return out;
}

// #22 Uncovered locations (contiguous numbered bands collapsed) and skills (one summary row).
// Severity is info: a coverage gap can be deliberate.
const NUMBERED_LOC_RE = /^([a-z0-9_]+?)_(\d+)$/i;

function formatBandSource(first, last) {
  if (!first?.path) return "unknown source";
  if (first.path === last?.path && first.line != null && last.line != null && first.line !== last.line) {
    return `${first.path}:${first.line}-${last.line}`;
  }
  return fmtSource(first);
}

export function runQuestCoverage({ registry }) {
  const steps = registry.byKind("quest_step");
  if (!steps.length) return [];

  const coveredLocs = new Set();
  const coveredSkills = new Set();
  for (const s of steps) {
    const t = s.data?.task ?? {};
    if (typeof t.location === "string" && t.location) coveredLocs.add(t.location);
    if (typeof t.skill === "string" && t.skill) coveredSkills.add(t.skill);
    for (const l of s.links ?? []) {
      if (l.kind === "location" && l.id) coveredLocs.add(l.id);
      if (l.kind === "skill" && l.id) coveredSkills.add(l.id);
    }
  }

  const out = [];

  // 1. Locations (collapse contiguous numbered bands such as zone_1..zone_10)
  const uncoveredLocs = registry.byKind("location")
    .filter((l) => !coveredLocs.has(l.id))
    .sort((a, b) => cmpStr(a.id, b.id));

  const numbered = new Map();
  const singles = [];
  for (const loc of uncoveredLocs) {
    const m = NUMBERED_LOC_RE.exec(loc.id);
    if (!m) {
      singles.push(loc);
      continue;
    }
    const prefix = m[1];
    const num = Number(m[2]);
    (numbered.get(prefix) ?? numbered.set(prefix, []).get(prefix)).push({ loc, num });
  }

  const locFindings = [];
  for (const loc of singles) {
    locFindings.push({
      id: `check:#22:uncovered-location:${loc.id}`,
      check: "#22",
      severity: "info",
      entityRef: { kind: "location", id: loc.id },
      msg: `location ${loc.display} (${loc.id}, ${fmtSource(loc.source)}) has no quest step (gap may be deliberate)`,
      source: loc.source ?? null,
    });
  }

  for (const [prefix, entries] of [...numbered.entries()].sort(([a], [b]) => cmpStr(a, b))) {
    entries.sort((a, b) => a.num - b.num || cmpStr(a.loc.id, b.loc.id));
    let i = 0;
    while (i < entries.length) {
      let j = i;
      while (j + 1 < entries.length && entries[j + 1].num === entries[j].num + 1) j++;
      if (j > i) {
        const first = entries[i].loc;
        const last = entries[j].loc;
        const count = j - i + 1;
        locFindings.push({
          id: `check:#22:uncovered-location-band:${prefix}:${entries[i].num}-${entries[j].num}`,
          check: "#22",
          severity: "info",
          entityRef: { kind: "location", id: first.id },
          msg: `locations ${first.id}..${last.id} (${first.display}..${last.display}, ${count} places, ${formatBandSource(first.source, last.source)}) have no quest step (gap may be deliberate)`,
          source: first.source ?? null,
        });
      } else {
        const loc = entries[i].loc;
        locFindings.push({
          id: `check:#22:uncovered-location:${loc.id}`,
          check: "#22",
          severity: "info",
          entityRef: { kind: "location", id: loc.id },
          msg: `location ${loc.display} (${loc.id}, ${fmtSource(loc.source)}) has no quest step (gap may be deliberate)`,
          source: loc.source ?? null,
        });
      }
      i = j + 1;
    }
  }
  out.push(...locFindings);

  // 2. Skills (one summary row)
  const allSkills = registry.byKind("skill").sort((a, b) => cmpStr(a.id, b.id));
  if (allSkills.length > 0) {
    const uncoveredSkills = allSkills.filter((s) => !coveredSkills.has(s.id));
    if (uncoveredSkills.length > 0) {
      const list = uncoveredSkills.map((s) => `${s.display} (${s.id}, ${fmtSource(s.source)})`).join(", ");
      const skillIds = uncoveredSkills.map((s) => s.id);
      out.push({
        id: `check:#22:uncovered-skills:${skillIds.join("+")}`,
        check: "#22",
        severity: "info",
        entityRef: null,
        msg: `${uncoveredSkills.length}/${allSkills.length} skills have no quest step (gap may be deliberate): ${list}`,
        source: uncoveredSkills[0].source ?? null,
      });
    }
  }

  return out;
}

export const checks = [
  { id: "#20", title: "Duplicate item+qty asks", run: runDuplicateAsks },
  { id: "#21", title: "Quest-chain shape homogeneity", run: runChainShapes },
  { id: "#22", title: "Uncovered locations and skills", run: runQuestCoverage },
];
export default checks;
