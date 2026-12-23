// The microphone never outlives the room it was opened for: every way a session
// can end closes it, also when the service worker was stopped in between, and
// nobody else's call can open it. Real extension/sw.js on the mock relay, with a
// fake offscreen document that knows whether its mic is open (test/mock/chrome.mjs).
// Timers are scaled down 50x.
import test from "node:test";
import assert from "node:assert/strict";
import { startMockRelay, waitFor } from "../mock/relay-server.mjs";
import { makeChrome, loadSw } from "../mock/chrome.mjs";

const SCALE = 50;
const TAB = 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// a host who is talking
async function talking(t) {
  const relay = await startMockRelay();
  const fake = makeChrome();
  const w = { relay, fake, sw: loadSw({ fake, scale: SCALE }) };
  t.after(async () => { w.sw.kill(); await relay.close(); });
  w.open = () => fake.send({ target: "sync", type: "create", tabId: TAB, server: relay.url, name: "host", avatar: "" });
  const made = await w.open();
  assert.ok(made && made.code, `room created: ${JSON.stringify(made)}`);
  w.code = made.code;
  w.agent = fake.connectAgent(TAB);
  w.agent.handle({ type: "voice", on: true });
  assert.ok(await waitFor(() => w.agent.got.some((m) => m.type === "voiceState" && m.on)), "voice is on");
  assert.equal(fake.voice.open, true, "and the mic is open");
  w.session = () => w.sw.sessions().get(TAB);
  // the relay telling this tab something
  w.tell = (m) => w.session().ws.onmessage({ data: JSON.stringify(m) });
  w.stop = async () => {
    w.sw.kill();
    assert.ok(await waitFor(() => relay.liveSockets() === 0), "the worker's socket died with it");
    assert.equal(fake.voice.open, true, "the offscreen document does not notice");
  };
  w.wake = () => { w.sw = loadSw({ fake, scale: SCALE }); w.agent = fake.connectAgent(TAB); };
  return w;
}

const closes = (w, ms = 3000) => waitFor(() => !w.fake.voice.open, ms);

const ENDS = {
  "Leave in the panel": (w) => { w.agent.handle({ type: "leave" }); },
  "Leave in the popup": (w) => w.fake.send({ target: "sync", type: "leave", tabId: TAB }),
  "closing the tab": (w) => { w.fake.closeTab(TAB); },
  "the relay no longer having the room": (w) => { w.relay.dropAll(); w.relay.wipe(); },
  "the relay staying dead": (w) => { w.relay.ctl.refusing = true; w.relay.dropAll(); },
  "a rejoin onto a page that cannot be scripted": (w) => { w.fake.flags.failInject = true; w.relay.dropAll(); },
};

for (const [how, end] of Object.entries(ENDS)) {
  test(`mic: ${how} closes it`, async (t) => {
    const w = await talking(t);
    await end(w);
    assert.ok(await closes(w, 6000), "the mic is closed");
    assert.equal(w.session(), undefined, "and the session is over");
  });
}

test("mic: opening another room's link closes it", async (t) => {
  const w = await talking(t);
  const other = makeChrome({ name: "friend" });
  const osw = loadSw({ fake: other, scale: SCALE });
  t.after(() => osw.kill());
  const theirs = await other.send({ target: "sync", type: "create", tabId: 9, server: w.relay.url, name: "friend", avatar: "" });
  w.fake.send({ target: "sync", type: "linkJoin", origin: w.relay.url, code: theirs.code }, { tab: { id: TAB } });
  assert.ok(await waitFor(() => w.session()?.code === theirs.code), "in the other room");
  assert.equal(w.fake.voice.open, false);
});

test("mic: starting another room over this one closes it", async (t) => {
  const w = await talking(t);
  const made = await w.open();
  assert.notEqual(made.code, w.code);
  assert.equal(w.fake.voice.open, false);
});

const RESTORES = {
  "the tab was closed meanwhile": (w) => { w.fake.closeTab(TAB); w.wake(); },
  "the relay deleted the room": (w) => { w.relay.wipe(); w.wake(); },
  "the relay stays dead": (w) => { w.relay.ctl.refusing = true; w.wake(); },
  "the page can no longer be scripted": (w) => { w.fake.flags.failInject = true; w.wake(); },
  "the saved rooms cannot be read": (w) => {
    w.fake.flags.sessionRead = Promise.reject(new Error("storage failed"));
    w.wake();
  },
  "the person leaves during the restore": (w) => { w.wake(); w.agent.handle({ type: "leave" }); },
};

for (const [why, wake] of Object.entries(RESTORES)) {
  test(`mic: after a worker stop, closed when the room does not come back because ${why}`, async (t) => {
    const w = await talking(t);
    await w.stop();
    await wake(w);
    assert.ok(await closes(w, 6000), "the mic is closed");
    assert.equal(w.fake.session.voice, undefined, "and no later worker thinks someone is talking");
  });
}

test("mic: Leave while it is still opening closes it as soon as it is open", async (t) => {
  const w = await talking(t);
  w.agent.handle({ type: "voice", on: false });
  assert.equal(w.fake.voice.open, false, "off again");
  let opened;
  w.fake.flags.voiceJoin = new Promise((r) => { opened = r; });   // Chrome is still opening the mic
  w.agent.handle({ type: "voice", on: true });
  await waitFor(() => w.fake.voice.sent.at(-1).type === "join");
  w.agent.handle({ type: "leave" });
  opened();
  await sleep(50);
  assert.equal(w.fake.voice.open, false);
});

test("mic: a call from someone else does not open it while voice is off", async (t) => {
  const w = await talking(t);
  const offer = { type: "syncSignal", from: 7, data: { sdp: { type: "offer", sdp: "x" } } };
  w.tell(offer);
  assert.equal(w.fake.voice.sent.at(-1).type, "signal", "with voice on the call goes through");
  w.agent.handle({ type: "voice", on: false });
  assert.equal(w.fake.voice.open, false);
  w.tell(offer);
  await sleep(20);
  assert.equal(w.fake.voice.open, false, "with voice off it does not");
});

test("mic: the next room does not dial anyone by itself", async (t) => {
  const w = await talking(t);
  w.agent.handle({ type: "leave" });
  await w.open();
  await waitFor(() => w.session().members.length === 1);
  const before = w.fake.voice.sent.length;
  w.tell({
    type: "syncState", now: Date.now(), state: { paused: true, time: 0, at: 0, rate: 1 }, content: null, hostId: 1, locked: false, queue: [],
    members: [{ id: w.session().meId, name: "host" }, { id: 99, name: "meera", voice: true }],
  });
  await sleep(20);
  assert.equal(w.fake.voice.sent.length, before, "voice was not asked for here");
});

test("mic: stays open through a drop, and a worker stop, that the room survives", async (t) => {
  const w = await talking(t);
  const first = w.session();
  w.relay.dropAll();
  assert.ok(await waitFor(() => w.session() !== first && w.session()?.ws.readyState === 1), "back after a drop");
  assert.equal(w.fake.voice.open, true);
  await w.stop();
  w.wake();
  assert.ok(await waitFor(() => w.session()?.ws.readyState === 1), "back after a stop");
  assert.equal(w.fake.voice.open, true);
  w.agent.handle({ type: "leave" });
  assert.equal(w.fake.voice.open, false, "and leaving still closes it");
});
