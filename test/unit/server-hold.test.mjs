// The self-hosted Node relay holds an empty room for ten minutes, by the same
// rules as the Cloudflare one (relay-hold.test.mjs). Runs the real server.js
// with fake sockets and the clock under test control. No port is opened.
import test from "node:test";
import assert from "node:assert/strict";
import { loadServer } from "../mock/node-server.mjs";

const TTL = 10 * 60 * 1000;
const YT = { type: "syncContent", key: "yt:abc", url: "https://www.youtube.com/watch?v=abc", title: "t", kind: "youtube", time: 0 };

function openRoom(srv, name = "host") {
  const host = srv.client();
  host.say({ type: "syncCreate", name });
  return { host, code: host.last("syncJoined").code };
}

function join(srv, code, name = "host") {
  const c = srv.client();
  c.say({ type: "syncJoin", code, name });
  return c;
}

test("a room whose last member drops can be rejoined by code", async () => {
  const srv = await loadServer();
  const { host, code } = openRoom(srv);
  host.say({ type: "syncChat", text: "hello before the blip" });
  host.drop();
  const back = join(srv, code);
  assert.equal(back.last("syncError"), undefined, "rejoin must not be refused");
  assert.equal(back.last("syncJoined").code, code);
  assert.ok(back.last("syncJoined").history.some((h) => h.text === "hello before the blip"), "the conversation is still there");
});

test("the first person back becomes host, and the room is not stuck locked", async () => {
  const srv = await loadServer();
  const { host, code } = openRoom(srv);
  host.say({ type: "syncHostLock", locked: true });
  assert.equal(host.last("syncState").locked, true);
  host.drop();
  const back = join(srv, code, "again");
  assert.ok(back.last("syncJoined"), "back in the room");
  join(srv, code, "second");
  assert.equal(back.last("syncState").hostId, back.last("syncJoined").meId);
  assert.equal(back.last("syncState").locked, false);
});

test("playback does not run on while nobody is in the room", async () => {
  const srv = await loadServer();
  const { host, code } = openRoom(srv);
  host.say(YT);
  host.say({ type: "syncCmd", action: "play", time: 100, key: "yt:abc" });
  srv.clock.tick(5000);
  host.drop();
  srv.clock.tick(4 * 60 * 1000);
  const back = join(srv, code);
  assert.ok(back.last("syncJoined"), "back in the room");
  const { state } = back.last("syncJoined");
  assert.equal(state.paused, true);
  assert.ok(state.time >= 104 && state.time < 106, `frozen near where it was left, got ${state.time}`);
});

test("an empty room is deleted after ten minutes, not before", async () => {
  const srv = await loadServer();
  const { host, code } = openRoom(srv);
  assert.match(srv.page(`/r/${code}`), /Room is live/);
  host.drop();
  srv.clock.tick(TTL - 1000);
  assert.match(srv.page(`/r/${code}`), /nobody inside right now/, "still held just before the end");
  srv.clock.tick(2000);
  assert.match(srv.page(`/r/${code}`), /isn't live right now/, "gone after the hold");
  assert.equal(join(srv, code, "late").last("syncError").text, "No session with that code.");
});

test("the hold counts from the last time the room emptied", async () => {
  const srv = await loadServer();
  const { host, code } = openRoom(srv);
  host.drop();
  srv.clock.tick(TTL - 60_000);
  const back = join(srv, code);
  assert.ok(back.last("syncJoined"), "back in the room");
  back.drop();
  srv.clock.tick(TTL - 60_000);       // well past the FIRST emptying
  assert.match(srv.page(`/r/${code}`), /nobody inside right now/, "second emptying restarts the hold");
  srv.clock.tick(120_000);
  assert.match(srv.page(`/r/${code}`), /isn't live right now/);
});

test("a room with people in it is never deleted", async () => {
  const srv = await loadServer();
  const a = openRoom(srv, "a");
  const b = openRoom(srv, "b");       // never empties
  a.host.drop();
  srv.clock.tick(60_000);
  const back = join(srv, a.code, "a");  // comes back during the hold and stays
  assert.ok(back.last("syncJoined"), "back in the room");
  srv.clock.tick(3 * TTL);
  assert.match(srv.page(`/r/${a.code}`), /Room is live/);
  assert.match(srv.page(`/r/${b.code}`), /Room is live/);
});

test("the timer of a held room does not keep the process alive, and goes when someone returns", async () => {
  const srv = await loadServer();
  const { host, code } = openRoom(srv);
  assert.equal(srv.clock.pending(TTL).length, 0, "no timer while someone is in the room");
  host.drop();
  const [timer, ...more] = srv.clock.pending(TTL);
  assert.ok(timer, "a held room has a timer");
  assert.equal(more.length, 0, "just the one");
  assert.equal(timer.hasRef(), false, "unref'd");
  join(srv, code);
  assert.equal(srv.clock.pending(TTL).length, 0);
});
