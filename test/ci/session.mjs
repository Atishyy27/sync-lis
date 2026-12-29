// A first session in real Chromium, in GitHub Actions only: what a host and a
// friend go through on the page itself. Same mock relay and fixture as
// e2e.mjs, which covers joining, drops and a room that ends.
//
// Each part has a tag and its own room, and a part that crashes does not stop
// the next, so a run against older code shows which parts it fails.
import { startMockRelay } from "../mock/relay-server.mjs";
import { startFixture, launchExt, tabIdFor, createRoom, until, sleep } from "./lib.mjs";

const results = [];
const relay = await startMockRelay();
const fixture = await startFixture();
const A = await launchExt("host");
const B = await launchExt("friend");
const others = [];          // browsers a part starts for itself
let parts = 0;

async function part(tag, fn) {
  const pages = [];
  const check = (name, ok, extra = "") => {
    results.push(`${ok ? "PASS" : "FAIL"}  [${tag}] ${name}${ok ? "" : `  <-- ${extra}`}`);
    console.log(results.at(-1));
    if (!ok) process.exitCode = 1;
  };
  const open = async (who, url) => {
    const page = await who.ctx.newPage();
    pages.push(page);
    await page.goto(url);
    return page;
  };
  parts++;
  try { await fn({ check, open, track: `${fixture.origin}/page.html?part=${parts}` }); }
  catch (e) { check("ran to the end", false, String(e).split("\n")[0]); }
  for (const p of pages) await p.close().catch(() => {});
  await until(() => relay.liveSockets() === 0, 8000);
}

const room = (code) => relay.relay.cache.get(code);
const people = (code) => Object.values(room(code)?.membersMeta || {});
const linkTo = (code) => `${relay.url}/r/${code}`;
const landed = (page, url) => until(() => page.url().startsWith(url), 25000);

// starts a room from a page that is already open
async function startRoom(page) {
  const tab = await tabIdFor(A.sw, page.url());
  const made = await createRoom(A.sw, tab, relay.url, "host");
  if (!made?.code) throw new Error(`no room: ${JSON.stringify(made)}`);
  return made.code;
}

const play = (page, from) => page.evaluate((t) => {
  const a = document.querySelector("audio");
  a.currentTime = t;
  return a.play();
}, from);
const timeOf = (page) => page.evaluate(() => document.querySelector("audio").currentTime);

try {
  await part("name", async ({ check, open, track }) => {
    const code = await startRoom(await open(A, track));
    const sheet = (page) => page.locator(".sheet.show");
    const closed = (page) => until(async () => (await sheet(page).count()) === 0, 3000);

    let page = await open(B, linkTo(code));
    await landed(page, track);
    await sheet(page).waitFor({ timeout: 20000 });
    const box = page.locator("#slMeName");
    await box.click();
    await page.keyboard.type("Asha", { delay: 500 });   // slower than the panel repaints
    check("a name typed slowly stays as typed", (await box.inputValue()) === "Asha", await box.inputValue());
    const face = page.locator("#slFaces button").nth(1);
    const picked = await face.textContent();
    await face.click();
    await sleep(1000);
    check("and after picking a face", (await box.inputValue()) === "Asha", await box.inputValue());
    await box.click();
    await page.keyboard.press("Enter");
    check("enter closes the sheet", await closed(page));
    check("the room has the name", await until(() => people(code).some((m) => m.name === "Asha"), 4000), JSON.stringify(people(code)));

    await page.reload();
    await page.waitForSelector("#sync-lis-root", { state: "attached", timeout: 20000 });
    await sleep(3000);
    check("the next page does not ask again", (await sheet(page).count()) === 0);

    await page.close();
    await until(() => people(code).length === 1, 8000);
    page = await open(B, linkTo(code));
    check("the next join has the name and the face", await until(() => people(code).some((m) => m.name === "Asha" && m.avatar === picked), 25000), JSON.stringify(people(code)));

    // someone who would rather not say
    const C = await launchExt("quiet");
    others.push(C);
    const quiet = await open(C, linkTo(code));
    await landed(quiet, track);
    await sheet(quiet).waitFor({ timeout: 20000 });
    await quiet.locator("#slSheetClose").click();
    await quiet.reload();
    await quiet.waitForSelector("#sync-lis-root", { state: "attached", timeout: 20000 });
    await sleep(3000);
    check("closing the sheet is an answer too", (await sheet(quiet).count()) === 0);
    if (await sheet(quiet).count()) await quiet.locator("#slSheetClose").click();
    if (await quiet.locator(".tab").isVisible()) await quiet.locator(".tab").click();
    await quiet.locator("#slSettings").click();
    await quiet.locator("#slMeName").fill("Ravi");
    await quiet.locator("#slSaveMe").click();
    check("save closes the sheet", await closed(quiet));
    check("and the room has that name", await until(() => people(code).some((m) => m.name === "Ravi"), 4000), JSON.stringify(people(code)));
  });

  await part("position", async ({ check, open, track }) => {
    const pageA = await open(A, track);
    await play(pageA, 20);
    const code = await startRoom(pageA);
    check("the room follows a host who was already playing", await until(() => !room(code).state.paused && room(code).state.time >= 20, 12000), JSON.stringify(room(code).state));

    let lowest = Infinity;
    const watching = setInterval(async () => { lowest = Math.min(lowest, await timeOf(pageA).catch(() => Infinity)); }, 250);
    const pageB = await open(B, linkTo(code));
    await landed(pageB, track);
    check("the friend starts playing", await until(() => pageB.evaluate(() => !document.querySelector("audio").paused), 15000));
    await sleep(6000);
    clearInterval(watching);
    check("the host is never thrown back when the friend joins", lowest >= 19, `the host went to ${lowest}`);
    const gap = Math.abs((await timeOf(pageA)) - (await timeOf(pageB)));
    check("and the friend is where the host is", gap < 2.5, `${gap.toFixed(1)} s apart`);

    const still = await open(A, `${track}&paused`);
    await still.evaluate(() => { document.querySelector("audio").currentTime = 30; });
    const quiet = await startRoom(still);
    check("a host paused in the middle has a room paused in the middle", await until(() => room(quiet).state.paused && Math.abs(room(quiet).state.time - 30) < 1, 12000), JSON.stringify(room(quiet).state));
  });

  await part("blocked", async ({ check, open, track }) => {
    const pageA = await open(A, track);
    await play(pageA, 5);
    const code = await startRoom(pageA);
    const from = relay.ctl.received.length;
    const cmds = (since) => relay.ctl.received.slice(since).filter((m) => m.type === "syncCmd").map((m) => m.action);

    const C = await launchExt("no-autoplay", { autoplay: false });
    others.push(C);
    const pageC = await open(C, linkTo(code));
    await landed(pageC, track);
    // page.evaluate counts as a click to Chrome, so look without it
    const cdp = await C.ctx.newCDPSession(pageC);
    const look = async (expression) => (await cdp.send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
    const paused = () => look(`document.querySelector("audio").paused`);
    const line = () => look(`document.getElementById("sync-lis-root")?.shadowRoot.querySelector(".askclick.show")?.textContent || ""`);

    check("the friend is told what to do", await until(async () => /click the page/i.test(await line()), 15000), await line());
    await sleep(8000);
    check("chrome did refuse to start the friend's player", (await paused()) === true);
    check("that pauses nobody", !cmds(from).includes("pause") && !(await pageA.evaluate(() => document.querySelector("audio").paused)), cmds(from).join(" "));

    const clicked = relay.ctl.received.length;
    const before = await timeOf(pageA);
    await pageC.mouse.click(300, 500);
    check("one click starts it", await until(async () => (await paused()) === false, 6000));
    await sleep(4000);
    check("the line is gone", (await line()) === "", await line());
    const gap = Math.abs((await timeOf(pageA)) - (await look(`document.querySelector("audio").currentTime`)));
    check("the friend is where the host is", gap < 2.5, `${gap.toFixed(1)} s apart`);
    check("and the host was not moved", cmds(clicked).length === 0 && (await timeOf(pageA)) > before, cmds(clicked).join(" "));
  });

  await part("speed", async ({ check, open, track }) => {
    const rateOf = (page) => page.evaluate(() => document.querySelector("audio").playbackRate);
    const setRate = (page, r) => page.evaluate((x) => { document.querySelector("audio").playbackRate = x; }, r);
    const pageA = await open(A, track);
    await play(pageA, 3);
    const code = await startRoom(pageA);
    await until(() => !room(code).state.paused, 12000);

    await setRate(pageA, 1.25);
    await sleep(5000);
    check("alone, the host keeps the speed they chose", (await rateOf(pageA)) === 1.25, String(await rateOf(pageA)));
    check("and the room has it", room(code).state.rate === 1.25, JSON.stringify(room(code).state));

    const pageB = await open(B, linkTo(code));
    await landed(pageB, track);
    await until(() => pageB.evaluate(() => !document.querySelector("audio").paused), 15000);
    await setRate(pageA, 1.5);
    // small drift is steered with up to 8 % on top of the room's speed
    check("the friend's player follows a change of speed", await until(async () => Math.abs((await rateOf(pageB)) - 1.5) < 0.13, 8000), String(await rateOf(pageB)));
  });

  // Spotify's page, reduced to what the extension reads: a player bar that opens
  // with the visitor's own last song, and the page's own play button.
  await part("spotify", async ({ check, open }) => {
    const pageFor = (own, playing) => `<!doctype html><title>Spotify</title><main>
      <div data-testid="action-bar-row"><button data-testid="play-button">Play</button></div></main>
      <div data-testid="now-playing-bar"><a href="/track/${own}">${own}</a></div>
      <button data-testid="control-button-playpause" aria-label="${playing ? "Pause" : "Play"}"></button>
      <span data-testid="playback-position">0:00</span><span data-testid="playback-duration">9:00</span>
      <script>
        const el = (id) => document.querySelector('[data-testid="' + id + '"]');
        const main = el("control-button-playpause");
        let at = 0;
        main.onclick = () => main.setAttribute("aria-label", main.getAttribute("aria-label") === "Play" ? "Pause" : "Play");
        el("play-button").onclick = () => setTimeout(() => {   // it has to load
          const id = location.pathname.split("/").pop(), a = el("now-playing-bar").firstChild;
          a.href = "/track/" + id; a.textContent = id; at = 0;
          main.setAttribute("aria-label", "Pause");
        }, 1500);
        setInterval(() => {
          if (main.getAttribute("aria-label") === "Pause") at++;
          el("playback-position").textContent = Math.floor(at / 60) + ":" + String(at % 60).padStart(2, "0");
        }, 1000);
      </script>`;
    const site = "https://open.spotify.com/**";
    const serve = (who, own, playing) => who.ctx.route(site, (r) => r.fulfill({ contentType: "text/html", body: pageFor(own, playing) }));
    await serve(A, "ROOM", true);
    await serve(B, "OWN", false);

    const pageA = await open(A, "https://open.spotify.com/track/ROOM");
    const code = await startRoom(pageA);
    await until(() => room(code).content?.key === "sp:track:ROOM", 8000);
    const pageB = await open(B, linkTo(code));
    check("the friend is taken to the room's song", await landed(pageB, "https://open.spotify.com/track/ROOM"), pageB.url());
    const bar = () => pageB.evaluate(() => document.querySelector('[data-testid="now-playing-bar"] a').textContent);
    check("which starts in their player", await until(async () => (await bar()) === "ROOM", 10000), await bar());
    await sleep(3000);
    check("and the room stays on it", room(code).content?.key === "sp:track:ROOM", JSON.stringify(room(code).content));
    await A.ctx.unroute(site);
    await B.ctx.unroute(site);
  });
} finally {
  for (const b of [A, B, ...others]) await b.ctx.close().catch(() => {});
  await relay.close();
  await fixture.close();
}
console.log(`\n${results.filter((r) => r.startsWith("PASS")).length}/${results.length} checks passed`);
process.exit(process.exitCode || 0);
