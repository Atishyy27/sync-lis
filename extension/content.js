// sync-lis agent — injected into the tab being watched together.
// Three jobs now: (1) report what this tab is playing and when someone drives
// it, (2) reconcile this tab against the room's state, (3) drive the on-page
// panel (ui.js) — there is no separate side-panel connection any more, this
// is the only port for the whole room.
//
// Design rules:
//   1. Reconcile against STATE, idempotently — echoes become no-ops.
//   2. Small drift is fixed with playbackRate nudges, not visible seeks.
//   3. Ads are a hold: never sync during one, resync when it ends.
//   4. Site quirks live in adapters, not in the sync logic.

(() => {
  if (window.__syncLisAgent) return;
  window.__syncLisAgent = true;

  const host = location.hostname;

  // ---------- helpers ----------

  const mmss = (text) => {
    const parts = String(text || "").trim().split(":").map(Number);
    if (parts.some(isNaN) || !parts.length) return null;
    return parts.reduce((acc, p) => acc * 60 + p, 0);
  };

  // React-controlled inputs ignore .value = x; go through the native setter.
  function setRangeValue(input, value) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, String(value));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // Pick the thing that's actually the show: the biggest video on screen,
  // ignoring thumbnails and preview blips. Audio elements are counted too —
  // music sites have no picture, and looking only for <video> made every one
  // of them invisible to us.
  function bestMedia() {
    let best = null, bestScore = 0;
    for (const m of document.querySelectorAll("video,audio")) {
      let score;
      if (m.tagName === "AUDIO") {
        if (!m.currentSrc && !m.src) continue;
        score = 5000; // always loses to a real video, always beats nothing
      } else {
        const r = m.getBoundingClientRect();
        score = r.width * r.height;
        if (score < 200 * 120) continue;
      }
      if (m.duration && m.duration < 45) score /= 10;
      if (!m.paused) score *= 2;
      if (score > bestScore) { best = m; bestScore = score; }
    }
    return best;
  }

  // ---------- a player the browser will not start ----------
  //
  // Chrome refuses to start sound on a page nobody has clicked yet, which is
  // exactly what a friend's page is when the room has just opened it. Such a
  // player is paused without anyone having paused it.
  let blocked = false;
  let playAsked = false;   // we pressed play and have not seen it run yet
  const clickedYet = () => {
    const act = window.navigator && window.navigator.userActivation;
    return !act || act.hasBeenActive;
  };

  // ---------- adapters ----------

  const generic = {
    kind: "generic",
    canRate: true,
    tolerance: 2.5,
    el: () => bestMedia(),
    ready() { return !!this.el(); },
    key() { return location.href.split("#")[0]; },
    url() { return location.href.split("#")[0]; },
    title() { return document.title; },
    isAd() { return false; },
    getTime() { const v = this.el(); return v ? v.currentTime : 0; },
    isPaused() { const v = this.el(); return !v || v.paused; },
    seek(t) { const v = this.el(); if (v) v.currentTime = Math.max(0, t); },
    play() { const v = this.el(); if (v) v.play().catch((e) => { if (e && e.name === "NotAllowedError") blocked = true; }); },
    pause() { const v = this.el(); if (v) v.pause(); },
    setRate(r) { const v = this.el(); if (v) v.playbackRate = r; },
    ensureContent() {},
  };

  const youtube = Object.assign({}, generic, {
    kind: "youtube",
    el: () => document.querySelector("video.html5-main-video") || bestMedia(),
    key() {
      const id = new URLSearchParams(location.search).get("v");
      if (id) return `yt:${id}`;
      const m = location.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]+)/);
      return m ? `yt:${m[1]}` : null;
    },
    url() {
      const k = this.key();
      return k ? `https://www.youtube.com/watch?v=${k.slice(3)}` : location.href;
    },
    title() {
      const h = document.querySelector("#title h1, h1.ytd-watch-metadata");
      return (h ? h.textContent : document.title).replace(/ - YouTube$/, "").trim();
    },
    // an ad plays inside the same <video>; syncing through it drags the room
    isAd() {
      const p = document.querySelector("#movie_player, .html5-video-player");
      return !!(p && p.classList.contains("ad-showing"));
    },
  });

  const netflix = Object.assign({}, generic, {
    kind: "netflix",
    bridgeOk: true,
    key() {
      const m = location.pathname.match(/\/watch\/(\d+)/);
      return m ? `nf:${m[1]}` : null;
    },
    url() {
      const k = this.key();
      return k ? `https://www.netflix.com/watch/${k.slice(3)}` : location.href;
    },
    title() { return document.title.replace(/ - Netflix$/, "").trim(); },
    // Netflix's player overrides direct currentTime writes; drive its own API
    // through the MAIN-world bridge instead, falling back if it's not there.
    seek(t) {
      if (this.bridgeOk) window.postMessage({ source: "sync-lis-agent", action: "seek", time: Math.max(0, t) }, "*");
      else generic.seek.call(this, t);
    },
    play() {
      if (this.bridgeOk) window.postMessage({ source: "sync-lis-agent", action: "play" }, "*");
      else generic.play.call(this);
    },
    pause() {
      if (this.bridgeOk) window.postMessage({ source: "sync-lis-agent", action: "pause" }, "*");
      else generic.pause.call(this);
    },
  });

  // Prime keeps the same URL while an overlay player runs, so the address bar
  // alone cannot tell one episode from the next. The playing asset id (`gti`)
  // is the reliable identity when it's there.
  const prime = Object.assign({}, generic, {
    kind: "prime",
    gti() {
      const q = new URLSearchParams(location.search);
      return q.get("gti") || q.get("asin") || null;
    },
    key() {
      const g = this.gti();
      if (g) return `pv:g:${g}`;
      const m = location.pathname.match(/\/detail\/([A-Z0-9]{8,})/i);
      return m ? `pv:${m[1]}` : null;
    },
    // The asset id is not a path you can navigate to, so it rides along as a
    // parameter. Sending a link built out of it produced a dead page, and the
    // key read back as nothing, which is a recipe for endless bouncing.
    url() {
      const g = this.gti();
      const base = location.origin + location.pathname;
      return g ? `${base}?gti=${encodeURIComponent(g)}` : base;
    },
    // A show's page counts even before anything plays: that page IS where you
    // want the other person to land, and waiting for a media element meant
    // nobody ever followed you onto Prime.
    ready() { return !!this.el() || !!this.key(); },
    title() { return document.title.replace(/\s*[-|]\s*Prime Video.*$/i, "").trim(); },
    // Prime marks its ad breaks on the player container
    isAd() {
      return !!document.querySelector('.adFriendlyControls, [class*="adCountdown"], [data-testid="ad-timer"]');
    },
  });

  // Hotstar (JioHotstar) puts a numeric content id in the watch URL.
  const hotstar = Object.assign({}, generic, {
    kind: "hotstar",
    key() {
      const m = location.pathname.match(/\/(?:shows|movies|sports|clips|episodes?)\/[^/]+\/(\d+)/);
      if (m) return `hs:${m[1]}`;
      const n = location.pathname.match(/\/(\d{6,})/);
      return n ? `hs:${n[1]}` : null;
    },
    url() { return location.href.split("?")[0]; },
    ready() { return !!this.el() || !!this.key(); },
    title() { return document.title.replace(/\s*[-|]\s*(Jio)?Hotstar.*$/i, "").trim(); },
    isAd() {
      return !!document.querySelector('[class*="ad-container"], [class*="adBadge"], [data-testid*="ad-"]');
    },
  });

  // Apple Music does expose a media element, so it behaves like any player.
  // A song is identified by the `i` parameter, not by the album in the path.
  const apple = Object.assign({}, generic, {
    kind: "apple",
    canRate: false, // its player ignores rate changes
    key() {
      const i = new URLSearchParams(location.search).get("i");
      if (i) return `am:song:${i}`;
      const m = location.pathname.match(/\/(album|playlist|station|music-video)\/[^/]+\/([\w.-]+)/);
      return m ? `am:${m[1]}:${m[2]}` : null;
    },
    url() { return location.href.split("#")[0]; },
    title() {
      const t = document.querySelector('[data-testid="player-lcd"] , .web-chrome-playback-lcd__song-name-scroll-inner-text-wrapper');
      const live = t && t.textContent.trim();
      if (live) return live.slice(0, 120);
      return document.title.replace(/\s*[-|]\s*Apple Music.*$/i, "").replace(/^‎/, "").trim();
    },
  });

  // JioSaavn and SoundCloud are ordinary HTML media under the hood; they only
  // needed us to stop ignoring <audio>.
  const saavn = Object.assign({}, generic, {
    kind: "saavn",
    key() {
      const m = location.pathname.match(/\/(song|album|featured|artist)\/[^/]+\/([\w-]+)/);
      return m ? `js:${m[1]}:${m[2]}` : null;
    },
    url() { return location.href.split("?")[0]; },
    title() { return document.title.replace(/\s*[-|]\s*JioSaavn.*$/i, "").trim(); },
  });

  const soundcloud = Object.assign({}, generic, {
    kind: "soundcloud",
    key() {
      const p = location.pathname.replace(/\/+$/, "");
      return /^\/[^/]+\/[^/]+$/.test(p) ? `sc:${p}` : null;
    },
    url() { return `https://soundcloud.com${location.pathname.replace(/\/+$/, "")}`; },
    title() { return document.title.replace(/\s*\|\s*Free Listening on SoundCloud.*$/i, "").trim(); },
  });

  // Spotify's web player has no controllable <video>; everything is DOM.
  // Positions are second-granular, so tolerances are wider and there is no
  // playbackRate to nudge â€” seek-only correction.
  const spotify = {
    kind: "spotify",
    canRate: false,
    tolerance: 3,
    // Being on any Spotify page counts. Requiring the player bar meant an open
    // but idle Spotify announced nothing at all, so nobody followed you there.
    ready() { return !!this.playBtn() || !!this.pageKey(); },
    pageKey() {
      const m = location.pathname.match(/\/(track|album|playlist|artist|episode|show)\/([A-Za-z0-9]+)/);
      return m ? `sp:${m[1]}:${m[2]}` : null;
    },
    playBtn() {
      return document.querySelector('[data-testid="control-button-playpause"]')
        || document.querySelector('button[aria-label="Play"], button[aria-label="Pause"]');
    },
    // The bar is `now-playing-bar` in the live player; the older
    // `now-playing-widget` is kept as a fallback. Looking only for the widget
    // meant we never knew what was playing.
    nowPlayingLink() {
      return document.querySelector('[data-testid="now-playing-bar"] a[href*="/track/"]')
        || document.querySelector('[data-testid="now-playing-widget"] a[href*="/track/"]')
        || document.querySelector('[data-testid="context-item-link"]');
    },
    nowKey() {
      const a = this.nowPlayingLink();
      const m = a && a.getAttribute("href").match(/\/track\/([A-Za-z0-9]+)/);
      return m ? `sp:track:${m[1]}` : null;
    },
    key() { return this.nowKey() || this.pageKey(); }, // whatever page you're on is followable
    url() {
      const k = this.key();
      if (!k) return location.href.split("?")[0];
      const [, kind, id] = k.split(":");
      return `https://open.spotify.com/${kind}/${id}`;
    },
    title() {
      const a = this.nowPlayingLink();
      const artist = document.querySelector('[data-testid="now-playing-bar"] a[href*="/artist/"]')
        || document.querySelector('[data-testid="now-playing-widget"] a[href*="/artist/"]');
      const live = [a && a.textContent, artist && artist.textContent].filter(Boolean).join(" - ");
      if (live) return live;
      const h = document.querySelector("main h1");
      return (h && h.textContent.trim()) || document.title.replace(/ \| Spotify$/, "");
    },
    isAd() {
      const t = this.title().toLowerCase();
      return t.includes("advertisement") || t.includes("spotify ad");
    },
    getTime() {
      const el = document.querySelector('[data-testid="playback-position"]');
      const v = el && mmss(el.textContent);
      return v == null ? 0 : v;
    },
    duration() {
      const el = document.querySelector('[data-testid="playback-duration"]');
      const v = el && mmss(el.textContent);
      return v == null ? 0 : v;
    },
    isPaused() {
      const b = this.playBtn();
      if (!b) return true;
      const label = (b.getAttribute("aria-label") || "").toLowerCase();
      return label.includes("play"); // "Play" shown => currently paused
    },
    seek(t) {
      const dur = this.duration();
      if (!dur) return;
      const frac = Math.min(Math.max(t / dur, 0), 0.999);
      const input = document.querySelector('[data-testid="playback-progressbar"] input[type="range"], input[data-testid="progress-bar"]');
      if (input) {
        const max = Number(input.max) || 100;
        setRangeValue(input, frac * max);
        return;
      }
      // no range input: click the bar at the right fraction
      const bar = document.querySelector('[data-testid="playback-progressbar"], [data-testid="progress-bar"]');
      if (!bar) return;
      const r = bar.getBoundingClientRect();
      const x = r.left + r.width * frac, y = r.top + r.height / 2;
      for (const type of ["pointerdown", "pointerup", "click"]) {
        bar.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y }));
      }
    },
    play() { if (this.isPaused()) { const b = this.playBtn(); if (b) b.click(); } },
    pause() { if (!this.isPaused()) { const b = this.playBtn(); if (b) b.click(); } },
    setRate() {},
    // Landing on /track/<id> shows the track but doesn't start it â€” press the
    // page's own play button so following a partner actually plays the song.
    ensureContent() {
      const want = location.pathname.match(/\/track\/([A-Za-z0-9]+)/);
      if (!want) return;
      if (this.key() === `sp:track:${want[1]}`) return;
      const btn = document.querySelector('[data-testid="action-bar-row"] [data-testid="play-button"], main button[data-testid="play-button"]');
      if (btn) btn.click();
    },
  };

  // music.youtube.com deliberately falls to the YouTube adapter: same player,
  // same ?v= identity, so YouTube Music works for free.
  const adapter =
    /(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(host) ? youtube
    : /(^|\.)netflix\.com$/.test(host) ? netflix
    : /(^|\.)spotify\.com$/.test(host) ? spotify
    : /(^|\.)primevideo\.com$/.test(host) || /(^|\.)amazon\.[a-z.]+$/.test(host) ? prime
    : /(^|\.)hotstar\.com$/.test(host) ? hotstar
    : /(^|\.)music\.apple\.com$/.test(host) ? apple
    : /(^|\.)jiosaavn\.com$|(^|\.)saavn\.com$/.test(host) ? saavn
    : /(^|\.)soundcloud\.com$/.test(host) ? soundcloud
    : generic;

  // lets the adapter table be checked without a browser (see test/adapters.js)
  try { window.__syncLisAdapterProbe = adapter; } catch {}

  if (adapter === netflix) {
    window.addEventListener("message", (e) => {
      if (e.source === window && e.data && e.data.source === "sync-lis-netflix") netflix.bridgeOk = e.data.ok;
    });
  }

  // ---------- sync ----------

  let port = null;
  let state = null;    // { paused, time, at }
  let content = null;  // { key, url, title, kind }
  let offset = 0;      // serverClock - localClock
  let reconciling = false;
  let reconcileTimer = null;
  let reportedKey = null;
  let watched = null;  // the <video> we have listeners on
  let room = null;     // members, host, lock, countdown
  let holding = false;
  let userSeekAt = 0;      // when this person last grabbed the timeline themselves
  let lastSeenPaused = null; // this player's transport as of the last check
  let lastObserved = null;   // where the player was last time we looked
  let lastObservedAt = 0;
  let overToleranceSince = 0; // debounce for hard-seek-only sources (see reconcile)
  let wasAd = false;    // was an ad showing the last time we looked?
  let adEndedAt = 0;    // when isAd() was last seen flip from true to false

  // Whether this player may speak for the room. The room's position is the truth
  // for whoever arrives, so a page earns this per video: it was level with the
  // room once, or it put the video on with nobody else there.
  let settledKey = null;
  let contentSince = 0;      // when the room moved to this video, as seen here
  let lastMeId = null;       // a new id for me means the connection was replaced
  let wasAlone = false;
  let soloToldAt = 0;

  const ui = window.__syncLisUI;

  function tell(msg) {
    try { if (port) port.postMessage(msg); } catch {}
  }

  // "Wait for me": the room holds while this player buffers.
  let holdSince = 0;
  function setHold(next) {
    if (next === holding) return;
    holding = next;
    holdSince = next ? Date.now() : 0;
    tell({ type: "hold", holding });
  }

  function roomRate() {
    return (state && state.rate) || 1;
  }

  function expectedTime() {
    if (!state) return 0;
    if (state.paused) return state.time;
    return state.time + ((Date.now() + offset - state.at) / 1000) * roomRate();
  }

  function beginReconcile() {
    reconciling = true;
    lastObserved = null;   // where the player was before we moved it says nothing now
    clearTimeout(reconcileTimer);
    reconcileTimer = setTimeout(() => { reconciling = false; }, 1200);
  }

  // No `room` yet (state arrived before the first room snapshot) is treated
  // as solo — there is nobody proven present to correct against.
  function soloRoom() {
    if (!room) return true;
    const others = (room.members || []).filter((m) => m.id !== room.meId);
    return others.length === 0;
  }

  // Stricter than soloRoom(): the relay has said that I am here and nobody else
  // is. The member list is empty for a moment after a join, which says nothing.
  function onlyMe() {
    const members = (room && room.members) || [];
    return members.length === 1 && members[0].id === room.meId;
  }

  // Called with every push from the room, before anything acts on it.
  function noteRoom(hadState, keyBefore) {
    const key = content && content.key;
    // the first word from a room, also when this page has been in one before
    if (!hadState) { settledKey = null; lastMeId = null; }
    if (key !== keyBefore) {
      contentSince = Date.now();
      // Only a change this page saw happen counts. Finding a video already in
      // the room is an arrival, also in a held room with nobody inside.
      if (hadState && key && key === reportedKey && onlyMe()) settledKey = key;
    }
    if (!room || !(room.members || []).length) return;
    // Back after a drop. If I was alone before and am alone now, the room only
    // stood still and I am still right. Otherwise it may have moved without me.
    if (lastMeId !== null && room.meId !== lastMeId && !(wasAlone && onlyMe())) {
      settledKey = null;
      contentSince = Date.now();
    }
    lastMeId = room.meId;
    wasAlone = onlyMe();
  }

  // Alone, the room has nothing to correct this player against, but it has to
  // know where the player is: the next person lands on the room's position, and
  // this player is held to it from then on. A relay starts every video at zero.
  function tellPosition(localPaused) {
    const now = Date.now();
    // for a moment after a change of video the player still reads the last one
    if (now - contentSince < 3000) return;
    // every report is a line in the chat, so drift alone does not get many
    if (now - soloToldAt < (localPaused !== state.paused ? 1500 : 10000)) return;
    if (sendCmd(localPaused ? "pause" : "play")) soloToldAt = now;
  }

  // Spotify opens every page with this person's own last song in the player bar.
  // On the room's page that is a leftover, not something they put on for
  // everyone, until the bar shows any other song.
  let leftover = null, landed = false;
  function onLeftover() {
    if (adapter !== spotify || landed) return false;
    const now = adapter.nowKey();
    if (leftover === null) {
      if (!now || !content || !content.key) return false;
      if (now === content.key) { landed = true; return false; }
      if (adapter.pageKey() !== content.key) return false;
      leftover = now;
    }
    if (!now || now === leftover) return true;
    landed = true;
    return false;
  }

  function onRoomContent() {
    // we are on the room's content already if keys match; otherwise the
    // service worker navigates this tab â€” nothing to do here, except on Spotify, where
    // the room's page is open and only its own play button is left to press.
    // Once per try: a second press before the first has taken would stop it.
    if (!onLeftover() || !content.key.startsWith("sp:track:") || reconciling) return;
    blocked = playAsked && !clickedYet();
    playAsked = true;
    beginReconcile();
    adapter.ensureContent();
  }

  // `pushed`: called with a state that has just come from the room. Between
  // pushes `room` may be out of date, and only the relay knows who is here.
  function reconcile(pushed) {
    if (!state || !adapter.ready()) return;
    if (adapter.isAd()) { adapter.setRate(1); return; }  // hold through ads
    // never fight a seek that's still in flight â€” it's about to become the
    // room's new position via the 'seeked' report
    if (watched && (watched.seeking || Date.now() - userSeekAt < 1500)) return;
    if (content && adapter.key() && content.key !== adapter.key()) { onRoomContent(); return; }

    // Did this person change transport themselves? The 'play' event is
    // cancelled outright if anything pauses the video in the same instant â€”
    // including our own correction â€” so intent is detected by comparing state,
    // not by trusting events to arrive.
    const localPaused = adapter.isPaused();
    const wasBlocked = blocked;
    if (!localPaused) blocked = playAsked = false;
    // not every site's play button can say that it was refused
    else if (playAsked && !reconciling && !clickedYet()) blocked = true;
    if (lastSeenPaused === null) {
      lastSeenPaused = localPaused;
    } else if (localPaused !== lastSeenPaused) {
      lastSeenPaused = localPaused;
      if (!reconciling && !blocked && !wasBlocked) {
        sendCmd(localPaused ? "pause" : "play");
        return; // their intent wins this round; the room will confirm it
      }
    }

    // Nobody else is in the room: there is no drift to correct, only a
    // network round-trip's worth of lag between our own reported position and
    // our own live one. Correcting against that echo is exactly what was
    // producing audible seeks and playback-rate wobble while watching alone.
    // The room follows this player instead, for whoever joins next.
    const here = content && content.key && content.key === adapter.key();
    const level = localPaused === state.paused
      && Math.abs(adapter.getTime() - expectedTime()) <= adapter.tolerance;
    if (here && level) settledKey = content.key;
    if (soloRoom()) {
      adapter.setRate(roomRate());
      if (pushed && here && !blocked && !level && settledKey === content.key && onlyMe()) tellPosition(localPaused);
      return;
    }

    // A source with no smooth-correction path (canRate:false — today just
    // Spotify) can only fix drift with a hard, audible seek. Its position
    // reading is also the noisiest one we have: second-granular text that
    // Spotify's own SDK documents as freezing then jumping during a
    // micro-buffer. One noisy sample must not cost an audible seek, so acting
    // requires the SAME over-tolerance reading on back-to-back ticks —
    // exactly what a transient buffering blip will not survive, and exactly
    // what a real, sustained desync will.
    const overTolerance = (t) => {
      if (adapter.canRate) return t; // continuous sources correct smoothly; no need to debounce
      const now = Date.now();
      if (t) {
        if (overToleranceSince === 0) overToleranceSince = now;
        return now - overToleranceSince > 2000;
      }
      overToleranceSince = 0;
      return false;
    };

    const exp = expectedTime();
    if (state.paused) {
      blocked = playAsked = false;   // nothing to start
      if (!localPaused) { beginReconcile(); adapter.pause(); lastSeenPaused = true; }
      if (overTolerance(Math.abs(adapter.getTime() - state.time) > adapter.tolerance)) { beginReconcile(); adapter.seek(state.time); }
      adapter.setRate(1);
      return;
    }
    if (localPaused) {
      beginReconcile();
      // While it is blocked, keep asking, so that a click anywhere is enough,
      // and leave the seeking until it runs.
      if (!blocked && Math.abs(adapter.getTime() - exp) > adapter.tolerance) adapter.seek(exp);
      playAsked = true;
      adapter.play();
      lastSeenPaused = false;
      return;
    }
    const d = adapter.getTime() - exp;
    if (overTolerance(Math.abs(d) > adapter.tolerance)) {
      beginReconcile();
      adapter.seek(exp);
      adapter.setRate(1);
    } else if (!adapter.canRate) {
      // nothing to nudge; small drift is tolerated
    } else if (d > 0.25) {
      adapter.setRate(roomRate() * 0.92);   // nudges ride on top of the room's
    } else if (d < -0.25) {                 // chosen speed, they don't replace it
      adapter.setRate(roomRate() * 1.08);
    } else {
      adapter.setRate(roomRate());
    }
  }

  const counts = { play: 0, pause: 0, seeked: 0, sent: 0, dropped: 0, err: null };

  // True while an ad shows and for a beat after it. Looked at on a timer too:
  // an ad does not always fire an event of its own, and then its end would go
  // unseen.
  function inAd() {
    if (adapter.isAd()) wasAd = true;
    else if (wasAd) { wasAd = false; adEndedAt = Date.now(); }
    return wasAd || Date.now() - adEndedAt < 1500;
  }

  function sendCmd(action, rate) {
    // a player that is not allowed to run speaks for nobody
    if (blocked) { counts.dropped++; return; }
    // YouTube plays an ad inside the SAME <video> element as the real
    // content (see isAd()'s comment). The instant the ad ends, that element
    // is mid-transition back to the resumed position — for a beat, isAd()
    // already reads false while currentTime is still wherever the ad left
    // it (often ~0, as the source reloads). A play/seeked event landing in
    // that exact gap used to broadcast that bogus near-zero position as the
    // room's new state, dragging everyone — including the ad-watcher's own
    // video once it actually resumed — back to the start. Held off for a
    // beat after isAd() is observed flipping false, the same way a seek the
    // user just started is held off in reconcile().
    if (inAd() || reconciling || !port) { counts.dropped++; return; }
    // Never speak for content the room hasn't confirmed yet. If the page has
    // already moved to a new track but the room still shows the old one, a
    // position read right now belongs to nothing the room recognises — this
    // is exactly the gap where a stale time reading (Spotify's transport
    // sometimes lags its own track change by a render or two) gets sent.
    if (content && adapter.key() && content.key !== adapter.key()) { counts.dropped++; return; }
    // Someone who has just arrived is not on the room's position yet, and a page
    // that starts its player by itself looks like a person pressing play at zero.
    // The room places them first. Not for ever, or a player that can never get
    // level would leave its person without controls.
    if (content && content.key && settledKey !== content.key && Date.now() - contentSince < 10000) { counts.dropped++; return; }
    try {
      port.postMessage({ type: "cmd", action, time: adapter.getTime(), key: content && content.key, rate });
      counts.sent++;
      return true;
    } catch (e) {
      counts.err = String(e && e.message || e);
    }
  }

  // report what this tab is playing so everyone else follows
  function reportContent() {
    const arriving = onLeftover();
    if (arriving && !(content && content.key === adapter.pageKey())) return;
    const key = arriving ? content.key : adapter.key();
    if (!key || key === reportedKey || !port) return;
    // Deliberately NOT skipped during an ad. Which video this is, is perfectly
    // known while an ad plays; only the position is meaningless. Waiting for
    // the ad to end left the other person stranded on the previous video.
    // Only pages that actually hold a player may claim the room. Without this
    // a joiner's own landing page (the room link) would announce itself as the
    // content and drag everyone off what they were watching.
    if (!adapter.ready()) return;
    reportedKey = key;
    try {
      port.postMessage({
        type: "content",
        key,
        url: arriving ? content.url : adapter.url(),
        title: arriving ? content.title : adapter.title(),
        kind: adapter.kind,
        // Always zero. A player's reported position lags a track change by a
        // second or so, so carrying it over made every next song start where
        // the last one ended. Position sync catches up on its own.
        time: 0,
      });
    } catch {}
  }

  const onPlay = () => {
    counts.play++;
    lastSeenPaused = false;
    playAsked = false;
    // The click that gets a blocked player going starts it wherever it stood.
    // That is someone catching up with the room, not a place to take it to.
    if (blocked) { blocked = false; reconcile(); return; }
    sendCmd("play");
  };
  const onPause = () => { counts.pause++; lastSeenPaused = true; sendCmd("pause"); };
  const onSeeked = () => {
    counts.seeked++;
    if (state && Math.abs(adapter.getTime() - expectedTime()) > 0.75) sendCmd("seek");
  };
  // reaching the end moves the jam along to the next pick; the end of an ad,
  // which plays in the same element, does not
  const onEnded = () => {
    if (inAd()) return;
    if (state && content) tell({ type: "ended", key: content.key });
  };
  const onWaiting = () => setHold(true);
  const onResumeable = () => setHold(false);
  // A seek the user just started is the truth, not drift to be corrected.
  // 'seeking' fires the moment currentTime is set, well before 'seeked', so
  // without this the correction loop can yank them back mid-scrub.
  const onSeeking = () => { if (!reconciling) userSeekAt = Date.now(); };
  // Someone changing the speed changes it for the room. Our own drift nudges
  // are always a multiple of the room's speed, so they are ignored here.
  const onRateChange = () => {
    if (!watched || !state) return;
    // An ad, and a video that is only just loading, set a speed of their own.
    if (adapter.isAd() || watched.readyState < 1) return;
    const r = watched.playbackRate;
    const base = roomRate();
    if (Math.abs(r - base * 0.92) < 0.01 || Math.abs(r - base * 1.08) < 0.01) return;
    if (Math.abs(r - base) < 0.01) return;
    sendCmd("rate", r);
  };

  // <video>-based sites report transport via events; Spotify is polled instead
  function attachVideo() {
    if (adapter === spotify) return;
    const v = adapter.el();
    if (v === watched) return;
    if (watched) {
      watched.removeEventListener("play", onPlay);
      watched.removeEventListener("pause", onPause);
      watched.removeEventListener("seeked", onSeeked);
      watched.removeEventListener("seeking", onSeeking);
      watched.removeEventListener("ratechange", onRateChange);
      watched.removeEventListener("ended", onEnded);
      watched.removeEventListener("waiting", onWaiting);
      watched.removeEventListener("playing", onResumeable);
      watched.removeEventListener("canplaythrough", onResumeable);
      watched.playbackRate = 1;
    }
    watched = v;
    if (v) {
      v.addEventListener("play", onPlay);
      v.addEventListener("pause", onPause);
      v.addEventListener("seeked", onSeeked);
      v.addEventListener("seeking", onSeeking);
      v.addEventListener("ratechange", onRateChange);
      v.addEventListener("ended", onEnded);
      v.addEventListener("waiting", onWaiting);
      v.addEventListener("playing", onResumeable);
      v.addEventListener("canplaythrough", onResumeable);
    }
  }

  // Spotify has no media events we can trust: poll its transport instead
  let lastPaused = null;
  function pollSpotifyTransport() {
    if (adapter !== spotify || !adapter.ready() || reconciling) return;
    const paused = adapter.isPaused();
    if (lastPaused === null) { lastPaused = paused; return; }
    if (paused !== lastPaused) {
      lastPaused = paused;
      sendCmd(paused ? "pause" : "play");
    }
  }

  function mountUI() {
    if (!ui || ui.root) return;
    ui.mount({
      onSend: (text) => tell({ type: "chat", text }),
      onReact: (emoji) => tell({ type: "react", emoji }),
      onBig: (emoji) => tell({ type: "big", emoji }),
      onSting: (kind) => tell({ type: "sting", kind }),
      onSecret: (text) => tell({ type: "secret", text }),
      onReady: (v) => tell({ type: "ready", ready: v }),
      onLock: (v) => tell({ type: "hostLock", locked: v }),
      onVoice: (v) => tell({ type: "voice", on: v }),
      onMute: (v) => tell({ type: "mute", muted: v }),
      onTyping: () => tell({ type: "typing" }),
      onIdentity: (name, avatar) => tell({ type: "identity", name, avatar }),
      onQueueAdd: (url) => tell({ type: "queueAdd", url }),
      onQueueRemove: (id) => tell({ type: "queueRemove", id }),
      onQueueNext: () => tell({ type: "queueNext" }),
      onLeave: () => tell({ type: "leave" }),
    });
  }

  // The only thing worth interrupting the film for: the room is waiting, and
  // it should be obvious why without looking at the panel.
  function paintStatus() {
    if (!ui || !ui.root || !room) return;
    if (room.countdownAt && room.countdownAt > Date.now()) {
      return ui.countdown(Math.ceil((room.countdownAt - Date.now()) / 1000));
    }
    const waiting = (room.members || []).filter((m) => m.holding || m.arrived === false);
    if (!waiting.length) return ui.hold(null, null, null);

    const names = waiting.map((m) => (m.id === room.meId ? "you" : m.name));
    const why = waiting.some((m) => m.arrived === false)
      ? "still getting there"
      : adapter.isAd() && waiting.some((m) => m.id === room.meId)
        ? "an ad is playing on your side"
        : "their connection is catching up";
    ui.hold("hold on", "waiting for", names.join(" and "), why);
  }

  function connect() {
    port = chrome.runtime.connect({ name: "sync-lis" });
    port.onMessage.addListener((msg) => {
      if (msg.type === "state") {
        const hadState = !!state, keyBefore = content && content.key;
        state = msg.state;
        content = msg.content;
        offset = msg.offset;
        room = msg.room || null;
        noteRoom(hadState, keyBefore);
        mountUI();
        if (ui) ui.renderRoom(state, content, room, offset);
        paintStatus();
        reconcile(true);
      } else if (msg.type === "history") {
        if (ui) {
          ui.resetStream();
          for (const h of msg.items) {
            if (h.type === "syncChat") ui.chat(h.from, h.text, h.videoTime);
            else ui.did(h.text, h.type === "syncNarrate");
          }
          // a freshly opened chat starts at the latest message, not
          // wherever per-message auto-stick timing happened to land it
          ui.scrollToBottom();
        }
      } else if (msg.type === "chat") {
        if (ui) ui.chat(msg.from, msg.text, msg.videoTime);
      } else if (msg.type === "narrate") {
        if (ui) ui.did(msg.text, true);
      } else if (msg.type === "note") {
        if (ui) ui.did(msg.text);
      } else if (msg.type === "typing") {
        if (ui) ui.setTyping(msg.from);
      } else if (msg.type === "duck") {
        duckMedia(msg.on);
      } else if (msg.type === "voiceState") {
        if (ui) ui.setVoice(msg.on, msg.error);
      } else if (msg.type === "react") {
        if (ui) ui.float(msg.emoji);
      } else if (msg.type === "big") {
        if (ui) ui.big(msg.emoji);
      } else if (msg.type === "secret") {
        if (ui) ui.secret(msg.text);
      } else if (msg.type === "sting") {
        if (ui) ui.sting(msg.kind);
      } else if (msg.type === "ended") {
        state = null;
        content = null;
        room = null;
        adapter.setRate(1);
        if (ui) {
          ui.unmount();
          if (msg.text) ui.ended(msg.text);
        }
      }
    });
    port.onDisconnect.addListener(() => {
      port = null;
      setTimeout(() => { if (window.__syncLisAgent) connect(); }, 500);
    });
    // announce what we're on the moment we attach
    setTimeout(reportContent, 800);
  }

  let lastNotedAt = null;

  // A window into the agent, published on the panel element because a content
  // script's globals live in an isolated world nothing else can read.
  function publishDebug() {
    if (!ui || !ui.root) return;
    ui.root.dataset.syncLis = JSON.stringify({
      kind: adapter.kind, ready: adapter.ready(), hasPort: !!port, listening: !!watched,
      reconciling, holding, seekAgo: userSeekAt ? Date.now() - userSeekAt : null,
      paused: state && state.paused, time: state && +state.time.toFixed(2),
      counts,
    });
  }

  setInterval(() => {
    attachVideo();
    reportContent();
    pollSpotifyTransport();
    reconcile();
    if (adapter.ready()) tell({ type: "pos", time: adapter.getTime() });

    // Buttons like Prime's "Skip intro" move a real <video> element without
    // any event we can tell apart from drift, so an unexplained jump there is
    // treated as a seek the person meant. This only makes sense for a site we
    // are actually listening to (`watched`) — Spotify has no video element at
    // all, so this used to run there too, misreading its own documented
    // quirks (position freezing then catching up during a micro-buffer,
    // confirmed against Spotify's own SDK issue tracker; ours is a step
    // further removed, scraped from second-granular text) as a person having
    // pressed a button that does not exist.
    if (watched && state && !state.paused && adapter.ready() && !adapter.isAd()) {
      const now = adapter.getTime();
      if (lastObserved !== null && !reconciling && Date.now() - userSeekAt > 1500) {
        const predicted = lastObserved + ((Date.now() - lastObservedAt) / 1000) * roomRate();
        if (Math.abs(now - predicted) > 2) sendCmd("seek");
      }
      // a player on its way to where we sent it is no place to measure from
      lastObserved = reconciling ? null : now;
      lastObservedAt = Date.now();
    } else {
      lastObserved = null;
    }

    // A player that stalls without firing 'waiting' shouldn't strand the room.
    // This must keep evaluating while the room is PAUSED too: a hold pauses
    // everyone, and if we stopped checking here the hold could never clear and
    // the room would be frozen for good.
    // An ad is a reason to wait, exactly like buffering: the room holds until
    // whoever is watching one comes out the other side.
    if (adapter.isAd()) setHold(true);
    else if (watched && state) {
      if (!watched.paused && watched.readyState < 3) setHold(true);
      else if (watched.readyState >= 3) setHold(false);
    }
    // last resort: a hold never gets to hold the room hostage. Ads get longer
    // rope, since an unskippable one can run half a minute.
    if (holding && Date.now() - holdSince > (adapter.isAd() ? 45000 : 10000)) setHold(false);
  }, 2000);

  // countdown, drift, and the race track need a faster tick than the sync loop
  setInterval(() => {
    inAd();
    paintStatus();
    if (ui && ui.root) ui.askClick(blocked && !!state);
    if (ui && ui.panel && room) ui.renderRoom(state, content, room, offset);
    publishDebug();
  }, 400);

  // stepped away from the tab: say so, rather than leaving silence unexplained
  // ---------- duck the film while someone is talking ----------
  //
  // Everyone in the category makes you choose: hear the film, or hear your
  // friend. Teleparty charges for voice and still does not solve this. Fading
  // rather than cutting, because an instant volume drop reads as a glitch,
  // and restoring to whatever the user had set rather than to 1.0, since they
  // may well have been watching at half volume.
  let duckFrom = null;
  let duckTimer = null;
  const DUCK_TO = 0.25;   // of their own level, not absolute
  const DUCK_MS = 180;

  function duckMedia(on) {
    const v = adapter.el && adapter.el();
    if (!v || typeof v.volume !== "number") return;
    // capture the user's real level the first time, so repeated ducks do not
    // ratchet the volume down toward zero
    if (on && duckFrom === null) duckFrom = v.volume;
    if (duckFrom === null) return;
    const target = on ? duckFrom * DUCK_TO : duckFrom;
    clearInterval(duckTimer);
    const start = v.volume;
    const t0 = Date.now();
    duckTimer = setInterval(() => {
      const k = Math.min(1, (Date.now() - t0) / DUCK_MS);
      try { v.volume = start + (target - start) * k; } catch {}
      if (k >= 1) {
        clearInterval(duckTimer);
        duckTimer = null;
        // once restored, forget the captured level so a later change by the
        // user is picked up instead of being overwritten by a stale one
        if (!on) duckFrom = null;
      }
    }, 20);
  }

  // a click is what a blocked player was waiting for; a beat later, so that a
  // click on the player itself has already done what it does
  document.addEventListener("click", () => { if (blocked) setTimeout(reconcile, 250); }, true);

  document.addEventListener("visibilitychange", () => {
    tell({ type: "away", away: document.hidden });
  });

  connect();
})();



