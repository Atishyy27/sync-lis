// sync-lis service worker — session manager.
// Holds one WebSocket per synced tab (page CSP can't touch it here), injects
// the agent, follows the room's content by navigating the tab, and re-injects
// after every navigation.

// Removing the extension opens a one-tap "why?" page on the relay (worker/src/bye.js).
// Logged as a reason code only. Same host as RELAY in popup.js.
chrome.runtime.setUninstallURL("https://sync-lis-relay.sync-lis-relay.workers.dev/bye");

const sessions = new Map(); // tabId -> session
// A tab can be told to join by two paths (the room-link content script and
// tabs.onUpdated). startSession only lands in `sessions` once the server
// answers, so without a synchronous claim both paths would open a socket and
// the room would show the same person twice.
const joining = new Set();

// A page attaches its port once and keeps it for as long as it is open, through
// every room the tab is in: leaving one and starting another does not reload
// the page. So ports belong to the tab, and all its sessions share the one set.
const tabPorts = new Map(); // tabId -> Set(port)
function portsOf(tabId) {
  if (!tabPorts.has(tabId)) tabPorts.set(tabId, new Set());
  return tabPorts.get(tabId);
}

// ---------- surviving a stopped worker ----------
//
// `sessions` dies with this worker, and Chrome may stop or lose the worker at
// any time. chrome.storage.session outlives it, so what a rejoin needs is kept
// there, one key per tab so two tabs never overwrite each other's record. It is
// in memory only: Chrome clears it when the browser restarts and when the
// extension is reloaded or updated, so those still end the room.
const SAVED = "room:";

function remember(tabId, s) {
  chrome.storage.session.set({
    [SAVED + tabId]: { code: s.code, server: s.server, name: s.name, agentKey: s.agentKey },
  }).catch(() => {});
}

// The only way a session ends for good: dropped here and in storage together,
// or the next worker would bring back a room the person has left. The mic
// closes with it, so whatever ends a room has to come through here.
function forget(tabId) {
  if (voiceTabId === tabId) stopVoice(tabId);
  sessions.delete(tabId);
  chrome.storage.session.remove(SAVED + tabId).catch(() => {});
}

// The event that wakes a worker is delivered before the saved rooms have been
// read. Answering it then would tell a live panel its room is over, so whatever
// touches `sessions` waits for this first. Once restored, it runs at once.
let restored = false;
const restoring = restoreSessions();
const whenRestored = (fn) => (restored ? fn() : restoring.then(fn));

async function restoreSessions() {
  try {
    const saved = await chrome.storage.session.get(null);
    voiceTabId = saved.voice ?? null;
    for (const [key, r] of Object.entries(saved)) {
      if (!key.startsWith(SAVED)) continue;
      const tabId = Number(key.slice(SAVED.length));
      try { await chrome.tabs.get(tabId); } catch { forget(tabId); continue; }
      const s = newSession(tabId, r.server, r.name);
      s.code = r.code;
      s.agentKey = r.agentKey;
      sessions.set(tabId, s);
      rejoinLater(tabId, s, r.server, r.name);
    }
    if (voiceTabId !== null && !sessions.has(voiceTabId)) stopVoice(voiceTabId);
  } catch {
    stopVoice(voiceTabId);   // no telling whose mic may be open: close it
  }
  restored = true;
}

async function joinTabOnce(tabId, origin, code) {
  if (!restored) await restoring;
  if (joining.has(tabId)) return;
  const open = sessions.get(tabId);
  if (open) {
    if (open.code === code) return;      // already here
    // opening a different room link moves you into that room, rather than
    // silently doing nothing until you remember to press Leave
    forget(tabId);
    open.retries = 99;
    try { open.ws.close(); } catch {}
  }
  joining.add(tabId);
  try {
    const { name } = await chrome.storage.local.get({ name: "" });
    await startSession(tabId, origin, name || "friend", {
      type: "syncJoin", code, name: name || "friend",
    });
  } finally {
    joining.delete(tabId);
  }
}

// A room link opened BEFORE the extension was installed has no joinlink.js:
// Chrome only injects manifest content scripts into pages loaded after
// install. Inject it into those already-open tabs so the guest joins without
// a manual reload. joinTabOnce ignores a repeat for the same room.
chrome.runtime.onInstalled.addListener(async () => {
  try {
    const tabs = await chrome.tabs.query({ url: ["*://*/r/*"] });
    for (const t of tabs) {
      if (!/^https?:\/\/[^/]+\/r\/[A-Za-z0-9]{5}\/?$/.test(t.url || "")) continue;
      chrome.scripting.executeScript({ target: { tabId: t.id }, files: ["joinlink.js"] }).catch(() => {});
    }
  } catch {}
});

const NETFLIX_RE = /^https?:\/\/([^/]*\.)?netflix\.com\//;
const ROOM_LINK_RE = /^(https?:\/\/[^/]+)\/r\/([A-Z0-9]{5})\/?$/i;
// Only the default relay's URLs are trusted from the address bar alone: any site
// can have a /r/<5 characters> page (reddit.com/r/funny). A self-hosted relay's
// invite page is recognised by joinlink.js from the page itself instead.
const DEFAULT_RELAY = "https://sync-lis-relay.sync-lis-relay.workers.dev";

const stateOf = (s) => ({
  type: "state", state: s.state, content: s.content, offset: s.offset,
  room: {
    code: s.code, server: s.server, meId: s.meId, members: s.members,
    hostId: s.hostId, locked: s.locked, countdownAt: s.countdownAt,
    lastAction: s.lastAction, queue: s.queue || [],
  },
});

const pushToPorts = (s) => relayToPorts(s, stateOf(s));

function relayToPorts(s, msg) {
  for (const port of s.ports) {
    try { port.postMessage(msg); } catch {}
  }
}

// Everything a page needs to show a room it has not shown yet. The state goes
// first: it is what mounts the panel, and the conversation needs one to go in.
function greet(port, s) {
  try {
    if (s.state) port.postMessage(stateOf(s));
    if (s.history && s.history.length) port.postMessage({ type: "history", items: s.history });
    if (s.reconnecting) port.postMessage(RECONNECTING);
  } catch {}
}

// Why a room ended, when it was not the person's own doing. Leaving needs no
// explanation, so it sends none and the panel just goes.
const WHY = {
  gone: "This room has ended: the server no longer has it open.",
  lost: "You are out of the room: the connection was lost and did not come back.",
  page: "You are out of the room: sync-lis cannot run on this page.",
};

function endPorts(s, why) {
  for (const port of s.ports) {
    try { port.postMessage({ type: "ended", text: why || null }); } catch {}
  }
}

async function injectAgent(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ["ui.js", "content.js"] });
  const tab = await chrome.tabs.get(tabId);
  if (tab.url && NETFLIX_RE.test(tab.url)) {
    // Netflix ignores currentTime writes; its own player API lives in MAIN world
    await chrome.scripting.executeScript({ target: { tabId }, files: ["netflix-page.js"], world: "MAIN" });
  }
}

// The room's content changed (or we just joined): put this tab on it.
// A navigation can quietly fail to take — most often when it races the load of
// the page the user just opened — so an in-flight attempt expires and is
// retried rather than being trusted forever. One that did take is not: a tab
// that has moved off the page it was on but is not where the room is was sent
// on by the site, to its login page say, and pulling it back every few seconds
// would leave nobody able to log in.
const NAV_RETRY_MS = 5000;

// When someone here puts something new on, states the relay sent before it heard
// are still on their way, and following one would throw the tab back to the old
// video. So the tab holds its claim until the relay repeats it, or for this
// long if the relay never does.
const CLAIM_MS = 3000;

const sameUrl = (a, b) => {
  try {
    const x = new URL(a), y = new URL(b);
    return x.origin === y.origin && x.pathname === y.pathname && x.search === y.search;
  } catch { return false; }
};

async function followContent(tabId, s) {
  const c = s.content;
  // s.nav is the last attempt, and says nothing about any other content
  if (s.nav && (!c || s.nav.url !== c.url)) s.nav = null;
  if (!c || !c.url) return;
  // already watching it. A pasted link has no key until a player names it, and
  // a tab with nothing on has none either: two blanks are not a match.
  if (c.key && c.key === s.agentKey) return;
  const claimed = () => s.claim && Date.now() - s.claim.at < CLAIM_MS;
  if (claimed()) return;
  // Rejoining a room you never really left should not reload your tab. The
  // agent has not reported yet at this point, so the URL is what we have.
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
    if (tab.url && sameUrl(tab.url, c.url)) return;
  } catch {}
  if (s.content !== c || claimed()) return;   // newer news came meanwhile
  if (s.nav) {
    if (Date.now() - s.nav.at < NAV_RETRY_MS) return;
    if (tab && tab.url !== s.nav.from) return;
  }
  // a page still loading is the one a lost race would leave the tab on
  s.nav = { url: c.url, from: tab && (tab.pendingUrl || tab.url), at: Date.now(), left: new Set(s.ports) };
  try {
    await chrome.tabs.update(tabId, { url: c.url });
  } catch {
    s.nav = null;
  }
}

// After a dropped connection, wait and rejoin the same room, backing off, for
// about two minutes in all. The first wait is short because most blips are; the
// later ones cover a wifi switch or a laptop waking up. It stops at once when
// the relay says the room is gone, the person leaves, or the tab closes.
const REJOIN_WAITS_MS = [1500, 3000, 5000, 8000, 12000, 20000, 30000, 30000];
const CONNECT_TIMEOUT_MS = 10000;

const RECONNECTING = { type: "note", text: "Connection lost, reconnecting..." };

function rejoinLater(tabId, s, server, name) {
  s.reconnecting = true;   // a panel that attaches from here on is told too
  relayToPorts(s, RECONNECTING);
  let attempt = 0;
  const left = () => sessions.get(tabId) !== s || s.retries >= 99;
  // The 20 s ping is gone with the socket, and a pending timer does not count
  // as activity: Chrome stops an idle service worker after 30 s, taking this
  // session with it. Calling an extension API resets that timer.
  const keepAwake = setInterval(() => { try { chrome.runtime.getPlatformInfo(); } catch {} }, 20000);
  const stop = () => clearInterval(keepAwake);
  const tryOnce = async () => {
    if (left()) return stop();
    // s.name, not the name this began with: it can be changed in the panel
    const again = await startSession(tabId, server, s.name, { type: "syncJoin", code: s.code, name: s.name }, () => !left());
    const s2 = sessions.get(tabId);
    if (!again.error && s2 && s2 !== s) {
      stop();
      // The relay sees a new person who has not arrived on the content yet, and
      // the agent only reports a change, so say it here or everyone keeps
      // reading "waiting for you".
      const c = s2.content;
      if (c && c.key && c.key === s2.agentKey && s2.ws.readyState === 1) {
        s2.ws.send(JSON.stringify({ type: "syncContent", key: c.key, url: c.url, title: c.title, kind: c.kind, time: 0 }));
      }
      relayToPorts(s2, { type: "note", text: "Back in the room" });
      pushToPorts(s2);
      return;
    }
    // the join worked but the agent could not be injected: startSession dropped
    // the new session, so nothing else would tell the panel
    if (again.noAgent) { stop(); endPorts(s, WHY.page); return; }
    // Left, or in another room by now. Whoever did that has told the panel, and
    // these are the tab's ports: "ended" here would close the new room's panel.
    if (left()) return stop();
    if (again.gone || attempt >= REJOIN_WAITS_MS.length) {
      stop();
      forget(tabId);
      endPorts(s, again.gone ? WHY.gone : WHY.lost);
      return;
    }
    setTimeout(tryOnce, REJOIN_WAITS_MS[attempt++]);
  };
  setTimeout(tryOnce, REJOIN_WAITS_MS[attempt++]);
}

function newSession(tabId, server, name) {
  return {
    code: null, server, name, ws: { readyState: 3, close() {} },   // no socket yet
    state: null, content: null, offset: 0, members: [],
    ports: portsOf(tabId), agentKey: null, nav: null, claim: null, retries: 0, beat: null,
  };
}

// `stillWanted`, when given, is asked just before the session is registered: a
// rejoin that finishes after the person left must not bring the room back.
function startSession(tabId, server, name, joinMsg, stillWanted) {
  return new Promise((resolve) => {
    const s = newSession(tabId, server, name);
    const ws = new WebSocket(server.replace(/^http/, "ws"));
    s.ws = ws;
    let settled = false;
    // a relay that accepts the connection and never answers would otherwise
    // hold the join (and every retry behind it) for as long as the browser waits
    const timer = setTimeout(() => {
      done({ error: `Couldn't reach ${server}.` });
      try { ws.close(); } catch {}
    }, CONNECT_TIMEOUT_MS);
    const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };

    ws.onmessage = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "pong") {
        // round-trip halved: the same estimate the join handshake makes, but
        // refreshed, so a long session cannot drift on a stale offset
        const rtt = Date.now() - msg.t;
        s.offset = msg.now + rtt / 2 - Date.now();
        return;
      }
      if (msg.type === "syncJoined") {
        clearTimeout(timer);   // connected; injecting the agent may take its own time
        if (stillWanted && !stillWanted()) {
          ws.close();
          return done({ error: "left" });
        }
        s.code = msg.code;
        s.offset = msg.now - Date.now();
        s.content = msg.content || null;
        s.state = msg.state || null;
        s.meId = msg.meId;
        s.history = msg.history || [];
        // never let two sessions share a tab; the older one loses its socket
        const prev = sessions.get(tabId);
        if (prev && prev !== s) {
          // same room again: the page still has on what it had on, so
          // followContent must not reload it over a longer URL (&t=, &list=)
          if (prev.code === s.code) { s.agentKey = prev.agentKey; s.nav = prev.nav; }
          else if (voiceTabId === tabId) stopVoice(tabId);   // that was for the other room
          prev.retries = 99;
          try { prev.ws.close(); } catch {}
        }
        sessions.set(tabId, s);
        remember(tabId, s);
        // a page that was here before this room will not attach again, so it is
        // told now; one that is back in the same room already shows it
        const here = prev && prev.code === s.code ? [] : [...s.ports];
        // An MV3 service worker is killed after 30s of inactivity, and killing
        // it takes this WebSocket -- and the whole session -- with it. Sending
        // over the socket resets that idle timer (Chrome 116+), so a quiet
        // room (paused video, nobody talking) is exactly the case that would
        // otherwise die on its own. The server already answers {type:"ping"}
        // with a live timestamp, so the same beat doubles as a clock-offset
        // refresh instead of trusting the one taken at join.
        clearInterval(s.beat);
        s.beat = setInterval(() => {
          if (s.ws.readyState !== 1) return;
          try { s.ws.send(JSON.stringify({ type: "ping", t: Date.now() })); } catch {}
        }, 20000);
        try {
          await injectAgent(tabId);
        } catch {
          ws.close();
          // the person may have left, or moved on to another room, meanwhile
          const ours = sessions.get(tabId) === s;
          if (ours) forget(tabId);
          return done({ error: "This tab can't play together. Open YouTube, Spotify or Netflix here first.", noAgent: ours });
        }
        if (sessions.get(tabId) === s) for (const port of here) greet(port, s);
        if (s.content) followContent(tabId, s);
        done({ code: s.code });
      } else if (msg.type === "syncState") {
        // Two people can turn voice on within the same broadcast window: each
        // one's "call everyone already talking" snapshot is taken before the
        // other's flag has arrived, so neither calls the other and voice
        // silently connects to nobody. Whenever this tab is already talking
        // and the room shows someone ELSE newly on voice, dial them too.
        if (voiceTabId === tabId) {
          const before = new Set((s.members || []).filter((m) => m.voice).map((m) => m.id));
          const nowIds = new Set();
          for (const m of msg.members || []) {
            if (m.id === s.meId) continue;
            if (m.voice) {
              nowIds.add(m.id);
              if (!before.has(m.id)) toVoice({ type: "call", peerId: m.id });
            }
          }
          // the mirror of the call fix above: someone turning voice off (or
          // leaving the room) never told the other side to hang up, so a
          // dead connection sat there reading "connected" until WebRTC's own
          // much slower ICE timeout eventually noticed.
          for (const id of before) {
            if (!nowIds.has(id)) toVoice({ type: "peerLeft", peerId: id });
          }
        }
        s.state = msg.state;
        s.content = msg.content;
        if (s.claim && s.content && s.content.key === s.claim.key) s.claim = null;   // heard: from here on the room leads
        s.offset = msg.now - Date.now();
        s.members = msg.members;
        s.hostId = msg.hostId;
        s.locked = msg.locked;
        s.countdownAt = msg.countdownAt;
        s.lastAction = msg.lastAction;
        // this was silently dropped before — the jam queue never reached the
        // panel, even though the server tracked it correctly the whole time
        s.queue = msg.queue || [];
        followContent(tabId, s);
        pushToPorts(s);
      } else if (msg.type === "syncSignal") {
        // an offer opens the mic to answer it, so with voice off here nobody
        // else's call may get through
        if (voiceTabId === tabId) toVoice({ type: "signal", from: msg.from, data: msg.data });
      } else if (msg.type === "syncNarrate") {
        s.history.push(msg);
        relayToPorts(s, { type: "narrate", text: msg.text });
      } else if (msg.type === "syncSaid") {
        s.history.push(msg);
        relayToPorts(s, { type: "note", text: msg.text });
      } else if (msg.type === "syncSting") {
        relayToPorts(s, { type: "sting", kind: msg.kind, from: msg.from });
      } else if (msg.type === "syncBig") {
        relayToPorts(s, { type: "big", emoji: msg.emoji, from: msg.from });
      } else if (msg.type === "syncSecret") {
        relayToPorts(s, { type: "secret", text: msg.text, from: msg.from });
      } else if (msg.type === "syncTyping") {
        if (msg.fromId !== s.meId) relayToPorts(s, { type: "typing", from: msg.from });
      } else if (msg.type === "syncChat") {
        s.history.push(msg);
        relayToPorts(s, { type: "chat", from: msg.from, text: msg.text, videoTime: msg.videoTime });
      } else if (msg.type === "syncReact") {
        // your own reaction floats on your screen too; it used to be filtered
        // out back when the page drew it locally on click
        relayToPorts(s, { type: "react", emoji: msg.emoji, from: msg.from });
      } else if (msg.type === "syncNote") {
        relayToPorts(s, { type: "note", text: msg.text });
      } else if (msg.type === "syncError") {
        // "gone" tells a retry that the room itself no longer exists
        done({ error: msg.text, gone: true });
        ws.close();
      }
    };
    ws.onerror = () => done({ error: `Couldn't reach ${server}.` });
    ws.onclose = () => {
      clearInterval(s.beat);
      s.beat = null;
      if (sessions.get(tabId) !== s) return;
      // a network blip is not the end of the session: keep trying to rejoin the same code
      if (s.code && s.retries < 99) { rejoinLater(tabId, s, server, name); return; }
      forget(tabId);
      endPorts(s);
    };
    ws.onopen = () => ws.send(JSON.stringify(joinMsg));
  });
}

// ---------- voice ----------
// The offscreen document owns the microphone and the peer connections; this
// worker only introduces people to each other and carries the handshake.

// The tab that is talking. In storage as well: the offscreen document, with the
// open mic in it, outlives this worker, and the next one has to know whose it is.
let voiceTabId = null;
function setVoiceTab(tabId) {
  voiceTabId = tabId;
  const saved = chrome.storage.session;
  (tabId === null ? saved.remove("voice") : saved.set({ voice: tabId })).catch(() => {});
}

async function ensureVoiceDoc() {
  const has = await chrome.offscreen.hasDocument();
  if (!has) {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["USER_MEDIA", "WEB_RTC"],
      justification: "Carries voice chat between people watching together.",
    });
  }
}

function toVoice(msg) {
  return chrome.runtime.sendMessage({ target: "voice", ...msg }).catch(() => null);
}

async function startVoice(tabId) {
  const s = sessions.get(tabId);
  if (!s) return { error: "not in a room" };
  await ensureVoiceDoc();
  // everyone already talking; we are the newcomer, so we place the calls
  const peers = (s.members || []).filter((m) => m.voice && m.id !== s.meId).map((m) => m.id);
  const res = await toVoice({ type: "join", peers });
  if (res && res.error) {
    if (res.error === "NotAllowedError" || res.error === "NotFoundError") {
      chrome.tabs.create({ url: chrome.runtime.getURL("mic.html") });
      return { error: "mic" };
    }
    return { error: res.error };
  }
  // They may have left, or gone to another room, while the mic was opening. It
  // is open now, and nothing that ends a room will come by again to close it.
  const now = sessions.get(tabId);
  if (!now || now.code !== s.code) {
    if (voiceTabId === null) toVoice({ type: "leave" });
    return { error: "not in a room" };
  }
  setVoiceTab(tabId);
  if (now.ws.readyState === 1) now.ws.send(JSON.stringify({ type: "syncVoice", on: true }));
  // voice takes two: say so rather than looking like it silently failed
  if (!peers.length) {
    relayToPorts(s, { type: "note", text: "Voice is on for you. You'll hear them once they turn theirs on too." });
  }
  return { ok: true };
}

function stopVoice(tabId) {
  const s = sessions.get(tabId);
  if (s && s.ws.readyState === 1) s.ws.send(JSON.stringify({ type: "syncVoice", on: false }));
  setVoiceTab(null);
  toVoice({ type: "leave" });
}

// the voice engine asking us to pass a handshake message along
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.target !== "sw-voice") return;
  const s = voiceTabId != null ? sessions.get(voiceTabId) : null;
  if (!s || s.ws.readyState !== 1) return;
  if (msg.type === "signal") {
    s.ws.send(JSON.stringify({ type: "syncSignal", to: msg.to, data: msg.data }));
  }
  // speech detection lives in the offscreen document (that is where the peer
  // audio is), but the thing to turn down is the page's player, so the verdict
  // has to travel to the content script.
  if (msg.type === "speaking") relayToPorts(s, { type: "duck", on: !!msg.on });
});

// ---------- popup API ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target !== "sync") return;

  // a room-link page asking to be joined (see joinlink.js)
  if (msg.type === "linkJoin" && sender.tab) {
    joinTabOnce(sender.tab.id, msg.origin, msg.code);
    return;
  }

  if (msg.type === "status") {
    whenRestored(() => {
      const s = sessions.get(msg.tabId);
      sendResponse(s ? { code: s.code, members: s.members, server: s.server, content: s.content } : null);
    });
    return true;
  }
  if (msg.type === "create") {
    whenRestored(() => startSession(msg.tabId, msg.server, msg.name, { type: "syncCreate", name: msg.name, avatar: msg.avatar })).then(sendResponse);
    return true;
  }
  if (msg.type === "join") {
    whenRestored(() => startSession(msg.tabId, msg.server, msg.name, { type: "syncJoin", code: msg.code, name: msg.name, avatar: msg.avatar })).then(sendResponse);
    return true;
  }
  if (msg.type === "leave") {
    whenRestored(() => {
      const s = sessions.get(msg.tabId);
      forget(msg.tabId);
      if (s) { s.retries = 99; s.ws.close(); endPorts(s); }
      sendResponse(true);
    });
    return true;
  }
});

// ---------- agent connection ----------
//
// One port per tab. There used to be a second, separate port for a Chrome
// side-panel UI; the panel now lives on the page itself (injected alongside
// the video-driving agent), so it is the same "sync-lis" connection — nothing
// distinguishes UI from agent any more, because they are the same script.

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "sync-lis" || !port.sender.tab) return;
  const tabId = port.sender.tab.id;
  whenRestored(() => {
    portsOf(tabId).add(port);   // in a room or not: the next one finds it here
    const s = sessions.get(tabId);
    // A fresh connection — first join, or a reconnect after navigating between
    // synced pages — gets the conversation replayed, not an empty box.
    if (s) return greet(port, s);
    try { port.postMessage({ type: "ended" }); } catch {}
  });

  const RELAY = {
    hold: (m) => ({ type: "syncHold", holding: m.holding }),
    away: (m) => ({ type: "syncAway", away: m.away }),
    typing: () => ({ type: "syncTyping" }),
    identity: (m) => ({ type: "syncIdentity", name: m.name, avatar: m.avatar }),
    sting: (m) => ({ type: "syncSting", kind: m.kind }),
    big: (m) => ({ type: "syncBig", emoji: m.emoji }),
    secret: (m) => ({ type: "syncSecret", text: m.text }),
    queueAdd: (m) => ({ type: "syncQueueAdd", url: m.url, key: m.key, title: m.title, kind: m.kind }),
    queueRemove: (m) => ({ type: "syncQueueRemove", id: m.id }),
    queueNext: () => ({ type: "syncQueueNext" }),
    ended: (m) => ({ type: "syncEnded", key: m.key }),
    pos: (m) => ({ type: "syncPos", time: m.time }),
    chat: (m) => ({ type: "syncChat", text: m.text }),
    react: (m) => ({ type: "syncReact", emoji: m.emoji }),
    ready: (m) => ({ type: "syncReady", ready: m.ready }),
    hostLock: (m) => ({ type: "syncHostLock", locked: m.locked }),
  };

  // both listeners are added now, not after the restore: a port drops what
  // arrives while nobody is listening, and a Leave must not get lost
  port.onMessage.addListener((m) => whenRestored(() => {
    // Resolve the CURRENT session every time. A reconnect swaps in a new
    // session object, and a handler closed over the old one would keep
    // checking a dead socket — the agent would still receive state while
    // every command it sent vanished.
    const s = sessions.get(tabId);
    if (!s) return;
    // leaving has to work while the socket is down, or a person who is
    // reconnecting could not get out of the room
    if (m.type === "leave") {
      forget(tabId);
      s.retries = 99;
      try { s.ws.close(); } catch {}
      endPorts(s);
      return;
    }
    // the name someone picked in the room has to come back with them
    if (m.type === "identity" && m.name) {
      s.name = String(m.name);
      remember(tabId, s);
    }
    // The page this tab is being taken off can still report what it had on, and
    // passing that along would pull the whole room back to it. It is known by
    // its port: the address it reports is often not the one the tab shows
    // (&list=, or a Spotify playlist), and the next page has a port of its own.
    if (m.type === "content" && s.nav && s.nav.left.has(port)
        && Date.now() - s.nav.at < NAV_RETRY_MS) return;
    // what the page has on is worth knowing with the socket down too: the
    // rejoin must not claim to be on something the tab has moved off
    if (m.type === "content" && s.agentKey !== m.key) {
      s.agentKey = m.key;
      remember(tabId, s);
    }
    if (s.ws.readyState !== 1) return;
    if (RELAY[m.type]) {
      s.ws.send(JSON.stringify(RELAY[m.type](m)));
    } else if (m.type === "cmd") {
      s.ws.send(JSON.stringify({ type: "syncCmd", action: m.action, time: m.time, key: m.key, rate: m.rate }));
    } else if (m.type === "voice") {
      (m.on ? startVoice(tabId) : Promise.resolve(stopVoice(tabId)))
        .then((r) => relayToPorts(s, { type: "voiceState", on: !!(r && r.ok), error: r && r.error }));
    } else if (m.type === "mute") {
      toVoice({ type: "mute", muted: m.muted });
    } else if (m.type === "content") {
      if (!s.content || s.content.key !== m.key) s.claim = { key: m.key, at: Date.now() };
      // tell the room what we're on (server ignores it if unchanged)
      s.ws.send(JSON.stringify({
        type: "syncContent", key: m.key, url: m.url, title: m.title, kind: m.kind, time: m.time,
      }));
    }
  }));
  port.onDisconnect.addListener(() => whenRestored(() => {
    portsOf(tabId).delete(port);
  }));
});

// ---------- navigation: re-inject, and auto-join room links ----------

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== "complete" || !tab.url) return;

  // clicking a room link joins that room in that tab — the link carries the relay
  const m = ROOM_LINK_RE.exec(tab.url);
  if (m && m[1] === DEFAULT_RELAY) {
    await joinTabOnce(tabId, m[1], m[2].toUpperCase());
    return;
  }

  // an existing session's tab navigated: the agent went with the old page
  if (!restored) await restoring;
  const s = sessions.get(tabId);
  if (!s) return;
  try {
    await injectAgent(tabId);
  } catch {
    // some pages can't be scripted; session stays alive for the next navigation
  }
});

chrome.tabs.onRemoved.addListener((tabId) => whenRestored(() => {
  tabPorts.delete(tabId);
  const s = sessions.get(tabId);
  if (!s) return;
  forget(tabId);
  s.retries = 99;
  try { s.ws.close(); } catch {}
}));
