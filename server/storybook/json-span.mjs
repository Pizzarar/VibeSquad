// Span-aware RFC 8259 JSON editor with zero external dependencies.
// Preserves every byte outside the edited value, array item, or object property —
// including number spelling (1.0), \u escapes, line endings, indentation, brace spacing, and final newline.
// Refuses duplicate keys, invalid JSON, or any result that does not deep-equal the intended document.

const MAX_DEPTH = 64;
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export class JsonSpanError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.name = "JsonSpanError";
    this.status = status;
  }
}

function isWs(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isDigit(code) {
  return code >= 0x30 && code <= 0x39;
}

function isHex(code) {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

/**
 * Parse strict RFC 8259 JSON into a span-tracked AST.
 * Refuses duplicate object keys anywhere in the document with a plain message.
 */
export function parseJsonSpans(text) {
  if (typeof text !== "string") {
    throw new JsonSpanError("File content is not text and cannot be edited safely.");
  }
  const len = text.length;
  let pos = 0;

  const fail = (msg) => {
    throw new JsonSpanError(`${msg} and cannot be edited safely.`);
  };

  function skipWs() {
    while (pos < len && isWs(text.charCodeAt(pos))) pos++;
  }

  function parseStringSpan() {
    const start = pos;
    if (text.charCodeAt(pos) !== 0x22) fail("Expected a JSON string");
    pos++;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x22) {
        pos++;
        const raw = text.slice(start, pos);
        let value;
        try {
          value = JSON.parse(raw);
        } catch {
          fail("This file contains an invalid JSON string");
        }
        return { kind: "string", start, end: pos, raw, value };
      }
      if (c === 0x5c) {
        pos++;
        if (pos >= len) fail("This file contains an unterminated escape sequence");
        const esc = text.charCodeAt(pos);
        if (esc === 0x75) {
          pos++;
          for (let i = 0; i < 4; i++) {
            if (pos >= len || !isHex(text.charCodeAt(pos))) {
              fail("This file contains an invalid unicode escape");
            }
            pos++;
          }
          continue;
        }
        if (
          esc !== 0x22 && esc !== 0x5c && esc !== 0x2f &&
          esc !== 0x62 && esc !== 0x66 && esc !== 0x6e &&
          esc !== 0x72 && esc !== 0x74
        ) {
          fail("This file contains an invalid escape sequence");
        }
        pos++;
        continue;
      }
      if (c < 0x20) fail("This file contains an unescaped control character");
      pos++;
    }
    fail("This file contains an unterminated JSON string");
  }

  function parseNumberSpan() {
    const start = pos;
    if (text.charCodeAt(pos) === 0x2d) pos++;
    if (pos >= len) fail("This file contains an invalid number");
    if (text.charCodeAt(pos) === 0x30) {
      pos++;
    } else if (text.charCodeAt(pos) >= 0x31 && text.charCodeAt(pos) <= 0x39) {
      pos++;
      while (pos < len && isDigit(text.charCodeAt(pos))) pos++;
    } else {
      fail("This file contains an invalid number");
    }
    if (pos < len && text.charCodeAt(pos) === 0x2e) {
      pos++;
      if (pos >= len || !isDigit(text.charCodeAt(pos))) fail("This file contains an invalid number");
      while (pos < len && isDigit(text.charCodeAt(pos))) pos++;
    }
    if (pos < len && (text.charCodeAt(pos) === 0x65 || text.charCodeAt(pos) === 0x45)) {
      pos++;
      if (pos < len && (text.charCodeAt(pos) === 0x2b || text.charCodeAt(pos) === 0x2d)) pos++;
      if (pos >= len || !isDigit(text.charCodeAt(pos))) fail("This file contains an invalid number");
      while (pos < len && isDigit(text.charCodeAt(pos))) pos++;
    }
    const raw = text.slice(start, pos);
    const value = Number(raw);
    if (!Number.isFinite(value)) fail("This file contains a non-finite number");
    return { kind: "number", start, end: pos, raw, value };
  }

  function parseValue(depth) {
    if (depth > MAX_DEPTH) fail("This file is nested too deeply");
    skipWs();
    if (pos >= len) fail("This file is not valid JSON");
    const c = text.charCodeAt(pos);
    if (c === 0x7b) return parseObject(depth);
    if (c === 0x5b) return parseArray(depth);
    if (c === 0x22) return parseStringSpan();
    if (c === 0x74) {
      if (text.slice(pos, pos + 4) === "true") {
        const node = { kind: "boolean", start: pos, end: pos + 4, raw: "true", value: true };
        pos += 4;
        return node;
      }
      fail("This file is not valid JSON");
    }
    if (c === 0x66) {
      if (text.slice(pos, pos + 5) === "false") {
        const node = { kind: "boolean", start: pos, end: pos + 5, raw: "false", value: false };
        pos += 5;
        return node;
      }
      fail("This file is not valid JSON");
    }
    if (c === 0x6e) {
      if (text.slice(pos, pos + 4) === "null") {
        const node = { kind: "null", start: pos, end: pos + 4, raw: "null", value: null };
        pos += 4;
        return node;
      }
      fail("This file is not valid JSON");
    }
    if (c === 0x2d || isDigit(c)) return parseNumberSpan();
    fail("This file is not valid JSON");
  }

  function parseObject(depth) {
    const start = pos;
    pos++; // {
    const props = [];
    const seen = new Set();
    const obj = Object.create(null);
    skipWs();
    if (pos < len && text.charCodeAt(pos) === 0x7d) {
      pos++;
      return { kind: "object", start, end: pos, props, value: {} };
    }
    while (pos < len) {
      skipWs();
      if (pos >= len || text.charCodeAt(pos) !== 0x22) fail("This file is not valid JSON");
      const keyNode = parseStringSpan();
      const key = keyNode.value;
      if (FORBIDDEN_KEYS.has(key)) {
        throw new JsonSpanError(`This file contains forbidden key "${key}" and cannot be edited safely.`);
      }
      if (seen.has(key)) {
        throw new JsonSpanError(`This file contains a duplicate key "${key}" and cannot be edited safely.`);
      }
      seen.add(key);
      skipWs();
      if (pos >= len || text.charCodeAt(pos) !== 0x3a) fail("This file is not valid JSON");
      const colonPos = pos;
      pos++;
      const valNode = parseValue(depth + 1);
      props.push({
        key,
        keyStart: keyNode.start,
        keyEnd: keyNode.end,
        colonPos,
        value: valNode,
        start: keyNode.start,
        end: valNode.end,
      });
      obj[key] = valNode.value;
      skipWs();
      if (pos >= len) fail("This file is not valid JSON");
      const sep = text.charCodeAt(pos);
      if (sep === 0x2c) {
        pos++;
        continue;
      }
      if (sep === 0x7d) {
        pos++;
        // Convert null-prototype collector to plain object without losing ordinary keys.
        const plain = {};
        for (const p of props) {
          Object.defineProperty(plain, p.key, {
            value: obj[p.key],
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
        return { kind: "object", start, end: pos, props, value: plain };
      }
      fail("This file is not valid JSON");
    }
    fail("This file contains an unterminated JSON object");
  }

  function parseArray(depth) {
    const start = pos;
    pos++; // [
    const items = [];
    const arr = [];
    skipWs();
    if (pos < len && text.charCodeAt(pos) === 0x5d) {
      pos++;
      return { kind: "array", start, end: pos, items, value: arr };
    }
    while (pos < len) {
      const valNode = parseValue(depth + 1);
      items.push(valNode);
      arr.push(valNode.value);
      skipWs();
      if (pos >= len) fail("This file is not valid JSON");
      const sep = text.charCodeAt(pos);
      if (sep === 0x2c) {
        pos++;
        continue;
      }
      if (sep === 0x5d) {
        pos++;
        return { kind: "array", start, end: pos, items, value: arr };
      }
      fail("This file is not valid JSON");
    }
    fail("This file contains an unterminated JSON array");
  }

  const root = parseValue(0);
  skipWs();
  if (pos !== len) fail("This file contains trailing data after JSON");
  return {
    text,
    root,
    eol: detectEol(text),
    indentUnit: detectIndentUnit(text, root),
  };
}

function detectEol(text) {
  const crlf = text.indexOf("\r\n");
  const lf = text.indexOf("\n");
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return "\r\n";
  return "\n";
}

function lineIndentBefore(text, pos) {
  let i = pos - 1;
  while (i >= 0) {
    const c = text.charCodeAt(i);
    if (c === 0x0a || c === 0x0d) break;
    if (c !== 0x20 && c !== 0x09) return null;
    i--;
  }
  return text.slice(i + 1, pos);
}

function hasNewline(text, start = 0, end = text.length) {
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x0a || c === 0x0d) return true;
  }
  return false;
}

function detectIndentUnit(text, root) {
  const counts = new Map();
  const visit = (node, parentIndent) => {
    if (!node) return;
    if (node.kind === "object" && node.props.length > 0 && hasNewline(text, node.start, node.end)) {
      const childIndent = lineIndentBefore(text, node.props[0].start);
      if (childIndent !== null && childIndent.startsWith(parentIndent) && childIndent.length > parentIndent.length) {
        const delta = childIndent.slice(parentIndent.length);
        counts.set(delta, (counts.get(delta) ?? 0) + 1);
      }
      const nextBase = childIndent ?? parentIndent;
      for (const p of node.props) visit(p.value, nextBase);
    } else if (node.kind === "array" && node.items.length > 0 && hasNewline(text, node.start, node.end)) {
      const childIndent = lineIndentBefore(text, node.items[0].start);
      if (childIndent !== null && childIndent.startsWith(parentIndent) && childIndent.length > parentIndent.length) {
        const delta = childIndent.slice(parentIndent.length);
        counts.set(delta, (counts.get(delta) ?? 0) + 1);
      }
      const nextBase = childIndent ?? parentIndent;
      for (const it of node.items) visit(it, nextBase);
    }
  };
  visit(root, "");
  let best = null;
  let bestCount = 0;
  for (const [unit, count] of counts.entries()) {
    if (count > bestCount || (count === bestCount && unit.length < (best?.length ?? Infinity))) {
      best = unit;
      bestCount = count;
    }
  }
  return best || "  ";
}

function eolAround(text, start, end, fallback) {
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) === 0x0a) {
      return i > 0 && text.charCodeAt(i - 1) === 0x0d ? "\r\n" : "\n";
    }
  }
  return fallback;
}

function extractInlineCommaSep(text, prevEnd, nextStart) {
  const between = text.slice(prevEnd, nextStart);
  const comma = between.indexOf(",");
  if (comma < 0) return ", ";
  const after = between.slice(comma + 1);
  return /^[ \t]*$/.test(after) ? `,${after}` : ", ";
}

function inferStyle(text, node, defaultIndentUnit, defaultEol) {
  const base = {
    multiline: false,
    braceSpace: false,
    bracketSpace: false,
    colonSep: ": ",
    commaSep: ", ",
    eol: defaultEol,
    indentUnit: defaultIndentUnit,
    keyStyles: new Map(),
    itemStyle: null,
  };
  if (!node) return base;
  if (node.kind === "object" && node.props.length > 0) {
    const ml = hasNewline(text, node.start, node.end);
    base.multiline = ml;
    base.eol = ml ? eolAround(text, node.start, node.end, defaultEol) : defaultEol;
    const p0 = node.props[0];
    const colonToVal = text.slice(p0.colonPos, p0.value.start);
    base.colonSep = /^:[ \t]*$/.test(colonToVal) ? colonToVal : ": ";
    if (!ml) {
      const openToKey = text.slice(node.start + 1, p0.keyStart);
      base.braceSpace = openToKey.length > 0 && /^[ \t]+$/.test(openToKey);
      if (node.props.length > 1) {
        base.commaSep = extractInlineCommaSep(text, p0.end, node.props[1].start);
      }
    } else {
      for (let i = 0; i + 1 < node.props.length; i++) {
        if (!hasNewline(text, node.props[i].end, node.props[i + 1].start)) {
          base.commaSep = extractInlineCommaSep(text, node.props[i].end, node.props[i + 1].start);
          break;
        }
      }
    }
    for (const p of node.props) {
      if ((p.value.kind === "object" && p.value.props.length > 0) || (p.value.kind === "array" && p.value.items.length > 0)) {
        if (!base.keyStyles.has(p.key)) {
          base.keyStyles.set(p.key, inferStyle(text, p.value, defaultIndentUnit, base.eol));
        }
      }
    }
    return base;
  }
  if (node.kind === "array" && node.items.length > 0) {
    const ml = hasNewline(text, node.start, node.end);
    base.multiline = ml;
    base.eol = ml ? eolAround(text, node.start, node.end, defaultEol) : defaultEol;
    if (!ml) {
      const openToItem = text.slice(node.start + 1, node.items[0].start);
      base.bracketSpace = openToItem.length > 0 && /^[ \t]+$/.test(openToItem);
      if (node.items.length > 1) {
        base.commaSep = extractInlineCommaSep(text, node.items[0].end, node.items[1].start);
      }
    }
    const sample = node.items.find((it) => (it.kind === "object" && it.props.length > 0) || (it.kind === "array" && it.items.length > 0));
    if (sample) {
      base.itemStyle = inferStyle(text, sample, defaultIndentUnit, base.eol);
    }
    return base;
  }
  return base;
}

function defaultNestedStyle(parentStyle, value) {
  if (Array.isArray(value)) {
    return {
      multiline: false,
      braceSpace: parentStyle.braceSpace,
      bracketSpace: parentStyle.bracketSpace,
      colonSep: parentStyle.colonSep,
      commaSep: parentStyle.commaSep,
      eol: parentStyle.eol,
      indentUnit: parentStyle.indentUnit,
      keyStyles: new Map(),
      itemStyle: null,
    };
  }
  return {
    multiline: parentStyle.multiline,
    braceSpace: parentStyle.braceSpace,
    bracketSpace: parentStyle.bracketSpace,
    colonSep: parentStyle.colonSep,
    commaSep: parentStyle.commaSep,
    eol: parentStyle.eol,
    indentUnit: parentStyle.indentUnit,
    keyStyles: new Map(),
    itemStyle: null,
  };
}

function formatValueLike(value, style, indent) {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  const eol = style.eol || "\n";
  const unit = style.indentUnit || "  ";
  const colon = style.colonSep ?? ": ";
  const comma = style.commaSep ?? ", ";

  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const childStyle = style.itemStyle ?? defaultNestedStyle(style, value[0]);
    if (!style.multiline) {
      const inner = value.map((item) => formatValueLike(item, { ...childStyle, multiline: false }, indent)).join(comma);
      return style.bracketSpace ? `[ ${inner} ]` : `[${inner}]`;
    }
    const childIndent = indent + unit;
    const lines = value.map((item) => `${childIndent}${formatValueLike(item, childStyle, childIndent)}`);
    return `[${eol}${lines.join(`,${eol}`)}${eol}${indent}]`;
  }

  if (typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 0) return "{}";
    if (!style.multiline) {
      const inner = keys
        .map((k) => {
          const v = value[k];
          const ks = style.keyStyles?.get(k);
          const sub = ks ? { ...ks, multiline: false } : { ...style, multiline: false, keyStyles: new Map() };
          return `${JSON.stringify(k)}${colon}${formatValueLike(v, sub, indent)}`;
        })
        .join(comma);
      return style.braceSpace ? `{ ${inner} }` : `{${inner}}`;
    }
    const childIndent = indent + unit;
    const lines = keys.map((k) => {
      const v = value[k];
      const ks = style.keyStyles?.get(k) ?? defaultNestedStyle(style, v);
      return `${childIndent}${JSON.stringify(k)}${colon}${formatValueLike(v, ks, childIndent)}`;
    });
    return `{${eol}${lines.join(`,${eol}`)}${eol}${indent}}`;
  }

  throw new JsonSpanError(`Unsupported value type "${typeof value}" in JSON edit.`);
}

function getNodeAt(root, p) {
  let node = root;
  for (let i = 0; i < p.length; i++) {
    const seg = p[i];
    if (node.kind === "object" && typeof seg === "string") {
      const prop = node.props.find((pr) => pr.key === seg);
      if (!prop) return null;
      node = prop.value;
    } else if (node.kind === "array" && Number.isInteger(seg) && seg >= 0 && seg < node.items.length) {
      node = node.items[seg];
    } else {
      return null;
    }
  }
  return node;
}

function findSiblingStyle(text, root, containerPath, targetKind, indentUnit, eol) {
  // Look at sibling entries in an enclosing map (e.g. questlines.<other>.steps or traders.<other>.lines).
  if (containerPath.length >= 2) {
    const mapPath = containerPath.slice(0, -2);
    const leafKey = containerPath[containerPath.length - 1];
    const mapNode = getNodeAt(root, mapPath);
    if (mapNode && mapNode.kind === "object" && typeof leafKey === "string") {
      for (const prop of mapNode.props) {
        if (prop.value.kind !== "object") continue;
        const sibProp = prop.value.props.find((sp) => sp.key === leafKey);
        if (!sibProp) continue;
        const sv = sibProp.value;
        if (targetKind === "array" && sv.kind === "array" && sv.items.length > 0) {
          return inferStyle(text, sv, indentUnit, eol);
        }
        if (targetKind === "object" && sv.kind === "object" && sv.props.length > 0) {
          return inferStyle(text, sv, indentUnit, eol);
        }
      }
    }
    if (mapNode && mapNode.kind === "array" && typeof leafKey === "string") {
      for (const item of mapNode.items) {
        if (item.kind !== "object") continue;
        const sibProp = item.props.find((sp) => sp.key === leafKey);
        if (!sibProp) continue;
        const sv = sibProp.value;
        if (targetKind === "array" && sv.kind === "array" && sv.items.length > 0) {
          return inferStyle(text, sv, indentUnit, eol);
        }
        if (targetKind === "object" && sv.kind === "object" && sv.props.length > 0) {
          return inferStyle(text, sv, indentUnit, eol);
        }
      }
    }
  }
  // Check direct sibling properties/items in parent container.
  if (containerPath.length >= 1) {
    const parentNode = getNodeAt(root, containerPath.slice(0, -1));
    if (parentNode?.kind === "object") {
      for (const prop of parentNode.props) {
        const sv = prop.value;
        if (targetKind === "array" && sv.kind === "array" && sv.items.length > 0) {
          return inferStyle(text, sv, indentUnit, eol);
        }
        if (targetKind === "object" && sv.kind === "object" && sv.props.length > 0) {
          return inferStyle(text, sv, indentUnit, eol);
        }
      }
    }
  }
  return null;
}

function getContainerIndent(text, node) {
  const own = lineIndentBefore(text, node.start);
  if (own !== null) return own;
  let i = node.start - 1;
  while (i >= 0) {
    const c = text.charCodeAt(i);
    if (c === 0x0a || c === 0x0d) {
      let j = i + 1;
      while (j < text.length && (text.charCodeAt(j) === 0x20 || text.charCodeAt(j) === 0x09)) j++;
      return text.slice(i + 1, j);
    }
    i--;
  }
  return "";
}

function applySingleOp(parsed, op) {
  const { text, root, eol, indentUnit } = parsed;
  if (!op || !Array.isArray(op.path)) {
    throw new JsonSpanError("Invalid JSON edit operation.");
  }

  if (op.op === "set") {
    if (op.path.length === 0) {
      const style = inferStyle(text, root, indentUnit, eol);
      const formatted = formatValueLike(op.value, style, "");
      return formatted;
    }
    const parentPath = op.path.slice(0, -1);
    const key = op.path[op.path.length - 1];
    const parent = getNodeAt(root, parentPath);
    if (!parent) throw new JsonSpanError(`Cannot edit missing JSON path "${op.path.join(".")}".`);

    if (parent.kind === "object" && typeof key === "string") {
      if (FORBIDDEN_KEYS.has(key)) throw new JsonSpanError(`Forbidden key "${key}".`, 400);
      const existing = parent.props.find((p) => p.key === key);
      if (existing) {
        const valStyle = existing.value.kind === "object" && existing.value.props.length > 0
          ? inferStyle(text, existing.value, indentUnit, eol)
          : existing.value.kind === "array" && existing.value.items.length > 0
            ? inferStyle(text, existing.value, indentUnit, eol)
            : inferStyle(text, parent, indentUnit, eol);
        const valIndent = getContainerIndent(text, existing.value);
        const formatted = formatValueLike(op.value, valStyle, valIndent);
        return text.slice(0, existing.value.start) + formatted + text.slice(existing.value.end);
      }

      // Inserting a new property into parent object.
      const sibStyle = parent.props.length > 0
        ? inferStyle(text, parent, indentUnit, eol)
        : (findSiblingStyle(text, root, parentPath, "object", indentUnit, eol) ?? {
          multiline: hasNewline(text, 0, text.length),
          braceSpace: false,
          bracketSpace: false,
          colonSep: ": ",
          commaSep: ", ",
          eol,
          indentUnit,
          keyStyles: new Map(),
          itemStyle: null,
        });
      const parentIndent = getContainerIndent(text, parent);
      const valStyle = sibStyle.keyStyles.get(key)
        ?? findSiblingStyle(text, root, op.path, Array.isArray(op.value) ? "array" : "object", indentUnit, sibStyle.eol)
        ?? (sibStyle.multiline ? defaultNestedStyle(sibStyle, op.value) : { ...sibStyle, multiline: false, keyStyles: new Map() });
      const valIsObjOrArr = op.value !== null && typeof op.value === "object";
      if (!valIsObjOrArr || (Array.isArray(op.value) && op.value.length === 0) || (!Array.isArray(op.value) && Object.keys(op.value).length === 0)) {
        // Primitive or empty container.
      }
      if (parent.props.length === 0) {
        const formattedVal = formatValueLike(op.value, sibStyle.multiline ? valStyle : { ...valStyle, multiline: false }, sibStyle.multiline ? parentIndent + sibStyle.indentUnit : parentIndent);
        const pair = `${JSON.stringify(key)}${sibStyle.colonSep}${formattedVal}`;
        if (sibStyle.multiline) {
          const childIndent = parentIndent + sibStyle.indentUnit;
          const body = `${sibStyle.eol}${childIndent}${pair}${sibStyle.eol}${parentIndent}`;
          return text.slice(0, parent.start + 1) + body + text.slice(parent.end - 1);
        }
        const body = sibStyle.braceSpace ? ` ${pair} ` : pair;
        return text.slice(0, parent.start + 1) + body + text.slice(parent.end - 1);
      }

      const last = parent.props[parent.props.length - 1];
      const propIndent = lineIndentBefore(text, last.start);
      const effectiveChildIndent = propIndent !== null ? propIndent : parentIndent + sibStyle.indentUnit;
      // Pick value style from a sibling property with a non-empty container of the same kind if available.
      let pickedValStyle = valStyle;
      if (valIsObjOrArr && !sibStyle.keyStyles.has(key)) {
        const wanted = Array.isArray(op.value) ? "array" : "object";
        const match = parent.props.find((p) =>
          p.value.kind === wanted && ((wanted === "array" && p.value.items.length > 0) || (wanted === "object" && p.value.props.length > 0))
        );
        if (match) pickedValStyle = inferStyle(text, match.value, indentUnit, sibStyle.eol);
      }
      if (sibStyle.multiline && propIndent !== null) {
        const formattedVal = formatValueLike(op.value, pickedValStyle, effectiveChildIndent);
        const insertion = `,${sibStyle.eol}${effectiveChildIndent}${JSON.stringify(key)}${sibStyle.colonSep}${formattedVal}`;
        return text.slice(0, last.end) + insertion + text.slice(last.end);
      }
      const formattedVal = formatValueLike(op.value, { ...pickedValStyle, multiline: false }, effectiveChildIndent);
      const insertion = `${sibStyle.commaSep}${JSON.stringify(key)}${sibStyle.colonSep}${formattedVal}`;
      return text.slice(0, last.end) + insertion + text.slice(last.end);
    }

    if (parent.kind === "array" && Number.isInteger(key) && key >= 0 && key < parent.items.length) {
      const target = parent.items[key];
      const itemStyle = inferStyle(text, target, indentUnit, eol);
      const itemIndent = getContainerIndent(text, target);
      const formatted = formatValueLike(op.value, itemStyle, itemIndent);
      return text.slice(0, target.start) + formatted + text.slice(target.end);
    }

    throw new JsonSpanError(`Cannot set JSON path "${op.path.join(".")}".`);
  }

  if (op.op === "delete") {
    if (op.path.length === 0) throw new JsonSpanError("Cannot delete the JSON root.");
    const parentPath = op.path.slice(0, -1);
    const key = op.path[op.path.length - 1];
    const parent = getNodeAt(root, parentPath);
    if (!parent) throw new JsonSpanError(`Cannot edit missing JSON path "${op.path.join(".")}".`);

    if (parent.kind === "object" && typeof key === "string") {
      const idx = parent.props.findIndex((p) => p.key === key);
      if (idx < 0) return text;
      if (parent.props.length === 1) {
        return text.slice(0, parent.start + 1) + text.slice(parent.end - 1);
      }
      if (idx === 0) {
        return text.slice(0, parent.props[0].start) + text.slice(parent.props[1].start);
      }
      return text.slice(0, parent.props[idx - 1].end) + text.slice(parent.props[idx].end);
    }

    if (parent.kind === "array" && Number.isInteger(key) && key >= 0 && key < parent.items.length) {
      if (parent.items.length === 1) {
        return text.slice(0, parent.start + 1) + text.slice(parent.end - 1);
      }
      if (key === 0) {
        return text.slice(0, parent.items[0].start) + text.slice(parent.items[1].start);
      }
      return text.slice(0, parent.items[key - 1].end) + text.slice(parent.items[key].end);
    }

    throw new JsonSpanError(`Cannot delete JSON path "${op.path.join(".")}".`);
  }

  if (op.op === "insert") {
    const arr = getNodeAt(root, op.path);
    if (!arr || arr.kind !== "array") {
      throw new JsonSpanError(`Cannot insert into non-array JSON path "${op.path.join(".")}".`);
    }
    const index = Math.max(0, Math.min(arr.items.length, op.index));
    const arrStyle = arr.items.length > 0
      ? inferStyle(text, arr, indentUnit, eol)
      : (findSiblingStyle(text, root, op.path, "array", indentUnit, eol) ?? {
        multiline: hasNewline(text, 0, text.length),
        braceSpace: false,
        bracketSpace: false,
        colonSep: ": ",
        commaSep: ", ",
        eol,
        indentUnit,
        keyStyles: new Map(),
        itemStyle: null,
      });
    const arrIndent = getContainerIndent(text, arr);
    const itemStyle = arrStyle.itemStyle ?? defaultNestedStyle(arrStyle, op.value);

    if (arr.items.length === 0) {
      const childIndent = arrIndent + arrStyle.indentUnit;
      const formatted = formatValueLike(op.value, arrStyle.multiline ? itemStyle : { ...itemStyle, multiline: false }, arrStyle.multiline ? childIndent : arrIndent);
      if (arrStyle.multiline) {
        return text.slice(0, arr.start + 1) + `${arrStyle.eol}${childIndent}${formatted}${arrStyle.eol}${arrIndent}` + text.slice(arr.end - 1);
      }
      const body = arrStyle.bracketSpace ? ` ${formatted} ` : formatted;
      return text.slice(0, arr.start + 1) + body + text.slice(arr.end - 1);
    }

    if (index === 0) {
      const first = arr.items[0];
      const firstIndent = lineIndentBefore(text, first.start);
      if (arrStyle.multiline && firstIndent !== null) {
        const formatted = formatValueLike(op.value, itemStyle, firstIndent);
        return text.slice(0, first.start) + `${formatted},${arrStyle.eol}${firstIndent}` + text.slice(first.start);
      }
      const formatted = formatValueLike(op.value, { ...itemStyle, multiline: false }, arrIndent);
      return text.slice(0, first.start) + `${formatted}${arrStyle.commaSep}` + text.slice(first.start);
    }

    const prev = arr.items[index - 1];
    if (index < arr.items.length) {
      const next = arr.items[index];
      const nextIndent = lineIndentBefore(text, next.start);
      if (hasNewline(text, prev.end, next.start) && nextIndent !== null) {
        const formatted = formatValueLike(op.value, itemStyle, nextIndent);
        return text.slice(0, prev.end) + `,${arrStyle.eol}${nextIndent}${formatted}` + text.slice(prev.end);
      }
      const formatted = formatValueLike(op.value, { ...itemStyle, multiline: false }, arrIndent);
      return text.slice(0, prev.end) + `${arrStyle.commaSep}${formatted}` + text.slice(prev.end);
    }

    // Appending at end of non-empty array.
    const lastIndent = lineIndentBefore(text, prev.start);
    if (arrStyle.multiline && lastIndent !== null) {
      const formatted = formatValueLike(op.value, itemStyle, lastIndent);
      return text.slice(0, prev.end) + `,${arrStyle.eol}${lastIndent}${formatted}` + text.slice(prev.end);
    }
    const formatted = formatValueLike(op.value, { ...itemStyle, multiline: false }, arrIndent);
    return text.slice(0, prev.end) + `${arrStyle.commaSep}${formatted}` + text.slice(prev.end);
  }

  if (op.op === "swap") {
    const arr = getNodeAt(root, op.path);
    if (!arr || arr.kind !== "array") {
      throw new JsonSpanError(`Cannot reorder non-array JSON path "${op.path.join(".")}".`);
    }
    const { indexA, indexB } = op;
    if (
      !Number.isInteger(indexA) || !Number.isInteger(indexB) ||
      indexA < 0 || indexB < 0 || indexA >= arr.items.length || indexB >= arr.items.length
    ) {
      throw new JsonSpanError(`Array reorder index out of bounds at "${op.path.join(".")}".`);
    }
    if (indexA === indexB) return text;
    const i = Math.min(indexA, indexB);
    const j = Math.max(indexA, indexB);
    const a = arr.items[i];
    const b = arr.items[j];
    const rawA = text.slice(a.start, a.end);
    const rawB = text.slice(b.start, b.end);
    return text.slice(0, a.start) + rawB + text.slice(a.end, b.start) + rawA + text.slice(b.end);
  }

  if (op.op === "rename-key") {
    const parent = getNodeAt(root, op.path);
    if (!parent || parent.kind !== "object") {
      throw new JsonSpanError(`Cannot rename key on non-object JSON path "${op.path.join(".")}".`);
    }
    const { fromKey, toKey } = op;
    if (typeof fromKey !== "string" || typeof toKey !== "string" || !toKey) {
      throw new JsonSpanError("Invalid rename-key operation.", 400);
    }
    if (FORBIDDEN_KEYS.has(toKey)) {
      throw new JsonSpanError(`Forbidden key "${toKey}".`, 400);
    }
    const prop = parent.props.find((p) => p.key === fromKey);
    if (!prop) {
      throw new JsonSpanError(`Key "${fromKey}" not found at "${op.path.join(".")}".`);
    }
    if (fromKey === toKey) return text;
    if (parent.props.some((p) => p.key === toKey)) {
      throw new JsonSpanError(`Key "${toKey}" already exists at "${op.path.join(".")}".`, 409);
    }
    return text.slice(0, prop.keyStart) + JSON.stringify(toKey) + text.slice(prop.keyEnd);
  }

  if (op.op === "swap-keys") {
    const parent = getNodeAt(root, op.path);
    if (!parent || parent.kind !== "object") {
      throw new JsonSpanError(`Cannot reorder keys on non-object JSON path "${op.path.join(".")}".`);
    }
    const { keyA, keyB } = op;
    if (typeof keyA !== "string" || typeof keyB !== "string") {
      throw new JsonSpanError("Invalid swap-keys operation.", 400);
    }
    const idxA = parent.props.findIndex((p) => p.key === keyA);
    const idxB = parent.props.findIndex((p) => p.key === keyB);
    if (idxA < 0 || idxB < 0) {
      throw new JsonSpanError(`Key not found for reorder at "${op.path.join(".")}".`);
    }
    if (idxA === idxB) return text;
    const i = Math.min(idxA, idxB);
    const j = Math.max(idxA, idxB);
    const a = parent.props[i];
    const b = parent.props[j];
    const rawA = text.slice(a.start, a.end);
    const rawB = text.slice(b.start, b.end);
    return text.slice(0, a.start) + rawB + text.slice(a.end, b.start) + rawA + text.slice(b.end);
  }

  throw new JsonSpanError(`Unsupported JSON edit op "${op.op}".`);
}

function deepEqualJson(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (typeof a !== "object") return false;
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    const k = ak[i];
    if (k !== bk[i]) return false;
    if (!deepEqualJson(a[k], b[k])) return false;
  }
  return true;
}

/**
 * Apply one or more span-preserving JSON edits to `text`, verifying the resulting text
 * parses cleanly with no duplicate keys and deep-equals `expectedDoc` (when provided).
 */
export function applyJsonEdits(text, ops, expectedDoc) {
  let cur = text;
  // Parse upfront so duplicate keys / invalid JSON are refused even on a no-op edit.
  let parsed = parseJsonSpans(cur);
  for (const op of ops) {
    cur = applySingleOp(parsed, op);
    parsed = parseJsonSpans(cur);
  }
  if (expectedDoc !== undefined && !deepEqualJson(parsed.root.value, expectedDoc)) {
    throw new JsonSpanError("The edited file did not match the intended changes; nothing was written.");
  }
  return cur;
}
