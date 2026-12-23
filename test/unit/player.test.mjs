// When a page may tell the room where it is, and when it has to keep quiet.
// Real extension/content.js, pretend player and room (test/mock/player.mjs).
// CI also runs this file against the code before these fixes (EXT_DIR): every
// [tag] must have a test that fails there.
import test from "node:test";
import assert from "node:assert/strict";
import { openPage, ME, THEM } from "../mock/player.mjs";

const said = (cmds) => cmds.map((m) => `${m.action}@${Math.round(m.time)}`).join(" ");
const apart = (p) => Math.abs(p.media.currentTime - p.room.time());
const HERE = { key: "https://example.com/watch", url: "https://example.com/watch", title: "a page", kind: "generic" };
const HOST = { ...ME, name: "host" }, GUEST = { ...THEM, name: "guest" };

async function hostAlone(player, href) {
  const p = openPage({ player, href });
  p.room.push();
  await p.wait(9500);
  return p;
}

// a friend's page: the room already has a video and a position
function arrive({ paused, time, members, player = {}, ...rest }) {
  const p = openPage({ player, ...rest });
  p.room.content = p.room.content || HERE;
  p.room.state = { paused, time, at: p.clock.now, rate: 1 };
  p.room.meId = GUEST.id;
  p.room.set({ members });
  return p;
}

// ---------- the host, alone ----------

test("[position] alone and playing: the room follows, and it is one line in the chat", async () => {
  const p = await hostAlone({ time: 300, playing: true });
  assert.equal(p.room.state.paused, false);
  assert.ok(apart(p) < 1, `room at ${p.room.time()}, player at ${p.media.currentTime}`);
  await p.wait(60000);
  assert.equal(p.cmds().length, 1, said(p.cmds()));
  assert.deepEqual(p.media.moves, [], "the player itself is never touched");
});

test("[position] alone and paused: the room is paused at the same place", async () => {
  const p = await hostAlone({ time: 120 });
  assert.equal(p.room.state.paused, true);
  assert.equal(p.room.time(), 120);
});

test("[position] a second person arriving does not move the host", async () => {
  const p = await hostAlone({ time: 300, playing: true });
  p.room.set({ members: [HOST, GUEST] });
  await p.wait(8000);
  assert.deepEqual(p.media.moves, []);
  assert.equal(p.media.paused, false);
  assert.ok(apart(p) < 1);
});

test("[position] nothing is said while an ad plays, and the video's own place after it", async () => {
  const p = openPage({ player: { time: 5, playing: true }, href: "https://www.youtube.com/watch?v=one" });
  p.ad = true;
  p.room.push();
  await p.wait(7000);
  assert.equal(said(p.cmds()), "", "during the ad");
  p.ad = false;
  p.media.currentTime = 300;
  await p.wait(15000);
  assert.ok(p.cmds().every((m) => m.time >= 300), said(p.cmds()));
  assert.equal(p.room.state.paused, false);
  assert.ok(apart(p) < 1, `room at ${p.room.time()}, player at ${p.media.currentTime}`);
});

test("[position] changing the video: the last one's place is not reported for the new one", async () => {
  const p = await hostAlone({ time: 500, playing: true }, "https://www.youtube.com/watch?v=one");
  p.goto("https://www.youtube.com/watch?v=two");
  await p.wait(1500);                 // the address changes before the player does
  assert.equal(p.room.content.key, "yt:two");
  p.media.currentTime = 0;
  await p.wait(15000);
  const about = p.cmds().filter((m) => m.key === "yt:two");
  assert.ok(about.every((m) => m.time < 100), said(about));
  assert.ok(apart(p) < 1, `room at ${p.room.time()}, player at ${p.media.currentTime}`);
});

// ---------- arriving ----------

test("[position] a friend whose page starts by itself is moved to the room, not the room to them", async () => {
  const p = arrive({ paused: true, time: 300, members: [] });   // no member list yet
  await p.wait(100);
  p.media.play();
  await p.wait(200);
  p.room.set({ members: [HOST, GUEST] });
  await p.wait(9000);
  assert.equal(said(p.cmds()), "");
  assert.equal(p.room.time(), 300);
  assert.equal(p.media.paused, true);
  assert.equal(p.media.currentTime, 300);
});

test("[position] a friend alone in a held room does not move it", async () => {
  const p = arrive({ paused: true, time: 312, members: [GUEST] });
  await p.wait(100);
  p.media.play();
  await p.wait(20000);
  assert.equal(said(p.cmds()), "");
  assert.equal(p.room.time(), 312);
});

test("[position] once level with the room, a friend's pause counts", async () => {
  const p = arrive({ paused: false, time: 300, members: [HOST, GUEST] });
  await p.wait(6000);
  assert.ok(apart(p) < 1);
  p.media.pause();
  await p.wait(500);
  assert.equal(p.room.state.paused, true);
});

// ---------- coming back after a drop ----------

const held = (p, time) => p.room.set({ members: [], meId: 3, state: { ...p.room.state, paused: true, time, at: p.clock.now } });

test("[position] back alone: quiet while the member list is empty, then the room follows again", async () => {
  const p = await hostAlone({ time: 300, playing: true });
  held(p, p.room.time());
  const from = p.sent.length;
  await p.wait(5000);
  assert.equal(said(p.cmds(from)), "", "nobody is known to be here yet");
  p.room.set({ members: [{ ...HOST, id: 3 }] });
  await p.wait(5000);
  assert.equal(p.room.state.paused, false);
  assert.ok(apart(p) < 1);
});

test("[position] back first in a room of two: the room keeps its place", async () => {
  const p = await hostAlone({ time: 300, playing: true });
  p.room.set({ members: [HOST, GUEST] });
  await p.wait(4000);
  held(p, 250);
  const from = p.sent.length;
  p.room.set({ members: [{ ...HOST, id: 3 }] });
  await p.wait(20000);
  assert.equal(said(p.cmds(from)), "");
  assert.equal(p.room.time(), 250);
});
