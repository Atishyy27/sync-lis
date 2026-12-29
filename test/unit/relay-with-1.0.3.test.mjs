// The relay is deployed before anyone's extension updates, so it has to keep
// working with the version people have. test/fixture/sw-1.0.3.js is that
// version's service worker, unchanged (tag v1.0.3); it talks to this branch's
// relay here. Timers are scaled down 50x, so its 20 s ping comes every 400 ms.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { startMockRelay, waitFor } from "../mock/relay-server.mjs";
import { makeChrome } from "../mock/chrome.mjs";

const SRC = fs.readFileSync(path.join(import.meta.dirname, "..", "fixture", "sw-1.0.3.js"), "utf8");
const SCALE = 50;
const TAB = 1;
const url = (id) => `https://www.youtube.com/watch?v=${id}`;
const content = (id) => ({ type: "content", key: `yt:${id}`, url: url(id), title: `title ${id}`, kind: "youtube", time: 0 });

function oldExtension(t) {
  const fake = makeChrome();
  const timers = [], sockets = [];
  const kept = (list, x) => { list.push(x); return x; };
  const box = {
    chrome: fake.chrome, URL, console,
    WebSocket: function (u) { return kept(sockets, new WebSocket(u)); },
    setTimeout: (fn, ms, ...a) => kept(timers, setTimeout(fn, Math.max(1, (ms || 0) / SCALE), ...a)),
    setInterval: (fn, ms, ...a) => kept(timers, setInterval(fn, Math.max(1, (ms || 0) / SCALE), ...a)),
    clearTimeout, clearInterval,
  };
  vm.createContext(box);
  vm.runInContext(SRC, box, { filename: "sw-1.0.3.js" });
  t.after(() => {
    for (const x of timers) clearTimeout(x);
    for (const ws of sockets) { ws.onclose = null; try { ws.close(); } catch {} }
  });
  return { fake, session: () => vm.runInContext("sessions", box).get(TAB) };
}

async function twoPeople(t) {
  const relay = await startMockRelay();
  const A = oldExtension(t), B = oldExtension(t);
  t.after(() => relay.close());
  const made = await A.fake.send({ target: "sync", type: "create", tabId: TAB, server: relay.url, name: "host", avatar: "" });
  assert.ok(made.code, JSON.stringify(made));
  const joined = await B.fake.send({ target: "sync", type: "join", tabId: TAB, server: relay.url, code: made.code, name: "guest", avatar: "" });
  assert.equal(joined.code, made.code);
  const a = A.fake.connectAgent(TAB), b = B.fake.connectAgent(TAB);
  const last = (agent) => agent.got.filter((m) => m.type === "state").at(-1);
  a.handle(content("abc"));
  assert.ok(await waitFor(() => last(b)?.content?.key === "yt:abc"), "the guest hears what is on");
  b.handle(content("abc"));
  assert.ok(await waitFor(() => last(a)?.room.members.every((m) => m.arrived)), "and lands on it");
  return { relay, A, B, a, b, code: made.code, last };
}
const notes = (agent) => agent.got.filter((m) => m.type === "note").map((m) => m.text).join(" | ");

test("1.0.3: play, pause and the end of the queue still carry over", async (t) => {
  const { relay, a, b, last } = await twoPeople(t);
  a.handle({ type: "cmd", action: "play", time: 10, key: "yt:abc" });
  assert.ok(await waitFor(() => last(b)?.state.paused === false && last(b).state.time === 10));
  b.handle({ type: "cmd", action: "pause", time: 12, key: "yt:abc" });
  assert.ok(await waitFor(() => last(a)?.state.paused === true && last(a).state.time === 12));
  a.handle({ type: "queueAdd", url: url("abc") });
  assert.ok(await waitFor(() => last(b)?.room.queue.length === 1));
  a.handle({ type: "ended", key: "yt:abc" });
  assert.ok(await waitFor(() => last(b)?.room.queue.length === 0 && last(b).state.paused === false && last(b).state.time === 0), "the repeat starts for both");
  assert.deepEqual(relay.ctl.errors, []);
});

test("1.0.3: a guest in a locked room is told, and their tab goes back to the room's video", async (t) => {
  const { B, a, b, last } = await twoPeople(t);
  a.handle({ type: "hostLock", locked: true });
  assert.ok(await waitFor(() => last(b)?.room.locked === true));
  // the fake tab always reports the "abc" page, so put the room on another one first
  a.handle(content("room"));
  assert.ok(await waitFor(() => last(b)?.content.key === "yt:room"));
  b.handle(content("room"));
  assert.ok(await waitFor(() => last(a)?.room.members.every((m) => m.arrived)));
  const moves = B.fake.calls.tabsUpdate.length;
  b.handle(content("other"));
  assert.ok(await waitFor(() => B.fake.calls.tabsUpdate.length > moves), "the tab is sent back");
  assert.equal(B.fake.calls.tabsUpdate.at(-1).url, url("room"));
  assert.match(notes(b), /locked by the host/i);
  assert.equal(last(a).content.key, "yt:room");
});

test("1.0.3: its ping keeps it in the room, and if it is ever dropped as silent it rejoins", async (t) => {
  const { relay, A, a, b, code, last } = await twoPeople(t);
  const sockets = relay.state.getWebSockets();
  const seen = () => sockets.map((s) => s.deserializeAttachment()?.seen);
  const first = seen();
  assert.ok(await waitFor(() => seen().every((s, i) => s > first[i])), "each ping is noted");

  // pretend the host's connection has been silent for a minute (its real pings
  // keep saying otherwise, so say it again); the guest's next ping finds it
  const host = sockets[0];
  assert.ok(await waitFor(() => {
    if (!host.closed) host.serializeAttachment({ ...host.deserializeAttachment(), seen: Date.now() - 60_000 });
    return host.closed;
  }, 5000), "dropped");
  assert.ok(await waitFor(() => A.session()?.code === code && A.session().ws.readyState === 1 && relay.liveSockets() === 2, 5000), "and back by itself");
  assert.ok(await waitFor(() => last(b)?.room.members.length === 2));
  assert.equal(a.got.some((m) => m.type === "ended"), false, "the panel stayed");
});

test("1.0.3: refusals reach the person", async (t) => {
  const { relay, a } = await twoPeople(t);
  a.handle({ type: "chat", text: "x".repeat(40_000) });
  assert.ok(await waitFor(() => /too big/i.test(notes(a))));
  const late = oldExtension(t);
  const res = await late.fake.send({ target: "sync", type: "join", tabId: TAB, server: relay.url, code: "ZZZZZ", name: "x", avatar: "" });
  assert.equal(res.error, "No session with that code.");
});
