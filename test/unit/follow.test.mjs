// Taking the tab to what the room has on: when to navigate it, and when to
// leave it alone. Real extension/sw.js in a room on the mock relay; the states
// it reacts to are handed to its socket directly, so their order is exact.
import test from "node:test";
import assert from "node:assert/strict";
import { startMockRelay, waitFor } from "../mock/relay-server.mjs";
import { makeChrome, loadSw } from "../mock/chrome.mjs";

const TAB = 1;
const NETFLIX = { key: "nf:81", url: "https://www.netflix.com/watch/81", title: "a film", kind: "netflix" };
const SONG = { key: "yt:abc", url: "https://www.youtube.com/watch?v=abc", title: "a song", kind: "youtube" };

// someone in a room, in a tab that is on `url` with nothing playing
async function inRoom(t, url = "https://relay.test/r/ABCDE") {
  const relay = await startMockRelay();
  const tab = { id: TAB, url };
  const fake = makeChrome({ tabs: { [TAB]: tab } });
  const sw = loadSw({ fake });
  t.after(async () => { sw.kill(); await relay.close(); });
  const made = await fake.send({ target: "sync", type: "create", tabId: TAB, server: relay.url, name: "friend", avatar: "" });
  assert.ok(made && made.code, `room created: ${JSON.stringify(made)}`);
  const agent = fake.connectAgent(TAB);
  const s = sw.sessions().get(TAB);
  // past the relay's own first broadcast, so nothing else moves the room
  assert.ok(await waitFor(() => s.members.length === 1), "the room is quiet");
  const roomIs = async (content) => {
    s.ws.onmessage({ data: JSON.stringify({
      type: "syncState", now: Date.now(), state: { paused: true, time: 0, at: 0, rate: 1 },
      content, hostId: 1, locked: false, members: [], queue: [],
    }) });
    await new Promise((r) => setTimeout(r, 5));
  };
  return { fake, sw, s, tab, agent, roomIs, sentTo: () => fake.calls.tabsUpdate.map((u) => u.url) };
}

test("a tab the site sent on to its login page is left there", async (t) => {
  const w = await inRoom(t);
  await w.roomIs(NETFLIX);
  assert.deepEqual(w.sentTo(), [NETFLIX.url], "taken to the film once");
  w.tab.url = "https://www.netflix.com/login";
  w.sw.advance(6000);
  await w.roomIs(NETFLIX);
  w.sw.advance(6000);
  await w.roomIs(NETFLIX);
  assert.deepEqual(w.sentTo(), [NETFLIX.url], "and not pulled off the page they are logging in on");
});

test("a navigation that did not take is still tried again", async (t) => {
  const w = await inRoom(t);
  await w.roomIs(NETFLIX);
  await w.roomIs(NETFLIX);
  assert.equal(w.sentTo().length, 1, "not while the first may still be under way");
  w.sw.advance(6000);
  await w.roomIs(NETFLIX);
  assert.equal(w.sentTo().length, 2, "the tab never moved, so once more");
});

test("a navigation lost to the page that was just loading is tried again", async (t) => {
  const w = await inRoom(t, "https://example.com/");
  w.tab.pendingUrl = "https://relay.test/r/ABCDE";
  await w.roomIs(NETFLIX);
  delete w.tab.pendingUrl;
  w.tab.url = "https://relay.test/r/ABCDE";    // that page won the race
  w.sw.advance(6000);
  await w.roomIs(NETFLIX);
  assert.equal(w.sentTo().length, 2);
});

test("after the login page the tab still follows the room to the next thing, and back", async (t) => {
  const w = await inRoom(t);
  await w.roomIs(NETFLIX);
  w.tab.url = "https://www.netflix.com/login";
  await w.roomIs(SONG);
  w.tab.url = SONG.url;
  await w.roomIs(NETFLIX);
  assert.deepEqual(w.sentTo(), [NETFLIX.url, SONG.url, NETFLIX.url]);
});

test("a link pasted into up next opens in a room where nothing was on", async (t) => {
  const w = await inRoom(t);
  w.agent.handle({ type: "queueAdd", url: SONG.url });    // through the relay, which cannot name it yet
  assert.ok(await waitFor(() => w.sentTo().length), "the tab is taken to it");
  assert.equal(w.s.content.key, null);
  assert.deepEqual(w.sentTo(), [SONG.url]);
});

test("a pasted link that the site redirects is opened once, not over and over", async (t) => {
  const w = await inRoom(t);
  const short = { key: null, url: "https://youtu.be/abc", title: "youtu · abc", kind: "generic" };
  await w.roomIs(short);
  w.tab.url = "https://www.youtube.com/watch?v=abc";
  w.sw.advance(6000);
  await w.roomIs(short);
  assert.deepEqual(w.sentTo(), [short.url]);
});

test("putting something new on is not undone by a state the relay sent before it heard", async (t) => {
  const w = await inRoom(t, NETFLIX.url);
  w.agent.handle({ type: "content", ...NETFLIX, time: 0 });
  assert.ok(await waitFor(() => w.s.content?.key === NETFLIX.key), "the room is on the film");
  w.tab.url = SONG.url;                                     // they open a song instead
  w.agent.handle({ type: "content", ...SONG, time: 0 });
  await w.roomIs(NETFLIX);                                  // sent before that arrived
  assert.deepEqual(w.sentTo(), [], "the tab is not thrown back to the film");
  assert.ok(await waitFor(() => w.s.content?.key === SONG.key), "and the room follows to the song");
});

test("once the relay has heard, someone else's change is followed at once", async (t) => {
  const w = await inRoom(t, SONG.url);
  w.agent.handle({ type: "content", ...SONG, time: 0 });
  assert.ok(await waitFor(() => w.s.content?.key === SONG.key), "heard");
  await w.roomIs(NETFLIX);
  assert.deepEqual(w.sentTo(), [NETFLIX.url]);
});

test("if the relay never takes it, the tab goes back to the room after three seconds", async (t) => {
  const w = await inRoom(t, SONG.url);
  w.s.ws.send = () => {};                                   // lost on the way
  w.agent.handle({ type: "content", ...SONG, time: 0 });
  await w.roomIs(NETFLIX);
  assert.deepEqual(w.sentTo(), []);
  w.sw.advance(3100);
  await w.roomIs(NETFLIX);
  assert.deepEqual(w.sentTo(), [NETFLIX.url]);
});

for (const [what, from] of [
  ["", SONG.url],
  [", with more in its address than it reports", SONG.url + "&list=PL1&pp=x"],
  [", playing from a playlist page", "https://open.spotify.com/playlist/1"],
]) test("the page a joining tab is taken off cannot pull the room back to it" + what, async (t) => {
  const w = await inRoom(t, from);
  const sent = [];
  const send = w.s.ws.send.bind(w.s.ws);
  w.s.ws.send = (m) => { sent.push(JSON.parse(m)); send(m); };
  await w.roomIs(NETFLIX);
  assert.deepEqual(w.sentTo(), [NETFLIX.url]);
  w.agent.handle({ type: "content", ...SONG, time: 12 });     // the old page, on its way out
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(sent.some((m) => m.type === "syncContent"), false, "the room is not told about the old page");
  w.tab.url = NETFLIX.url;
  const next = w.fake.connectAgent(TAB);
  next.handle({ type: "content", ...NETFLIX, time: 0 });      // the new page, arrived
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(sent.filter((m) => m.type === "syncContent").map((m) => m.key).join(), NETFLIX.key);
});

test("pressing Back right after the room moved the tab is passed along", async (t) => {
  const w = await inRoom(t, SONG.url);
  const sent = [];
  const send = w.s.ws.send.bind(w.s.ws);
  w.s.ws.send = (m) => { sent.push(JSON.parse(m)); send(m); };
  await w.roomIs(NETFLIX);
  const back = w.fake.connectAgent(TAB);                      // the old address, loaded anew
  back.handle({ type: "content", ...SONG, time: 0 });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(sent.filter((m) => m.type === "syncContent").map((m) => m.key).join(), SONG.key);
});

test("putting something on is still passed along once the move is over", async (t) => {
  const w = await inRoom(t, SONG.url);
  const sent = [];
  const send = w.s.ws.send.bind(w.s.ws);
  w.s.ws.send = (m) => { sent.push(JSON.parse(m)); send(m); };
  await w.roomIs(NETFLIX);
  w.sw.advance(6000);
  w.agent.handle({ type: "content", ...SONG, time: 12 });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(sent.filter((m) => m.type === "syncContent").map((m) => m.key).join(), SONG.key);
});
