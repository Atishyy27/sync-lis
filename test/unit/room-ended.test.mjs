// When a room ends without the person leaving it, the panel says why instead of
// just disappearing. First what the service worker sends (real extension/sw.js,
// mock relay, timers scaled down 50x), then what the page shows (real
// extension/ui.js and content.js on a fake DOM).
import test from "node:test";
import assert from "node:assert/strict";
import { startMockRelay, waitFor } from "../mock/relay-server.mjs";
import { makeChrome, loadSw } from "../mock/chrome.mjs";
import { runAgent } from "../mock/page.mjs";

const TAB = 1;

async function start(t) {
  const relay = await startMockRelay();
  const fake = makeChrome();
  const sw = loadSw({ fake, scale: 50 });
  t.after(async () => { sw.kill(); await relay.close(); });
  const made = await fake.send({ target: "sync", type: "create", tabId: TAB, server: relay.url, name: "host", avatar: "" });
  assert.ok(made && made.code, `room created: ${JSON.stringify(made)}`);
  const agent = fake.connectAgent(TAB);
  const ended = (ms = 3000) => waitFor(() => agent.got.find((m) => m.type === "ended"), ms);
  return { relay, fake, agent, ended };
}

test("sw: a room the relay no longer has ends with that reason", async (t) => {
  const { relay, ended } = await start(t);
  relay.dropAll();
  relay.wipe();
  const msg = await ended();
  assert.ok(msg, "the panel is told");
  assert.equal(msg.text, "This room has ended: the server no longer has it open.");
});

test("sw: running out of retries ends with that reason", async (t) => {
  const { relay, ended } = await start(t);
  relay.ctl.refusing = true;
  relay.dropAll();
  const msg = await ended(6000);
  assert.ok(msg, "the panel is told");
  assert.equal(msg.text, "You are out of the room: the connection was lost and did not come back.");
});

test("sw: a page the agent cannot be put back into ends with that reason", async (t) => {
  const { relay, fake, ended } = await start(t);
  fake.flags.failInject = true;
  relay.dropAll();
  const msg = await ended();
  assert.ok(msg, "the panel is told");
  assert.equal(msg.text, "You are out of the room: sync-lis cannot run on this page.");
});

test("sw: leaving is the person's own doing and needs no reason", async (t) => {
  const { agent, ended } = await start(t);
  agent.handle({ type: "leave" });
  const msg = await ended();
  assert.ok(msg, "the panel still goes away");
  assert.ok(!msg.text, `no sentence, got ${msg.text}`);
});

const STATE = {
  type: "state", content: null, offset: 0,
  state: { paused: true, time: 0, at: 0, rate: 1 },
  room: {
    code: "ABCDE", server: "https://relay.test", meId: 1, hostId: 1, locked: false, queue: [],
    members: [{ id: 1, name: "host", avatar: "", pos: 0, arrived: true }],
  },
};
const WHY = "This room has ended: the server no longer has it open.";

test("page: the panel is replaced by the sentence, and dismiss removes it", () => {
  const page = runAgent();
  page.deliver(STATE);
  assert.ok(page.find("sync-lis-root"), "the panel is up");
  page.deliver({ type: "ended", text: WHY });
  assert.equal(page.find("sync-lis-root"), null, "the panel is gone");
  const note = page.find("sync-lis-ended");
  assert.ok(note, "the notice is there in its place");
  assert.equal(page.find("slEndedText").textContent, WHY);
  assert.equal(note.all().filter((e) => e.tagName === "BUTTON").length, 1, "dismiss is the only button");
  page.find("slEndedClose").onclick();
  assert.equal(page.find("sync-lis-ended"), null, "dismissed");
});

test("page: ending twice shows one notice, and joining a room clears it", () => {
  const page = runAgent();
  page.deliver(STATE);
  page.deliver({ type: "ended", text: WHY });
  page.deliver({ type: "ended", text: WHY });
  assert.ok(page.find("sync-lis-ended"), "the notice is there");
  page.deliver(STATE);
  assert.equal(page.find("sync-lis-ended"), null, "no old news next to a live room");
  assert.ok(page.find("sync-lis-root"), "the panel is back");
});

test("page: leaving shows nothing", () => {
  const page = runAgent();
  page.deliver(STATE);
  page.deliver({ type: "ended", text: null });
  assert.equal(page.find("sync-lis-root"), null);
  assert.equal(page.find("sync-lis-ended"), null);
});
