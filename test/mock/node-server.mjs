// The real server.js with its outside world replaced: no port, no certificate,
// no files, no yt-dlp, and a clock the test moves by hand. The file exports
// nothing and boots when loaded, so it is compiled with these stand-ins passed
// in under the names it already uses.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const ROOT = path.join(import.meta.dirname, "..", "..");
const realRequire = createRequire(import.meta.url);

function fakeClock(start) {
  const timers = new Set();
  const clock = { now: start };
  const add = (fn, ms, every) => {
    const t = {
      fn, ms, every, at: clock.now + ms, ref: true,
      unref() { this.ref = false; return this; },
      hasRef() { return this.ref; },
    };
    timers.add(t);
    return t;
  };
  const clear = (t) => { timers.delete(t); };
  clock.globals = {
    Date: class extends Date { static now() { return clock.now; } },
    setTimeout: (fn, ms) => add(fn, ms, false),
    setInterval: (fn, ms) => add(fn, ms, true),
    clearTimeout: clear, clearInterval: clear,
  };
  clock.tick = (ms) => {
    const end = clock.now + ms;
    for (;;) {
      let next = null;
      for (const t of timers) if (t.at <= end && (!next || t.at < next.at)) next = t;
      if (!next) break;
      clock.now = next.at;
      if (next.every) next.at += next.ms; else timers.delete(next);
      next.fn();
    }
    clock.now = end;
  };
  clock.pending = (ms) => [...timers].filter((t) => t.ms === ms);
  return clock;
}

class FakeWs extends EventEmitter {
  constructor() { super(); this.readyState = 1; this.sent = []; }
  send(s) { this.sent.push(JSON.parse(s)); }
  ping() {}
  terminate() { this.drop(); }
  close() { this.drop(); }
  drop() { if (this.readyState === 3) return; this.readyState = 3; this.emit("close"); }
}

export async function loadServer() {
  const clock = fakeClock(1_700_000_000_000);
  let handler = null, wss = null;
  const standIns = {
    https: { createServer: (opts, h) => { handler = h; return { on() {}, listen() {} }; } },
    fs: { existsSync: () => true, readFileSync: () => "", readdirSync: () => [], unlink() {}, mkdirSync() {}, writeFileSync() {} },
    ws: { WebSocketServer: class extends EventEmitter { constructor() { super(); this.clients = new Set(); wss = this; } } },
    selfsigned: {}, qrcode: {},
    "./jukebox": { MEDIA_DIR: "media" },
  };
  const given = {
    ...clock.globals,
    require: (name) => standIns[name] || realRequire(name),
    __dirname: ROOT,
    process: { env: {}, on() {} },   // its uncaughtException handler must not land in the test process
    console: { log() {}, error() {} },
  };
  const src = fs.readFileSync(path.join(ROOT, "server.js"), "utf8").replace(/^\uFEFF/, "");
  vm.compileFunction(src, Object.keys(given), { filename: "server.js" })(...Object.values(given));
  await new Promise((r) => setImmediate(r));   // boot reads the certificate, then creates the server

  return {
    clock,
    client() {
      const ws = new FakeWs();
      wss.emit("connection", ws);
      return {
        say: (m) => ws.emit("message", JSON.stringify(m)),
        drop: () => ws.drop(),
        last: (type) => ws.sent.filter((m) => m.type === type).at(-1),
      };
    },
    page(url) {
      let body = "";
      handler({ url, method: "GET", headers: {} }, { writeHead() {}, end(b) { body = String(b); } });
      return body;
    },
  };
}
