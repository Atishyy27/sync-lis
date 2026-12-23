// The real extension/content.js driving a pretend player, under Node (vm), with
// a clock the test moves by hand. No browser and no panel: the panel's calls
// are only recorded.
//
// The room is played by a small stand-in that does what the relay does with a
// command or a new video, 50 ms later, so that a test can say "nobody else is
// here" and look at where the room ends up. The relay's own rules are tested
// against the real worker code elsewhere.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const EXT = process.env.EXT_DIR || path.join(import.meta.dirname, "..", "..", "extension");
const LAG = 50;

function makeClock() {
  const timers = new Set();
  const clock = { now: 1_700_000_000_000 };
  const add = (fn, ms, every) => { const t = { fn, every, at: clock.now + Math.max(1, ms || 0) }; timers.add(t); return t; };
  clock.setTimeout = (fn, ms) => add(fn, ms, 0);
  clock.setInterval = (fn, ms) => add(fn, ms, ms);
  clock.clear = (t) => { timers.delete(t); };
  clock.wait = async (ms) => {
    const end = clock.now + ms;
    for (;;) {
      let next = null;
      for (const t of timers) if (t.at <= end && (!next || t.at < next.at)) next = t;
      if (!next) break;
      clock.now = next.at;
      if (next.every) next.at += next.every; else timers.delete(next);
      next.fn();
      // let promises (a refused play) land before the next timer
      await new Promise((r) => setImmediate(r));
    }
    clock.now = end;
  };
  return clock;
}

// Enough of an HTMLMediaElement: it runs on the clock and fires its events a
// moment later, as a browser does. `moves` holds every position it was put at.
class Media {
  constructor(clock, { time = 0, playing = false, mayStart = true } = {}) {
    Object.assign(this, { clock, tagName: "VIDEO", duration: 3600, readyState: 4, seeking: false, volume: 1 });
    this.base = time;
    this.from = clock.now;
    this.paused = !playing;
    this.speed = 1;
    this.mayStart = mayStart;   // false: the browser wants a click first
    this.moves = [];
    this.heard = {};
  }
  getBoundingClientRect() { return { width: 640, height: 360 }; }
  addEventListener(type, fn) { (this.heard[type] ||= new Set()).add(fn); }
  removeEventListener(type, fn) { this.heard[type]?.delete(fn); }
  fire(type, ms = 1) { this.clock.setTimeout(() => { for (const fn of [...(this.heard[type] || [])]) fn(); }, ms); }
  settle() { this.base = this.currentTime; this.from = this.clock.now; }
  get currentTime() { return this.paused ? this.base : this.base + ((this.clock.now - this.from) / 1000) * this.speed; }
  set currentTime(t) {
    this.moves.push(t);
    this.base = t;
    this.from = this.clock.now;
    this.fire("seeking");
    this.fire("seeked", this.seekMs || 40);
  }
  get playbackRate() { return this.speed; }
  set playbackRate(r) {
    if (r === this.speed) return;
    this.settle();
    this.speed = r;
    this.fire("ratechange");
  }
  play() {
    if (!this.mayStart) return Promise.reject(Object.assign(new Error("play() needs a user gesture"), { name: "NotAllowedError" }));
    if (this.paused) { this.settle(); this.paused = false; this.fire("play"); this.fire("playing"); }
    return Promise.resolve();
  }
  pause() { if (!this.paused) { this.settle(); this.paused = true; this.fire("pause"); } }
}

export const ME = { id: 1, name: "me", arrived: true };
export const THEM = { id: 2, name: "them", arrived: true };

// `player` is what the page's own player starts with; null for a page whose
// player is drawn by `select(selector)`, as Spotify's is.
export function openPage({ href = "https://example.com/watch", player = {}, select = () => null, touched = true } = {}) {
  const clock = makeClock();
  const media = player && new Media(clock, player);
  const page = { clock, media, ad: false, touched, sent: [], posted: [], shown: [], wait: clock.wait };

  // ---- the room ----
  const room = {
    state: { paused: true, time: 0, at: clock.now, rate: 1 }, content: null,
    members: [ME], meId: ME.id,
    time: () => room.state.time + (room.state.paused ? 0 : ((clock.now - room.state.at) / 1000) * room.state.rate),
    set(patch) { Object.assign(room, patch); room.push(); },
    transport(paused, time) { room.state = { ...room.state, paused, time, at: clock.now }; room.push(); },
    push() {
      deliver(JSON.parse(JSON.stringify({
        type: "state", state: room.state, content: room.content, offset: 0,
        room: { code: "ABCDE", meId: room.meId, hostId: 1, members: room.members, queue: [] },
      })));
    },
  };
  page.room = room;
  page.cmds = (from = 0) => page.sent.slice(from).filter((m) => m.type === "cmd");
  let deliver = () => {};
  const receive = (m) => {
    if (m.type === "content" && (!room.content || room.content.key !== m.key)) {
      room.content = { key: m.key, url: m.url, title: m.title, kind: m.kind };
      room.transport(true, 0);
    } else if (m.type === "cmd" && (!room.content || m.key === room.content.key)) {
      if (m.action === "rate" && !(m.rate > 0)) return;
      const paused = m.action === "play" ? false : m.action === "pause" ? true : room.state.paused;
      room.state = { paused, time: m.time, at: clock.now, rate: m.action === "rate" ? m.rate : room.state.rate };
      room.push();
    } else if (m.type === "pos") {
      room.push();
    }
  };
  const port = {
    onMessage: { addListener: (f) => { deliver = f; } },
    onDisconnect: { addListener() {} },
    postMessage: (m) => { page.sent.push(m); clock.setTimeout(() => receive(m), LAG); },
  };

  // ---- the page ----
  const location = {};
  page.goto = (to) => {
    const u = new URL(to);
    Object.assign(location, { href: to, hostname: u.hostname, pathname: u.pathname, search: u.search, host: u.host, origin: u.origin });
  };
  page.goto(href);
  const onDocument = {};
  page.click = () => { page.touched = true; if (media) media.mayStart = true; for (const f of onDocument.click || []) f({}); };

  const ui = { root: { dataset: {} }, panel: null };
  const recorder = new Proxy(ui, {
    get: (t, k) => (k in t ? t[k] : (...args) => { page.shown.push([k, ...args]); }),
  });
  page.last = (what) => page.shown.filter(([k]) => k === what).at(-1);

  const sandbox = {
    location, console, URL, URLSearchParams,
    document: {
      title: "a page", hidden: false, documentElement: {},
      querySelector: (sel) => {
        if (media && sel.includes("html5-main-video")) return media;
        if (sel.includes("#movie_player")) return { classList: { contains: (c) => c === "ad-showing" && page.ad } };
        return select(sel);
      },
      querySelectorAll: (sel) => (media && sel.includes("video") ? [media] : []),
      addEventListener: (type, fn) => { (onDocument[type] ||= []).push(fn); },
    },
    navigator: { userActivation: { get hasBeenActive() { return page.touched; } } },
    chrome: { runtime: { connect: () => port } },
    Date: class extends Date { static now() { return clock.now; } },
    setTimeout: clock.setTimeout, setInterval: clock.setInterval, clearTimeout: clock.clear, clearInterval: clock.clear,
    addEventListener() {}, postMessage: (m) => { page.posted.push(m); },
    __syncLisUI: recorder,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(EXT, "content.js"), "utf8"), sandbox, { filename: "content.js" });
  page.adapter = sandbox.__syncLisAdapterProbe;
  return page;
}

// Spotify's web player as the page shows it: no media element, a player bar
// (`song`, null while it has not loaded) and the page's own play button, which
// puts the page's track in the bar.
export function openSpotify({ track, song, playing = false, touched = true }) {
  const bar = { song, playing, base: 0, from: 0 };
  let page = null;
  const time = () => bar.base + (bar.playing ? (page.clock.now - bar.from) / 1000 : 0);
  const put = (patch, at = time()) => { Object.assign(bar, { base: at, from: page.clock.now }, patch); };
  const el = (textContent, attrs = {}, click) => ({ textContent, getAttribute: (a) => attrs[a] ?? null, click });
  const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s) % 60).padStart(2, "0")}`;
  bar.press = () => { if (bar.song && page.touched) put({ playing: !bar.playing }); };
  bar.put = put;
  bar.time = time;
  page = openPage({
    href: `https://open.spotify.com/track/${track}`, player: null, touched,
    select(sel) {
      if (sel.includes("action-bar-row")) return el("", {}, () => {
        page.clock.setTimeout(() => { if (page.touched) put({ song: track, playing: true }, 0); }, 1000);   // it has to load
      });
      if (sel.includes("control-button-playpause")) return el("", { "aria-label": bar.playing ? "Pause" : "Play" }, bar.press);
      if (sel.includes("playback-position")) return el(clock(time()));
      if (sel.includes("playback-duration")) return el("10:00");
      if (sel.includes("now-playing") && sel.includes("/track/") && bar.song) return el(`song ${bar.song}`, { href: `/track/${bar.song}` });
      return null;
    },
  });
  bar.from = page.clock.now;
  page.adapter.seek = (t) => put({}, t);
  page.bar = bar;
  return page;
}
