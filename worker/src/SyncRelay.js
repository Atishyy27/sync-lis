// Durable Object port of server.js's watch-together relay (the `sync*`
// message types only — server.js:598-1075 at the time of this port). mehfil's
// own jukebox stays on server.js; it shells out to yt-dlp/ffmpeg, which a
// Workers sandbox can't do. This can move because it never touched the
// filesystem: it was always just state-authoritative message routing.
//
// Room state lives in this.ctx.storage, not plain instance fields — fields
// don't survive Durable Object hibernation (the object being unloaded from
// memory while its WebSockets stay open, Cloudflare's own cost-saving
// mechanism for idle connections), only ctx.storage does. Per-connection
// identity (which member a given live socket belongs to) is carried on the
// socket itself via serializeAttachment/deserializeAttachment for the same
// reason: the JS-side Map linking "this ws" to "this member" is exactly the
// kind of thing a hibernation cycle discards.
//
// In practice this project's rooms are small and actively watched — a
// content.js tab reports its position every 2s while a room is open, so a
// mid-session hibernation is unlikely — but the storage-backed design means
// correctness doesn't depend on that being true.
//
// Those position reports are the one thing NOT written. Where the room is comes
// from sr.state (a time, when it was set, and a speed), written whenever it
// changes; the reports only place people on the panel and are resent within 2 s.
// Writing them cost 5,400 of the free plan's 100,000 daily row writes per hour
// that two people watched.

import { DurableObject } from "cloudflare:workers";

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const ARRIVAL_GRACE_MS = 20000;
// How long after one player reports the end of an item the others may still be
// reporting that same end. They are in sync, so it is a second or two.
const LATE_END_MS = 30000;
// The extension sends a ping every 20 s from every tab that is in a room, so a
// connection this quiet has missed two and is dead, whatever the network says.
const STALE_MS = 50 * 1000;

// Ceilings, set by judgement far above what a group of friends does, so one
// broken or hostile client cannot spend the relay for everyone else. Whoever
// meets one is told which.
const MAX_MESSAGE = 32 * 1024;           // characters; the largest honest message is a voice handshake, a few KB
const MAX_JOIN_TRIES = 5;                // wrong codes per connection; the extension opens a new one per try
const MAX_MEMBERS = 50;                  // people in one room
const MAX_ROOMS_PER_ADDRESS = 30;        // rooms opened from one address...
const ROOMS_WINDOW_MS = 10 * 60 * 1000;  // ...in this long. A hostel or an office shares one address
// Messages a second: 25, or 100 for voice handshakes, which come in bursts (about
// ten for each person already talking) and go to one person instead of the room.
const BUDGET = 100;
const costOf = (msg) => (msg && msg.type === "syncSignal" ? 1 : 4);

// What counts as one address. An IPv6 home has a whole /64 to itself.
function addressKey(ip) {
  if (!ip || !ip.includes(":")) return ip || "unknown";
  const [head, tail] = ip.split("::");
  const groups = head ? head.split(":") : [];
  const rest = tail ? tail.split(":") : [];
  while (tail !== undefined && groups.length + rest.length < 8) groups.push("0");
  return [...groups, ...rest].slice(0, 4).join(":");
}
// How long a room nobody is in is kept before it is deleted. A host alone in a
// room is the normal state while a friend installs the extension, and a wifi
// blip empties the room for a moment: deleting it at once turned both into
// "That room isn't live right now". Cleared by the alarm() handler below.
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000;

// A pasted link, named as well as we can without fetching anything. The real
// title arrives later, from whoever's player actually lands on it.
function labelFor(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "").replace(/\.com$|\.be$/, "");
    const id = new URLSearchParams(u.search).get("v")
      || u.pathname.split("/").filter(Boolean).pop()
      || "";
    return `${host}${id ? ` · ${id.slice(0, 22)}` : ""}`;
  } catch {
    return url.slice(0, 40);
  }
}

// "Lock controls": what plays, and what plays next, is the host's to decide.
// Guests still report arriving, buffering and being ready; those are answers to
// what the host put on, not changes to it.
const lockedFor = (sr, m) => sr.locked && m.id !== sr.hostId;

function transportTime(sr) {
  const s = sr.state;
  // `at` lies ahead during the ready countdown: the clock has not started yet
  return s.paused ? s.time : s.time + (Math.max(0, Date.now() - s.at) / 1000) * (s.rate || 1);
}

// A member holds the room if their player is buffering, or if the room has
// moved to something new and they have not landed on it yet. Waiting for
// someone to land on the new track is right, but it cannot be unbounded: a
// tab that never reports arriving would freeze the room forever otherwise.
function isHolding(m, sr) {
  if (m.holding) return true;
  if (!sr.content) return false;
  if (sr.content.key && m.arrivedKey === sr.content.key) return false;
  return Date.now() - (sr.contentAt || 0) < ARRIVAL_GRACE_MS;
}

function holdingNames(sr) {
  return Object.values(sr.membersMeta).filter((m) => isHolding(m, sr)).map((m) => m.name);
}

// The same item played twice in a row: every player reports the end of the first
// play, a moment apart, and the key cannot tell those reports from the end of
// the second. So each player's first report soon after counts as the end that
// was already dealt with; a second one from the same player is a new end.
function lateEnding(sr, m) {
  const e = sr.ended;
  return !!e && !!sr.content && e.key === sr.content.key
    && Date.now() - e.at < LATE_END_MS && !e.by.includes(m.id);
}

// "Wait for me": while anyone holds, the room pauses, and it resumes by
// itself once everyone is ready again.
function applyHolds(sr) {
  const holding = Object.values(sr.membersMeta).some((m) => isHolding(m, sr));
  if (holding && !sr.state.paused) {
    sr.state = { paused: true, time: transportTime(sr), at: Date.now(), rate: sr.state.rate || 1 };
    sr.heldPlaying = true;
    sr.lastAction = { name: holdingNames(sr)[0] || "someone", action: "buffering", at: Date.now() };
  } else if (!holding && sr.heldPlaying) {
    sr.heldPlaying = false;
    // Someone may have pressed play while the room was held. The clock is running
    // then, and starting it again from where it last stood would throw everyone back.
    if (!sr.state.paused) return;
    sr.state = { paused: false, time: sr.state.time, at: Date.now(), rate: sr.state.rate || 1 };
    sr.lastAction = { name: "everyone", action: "back in sync", at: Date.now() };
  }
}


// Structured, queryable operational logging. JSON on one line so the
// dashboard indexes the fields and they can be filtered on.
//
// Counts only: never a room code (whoever has one can walk in), title, URL,
// name, address or chat message. extension/PRIVACY.md lists what is logged, so a
// new field here means a new line there. Everything here answers "is the relay
// healthy and is anyone using it", which needs no personal data at all.
// wrangler.jsonc turns off Cloudflare's own line per request, which would hold
// the visitor's IP address and the room link.
const STORE_URL = "https://chromewebstore.google.com/detail/hcpjipoofgpnenpfjddkkodbobehonlb";

const ev = (evt, fields = {}) => {
  try { console.log(JSON.stringify({ evt, at: Date.now(), ...fields })); } catch {}
};

export class SyncRelay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.cache = new Map();       // code -> sr, lazily loaded from storage
    this.graceTimers = new Map(); // code -> Timeout (arrival grace)
    this.coalesce = new Map();    // code -> Timeout (position-ping broadcast coalescing)
    // Addresses are only ever here, in memory: never stored, logged or sent on.
    this.addresses = new WeakMap(); // ws -> address, until that connection is in a room
    this.opened = new Map();        // address -> { since, rooms }, cleared by the alarm too
    // No setWebSocketAutoResponse here: the app-level {type:"ping",t} the
    // client sends is answered with a LIVE Date.now() for clock-offset
    // calculation (see webSocketMessage below) — auto-response only replies
    // with a fixed, pre-registered string, so it can't serve a timestamp
    // computed at reply time and doesn't fit this message.
    //
    // Dead connections: Cloudflare reports a close it sees, but a laptop that
    // went to sleep or changed wifi closes nothing, and its docs tell apps that
    // show who is online to use heartbeats with a deadline. The heartbeat is
    // the ping the extension already sends; dropGhosts() is the deadline.
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/stats") return this.statsResponse();
    if (url.pathname.startsWith("/r/")) return this.roomLinkResponse(url.pathname.slice(3));
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    this.addresses.set(server, addressKey(request.headers.get("CF-Connecting-IP")));
    return new Response(null, { status: 101, webSocket: client });
  }

  forgetOldAddresses() {
    const now = Date.now();
    for (const [a, o] of this.opened) if (now - o.since >= ROOMS_WINDOW_MS) this.opened.delete(a);
  }

  // Counts a new room against the address asking for it; false when it has had
  // its share. The count is lost when the relay sleeps, which needs ten quiet
  // seconds from everyone, so it slows abuse down and is not a hard wall.
  mayOpenRoom(ws) {
    this.forgetOldAddresses();
    const address = this.addresses.get(ws) || "unknown";
    const o = this.opened.get(address) || { since: Date.now(), rooms: 0 };
    if (o.rooms >= MAX_ROOMS_PER_ADDRESS) return false;
    o.rooms++;
    this.opened.set(address, o);
    return true;
  }

  // Live counts, not stored ones: derived straight from currently-open
  // sockets (this.ctx.getWebSockets()) rather than room storage, so a room
  // that's technically persisted but has nobody connected right now doesn't
  // inflate the numbers.
  statsResponse() {
    const rooms = new Set();
    let users = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || !a.roomCode) continue;
      users++;
      rooms.add(a.roomCode);
    }
    return new Response(JSON.stringify({ activeUsers: users, activeRooms: rooms.size, at: Date.now() }), {
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    });
  }

  // The page someone lands on when they click a share link. Ported from
  // server.js's serveRoomLink: without it the relay speaks WebSocket only and
  // every room link 404s, which is the one thing that kept the extension
  // pointed at the Node server instead of here.
  async roomLinkResponse(rawCode) {
    const code = rawCode.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 5);
    const sr = await this.getRoom(code);
    // presence comes from live sockets, not stored membersMeta, so a room
    // nobody is currently connected to doesn't claim to have people in it
    const inside = sr ? this.socketsInRoom(code).length : 0;
    const esc = (t) => String(t).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    // Who invited them and what kind of room it is, so the page answers "what is
    // this?" before asking for an install. Watching or listening comes from the
    // room's current content; Spotify and Netflix need the visitor's own login.
    const host = sr && sr.hostId && sr.membersMeta[sr.hostId] ? sr.membersMeta[sr.hostId].name : "";
    let site = "";
    try { site = sr && sr.content && sr.content.url ? new URL(sr.content.url).hostname.replace(/^www\./, "") : ""; } catch {}
    const listening = /spotify\.com|soundcloud\.com|music\.youtube\.com/.test(site);
    const ownLogin = /spotify\.com/.test(site) ? "Spotify" : /netflix\.com/.test(site) ? "Netflix" : "";
    const verb = listening ? "listen" : "watch";

    // Everyone who lands here without the extension is someone a friend
    // personally invited: the highest-intent visitor this product will ever
    // get. Sending them away with "install it and come back" wastes that, so
    // the install button is the page's primary action and the code is kept
    // visible for them to paste after installing. joinlink.js strips this the
    // moment it runs, so anyone who DOES have it never sees an install nag.
    const body = `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="sync-lis-room" content="${esc(code)}">
<title>sync-lis room ${esc(code)}</title>
<style>
  body{background:#141210;color:#ece7df;font-family:"Segoe UI",system-ui,sans-serif;
       min-height:100vh;display:flex;align-items:center;justify-content:center;margin:0}
  .c{max-width:400px;padding:24px;text-align:center}
  h1{font-size:34px;font-weight:750;letter-spacing:-1px;margin:0}
  h1::after{content:".";color:#ffb454}
  .code{font-size:40px;font-weight:750;letter-spacing:8px;color:#ffb454;margin:18px 0 6px}
  p{color:#9a9184;line-height:1.55;margin:10px 0}
  .now{color:#ece7df}
  .cta{display:inline-block;margin:18px 0 8px;padding:11px 20px;border-radius:9px;
       background:#ffb454;color:#161310;font-weight:650;text-decoration:none;font-size:15px}
  .cta:hover{filter:brightness(1.06)}
  .fine{font-size:12.5px;color:#8f8679}
  .steps{text-align:left;color:#c9c1b5;line-height:1.7;margin:16px auto;padding-left:22px;max-width:320px}
  .join{background:none;border:1px solid #4a4339;color:#ece7df;border-radius:9px;padding:9px 16px;font-size:14px;cursor:pointer}
  .join:hover{border-color:#ffb454}
  #have{display:none}
</style></head><body><div class="c">
<h1>sync-lis</h1>
${sr
  ? `<p class="now">${host ? `${esc(host)} invited you to ${verb} together` : `You're invited to ${verb} together`}, at the same second.</p>
     ${sr.content ? `<p>${listening ? "Listening to" : "Playing"}: ${esc(sr.content.title || site || "")}</p>` : ""}
     <div class="code">${esc(code)}</div>
     <p>${inside ? `Room is live &middot; ${inside} inside` : sr.emptyAt ? "Room is open, nobody inside right now" : "Room is live"}.</p>`
  : `<div class="code">${esc(code)}</div>
     <p class="now">That room isn't live right now.</p>
     <p>Ask whoever sent it for a fresh link.</p>`}
<div id="need">
  <ol class="steps">
    <li>Add sync-lis to Chrome (free, desktop Chrome, Brave or Edge)</li>
    <li>Come back to this tab and press Join</li>
    <li>You land in the same room, at the same second</li>
  </ol>
  <a class="cta" href="${STORE_URL}" target="_blank" rel="noopener">Add sync-lis to Chrome</a>
  <p><button class="join" type="button" onclick="location.reload()">Installed? Join now</button></p>
  ${ownLogin ? `<p class="fine">You need your own ${ownLogin} login; each of you plays it in your own browser.</p>` : ""}
  <p class="fine">Watch YouTube or Netflix, or listen to Spotify, together. The room shares what is on, the time in it and your chat, never your video or screen.</p>
</div>
<div id="have">
  <p>Joining you now. If nothing happens, open sync-lis and enter the code above.</p>
</div>
</div></body></html>`;
    return new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  // ---------- room storage ----------

  async getRoom(code) {
    if (this.cache.has(code)) return this.cache.get(code);
    const sr = await this.ctx.storage.get(`room:${code}`);
    if (sr) this.cache.set(code, sr);
    return sr || null;
  }

  async saveRoom(sr) {
    this.cache.set(sr.code, sr);
    await this.ctx.storage.put(`room:${sr.code}`, sr);
  }

  async deleteRoom(code) {
    this.cache.delete(code);
    clearTimeout(this.graceTimers.get(code));
    clearTimeout(this.coalesce.get(code));
    this.graceTimers.delete(code);
    this.coalesce.delete(code);
    await this.ctx.storage.delete(`room:${code}`);
  }

  // Nobody is in the room: keep it for EMPTY_ROOM_TTL_MS so a rejoin or a late
  // invitee still finds it. Playback is frozen where it was (a "playing" state
  // would otherwise keep counting), and nobody is host until someone returns.
  async holdEmptyRoom(sr) {
    clearTimeout(this.graceTimers.get(sr.code));
    clearTimeout(this.coalesce.get(sr.code));
    this.graceTimers.delete(sr.code);
    this.coalesce.delete(sr.code);
    const now = Date.now();
    sr.state = { paused: true, time: transportTime(sr), at: now, rate: sr.state.rate || 1 };
    sr.heldPlaying = false;
    sr.hostId = null;
    sr.locked = false;
    sr.countdownAt = null;
    sr.emptyAt = now;
    await this.saveRoom(sr);
    ev("room_held");
    // one alarm serves every held room; only move it earlier, never later
    const due = now + EMPTY_ROOM_TTL_MS;
    const cur = await this.ctx.storage.getAlarm();
    if (cur == null || cur > due) await this.ctx.storage.setAlarm(due);
  }

  // Someone is out of the room, whether they closed the tab or went silent.
  async memberGone(sr, me, wsCode, clean) {
    delete sr.membersMeta[me.id];
    const left = Object.values(sr.membersMeta);
    // wasClean separates "closed the tab" from "the connection died", which is
    // the difference between normal churn and a bug worth chasing
    ev("member_left", { wsCode, clean, remaining: left.length });
    if (!left.length) return this.holdEmptyRoom(sr);
    // host left: pass it on, and never leave the room stuck locked. If the host
    // reconnected before the old connection was given up, they are in here under
    // the same name with a later id, and the role is still theirs.
    if (sr.hostId === me.id) {
      sr.hostId = (left.find((m) => m.name === me.name && m.id > me.id) || left[0]).id;
      sr.locked = false;
    }
    sr.lastAction = { name: me.name, action: "left", at: Date.now() };
    await this.said(sr, `${me.name} left`);
    applyHolds(sr); // their hold leaves with them
    await this.syncBroadcast(sr);
  }

  // Take out members whose connection is gone or has been silent too long. Runs
  // when someone joins, when anyone in the room pings, and from the alarm.
  // `joining` is a member being added right now, whose socket is not tagged yet.
  async dropGhosts(sr, joining = null) {
    const now = Date.now();
    const live = new Set([joining]);
    for (const ws of this.socketsInRoom(sr.code)) {
      const att = ws.deserializeAttachment();
      if (att.seen && now - att.seen > STALE_MS) {
        // untag it first, so its close is not handled as a second departure. If
        // someone is there after all, their extension sees the close and rejoins.
        ws.serializeAttachment(null);
        try { ws.close(4000, "no sign of life"); } catch {}
        continue;
      }
      // tagged by a version of this relay that did not note the time
      if (!att.seen) ws.serializeAttachment({ ...att, seen: now });
      live.add(att.memberId);
    }
    for (const m of Object.values(sr.membersMeta)) {
      if (!live.has(m.id)) await this.memberGone(sr, m, 0, false);
    }
  }

  // Looks at every room at least once per EMPTY_ROOM_TTL_MS while there are any:
  // puts a room whose last connection vanished silently on hold, deletes held
  // rooms whose time is up, and re-arms. Without it a room could be kept forever.
  async alarm() {
    const now = Date.now();
    this.forgetOldAddresses();
    let next = this.opened.size ? now + ROOMS_WINDOW_MS : null;
    const rooms = await this.ctx.storage.list({ prefix: "room:" });
    for (const { code } of rooms.values()) {
      const sr = await this.getRoom(code);
      if (!sr) continue;
      if (!sr.emptyAt) await this.dropGhosts(sr);
      const due = (sr.emptyAt || now) + EMPTY_ROOM_TTL_MS;
      if (due <= now) {
        ev("room_expired");
        await this.deleteRoom(code);
      } else if (next == null || due < next) {
        next = due;
      }
    }
    if (next != null) await this.ctx.storage.setAlarm(next);
  }

  async makeCode() {
    let code;
    do {
      const bytes = crypto.getRandomValues(new Uint8Array(5));
      code = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
    } while (await this.getRoom(code));
    return code;
  }

  // ---------- broadcast ----------

  socketsInRoom(code) {
    return this.ctx.getWebSockets().filter((ws) => {
      const a = ws.deserializeAttachment();
      return a && a.roomCode === code;
    });
  }

  async syncSend(sr, msg) {
    // anything worth reading later is kept, so a panel reopened later still
    // shows the conversation instead of an empty box
    if (msg.type === "syncChat" || msg.type === "syncNarrate" || msg.type === "syncSaid") {
      sr.history.push(msg);
      if (sr.history.length > 80) sr.history.shift();
      await this.saveRoom(sr);
    }
    const s = JSON.stringify(msg);
    for (const ws of this.socketsInRoom(sr.code)) {
      try { ws.send(s); } catch {}
    }
  }

  async said(sr, text) {
    await this.syncSend(sr, { type: "syncSaid", text, at: Date.now() });
  }

  // `save` is false only where nothing worth keeping has changed.
  async syncBroadcast(sr, save = true) {
    clearTimeout(this.coalesce.get(sr.code));
    this.coalesce.delete(sr.code);
    if (save) await this.saveRoom(sr);
    const members = Object.values(sr.membersMeta).map((m) => ({
      id: m.id, name: m.name, avatar: m.avatar,
      holding: m.holding, ready: m.ready, pos: m.pos,
      away: m.away, voice: m.voice,
      arrived: !sr.content || m.arrivedKey === sr.content.key,
    }));
    await this.syncSend(sr, {
      type: "syncState", now: Date.now(), state: sr.state, content: sr.content,
      hostId: sr.hostId, locked: sr.locked, queue: sr.queue,
      lastAction: sr.lastAction, countdownAt: sr.countdownAt, members,
    });
  }

  // Say why nothing happened, and send the room's state straight back so that
  // person's player and tab return to it now instead of drifting.
  async refuseLocked(ws, sr) {
    try { ws.send(JSON.stringify({ type: "syncNote", text: "Controls are locked by the host." })); } catch {}
    return this.syncBroadcast(sr, false);
  }

  // position pings shouldn't cost a broadcast each; coalesce them
  syncBroadcastSoon(sr) {
    if (this.coalesce.has(sr.code)) return;
    this.coalesce.set(sr.code, setTimeout(() => { this.syncBroadcast(sr, false).catch(() => {}); }, 2000));
  }

  // the grace period expiring has to wake the room by itself
  armArrivalGrace(sr) {
    clearTimeout(this.graceTimers.get(sr.code));
    const code = sr.code;
    this.graceTimers.set(sr.code, setTimeout(async () => {
      const cur = await this.getRoom(code);
      if (!cur) return;
      const { state, heldPlaying } = cur;
      applyHolds(cur);
      await this.syncBroadcast(cur, cur.state !== state || cur.heldPlaying !== heldPlaying);
    }, ARRIVAL_GRACE_MS + 200));
  }

  // Move the room onto the next thing in the running order.
  async playNext(sr, byName) {
    const prev = sr.content;
    const next = sr.queue.shift();
    if (!next) {
      sr.content = null;
      sr.state = { paused: true, time: 0, at: Date.now(), rate: sr.state.rate || 1 };
      sr.heldPlaying = false;
      await this.said(sr, "that was the last one");
      return this.syncBroadcast(sr);
    }
    // The same item again: the tabs are on that page already, so no player will
    // report landing on it. Its name is known, and whoever had it on still has.
    const again = !!prev && !!prev.key && (next.key ? next.key === prev.key : next.url === prev.url);
    sr.content = again ? { ...prev, title: prev.title || next.title }
      : { key: next.key || null, url: next.url, title: next.title, kind: next.kind || "generic" };
    sr.contentAt = Date.now();
    this.armArrivalGrace(sr);
    if (!again) for (const m of Object.values(sr.membersMeta)) m.arrivedKey = null;
    sr.state = { paused: true, time: 0, at: Date.now(), rate: sr.state.rate || 1 };
    sr.heldPlaying = true;
    if (again) applyHolds(sr);   // everyone may be there already, and then it starts now
    await this.syncSend(sr, {
      type: "syncNarrate",
      text: `${sr.content.title} — ${next.byName}'s pick${byName ? `, skipped by ${byName}` : ""}`,
    });
    await this.syncBroadcast(sr);
  }

  // ---------- websocket lifecycle ----------

  async webSocketMessage(ws, raw) {
    const now = Date.now();
    const tooBig = (typeof raw === "string" ? raw.length : raw.byteLength) > MAX_MESSAGE;
    let msg = null;
    if (!tooBig) try { msg = JSON.parse(raw); } catch {}

    // What this connection is, kept on the socket so it survives hibernation:
    // roomCode and memberId once it has joined, when it last spoke, its budget.
    let att = { ...ws.deserializeAttachment(), seen: now };

    // token-bucket rate limit: a hot-looping client gets dropped messages, not a
    // broadcast storm amplified to the whole room. Computed from elapsed time
    // rather than server.js's per-connection setInterval, since a per-socket JS
    // interval wouldn't survive hibernation either.
    if (!(now - att.bucketAt < 1000)) { att.bucket = BUDGET; att.bucketAt = now; }
    const before = att.bucket;
    att.bucket -= costOf(msg);
    ws.serializeAttachment(att);
    // the panel shows a syncNote; before joining, the popup only shows a syncError
    const refuse = (text) => ws.send(JSON.stringify({ type: att.roomCode ? "syncNote" : "syncError", text }));
    if (att.bucket < 0) {
      if (before >= 0) refuse("You are sending too fast, so some of that did not go out.");   // once a second at most
      return;
    }
    if (tooBig) return refuse("That message is too big, so it did not go out.");
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", t: msg.t, now }));
      const sr = att.roomCode && await this.getRoom(att.roomCode);
      if (sr) await this.dropGhosts(sr);
      return;
    }

    if (msg.type === "syncCreate" || msg.type === "syncJoin") {
      if (att.roomCode) return; // this socket already joined a room
      let sr;
      if (msg.type === "syncCreate") {
        if (!this.mayOpenRoom(ws)) {
          ev("rooms_capped");
          return refuse("Too many new rooms from your network just now. Wait ten minutes and try again.");
        }
        sr = {
          code: await this.makeCode(),
          nextMemberId: 1,
          membersMeta: {},
          state: { paused: true, time: 0, at: Date.now(), rate: 1 },
          content: null,
          hostId: null,
          locked: false,
          history: [],
          queue: [],
          qid: 1,
          heldPlaying: false,
          lastAction: null,
          countdownAt: null,
          ended: null,       // the last end acted on: { key, at, by: [member ids] }
          contentAt: null,
        };
      } else {
        sr = await this.getRoom(String(msg.code || "").toUpperCase().trim());
        if (!sr) {
          ev("join_missed");
          att.tries = (att.tries || 0) + 1;
          ws.serializeAttachment(att);
          if (att.tries < MAX_JOIN_TRIES) return refuse("No session with that code.");
          refuse("Too many wrong codes. Check the code with your friend and try again.");
          return ws.close(4001, "too many wrong codes");
        }
        if (Object.keys(sr.membersMeta).length >= MAX_MEMBERS) await this.dropGhosts(sr);
        if (Object.keys(sr.membersMeta).length >= MAX_MEMBERS) {
          return refuse(`This room is full (${MAX_MEMBERS} people).`);
        }
      }
      delete sr.emptyAt;
      const memberId = sr.nextMemberId++;
      const me = {
        id: memberId,
        name: String(msg.name || "anon").slice(0, 24),
        avatar: String(msg.avatar || "").slice(0, 8),
        holding: false, ready: false, pos: 0, away: false, voice: false,
        arrivedKey: null,
      };
      sr.membersMeta[memberId] = me;
      if (!sr.hostId) sr.hostId = memberId;
      // before this socket is tagged, so the first thing it hears is its welcome
      await this.dropGhosts(sr, memberId);
      att = { ...att, roomCode: sr.code, memberId };
      ws.serializeAttachment(att);
      await this.saveRoom(sr);
      if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + EMPTY_ROOM_TTL_MS);
      ws.send(JSON.stringify({
        type: "syncJoined", code: sr.code, now: Date.now(),
        content: sr.content, state: sr.state, meId: memberId,
        history: sr.history,
      }));
      this.addresses.delete(ws);   // only a new room is counted against it
      ev(msg.type === "syncCreate" ? "room_created" : "room_joined", {
        members: Object.keys(sr.membersMeta).length,
      });
      sr.lastAction = { name: me.name, action: "joined", at: Date.now() };
      await this.said(sr, `${me.name} joined`);
      await this.syncBroadcast(sr);
      return;
    }

    if (!att.roomCode) return; // everything below requires an already-joined room

    const sr = await this.getRoom(att.roomCode);
    if (!sr) return;
    const me = sr.membersMeta[att.memberId];
    if (!me) return;

    switch (msg.type) {
      case "syncHold": {
        const holding = !!msg.holding;
        if (holding === me.holding) return;
        me.holding = holding;
        applyHolds(sr);
        return this.syncBroadcast(sr);
      }
      case "syncPos": {
        const t = Number(msg.time);
        if (isFinite(t)) me.pos = Math.round(t * 10) / 10;
        return this.syncBroadcastSoon(sr);
      }
      // who you are is changeable after joining: people arrive through a
      // link before anyone has asked their name
      case "syncIdentity": {
        const name = String(msg.name || "").slice(0, 24).trim();
        const avatar = String(msg.avatar || "").slice(0, 8);
        const was = me.name;
        if (name && name !== me.name) me.name = name;
        if (avatar !== undefined) me.avatar = avatar;
        if (name && was !== name && was !== "friend") await this.said(sr, `${was} is now ${name}`);
        return this.syncBroadcast(sr);
      }
      // party pieces: a sound everyone hears, a reaction the size of the
      // screen, and a message written now but revealed when you choose
      case "syncSting": {
        const kind = String(msg.kind || "").slice(0, 16);
        if (kind) return this.syncSend(sr, { type: "syncSting", kind, from: me.name });
        return;
      }
      case "syncBig": {
        const emoji = String(msg.emoji || "").slice(0, 8);
        if (emoji) return this.syncSend(sr, { type: "syncBig", emoji, from: me.name });
        return;
      }
      case "syncSecret": {
        const text = String(msg.text || "").slice(0, 200).trim();
        if (text) return this.syncSend(sr, { type: "syncSecret", text, from: me.name });
        return;
      }
      // ---- the jam: a shared running order ----
      case "syncQueueAdd": {
        if (lockedFor(sr, me)) return this.refuseLocked(ws, sr);
        const url = String(msg.url || "").trim().slice(0, 500);
        if (!/^https?:\/\//.test(url)) {
          return ws.send(JSON.stringify({ type: "syncNote", text: "that doesn't look like a link" }));
        }
        if (sr.queue.length >= 100) {
          return ws.send(JSON.stringify({ type: "syncNote", text: "the queue is full" }));
        }
        const entry = {
          id: sr.qid++,
          url,
          key: String(msg.key || "").slice(0, 200) || null,
          title: String(msg.title || "").slice(0, 120) || labelFor(url),
          kind: String(msg.kind || "generic").slice(0, 16),
          byId: me.id,
          byName: me.name,
        };
        sr.queue.push(entry);
        await this.said(sr, `${me.name} queued ${entry.title}`);
        // an empty room starts straight away rather than waiting to be told
        if (!sr.content) return this.playNext(sr);
        return this.syncBroadcast(sr);
      }
      case "syncQueueRemove": {
        if (lockedFor(sr, me)) return this.refuseLocked(ws, sr);
        const i = sr.queue.findIndex((q) => q.id === msg.id);
        if (i === -1) return;
        // your own picks are yours to pull; anyone can prune once it is theirs
        if (sr.queue[i].byId !== me.id && sr.hostId !== me.id) return;
        sr.queue.splice(i, 1);
        return this.syncBroadcast(sr);
      }
      case "syncQueueNext": {
        if (lockedFor(sr, me)) return this.refuseLocked(ws, sr);
        return this.playNext(sr, me.name);
      }
      // whoever's player reaches the end moves the room along
      case "syncEnded": {
        const key = String(msg.key || "");
        if (!sr.content || key !== sr.content.key) return;
        // no note: a player sends this by itself, nobody pressed anything
        if (lockedFor(sr, me)) return;
        if (lateEnding(sr, me)) { sr.ended.by.push(me.id); return; }
        sr.ended = { key, at: Date.now(), by: [me.id] };
        return this.playNext(sr);
      }
      case "syncAway": {
        const away = !!msg.away;
        if (away === me.away) return;
        me.away = away;
        return this.syncBroadcast(sr);
      }
      case "syncTyping": {
        return this.syncSend(sr, { type: "syncTyping", from: me.name, fromId: me.id });
      }
      // voice: this relay only ever carries the handshake, never the audio
      case "syncVoice": {
        me.voice = !!msg.on;
        return this.syncBroadcast(sr);
      }
      case "syncSignal": {
        const toWs = this.socketsInRoom(sr.code)
          .find((w) => { const a = w.deserializeAttachment(); return a && a.memberId === msg.to; });
        if (toWs) toWs.send(JSON.stringify({ type: "syncSignal", from: me.id, data: msg.data }));
        return;
      }
      case "syncChat": {
        const text = String(msg.text || "").slice(0, 500).trim();
        if (!text) return;
        return this.syncSend(sr, {
          type: "syncChat", from: me.name, fromId: me.id, text,
          videoTime: transportTime(sr), at: Date.now(),
        });
      }
      case "syncReact": {
        const emoji = String(msg.emoji || "").slice(0, 8);
        if (!emoji) return;
        return this.syncSend(sr, { type: "syncReact", from: me.name, fromId: me.id, emoji });
      }
      case "syncHostLock": {
        if (me.id !== sr.hostId) {
          return ws.send(JSON.stringify({ type: "syncNote", text: "Only the room's host can lock controls." }));
        }
        sr.locked = !!msg.locked;
        sr.lastAction = { name: me.name, action: sr.locked ? "locked controls" : "unlocked controls", at: Date.now() };
        return this.syncBroadcast(sr);
      }
      // Ready check: nobody starts alone. When everyone's in, the room
      // schedules the play for a moment in the future so all sides begin on
      // the same wall-clock tick. Not a way around the lock: it takes everyone,
      // so the host has to have pressed it too.
      case "syncReady": {
        me.ready = !!msg.ready;
        const all = Object.values(sr.membersMeta);
        if (me.ready && all.length > 1 && all.every((m) => m.ready)) {
          const countdownAt = Date.now() + 3000;
          sr.countdownAt = countdownAt;
          sr.state = { paused: false, time: transportTime(sr), at: countdownAt, rate: sr.state.rate || 1 };
          sr.lastAction = { name: "everyone", action: "ready", at: Date.now() };
          all.forEach((m) => { m.ready = false; });
          const code = sr.code;
          setTimeout(async () => {
            const cur = await this.getRoom(code);
            if (cur && cur.countdownAt === countdownAt) {
              cur.countdownAt = null;
              await this.syncBroadcast(cur);
            }
          }, 3200);
        }
        return this.syncBroadcast(sr);
      }
      // whoever changes what's playing changes it for the whole room
      case "syncContent": {
        const key = String(msg.key || "").slice(0, 200);
        const url = String(msg.url || "").slice(0, 800);
        if (!key || !/^https?:\/\//.test(url)) return;

        // A link queued from the panel only carries a URL. The player is the
        // only thing that sees the real page, so the first one to land on it
        // names it for the room. Adopting that name is NOT a content switch.
        if (sr.content && !sr.content.key) {
          sr.content.key = key;
          me.arrivedKey = key;
          const real = String(msg.title || "").slice(0, 200);
          if (real && !/^https?:\/\/| · /.test(real)) sr.content.title = real;
          applyHolds(sr);
          return this.syncBroadcast(sr);
        }

        // already the room's content: this is someone arriving on it
        if (sr.content && sr.content.key === key) {
          let changed = false;
          if (me.arrivedKey !== key) {
            me.arrivedKey = key;
            applyHolds(sr);
            changed = true;
          }
          const real = String(msg.title || "").slice(0, 200);
          if (real && real !== sr.content.title && !lockedFor(sr, me) && !/^https?:\/\/| · /.test(real)) {
            sr.content.title = real;
            changed = true;
          }
          if (changed) return this.syncBroadcast(sr);
          return; // nothing changed: nothing to persist or announce
        }

        // anything else would put the room on a different video
        if (lockedFor(sr, me)) return this.refuseLocked(ws, sr);

        const title = String(msg.title || "").slice(0, 200);
        sr.content = { key, url, title, kind: String(msg.kind || "generic").slice(0, 16) };
        sr.contentAt = Date.now();
        this.armArrivalGrace(sr);
        for (const m of Object.values(sr.membersMeta)) m.arrivedKey = null;
        me.arrivedKey = key;
        const t = Number(msg.time);
        sr.state = { paused: true, time: isFinite(t) && t > 0 ? t : 0, at: Date.now(), rate: sr.state.rate || 1 };
        sr.heldPlaying = true; // start together once everyone has arrived
        await this.syncSend(sr, { type: "syncNarrate", text: `${me.name} put on ${title || "something new"}` });
        return this.syncBroadcast(sr);
      }
      case "syncCmd": {
        const t = Number(msg.time);
        if (!isFinite(t) || t < 0) return;
        // A command names the content it was measured against; drop it if
        // the room has already moved on (see server.js's identical guard).
        const wantKey = sr.content && sr.content.key;
        if (wantKey && msg.key && msg.key !== wantKey) return;
        if (lockedFor(sr, me)) return this.refuseLocked(ws, sr);
        // a player pauses itself as it ends; if the item has started over since,
        // that pause belongs to the play that is finished
        if (msg.action === "pause" && lateEnding(sr, me) && t > transportTime(sr) + 5) return;
        if (msg.action === "pause") sr.heldPlaying = false;
        const rate = sr.state.rate || 1;
        if (msg.action === "play") sr.state = { paused: false, time: t, at: Date.now(), rate };
        else if (msg.action === "pause") sr.state = { paused: true, time: t, at: Date.now(), rate };
        else if (msg.action === "seek") sr.state = { paused: sr.state.paused, time: t, at: Date.now(), rate };
        else if (msg.action === "rate") {
          const r = Number(msg.rate);
          if (!isFinite(r) || r < 0.25 || r > 4) return;
          sr.state = { paused: sr.state.paused, time: t, at: Date.now(), rate: r };
        } else return;
        const did = {
          play: "pressed play", pause: "paused", seek: "jumped ahead",
          rate: `set the speed to ${sr.state.rate}x`,
        }[msg.action];
        sr.lastAction = { name: me.name, action: did, at: Date.now() };
        await this.said(sr, `${me.name} ${did}`);
        return this.syncBroadcast(sr);
      }
    }
  }

  async webSocketClose(ws, code, reason, wasClean) {
    // No ws.close(code, reason) here: on this compatibility date the runtime
    // already auto-replies to the client's Close frame, and re-closing with
    // whatever code the client sent throws for reserved codes like 1005/1006
    // (no-status / abnormal closure) — which aborted this handler before it
    // ever reached the room cleanup below.
    const att = ws.deserializeAttachment();
    if (!att || !att.roomCode) return;
    const sr = await this.getRoom(att.roomCode);
    if (!sr) return;
    const me = sr.membersMeta[att.memberId];
    if (me) await this.memberGone(sr, me, code, !!wasClean);
  }

  async webSocketError(ws) {
    try { await this.webSocketClose(ws, 1011, "error", false); } catch {}
  }
}
