// Review queue logic (PLAN_STORYBOOK_V2 V3, wave 2): pure, no React / DOM, unit-tested in test/storybook-review.test.mjs.
// Turns the snapshot's text lines, contract templates and lore into ONE ordered list of rows the owner reads top to bottom:
// story first, then flavor, then toasts/system/UI; grouped by speaker (people) or screen/file (system text). Read-only.
import { cleanTodo, entityKey, fmtSource, lineSpeakerKey, plainText, titleCase, type EntityIndex, type ListItem, type SbEntity } from "./storybookLogic.ts";
import { statusBucket, type ProgressTextBucket } from "./storybookProgressLogic.ts";

export type RowClass = "story" | "flavor" | "contracts" | "ui";
export const ROW_CLASSES: RowClass[] = ["story", "flavor", "contracts", "ui"];
export const ROW_CLASS_LABEL: Record<RowClass, string> = { story: "Story", flavor: "Flavor & quips", contracts: "Contracts", ui: "Toasts, system & UI" };
export const ROW_CLASS_HELP: Record<RowClass, string> = {
  story: "Dialogue, bios, lore and quest text. Read these first.",
  flavor: "Item and enemy copy; trader quips and encouragement.",
  contracts: "Contract titles and details as the player sees them.",
  ui: "Toasts, button labels and system text. Check length, not prose.",
};

export type ReviewRow = {
  id: string; // entityKey(kind,id): the stable row id (V6 OK/Redo/Edit actions and "→ line" jumps hang off this)
  kind: string;
  entityId: string;
  cls: RowClass;
  group: string; // group label inside the class
  groupId: string;
  speaker: string; // display name ("" = none)
  speakerRef: { kind: string; id: string } | null; // the trader/squad/enemy entity that speaks it, when one exists
  text: string; // the FULL line, never truncated
  title: string | null; // contract rows: the rendered title (text = detail line)
  file: string;
  keyPath: string; // data_path / template id / entity id: the "key" half of the subtitle
  line: number | null;
  status: string | null; // text_review.csv status, e.g. STORY-TODO / OWNER-OK
  unreviewed: boolean;
  placeholder: boolean;
  tooLong: string | null; // short reason from check #18, e.g. "98 chars, default toast cap 90"
  haystack: string;
  /** True for csv-backed lines or contract previews (the rows Review can mark). */
  markable: boolean;
};

/**
 * True when a snapshot path points at a planning/spec doc under docs/ (excluding the review pack docs/review/).
 * Planning docs are not game text and stay out of the Review queue, its counts, and its search.
 */
export function isPlanningDocPath(filePath: string | null | undefined): boolean {
  const norm = String(filePath ?? "").trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").toLowerCase();
  if (!norm.startsWith("docs/")) return false;
  return !norm.startsWith("docs/review/");
}

/** Plain-language explanation for why a Review row cannot be marked directly. */
export function readOnlyReason(row: Pick<ReviewRow, "kind" | "file">): string {
  if (isPlanningDocPath(row.file)) return `Read-only: from ${row.file}, not in the game.`;
  if (row.kind === "line") {
    return row.file
      ? `Read-only: this line is not in the review sheet (${row.file}), so it can't be marked here.`
      : "Read-only: this line is not in the review sheet, so it can't be marked here.";
  }
  return "Read-only: this item is not in the review sheet, so it can't be marked here.";
}

/** Clear count summary shared by the Review header so line vs contract preview totals never look mysterious. */
export function formatReviewCountSummary(opts: {
  total: number;
  lines: number;
  contracts: number;
  filteredTotal: number;
  filteredLines: number;
  filteredContracts: number;
  lineFiltered?: boolean;
}): string {
  const { total, lines, contracts, filteredTotal, filteredLines, filteredContracts, lineFiltered = false } = opts;
  if (lineFiltered) {
    return filteredTotal === lines
      ? `${lines.toLocaleString()} lines`
      : `${filteredTotal.toLocaleString()} of ${lines.toLocaleString()} lines`;
  }
  if (filteredTotal === total) {
    const parts = [`${lines.toLocaleString()} ${lines === 1 ? "line" : "lines"}`];
    if (contracts > 0) parts.push(`${contracts.toLocaleString()} ${contracts === 1 ? "contract" : "contracts"}`);
    const other = total - lines - contracts;
    if (other > 0) parts.push(`${other.toLocaleString()} other`);
    return parts.join(" · ");
  }
  const fParts = [`${filteredLines.toLocaleString()} ${filteredLines === 1 ? "line" : "lines"}`];
  if (filteredContracts > 0) fParts.push(`${filteredContracts.toLocaleString()} ${filteredContracts === 1 ? "contract" : "contracts"}`);
  return `${filteredTotal.toLocaleString()} of ${total.toLocaleString()} (${fParts.join(", ")})`;
}

const ORIGIN_LABEL: Record<string, string> = {
  trader_relations: "Trader relations", raid_story: "Raid story", long_haul: "Long haul", squad: "Squad roster", encouragement: "Encouragement", csv: "Other text",
};
const asClass = (v: unknown): RowClass => (v === "story" || v === "flavor" || v === "ui" ? v : "ui");

/** Display name of a line's speaker (trader/squad/enemy entity name, fixed names for system/party/narrator). */
export function speakerName(e: SbEntity, idx: EntityIndex): string {
  const key = lineSpeakerKey(e);
  const i = key.indexOf(":");
  const kind = key.slice(0, i), id = key.slice(i + 1);
  if (key === "system:system") return "System";
  if (key === "party:squad") return "Squad";
  if (key === "narrator:narrator") return "Narrator";
  if (kind === "system") return titleCase(id.replace(/_/g, " "));
  const ent = kind === "legacy" ? null : idx.byKind(kind).find((x) => x.id.toLowerCase() === id) ?? null;
  return ent?.display ?? (typeof e.data?.speaker === "string" && e.data.speaker ? e.data.speaker : titleCase(id));
}

export const tooLongReason = (msg: string): string => {
  const m = /\b(text|owner_rewrite) is (\d+) (chars|sentences) \(([^)]*)\)/.exec(msg);
  if (m) return `${m[1] === "owner_rewrite" ? "rewrite " : ""}${m[2]} ${m[3]}, ${m[4]}`;
  const stripped = msg.replace(/^too long:\s*/i, "").replace(/:\s*"[^"]*"$/, "").trim();
  return stripped && stripped.toLowerCase() !== "too long" ? stripped : "over budget";
};

/** All reviewable rows: text lines, every contract template (rendered), lore entries (not the whole-doc bodies). Entity order is kept inside a group. */
export function buildReviewRows(entities: SbEntity[], idx: EntityIndex, items: ListItem[]): ReviewRow[] {
  const long = new Map<string, string>();
  for (const it of items) if (it.category === "toolong" && it.entityRef) {
    const k = entityKey(it.entityRef.kind, it.entityRef.id);
    const r = tooLongReason(it.msg);
    const prev = long.get(k);
    long.set(k, prev && !prev.includes(r) ? `${prev}; ${r}` : r);
  }
  const rows: ReviewRow[] = [];
  const push = (r: Omit<ReviewRow, "haystack" | "groupId" | "tooLong">) => {
    const tooLong = long.get(r.id) ?? null;
    rows.push({ ...r, tooLong, groupId: `${r.cls}\u0000${r.group}`, haystack: [r.text, r.title, r.speaker, r.keyPath, r.file, r.group, r.entityId].filter(Boolean).join("\n").toLowerCase() });
  };
  for (const e of entities) {
    const d = e.data ?? {};
    const entFile = e.source?.path ?? String(d.file ?? "");
    if (isPlanningDocPath(entFile)) continue;
    if (e.kind === "line") {
      const speaker = speakerName(e, idx);
      const origin = String(d.origin ?? "");
      const cls = asClass(d.rowClass);
      const sk = lineSpeakerKey(e), si = sk.indexOf(":");
      const named = !/^(system|party|narrator):/.test(sk); // a person: group under their name
      const rawGroup = typeof d.group === "string" ? d.group.trim() : "";
      const isSystemScreen = sk.startsWith("system:") && sk !== "system:system";
      const group = named
        ? speaker
        : rawGroup
          ? (isSystemScreen && rawGroup.toLowerCase() === sk.slice(7) ? titleCase(rawGroup.replace(/_/g, " ")) : rawGroup)
          : (isSystemScreen ? speaker : ORIGIN_LABEL[origin] ?? "Other text");
      const st = typeof d.status === "string" && d.status.trim() ? d.status.trim() : null;
      const sref = idx.get(sk.slice(0, si), e.links.find((l) => l.rel === "spoken_by")?.id ?? sk.slice(si + 1)) ? { kind: sk.slice(0, si), id: e.links.find((l) => l.rel === "spoken_by")?.id ?? sk.slice(si + 1) } : null;
      push({
        id: entityKey(e.kind, e.id), kind: e.kind, entityId: e.id, cls, group, speaker, speakerRef: sref, text: cleanTodo(String(d.text ?? e.display)), title: null,
        file: entFile, keyPath: origin === "csv" ? String(d.data_path || (e.source?.line ? `line ${e.source.line}` : "")) : e.id, line: e.source?.line ?? null,
        status: st, unreviewed: statusBucket(st, e.production) !== "ok", placeholder: e.production === "placeholder",
        markable: origin === "csv" && Boolean(d.file),
      });
    } else if (e.kind === "contract") {
      const r = d.rendered as { title?: string; detail?: string } | undefined;
      const trader = idx.get("trader", String(d.trader ?? ""))?.display ?? String(d.trader ?? "");
      push({
        id: entityKey(e.kind, e.id), kind: e.kind, entityId: e.id, cls: "contracts", group: `Contracts · ${trader || "no trader"}`, speaker: trader, speakerRef: idx.get("trader", String(d.trader ?? "")) ? { kind: "trader", id: String(d.trader) } : null,
        text: r?.detail ?? "", title: r?.title ?? e.id, file: e.source?.path ?? "data/contracts.json", keyPath: e.id, line: e.source?.line ?? null,
        status: null, unreviewed: false, placeholder: false,
        markable: true,
      });
    } else if (e.kind === "lore" && d.lore_kind !== "doc") {
      push({
        id: entityKey(e.kind, e.id), kind: e.kind, entityId: e.id, cls: "story", group: `Lore · ${titleCase(String(d.lore_kind ?? "entry").replace(/_/g, " "))}`, speaker: "", speakerRef: null,
        text: plainText(String(d.text ?? e.display)), title: e.display, file: entFile, keyPath: e.id, line: e.source?.line ?? null,
        status: null, unreviewed: false, placeholder: e.production === "placeholder",
        markable: false,
      });
    }
  }
  return rows;
}

export type ReviewGroup = { id: string; label: string; rows: ReviewRow[] };
export type ReviewClassBlock = { cls: RowClass; label: string; n: number; groups: ReviewGroup[] };

/** Put quest-step title rows immediately before their matching story rows (W3 friction 13). */
export function orderStepTitlesFirst(rows: ReviewRow[]): ReviewRow[] {
  const stepPart = (r: ReviewRow): { key: string; field: "title" | "story" } | null => {
    const m1 = /^(.+,\s*)"(title|story)"(\s*\])$/.exec(r.keyPath);
    if (m1) return { key: `${r.file}\u0000${m1[1]}${m1[3]}`, field: m1[2] as "title" | "story" };
    const m2 = /^(.+)\.(title|story)$/.exec(r.keyPath);
    if (m2) return { key: `${r.file}\u0000${m2[1]}`, field: m2[2] as "title" | "story" };
    return null;
  };
  const titleByKey = new Map<string, ReviewRow>();
  const seenStory = new Set<string>();
  for (const r of rows) {
    const p = stepPart(r);
    if (p?.field === "title") titleByKey.set(p.key, r);
    else if (p?.field === "story") seenStory.add(p.key);
  }
  const moved = new Set<ReviewRow>();
  const out: ReviewRow[] = [];
  for (const r of rows) {
    if (moved.has(r)) continue;
    const p = stepPart(r);
    if (p?.field === "story") {
      const t = titleByKey.get(p.key);
      if (t && !moved.has(t)) { out.push(t); moved.add(t); }
      out.push(r);
      continue;
    }
    if (p?.field === "title" && seenStory.has(p.key)) {
      if (!moved.has(r)) { out.push(r); moved.add(r); }
      continue;
    }
    out.push(r);
  }
  return out;
}

/** Story first. Groups: exact search match first (when searching), then people (alphabetical) before screens/files, contracts last; title rows before story rows. */
export function groupRows(rows: ReviewRow[], query = ""): ReviewClassBlock[] {
  const q = query.trim().toLowerCase();
  const out: ReviewClassBlock[] = [];
  for (const cls of ROW_CLASSES) {
    const m = new Map<string, ReviewGroup>();
    let n = 0;
    for (const r of rows) {
      if (r.cls !== cls) continue;
      n++;
      (m.get(r.groupId) ?? m.set(r.groupId, { id: r.groupId, label: r.group, rows: [] }).get(r.groupId)!).rows.push(r);
    }
    if (!n) continue;
    const rank = (g: ReviewGroup) => (g.label.startsWith("Contracts") ? 2 : /^(Screen|Data|System|Docs?|File):/.test(g.label) ? 1 : 0);
    const matchRank = (g: ReviewGroup) => {
      if (!q) return 0;
      const l = g.label.toLowerCase();
      if (l === q || l === `contracts · ${q}`) return 0;
      if (l.startsWith(q)) return 1;
      return 2;
    };
    const groups = [...m.values()]
      .map((g) => ({ ...g, rows: orderStepTitlesFirst(g.rows) }))
      .sort((a, b) => matchRank(a) - matchRank(b) || rank(a) - rank(b) || a.label.localeCompare(b.label));
    out.push({ cls, label: ROW_CLASS_LABEL[cls], n, groups });
  }
  return out;
}

export type ReviewFilter = { query: string; classes: ReadonlySet<RowClass>; tooLong: boolean; unreviewed: boolean; speakerKey?: string | null };
export const NO_FILTER: ReviewFilter = { query: "", classes: new Set(), tooLong: false, unreviewed: false, speakerKey: null };

/** Speaker filter key for an entity chip that can filter Review rows to one exact speaker (null for non-speakers). */
export function speakerEntityKey(e: SbEntity): string | null {
  if (e.kind === "trader" || e.kind === "squad" || e.kind === "enemy") return `${e.kind}:${e.id.toLowerCase()}`;
  if (e.kind === "voice_card") return `${String(e.data?.speakerKind ?? "trader")}:${String(e.data?.speakerId ?? e.id).toLowerCase()}`;
  return null;
}

/** One search box: every whitespace-separated word must appear in the row's text, title, speaker, key, file or group. */
export function filterRows(rows: ReviewRow[], f: ReviewFilter): ReviewRow[] {
  const words = f.query.toLowerCase().split(/\s+/).filter(Boolean);
  const sk = f.speakerKey ? f.speakerKey.toLowerCase() : null;
  return rows.filter((r) =>
    (f.classes.size === 0 || f.classes.has(r.cls))
    && (!f.tooLong || r.tooLong != null)
    && (!f.unreviewed || r.unreviewed)
    && (!sk || (r.speakerRef != null && `${r.speakerRef.kind}:${r.speakerRef.id.toLowerCase()}` === sk))
    && words.every((w) => r.haystack.includes(w)),
  );
}

const SEARCH_KINDS = ["trader", "squad", "enemy", "location", "item", "room", "skill", "quest_step"];
/** Entities (people, places, items, steps) whose name, id or alias matches the query: exact display matches rank first (W3 friction 9). */
export function searchEntities(idx: EntityIndex, query: string, max = 12): SbEntity[] {
  const q = query.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const scored: { e: SbEntity; score: number; kindOrd: number }[] = [];
  for (let ki = 0; ki < SEARCH_KINDS.length; ki++) {
    for (const e of idx.byKind(SEARCH_KINDS[ki])) {
      const disp = e.display.toLowerCase();
      const id = e.id.toLowerCase();
      const aliases = (e.aliases ?? []).map((a) => a.toLowerCase());
      const h = [disp, id, ...aliases].join(" ");
      if (!words.every((w) => h.includes(w))) continue;
      const score =
        disp === q ? 0 :
        id === q || aliases.includes(q) ? 1 :
        disp.startsWith(q) ? 2 :
        disp.split(/\W+/).includes(q) ? 3 : 4;
      scored.push({ e, score, kindOrd: ki });
    }
  }
  scored.sort((a, b) => a.score - b.score || a.kindOrd - b.kindOrd || a.e.display.localeCompare(b.e.display));
  return scored.slice(0, max).map((s) => s.e);
}

export const rowSubtitle = (r: ReviewRow): string => [r.file && (r.line && r.kind !== "line" ? fmtSource({ path: r.file, line: r.line }) : r.file), r.keyPath].filter(Boolean).join(" · ");

const humanField = (field: string): string => {
  switch (field) {
    case "story": return "story text";
    case "title": return "title";
    case "description": return "description";
    case "display_name": return "display name";
    case "danger_rating": return "danger rating";
    case "trait_text": return "trait";
    case "starter_display_name": return "starter name";
    case "starter_note": return "starter note";
    case "build_req_note": return "build requirement note";
    case "growers_note": return "growers note";
    case "dollar_mult_note": return "price note";
    default: return field.replace(/_/g, " ");
  }
};

function lookupDisplay(idx: EntityIndex | undefined, kind: string, rawId: string): string {
  const ent = idx?.byKind(kind).find((x) => x.id.toLowerCase() === rawId.toLowerCase());
  return ent?.display || titleCase(rawId.replace(/_/g, " "));
}

/**
 * Plain-words location derived strictly from the row's data_path / file (raw path kept in `title`).
 * Falls back to the raw subtitle when the path does not describe a known structure; never invents names.
 */
export function describeRowLocation(
  r: Pick<ReviewRow, "kind" | "file" | "keyPath" | "line" | "speaker" | "title">,
  idx?: EntityIndex,
): { label: string; title: string } {
  const rawTitle = rowSubtitle(r as ReviewRow);
  if (r.kind === "contract") {
    return { label: `Contract preview · ${r.speaker || "shared template"}`, title: rawTitle };
  }
  const qMatch = /^q:([a-z0-9_-]+):([a-z0-9_]+)$/i.exec(r.keyPath);
  if (qMatch) {
    const [, stepId, field] = qMatch;
    const step = idx?.get("quest_step", stepId);
    const name = step?.display ? step.display : "Quest step";
    return { label: `${name} · ${humanField(field)}`, title: rawTitle };
  }
  const relMatch = /^rel:([a-z0-9_-]+):([a-z0-9_-]+)$/i.exec(r.keyPath);
  if (relMatch) {
    const [, spId, lineKey] = relMatch;
    const who = lookupDisplay(idx, "trader", spId);
    return { label: `${who} · ${humanField(lineKey)} line`, title: rawTitle };
  }
  const file = r.file.replace(/\\/g, "/");
  const base = file.split("/").pop() ?? file;
  let pathArr: unknown[] | null = null;
  if (r.keyPath.startsWith("[")) {
    try {
      const parsed = JSON.parse(r.keyPath);
      if (Array.isArray(parsed)) pathArr = parsed;
    } catch { /* fall back to raw */ }
  }
  if (pathArr) {
    // data/questlines.json: ["questlines", "<trader>", "steps", <n>, "title"|"story"]
    if (base === "questlines.json" && pathArr[0] === "questlines" && typeof pathArr[1] === "string" && pathArr[2] === "steps" && typeof pathArr[3] === "number") {
      const who = lookupDisplay(idx, "trader", pathArr[1]);
      const field = typeof pathArr[4] === "string" ? humanField(pathArr[4]) : "text";
      return { label: `Quest "${who}" · step ${pathArr[3] + 1} · ${field}`, title: rawTitle };
    }
    // data/trader_relations.json
    if (base === "trader_relations.json" && pathArr[0] === "traders" && typeof pathArr[1] === "string") {
      const who = lookupDisplay(idx, "trader", pathArr[1]);
      if (pathArr[2] === "lines" && typeof pathArr[3] === "string") {
        return { label: `Trader ${who} · line "${pathArr[3]}"`, title: rawTitle };
      }
      if (pathArr[2] === "encouragement" && typeof pathArr[3] === "number") {
        const field = typeof pathArr[4] === "string" ? humanField(pathArr[4]) : "text";
        return { label: `Trader ${who} · encouragement #${pathArr[3] + 1} · ${field}`, title: rawTitle };
      }
    }
    // data/items.json
    if (base === "items.json" && pathArr[0] === "items" && typeof pathArr[1] === "number" && typeof pathArr[2] === "string") {
      return { label: `Item #${pathArr[1] + 1} · ${humanField(pathArr[2])}`, title: rawTitle };
    }
    // data/locations.json
    if (base === "locations.json" && typeof pathArr[0] === "number") {
      const locN = `Location #${pathArr[0] + 1}`;
      if (pathArr[1] === "long_haul" && typeof pathArr[2] === "string") {
        return { label: `${locN} · long haul ${humanField(pathArr[2])}`, title: rawTitle };
      }
      if (pathArr[1] === "containers" && typeof pathArr[2] === "number" && typeof pathArr[3] === "string") {
        return { label: `${locN} · container #${pathArr[2] + 1} · ${humanField(pathArr[3])}`, title: rawTitle };
      }
      if (typeof pathArr[1] === "string") {
        return { label: `${locN} · ${humanField(pathArr[1])}`, title: rawTitle };
      }
    }
    // data/squad.json
    if (base === "squad.json" && pathArr[0] === "members" && typeof pathArr[1] === "number") {
      const mem = `Squad member #${pathArr[1] + 1}`;
      if (pathArr[2] === "flaw" && typeof pathArr[3] === "string") {
        return { label: `${mem} · flaw ${humanField(pathArr[3])}`, title: rawTitle };
      }
      if (typeof pathArr[2] === "string") {
        return { label: `${mem} · ${humanField(pathArr[2])}`, title: rawTitle };
      }
    }
    // data/enemies.json
    if (base === "enemies.json" && pathArr[0] === "enemies" && typeof pathArr[1] === "string" && typeof pathArr[2] === "string") {
      return { label: `Enemy ${lookupDisplay(idx, "enemy", pathArr[1])} · ${humanField(pathArr[2])}`, title: rawTitle };
    }
    // data/rooms.json
    if (base === "rooms.json" && pathArr[0] === "rooms" && typeof pathArr[1] === "string") {
      const rm = `Room ${lookupDisplay(idx, "room", pathArr[1])}`;
      if (pathArr[2] === "upgrade_tiers" && typeof pathArr[3] === "number" && typeof pathArr[4] === "string") {
        return { label: `${rm} · tier ${pathArr[3] + 1} · ${humanField(pathArr[4])}`, title: rawTitle };
      }
      if (typeof pathArr[2] === "string") {
        return { label: `${rm} · ${humanField(pathArr[2])}`, title: rawTitle };
      }
    }
    // data/recipes.json
    if (base === "recipes.json" && pathArr[0] === "recipes" && typeof pathArr[1] === "string") {
      const rec = `Recipe ${titleCase(pathArr[1].replace(/_/g, " "))}`;
      if (pathArr[2] === "stages" && typeof pathArr[3] === "number" && typeof pathArr[4] === "string") {
        return { label: `${rec} · stage ${pathArr[3] + 1} · ${humanField(pathArr[4])}`, title: rawTitle };
      }
      if (typeof pathArr[2] === "string") {
        return { label: `${rec} · ${humanField(pathArr[2])}`, title: rawTitle };
      }
    }
    // Other known data/*.json dictionaries
    const dictMap: Record<string, [string, string]> = {
      "actions.json": ["actions", "Action"],
      "nodes.json": ["nodes", "Node"],
      "plants.json": ["plants", "Plant"],
      "power.json": ["apparatus", "Apparatus"],
      "camp.json": ["structures", "Structure"],
    };
    const dm = dictMap[base];
    if (dm && pathArr[0] === dm[0] && typeof pathArr[1] === "string" && typeof pathArr[2] === "string") {
      return { label: `${dm[1]} ${titleCase(pathArr[1].replace(/_/g, " "))} · ${humanField(pathArr[2])}`, title: rawTitle };
    }
    if (base === "plants.json" && pathArr[0] === "row_upgrades" && typeof pathArr[1] === "string" && typeof pathArr[2] === "string") {
      return { label: `Row upgrade ${titleCase(pathArr[1].replace(/_/g, " "))} · ${humanField(pathArr[2])}`, title: rawTitle };
    }
    if (base === "skills.json" && pathArr[0] === "mastery" && pathArr[1] === "families" && typeof pathArr[2] === "string") {
      return { label: `Skill mastery · ${titleCase(pathArr[2].replace(/_/g, " "))}`, title: rawTitle };
    }
    if (base === "credits.json" && pathArr[0] === "rows" && typeof pathArr[1] === "number" && typeof pathArr[2] === "string") {
      return { label: `Credits row #${pathArr[1] + 1} · ${humanField(pathArr[2])}`, title: rawTitle };
    }
  }
  return { label: rawTitle, title: rawTitle };
}

/** Apply live V6 marks to review rows' `unreviewed` flag so Review's Unreviewed chip & filter stay in lockstep with progress bars. */
export function applyLiveUnreviewed(rows: ReviewRow[], rowStatusBucket?: ((row: ReviewRow) => ProgressTextBucket | null) | null): ReviewRow[] {
  if (!rowStatusBucket) return rows;
  let changed = false;
  const out = rows.map((r) => {
    if (r.kind !== "line") return r;
    const b = rowStatusBucket(r);
    const next = b != null ? b !== "ok" : r.unreviewed;
    if (next === r.unreviewed) return r;
    changed = true;
    return { ...r, unreviewed: next };
  });
  return changed ? out : rows;
}

export const classCounts = (rows: ReviewRow[]): Record<RowClass, number> => {
  const c: Record<RowClass, number> = { story: 0, flavor: 0, contracts: 0, ui: 0 };
  for (const r of rows) c[r.cls]++;
  return c;
};

// V8: word-level old -> new diff for changed rows.
export type DiffSeg = { t: string; k: "same" | "del" | "add" };
/** Word-level old -> new diff (LCS over whitespace-split tokens). Pure; capped so a pathological pair stays cheap. */
export function wordDiff(a: string, b: string, maxTokens = 400): DiffSeg[] {
  const x = a.split(/(\s+)/).filter((s) => s !== ""), y = b.split(/(\s+)/).filter((s) => s !== "");
  if (x.length > maxTokens || y.length > maxTokens) return [{ t: a, k: "del" }, { t: b, k: "add" }];
  const n = x.length, m = y.length;
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: DiffSeg[] = [];
  const push = (t: string, k: DiffSeg["k"]) => { const l = out[out.length - 1]; if (l && l.k === k) l.t += t; else out.push({ t, k }); };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { push(x[i], "same"); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) push(x[i++], "del");
    else push(y[j++], "add");
  }
  while (i < n) push(x[i++], "del");
  while (j < m) push(y[j++], "add");
  return out;
}

// Fast triage helpers (sb-review-speed): flat ordering across groups, next unchecked jump,
// hidden-by-filter match counting, auto-advance preference, and virtual window math.

export type FlatReviewEntry = {
  row: ReviewRow;
  cls: RowClass;
  groupId: string;
  groupLabel: string;
  indexInGroup: number;
  groupSize: number;
};

/** Flatten grouped blocks into exact display order across all classes and groups. */
export function flattenReviewBlocks(blocks: ReviewClassBlock[]): FlatReviewEntry[] {
  const out: FlatReviewEntry[] = [];
  for (const b of blocks) {
    for (const g of b.groups) {
      const len = g.rows.length;
      for (let i = 0; i < len; i++) {
        out.push({ row: g.rows[i], cls: b.cls, groupId: g.id, groupLabel: g.label, indexInGroup: i, groupSize: len });
      }
    }
  }
  return out;
}

/**
 * Find the index of the next unchecked (and optionally eligible/markable) row after `fromIndex`, wrapping around once.
 * Returns -1 when there are no matching rows.
 */
export function findNextUncheckedIndex(
  entries: FlatReviewEntry[],
  fromIndex: number,
  isDone?: (r: ReviewRow) => boolean,
  isEligible?: (r: ReviewRow) => boolean,
): number {
  const n = entries.length;
  if (!n) return -1;
  const unchecked = (r: ReviewRow) => (isDone ? !isDone(r) : r.unreviewed);
  const start = fromIndex >= 0 && fromIndex < n ? fromIndex + 1 : 0;
  for (let offset = 0; offset < n; offset++) {
    const idx = (start + offset) % n;
    const row = entries[idx].row;
    if (isEligible && !isEligible(row)) continue;
    if (unchecked(row)) return idx;
  }
  return -1;
}

/** Convenience wrapper: find next unchecked row starting after `currentId`. */
export function findNextUncheckedEntry(
  entries: FlatReviewEntry[],
  currentId: string | null,
  isDone?: (r: ReviewRow) => boolean,
  isEligible?: (r: ReviewRow) => boolean,
): FlatReviewEntry | null {
  const at = currentId ? entries.findIndex((e) => e.row.id === currentId) : -1;
  const next = findNextUncheckedIndex(entries, at, isDone, isEligible);
  return next >= 0 ? entries[next] : null;
}

/** Count rows matching the current search that are hidden by active type/contract filters. */
export type HiddenMatchesSummary = {
  hidden: number;
  byClass: Record<RowClass, number>;
  hiddenByContractsOnly: boolean;
};

export function countHiddenSearchMatches(
  allCandidates: ReviewRow[],
  opts: {
    query: string;
    speakerKey: string | null;
    classes: ReadonlySet<RowClass>;
    onlyContracts: boolean;
    tooLong: boolean;
    unreviewed: boolean;
    mine: boolean;
    mineTest?: (r: ReviewRow) => boolean;
  },
): HiddenMatchesSummary {
  const byClass: Record<RowClass, number> = { story: 0, flavor: 0, contracts: 0, ui: 0 };
  const hasTypeFilter = opts.classes.size > 0 || opts.onlyContracts;
  if (!opts.query.trim() || !hasTypeFilter) return { hidden: 0, byClass, hiddenByContractsOnly: false };
  const matching = filterRows(allCandidates, {
    query: opts.query,
    speakerKey: opts.speakerKey,
    classes: new Set(),
    tooLong: opts.tooLong,
    unreviewed: opts.unreviewed,
  });
  const pool = opts.mine && opts.mineTest ? matching.filter(opts.mineTest) : matching;
  let hidden = 0;
  for (const r of pool) {
    const inClass = opts.classes.size === 0 || opts.classes.has(r.cls);
    const inOnly = !opts.onlyContracts || r.kind === "contract";
    if (!inClass || !inOnly) {
      hidden++;
      byClass[r.cls]++;
    }
  }
  return { hidden, byClass, hiddenByContractsOnly: opts.onlyContracts && opts.classes.size === 0 };
}

export const AUTO_ADVANCE_KEY = "vs.storybook.autoAdvanceOk";
export const REVIEW_MODE_KEY = "vs.storybook.reviewMode";

export type ReviewMode = "list" | "focus";

type SimpleStorage = Pick<Storage, "getItem" | "setItem">;

function getDefaultStorage(): SimpleStorage | null {
  try { return typeof localStorage !== "undefined" ? localStorage : null; } catch { return null; }
}

export function readAutoAdvance(storage: SimpleStorage | null = getDefaultStorage()): boolean {
  try {
    const v = storage?.getItem(AUTO_ADVANCE_KEY);
    if (v === "0") return false;
    if (v === "1") return true;
  } catch { /* ignore storage errors */ }
  return true;
}

export function writeAutoAdvance(enabled: boolean, storage: SimpleStorage | null = getDefaultStorage()): void {
  try { storage?.setItem(AUTO_ADVANCE_KEY, enabled ? "1" : "0"); } catch { /* ignore storage errors */ }
}

export function readSavedReviewMode(storage: SimpleStorage | null = getDefaultStorage()): ReviewMode | null {
  try {
    const v = storage?.getItem(REVIEW_MODE_KEY);
    if (v === "focus" || v === "list") return v;
  } catch { /* ignore storage errors */ }
  return null;
}

export function readReviewMode(
  storage: SimpleStorage | null = getDefaultStorage(),
  opts?: { hasAnyMarks?: boolean },
): ReviewMode {
  const saved = readSavedReviewMode(storage);
  if (saved) return saved;
  return opts?.hasAnyMarks ? "list" : "focus";
}

export function writeReviewMode(mode: ReviewMode, storage: SimpleStorage | null = getDefaultStorage()): void {
  try { storage?.setItem(REVIEW_MODE_KEY, mode); } catch { /* ignore storage errors */ }
}

export type VirtualWindow = {
  start: number;
  end: number;
  topPad: number;
  bottomPad: number;
  totalHeight: number;
};

/**
 * Pure prefix-sum virtual window calculation for one group's rows.
 * Renders only rows intersecting `[localScrollTop - overscanPx, localScrollTop + viewportHeight + overscanPx]`,
 * with top/bottom spacer heights so scrolling stays smooth even with 4,000+ rows.
 */
export function computeVirtualWindow(opts: {
  count: number;
  getHeight: (index: number) => number;
  localScrollTop: number;
  viewportHeight: number;
  overscanPx?: number;
  gapPx?: number;
  forceIncludeIndex?: number;
}): VirtualWindow {
  const { count, getHeight, localScrollTop, viewportHeight, overscanPx = 480, gapPx = 4, forceIncludeIndex = -1 } = opts;
  if (count <= 0) return { start: 0, end: 0, topPad: 0, bottomPad: 0, totalHeight: 0 };
  const offsets = new Array<number>(count + 1);
  offsets[0] = 0;
  for (let i = 0; i < count; i++) {
    const h = Math.max(24, getHeight(i));
    offsets[i + 1] = offsets[i] + h + (i < count - 1 ? gapPx : 0);
  }
  const totalHeight = offsets[count];
  const minY = Math.max(0, localScrollTop - overscanPx);
  const maxY = localScrollTop + Math.max(100, viewportHeight) + overscanPx;

  // Binary search first index whose bottom edge > minY
  let lo = 0, hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid + 1] <= minY) lo = mid + 1;
    else hi = mid;
  }
  let start = Math.min(count - 1, lo);

  // Binary search first index whose top edge >= maxY
  lo = start; hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid] < maxY) lo = mid + 1;
    else hi = mid;
  }
  let end = Math.max(start + 1, lo);

  if (forceIncludeIndex >= 0 && forceIncludeIndex < count) {
    if (forceIncludeIndex < start) start = forceIncludeIndex;
    if (forceIncludeIndex >= end) end = forceIncludeIndex + 1;
  }

  const topPad = offsets[start];
  const bottomPad = Math.max(0, totalHeight - offsets[end]);
  return { start, end, topPad, bottomPad, totalHeight };
}

/** Estimate the top Y offset of a row index inside a group list. */
export function estimateRowOffset(count: number, targetIndex: number, getHeight: (index: number) => number, gapPx = 4): number {
  const stop = Math.max(0, Math.min(count - 1, targetIndex));
  let y = 0;
  for (let i = 0; i < stop; i++) {
    y += Math.max(24, getHeight(i)) + gapPx;
  }
  return y;
}

