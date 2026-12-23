// A room survives Chrome stopping the service worker: what a rejoin needs is in
// chrome.storage.session, and the next worker goes back through the same
// reconnect path a dropped connection uses.
// Runs the real extension/sw.js (fake chrome) against the mock relay. `stop`
// kills the worker, `wake` starts the next one with the same storage. Timers
// are scaled down 50x, so the first rejoin comes 30 ms after waking.
import test from "node:test";
import assert from "node:assert/strict";
import { startMockRelay, waitFor } from "../mock/relay-server.mjs";
import { makeChrome, loadSw } from "../mock/chrome.mjs";

const SCALE = 50;
const TAB = 1;
const KEY = `room:${TAB}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const notes = (agent) => agent.got.filter((m) => m.type === "note").map((m) => m.text).join(" | ");
const ended = (agent) => agent.got.some((m) => m.type === "ended");
const YT = { type: "content", key: "yt:abc", url: "https://www.youtube.com/watch?v=abc", title: "a song", kind: "youtube", time: 0 };

async function start(t, { tabs } = {}) {
  const relay = await startMockRelay();
  const fake = makeChrome({ tabs });
  const w = { relay, fake, sw: loadSw({ fake, scale: SCALE }) };
  t.after(async () => { w.sw.kill(); await relay.close(); });
  const made = await fake.send({ target: "sync", type: "create", tabId: TAB, server: relay.url, name: "host", avatar: "" });
  assert.ok(made && made.code, `room created: ${JSON.stringify(made)}`);
  w.code = made.code;
  w.agent = fake.connectAgent(TAB);
  w.stop = async (left = 0) => {
    w.sw.kill();
    assert.ok(await waitFor(() => relay.liveSockets() === left), "the worker's socket died with it");
  };
  w.wake = () => { w.sw = loadSw({ fake, scale: SCALE }); };
  w.session = () => w.sw.sessions().get(TAB);
  w.back = () => waitFor(() => {
    const s = w.session();
    return s && s.code === w.code && s.ws.readyState === 1 ? s : null;
  });
  w.me = () => { const s = w.session(); return s && s.members.find((m) => m.id === s.meId); };
  return w;
}

// keeps the next worker waiting for its saved rooms until the test says so
function holdRead(fake) {
  let release;
  fake.flags.sessionRead = new Promise((r) => { release = r; });
  return () => { fake.flags.sessionRead = null; release(); };
}

test("a stopped worker comes back to the same room and says so in the panel", async (t) => {
  const w = await start(t);
  await w.stop();
  w.wake();
  const agent = w.fake.connectAgent(TAB);     // content.js reconnects its port, which is what wakes the worker
  assert.ok(await w.back(), "the session is back in the same room");
  await waitFor(() => /back in the room/i.test(notes(agent)));
  assert.match(notes(agent), /Connection lost, reconnecting\.\.\..*Back in the room/);
  assert.equal(ended(agent), false, "the panel was never told the room ended");
  assert.ok(agent.got.some((m) => m.type === "state" && m.room.code === w.code), "and it gets the room's state again");
});

test("only what a rejoin needs is saved, and leaving removes it", async (t) => {
  const w = await start(t);
  assert.deepEqual(w.fake.session[KEY], { code: w.code, server: w.relay.url, name: "host", agentKey: null });
  w.agent.handle(YT);
  assert.equal(w.fake.session[KEY].agentKey, "yt:abc");
  w.agent.handle({ type: "leave" });
  assert.equal(w.fake.session[KEY], undefined);
});

test("leaving from the popup and closing the tab remove the saved room too", async (t) => {
  const w = await start(t);
  assert.ok(w.fake.session[KEY], "saved while in the room");
  await w.fake.send({ target: "sync", type: "leave", tabId: TAB });
  assert.equal(w.fake.session[KEY], undefined, "popup leave");

  await w.fake.send({ target: "sync", type: "create", tabId: TAB, server: w.relay.url, name: "host", avatar: "" });
  assert.ok(w.fake.session[KEY], "saved again");
  w.fake.closeTab(TAB);
  assert.equal(w.fake.session[KEY], undefined, "tab closed");
});

test("the person who comes back counts as arrived, so nobody is told to wait for them", async (t) => {
  const w = await start(t);
  w.agent.handle(YT);
  assert.ok(await waitFor(() => w.session().content && w.me()?.arrived), "on the content before the stop");
  await w.stop();
  w.wake();
  w.fake.connectAgent(TAB);
  assert.ok(await w.back(), "back in the room");
  assert.ok(await waitFor(() => w.me()?.arrived === true), "arrived again without the page reporting a change");
});

test("coming back does not reload a page whose address is longer than the room's", async (t) => {
  const w = await start(t, { tabs: { [TAB]: { id: TAB, url: "https://www.youtube.com/watch?v=abc&t=30s" } } });
  w.agent.handle(YT);
  await waitFor(() => w.session().content);
  await w.stop();
  w.wake();
  w.fake.connectAgent(TAB);
  assert.ok(await w.back(), "back in the room");
  await sleep(100);
  assert.equal(w.fake.calls.tabsUpdate.length, 0, "the tab was not navigated");
});

test("events that arrive before the saved rooms are read wait for them", async (t) => {
  const w = await start(t);
  await w.stop();
  const release = holdRead(w.fake);
  w.wake();
  const agent = w.fake.connectAgent(TAB);
  const status = w.fake.send({ target: "sync", type: "status", tabId: TAB });
  await sleep(50);
  assert.equal(ended(agent), false, "the panel is not told the room is over just because the worker does not know yet");
  release();
  assert.equal((await status)?.code, w.code, "the popup hears about the room");
  assert.ok(await w.back(), "and the room comes back");
});

test("several events waking the worker at once cause one rejoin", async (t) => {
  const w = await start(t);
  await w.stop();
  const before = w.relay.ctl.upgrades;
  w.wake();
  w.fake.connectAgent(TAB);
  await Promise.all([
    w.fake.fireUpdated(TAB, "https://www.youtube.com/watch?v=abc"),
    w.fake.send({ target: "sync", type: "status", tabId: TAB }),
    w.fake.send({ target: "sync", type: "linkJoin", origin: w.relay.url, code: w.code }, { tab: { id: TAB } }),
  ]);
  assert.ok(await w.back(), "back in the room");
  await sleep(300);
  assert.equal(w.relay.ctl.upgrades - before, 1, "one connection");
  assert.equal(w.relay.liveSockets(), 1, "the room does not show the same person twice");
});

test("Leave pressed in the panel before the saved rooms are read is not lost", async (t) => {
  const w = await start(t);
  await w.stop();
  const before = w.relay.ctl.upgrades;
  const release = holdRead(w.fake);
  w.wake();
  const agent = w.fake.connectAgent(TAB);
  assert.equal(typeof agent.handle, "function", "the worker listens to the panel straight away");
  agent.handle({ type: "leave" });
  release();
  await sleep(400);
  assert.equal(w.relay.ctl.upgrades, before, "no attempt to go back in");
  assert.equal(w.session(), undefined);
  assert.equal(w.fake.session[KEY], undefined, "and the next worker will not try either");
  assert.ok(ended(agent), "the panel goes away");
});

test("Leave pressed in the popup before the saved rooms are read is not lost", async (t) => {
  const w = await start(t);
  assert.ok(w.fake.session[KEY], "there is a saved room to come back to");
  await w.stop();
  const before = w.relay.ctl.upgrades;
  const release = holdRead(w.fake);
  w.wake();
  const left = w.fake.send({ target: "sync", type: "leave", tabId: TAB });
  release();
  await left;
  await sleep(400);
  assert.equal(w.relay.ctl.upgrades, before);
  assert.equal(w.session(), undefined);
  assert.equal(w.fake.session[KEY], undefined);
});

test("Leave pressed while the rejoin is in flight does not bring the room back", async (t) => {
  const w = await start(t);
  await w.stop();
  const before = w.relay.ctl.upgrades;
  w.relay.ctl.upgradeDelayMs = 120;           // the relay is slow to answer
  w.wake();
  const agent = w.fake.connectAgent(TAB);
  assert.ok(await waitFor(() => w.relay.ctl.upgrades > before), "a rejoin is under way");
  agent.handle({ type: "leave" });
  await sleep(500);
  assert.equal(w.session(), undefined, "no session came back");
  assert.equal(w.relay.liveSockets(), 0, "and no socket is left open");
  assert.equal(w.fake.session[KEY], undefined);
});

test("a tab opened on another room's link during the restore goes to that room only", async (t) => {
  const w = await start(t);
  const other = makeChrome({ name: "friend" });
  const osw = loadSw({ fake: other, scale: SCALE });
  t.after(() => osw.kill());
  const theirs = await other.send({ target: "sync", type: "create", tabId: 9, server: w.relay.url, name: "friend", avatar: "" });
  await w.stop(1);
  const before = w.relay.ctl.upgrades;
  const release = holdRead(w.fake);
  w.wake();
  w.fake.send({ target: "sync", type: "linkJoin", origin: w.relay.url, code: theirs.code }, { tab: { id: TAB } });
  release();
  assert.ok(await waitFor(() => w.session()?.code === theirs.code && w.session().ws.readyState === 1), "in the room of the link");
  await sleep(300);
  assert.equal(w.session().code, theirs.code, "the old room did not take the tab back");
  assert.equal(w.relay.ctl.upgrades - before, 1, "nor was it tried");
  assert.equal(w.fake.session[KEY]?.code, theirs.code, "and the new room is the one saved");
});

test("a page that loads while the rejoin is finishing keeps its panel connected", async (t) => {
  const w = await start(t);
  await w.stop();
  let fresh = null;                           // the old page is gone; the new one attaches when it is injected
  w.fake.flags.onInject = (a) => { if (!fresh && a.files.includes("content.js")) fresh = w.fake.connectAgent(TAB); };
  w.wake();
  assert.ok(await w.back(), "back in the room");
  assert.ok(await waitFor(() => fresh && /back in the room/i.test(notes(fresh))), "the new page is told");
  fresh.handle({ type: "chat", text: "still here" });
  assert.ok(await waitFor(() => fresh.got.some((m) => m.type === "chat" && m.text === "still here")), "and hears the room");
});

test("a tab closed while the worker was stopped is not rejoined", async (t) => {
  const w = await start(t);
  assert.ok(w.fake.session[KEY], "there is a saved room to clean up");
  await w.stop();
  const before = w.relay.ctl.upgrades;
  w.fake.closeTab(TAB);
  w.wake();
  await sleep(300);
  assert.equal(w.relay.ctl.upgrades, before);
  assert.equal(w.session(), undefined);
  assert.equal(w.fake.session[KEY], undefined);
});

test("a room the relay has deleted meanwhile ends after one try and is not saved any more", async (t) => {
  const w = await start(t);
  await w.stop();
  const before = w.relay.ctl.upgrades;
  w.relay.wipe();
  w.wake();
  const agent = w.fake.connectAgent(TAB);
  assert.ok(await waitFor(() => ended(agent)), "the panel is told the room ended");
  assert.match(notes(agent), /reconnecting/i, "after it said it was trying");
  assert.equal(w.relay.ctl.upgrades - before, 1);
  assert.equal(w.session(), undefined);
  assert.equal(w.fake.session[KEY], undefined);
});

test("a worker stopped in the middle of an outage carries on reconnecting", async (t) => {
  const w = await start(t);
  w.relay.ctl.refusing = true;
  w.relay.dropAll();
  await waitFor(() => w.relay.ctl.refused >= 1);
  await w.stop();
  w.relay.ctl.refusing = false;
  w.wake();
  w.fake.connectAgent(TAB);
  assert.ok(await w.back(), "back in the room");
});

test("when the retries run out after a restart the saved room is removed", async (t) => {
  const w = await start(t);
  await w.stop();
  const before = w.relay.ctl.upgrades;
  w.relay.ctl.refusing = true;
  w.wake();
  const agent = w.fake.connectAgent(TAB);
  assert.ok(await waitFor(() => ended(agent), 6000), "ends after the ladder");
  assert.equal(w.relay.ctl.upgrades - before, 8, "the same eight attempts as after a dropped connection");
  assert.equal(w.fake.session[KEY], undefined);
});
