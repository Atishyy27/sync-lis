// Browser end to end, in GitHub Actions only: real Chromium with the unpacked
// extension loaded, talking to the mock relay (the real worker code on a fake
// Durable Object runtime) on 127.0.0.1. No network, no wrangler.
//
// Product-team flows: host starts a room, friend clicks the link and lands on
// the same track, play and pause carry over. Changed flows: reconnect after a
// drop, a held empty room, a reddit-shaped page, a stopped service worker, the
// reason shown when a room ends. QA: 360 px invite page.
import { chromium } from "playwright";
import { startMockRelay } from "../mock/relay-server.mjs";
import { startFixture, launchExt, tabIdFor, sessionOf, panelLines, createRoom, stopWorker, until, sleep } from "./lib.mjs";

const results = [];
const check = (name, ok, extra = "") => {
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  <-- ${extra}`}`);
  console.log(results.at(-1));
  if (!ok) process.exitCode = 1;
};

const relay = await startMockRelay();
const fixture = await startFixture();
const A = await launchExt("host");
const B = await launchExt("guest");
let plain;
console.log("two browsers up with the extension loaded; relay", relay.url, "fixture", fixture.origin);

try {
  // ---- host: open a track, start a room ----
  const pageA = await A.ctx.newPage();
  await pageA.goto(`${fixture.origin}/page.html`);
  await pageA.waitForSelector("audio");
  const tabA = await tabIdFor(A.sw, fixture.origin);
  const created = await createRoom(A.sw, tabA, relay.url, "host");
  check("room created from a real browser", !!created && /^[A-Z0-9]{5}$/.test(created.code || ""), JSON.stringify(created));
  const code = created.code;
  check("panel injected on the host page", await until(() => pageA.evaluate(() => !!document.getElementById("sync-lis-root"))));

  // ---- friend: click the invite link (served by the relay, not the default host) ----
  const pageB = await B.ctx.newPage();
  await pageB.goto(`${relay.url}/r/${code}`);
  check("the friend's tab lands on the host's track", await until(() => pageB.url().startsWith(`${fixture.origin}/page.html`) && pageB.$("audio"), 25000), pageB.url());
  check("panel injected on the friend's page", await until(() => pageB.evaluate(() => !!document.getElementById("sync-lis-root"))));
  check("two people in the room", await until(async () => (await sessionOf(A.sw, tabA))?.members === 2));

  // ---- transport ----
  await pageA.evaluate(() => document.querySelector("audio").play());
  check("host plays, the friend's player plays", await until(() => pageB.evaluate(() => !document.querySelector("audio").paused), 12000));
  await pageA.evaluate(() => document.querySelector("audio").pause());
  check("host pauses, the friend's player pauses", await until(() => pageB.evaluate(() => document.querySelector("audio").paused), 12000));

  // ---- change 2: the connection drops, the host keeps trying and comes back ----
  relay.ctl.refusing = true;
  relay.dropAll();
  check("panel says it is reconnecting", await until(async () => (await panelLines(pageA) || []).some((l) => /reconnecting/i.test(l)), 8000), JSON.stringify(await panelLines(pageA)));
  await sleep(2500);                      // the first retry (1.5 s) fails against a down relay
  relay.ctl.refusing = false;
  check("host is back in the same room", await until(async () => (await sessionOf(A.sw, tabA))?.code === code && (await sessionOf(A.sw, tabA))?.ws === 1, 25000), JSON.stringify(await sessionOf(A.sw, tabA)));
  check("panel says it is back", await until(async () => (await panelLines(pageA) || []).some((l) => /back in the room/i.test(l)), 8000));
  check("the panel never went away", !!(await panelLines(pageA)));

  // ---- change 3: a page shaped like a room link on another site ----
  const before = fixture.stats.upgrades;
  await pageA.goto(`${fixture.origin}/r/funny`);
  await sleep(2500);
  check("a reddit-shaped page opens no connection to that site", fixture.stats.upgrades === before, `upgrades ${fixture.stats.upgrades - before}`);
  check("and the host is still in the room", (await sessionOf(A.sw, tabA))?.code === code && (await sessionOf(A.sw, tabA))?.ws === 1);

  // ---- the friend's service worker is stopped mid-room and the session comes back ----
  const said = async (re) => (await panelLines(pageB) || []).filter((l) => re.test(l)).length;
  const lost = await said(/reconnecting/i), returned = await said(/back in the room/i);
  const seen = relay.ctl.received.length;
  const since = (type) => relay.ctl.received.slice(seen).filter((m) => m.type === type);
  await stopWorker(B.ctx);
  check("stopping the worker takes the friend's connection down", await until(() => relay.liveSockets() === 1, 8000, 20), `sockets ${relay.liveSockets()}`);
  check("the next worker joins the same room by itself", await until(() => since("syncJoin").some((m) => m.code === code) && relay.liveSockets() === 2, 20000), JSON.stringify(since("syncJoin")));
  check("one join, not two", since("syncJoin").length === 1, JSON.stringify(since("syncJoin")));
  check("the panel says it lost the room and got it back", await until(async () => (await said(/reconnecting/i)) > lost && (await said(/back in the room/i)) > returned, 8000), JSON.stringify(await panelLines(pageB)));
  check("nobody is told to wait for the friend", await until(() => pageB.evaluate(() => {
    const r = document.getElementById("sync-lis-root");
    return !!r && !r.shadowRoot.querySelector(".veil").classList.contains("show");
  }), 8000));
  await pageB.evaluate(() => document.querySelector("audio").play());
  check("the friend's player still drives the room", await until(() => since("syncCmd").some((m) => m.action === "play"), 8000), JSON.stringify(since("syncCmd")));

  // ---- change 1: everyone leaves, the room is held, the invite page says so ----
  await pageA.close();
  await pageB.close();
  check("relay has no sockets left", await until(() => relay.liveSockets() === 0, 8000));
  const browser = await chromium.launch();
  plain = browser;
  const invite = await browser.newPage({ viewport: { width: 360, height: 640 } });   // no extension in this browser
  await invite.goto(`${relay.url}/r/${code}`);
  const text = await invite.evaluate(() => document.body.innerText);
  check("invite page of the held room says nobody is inside", /nobody inside right now/i.test(text), text.slice(0, 200));
  check("invite page has no horizontal scroll at 360 px", await invite.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  const C = await launchExt("late");
  const pageC = await C.ctx.newPage();
  await pageC.goto(`${relay.url}/r/${code}`);
  check("a late friend still gets into the held room", await until(() => relay.liveSockets() === 1, 15000));

  // ---- the relay forgets the room: the panel says why it goes, and can be dismissed ----
  check("the late friend has a panel", await until(() => pageC.url().startsWith(`${fixture.origin}/page.html`) && pageC.evaluate(() => !!document.getElementById("sync-lis-root")), 25000), pageC.url());
  relay.dropAll();
  relay.wipe();
  const reason = () => pageC.evaluate(() => document.getElementById("sync-lis-ended")?.shadowRoot.querySelector("#slEndedText").textContent || null);
  check("the panel is replaced by the reason", await until(async () => /this room has ended/i.test(await reason() || ""), 15000), String(await reason()));
  await pageC.click("#slEndedClose", { timeout: 5000 }).catch((e) => console.log(String(e)));
  check("dismiss removes it", await pageC.evaluate(() => !document.getElementById("sync-lis-ended") && !document.getElementById("sync-lis-root")));

  // ---- another room on the same page, which was never reloaded ----
  const again = await createRoom(C.sw, await tabIdFor(C.sw, fixture.origin), relay.url, "late");
  check("a new room starts on the same page", !!again && /^[A-Z0-9]{5}$/.test(again.code || ""), JSON.stringify(again));
  check("and the panel comes back for it", !!again?.code && await until(() => pageC.evaluate((c) =>
    document.getElementById("sync-lis-root")?.shadowRoot.querySelector("#slPcode").textContent === c, again.code), 8000));
  check("the new room hears what the page has on", await until(() => relay.ctl.received.filter((m) => m.type === "syncContent").at(-1)?.url === pageC.url()
    && relay.relay.cache.get(again.code)?.content?.url === pageC.url(), 8000));
  await C.ctx.close();
} catch (e) {
  console.log("run crashed:", e);
  process.exitCode = 1;
} finally {
  await A.ctx.close().catch(() => {});
  await B.ctx.close().catch(() => {});
  await plain?.close().catch(() => {});
  await relay.close();
  await fixture.close();
}
console.log(`\n${results.filter((r) => r.startsWith("PASS")).length}/${results.length} checks passed`);
process.exit(process.exitCode || 0);
