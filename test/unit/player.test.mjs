// When a page may tell the room where it is, and when it has to keep quiet.
// Real extension/content.js, pretend player and room (test/mock/player.mjs).
// CI also runs this file against the code before these fixes (EXT_DIR): every
// [tag] must have a test that fails there.
import test from "node:test";
import assert from "node:assert/strict";
import { openPage, openSpotify, ME, THEM } from "../mock/player.mjs";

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

// ---------- the browser wants a click first ----------

const asksForClick = (p) => p.last("askClick")?.[1] === true;

const blockedFriend = () =>
  arrive({ paused: false, time: 300, members: [HOST, GUEST], touched: false, player: { mayStart: false } });

test("[blocked] a player the browser will not start pauses nobody, and says what to do", async () => {
  const p = blockedFriend();
  await p.wait(20000);
  assert.equal(said(p.cmds()), "");
  assert.equal(p.room.state.paused, false);
  assert.ok(asksForClick(p));
});

test("[blocked] a click anywhere starts it at the room's place", async () => {
  const p = blockedFriend();
  await p.wait(15000);
  p.click();
  await p.wait(4000);
  assert.equal(p.media.paused, false);
  assert.ok(apart(p) < 1, `room at ${p.room.time()}, player at ${p.media.currentTime}`);
  assert.equal(said(p.cmds()), "");
  assert.equal(asksForClick(p), false);
});

test("[blocked] pressing the player's own play button does not take the room back to zero", async () => {
  const p = blockedFriend();
  await p.wait(15000);
  p.click();
  p.media.play();
  await p.wait(4000);
  assert.ok(apart(p) < 1, `room at ${p.room.time()}, player at ${p.media.currentTime}`);
  assert.equal(said(p.cmds()), "");
});

test("[blocked] a pause after that is a person's pause", async () => {
  const p = blockedFriend();
  await p.wait(10000);
  p.click();
  await p.wait(6000);
  p.media.pause();
  await p.wait(500);
  assert.equal(p.room.state.paused, true);
});

test("[blocked] the host pausing meanwhile leaves nothing to click for", async () => {
  const p = blockedFriend();
  await p.wait(10000);
  p.room.transport(true, 310);
  await p.wait(1000);
  assert.equal(asksForClick(p), false);
  assert.equal(said(p.cmds()), "");
});

test("[blocked] a site whose play button cannot say it was refused, as on Netflix", async () => {
  const url = "https://www.netflix.com/watch/81000000";
  const p = openPage({ href: url, touched: false });
  p.room.content = { key: "nf:81000000", url, title: "a film", kind: "netflix" };
  p.room.meId = GUEST.id;
  p.room.state = { paused: false, time: 300, at: p.clock.now, rate: 1 };
  p.room.set({ members: [HOST, GUEST] });
  await p.wait(15000);
  assert.ok(p.posted.some((m) => m.action === "play"), "it did ask the player");
  assert.equal(said(p.cmds()), "");
  assert.ok(asksForClick(p));
});

// ---------- speed ----------

const near = (a, b) => Math.abs(a - b) < 0.13;   // drift is steered with up to 8 %

test("[speed] alone, the speed a person picks stays, and the room has it", async () => {
  const p = await hostAlone({ time: 300, playing: true });
  p.media.playbackRate = 1.5;
  await p.wait(12000);
  assert.equal(p.media.playbackRate, 1.5);
  assert.equal(p.room.state.rate, 1.5);
  assert.ok(apart(p) < 1, `room at ${p.room.time()}, player at ${p.media.currentTime}`);
});

test("[speed] a video that loads, or an ad, does not set the room's speed", async () => {
  const p = await hostAlone({ time: 300, playing: true }, "https://www.youtube.com/watch?v=one");
  p.media.playbackRate = 1.5;
  await p.wait(3000);
  p.media.readyState = 0;
  p.media.playbackRate = 1;
  await p.wait(10);
  p.media.readyState = 4;
  await p.wait(4000);
  assert.equal(p.room.state.rate, 1.5, "after a load");
  p.ad = true;
  p.media.playbackRate = 1;
  await p.wait(3000);
  p.ad = false;
  await p.wait(6000);
  assert.equal(p.room.state.rate, 1.5, "after an ad");
  assert.ok(near(p.media.playbackRate, 1.5));
});

// ---------- ads ----------

test("[ads] the end of an ad does not end the video for the room", async () => {
  const p = await hostAlone({ time: 300, playing: true }, "https://www.youtube.com/watch?v=one");
  const ends = () => p.sent.filter((m) => m.type === "ended").length;
  p.ad = true;
  await p.wait(5000);
  p.media.fire("ended");
  await p.wait(100);
  assert.equal(ends(), 0, "while it still shows");
  p.ad = false;
  p.media.fire("ended");
  await p.wait(100);
  assert.equal(ends(), 0, "as it goes away");
  await p.wait(5000);
  p.media.fire("ended");
  await p.wait(100);
  assert.equal(ends(), 1, "the video's own end still counts");
});

test("[ads] an ad that fired no event does not leave its place in the room", async () => {
  const p = await hostAlone({ time: 300, playing: true }, "https://www.youtube.com/watch?v=one");
  p.room.set({ members: [HOST, GUEST] });
  await p.wait(3000);
  const from = p.sent.length;
  p.ad = true;
  await p.wait(5000);
  p.ad = false;
  p.media.currentTime = 0;           // the player on its way back to the video
  await p.wait(300);
  assert.equal(said(p.cmds(from)), "");
});

// ---------- spotify ----------

const song = (id) => ({ key: `sp:track:${id}`, url: `https://open.spotify.com/track/${id}`, title: `song ${id}`, kind: "spotify" });

// a friend's tab, just taken to the room's song
function spotifyFriend(page) {
  const p = openSpotify({ track: "ROOM", ...page });
  p.room.content = song("ROOM");
  p.room.meId = GUEST.id;
  p.room.state = { paused: false, time: 60, at: p.clock.now, rate: 1 };
  p.room.set({ members: [HOST, GUEST] });
  return p;
}
const reported = (p) => p.sent.filter((m) => m.type === "content").map((m) => m.key).join(" ");
const off = (p) => Math.abs(p.bar.time() - p.room.time());

test("[spotify] a joining friend's own last song does not take over the room", async () => {
  const p = spotifyFriend({ song: "OWN" });
  await p.wait(12000);
  assert.equal(reported(p), "sp:track:ROOM", "it says it is on the room's song");
  assert.equal(p.room.content.key, "sp:track:ROOM");
  assert.equal(p.bar.song, "ROOM", "and it put that on");
  assert.ok(p.bar.playing);
  assert.ok(off(p) < 3.5, `room at ${p.room.time()}, player at ${p.bar.time()}`);
});

test("[spotify] also when the player bar loads late", async () => {
  const p = spotifyFriend({ song: null });
  await p.wait(1500);
  p.bar.put({ song: "OWN" }, 0);
  await p.wait(10000);
  assert.equal(p.room.content.key, "sp:track:ROOM");
  assert.equal(p.bar.song, "ROOM");
});

test("[spotify] once on the room's song, picking another one does change the room", async () => {
  const p = spotifyFriend({ song: "OWN" });
  await p.wait(8000);
  p.bar.put({ song: "NEXT" }, 0);
  await p.wait(3000);
  assert.equal(p.room.content.key, "sp:track:NEXT");
});

test("[spotify] a page that needs a click first says so, and then plays", async () => {
  const p = spotifyFriend({ song: "OWN", touched: false });
  await p.wait(10000);
  assert.equal(p.room.content.key, "sp:track:ROOM");
  assert.ok(asksForClick(p));
  p.click();
  await p.wait(5000);
  assert.equal(p.bar.song, "ROOM");
  assert.ok(p.bar.playing);
  assert.equal(asksForClick(p), false);
});

// ---------- our own corrections are not somebody's doing ----------

test("[seek echo] following a jump in the room does not send one back", async () => {
  const p = arrive({ paused: false, time: 300, members: [HOST, GUEST] });
  await p.wait(6500);                     // the page looks at its player every 2 s
  p.room.transport(false, 900);
  await p.wait(6000);
  assert.ok(apart(p) < 1);
  assert.equal(said(p.cmds()), "");
});

test("[spotify echo] following a pause in the room does not send one back", async () => {
  const p = spotifyFriend({ song: "ROOM", playing: true });
  await p.wait(8100);
  const from = p.sent.length;
  p.room.transport(true, p.room.time());
  await p.wait(6000);
  assert.equal(p.bar.playing, false);
  p.room.transport(false, p.room.time());
  await p.wait(6000);
  assert.equal(p.bar.playing, true);
  assert.equal(said(p.cmds(from)), "");
});

test("[spotify echo] a person's own pause is told to the room, once", async () => {
  const p = spotifyFriend({ song: "ROOM", playing: true });
  await p.wait(8100);
  const from = p.sent.length;
  p.bar.press();
  await p.wait(6000);
  assert.equal(p.cmds(from).map((m) => m.action).join(" "), "pause");
  assert.equal(p.room.state.paused, true);
});
