import { posix } from "node:path";
import { adapterGraph } from "../schema.mjs";

const quoted = '"((?:[^"\\\\]|\\\\.)*)"';
const resourceCall = (name) => new RegExp(name + '\\(\\s*' + quoted + '\\s*\\)');
const resPath = (value) => value?.startsWith("res://") ? posix.normalize(value.slice(6)) : undefined;
const nameOf = (file) => posix.basename(file, posix.extname(file));
const attributes = /([\w/]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s]+))/g;
const buttonTypes = new Set(["Button", "BaseButton", "TextureButton", "LinkButton", "CheckButton", "CheckBox", "OptionButton", "MenuButton"]);
const controlSignals = new Set(["pressed", "button_down", "button_up", "toggled", "item_selected"]);
const NATIVE_GODOT_METHODS = new Set([
  "queue_free", "show", "hide", "grab_focus", "release_focus",
  "play", "stop", "start", "pause", "popup", "popup_centered", "clear",
  "set_visible", "set_disabled", "set_text", "set_process", "set_physics_process", "print_tree",
]);
const at = (map, key, value) => {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
};

function lines(source, comment) {
  return source.split(/\r?\n/).map((text, index) => ({
    text: text.replace(comment, (match) => /^["']/.test(match) ? match : "").trim(),
    line: index + 1,
  }));
}

function sceneData(source) {
  const resources = new Map();
  const nodes = new Map();
  const connections = [];
  let current;
  let uid;
  for (const { text, line } of lines(source, /"(?:[^"\\]|\\.)*"|;.*$/g)) {
    const section = text.match(/^\[(\w+)\s*(.*?)\]$/);
    if (section) {
      const [, type, rest] = section;
      const attrs = Object.fromEntries([...rest.matchAll(attributes)].map(([, key, quoted, bare]) => [key, quoted ?? bare]));
      current = undefined;
      if (type === "gd_scene") uid = attrs.uid;
      if (type === "ext_resource") resources.set(attrs.id, attrs.path);
      if (type === "connection") connections.push({ ...attrs, line });
      if (type === "node" && attrs.name) {
        const path = attrs.parent == null ? "." : posix.join(attrs.parent, attrs.name);
        const instance = resourceCall("ExtResource").exec(attrs.instance ?? "")?.[1];
        current = { path, line, type: attrs.type, name: attrs.name, instance };
        nodes.set(path, current);
      }
    } else if (current) {
      const script = /^script\s*=\s*ExtResource\(\s*"([^"]+)"\s*\)/.exec(text);
      if (script) current.script = script[1];
    }
  }
  return { resources, nodes, connections, uid };
}

function projectData(source) {
  const autoloads = [];
  let section;
  let main;
  for (const { text, line } of lines(source, /"(?:[^"\\]|\\.)*"|;.*$/g)) {
    const match = /^\[(\w+)\]$/.exec(text);
    if (match) section = match[1];
    if (section === "application") main = /^run\/main_scene\s*=\s*"([^"]+)"/.exec(text)?.[1] ?? main;
    if (section === "autoload") {
      const pair = /^([^=]+?)\s*=\s*"\*?([^"]+)"/.exec(text);
      if (pair) autoloads.push({ name: pair[1], path: pair[2], line });
    }
  }
  return { main, autoloads };
}

function scriptData(source) {
  const body = lines(source, /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|#.*$/g)
    .map(({ text }) => text).join("\n");
  const strings = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;
  const code = body.replace(strings, (match) => " ".repeat(match.length));
  const lineStarts = [0, ...Array.from(body.matchAll(/\n/g), ({ index }) => index + 1)];
  const lineAt = (index) => {
    let low = 0;
    let high = lineStarts.length;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (lineStarts[mid] <= index) low = mid;
      else high = mid;
    }
    return low + 1;
  };
  const loaded = new Map();
  const transitions = [];
  const connections = [];
  const nodeVars = new Map();
  const load = resourceCall("(?:preload|load)");
  const loadArgument = new RegExp("^\\s*" + load.source);
  const loadReceiver = new RegExp(load.source + "\\s*$");
  const receiver = '(?:[$]"[^"]+"|[$][\\w/]+|%"[^"]+"|%\\w+|(?:get_node(?:_or_null)?\\(\\s*"[^"]+"\\s*\\))|self|[A-Za-z_]\\w*)';
  const signal = '(pressed|button_down|button_up|toggled|item_selected)';
  const connect = new RegExp('(?:(' + receiver + ')\\s*\\.\\s*)?(?:' + signal +
    '\\s*\\.\\s*connect\\s*\\(\\s*|connect\\s*\\(\\s*["\']' + signal + '["\']\\s*,\\s*)' +
    '(?:Callable\\(\\s*self\\s*,\\s*["\']([\\w]+)["\']|(?:self\\.)?([\\w]+))', "g");
  const sceneCalls = /\b(?:change_scene_to_file|change_scene_to_packed|change_scene)\s*\(|\.\s*instantiate\s*\(/g;
  for (const match of code.matchAll(/\b(?:var|const)\s+(\w+)(?:\s*:\s*[\w.]+)?\s*:?=\s*/g)) {
    // Whitespace in the code mask can include an entire string; inspect the original RHS.
    const rhs = body.slice(match.index).match(/^[^=]*=\s*([^\n]+)/)?.[1] ?? "";
    const path = loadArgument.exec(rhs)?.[1];
    if (path) loaded.set(match[1], path);
    const node = new RegExp("^" + receiver).exec(rhs)?.[0];
    if (node && /^(?:[$%]|get_node)/.test(node)) nodeVars.set(match[1], node);
  }
  for (const match of code.matchAll(sceneCalls)) {
    const after = body.slice(match.index + match[0].length);
    const before = body.slice(body.lastIndexOf("\n", match.index - 1) + 1, match.index);
    const inline = match[0].startsWith(".") ? loadReceiver.exec(before)?.[1] : loadArgument.exec(after)?.[1];
    const argument = match[0].startsWith(".") ? before.match(/(\w+)\s*$/)?.[1] : after.match(/^\s*(\w+)/)?.[1];
    const path = inline ?? loaded.get(argument) ??
      (match[0].includes("change_scene_to_file") ? after.match(/^\s*["']([^"']+)["']/)?.[1] : undefined);
    if (path) transitions.push({ path, line: lineAt(match.index), label: match[0].includes("instantiate") ? "instantiate" : "change scene" });
  }
  for (const match of body.matchAll(connect)) {
    if (!code[match.index]?.trim()) continue;
    const [, target, direct, legacy, callable, method] = match;
    const afterMethod = body.slice(match.index + match[0].length);
    const namedHandler = Boolean(callable) || /^\s*(?:[,)]|\.bindv?\s*\()/.test(afterMethod);
    connections.push({
      target: nodeVars.get(target) ?? target, signal: direct ?? legacy, method: callable ?? method,
      line: lineAt(match.index), namedHandler,
    });
  }
  const methods = new Set(Array.from(code.matchAll(/^(?:static[ \t]+)?func[ \t]+(\w+)[ \t]*\(/gm), ([, name]) => name));
  // A path in a constant or a menu table: the scene is opened later, from a variable.
  const mentions = [];
  body.split("\n").forEach((text, index) => {
    for (const [, path] of text.matchAll(/["']((?:res|uid):\/\/[^"']+)["']/g)) {
      const titles = [...text.matchAll(/["'](?:label|title|name|display_name)["']\s*:\s*(?:tr\(\s*)?["']([^"']+)["']/g)];
      // One path and one name on a line belong together; more than that would be a guess.
      const alone = titles.length === 1 && text.match(/(?:res|uid):\/\//g).length === 1;
      mentions.push({ path, line: index + 1, title: alone ? titles[0][1].trim() : undefined });
    }
  });
  const words = new Set((body.match(strings) ?? []).flatMap((text) => text.match(/\w+/g) ?? []));
  const buildsPaths = (body.match(strings) ?? []).some((text) => /\.tscn/.test(text) && !/^.(?:res|uid):\/\/[^%{]*$/.test(text.slice(0, -1)));
  // Buttons the script reaches some other way than `button.pressed.connect(...)`: from a list, or through their parent.
  const nodeNames = new Set(body.match(/\w+/g) ?? []);
  const reaches = (name) => nodeNames.has("get_children") || nodeNames.has("find_children") || nodeNames.has(name);
  return { transitions, connections, methods, mentions, words, buildsPaths, reaches };
}

function receiverPath(receiver, attached, nodes) {
  if (!receiver || receiver === "self") return attached;
  const unique = receiver.startsWith("%");
  const path = receiver.match(/^[$%]"([^"]+)"$|^[$%]([\w/]+)$|^get_node(?:_or_null)?\(\s*"([^"]+)"\s*\)$/);
  const target = path?.[1] ?? path?.[2] ?? path?.[3];
  if (!target) return;
  if (unique) return [...nodes.values()].find(({ name }) => name === target)?.path;
  if (target === ".") return attached;
  return posix.join(attached, target);
}

export function scanGodot(files, truncated) {
  const graph = adapterGraph("godot", truncated);
  const scenes = new Map();
  const scripts = new Map();
  const uids = new Map();
  const attachments = new Map();
  const projects = [...files.keys()].filter((file) => posix.basename(file) === "project.godot")
    .sort((a, b) => b.length - a.length);
  const projectRoot = (file) => {
    const project = projects.find((config) => config === "project.godot" || file.startsWith(posix.dirname(config) + "/"));
    return project ? posix.dirname(project) : ".";
  };
  const resolvePath = (file, value) => {
    const path = resPath(value);
    return path === undefined ? uids.get(JSON.stringify([projectRoot(file), value])) : posix.join(projectRoot(file), path);
  };
  const allControls = [];
  const wired = new Set();
  const missingHandlers = new Map();
  const autoloads = [];
  function wire(button, script, fallback, file, { method, signal, line, namedHandler = true, scriptUnavailable = false }) {
    if (namedHandler && !scriptUnavailable && !script?.methods.has(method) && !NATIVE_GODOT_METHODS.has(method)) {
      missingHandlers.set(button.id, method);
      return;
    }
    wired.add(button.id);
    graph.edge(button, script?.node ?? fallback, "signal", file, line, signal + " → " + method);
  }
  for (const [file, source] of files) {
    if (file.endsWith(".tscn")) {
      const scene = sceneData(source);
      const node = graph.node("screen", nameOf(file), file, 1);
      scenes.set(file, { ...scene, node, controls: new Map() });
      if (scene.uid) uids.set(JSON.stringify([projectRoot(file), scene.uid]), file);
    } else if (file.endsWith(".gd")) {
      scripts.set(file, { ...scriptData(source), node: graph.node("system", nameOf(file), file, 1) });
    }
  }
  for (const file of projects) {
    const { main, autoloads: entries } = projectData(files.get(file));
    const scene = scenes.get(resolvePath(file, main));
    if (scene) graph.entry(scene.node);
    for (const { name, path, line } of entries) {
      const target = resolvePath(file, path);
      const node = graph.node("system", name, file, line, { meta: { autoload: path } }, [file, name, line]);
      autoloads.push(node);
      graph.edge(node, scenes.get(target)?.node ?? scripts.get(target)?.node, "scene", file, line, "Autoload");
    }
  }
  for (const [file, scene] of scenes) {
    const { resources, nodes, controls, connections } = scene;
    for (const [path, item] of nodes) {
      if (buttonTypes.has(item.type)) {
        const button = graph.node("control", item.name, file, item.line, { parentId: scene.node.id }, [file, path]);
        controls.set(path, button);
        allControls.push(button);
      }
      const script = resolvePath(file, resources.get(item.script));
      if (scripts.has(script)) {
        at(attachments, script, { scene, path });
        graph.edge(scene.node, scripts.get(script).node, "scene", file, item.line, "Attached script");
      }
      const instance = scenes.get(resolvePath(file, resources.get(item.instance)));
      graph.edge(scene.node, instance?.node, "scene", file, item.line, "Sub-scene");
    }
    for (const { from, to, method, signal, line } of connections) {
      const button = controls.get(from);
      if (!button || !controlSignals.has(signal) || !method) continue;
      const scriptPath = resolvePath(file, resources.get(nodes.get(to)?.script));
      const script = scripts.get(scriptPath);
      const scriptUnavailable = Boolean(truncated && scriptPath && !script);
      wire(button, script, scene.node, file, { method, signal, line, scriptUnavailable });
    }
  }
  for (const [file, script] of scripts) {
    const { node, transitions, connections } = script;
    for (const { path, line, label } of transitions) {
      const target = scenes.get(resolvePath(file, path));
      graph.edge(node, target?.node, "scene", file, line, label);
    }
    for (const { path, line, title } of script.mentions) {
      const target = scenes.get(resolvePath(file, path));
      if (!target) continue;
      if (title) target.node.meta = { title, ...target.node.meta };
      const own = (attachments.get(file) ?? []).some(({ scene }) => scene === target);
      if (!own && !graph.linked(node, target.node)) graph.edge(node, target.node, "scene", file, line, "Opens");
    }
    for (const { scene, path } of attachments.get(file) ?? []) {
      for (const connection of connections) {
        const { target, method } = connection;
        if (method === "null" || method === "undefined") continue;
        const button = scene.controls.get(receiverPath(target, path, scene.nodes));
        if (!button) continue;
        wire(button, script, scene.node, file, connection);
      }
    }
  }
  if (!truncated) {
    for (const button of allControls) {
      if (wired.has(button.id)) continue;
      const missing = missingHandlers.get(button.id);
      const scene = scenes.get(button.file);
      const reached = [...scene.nodes.values()].some(({ script }) => scripts.get(resolvePath(button.file, scene.resources.get(script)))?.reaches(button.label));
      if (!missing && reached) continue;
      graph.issue(button, "unwired-control", [], missing && `Missing handler "${missing}"`);
    }
  }
  graph.duplicates([...scenes.values()].map(({ node }) => node), ({ label }) => label.toLowerCase());
  graph.duplicates(autoloads, ({ file, label }) => JSON.stringify([projectRoot(file), label]));
  graph.duplicates(autoloads, ({ file, meta }) => resolvePath(file, meta.autoload));
  // Something names the scene, or builds scene paths out of pieces: that is "couldn't tell", not a dead end.
  const all = [...scripts.values()];
  const buildsPaths = all.some((script) => script.buildsPaths);
  for (const { node } of scenes.values()) {
    if (graph.unlinked(node) && (buildsPaths || all.some(({ words }) => words.has(node.label)))) graph.unsure(node);
  }
  return graph.finish();
}
