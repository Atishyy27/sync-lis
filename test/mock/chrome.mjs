// A fake `chrome` for running the real extension/sw.js and extension/joinlink.js
// under Node (vm). Records what the extension does; no browser involved.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const EXT = path.join(import.meta.dirname, "..", "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");

const listener = () => {
  const list = [];
  return { list, addListener: (f) => list.push(f) };
};

export function makeChrome({ tabs = {}, name = "tester" } = {}) {
  const calls = { executeScript: [], tabsUpdate: [], created: [], platformInfo: 0 };
  // sessionRead: a promise that holds back the answer to storage.session.get
  // onInject: called when the agent is injected, to stand in for a fresh page
  const flags = { failInject: false, sessionRead: null, onInject: null, voiceJoin: null };
  const ev = { onMessage: listener(), onConnect: listener(), onUpdated: listener(), onRemoved: listener(), onInstalled: listener() };
  let queryResult = [];
  // chrome.storage.session: like the real one it outlives the worker
  const session = {};
  const copy = (v) => JSON.parse(JSON.stringify(v));
  const closed = new Set();   // tab ids that no longer exist
  // The offscreen document as the worker sees it: joining opens the mic, and so
  // does answering an offer. voiceJoin: a promise that holds back the opening.
  const voice = { open: false, sent: [] };
  const toOffscreen = async (m) => {
    if (m.target !== "voice") return null;
    voice.sent.push(copy(m));
    if (m.type === "leave") voice.open = false;
    if (m.type === "signal" && m.data?.sdp?.type === "offer") voice.open = true;
    if (m.type !== "join") return null;
    if (flags.voiceJoin) await flags.voiceJoin;
    voice.open = true;
    return { ok: true };
  };
  const chrome = {
    runtime: {
      setUninstallURL() {},
      getURL: (p) => `chrome-extension://test/${p}`,
      getPlatformInfo: () => { calls.platformInfo++; return Promise.resolve({}); },
      sendMessage: toOffscreen,
      onMessage: ev.onMessage, onConnect: ev.onConnect, onInstalled: ev.onInstalled,
    },
    tabs: {
      onUpdated: ev.onUpdated, onRemoved: ev.onRemoved,
      get: async (id) => {
        if (closed.has(id)) throw new Error(`No tab with id: ${id}.`);
        return tabs[id] || { id, url: "https://www.youtube.com/watch?v=abc" };
      },
      update: async (id, props) => { calls.tabsUpdate.push({ id, ...props }); },
      create: async (p) => { calls.created.push(p); },
      query: async () => queryResult,
    },
    scripting: {
      executeScript: async (a) => {
        if (flags.failInject) throw new Error("cannot script this tab");
        calls.executeScript.push(a);
        if (flags.onInject) flags.onInject(a);
      },
    },
    storage: {
      local: { get: async (d) => ({ ...d, name }), set: async () => {} },
      session: {
        // the snapshot is taken when asked and handed over late, the worst case
        get: async () => { const snap = copy(session); if (flags.sessionRead) await flags.sessionRead; return snap; },
        set: async (items) => { Object.assign(session, copy(items)); },
        remove: async (key) => { delete session[key]; },
      },
    },
    offscreen: { hasDocument: async () => true, createDocument: async () => {} },
  };

  const send = (msg, sender = {}) => new Promise((resolve) => {
    let answered = false, wait = false;
    const respond = (v) => { answered = true; resolve(v); };
    for (const l of ev.onMessage.list) { if (l(msg, sender, respond) === true) wait = true; }
    if (!wait && !answered) resolve(undefined);
  });

  // an agent (content.js) attaching to the service worker
  const connectAgent = (tabId) => {
    const port = {
      name: "sync-lis", sender: { tab: { id: tabId } }, got: [],
      postMessage(m) { this.got.push(m); },
      onMessage: { addListener(f) { port.handle = f; } },
      onDisconnect: { addListener(f) { port.disconnect = f; } },
    };
    for (const l of ev.onConnect.list) l(port);
    return port;
  };

  return {
    chrome, calls, flags, send, connectAgent, session, voice,
    dropListeners: () => { for (const e of Object.values(ev)) e.list.length = 0; },
    closeTab: (tabId) => { closed.add(tabId); for (const l of ev.onRemoved.list) l(tabId); },
    setQuery: (r) => { queryResult = r; },
    fireUpdated: (tabId, url) => Promise.all(ev.onUpdated.list.map((l) => l(tabId, { status: "complete" }, { id: tabId, url }))),
    fireInstalled: (reason) => Promise.all(ev.onInstalled.list.map((l) => l({ reason }))),
  };
}

// Run extension/sw.js in a context with this fake chrome. `scale` shrinks every
// timer so a 30 s retry wait takes a fraction of a second. `WebSocketImpl`
// defaults to Node's own WebSocket client, pointed at the mock relay.
// `kill` is Chrome stopping the worker: timers, sockets and listeners go, none
// of its code runs again, and only what is in chrome.storage is left. Call
// loadSw again with the same fake for the worker that starts next. `advance`
// moves the worker's Date.now on without waiting; timers do not notice.
export function loadSw({ fake, WebSocketImpl = globalThis.WebSocket, scale = 1 } = {}) {
  const timers = [], sockets = [];
  const kept = (list, x) => { list.push(x); return x; };
  let ahead = 0;
  const sandbox = {
    Date: class extends Date { static now() { return Date.now() + ahead; } },
    chrome: fake.chrome, URL, console,
    WebSocket: function (url) { return kept(sockets, new WebSocketImpl(url)); },
    setTimeout: (fn, ms, ...a) => kept(timers, setTimeout(fn, Math.max(1, (ms || 0) / scale), ...a)),
    setInterval: (fn, ms, ...a) => kept(timers, setInterval(fn, Math.max(1, (ms || 0) / scale), ...a)),
    clearTimeout, clearInterval,
  };
  vm.createContext(sandbox);
  vm.runInContext(read("sw.js"), sandbox, { filename: "sw.js" });
  const kill = () => {
    for (const t of timers) clearTimeout(t);
    for (const ws of sockets) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try { ws.close(); } catch {}
    }
    fake.dropListeners();
  };
  return { ctx: sandbox, sessions: () => vm.runInContext("sessions", sandbox), kill, advance: (ms) => { ahead += ms; } };
}

// Run extension/joinlink.js as the content script on a page.
export function runJoinlink({ href, meta = null, sent = [] }) {
  const els = { need: { style: {} }, have: { style: {} } };
  const sandbox = {
    chrome: { runtime: { sendMessage: (m) => { sent.push(m); } } },
    location: { href },
    document: {
      readyState: "complete",
      getElementById: (id) => els[id] || null,
      querySelector: (sel) => (sel === 'meta[name="sync-lis-room"]' && meta ? { content: meta } : null),
      addEventListener() {},
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(read("joinlink.js"), sandbox, { filename: "joinlink.js" });
  return { sent, els };
}
