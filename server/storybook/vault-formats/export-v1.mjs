// Vault format adapter: `export-v1` (the current 29-page markdown export format).
// Extracts canonical game-backed text blocks (quest story, reaction line, location long-haul)
// and tracks everything else (objectives, notes, unkeyed lines, code lines, make-up jobs, prose)
// so no owner edit is ever silently dropped.
import {
  hashBlockText,
  hashVaultText,
  normalizeBlockText,
  normalizeVaultText,
  registerVaultFormat,
} from "../vault-format.mjs";

const FORMAT_ID = "export-v1";

const BACKTICK_ID_RE = /^`([A-Za-z0-9_.-]+)`$/;
const QUEST_HEADING_RE = /^###\s+(?:\d+\.\s+)?(.+?)\s*$/;
const REACTION_BULLET_RE = /^-\s+\*\*([^*]+)\*\*\s+\(`([A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+)`\):\s*(.*)$/;
const MAKEUP_BULLET_RE = /^-\s+\*\*([^*]+)\*\*\s+\(([^)]+)\):\s*(.*)$/;
const CODE_OR_DATA_BULLET_RE = /^-\s+(.*?)\s+`([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+:[A-Za-z0-9_.-]+)`\s*$/;
const DATA_LOC_REF_RE = /^locations\.json:([A-Za-z0-9_-]+)\.text$/;
const OBJECTIVE_RE = /^\*\*Objective:\*\*\s*(.*)$/;
const MY_NOTES_RE = /^\*\*My notes:\*\*\s*(.*)$/;
const LONG_HAUL_RE = /^\*\*Long-raid event:\*\*\s*(.*)$/;
const H1_RE = /^#\s+(.+?)\s*$/;

function classifyRole(relPath) {
  const p = relPath.replace(/\\/g, "/");
  if (p === "Quests - all in order.md") return "overview";
  if (p.startsWith("Characters/Traders/")) return "canonical";
  if (p.startsWith("Locations/")) return "canonical";
  if (p.startsWith("Lines/")) return "lines";
  if (p.startsWith("Reference/")) return "reference";
  return "other";
}

function pageTitle(relPath, lines) {
  for (const l of lines) {
    const m = H1_RE.exec(l.trim());
    if (m) return m[1].trim();
  }
  return relPath.replace(/\\/g, "/").replace(/^.*\//, "").replace(/\.md$/i, "");
}

function parseTraderOrOverviewFile(relPath, lines, role, title) {
  const blocks = [];
  const tracked = [];
  const residualLines = [];
  let inSection = "";
  let currentQuest = null; // { title, id, line }
  let seenNoteIdx = 0;
  let seenObjIdx = 0;
  let seenMakeupIdx = 0;
  let seenUnkeyedIdx = 0;

  const isOverview = role === "overview";
  const isCanonical = role === "canonical";

  const flushNotesBlock = (startIdx, inlineText) => {
    const parts = [];
    if (inlineText.trim()) parts.push(inlineText.trim());
    let j = startIdx + 1;
    while (j < lines.length) {
      const next = lines[j];
      const nt = next.trim();
      if (/^#{1,3}\s+/.test(nt) || /^\*\*[A-Za-z][^*]*:\*\*/.test(nt)) break;
      if (parts.length > 0 && nt === "") {
        // Keep blank line only if another non-heading paragraph follows before next marker
        let k = j + 1;
        while (k < lines.length && lines[k].trim() === "") k++;
        if (k >= lines.length || /^#{1,3}\s+/.test(lines[k].trim()) || /^\*\*[A-Za-z][^*]*:\*\*/.test(lines[k].trim())) {
          break;
        }
      }
      if (nt !== "" || parts.length > 0) parts.push(next);
      j++;
    }
    const text = normalizeBlockText(parts.join("\n"));
    seenNoteIdx++;
    const scope = currentQuest ? currentQuest.id : `note_${seenNoteIdx}`;
    tracked.push({
      key: `note:${scope}`,
      kind: "note",
      label: currentQuest ? `${title} · ${currentQuest.title} note` : `${title} note`,
      text,
      hash: hashBlockText(text),
      line: startIdx + 1,
    });
    return j - 1;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trim = raw.trim();

    if (/^##\s+/.test(trim)) {
      currentQuest = null;
      inSection = trim.replace(/^##\s+/, "").trim().toLowerCase();
      residualLines.push(raw);
      continue;
    }

    const qh = QUEST_HEADING_RE.exec(trim);
    if (qh && (isOverview || inSection === "questline")) {
      // Peek ahead for a backtick quest ID on the next non-empty line
      let peek = i + 1;
      while (peek < lines.length && lines[peek].trim() === "") peek++;
      const idMatch = peek < lines.length ? BACKTICK_ID_RE.exec(lines[peek].trim()) : null;
      if (idMatch) {
        currentQuest = { title: qh[1].trim(), id: idMatch[1], line: i + 1 };
        tracked.push({
          key: `quest_title:${idMatch[1]}`,
          kind: "title_edit",
          label: `${title} · ${idMatch[1]} title`,
          text: currentQuest.title,
          hash: hashBlockText(currentQuest.title),
          line: i + 1,
        });
        residualLines.push(idMatch[1]);
        i = peek;
        continue;
      }
      currentQuest = null;
    }

    // Quest story blockquote immediately tied to currentQuest
    if (currentQuest && /^>\s?/.test(trim)) {
      const bqLines = [];
      const bqStart = i;
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        bqLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      i--;
      const text = normalizeBlockText(bqLines.join("\n"));
      blocks.push({
        id: currentQuest.id,
        kind: "quest_story",
        label: `${title} · ${currentQuest.title}`,
        text,
        hash: hashBlockText(text),
        canonical: isCanonical,
        line: bqStart + 1,
        targetKind: "quest_story",
        targetId: `${currentQuest.id}.story`,
      });
      continue;
    }

    const om = OBJECTIVE_RE.exec(trim);
    if (om) {
      seenObjIdx++;
      const text = normalizeBlockText(om[1]);
      tracked.push({
        key: `objective:${currentQuest ? currentQuest.id : seenObjIdx}`,
        kind: "objective_edit",
        label: currentQuest ? `${title} · ${currentQuest.title} objective` : `${title} objective`,
        text,
        hash: hashBlockText(text),
        line: i + 1,
      });
      continue;
    }

    const nm = MY_NOTES_RE.exec(trim);
    if (nm) {
      i = flushNotesBlock(i, nm[1]);
      continue;
    }

    if (inSection === "reaction lines") {
      const rm = REACTION_BULLET_RE.exec(trim);
      if (rm) {
        const text = normalizeBlockText(rm[3]);
        blocks.push({
          id: rm[2],
          kind: "reaction_line",
          label: `${title} · ${rm[1].trim()}`,
          text,
          hash: hashBlockText(text),
          canonical: isCanonical,
          line: i + 1,
          targetKind: "reaction_line",
          targetId: `traders.${rm[2].split(".")[0]}.lines.${rm[2].split(".").slice(1).join(".")}`,
        });
        continue;
      }
      if (trim.startsWith("- ")) {
        seenUnkeyedIdx++;
        const text = normalizeBlockText(trim.slice(2));
        tracked.push({
          key: `unkeyed:${inSection}:${seenUnkeyedIdx}`,
          kind: "unkeyed_line",
          label: `${title} · reaction line (no id)`,
          text,
          hash: hashBlockText(text),
          line: i + 1,
        });
        continue;
      }
    }

    if (inSection === "make-up jobs") {
      const mm = MAKEUP_BULLET_RE.exec(trim);
      if (mm) {
        seenMakeupIdx++;
        const text = normalizeBlockText(trim.slice(2));
        tracked.push({
          key: `makeup:${seenMakeupIdx}:${mm[1].trim()}`,
          kind: "unkeyed_line",
          label: `${title} · ${mm[1].trim()} (${mm[2].trim()})`,
          text,
          hash: hashBlockText(text),
          line: i + 1,
        });
        continue;
      }
      if (trim.startsWith("- ")) {
        seenUnkeyedIdx++;
        const text = normalizeBlockText(trim.slice(2));
        tracked.push({
          key: `unkeyed:${inSection}:${seenUnkeyedIdx}`,
          kind: "unkeyed_line",
          label: `${title} · make-up line (no id)`,
          text,
          hash: hashBlockText(text),
          line: i + 1,
        });
        continue;
      }
    }

    residualLines.push(raw);
  }

  return {
    blocks,
    tracked,
    residualHash: hashBlockText(residualLines.join("\n")),
  };
}

function parseLocationFile(relPath, lines, title, { canonical = true } = {}) {
  const blocks = [];
  const tracked = [];
  const residualLines = [];
  let locId = null;
  let seenNoteIdx = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trim = raw.trim();

    if (!locId) {
      const idPipe = /^`([A-Za-z0-9_-]+)`\s*\|/.exec(trim);
      if (idPipe) {
        locId = idPipe[1];
        residualLines.push(raw);
        continue;
      }
      const idOnly = BACKTICK_ID_RE.exec(trim);
      if (idOnly) {
        locId = idOnly[1];
        residualLines.push(raw);
        continue;
      }
    }

    const lh = LONG_HAUL_RE.exec(trim);
    if (lh && locId) {
      const text = normalizeBlockText(lh[1]);
      blocks.push({
        id: `locations.json:${locId}.text`,
        kind: "location_long_haul",
        label: `${title} · Long-raid event`,
        text,
        hash: hashBlockText(text),
        canonical,
        line: i + 1,
        targetKind: "location_long_haul",
        targetId: `${locId}.text`,
      });
      continue;
    }

    const nm = MY_NOTES_RE.exec(trim);
    if (nm) {
      const parts = [];
      if (nm[1].trim()) parts.push(nm[1].trim());
      let j = i + 1;
      while (j < lines.length && !/^#{1,3}\s+/.test(lines[j].trim()) && !/^\*\*[A-Za-z][^*]*:\*\*/.test(lines[j].trim())) {
        if (lines[j].trim() !== "" || parts.length > 0) parts.push(lines[j]);
        j++;
      }
      seenNoteIdx++;
      const text = normalizeBlockText(parts.join("\n"));
      tracked.push({
        key: `note:${locId ?? seenNoteIdx}`,
        kind: "note",
        label: `${title} note`,
        text,
        hash: hashBlockText(text),
        line: i + 1,
      });
      i = j - 1;
      continue;
    }

    residualLines.push(raw);
  }

  return {
    blocks,
    tracked,
    residualHash: hashBlockText(residualLines.join("\n")),
  };
}

function parseLinesFile(relPath, lines, title) {
  const blocks = [];
  const tracked = [];
  const residualLines = [];
  let inSection = "";
  let seenUnkeyedIdx = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trim = raw.trim();
    if (/^###?\s+/.test(trim)) {
      inSection = trim.replace(/^###?\s+/, "").trim();
      residualLines.push(raw);
      continue;
    }
    const cm = CODE_OR_DATA_BULLET_RE.exec(trim);
    if (cm) {
      const text = normalizeBlockText(cm[1]);
      const ref = cm[2];
      const dm = DATA_LOC_REF_RE.exec(ref);
      if (dm) {
        // Secondary copy of data/locations.json long-haul text (canonical lives in Locations/*.md).
        blocks.push({
          id: ref,
          kind: "location_long_haul",
          label: `${title} · ${dm[1]}`,
          text,
          hash: hashBlockText(text),
          canonical: false,
          line: i + 1,
          targetKind: "location_long_haul",
          targetId: `${dm[1]}.text`,
        });
      } else {
        tracked.push({
          key: `code:${ref}:${i + 1}`,
          kind: "code_line",
          label: `${title} · ${ref}`,
          text,
          hash: hashBlockText(text),
          line: i + 1,
        });
      }
      continue;
    }
    if (trim.startsWith("- ")) {
      seenUnkeyedIdx++;
      tracked.push({
        key: `unkeyed:${seenUnkeyedIdx}`,
        kind: "unkeyed_line",
        label: inSection ? `${title} · ${inSection} (no id)` : `${title} · line (no id)`,
        text: normalizeBlockText(trim.slice(2)),
        hash: hashBlockText(trim.slice(2)),
        line: i + 1,
      });
      continue;
    }
    residualLines.push(raw);
  }

  return {
    blocks,
    tracked,
    residualHash: hashBlockText(residualLines.join("\n")),
  };
}

function parseGenericFile(relPath, lines, title) {
  const tracked = [];
  const residualLines = [];
  let seenNoteIdx = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trim = raw.trim();
    const nm = MY_NOTES_RE.exec(trim);
    if (nm) {
      const parts = [];
      if (nm[1].trim()) parts.push(nm[1].trim());
      let j = i + 1;
      while (j < lines.length && !/^#{1,3}\s+/.test(lines[j].trim()) && !/^\*\*[A-Za-z][^*]*:\*\*/.test(lines[j].trim())) {
        if (lines[j].trim() !== "" || parts.length > 0) parts.push(lines[j]);
        j++;
      }
      seenNoteIdx++;
      const text = normalizeBlockText(parts.join("\n"));
      tracked.push({
        key: `note:${seenNoteIdx}`,
        kind: "note",
        label: `${title} note`,
        text,
        hash: hashBlockText(text),
        line: i + 1,
      });
      i = j - 1;
      continue;
    }
    residualLines.push(raw);
  }

  return {
    blocks: [],
    tracked,
    residualHash: hashBlockText(residualLines.join("\n")),
  };
}

function detectCopiedPageKind(lines) {
  let hasQuestlineSection = false;
  let hasReactionSection = false;
  let hasQuestHeading = false;
  let hasBacktickId = false;
  let hasBlockquote = false;
  let hasLocHeader = false;
  let hasLongHaul = false;
  let hasDataLocBullet = false;

  for (const raw of lines) {
    const trim = raw.trim();
    if (/^##\s+questline\s*$/i.test(trim)) hasQuestlineSection = true;
    else if (/^##\s+reaction lines\s*$/i.test(trim)) hasReactionSection = true;
    else if (QUEST_HEADING_RE.test(trim)) hasQuestHeading = true;
    else if (BACKTICK_ID_RE.test(trim)) hasBacktickId = true;
    else if (/^>\s?/.test(trim)) hasBlockquote = true;
    else if (/^`[A-Za-z0-9_-]+`\s*\|/.test(trim)) hasLocHeader = true;
    else if (LONG_HAUL_RE.test(trim)) hasLongHaul = true;
    else {
      const cm = CODE_OR_DATA_BULLET_RE.exec(trim);
      if (cm && DATA_LOC_REF_RE.test(cm[2])) hasDataLocBullet = true;
    }
  }

  if (hasQuestlineSection || hasReactionSection) return "trader-copy";
  if (hasQuestHeading && hasBacktickId && hasBlockquote) return "overview-copy";
  if ((hasLocHeader || hasBacktickId) && hasLongHaul) return "location-copy";
  if (hasDataLocBullet) return "lines-copy";
  return null;
}

export function parseExportV1File(relPath, rawContent) {
  const normalized = normalizeVaultText(rawContent);
  const lines = normalized.split("\n");
  const role = classifyRole(relPath);
  const title = pageTitle(relPath, lines);
  const fileHash = hashVaultText(normalized);

  let body;
  if (role === "overview" || relPath.startsWith("Characters/Traders/")) {
    body = parseTraderOrOverviewFile(relPath, lines, role, title);
  } else if (relPath.startsWith("Locations/")) {
    body = parseLocationFile(relPath, lines, title, { canonical: true });
  } else if (role === "lines") {
    body = parseLinesFile(relPath, lines, title);
  } else {
    const copyKind = role === "other" ? detectCopiedPageKind(lines) : null;
    if (copyKind === "trader-copy") {
      body = parseTraderOrOverviewFile(relPath, lines, "other", title);
    } else if (copyKind === "overview-copy") {
      body = parseTraderOrOverviewFile(relPath, lines, "overview", title);
    } else if (copyKind === "location-copy") {
      body = parseLocationFile(relPath, lines, title, { canonical: false });
    } else if (copyKind === "lines-copy") {
      body = parseLinesFile(relPath, lines, title);
    } else {
      body = parseGenericFile(relPath, lines, title);
    }
  }

  return {
    role,
    title,
    fileHash,
    blocks: body.blocks,
    tracked: body.tracked,
    residualHash: body.residualHash,
  };
}

registerVaultFormat({
  id: FORMAT_ID,
  label: "29-page export format",
  detect(filesMap) {
    const keys = Object.keys(filesMap ?? {});
    return keys.includes("Start here.md") || keys.includes("Quests - all in order.md");
  },
  parseFile: parseExportV1File,
});
