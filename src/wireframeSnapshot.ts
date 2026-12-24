// Takes a still, self-contained HTML copy of one part of the running app, so Wireframe can start from the screen as it looks now.
// Browser only. Nothing is sent anywhere from here. The copy has no scripts, links or form actions, and stays small enough for an agent to rewrite.
import type { UiPackRegion } from "./mockArtifactView";

export const SNAPSHOT_WIDTH = 1440;
export const SNAPSHOT_HEIGHT = 900;
const MAX_IMAGE = 12_000; // characters of one inlined picture
const MAX_IMAGES_TOTAL = 90_000;
export const MAX_SNAPSHOT_BYTES = 500 * 1024;
const SKIP = new Set(["SCRIPT", "STYLE", "LINK", "META", "TEMPLATE", "NOSCRIPT", "IFRAME", "OBJECT", "EMBED", "VIDEO", "AUDIO"]);
const KEEP_ATTRS = new Set(["class", "id", "style", "type", "disabled", "checked", "selected", "open", "hidden", "colspan", "rowspan", "role", "placeholder"]);

export type Snapshot = { html: string; regions: UiPackRegion[]; viewport: { width: number; height: number } };

const refs = (s: string) => [...s.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]);
/** Custom properties a page really uses, following one property into the next. `declared` = every declaration, `text` = everything else that can use one. */
export function usedVars(declared: readonly (readonly [string, string])[], text: string): Set<string> {
  const body = new Map<string, string[]>();
  for (const [name, value] of declared) body.set(name, [...(body.get(name) ?? []), ...refs(value)]);
  const used = new Set<string>();
  const queue = refs(text);
  while (queue.length) {
    const name = queue.pop()!;
    if (used.has(name)) continue;
    used.add(name);
    queue.push(...(body.get(name) ?? []));
  }
  return used;
}

/** Drop custom properties nothing uses. The browser's own parser does the reading: values can hold semicolons and braces. */
function dropUnusedVars(css: string, inline: string): string {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  const styles: CSSStyleDeclaration[] = [];
  const walk = (rules: CSSRuleList) => { for (const r of rules) { if (r instanceof CSSStyleRule) styles.push(r.style); if ("cssRules" in r) walk((r as CSSGroupingRule).cssRules); } };
  walk(sheet.cssRules);
  const declared: [string, string][] = [];
  const rest: string[] = [inline];
  for (const s of styles) for (const name of s) { if (name.startsWith("--")) declared.push([name, s.getPropertyValue(name)]); }
  for (const s of styles) { const t = s.cssText; rest.push([...s].some((n) => n.startsWith("--")) ? [...s].filter((n) => !n.startsWith("--")).map((n) => s.getPropertyValue(n)).join(" ") + t.replace(/--[\w-]+\s*:\s*[^;]*/g, "") : t); }
  const used = usedVars(declared, rest.join("\n"));
  for (const s of styles) for (const name of [...s]) if (name.startsWith("--") && !used.has(name)) s.removeProperty(name);
  return [...sheet.cssRules].map((r) => r.cssText).join("\n");
}

type Img = { get: (url: string, w: number, h: number) => Promise<string> };
function pictureStore(): Img {
  const seen = new Map<string, Promise<string>>();
  let total = 0;
  const load = async (url: string, w: number, h: number): Promise<string> => {
    try {
      if (!url.startsWith("data:") && new URL(url, location.href).origin !== location.origin) return "";
      let out = url;
      if (!url.startsWith("data:") || url.length > MAX_IMAGE) {
        const img = new Image();
        img.src = url;
        await img.decode();
        const scale = Math.min(1, w && h ? Math.max(w / img.naturalWidth, h / img.naturalHeight) : 1, 480 / img.naturalWidth);
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(img.naturalWidth * scale));
        c.height = Math.max(1, Math.round(img.naturalHeight * scale));
        c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
        out = c.toDataURL("image/webp", 0.7);
      }
      if (out.length > MAX_IMAGE || total + out.length > MAX_IMAGES_TOTAL) return "";
      total += out.length;
      return out;
    } catch { return ""; }
  };
  return { get: (url, w, h) => { let p = seen.get(url); if (!p) { p = load(url, w, h); seen.set(url, p); } return p; } };
}

const visible = (el: Element) => { const s = getComputedStyle(el); return s.display !== "none" && s.visibility !== "hidden"; };

/** The first solid colour behind the screen. */
function backdrop(el: Element): string {
  for (let p: Element | null = el; p; p = p.parentElement) { const c = getComputedStyle(p).backgroundColor; if (c && !/^(transparent|rgba\(.*, 0\))$/.test(c)) return c; }
  return "white";
}

async function copyTree(node: Element, floor: number, pics: Img): Promise<Element | null> {
  if (SKIP.has(node.tagName.toUpperCase()) || !visible(node)) return null;
  const box = node.getBoundingClientRect();
  if (box.height > 0 && box.top > floor) return null; // scrolled out of sight below: it only makes the copy bigger
  if (node instanceof HTMLCanvasElement || node instanceof HTMLImageElement) {
    const img = document.createElement("img");
    img.className = node.className;
    let src = "";
    if (node instanceof HTMLImageElement) src = await pics.get(node.currentSrc || node.src, box.width, box.height);
    else { try { src = await pics.get(node.toDataURL("image/webp", 0.7), box.width, box.height); } catch { /* a canvas the browser will not read */ } }
    if (src) img.setAttribute("src", src);
    img.setAttribute("style", `${node.getAttribute("style") ?? ""};width:${Math.round(box.width)}px;height:${Math.round(box.height)}px`);
    return img;
  }
  const out = node.cloneNode(false) as Element;
  if (node instanceof HTMLInputElement) { if (node.type !== "password") out.setAttribute("value", node.value); out.toggleAttribute("checked", node.checked); }
  if (node instanceof HTMLTextAreaElement) { out.textContent = node.value; return out; }
  if (node instanceof HTMLOptionElement) out.toggleAttribute("selected", node.selected);
  for (const kid of node.childNodes) {
    if (kid.nodeType === Node.TEXT_NODE) out.appendChild(document.createTextNode(kid.textContent ?? ""));
    else if (kid instanceof Element) { const made = await copyTree(kid, floor, pics); if (made) out.appendChild(made); }
  }
  return out;
}

function collectCss(target: Element): string {
  const chain: Element[] = [];
  for (let e: Element | null = target; e; e = e.parentElement) chain.push(e);
  const hit = (sel: string) => { try { return chain.some((e) => e.matches(sel)) || !!target.querySelector(sel); } catch { return false; } };
  const wanted = (selector: string) => {
    const bare = selector.replace(/::[\w-]+(\([^)]*\))?/g, "").replace(/:(hover|focus-visible|focus-within|focus|active)\b/g, "");
    return hit(selector) || (bare !== selector && !/:(hover|focus|active)/.test(selector) && hit(bare.replace(/(^|,|[\s>+~])(?=$|,)/g, "$1*")));
  };
  const walk = (rules: CSSRuleList): string => {
    const out: string[] = [];
    for (const rule of rules) {
      if (rule instanceof CSSStyleRule) { if (wanted(rule.selectorText)) out.push(rule.cssText); }
      else if (rule instanceof CSSMediaRule) { if (matchMedia(rule.conditionText).matches) out.push(walk(rule.cssRules)); } // the size is fixed, so a matching block is simply kept
      else if ("cssRules" in rule && !(rule instanceof CSSKeyframesRule)) {
        const inner = walk((rule as CSSGroupingRule).cssRules);
        if (inner) out.push(`${rule.cssText.slice(0, rule.cssText.indexOf("{"))}{${inner}}`);
      }
    }
    return out.join("\n");
  };
  return [...document.styleSheets].map((s) => { try { return walk(s.cssRules); } catch { return ""; } }).join("\n");
}

async function inlineCssPictures(css: string, pics: Img): Promise<string> {
  const urls = [...new Set([...css.matchAll(/url\((?:"([^"]*)"|'([^']*)'|([^)"']*))\)/g)].map((m) => m[0]))];
  for (const whole of urls) {
    const raw = whole.slice(4, -1).replace(/^["']|["']$/g, "");
    if (raw.startsWith("#")) continue;
    const got = /^data:image\/svg/i.test(raw) && raw.length <= MAX_IMAGE ? raw : await pics.get(raw, 0, 0);
    css = css.split(whole).join(got ? (got === raw ? whole : `url("${got}")`) : "none");
  }
  return css;
}

/** The big parts of the screen as rectangles in a 1440x900 picture: what Boxes starts from and Diff compares with. */
export function regionsOf(target: Element): UiPackRegion[] {
  const frame = target.getBoundingClientRect();
  if (frame.width < 1 || frame.height < 1) return [];
  const big = (el: Element) => { const r = el.getBoundingClientRect(); return visible(el) && r.width >= frame.width * 0.08 && r.height >= frame.height * 0.035; };
  let parts: Element[] = [target];
  for (let guard = 0; guard < 60 && parts.length < 9; guard++) {
    const next = parts.map((el) => ({ el, kids: [...el.children].filter(big), area: el.getBoundingClientRect().width * el.getBoundingClientRect().height }))
      .filter((p) => p.kids.length > 0 && p.kids.length + parts.length <= 12).sort((a, b) => b.area - a.area)[0];
    if (!next || (next.area < frame.width * frame.height * 0.12 && parts.length > 2)) break;
    parts = parts.flatMap((p) => (p === next.el ? next.kids : [p]));
  }
  const kindOf = (el: Element) => (el.matches("nav,[role=navigation]") ? "nav" : el.matches("header") ? "topbar" : el.matches("[role=tablist]") || el.querySelector(":scope > [role=tab]") ? "tabs"
    : el.matches("ul,ol,table") || el.querySelector(":scope > ul, :scope > ol, :scope > table") ? "list" : el.matches("form") ? "form" : el.matches("canvas,svg,img") ? "stage" : "cards");
  const names = new Map<string, number>();
  return parts.map((el, i) => {
    const r = el.getBoundingClientRect();
    const heading = el.matches("h1,h2,h3,h4") ? el : el.querySelector("h1,h2,h3,h4,.mock-px,strong,b");
    const base = (el.getAttribute("aria-label") || heading?.textContent || (kindOf(el) === "tabs" ? "Tabs" : kindOf(el) === "nav" ? "Navigation" : `Part ${i + 1}`)).replace(/\s+/g, " ").trim().slice(0, 40) || `Part ${i + 1}`;
    const n = (names.get(base) ?? 0) + 1;
    names.set(base, n);
    const x = ((r.left - frame.left) / frame.width) * SNAPSHOT_WIDTH, y = ((r.top - frame.top) / frame.height) * SNAPSHOT_HEIGHT;
    return { id: `p${i + 1}`, title: n > 1 ? `${base} ${n}` : base, kind: kindOf(el), x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)), w: Math.round((r.width / frame.width) * SNAPSHOT_WIDTH), h: Math.round((r.height / frame.height) * SNAPSHOT_HEIGHT) };
  }).filter((r) => r.w > 0 && r.h > 0 && r.x < SNAPSHOT_WIDTH && r.y < SNAPSHOT_HEIGHT);
}

export async function snapshotScreen(target: Element): Promise<Snapshot> {
  const box = target.getBoundingClientRect();
  const pics = pictureStore();
  const regions = regionsOf(target);
  let node = await copyTree(target, box.bottom, pics);
  if (!node) throw new Error("That screen was not showing, so there was nothing to copy.");
  const inline = [...(node as Element).querySelectorAll("[style]"), node].map((e) => e.getAttribute("style") ?? "").join("\n");
  let css = await inlineCssPictures(dropUnusedVars(collectCss(target), inline), pics);
  const root = node as HTMLElement;
  root.setAttribute("data-vs-screen", "");
  // Ancestors carry the colours and the look, so they come along empty.
  for (let p = target.parentElement; p; p = p.parentElement) { const shell = p.cloneNode(false) as Element; shell.setAttribute("data-vs-shell", ""); shell.appendChild(node); node = shell; }
  const doc = node;
  for (const el of [doc, ...doc.querySelectorAll("*")]) {
    for (const a of [...el.attributes]) {
      const svg = el.namespaceURI === "http://www.w3.org/2000/svg" && !a.name.startsWith("on") && !a.name.includes("href");
      const inUse = a.name !== "data-testid" && (a.name.startsWith("data-") || a.name.startsWith("aria-")) && css.includes(`[${a.name}`);
      if (!svg && !inUse && !KEEP_ATTRS.has(a.name) && !(a.name === "src" && a.value.startsWith("data:")) && a.name !== "value" && !a.name.startsWith("data-vs-")) el.removeAttribute(a.name);
      else if (a.name === "id" && !css.includes(`#${a.value}`)) el.removeAttribute("id");
      else if (a.name === "style" && /url\((?!["']?data:)/.test(a.value)) el.setAttribute("style", a.value.replace(/url\((?!["']?data:)[^)]*\)/g, "none"));
    }
  }
  // Every shell becomes the whole page, or a grid column or a contained parent would squeeze the screen inside it.
  css += `\n[data-vs-shell],[data-vs-screen]{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;margin:0!important;transform:none!important;zoom:1!important}`;
  css += `\n[data-vs-shell]{display:block!important;padding:0!important;border:0!important;background:${backdrop(target)}!important}[data-vs-shell]::before,[data-vs-shell]::after{display:none!important}`;
  css += `\n*,*::before,*::after{animation:none!important;transition:none!important}`;
  const head = document.createElement("head");
  const style = document.createElement("style");
  style.textContent = css.replace(/<\/style/gi, "<\\/style");
  head.append(style);
  doc.insertBefore(head, doc.firstChild);
  const html = `<!doctype html>\n${doc.outerHTML}`;
  if (new Blob([html]).size > MAX_SNAPSHOT_BYTES) throw new Error("That screen is too big to copy right now. Close some open details on it and try again.");
  return { html, regions, viewport: { width: SNAPSHOT_WIDTH, height: SNAPSHOT_HEIGHT } };
}
