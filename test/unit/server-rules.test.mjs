// The self-hosted Node relay keeps the same room rules as the Cloudflare one
// (relay-rules.test.mjs): the clock, the lock, repeats, the host role. Runs the
// real server.js with fake sockets and the clock under test control.
import test from "node:test";
import assert from "node:assert/strict";
import { loadServer } from "../mock/node-server.mjs";

const url = (id) => `https://www.youtube.com/watch?v=${id}`;
const put = (id) => ({ type: "syncContent", key: `yt:${id}`, url: url(id), title: `title ${id}`, kind: "youtube", time: 0 });
const near = (got, want, why) => assert.ok(Math.abs(got - want) < 0.5, `${why}: wanted about ${want}, got ${got}`);

async function watching(id = "abc", time = 100) {
  const srv = await loadServer();
  const host = srv.client(), guest = srv.client();
  host.say({ type: "syncCreate", name: "host" });
  const code = host.last("syncJoined").code;
  guest.say({ type: "syncJoin", code, name: "guest" });
  host.say(put(id));
  guest.say(put(id));
  host.say({ type: "syncCmd", action: "play", time, key: `yt:${id}` });
  const room = () => host.last("syncState");
  const clock = () => { const s = room().state; return s.paused ? s.time : s.time + Math.max(0, srv.clock.now - s.at) / 1000; };
  return { srv, host, guest, code, room, clock };
}

test("play pressed while the room waits for someone is not thrown back when they land", async () => {
  const { srv, host, guest, room, clock } = await watching();
  host.say(put("def"));
  host.say({ type: "syncCmd", action: "play", time: 100, key: "yt:def" });
  srv.clock.tick(10_000);
  guest.say(put("def"));
  assert.equal(room().state.paused, false);
  near(clock(), 110, "the clock kept running");
});

test("locked: a guest cannot change the video or the queue, but still arrives", async () => {
  const { host, guest, room } = await watching();
  host.say({ type: "syncHostLock", locked: true });
  guest.say(put("other"));
  guest.say({ type: "syncQueueAdd", url: url("mine") });
  guest.say({ type: "syncEnded", key: "yt:abc" });
  assert.equal(room().content.key, "yt:abc");
  assert.equal(room().queue.length, 0);
  assert.match(guest.last("syncNote").text, /locked by the host/i);
  host.say(put("def"));
  guest.say(put("def"));
  assert.ok(room().members.every((m) => m.arrived));
  assert.equal(room().state.paused, false);
});

test("the same link queued again starts over for everyone, then the queue goes on", async () => {
  const { srv, host, guest, room, clock } = await watching("abc", 0);
  host.say({ type: "syncQueueAdd", url: url("abc") });
  host.say({ type: "syncQueueAdd", url: url("next") });
  srv.clock.tick(200_000);
  host.say({ type: "syncEnded", key: "yt:abc" });
  srv.clock.tick(400);
  guest.say({ type: "syncCmd", action: "pause", time: 200, key: "yt:abc" });
  guest.say({ type: "syncEnded", key: "yt:abc" });
  assert.equal(room().content.key, "yt:abc");
  assert.equal(room().queue.length, 1);
  assert.equal(room().state.paused, false);
  near(clock(), 0.4, "from the start");
  srv.clock.tick(200_000);
  host.say({ type: "syncEnded", key: "yt:abc" });
  assert.equal(room().content.url, url("next"));
});

test("the host role follows someone who reconnected before their old connection closed", async () => {
  const { srv, host, guest, code } = await watching();
  const again = srv.client();
  again.say({ type: "syncJoin", code, name: "host" });
  host.drop();
  assert.equal(guest.last("syncState").hostId, again.last("syncJoined").meId);
});
