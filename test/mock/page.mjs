// A page for running the real extension/ui.js and extension/content.js under
// Node (vm): just enough DOM for the panel to mount, no browser and no layout.
// innerHTML is not parsed. An element that was given some answers
// querySelector with a stand-in, the same one every time.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const EXT = path.join(import.meta.dirname, "..", "..", "extension");

class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.id = "";
    this.className = "";
    this.style = {};
    this.dataset = {};
    this.parent = null;
    this.shadowRoot = null;
    this.children = [];
    this.text = "";
    this.html = "";
    this.standIns = new Map();
  }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v) { this.children = []; this.text = String(v); }
  get innerHTML() { return this.html; }
  set innerHTML(v) { this.children = []; this.text = ""; this.standIns.clear(); this.html = String(v); }
  get firstChild() { return this.children[0] || null; }
  get classList() {
    const read = () => new Set(this.className.split(/\s+/).filter(Boolean));
    const write = (set) => { this.className = [...set].join(" "); };
    return {
      contains: (c) => read().has(c),
      add: (c) => write(read().add(c)),
      remove: (c) => { const set = read(); set.delete(c); write(set); },
      toggle: (c, on = !read().has(c)) => { const set = read(); if (on) set.add(c); else set.delete(c); write(set); return on; },
    };
  }
  appendChild(kid) { kid.parent = this; this.children.push(kid); return kid; }
  append(...kids) {
    for (const k of kids) {
      if (k instanceof El) { this.appendChild(k); continue; }
      const t = new El("#text");
      t.text = String(k);
      this.appendChild(t);
    }
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  attachShadow() { this.shadowRoot = new El("#shadow"); return this.shadowRoot; }
  // every element below this one, shadow trees included
  all() {
    const below = [...this.children, ...(this.shadowRoot ? [this.shadowRoot] : [])];
    return below.flatMap((c) => [c, ...c.all()]);
  }
  querySelector(sel) {
    const real = sel.startsWith("#") && this.all().find((e) => e.id === sel.slice(1));
    if (real || !this.html) return real || null;
    if (!this.standIns.has(sel)) this.standIns.set(sel, new El("div"));
    return this.standIns.get(sel);
  }
  querySelectorAll() { return []; }
  setAttribute() {}
  addEventListener() {}
  focus() {}
}

// Loads the agent into a page and attaches it. `deliver` is the service worker
// posting a message to it, `find` looks an element up by id anywhere.
export function runAgent({ href = "https://example.com/watch" } = {}) {
  const url = new URL(href);
  const html = new El("html");
  const sent = [];
  const port = {
    onMessage: { addListener(f) { port.deliver = f; } },
    onDisconnect: { addListener() {} },
    postMessage: (m) => { sent.push(m); },
  };
  const sandbox = {
    location: { href, hostname: url.hostname, pathname: url.pathname, search: url.search, host: url.host, origin: url.origin },
    document: {
      title: "", hidden: false, activeElement: null, documentElement: html,
      createElement: (tag) => new El(tag),
      querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
    },
    chrome: { runtime: { connect: () => port, onMessage: { addListener() {} } } },
    setTimeout: () => 0, setInterval: () => 0, clearTimeout() {}, clearInterval() {},
    addEventListener() {}, requestAnimationFrame() {},
    URL, URLSearchParams, console,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const f of ["ui.js", "content.js"]) {
    vm.runInContext(fs.readFileSync(path.join(EXT, f), "utf8"), sandbox, { filename: f });
  }
  return {
    sent,
    deliver: (m) => port.deliver(m),
    find: (id) => html.all().find((e) => e.id === id) || null,
    findClass: (c) => html.all().find((e) => e.classList.contains(c)) || null,
  };
}
