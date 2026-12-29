// The Cloudflare relay's room rules: the clock, the lock, repeats, who is really
// there, what it writes, what it refuses, what it logs. Runs the real worker/src
// on the fake Durable Object runtime with the clock under test control.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRelay, FakeSocket } from "../mock/do-runtime.mjs";

const MIN = 60 * 1000;
const url = (id) => `https://www.youtube.com/watch?v=${id}`;
const put = (id, extra = {}) => ({ type: "syncContent", key: `yt:${id}`, url: url(id), title: `title ${id}`, kind: "youtube", time: 0, ...extra });
const settle = () => new Promise((r) => setImmediate(r));
// where a player following this state would be right now
const clock = (s) => (s.paused ? s.time : s.time + Math.max(0, Date.now() - s.at) / 1000);
const near = (got, want, why) => assert.ok(Math.abs(got - want) < 0.5, `${why}: wanted about ${want}, got ${got}`);

async function setup(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
  const logged = [];
  t.mock.method(console, "log", (line) => logged.push(String(line)));
  const env = await createRelay();
  const wrap = (sock) => {
    const say = (m) => env.relay.webSocketMessage(sock, typeof m === "string" ? m : JSON.stringify(m));
    const msgs = (type) => sock.sent.map((s) => JSON.parse(s)).filter((m) => !type || m.type === type);
    return {
      sock, say, msgs,
      last: (type) => msgs(type).at(-1),
      ping: () => say({ type: "ping", t: Date.now() }),
      drop: async () => { sock.closed = true; await env.relay.webSocketClose(sock, 1006, "", false); },
      die: () => { sock.closed = true; },     // gone, and the relay was never told
    };
  };
  const client = () => { const s = new FakeSocket(); env.state.acceptWebSocket(s); return wrap(s); };
  // through the relay's own fetch(), the way a browser arrives, with an address
  const clientFrom = async (ip) => {
    const RealResponse = globalThis.Response;
    const server = new FakeSocket();
    globalThis.WebSocketPair = class { constructor() { this[0] = new FakeSocket(); this[1] = server; } };
    globalThis.Response = class { constructor(body, init) { Object.assign(this, init); } };   // Node's refuses status 101
    try {
      await env.relay.fetch(new Request("https://relay.test/", { headers: { "CF-Connecting-IP": ip } }));
    } finally {
      globalThis.Response = RealResponse;
      delete globalThis.WebSocketPair;
    }
    return wrap(server);
  };
  const stored = (code) => env.state.storage.map.get(`room:${code}`);
  return { ...env, client, clientFrom, stored, logged };
}

async function openRoom(env, name = "host") {
  const host = env.client();
  await host.say({ type: "syncCreate", name });
  return { host, code: host.last("syncJoined").code };
}

async function join(env, code, name = "guest") {
  const c = env.client();
  await c.say({ type: "syncJoin", code, name });
  return c;
}

// two people, both on the same video, playing from `time`
async function watching(env, id = "abc", time = 100) {
  const { host, code } = await openRoom(env);
  const guest = await join(env, code);
  await host.say(put(id));
  await guest.say(put(id));
  await host.say({ type: "syncCmd", action: "play", time, key: `yt:${id}` });
  return { host, guest, code };
}

const room = (c) => c.last("syncState");

// ---------- the clock ----------

test("play pressed while the room waits for someone is not thrown back when they land", async (t) => {
  const env = await setup(t);
  const { host, code } = await openRoom(env);
  const guest = await join(env, code);
  await host.say(put("abc"));
  await host.say({ type: "syncCmd", action: "play", time: 100, key: "yt:abc" });
  t.mock.timers.tick(10_000);
  await guest.say(put("abc"));
  assert.equal(room(host).state.paused, false);
  near(clock(room(host).state), 110, "the clock kept running");
});

test("play pressed while the room waits is not thrown back when the wait runs out", async (t) => {
  const env = await setup(t);
  const { host } = await openRoom(env);
  await host.say(put("abc"));
  await host.say(put("def"));
  await host.say({ type: "syncCmd", action: "play", time: 300, key: "yt:def" });
  t.mock.timers.tick(20_300);
  await settle();
  near(clock(room(host).state), 320.3, "the clock kept running");
});

test("a buffering hold resumes exactly where it stopped", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env);
  t.mock.timers.tick(10_000);
  await guest.say({ type: "syncHold", holding: true });
  assert.equal(room(host).state.paused, true);
  t.mock.timers.tick(5000);
  await guest.say({ type: "syncHold", holding: false });
  assert.equal(room(host).state.paused, false);
  near(clock(room(host).state), 110, "resumed where it was held");
});

test("someone buffering during the ready countdown does not move the room back", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env, "abc", 50);
  await host.say({ type: "syncCmd", action: "pause", time: 50, key: "yt:abc" });
  await host.say({ type: "syncReady", ready: true });
  await guest.say({ type: "syncReady", ready: true });
  await guest.say({ type: "syncHold", holding: true });
  near(room(host).state.time, 50, "the countdown had not started the video yet");
});

// ---------- the lock ----------

test("locked: a guest cannot change the video, is told so, and gets the room's video back", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env);
  await host.say({ type: "syncHostLock", locked: true });
  const before = guest.msgs("syncState").length;
  await guest.say(put("other"));
  assert.equal(room(host).content.key, "yt:abc");
  assert.match(guest.last("syncNote")?.text || "", /locked by the host/i);
  assert.ok(guest.msgs("syncState").length > before, "the guest is sent the room's state");
  assert.equal(room(guest).content.key, "yt:abc");
  assert.equal(room(host).state.paused, false, "and the room never stopped");
});

test("locked: a guest cannot touch the running order", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env);
  await guest.say({ type: "syncQueueAdd", url: url("mine") });
  await host.say({ type: "syncHostLock", locked: true });
  await guest.say({ type: "syncQueueAdd", url: url("second") });
  assert.equal(room(host).queue.length, 1, "nothing added");
  assert.match(guest.last("syncNote")?.text || "", /locked by the host/i);
  await guest.say({ type: "syncQueueRemove", id: room(host).queue[0].id });
  assert.equal(room(host).queue.length, 1, "nothing removed");
  await guest.say({ type: "syncQueueNext" });
  assert.equal(room(host).content.key, "yt:abc", "nothing skipped");
});

test("locked: a guest cannot start something in a room with nothing on", async (t) => {
  const env = await setup(t);
  const { host, code } = await openRoom(env);
  const guest = await join(env, code);
  await host.say({ type: "syncHostLock", locked: true });
  await guest.say({ type: "syncQueueAdd", url: url("mine") });
  await guest.say(put("mine"));
  assert.equal(room(host).content, null);
  await host.say(put("abc"));
  assert.equal(room(host).content.key, "yt:abc", "the host still can");
});

test("locked: only the host's player moves the room on at the end", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env);
  await host.say({ type: "syncQueueAdd", url: url("next") });
  await host.say({ type: "syncHostLock", locked: true });
  await guest.say({ type: "syncEnded", key: "yt:abc" });
  assert.equal(room(host).content.key, "yt:abc");
  await host.say({ type: "syncEnded", key: "yt:abc" });
  assert.equal(room(host).content.url, url("next"));
});

test("locked: a guest cannot rename what is playing", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env);
  await host.say({ type: "syncHostLock", locked: true });
  await guest.say(put("abc", { title: "something else" }));
  await host.say({ type: "syncAway", away: true });    // any broadcast
  assert.equal(room(host).content.title, "title abc");
});

test("locked: a guest still arrives, buffers and gets ready", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env);
  await host.say({ type: "syncHostLock", locked: true });

  await host.say(put("def"));
  assert.equal(room(host).state.paused, true, "waiting for the guest");
  await guest.say(put("def"));
  assert.ok(room(host).members.every((m) => m.arrived), "the guest's arrival counts");
  assert.equal(room(host).state.paused, false, "and starts the room");

  await guest.say({ type: "syncHold", holding: true });
  assert.equal(room(host).state.paused, true);
  await guest.say({ type: "syncHold", holding: false });
  assert.equal(room(host).state.paused, false);

  // a pasted link has no name until a player lands on it, whoever that is
  await host.say({ type: "syncQueueAdd", url: url("ghi") });
  await host.say({ type: "syncQueueNext" });
  await guest.say(put("ghi"));
  assert.equal(room(host).content.key, "yt:ghi");

  await host.say({ type: "syncCmd", action: "pause", time: 5, key: "yt:ghi" });
  await guest.say({ type: "syncReady", ready: true });
  assert.equal(room(host).state.paused, true, "a guest alone cannot start the room");
  await host.say({ type: "syncReady", ready: true });
  assert.equal(room(host).state.paused, false, "everyone ready, the host included, does");
});

test("unlocked: a guest can change the video as before", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env);
  await host.say({ type: "syncHostLock", locked: true });
  await host.say({ type: "syncHostLock", locked: false });
  await guest.say(put("other"));
  assert.equal(room(host).content.key, "yt:other");
});

// ---------- the same thing twice ----------

test("the same link queued again starts over for everyone, then the queue goes on", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env, "abc", 0);
  await host.say({ type: "syncQueueAdd", url: url("abc") });
  await host.say({ type: "syncQueueAdd", url: url("next") });
  t.mock.timers.tick(200_000);

  // both players reach the end, a moment apart: a pause at the end, then "ended"
  await host.say({ type: "syncCmd", action: "pause", time: 200, key: "yt:abc" });
  await host.say({ type: "syncEnded", key: "yt:abc" });
  t.mock.timers.tick(400);
  await guest.say({ type: "syncCmd", action: "pause", time: 200, key: "yt:abc" });
  await guest.say({ type: "syncEnded", key: "yt:abc" });

  // the tabs are on that page already, so nobody will report landing on it
  assert.equal(room(host).content.key, "yt:abc");
  assert.equal(room(host).queue.length, 1, "the second ending did not skip the repeat");
  assert.equal(room(host).state.paused, false, "playing again");
  near(clock(room(host).state), 0.4, "from the start");

  t.mock.timers.tick(200_000);
  await guest.say({ type: "syncEnded", key: "yt:abc" });
  assert.equal(room(host).content.url, url("next"), "the end of the repeat moves the queue on");
});

test("the same video behind a different link does not stall the queue", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env, "abc", 0);
  await host.say({ type: "syncQueueAdd", url: "https://youtu.be/abc" });
  await host.say({ type: "syncQueueAdd", url: url("next") });
  t.mock.timers.tick(200_000);
  await host.say({ type: "syncEnded", key: "yt:abc" });
  await guest.say({ type: "syncEnded", key: "yt:abc" });
  await host.say(put("abc"));       // both tabs navigated and landed
  await guest.say(put("abc"));
  assert.equal(room(host).state.paused, false);
  t.mock.timers.tick(200_000);
  await host.say({ type: "syncEnded", key: "yt:abc" });
  assert.equal(room(host).content.url, url("next"));
});

test("a short clip on repeat: the same player's second ending counts", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env, "abc", 0);
  await host.say({ type: "syncQueueAdd", url: url("abc") });
  await host.say({ type: "syncQueueAdd", url: url("next") });
  t.mock.timers.tick(8000);
  await host.say({ type: "syncEnded", key: "yt:abc" });
  await guest.say({ type: "syncEnded", key: "yt:abc" });
  t.mock.timers.tick(8000);
  await host.say({ type: "syncEnded", key: "yt:abc" });
  assert.equal(room(host).content.url, url("next"));
});

// ---------- who is really there ----------

test("someone who reconnects is listed once and keeps the host role", async (t) => {
  const env = await setup(t);
  const { guest, code } = await watching(env);
  // the host's first connection goes silent without closing; they are back on a new one
  const again = await join(env, code, "host");
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(20_000);
    await guest.ping();
    await again.ping();
  }
  assert.deepEqual(room(guest).members.map((m) => m.name).sort(), ["guest", "host"]);
  assert.equal(room(guest).hostId, again.last("syncJoined").meId);
});

test("the host role follows them when the old connection closes after the new one opened", async (t) => {
  const env = await setup(t);
  const { host, guest, code } = await watching(env);
  const again = await join(env, code, "host");
  await host.drop();
  assert.equal(room(guest).hostId, again.last("syncJoined").meId);
});

test("a member with no connection is gone as soon as anyone joins", async (t) => {
  const env = await setup(t);
  const { host, guest, code } = await watching(env);
  guest.die();
  const third = await join(env, code, "third");
  assert.deepEqual(room(third).members.map((m) => m.name).sort(), ["host", "third"]);
  assert.equal(third.msgs()[0].type, "syncJoined", "the newcomer hears nothing before their own welcome");
  assert.equal(room(third).hostId, host.last("syncJoined").meId);
});

test("a person whose tab only sends the 20 second ping is never dropped", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env);
  for (let i = 0; i < 30; i++) {
    t.mock.timers.tick(20_000);
    await host.ping();
    await guest.ping();
  }
  assert.equal(guest.sock.closed, false);
  await host.say({ type: "syncAway", away: true });
  assert.equal(room(host).members.length, 2);
});

test("a room whose last connection vanished without a word is deleted too", async (t) => {
  const env = await setup(t);
  const { host, code } = await openRoom(env);
  host.die();
  for (let i = 0; i < 25; i++) {
    t.mock.timers.tick(MIN);
    await env.fireAlarmIfDue();
  }
  assert.equal(env.stored(code), undefined);
  assert.equal(env.state.storage.alarm, null, "and with no rooms left nothing keeps waking the relay");
});

// ---------- what is written ----------

test("two people just watching writes nothing to storage", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env);
  let writes = 0;
  const realPut = env.state.storage.put.bind(env.state.storage);
  env.state.storage.put = (k, v) => { writes++; return realPut(k, v); };
  for (let i = 1; i <= 30; i++) {
    t.mock.timers.tick(2000);
    await host.say({ type: "syncPos", time: 100 + i * 2 });
    await guest.say({ type: "syncPos", time: 100 + i * 2 });
    await settle();
  }
  assert.equal(writes, 0, `${writes} writes in a minute`);
  assert.equal(room(host).members[0].pos, 158, "positions still reach the panel");
});

test("the relay sleeps mid-video and wakes with the clock at the right place", async (t) => {
  const env = await setup(t);
  const { host, guest, code } = await watching(env);
  for (let i = 1; i <= 10; i++) {
    t.mock.timers.tick(2000);
    await host.say({ type: "syncPos", time: 100 + i * 2 });
    await settle();
  }
  // asleep: memory is gone, storage and connections are not
  const woken = new env.relay.constructor(env.state, {});
  t.mock.timers.tick(20_000);
  const late = new FakeSocket();
  env.state.acceptWebSocket(late);
  await woken.webSocketMessage(late, JSON.stringify({ type: "syncJoin", code, name: "late" }));
  const joined = JSON.parse(late.sent[0]);
  assert.equal(joined.content.key, "yt:abc");
  assert.equal(joined.state.paused, false);
  near(clock(joined.state), 140, "forty seconds on");
  assert.equal(room(guest).members.length, 3, "everyone is still in the room");
});

// ---------- limits ----------

test("a message over 32 KB is refused with a reason, a big voice handshake is not", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env);
  const to = guest.last("syncJoined").meId;
  await host.say({ type: "syncSignal", to, data: { sdp: "x".repeat(20_000) } });
  assert.ok(guest.last("syncSignal"), "20 KB goes through");
  const n = guest.msgs("syncSignal").length;
  await host.say({ type: "syncSignal", to, data: { sdp: "x".repeat(40_000) } });
  assert.equal(guest.msgs("syncSignal").length, n);
  assert.match(host.last("syncNote")?.text || "", /too big/i);
});

test("guessing codes on one connection ends after five, with a reason", async (t) => {
  const env = await setup(t);
  const c = env.client();
  for (let i = 0; i < 4; i++) await c.say({ type: "syncJoin", code: `ZZZZ${i}`, name: "x" });
  assert.equal(c.last("syncError").text, "No session with that code.");
  assert.equal(c.sock.closed, false);
  await c.say({ type: "syncJoin", code: "ZZZZ9", name: "x" });
  assert.match(c.last("syncError").text, /too many/i);
  assert.equal(c.sock.closed, true);
});

test("fifty people fit in a room, the next one is told it is full", async (t) => {
  const env = await setup(t);
  const { host, code } = await openRoom(env);
  for (let i = 0; i < 49; i++) assert.ok((await join(env, code, `p${i}`)).last("syncJoined"));
  const extra = await join(env, code, "extra");
  assert.equal(extra.last("syncJoined"), undefined);
  assert.match(extra.last("syncError")?.text || "", /full/i);
  assert.equal(room(host).members.length, 50);
});

test("a full room lets someone in once a dead member is cleared", async (t) => {
  const env = await setup(t);
  const { code } = await openRoom(env);
  let last;
  for (let i = 0; i < 49; i++) last = await join(env, code, `p${i}`);
  last.die();
  const next = await join(env, code, "next");
  assert.ok(next.last("syncJoined"));
  assert.equal(room(next).members.length, 50);
});

test("one address can open thirty rooms in ten minutes, then is told to wait", async (t) => {
  const env = await setup(t);
  const open = async (ip) => { const c = await env.clientFrom(ip); await c.say({ type: "syncCreate", name: "x" }); return c; };
  for (let i = 0; i < 30; i++) assert.ok((await open("203.0.113.7")).last("syncJoined"));
  const over = await open("203.0.113.7");
  assert.equal(over.last("syncJoined"), undefined);
  assert.match(over.last("syncError")?.text || "", /too many new rooms/i);
  assert.ok((await open("203.0.113.8")).last("syncJoined"), "another address is unaffected");
  t.mock.timers.tick(10 * MIN + 1);
  assert.ok((await open("203.0.113.7")).last("syncJoined"), "and it clears by itself");
});

test("one home's IPv6 addresses count as one", async (t) => {
  const env = await setup(t);
  const open = async (ip) => { const c = await env.clientFrom(ip); await c.say({ type: "syncCreate", name: "x" }); return c; };
  for (let i = 1; i <= 30; i++) await open(`2001:db8:1:2::${i.toString(16)}`);
  assert.equal((await open("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).last("syncJoined"), undefined);
  assert.ok((await open("2001:db8:1:3::1")).last("syncJoined"));
  assert.ok((await open("2001:db8::1")).last("syncJoined"));
});

test("a client sending far too fast is told once, not left guessing", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env);
  t.mock.timers.tick(1000);
  const before = guest.msgs("syncReact").length;
  for (let i = 0; i < 60; i++) await host.say({ type: "syncReact", emoji: "x" });
  assert.equal(guest.msgs("syncReact").length - before, 25);
  assert.equal(host.msgs("syncNote").filter((m) => /too fast/i.test(m.text)).length, 1);
  t.mock.timers.tick(1000);
  await host.say({ type: "syncReact", emoji: "x" });
  assert.equal(guest.msgs("syncReact").length - before, 26, "back to normal a second later");
});

test("starting voice with several people talking gets every handshake through", async (t) => {
  const env = await setup(t);
  const { host, guest } = await watching(env);
  t.mock.timers.tick(1000);
  const to = guest.last("syncJoined").meId;
  for (let i = 0; i < 60; i++) await host.say({ type: "syncSignal", to, data: { candidate: i } });
  assert.equal(guest.msgs("syncSignal").length, 60);
});

test("messages that are not objects are ignored", async (t) => {
  const env = await setup(t);
  const { host } = await openRoom(env);
  await host.say("null");
  await host.say("7");
  await host.say("not json");
  await host.say({ type: "syncAway", away: true });
  assert.equal(room(host).members[0].away, true);
});

// ---------- what is logged ----------

test("the relay's log lines carry no code, name, title, link or chat", async (t) => {
  const env = await setup(t);
  const { host, guest, code } = await watching(env, "secretvideo");
  await guest.say({ type: "syncChat", text: "secret words" });
  await env.client().say({ type: "syncJoin", code: "QQQQQ", name: "nosy" });
  await guest.drop();
  await host.drop();
  t.mock.timers.tick(11 * MIN);
  await env.fireAlarmIfDue();
  const all = env.logged.join("\n");
  for (const evt of ["room_created", "room_joined", "join_missed", "member_left", "room_held", "room_expired"]) {
    assert.ok(all.includes(evt), `${evt} is still counted`);
  }
  for (const s of [code, "QQQQQ", "guest", "host", "nosy", "secretvideo", "secret words"]) {
    assert.ok(!all.includes(s), `"${s}" is in the logs`);
  }
});

test("Cloudflare is not asked to record every request", () => {
  const cfg = fs.readFileSync(path.join(import.meta.dirname, "..", "..", "worker", "wrangler.jsonc"), "utf8");
  assert.match(cfg, /"invocation_logs":\s*false/);
  assert.match(cfg, /"observability":\s*{\s*"enabled":\s*true/, "errors are still collected");
});
