export const GRAPH_VERSION = 1;

const nodeKinds = ["screen", "system", "control"];
const edgeKinds = ["nav", "signal", "action", "scene", "state"];
const statuses = ["ok", "dead", "unwired", "duplicate"];
const issueKinds = ["dead-screen", "unwired-control", "duplicate"];
const actions = ["wire", "redirect", "remove-dead", "merge-duplicate"];
const adapterNames = ["react", "godot"];
const string = (value) => typeof value === "string" && value.length > 0;
const safeRel = (value) => string(value) && !value.includes("\0") &&
  !/^(?:[\\/]|[a-z]:)/i.test(value) && !value.split(/[\\/]/).includes("..");
const location = ({ file, line }) => safeRel(file) && Number.isSafeInteger(line) && line > 0;
const optional = (value, check) => value === undefined || check(value);
const oneOf = (values) => (value) => values.includes(value);
const unique = (values) => new Set(values).size === values.length;
const requireValid = (valid, field) => {
  if (!valid) throw new TypeError("Invalid Blueprint graph: " + field);
};
const byId = (a, b) => a.id < b.id ? -1 : Number(a.id > b.id);

function summarize({ nodes, edges, issues }) {
  return {
    screens: nodes.filter(({ kind }) => kind === "screen").length,
    systems: nodes.filter(({ kind }) => kind === "system").length,
    controls: nodes.filter(({ kind }) => kind === "control").length,
    edges: edges.length,
    issues: issues.length,
    deadScreens: issues.filter(({ kind }) => kind === "dead-screen").length,
    unwiredControls: issues.filter(({ kind }) => kind === "unwired-control").length,
    duplicates: issues.filter(({ kind }) => kind === "duplicate").length,
  };
}

export function validateGraph(graph) {
  requireValid(graph?.version === GRAPH_VERSION && string(graph.root) &&
    string(graph.scannedAt) && Number.isFinite(Date.parse(graph.scannedAt)) &&
    typeof graph.cached === "boolean" && typeof graph.truncated === "boolean", "metadata");
  requireValid(optional(graph.truncationReasons, (reasons) =>
    graph.truncated && Array.isArray(reasons) && reasons.every(string)), "truncation reasons");
  requireValid(optional(graph.scopedFolder, safeRel), "scoped folder");
  requireValid(optional(graph.scopedLinks, oneOf(["project", "folder"])), "scoped links");
  requireValid(optional(graph.folders, (list) =>
    Array.isArray(list) && list.every(safeRel)), "folders");
  requireValid(graph.limits && Object.values(graph.limits).every((limit) =>
    Number.isSafeInteger(limit) && limit >= 0), "limits");
  requireValid(Array.isArray(graph.adapters) && unique(graph.adapters) &&
    graph.adapters.every(oneOf(adapterNames)), "adapters");
  for (const key of ["nodes", "edges", "issues"]) {
    requireValid(Array.isArray(graph[key]) && graph[key].every((item) => item && string(item.id)) &&
      unique(graph[key].map(({ id }) => id)), key);
  }
  const ids = new Set(graph.nodes.map(({ id }) => id));
  const hasNode = (id) => ids.has(id);
  for (const node of graph.nodes) {
    requireValid(location(node) && nodeKinds.includes(node.kind) && string(node.label) &&
      graph.adapters.includes(node.adapter) && statuses.includes(node.status) &&
      optional(node.parentId, hasNode) && optional(node.route, string) &&
      optional(node.meta, (meta) => meta && typeof meta === "object" && !Array.isArray(meta)), node.id);
  }
  for (const edge of graph.edges) {
    requireValid(location(edge) && edgeKinds.includes(edge.kind) && hasNode(edge.from) &&
      hasNode(edge.to) && optional(edge.label, string), edge.id);
  }
  for (const issue of graph.issues) {
    requireValid(location(issue) && issueKinds.includes(issue.kind) && ["warn", "error"].includes(issue.severity) &&
      hasNode(issue.nodeId) && optional(issue.relatedNodeIds, (ids) => Array.isArray(ids) && ids.every(hasNode)) &&
      string(issue.label) && string(issue.message) && actions.includes(issue.suggestedAction), issue.id);
  }
  const summary = summarize(graph);
  requireValid(graph.summary && Object.keys(graph.summary).length === Object.keys(summary).length &&
    Object.entries(summary).every(([key, value]) => graph.summary[key] === value), "summary");
  return graph;
}

export function buildGraph({ root, scannedAt, limits, truncated, truncationReasons, scopedFolder, scopedLinks, folders, results }) {
  const graph = {
    version: GRAPH_VERSION, root, scannedAt, limits, truncated, cached: false,
    ...(truncationReasons?.length ? { truncationReasons } : {}),
    ...(scopedFolder ? { scopedFolder } : {}),
    ...(scopedLinks ? { scopedLinks } : {}),
    ...(folders?.length ? { folders } : {}),
    adapters: results.map(({ adapter }) => adapter).sort(),
    nodes: results.flatMap(({ nodes }) => nodes).sort(byId),
    edges: results.flatMap(({ edges }) => edges).sort(byId),
    issues: results.flatMap(({ issues }) => issues).sort(byId),
  };
  return validateGraph({ ...graph, summary: summarize(graph) });
}

const diagnostics = {
  "dead-screen": ["dead", "warn", "No incoming screen references", "remove-dead"],
  "unwired-control": ["unwired", "warn", "No working handler or destination found", "wire"],
  duplicate: ["duplicate", "error", "Shares a name or destination", "merge-duplicate"],
};

export function adapterGraph(adapter, truncated) {
  const nodes = new Map();
  const edges = new Map();
  const issues = new Map();
  const entries = new Set();
  const unsure = new Set();
  const incoming = new Set();
  const pairs = new Set();
  function node(kind, label, file, line, details = {}, key = [file, label]) {
    const id = JSON.stringify([adapter, kind, ...key]);
    if (!nodes.has(id)) nodes.set(id, { id, kind, label, adapter, file, line, ...details, status: "ok" });
    return nodes.get(id);
  }
  function edge(from, to, kind, file, line, label) {
    if (!from || !to || from === to) return;
    const id = JSON.stringify([from.id, to.id, kind, file, line, label ?? ""]);
    edges.set(id, { id, from: from.id, to: to.id, kind, file, line, ...(label && { label }) });
    incoming.add(to.id);
    pairs.add(from.id + "\n" + to.id);
  }
  function issue(item, kind, related = [], messageOverride) {
    if (truncated && kind === "dead-screen") return;
    const [status, severity, message, suggestedAction] = diagnostics[kind];
    if (item.status !== "duplicate") item.status = status;
    const id = JSON.stringify([kind, item.id]);
    const relatedNodeIds = [...new Set([...(issues.get(id)?.relatedNodeIds ?? []), ...related.map(({ id }) => id)])].sort();
    issues.set(id, {
      id, kind, severity, nodeId: item.id, label: item.label, message: messageOverride ?? message,
      file: item.file, line: item.line, suggestedAction,
      ...(relatedNodeIds.length && { relatedNodeIds }),
    });
  }
  function duplicates(items, key) {
    const groups = new Map();
    for (const item of items) {
      const value = key(item);
      if (value == null) continue;
      if (!groups.has(value)) groups.set(value, []);
      groups.get(value).push(item);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      // Keep a bounded set of witnesses per issue even when a project repeats a name thousands of times.
      const witnesses = group.slice(0, 9);
      for (const item of group) issue(item, "duplicate", witnesses.filter((other) => other !== item).slice(0, 8));
    }
  }
  return {
    node, edge, issue, duplicates,
    entry: (item) => entries.add(item.id),
    /** Something mentions this screen in a way the scan cannot follow: neither linked nor a dead end. */
    unsure: (item) => unsure.add(item.id),
    unlinked: (item) => !entries.has(item.id) && !incoming.has(item.id),
    linked: (from, to) => pairs.has(from.id + "\n" + to.id),
    finish() {
      for (const item of nodes.values()) {
        if (item.kind === "screen" && !entries.has(item.id) && !incoming.has(item.id)) {
          if (unsure.has(item.id)) item.meta = { ...item.meta, unsure: true };
          else issue(item, "dead-screen");
        }
      }
      return { adapter, nodes: [...nodes.values()], edges: [...edges.values()], issues: [...issues.values()] };
    },
  };
}
