// The "waiting for ..." veil covers the film, so it may only show while the room
// really is waiting. Real extension/ui.js and content.js on a fake DOM. That a
// person who rejoins counts as arrived again is in sw-restart.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { runAgent } from "../mock/page.mjs";

const state = (paused, friend) => ({
  type: "state", offset: 0,
  content: { key: "yt:abc", url: "https://www.youtube.com/watch?v=abc", title: "a song", kind: "youtube" },
  state: { paused, time: 10, at: Date.now(), rate: 1 },
  room: {
    code: "ABCDE", server: "https://relay.test", meId: 1, hostId: 1, locked: false, queue: [],
    members: [
      { id: 1, name: "host", avatar: "", pos: 10, arrived: true, holding: false },
      { id: 2, name: "meera", avatar: "", pos: 0, arrived: true, holding: false, ...friend },
    ],
  },
});
const veiled = (page) => page.findClass("veil").classList.contains("show");

test("a friend who never lands on the video does not keep a veil over a playing one", () => {
  const page = runAgent();
  page.deliver(state(true, { arrived: false }));
  assert.equal(veiled(page), true, "the room is held for them at first");
  page.deliver(state(false, { arrived: false }));
  assert.equal(veiled(page), false, "it is playing, so nobody is being waited for");
});

test("the veil still shows while the room is held for someone buffering, and goes after", () => {
  const page = runAgent();
  page.deliver(state(true, { holding: true }));
  assert.equal(veiled(page), true);
  page.deliver(state(false, { holding: false }));
  assert.equal(veiled(page), false);
});
