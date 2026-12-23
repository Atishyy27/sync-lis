// One tab, one room after another, without reloading the page: the page keeps
// the port it opened, so every new room has to find it. Also with a stopped
// service worker in between, since the restore touches the same state.
// Real extension/sw.js on the mock relay (timers scaled down 50x), then the
// real content.js and popup.js on a fake DOM.
import test from "node:test";
import assert from "node:assert/strict";
import { startMockRelay, waitFor } from "../mock/relay-server.mjs";
import { makeChrome, loadSw } from "../mock/chrome.mjs";
import { runAgent, runPopup, audio, settle } from "../mock/page.mjs";

const SCALE = 50;
const TAB = 1;
const KEY = `room:${TAB}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const YT = { type: "content", key: "yt:abc", url: "https://www.youtube.com/watch?v=abc", title: "a song", kind: "youtube", time: 0 };
const shows = (agent, code) => agent.got.some((m) => m.type === "state" && m.room.code === code);
const ended = (agent) => agent.got.filter((m) => m.type === "ended").length;

async function start(t) {
  const relay = await startMockRelay();
  const fake = makeChrome();
  const w = { relay, fake, sw: loadSw({ fake, scale: SCALE }) };
  t.after(async () => { w.sw.kill(); await relay.close(); });
  w.open = async (server = relay.url) => {
    const made = await fake.send({ target: "sync", type: "create", tabId: TAB, server, name: "host", avatar: "" });
    assert.ok(made && made.code, `room created: ${JSON.stringify(made)}`);
    return made.code;
  };
  w.session = () => w.sw.sessions().get(TAB);
  w.restart = async () => {
    w.sw.kill();
    assert.ok(await waitFor(() => relay.liveSockets() === 0), "the worker's socket died with it");
    w.sw = loadSw({ fake, scale: SCALE });
  };
  return w;
}

test("leave, then start again on the same page: the panel comes back for the new room", async (t) => {
  const w = await start(t);
  await w.open();
  const agent = w.fake.connectAgent(TAB);
  agent.handle({ type: "leave" });
  const code = await w.open();
  assert.ok(await waitFor(() => shows(agent, code)), "the page that was already there gets the new room's state");
  agent.handle(YT);
  assert.ok(await waitFor(() => w.session().content?.key === "yt:abc"), "and what it plays reaches the new room");
});

test("a page that attached while its tab was in no room is not forgotten", async (t) => {
  const w = await start(t);
  const agent = w.fake.connectAgent(TAB);
  assert.ok(await waitFor(() => ended(agent) === 1), "no room, so no panel");
  const code = await w.open();
  assert.ok(await waitFor(() => shows(agent, code)), "it hears of the room that starts later");
  agent.handle({ type: "chat", text: "hello" });
  assert.ok(await waitFor(() => agent.got.some((m) => m.type === "chat" && m.text === "hello")), "and can talk to it");
});

test("the room's conversation is replayed after its state, which is what mounts the panel", async (t) => {
  const w = await start(t);
  await w.open();
  w.fake.connectAgent(TAB).handle({ type: "chat", text: "hello" });
  await waitFor(() => w.session().history.some((h) => h.text === "hello"));
  const fresh = w.fake.connectAgent(TAB);     // the page navigated: a new agent attaches
  const types = fresh.got.map((m) => m.type);
  assert.ok(types.includes("history"));
  assert.ok(types.indexOf("state") !== -1 && types.indexOf("state") < types.indexOf("history"), `got ${types}`);
});

test("restored after a worker stop, left, started again: the panel follows", async (t) => {
  const w = await start(t);
  const first = await w.open();
  await w.restart();
  const agent = w.fake.connectAgent(TAB);
  assert.ok(await waitFor(() => w.session()?.ws.readyState === 1 && shows(agent, first)), "restored");
  agent.handle({ type: "leave" });
  assert.equal(ended(agent), 1);
  const second = await w.open();
  assert.ok(await waitFor(() => shows(agent, second)), "the new room is shown on the same page");
  await sleep(300);
  assert.equal(w.session().code, second);
  assert.equal(w.fake.session[KEY].code, second, "and it is the one saved");
  assert.ok(await waitFor(() => w.relay.liveSockets() === 1), "one connection");
});

test("Leave and Start pressed during the restore: only the new room is joined, and the panel shows it", async (t) => {
  const w = await start(t);
  const first = await w.open();
  let release;
  w.fake.flags.sessionRead = new Promise((r) => { release = r; });
  await w.restart();
  const before = w.relay.ctl.upgrades;
  const agent = w.fake.connectAgent(TAB);
  agent.handle({ type: "leave" });
  const opening = w.open();
  release();
  const second = await opening;
  assert.notEqual(second, first);
  assert.ok(await waitFor(() => shows(agent, second)), "the panel is on the new room");
  await sleep(400);
  assert.equal(w.relay.ctl.upgrades - before, 1, "the old room was not tried");
  assert.equal(w.session().code, second);
  assert.equal(w.fake.session[KEY].code, second);
});

test("a rejoin that fails after the tab moved to another room does not close that room's panel", async (t) => {
  const w = await start(t);
  const other = await startMockRelay();       // the new room is on a relay that works
  t.after(() => other.close());
  await w.open();
  const agent = w.fake.connectAgent(TAB);
  w.relay.ctl.upgradeDelayMs = 150;           // the old relay is slow, and then says no
  w.relay.ctl.refusing = true;
  const tried = w.relay.ctl.upgrades;
  w.relay.dropAll();
  assert.ok(await waitFor(() => w.relay.ctl.upgrades > tried), "a rejoin is in flight");
  const code = await w.open(other.url);
  assert.ok(await waitFor(() => shows(agent, code)), "the panel is on the new room");
  assert.ok(await waitFor(() => w.relay.ctl.refused >= 1), "the old attempt has failed by now");
  await sleep(300);
  assert.equal(ended(agent), 0, "nobody told the panel to go");
  assert.equal(w.session().code, code);
});

const STATE = {
  type: "state", content: null, offset: 0,
  state: { paused: true, time: 0, at: 0, rate: 1 },
  room: {
    code: "ABCDE", server: "https://relay.test", meId: 1, hostId: 1, locked: false, queue: [],
    members: [{ id: 1, name: "host", avatar: "", pos: 0, arrived: true }],
  },
};

test("page: what is playing is announced again to the next room, and to no room in between", () => {
  const page = runAgent({ media: [audio()] });
  const told = () => page.sent.filter((m) => m.type === "content").length;
  page.tick();
  assert.equal(told(), 0, "not in a room yet");
  page.deliver(STATE);
  page.tick();
  page.tick();
  assert.equal(told(), 1, "announced once");
  page.deliver({ type: "ended", text: null });
  page.tick();
  assert.equal(told(), 1, "nobody to tell after leaving");
  page.deliver(STATE);
  page.tick();
  assert.equal(told(), 2, "the next room hears it");
});

test("popup: a double click on Start asks for one room", async () => {
  let answer;
  const popup = await runPopup({ reply: () => new Promise((r) => { answer = r; }) });
  popup.get("createBtn").click();
  popup.get("createBtn").click();
  await settle();
  popup.get("createBtn").click();
  popup.get("joinBtn").click();
  await settle();
  assert.equal(popup.asked.filter((m) => m.type === "create").length, 1);
  assert.equal(popup.get("joinBtn").disabled, true, "Join is closed too while it runs");
  answer({ code: "ABCDE" });
  await settle();
  assert.equal(popup.closed.length, 1, "in the room, done");
});

test("popup: after a failure Start works again, after a success it does not", async () => {
  const replies = [{ error: "Couldn't reach the relay." }, { code: "ABCDE" }, { code: "FGHJK" }];
  const popup = await runPopup({ reply: () => replies.shift(), clipboard: false });
  popup.get("createBtn").click();
  await settle();
  assert.equal(popup.get("err").textContent, "Couldn't reach the relay.");
  popup.get("createBtn").click();
  await settle();
  assert.equal(popup.get("linkBox").value.endsWith("/r/ABCDE"), true, "second try made the room; copying failed, so the link is shown");
  popup.get("createBtn").click();
  await settle();
  assert.equal(popup.asked.filter((m) => m.type === "create").length, 2, "no second room while the popup stays open");
});
