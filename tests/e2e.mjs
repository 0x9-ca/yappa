// End-to-end UI test: the real page and client JS in headless Chromium at phone size,
// with Twitch (EventSub WebSocket, IRC, Helix-backed /api routes), 7TV/BTTV/FFZ and the
// Twitch player all faked. Run with `npm run test:e2e` (see CLAUDE.md for browser setup). The
// browser-free tests (request checking, the Worker's sign-in and allowlist) are in unit.mjs.
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadBundles, outDir as dir } from "./support.mjs";

const { lib } = await loadBundles();
const { renderPage, renderLogin, PAGE_HEADERS, renderMoved, movedHeaders, staticFiles, parseSync, resolvePush } = lib;
const html = renderPage();
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || process.env.HOME + "/.cache/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-linux64/chrome-headless-shell",
});
const ctx = await browser.newContext({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true, deviceScaleFactor: process.env.SHOTS ? 2 : 1 }); // 2x only for the README gallery
// Shorten the app's own waits (color-bump grace, raid countdown, sync delay) so tests don't sit through them.
await ctx.addInitScript(() => { window.__timing = { bump: 100, raidTick: 60, sync: 60, clipRetry: 150, sayMs: 300, watchdog: 250, find: 60, holdMs: 150, repeatMs: 200, repeatFastMs: 60, favHoldMs: 150, tabHoldMs: 150, withheld: 60, quiet: 100 }; });
// Lets the tests wait for "the page has stopped reacting" instead of sleeping a fixed time (see settle()).
// Anything that can still change the page counts as activity: requests, socket traffic, DOM changes,
// scrolling and resizing, and short timers that haven't fired yet.
await ctx.addInitScript(() => {
  const act = (window.__act = { last: performance.now(), inflight: 0, timers: 0 });
  const touch = () => { act.last = performance.now(); };
  const nativeFetch = window.fetch;
  window.fetch = function (...a) { act.inflight++; touch(); return nativeFetch.apply(this, a).finally(() => { act.inflight--; touch(); }); };
  const NativeWS = window.WebSocket;
  window.WebSocket = class extends NativeWS {
    constructor(...a) { super(...a); for (const t of ["open", "message", "close", "error"]) this.addEventListener(t, touch); }
  };
  new MutationObserver(touch).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  addEventListener("scroll", touch, true);
  addEventListener("resize", touch);
  const live = new Set();
  const st = window.setTimeout, ct = window.clearTimeout;
  window.setTimeout = function (fn, d, ...r) {
    if (typeof fn !== "function" || (d || 0) > 1500) return st.call(this, fn, d, ...r);
    const id = st.call(this, function () { live.delete(id); act.timers = live.size; touch(); return fn.apply(this, arguments); }, d, ...r);
    live.add(id); act.timers = live.size;
    return id;
  };
  window.clearTimeout = function (id) { if (live.delete(id)) { act.timers = live.size; } return ct.call(this, id); };
});
const page = await ctx.newPage();
// The README screenshots should look like a phone, not like this machine's fallback font: with
// SHOTS_FONTS=<dir holding Roboto-Regular/Medium/Bold .woff2> the page renders in Roboto, Android's system font.
if (process.env.SHOTS && process.env.SHOTS_FONTS) {
  const { readFileSync } = await import("node:fs");
  await page.addInitScript(() => {
    const css = ["400:Regular", "500:Medium", "700:Bold"].map((x) => x.split(":")).map(([w, n]) => `@font-face{font-family:ShotRoboto;font-weight:${w};src:url(/__shotfonts/Roboto-${n}.woff2) format("woff2")}`).join("");
    const st = document.createElement("style");
    st.textContent = css + 'body,button,input,select,textarea{font-family:ShotRoboto,system-ui,sans-serif !important}';
    const add = () => (document.head || document.documentElement).appendChild(st);
    if (document.documentElement) add(); else document.addEventListener("DOMContentLoaded", add);
  });
  await page.route("**/__shotfonts/*", (route) => {
    const file = new URL(route.request().url()).pathname.split("/").pop();
    route.fulfill({ body: readFileSync(process.env.SHOTS_FONTS + "/" + file.replace(/[^\w.-]/g, "")), contentType: "font/woff2" });
  });
}

// README gallery: `SHOTS=1 npm run test:e2e` also saves each state at phone and desktop size to docs/screenshots.
const galleryDir = fileURLToPath(new URL("../docs/screenshots", import.meta.url));
async function shot(name) {
  if (!process.env.SHOTS) return;
  const { mkdirSync } = await import("node:fs");
  mkdirSync(galleryDir, { recursive: true });
  await page.screenshot({ path: galleryDir + "/" + name + "-mobile.png" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await settle(350);
  await page.screenshot({ path: galleryDir + "/" + name + "-desktop.png" });
  await page.setViewportSize({ width: 390, height: 760 });
  await settle(350);
}

await page.addInitScript(() => {
  // Stand-in for Document Picture-in-Picture (not available headless): a same-origin popup.
  window.documentPictureInPicture = { requestWindow: async (o) => window.open("", "pip", "width=" + o.width + ",height=" + o.height) };
  // Most checks assume chat history is on; the opt-in prompt is tested on its own near the end.
  if (location.host === "yappa.test" && !localStorage.getItem("settings") && !location.hash.startsWith("#import=")) {
    localStorage.setItem("settings", JSON.stringify({ history: true }));
  }
});
// Console errors the checks provoke on purpose: the CSP check, the 503 status, the aborted request.
// The CSP one is allowed once, so a real violation by the app still fails the run.
// (A 404 is only fine for the URLs listed in intended404; the console line for it is always accepted.)
const intended404 = [/\/api\/preview\/x\?id=8003/, /\/api\/preview\/imgur\?id=Gone404/, /pics\.example\.com\/missing/];
const expectedErrors = [/status of 404/, /status of 400/, /status of 403/, /status of 401/, /status of 503/, /status of 502/, /net::ERR_FAILED/];
let allowedCspErrors = 1;
const expected = (t) => expectedErrors.some((re) => re.test(t)) || (/Content Security Policy/.test(t) && allowedCspErrors-- > 0);
const errors = []; page.on("pageerror", (e) => errors.push(e.message)); page.on("console", (m) => m.type() === "error" && !expected(m.text()) && errors.push(m.text()));
page.on("dialog", (d) => d.accept());
page.on("response", (r) => { if (r.status() === 404 && !intended404.some((re) => re.test(r.url()))) errors.push("404 " + r.url()); });
const log = { subs: [], unsubs: [], mods: [], sent: [], cycle: [], settings: [], automod: [], bumps: 0, player: [], clips: [] };
const chatSettings = { slow_mode: true, slow_mode_wait_time: 10, follower_mode: false, follower_mode_duration: null, subscriber_mode: false, emote_mode: false, unique_chat_mode: false };
let sendCounter = 0;
const cycle = { enabled: false, changes: 0, lastColor: "#30E51E" };
let statusCalls = 0;
const ids = { yappa: "999", otherchan: "888", targetchan: "777", alphachan: "666", testuser: "111" }; // (testuser is the signed-in account)
let statusDown = false, slowSend = 0, slowToken = 0, slowEmbedScript = 0;
let followingMode = "ok";
let followedExtra = false;
let toolsScope = true;
let toolHook = null; // (url, method, body) => what to answer a moderator or personal tool request with instead, if anything
let previewDelay = 0, previewsNow = 0, previewsPeak = 0;
const yappaStartedAt = new Date(Date.now() - 3 * 3600e3).toISOString();
let syncStore = null, syncMockOff = false, syncDown = false;
let statusMock = null; // (url) => what the next /api/status calls answer instead (a falsy value: the usual answer)
const tools = { terms: [{ id: "t1", text: "spoiler", createdAt: "2024-01-01T00:00:00Z" }], shield: false, unbans: [{ id: "r1", userId: "501", login: "oldtimer", name: "OldTimer", text: "sorry about before!", createdAt: new Date(Date.now() - 3600e3).toISOString(), status: "pending" }] };
let flakyClip = 0;
let signedOutPage = false, logoutAnswer = null;
let embedScriptFails = false;
let sessionExpiredMock = false, streamsFail = false, extrasFail = false;
let masterFails = false;
let noAvatar = false, noMyClips = false;
let browseFails = false, browseGate = null, clipGate = null, myClipsGap = null, noClipsScope = false, clipCreateError = null, newClipPolls = 0, sendFailure = null;
const mkClip = (id, title, views, extra = {}) => ({ id, url: "https://clips.twitch.tv/" + id, title, creator: "Clipper" + id.slice(-1), broadcaster: "Yappa", views, createdAt: new Date(Date.now() - 2 * 86400e3).toISOString(), thumbnail: "https://img.test/clip-" + id + ".jpg", duration: 27.4, game: "Just Chatting", ...extra });
const mkVideo = (id, title, views, seconds, type = "archive") => ({ id, url: "https://www.twitch.tv/videos/" + id, title, type, views, createdAt: new Date(Date.now() - 3 * 86400e3).toISOString(), thumbnail: "https://img.test/vod-" + id + ".jpg", seconds });
// A master playlist shaped like Twitch's: best first (the source last in the file, as seen live), audio-only at the end.
const rendition = (group, name, w, h, fps, bw) => `#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="${group}",NAME="${name}",AUTOSELECT=YES,DEFAULT=YES\n#EXT-X-STREAM-INF:BANDWIDTH=${bw},RESOLUTION=${w}x${h},CODECS="avc1.4D401F,mp4a.40.2",VIDEO="${group}",FRAME-RATE=${fps}.000\nhttps://use23.playlist.ttvnw.net/v1/playlist/${group}.m3u8`;
const MASTER = ["#EXTM3U", '#EXT-X-TWITCH-INFO:NODE="x",USER-IP="1.2.3.4"',
  rendition("720p60", "720p60", 1280, 720, 60, 3400000), rendition("480p30", "480p", 852, 480, 30, 1428000),
  rendition("360p30", "360p", 640, 360, 30, 630000), rendition("160p30", "160p", 284, 160, 30, 230000),
  rendition("chunked", "1080p60 (source)", 1920, 1080, 60, 6890302),
  '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="audio_only",NAME="audio_only",AUTOSELECT=NO,DEFAULT=NO\n#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS="mp4a.40.2",VIDEO="audio_only"\nhttps://use23.playlist.ttvnw.net/v1/playlist/audio_only.m3u8'].join("\n") + "\n";
let subExtra = null; // per-call additions to the next /api/chat/subscribe answers
let previewGate = null, previewsOpen = 0, previewsMost = 0, moreFollowed = false, moreTools = false, discoverRestart = false, unsubGate = null;
let override = null; // a block's own answers: (url, route, json) => true if it answered
const subFailures = []; // queued error messages for the next /api/chat/subscribe calls
const svg = (h) => `<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56"><circle cx="28" cy="28" r="26" fill="hsl(${h},70%,55%)"/></svg>`;
await ctx.route("**/*", async (route) => {
  const u = new URL(route.request().url());
  const j = (d) => route.fulfill({ json: d });
  const body = () => route.request().postDataJSON();
  if (override && await override(u, route, j)) return;
  if (u.host === "yappa.test") {
    if (u.pathname === "/" && signedOutPage) return route.fulfill({ body: renderLogin(u.searchParams.get("error")), contentType: "text/html", headers: PAGE_HEADERS });
    if (u.pathname === "/") return route.fulfill({ body: html, contentType: "text/html", headers: PAGE_HEADERS });
    // Stand-in for hls.js (headless Chromium can't play real Twitch video): records calls.
    if (u.pathname === "/hls.js" && u.search !== "?real") return route.fulfill({ contentType: "text/javascript", body: `
      window.__hls = { instances: [] };
      window.Hls = class { constructor(cfg) { this.cfg = cfg; this.handlers = {}; this.calls = []; __hls.instances.push(this); }
        static isSupported() { return true; }
        on(ev, fn) { this.handlers[ev] = fn; } loadSource(u) { this.calls.push(["loadSource", u]); }
        attachMedia(v) { this.calls.push(["attachMedia", v.tagName]); } destroy() { this.calls.push(["destroy"]); this.destroyed = true; }
        fire(ev, data) { this.handlers[ev] && this.handlers[ev](ev, data); } };
      Hls.Events = { ERROR: "hlsError", MANIFEST_PARSED: "hlsManifestParsed" };` });
    const f = staticFiles[u.pathname];
    if (f) return route.fulfill({ body: f.type === "image/png" ? Buffer.from(f.body, "base64") : f.body, contentType: f.type });
    if (u.pathname === "/api/cycle") { cycle.enabled = body().enabled; if (cycle.enabled) { cycle.lastColor = "#11AA22"; cycle.changes++; } log.cycle.push(cycle.enabled); return j({ ok: true, cycle }); }
    if (u.pathname === "/api/netfail") return sessionExpiredMock ? route.fulfill({ status: 401, json: { ok: false, error: "Sign in again.", signedOut: true } }) : route.abort();
    if (u.pathname === "/api/channel/clips" || u.pathname === "/api/channel/videos") {
      log.browse = [...(log.browse || []), u.pathname + u.search];
      if (browseFails) return route.fulfill({ status: 502, json: { ok: false, error: "Couldn't reach Twitch." } });
      if (browseGate) await browseGate;
      const p = u.searchParams;
      if (discoverRestart && p.get("after")) return route.fulfill({ status: 502, json: { ok: false, error: "Twitch didn't accept that request. Try loading the list again.", restart: true } });
      if (u.pathname === "/api/channel/clips") {
        if (p.get("period") === "week") return j({ ok: true, clips: [mkClip("WeekOne", "This week's best", 900)], cursor: null });
        if (p.get("after") === "c1") return j({ ok: true, clips: [mkClip("PageTwoA", "Second page A", 40), mkClip("PageTwoB", "Second page B", 30)], cursor: null });
        return j({ ok: true, clips: [mkClip("TopClip1", "An incredible play nobody saw coming and a very long title that wraps", 12345), mkClip("TopClip2", "Second best", 5000), mkClip("TopClip3", "Third", 4000)], cursor: "c1" });
      }
      const type = p.get("type");
      if (type === "archive") return j({ ok: true, videos: p.get("sort") === "views" ? [mkVideo("2002", "Most viewed stream", 99000, 20000)] : [mkVideo("1001", "Friday night stream", 4200, 12310), mkVideo("1002", "Short one", 120, 95)], cursor: null });
      if (type === "highlight") return j({ ok: true, videos: [mkVideo("3003", "Best moments", 800, 600, "highlight")], cursor: null });
      return j({ ok: true, videos: [], cursor: null });
    }
    if (u.pathname === "/api/clips/create") {
      const b = body(); log.clipCreates = [...(log.clipCreates || []), b];
      if (clipGate) await clipGate;
      if (noClipsScope) return route.fulfill({ status: 403, json: { ok: false, error: "Missing clips:edit", needsScope: true } });
      if (clipGate) await clipGate;
      if (clipCreateError) return route.fulfill({ status: 502, json: { ok: false, error: clipCreateError } });
      newClipPolls = 0;
      return j({ ok: true, id: "NewClip1", editUrl: "https://clips.twitch.tv/NewClip1/edit" });
    }
    if (u.pathname === "/api/hls/master") {
      log.master = [...(log.master || []), body()];
      if (masterFails) return route.fulfill({ status: 502, json: { ok: false, error: "Twitch's playlist server answered 403." } });
      return j({ ok: true, playlist: MASTER });
    }
    if (streamsFail && u.pathname === "/api/streams") return route.fulfill({ status: 502, json: { ok: false, error: "Couldn't reach Twitch." } });
    if (extrasFail && (u.pathname === "/api/chat/badges" || u.pathname === "/api/chat/cheermotes")) return route.fulfill({ status: 502, json: { ok: false, error: "Couldn't reach Twitch." } });
    if (u.pathname === "/api/chat/subscribe" && subFailures.length) { log.subs.push("failed:" + route.request().postDataJSON().channel); return route.fulfill({ status: 502, json: { ok: false, error: subFailures.shift() } }); }
    if (previewGate && u.pathname.startsWith("/api/preview/")) {
      previewsMost = Math.max(previewsMost, ++previewsOpen);
      await previewGate;
      previewsOpen--;
    }
    if (u.pathname === "/api/following") {
      log.following = (log.following || 0) + 1;
      if (u.searchParams.has("fresh")) log.followingFresh = (log.followingFresh || 0) + 1;
      if (followingMode === "scope") return j({ ok: false, error: "Missing user:read:follows", needsScope: true });
      if (followingMode === "down") return route.fulfill({ status: 502, json: { ok: false, error: "Couldn't reach Twitch." } });
      if (followingMode === "newlive") return j({ ok: true, live: [{ id: "4040", login: "newstreamer", name: "NewStreamer", title: "just started", game: "Chess", viewers: 5, startedAt: new Date().toISOString() }], channels: [{ id: "4040", login: "newstreamer", name: "NewStreamer" }] });
      return j({ ok: true, more: moreFollowed,
        live: [{ id: "777", login: "targetchan", name: "TargetChan", title: "speedrun attempts", game: "Celeste", viewers: 4321, startedAt: new Date().toISOString() },
               { id: "999", login: "yappa", name: "Yappa", title: "Building a chat app", game: "Software and Game Development", viewers: 1234, startedAt: new Date().toISOString() }],
        channels: [{ id: "555", login: "zetachan", name: "ZetaChan" }, { id: "666", login: "alphachan", name: "AlphaChan" }, { id: "777", login: "targetchan", name: "TargetChan" }, { id: "999", login: "yappa", name: "Yappa" }, ...(followedExtra ? [{ id: ids.otherchan, login: "otherchan", name: "OtherChan" }] : [])] });
    }
    if (u.pathname === "/api/sync") {
      if (route.request().method() === "POST") {
        const b = body();
        log.sync = [...(log.sync || []), b];
        if (syncDown) return route.fulfill({ status: 503, json: { ok: false, error: "The server is updating; try again in a minute.", retry: true } });
        const push = parseSync(b); // the Worker's own rules
        if (typeof push === "string") return route.fulfill({ status: 400, json: { ok: false, error: push } });
        const next = resolvePush(syncStore, push, Date.now());
        if (next) syncStore = next;
        return j({ ok: true, stored: !!next, current: syncStore });
      }
      return j({ ok: true, sync: syncMockOff ? null : syncStore });
    }
    if (u.pathname === "/api/diag") {
      const have = ["user:read:chat", "user:write:chat", "user:manage:chat_color", "user:read:emotes", "user:read:follows"];
      return j({ ok: true, version: { id: "abc123def4567890", at: "2026-10-14T12:00:00Z" }, twitch: { login: "testuser", userId: "111", scopes: have, expiresAt: Date.now() + 90 * 60000, validatedAt: Date.now() - 5 * 60000 } });
    }
    if (u.pathname === "/api/channel/info") {
      log.chanInfo = [...(log.chanInfo || []), u.searchParams.get("broadcaster_id")];
      return j({ ok: true, channel: { id: u.searchParams.get("broadcaster_id"), login: "yappa", name: "Yappa", avatar: "https://img.test/chan-avatar.png", about: "Building a chat app in public.\nCome say hi!", createdAt: "2018-04-02T00:00:00Z", type: "partner", title: "Building a chat app", game: "Software and Game Development", language: "en", tags: ["English", "Coding", "ChillVibes"], labels: ["MatureGame", "Gambling"], branded: true } });
    }
    if (u.pathname === "/api/lookup/user") {
      const login = u.searchParams.get("login");
      log.lookups = [...(log.lookups || []), login];
      if (login === "nobodyhere") return j({ ok: false, error: "No Twitch user named nobodyhere." });
      return j({ ok: true, user: { id: "5555", login, name: login[0].toUpperCase() + login.slice(1), avatar: null, about: "", createdAt: "2019-01-01T00:00:00Z", type: "" } });
    }
    if (u.pathname === "/api/preview/imgur") {
      const id = u.searchParams.get("id");
      log.imgurPreviews = [...(log.imgurPreviews || []), id];
      if (id === "Gone404") return route.fulfill({ status: 404, json: { ok: false, error: "That album isn't available." } });
      const th = (n) => Array.from({ length: n }, (_, i) => ({ url: "https://i.imgur.com/Pic" + id + i + "m.jpg", video: i === 1, width: i === 0 ? 900 : 300, height: i === 0 ? 600 : 300 }));
      if (id === "Mature1") return j({ ok: true, card: { id, url: "https://imgur.com/a/" + id, title: "Mature one", count: 2, sensitive: true, thumbs: th(2) } });
      return j({ ok: true, card: { id, url: "https://imgur.com/a/" + id, title: "Holiday photos", count: 9, sensitive: false, thumbs: th(4) } });
    }
    if (u.pathname === "/api/preview/x") {
      const id = u.searchParams.get("id");
      log.xPreviews = [...(log.xPreviews || []), id];
      if (previewDelay) { previewsPeak = Math.max(previewsPeak, ++previewsNow); await sleep(previewDelay); previewsNow--; }
      const author = { name: "Some One", handle: "someone", avatar: "https://pbs.twimg.com/profile_images/1/a.jpg", verified: true };
      const base = { id, url: "https://x.com/someone/status/" + id, text: "hello from X, a post worth a card", createdAt: "2026-10-01T12:00:00.000Z", author, replies: 12, retweets: 340, likes: 1234, views: null, media: null, sensitive: false, moreMedia: 0 };
      if (id === "8001") return j({ ok: true, card: { ...base, media: { kind: "photo", url: "https://pbs.twimg.com/media/photo.jpg", width: 600, height: 340 }, moreMedia: 1 } });
      if (id === "8002") return j({ ok: true, card: { ...base, sensitive: true, media: { kind: "photo", url: "https://pbs.twimg.com/media/sensitive.jpg", width: 600, height: 340 } } });
      if (id === "8003") return route.fulfill({ status: 404, json: { ok: false, error: "That post isn't available." } });
      if (id === "8004") return j({ ok: true, card: { ...base, media: { kind: "video", url: "https://pbs.twimg.com/ext_tw_video_thumb/v.jpg", width: 600, height: 340 } } });
      return j({ ok: true, card: base });
    }
    if (u.pathname === "/api/status" && sessionExpiredMock) return route.fulfill({ status: 401, json: { ok: false, error: "Sign in again.", signedOut: true } });
    if (u.pathname === "/api/status" && statusMock) {
      const r = await statusMock(u);
      if (r) return route.fulfill({ status: r.httpStatus || 200, json: r }).catch(() => {});
    }
    if (u.pathname === "/api/status" && statusDown) return route.fulfill({ status: 503, json: { ok: false, error: "The server is updating; try again in a minute.", retry: true } });
    if (u.pathname === "/api/status") { statusCalls++; return j({ ...(u.searchParams.has("sync") ? { sync: syncMockOff ? null : syncStore } : {}), twitch: { login: "testuser", userId: "111", displayName: "TestUser", avatar: noAvatar ? null : "https://img.test/avatar.png", missingScopes: [], missingOptionalScopes: noClipsScope ? ["clips:edit"] : [] }, cycle }); }
    if (u.pathname === "/auth/logout") { log.logouts = (log.logouts || 0) + 1; return logoutAnswer ? route.fulfill(logoutAnswer) : j({ ok: true }); }
    if (u.pathname === "/api/my/clips") {
      log.mine = [...(log.mine || []), u.search];
      if (noMyClips) return j({ ok: true, clips: [], cursor: null });
      if (myClipsGap === "endless") return j({ ok: true, clips: [], cursor: String(Number(u.searchParams.get("after") || 0) + 20) });
      if (myClipsGap === "first" && !u.searchParams.get("after")) return j({ ok: true, clips: [], cursor: "20" });
      if (u.searchParams.get("after") === "20") return j({ ok: true, clips: [mkClip("MineThree", "Third of mine", 7)], cursor: null });
      return j({ ok: true, clips: [mkClip("MineOne", "My first clip", 120), mkClip("MineTwo", "My second clip", 80)], cursor: "20" });
    }
    // Moderator and personal tools.
    if (u.pathname.startsWith("/api/mod/") || u.pathname === "/api/sub" || u.pathname === "/api/blocks" || u.pathname === "/api/whisper" || u.pathname === "/api/whispers/subscribe") {
      const m = route.request().method();
      const b = m === "POST" ? body() : {};
      log.tools = [...(log.tools || []), m + " " + u.pathname + (m === "POST" ? " " + JSON.stringify(b) : "")];
      if (!toolsScope) return route.fulfill({ status: 403, json: { ok: false, error: "Reconnect Twitch to allow this.", needsScope: true } });
      const special = toolHook && await toolHook(u, m, b);
      if (special) return route.fulfill(special);
      switch (u.pathname) {
        case "/api/mod/announce": return j({ ok: true });
        case "/api/mod/shoutout": return j({ ok: true, target: "OtherChan" });
        case "/api/mod/warn": return j({ ok: true });
        case "/api/mod/terms": if (m === "GET") return j({ ok: true, terms: tools.terms, more: moreTools }); tools.terms.unshift({ id: "t" + (tools.terms.length + 1), text: b.text, createdAt: new Date().toISOString() }); return j({ ok: true, term: tools.terms[0] });
        case "/api/mod/terms/remove": tools.terms = tools.terms.filter((t) => t.id !== b.id); return j({ ok: true });
        case "/api/mod/shield": if (m === "POST") tools.shield = b.active; return j({ ok: true, active: tools.shield });
        case "/api/mod/suspicious": return j({ ok: true });
        case "/api/mod/unbans": if (m === "POST") { tools.unbans = tools.unbans.filter((r) => r.id !== b.id); return j({ ok: true }); } return j({ ok: true, requests: tools.unbans, more: moreTools });
        case "/api/mod/banned": return j(u.searchParams.get("after") ? { ok: true, bans: [{ userId: "6003", login: "latecomer", name: "Latecomer", bannedAt: "2026-02-03T00:00:00Z", expiresAt: null, reason: "", by: "OldMod" }], cursor: null } : { ok: true, bans: [
          { userId: "6001", login: "troll", name: "Troll", bannedAt: "2026-01-01T00:00:00Z", expiresAt: null, reason: "spam links", by: "SomeMod" },
          { userId: "6002", login: "heated", name: "Heated", bannedAt: "2026-10-01T00:00:00Z", expiresAt: "2099-01-01T00:00:00Z", reason: "", by: "OtherMod" }], cursor: "page2" });
        case "/api/mod/chatters": return j({ ok: true, total: 1500, names: ["Alice", "Bob", "Carol", "Dave"] });
        case "/api/sub": return j({ ok: true, sub: u.searchParams.get("broadcaster_id") === "999" ? { tier: "2000", isGift: true, gifter: "KindPerson" } : null });
        case "/api/blocks": if (m === "POST") return j({ ok: true }); return j({ ok: true, users: [{ id: "7777", login: "blockedguy", name: "BlockedGuy" }] });
        case "/api/whisper": return j({ ok: true });
        case "/api/whispers/subscribe": return j({ ok: true, id: "w1" });
      }
    }
    if (u.pathname.startsWith("/api/discover/") || u.pathname === "/api/schedule") {
      log.discover = [...(log.discover || []), u.pathname + u.search];
      if (u.pathname === "/api/schedule") return j({ ok: true, segments: [{ id: "s1", start: new Date(Date.now() + 86400e3).toISOString(), end: null, title: "Friday night stream", category: "Just Chatting", recurring: true, canceled: false }, { id: "s2", start: new Date(Date.now() + 3 * 86400e3).toISOString(), end: null, title: "Special event", category: null, recurring: false, canceled: true }] });
      if (u.pathname === "/api/discover/categories") return j({ ok: true, categories: [{ id: "509658", name: "Just Chatting", art: null }, { id: "27471", name: "Minecraft", art: null }] });
      if (u.pathname === "/api/discover/search") { const q = u.searchParams.get("q"); return j({ ok: true, channels: q === "otherchan" || q === "zzz" ? [] : [{ id: "321", login: "findable", name: "Findable", live: true, title: "found me", game: "Minecraft", startedAt: new Date().toISOString() }, { id: "322", login: "sleepy", name: "Sleepy", live: false, title: "", game: "", startedAt: null }], cursor: null }); }
      const gid = u.searchParams.get("game_id");
      if (discoverRestart && u.searchParams.get("after")) return route.fulfill({ status: 502, json: { ok: false, error: "Twitch didn't accept that request. Try loading the list again.", restart: true } });
      return j({ ok: true, streams: [{ id: "1", login: "topstreamer", name: "TopStreamer", title: gid ? "Minecraft run" : "Huge stream", game: gid ? "Minecraft" : "Fortnite", viewers: 45000, startedAt: new Date().toISOString(), thumbnail: "https://img.test/thumb-top.jpg", language: "en" }], cursor: discoverRestart ? "old" : null });
    }
    if (u.pathname === "/api/chat/subscribe") { const b = body(); log.subs.push(b.channel + "@" + b.session_id); log.subBodies = [...(log.subBodies || []), b]; const extra = subExtra ? subExtra(b) : {}; return j({ ok: true, broadcaster: { id: ids[b.channel], login: b.channel, name: { yappa: "Yappa", otherchan: "OtherChan", targetchan: "TargetChan", alphachan: "AlphaChan" }[b.channel] || b.channel }, isMod: b.channel === "yappa" || b.channel === "testuser", subscriptionIds: [b.channel + "-s1", b.channel + "-s2"], automod: b.channel === "yappa", settings: b.channel === "yappa" ? chatSettings : null, ...extra }); }
    if (u.pathname === "/api/streams") log.streams = (log.streams || 0) + 1;
    if (u.pathname === "/api/streams") return j([{ user_id: "999", title: "Building a chat app", game_name: "Software and Game Development", viewer_count: 1234, started_at: yappaStartedAt }]);
    if (u.pathname === "/api/chat/settings") { const b = body(); log.settings.push(b); Object.assign(chatSettings, b); delete chatSettings.broadcaster_id; return j({ ok: true, settings: chatSettings }); }
    if (u.pathname === "/api/chat/user") return j({ ok: true, user: { id: u.searchParams.get("user_id"), login: "spammer", display_name: "Spammer", description: "I sell followers", profile_image_url: "https://img.test/a.png", broadcaster_type: "", created_at: "2020-01-02T00:00:00Z" }, followedAt: "2024-05-06T00:00:00Z" });
    if (u.pathname === "/api/chat/automod") { log.automod.push(body()); return j({ ok: true }); }
    if (u.pathname === "/api/chat/cheermotes") return j([{ prefix: "Cheer", tiers: [{ min_bits: 1, color: "#979797", images: { dark: { animated: { "2": "https://img.test/cheer1.gif" } } } }, { min_bits: 100, color: "#9c3ee8", images: { dark: { animated: { "2": "https://img.test/cheer100.gif" } } } }] }]);
    if (u.pathname === "/api/chat/clip") {
      const id = u.searchParams.get("id"); log.clips.push(id);
      if (id === "MissingClip") return j({ ok: true, clip: null });
      if (id === "FlakySlug" && flakyClip++ < 1) return route.fulfill({ status: 502, json: { ok: false, error: "Couldn't reach Twitch." } });
      if (id === "NewClip1" && newClipPolls++ < 1) return j({ ok: true, clip: null }); // not published yet
      return j({ ok: true, clip: { id, url: "https://clips.twitch.tv/" + id, title: id === "SecondSlug" ? "Second clip" : "An incredible play nobody saw coming and a very long title that wraps", broadcaster: "Yappa", creator: "Clipper", views: 12345, createdAt: new Date(Date.now() - 3 * 86400e3).toISOString(), thumbnail: "https://img.test/clip-" + id + ".jpg", duration: 27.4, game: "Just Chatting" } });
    }
    if (u.pathname === "/api/cycle/bump") { log.bumps++; log.bumpIds = [...(log.bumpIds || []), body().message_id]; return j({ ok: true, cycle }); }
    if (u.pathname === "/api/chat/unsubscribe") { log.unsubs.push(...body().ids); if (unsubGate) await unsubGate; return j({ ok: true }); }
    if (u.pathname === "/api/chat/mod") {
      const b = body(); log.mods.push(b);
      return j({ ok: true, message: "did " + b.action });
    }
    if (u.pathname === "/api/chat/send" && slowSend) await sleep(slowSend);
    if (u.pathname === "/api/chat/send" && sendFailure) { log.sendTries = [...(log.sendTries || []), body().message]; return route.fulfill({ status: 502, json: { ok: false, error: sendFailure } }); }
    if (u.pathname === "/api/chat/send") { log.sent.push(body().message); sendCounter++; if (cycle.enabled) { cycle.lastColor = "#" + (0x100000 + log.sent.length * 77777).toString(16).slice(-6).toUpperCase(); cycle.changes++; } return j({ ok: true, messageId: "sent-" + sendCounter }); }
    if (u.pathname === "/api/chat/badges") return j({
      "moderator/1": { url: "https://img.test/badge-mod.png", title: "Moderator", description: "Moderator" },
      "subscriber/2003": { url: "https://img.test/badge-sub.png", title: "3-Month Subscriber", description: "Subscriber" },
      "bits/1000": { url: "https://img.test/badge-bits.png", title: "cheer 1000", description: "cheer 1000" },
      "weird-badge/1": { url: "https://img.test/badge-weird.png", title: "Weird Badge", description: "Awarded for doing something unusual" },
    });
    if (u.pathname === "/api/chat/emotes") { log.emotes = [...(log.emotes || []), u.searchParams.get("broadcaster_id")]; }
    if (u.pathname === "/api/chat/emotes") return j({ ok: true, emotes: [{ id: "25", name: "Kappa", group: "Twitch global", animated: false }, { id: "e1", name: "yappaHype", group: "This channel", animated: false }] });
  }
  // The app's old address (src/moved.ts).
  if (u.host === "old.test") return route.fulfill(u.pathname === "/" ? { body: renderMoved("yappa.test", "n0nce"), headers: movedHeaders("n0nce") } : { body: "<p>old</p>", contentType: "text/html" });
  if (u.host === "elsewhere.test") return route.fulfill({ body: "<p>another site</p>", contentType: "text/html" });
  // The built-in player really fetches the playlist; answer slowly so the test decides the outcome.
  if (u.host === "usher.ttvnw.net" || /\.ttvnw\.net$/.test(u.host)) { await sleep(30000); return route.fulfill({ body: "#EXTM3U\n", contentType: "application/vnd.apple.mpegurl", headers: { "access-control-allow-origin": "*" } }).catch(() => {}); }
  if (u.host === "gql.twitch.tv") {
    const b = route.request().postDataJSON();
    log.gql = [...(log.gql || []), { clientId: route.request().headers()["client-id"], login: b.variables && b.variables.login }];
    const cors = { "access-control-allow-origin": "*" };
    if (slowToken) await sleep(slowToken);
    if (b.variables.login === "brokenchan") return route.fulfill({ json: { errors: [{ message: "service error" }] }, headers: cors });
    return route.fulfill({ json: { data: { streamPlaybackAccessToken: { value: JSON.stringify({ channel: b.variables.login, authorization: { forbidden: false } }), signature: "sig-" + b.variables.login } } }, headers: cors });
  }
  if (u.host === "recent-messages.robotty.de") {
    const chan = u.pathname.split("/").pop();
    log.history = [...(log.history || []), chan + u.search];
    // A channel with lots of history, honoring limit/before/after like the real service.
    if (chan === "deepchan") {
      const p = u.searchParams, base = Date.now() - 3600e3;
      let all = Array.from({ length: 250 }, (_, i) => ({ i, ts: base + i * 10000 }));
      if (p.get("before")) all = all.filter((m) => m.ts + 50 < Number(p.get("before")));
      if (p.get("after")) all = all.filter((m) => m.ts + 50 > Number(p.get("after")));
      all = all.slice(-Number(p.get("limit") || 800));
      return j({ messages: all.map((m) => "@color=#FF7F50;rm-received-ts=" + (m.ts + 50) + ";display-name=Deep" + m.i + ";emotes=;id=deep" + m.i + ";tmi-sent-ts=" + m.ts + ";user-id=" + (8000 + m.i) + " :deep" + m.i + "!deep" + m.i + "@x PRIVMSG #deepchan :history line " + m.i) });
    }
    const irc = (id, user, uid, text, ts, extra = "") => "@badge-info=;badges=;color=#FF7F50;rm-received-ts=" + (ts + 50) + ";display-name=" + user + ";emotes=" + (extra.emotes || "") + ";first-msg=" + (extra.first ? 1 : 0) + ";id=" + id + ";room-id=" + ids[chan] + ";tmi-sent-ts=" + ts + ";user-id=" + uid + (extra.reply || "") + " :" + user.toLowerCase() + "!" + user.toLowerCase() + "@x.tmi.twitch.tv PRIVMSG #" + chan + " :" + text;
    const now = Date.now();
    const msgs = [
      irc("h1", "OldTimer", "501", "Kappa from history", now - 120000, { emotes: "25:0-4" }),
      irc("h2", "Newbie", "502", "hi first time here", now - 90000, { first: true }),
    ];
    if (gapMode) msgs.push(
      irc("g1", "GapGuy", "503", "you missed this one", gapTs),
      irc("g2", "GapGal", "504", "@testuser and this mention", gapTs + 1, { reply: ";reply-parent-msg-id=x;reply-parent-display-name=testuser;reply-parent-msg-body=yo" }),
    );
    return j({ messages: msgs });
  }
  if (u.host === "player.twitch.tv" && u.pathname === "/js/embed/v1.js" && embedScriptFails) return route.abort();
  if (u.host === "player.twitch.tv" && u.pathname === "/js/embed/v1.js" && slowEmbedScript) await sleep(slowEmbedScript);
  if (u.host === "player.twitch.tv" && u.pathname === "/js/embed/v1.js") return route.fulfill({ contentType: "text/javascript", body: `
    window.__player = { calls: [], handlers: {} };
    window.Twitch = { Player: function (id, opts) {
      __player.calls.push(["new", opts, canPlaySound()]);
      const f = document.createElement("iframe");
      f.setAttribute("allow", "autoplay; fullscreen"); // what Twitch's real embed sets
      f.src = "https://player.twitch.tv/?channel=" + opts.channel + "&parent=" + opts.parent[0];
      document.getElementById(id).appendChild(f);
      this.setChannel = (c) => { __player.calls.push(["setChannel", c]); f.src = "https://player.twitch.tv/?channel=" + c + "&parent=" + opts.parent[0]; };
      const st = { paused: false, muted: !!opts.muted, volume: 0.5, quality: "auto" };
      const listeners = {};
      const fire = (ev) => (listeners[ev] || []).forEach((fn) => fn());
      __player.state = st;
      this.play = () => { __player.calls.push(["play"]); st.paused = false; fire("play"); fire("playing"); };
      this.pause = () => { __player.calls.push(["pause"]); st.paused = true; fire("pause"); };
      this.setMuted = (m) => { __player.calls.push(["setMuted", m]); st.muted = m; };
      this.isPaused = () => st.paused;
      this.getMuted = () => st.muted;
      this.getVolume = () => st.volume;
      this.setVolume = (v) => { st.volume = v; };
      this.getQuality = () => st.quality;
      this.getQualities = () => [{ group: "chunked", name: "1080p60" }, { group: "720p60", name: "720p60" }, { group: "480p30", name: "480p" }];
      this.setQuality = (q) => { __player.calls.push(["setQuality", q]); st.quality = q; };
      this.addEventListener = (ev, fn) => { __player.handlers[ev] = fn; (listeners[ev] = listeners[ev] || []).push(fn); };
    } };
    Object.assign(Twitch.Player, { PLAYBACK_BLOCKED: "playbackBlocked", PLAY: "play", PLAYING: "playing", PAUSE: "pause", ENDED: "ended", OFFLINE: "offline", ONLINE: "online" });` });
  if (u.host === "clips.twitch.tv" && u.pathname === "/embed") { log.clipEmbeds = [...(log.clipEmbeds || []), u.search]; return route.fulfill({ body: "<body style='margin:0;background:#111;color:#bf94ff;display:grid;place-items:center;height:100vh;font:16px sans-serif'>clip embed (test)</body>", contentType: "text/html" }); }
  if (u.host === "player.twitch.tv") { log.player.push(u.search); return route.fulfill({ body: "<meta charset=utf-8><body style='margin:0;background:#111;color:#9147ff;display:grid;place-items:center;height:100vh;font:20px sans-serif'>Twitch player (test stand-in): " + u.searchParams.get("channel") + "</body>", contentType: "text/html; charset=utf-8" }); }
  if (u.host === "www.twitch.tv" && u.pathname.startsWith("/embed/")) { log.chatEmbeds = [...(log.chatEmbeds || []), u.pathname + u.search]; return route.fulfill({ body: "<body style='margin:0;background:#18181b;color:#adadb8;display:grid;place-items:center;height:100vh;font:15px sans-serif'>Twitch chat embed (test)</body>", contentType: "text/html" }); }
  if (u.host === "api.betterttv.net") {
    if (u.pathname === "/3/cached/emotes/global") return j([{ id: "bg1", code: "OMEGALUL" }]);
    if (u.pathname.startsWith("/3/cached/users/twitch/")) return j({ channelEmotes: [{ id: "bc1", code: "uwuDance" }], sharedEmotes: [{ id: "bs1", code: "sharedOne" }] });
    if (u.pathname === "/3/cached/frankerfacez/emotes/global") return j([{ id: 9, code: "ZrehplaR", images: { "1x": "https://cdn.betterttv.net/frankerfacez_emote/9/1", "2x": "https://cdn.betterttv.net/frankerfacez_emote/9/2" } }]);
    return j([]);
  }
  if (/img\.test/.test(u.href)) {
    // Varied stand-in pictures (so screenshots aren't a wall of identical blobs): a 16:9 tile for thumbnails, a disc otherwise.
    const hue = [...u.pathname].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
    const wide = /clip-|vod|thumb/.test(u.pathname);
    return route.fulfill({ body: wide ? `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},60%,45%)"/><stop offset="1" stop-color="hsl(${(hue + 60) % 360},60%,25%)"/></linearGradient></defs><rect width="320" height="180" fill="url(#g)"/></svg>` : svg(hue), contentType: "image/svg+xml" });
  }
  // X's picture CDN and a stand-in image-link host: recorded (referrer included), answered with a wide tile.
  if (/(^|\.)twimg\.com$/.test(u.host) || u.host === "pics.example.com" || u.host === "i.imgur.com") {
    log.pics = [...(log.pics || []), { url: u.href, referer: route.request().headers().referer || null }];
    if (u.pathname.includes("missing")) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="340"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2b6cb0"/><stop offset="1" stop-color="#6b46c1"/></linearGradient></defs><rect width="600" height="340" fill="url(#g)"/><circle cx="300" cy="170" r="70" fill="#ffffff33"/></svg>', contentType: "image/svg+xml" });
  }
  // A stand-in GIF host (the real ones are on giphy.com), 4:3 so the size caps are visible.
  if (/(^|\.)giphy\.com$/.test(u.host)) { log.gifs = [...(log.gifs || []), { url: u.href, referer: route.request().headers().referer || null }]; return route.fulfill({ body: '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360"><rect width="480" height="360" fill="#e0457b"/><text x="240" y="190" font-size="48" text-anchor="middle" fill="#fff">GIF</text></svg>', contentType: "image/svg+xml" }); }
  if (u.host === "7tv.io" && u.pathname === "/v3/emote-sets/global") return j({ emotes: [{ name: "PETPET", flags: 1, data: { host: { url: "//cdn.7tv.app/emote/P" } } }] });
  if (u.host === "7tv.io") return j({ emote_set: { emotes: [{ name: "catJAM", flags: 0, data: { host: { url: "//cdn.7tv.app/emote/J" } } }] } });
  if (/jtvnw|cdn\.7tv|cdn\.betterttv/.test(u.href)) return route.fulfill({ body: svg(u.pathname.length * 37 % 360), contentType: "image/svg+xml" });
  return route.fulfill({ status: 404, body: "" });
});
const sockets = [];
let gapMode = false, gapTs = 0;
const ircSockets = [];
await page.routeWebSocket(/irc-ws\.chat\.twitch\.tv/, (ws) => {
  ircSockets.push(ws);
  ws.onMessage((m) => { ws.joined = (ws.joined || "") + m; });
});
const msg = (type, payload) => JSON.stringify({ metadata: { message_type: type }, payload });
await page.routeWebSocket(/eventsub\.wss\.twitch\.tv/, (ws) => { sockets.push(ws); ws.send(msg("session_welcome", { session: { id: "sess" + sockets.length, keepalive_timeout_seconds: 30 } })); });
const chat = (bid, id, user, uid, text, extra = {}) => msg("notification", { subscription: { type: "channel.chat.message" }, event: {
  broadcaster_user_id: bid, message_id: id, chatter_user_id: uid, chatter_user_name: user, chatter_user_login: user.toLowerCase(), color: "#1E90FF", badges: [],
  message: { text, fragments: extra.fragments || [{ type: "text", text }] }, ...extra } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/**
 * Waits for the page to go quiet (no requests in flight, no socket traffic, DOM changes or short timers
 * pending for a moment), but never longer than `max`: it's a faster `sleep(max)`, not a different wait.
 * The first 35ms always pass so anything already on its way (a socket message from this process) arrives.
 */
const settle = async (max = 300) => {
  await sleep(35);
  if (max <= 35) return;
  await page.waitForFunction(() => { const a = window.__act; return !a || (a.inflight === 0 && a.timers === 0 && performance.now() - a.last >= 25); }, null, { timeout: max - 35, polling: "raf" }).catch(() => {});
};
/** Waits up to `max` for something that should happen, and says whether it did. */
const happens = (fn, arg = null, max = 2000) => page.waitForFunction(fn, arg, { timeout: max }).then(() => true, () => false);
/** A promise and the function that lets it go, for holding a mocked answer back. */
const gate = () => { let open; const p = new Promise((res) => { open = res; }); return [p, open]; };
const state = () => page.evaluate(() => ({
  tabs: [...document.querySelectorAll(".tab")].map((t) => t.querySelector(".tab-name").textContent + (t.classList.contains("active") ? "*" : "") + (t.querySelector(".mod-pill").hidden ? "" : "[MOD]") + (t.querySelector(".unread").hidden ? "" : "(" + t.querySelector(".unread").textContent + (t.classList.contains("mentioned") ? "!" : "") + ")")).join(" | "),
  hash: location.hash, input: composer.getText(), placeholder: document.getElementById("message").dataset.placeholder,
  suggest: document.getElementById("suggest").hidden ? null : [...document.querySelectorAll("#suggest .row")].map((r) => r.textContent).join(", "),
  visibleMsgs: [...document.querySelectorAll(".messages:not([hidden]) > li")].map((l) => l.textContent.replace(/(Reply|Delete|Timeout|Ban)+$/, "")).slice(-4),
}));
let passed = 0, failed = 0;
// Settings now lives in the account menu (your picture in the corner).
// Settings opens as collapsed sections; most tests just want every control reachable, so this expands them all.
// (The tests of the sections themselves open Settings by hand.)
const openSettingsUI = async ({ expand = true } = {}) => {
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Settings")');
  if (expand) await page.evaluate(() => document.querySelectorAll("#sheet details.set-group").forEach((d) => { d.open = true; }));
};
const check = (label, cond, extra = "") => {
  cond ? passed++ : failed++;
  console.log((cond ? "PASS " : "FAIL ") + label + (extra && !cond ? "  → " + extra : ""));
};

await page.goto("https://yappa.test/#yappa");
await page.waitForFunction(() => document.body.innerText.includes("Joined #Yappa"));

{
  const cdp = await ctx.newCDPSession(page);
  await page.waitForFunction(() => navigator.serviceWorker.controller || navigator.serviceWorker.ready.then(() => true), null, { timeout: 5000 }).catch(() => {});
  const inst = await cdp.send("Page.getInstallabilityErrors");
  const man = await cdp.send("Page.getAppManifest");
  check("manifest parsed without errors", man.errors.length === 0 && man.url.endsWith("/manifest.webmanifest"), JSON.stringify(man.errors));
  // (Newer Chrome also reports the test setup itself: a throwaway context on a mocked origin.)
  const instErrors = inst.installabilityErrors.filter((e) => !["in-incognito", "not-from-secure-origin"].includes(e.errorId));
  check("installable (no installability errors)", instErrors.length === 0, JSON.stringify(instErrors));
  const sw = await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.scriptURL || null);
  check("manifest name/short_name", man.data && JSON.parse(man.data).name === "Yappa" && JSON.parse(man.data).short_name === "Yappa", man.data && man.data.slice(0, 80));
  check("service worker active", sw === "https://yappa.test/sw.js", String(sw));
}
await page.fill("#channel", "otherchan");
await page.press("#channel", "Enter");
await page.waitForFunction(() => document.body.innerText.includes("Joined #OtherChan"));
let s = await state();
check("two tabs, second active, MOD pill on yappa", s.tabs === "Yappa[MOD] | OtherChan*", s.tabs);
check("both subscribed on one shared session", JSON.stringify(log.subs) === '["yappa@sess1","otherchan@sess1"]', JSON.stringify(log.subs));
check("not a mod in otherchan → no mod hint", !s.placeholder.includes("mod"), s.placeholder);

sockets[0].send(chat("999", "u1", "SomeViewer", "222", "hey @testuser", { fragments: [{ type: "text", text: "hey " }, { type: "mention", text: "@testuser", mention: { user_id: "111" } }] }));
sockets[0].send(chat("999", "u2", "Spammer", "333", "buy followers"));
sockets[0].send(chat("888", "o1", "OtherPerson", "444", "hello other chan catJAM"));
await settle(200);
s = await state();
check("unread + mention badge on background tab", s.tabs === "Yappa[MOD](2!) | OtherChan*", s.tabs);
check("active tab shows only its own messages", s.visibleMsgs.some((t) => t.includes("hello other chan")) && !s.visibleMsgs.some((t) => t.includes("buy followers")));
await page.screenshot({ path: dir + "/t1-tabs.png" });
await shot("chat");

await page.click(".tab:first-child .tab-name");
s = await state();
check("switching clears unread, updates hash", s.tabs === "Yappa*[MOD] | OtherChan" && s.hash === "#yappa", s.tabs + " " + s.hash);
check("mod hint in placeholder", s.placeholder.includes("/ban"), s.placeholder);
const modBtns = await page.$$eval('li[data-id="u2"] .actions button', (bs) => bs.map((b) => b.textContent));
check("mod actions on others' messages", modBtns.join(",") === "Reply,User,Save,Translate,Delete,Timeout,Ban", modBtns.join(","));

await page.tap('li[data-id="u2"] .body');
await settle(100);
await page.screenshot({ path: dir + "/t2-actions.png" });
await shot("mod-actions");
await page.click('li[data-id="u2"] .actions button:has-text("Timeout")');
await page.tap('li[data-id="u2"] .body'); await page.click('li[data-id="u2"] .actions button:has-text("Ban")');
await settle(150);
check("timeout + ban buttons call mod API", JSON.stringify(log.mods.map((m) => m.action + ":" + (m.user_id || m.login) + ":" + (m.duration || "") + ":" + m.broadcaster_id)) === '["timeout:333:600:999","ban:333::999"]', JSON.stringify(log.mods));

await page.click("#message");
await page.keyboard.type("/timeout baduser 10m being rude");
await page.keyboard.press("Enter");
await settle(150);
const last = log.mods.at(-1);
check("/timeout command", last.action === "timeout" && last.login === "baduser" && last.duration === 600 && last.reason === "being rude", JSON.stringify(last));
check("command not sent as chat", log.sent.length === 0);

// autocomplete
await page.keyboard.type("hi :cat");
s = await state();
check(":prefix popup", s.suggest && s.suggest.startsWith("catJAM"), s.suggest);
await page.screenshot({ path: dir + "/t3-suggest.png" });
await shot("emote-autocomplete");
await page.keyboard.press("Enter");
s = await state();
check("Enter accepts after ':'", s.input === "hi catJAM ", JSON.stringify(s.input));
await page.keyboard.type("Kap");
s = await state();
check("bare 3-letter prefix shows popup", s.suggest && s.suggest.startsWith("Kappa"), s.suggest);
await page.keyboard.press("Enter");
await sleep(150);
check("Enter on bare word sends instead of completing", log.sent.at(-1) === "hi catJAM Kap", JSON.stringify(log.sent));
// Typing a whole emote name adds the space by itself, so it shows as the emote right away.
await page.evaluate(() => composer.setText(""));
await page.keyboard.type("Kappa");
s = await state();
check("typing a full emote name adds the space and shows the emote", s.input === "Kappa " && await page.$eval("#message", (m) => !!m.querySelector(".emote, [data-emote], span[style*='background']")) && !s.suggest, JSON.stringify(s));
await page.keyboard.type(" ");
s = await state();
check("a habitual space after the name doesn't make two", s.input === "Kappa ", JSON.stringify(s.input));
await page.keyboard.type("x");
s = await state();
check("the caret stays after the space (typing goes on from there)", s.input === "Kappa x", JSON.stringify(s.input));
await page.keyboard.press("Backspace");
await page.keyboard.press("Backspace");
s = await state();
check("deleting back to the name doesn't add the space again", s.input === "Kappa", JSON.stringify(s.input));
await page.evaluate(() => composer.setText(""));
await page.evaluate(() => active.ext.set("KappaPride", { url: "https://cdn.7tv.app/emote/K", source: "7TV" }));
await page.keyboard.type("Kappa");
s = await state();
check("no auto space while a longer emote starts the same way (KappaPride)", s.input === "Kappa" && /^Kappa/.test(s.suggest || ""), JSON.stringify(s));
await page.keyboard.type("Pride");
s = await state();
check("so the longer name can be typed (then it finishes)", s.input === "KappaPride ", JSON.stringify(s.input));
await page.evaluate(() => active.ext.delete("KappaPride"));
await page.evaluate(() => { active.ext.set("pog", { url: "https://cdn.7tv.app/emote/P", source: "7TV" }); composer.setText(""); });
await page.keyboard.type("poggers");
s = await state();
check("an all-lowercase emote name (an ordinary word) isn't auto-finished", s.input === "poggers", JSON.stringify(s.input));
await page.evaluate(() => { active.ext.delete("pog"); composer.setText(""); });
await page.keyboard.type("yap");
await page.keyboard.press("Tab");
s = await state();
check("Tab completes short prefix", s.input === "yappaHype ", JSON.stringify(s.input));
await page.keyboard.type("@So");
s = await state();
check("@ completes chatters", s.suggest && s.suggest.startsWith("@SomeViewer"), s.suggest);
await page.keyboard.press("Tab");
s = await state();
check("@ inserted", s.input === "yappaHype @SomeViewer ", JSON.stringify(s.input));
await page.evaluate(() => composer.setText(""));

// A draft that moves with you between tabs shows only the emotes this channel has.
{
  const names = await page.evaluate(() => [...tabs.keys()]);
  const [a, b] = [names[0], names[1]];
  await page.evaluate(([a]) => activate(tabs.get(a)), [a]);
  await page.evaluate(([a]) => { tabs.get(a).ext.set("OnlyHere", { url: "https://cdn.7tv.app/emote/O", source: "7TV", zeroWidth: false }); composer.setText(""); }, [a]);
  await page.click("#message");
  await page.keyboard.type("hi OnlyHere ok");
  check("an emote this channel has shows as an emote", (await page.$$eval("#message .ce-emote", (e) => e.map((x) => x.dataset.name))).includes("OnlyHere"));
  await page.evaluate(([b]) => activate(tabs.get(b)), [b]);
  const away = await page.evaluate(() => ({ text: composer.getText(), emotes: [...document.querySelectorAll("#message .ce-emote")].map((x) => x.dataset.name) }));
  check("switching to a channel without it turns it back into plain text (the draft is kept)", away.text === "hi OnlyHere ok" && !away.emotes.includes("OnlyHere"), JSON.stringify(away));
  await page.evaluate(([a]) => activate(tabs.get(a)), [a]);
  check("and back again it's an emote again", (await page.$$eval("#message .ce-emote", (e) => e.map((x) => x.dataset.name))).includes("OnlyHere"));
  await page.evaluate(([a]) => { tabs.get(a).ext.delete("OnlyHere"); composer.setText(""); }, [a]);
}

// Clicking a name shows the badges on that message, and what they mean.
{
  await page.evaluate(() => activate(tabs.get("yappa")));
  sockets[0].send(chat("999", "badged1", "Badgey", "6001", "look at my badges", { badges: [{ set_id: "moderator", id: "1", info: "" }, { set_id: "subscriber", id: "2003", info: "" }, { set_id: "bits", id: "1000", info: "" }, { set_id: "weird-badge", id: "1", info: "" }, { set_id: "mystery", id: "9", info: "" }] }));
  await page.waitForSelector('li[data-id="badged1"]');
  await page.evaluate(() => document.querySelector('li[data-id="badged1"] .name').click());
  await page.waitForSelector("#sheet .card-badges");
  const rows = await page.$$eval("#sheet .card-badge", (rs) => rs.map((r) => ({ title: r.querySelector(".cb-title").textContent, text: (r.querySelector(".hint") || {}).textContent || "", img: !!r.querySelector("img") })));
  check("the user card lists each badge on the clicked message with its icon", rows.length === 5 && rows.slice(0, 4).every((r) => r.img) && rows[0].title === "Moderator" && rows[1].title === "3-Month Subscriber", JSON.stringify(rows));
  check("known badges are explained in words (mod, tier 2 sub with months, bits total)", /Moderates this chat/.test(rows[0].text) && /Tier 2/.test(rows[1].text) && /3 months/.test(rows[1].text) && /1,000 Bits/.test(rows[2].text), JSON.stringify(rows.slice(0, 3)));
  check("an unfamiliar badge falls back to Twitch's description; an unknown one still shows by name", rows[3].text === "Awarded for doing something unusual" && rows[4].title === "mystery" && !rows[4].img, JSON.stringify(rows.slice(3)));
  await page.screenshot({ path: dir + "/t63-badges.png" });
  await shot("user-badges");
  await page.keyboard.press("Escape");
  // No badges: no section.
  sockets[0].send(chat("999", "badged2", "Plainy", "6002", "no badges here"));
  await page.waitForSelector('li[data-id="badged2"]');
  await page.evaluate(() => document.querySelector('li[data-id="badged2"] .name').click());
  await page.waitForSelector("#sheet .card-head");
  check("no badges, no Badges section", !(await page.$("#sheet .card-badges")));
  await page.keyboard.press("Escape");
}

// Tap an emote: its name and where it comes from.
{
  await page.evaluate(() => activate(tabs.get("yappa")));
  sockets[0].send(chat("999", "emotetip1", "Emoter", "6101", "hi Kappa catJAM", { fragments: [
    { type: "text", text: "hi " }, { type: "emote", text: "Kappa", emote: { id: "25", emote_set_id: "0", owner_id: "0", format: ["static"] } },
    { type: "text", text: " " }, { type: "emote", text: "yappaHype", emote: { id: "777", emote_set_id: "5", owner_id: "999", format: ["static"] } },
    { type: "text", text: " catJAM" }] }));
  await page.waitForSelector('li[data-id="emotetip1"] .emote-wrap img');
  const tip = async (sel) => { await page.evaluate((sel) => document.querySelector(sel).click(), sel); await settle(50); return page.evaluate(() => { const t = document.querySelector(".emote-tip"); return t && { name: t.querySelector(".et-name").textContent, src: t.querySelector(".et-src").textContent, add: !!t.querySelector("button"), inView: (() => { const r = t.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; })() }; }); };
  let t1 = await tip('li[data-id="emotetip1"] img[data-emote="Kappa"]');
  check("tapping a Twitch global emote names it and says so", t1 && t1.name === "Kappa" && t1.src === "Twitch · Twitch global emote" && t1.inView, JSON.stringify(t1));
  await page.screenshot({ path: dir + "/t64-emote-tip.png" });
  await shot("emote-tooltip");
  check("it isn't a message selection (no action bar)", await page.evaluate(() => !document.querySelector('li[data-id="emotetip1"]').classList.contains("selected")));
  t1 = await tip('li[data-id="emotetip1"] img[data-emote="yappaHype"]');
  check("tapping another emote replaces the tip; this channel's emote is labelled so", t1 && t1.name === "yappaHype" && /this channel's emote/.test(t1.src) && (await page.$$(".emote-tip")).length === 1, JSON.stringify(t1));
  t1 = await tip('li[data-id="emotetip1"] img[data-emote="catJAM"]');
  check("a third-party emote shows its service", t1 && t1.name === "catJAM" && /^7TV · /.test(t1.src), JSON.stringify(t1));
  check("'Add to message' is offered for an emote you can use here", t1 && t1.add);
  await page.evaluate(() => composer.setText(""));
  await page.click('.emote-tip button');
  check("Add to message puts the emote name in the box and closes the tip", (await page.evaluate(() => composer.getText())).trim() === "catJAM" && !(await page.$(".emote-tip")));
  await page.evaluate(() => composer.setText(""));
  await tip('li[data-id="emotetip1"] img[data-emote="Kappa"]');
  await page.evaluate(() => document.querySelector('li[data-id="emotetip1"] img[data-emote="Kappa"]').click());
  check("tapping the same emote again closes the tip", !(await page.$(".emote-tip")));
  await tip('li[data-id="emotetip1"] img[data-emote="Kappa"]');
  await page.keyboard.press("Escape");
  check("Escape closes it", !(await page.$(".emote-tip")));
  await tip('li[data-id="emotetip1"] img[data-emote="Kappa"]');
  await page.mouse.click(5, 400);
  await settle(100);
  check("tapping elsewhere closes it", !(await page.$(".emote-tip")));
  // A very long name, with both buttons showing, must wrap sensibly instead of one letter per line.
  const longName = "ThisIsAnExtremelyLongEmoteNameThatKeepsGoingAndGoingForeverAndEver";
  await page.evaluate((n) => {
    active.ext.set(n, { url: "data:image/gif;base64,R0lGODlhAQABAAAAACw=", zeroWidth: false, source: "7TV" });
    const img = emoteImg("data:image/gif;base64,R0lGODlhAQABAAAAACw=", n, "7TV", "this channel's emote");
    img.id = "longemote";
    const wrap = document.createElement("span");
    wrap.className = "emote-wrap";
    wrap.appendChild(img);
    document.querySelector('li[data-id="emotetip1"] .body').appendChild(wrap);
  }, longName);
  await tip("#longemote");
  const lt = await page.evaluate(() => { const t = document.querySelector(".emote-tip"), r = t.getBoundingClientRect(), x = t.querySelector(".et-text").getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), textW: Math.round(x.width), buttons: t.querySelectorAll("button").length, inView: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight }; });
  check("a really long emote name wraps in a tidy tooltip", lt.w <= 330 && lt.h < 190 && lt.textW >= 100 && lt.buttons === 2 && lt.inView, JSON.stringify(lt));
  await shot("emote-tooltip-long-name");
  await page.mouse.click(8, 700);
  await page.evaluate(() => document.getElementById("longemote").parentNode.remove());
  // Following the chat: scrolled out of view, the tip goes away; otherwise it stays with its emote.
  await tip('li[data-id="emotetip1"] img[data-emote="Kappa"]');
  await page.evaluate(() => { const l = document.querySelector(".messages:not([hidden])"); l.scrollTop += 3; });
  await settle(100);
  check("a small scroll keeps the tip with its emote", !!(await page.$(".emote-tip")));
  await page.evaluate(() => { const l = document.querySelector(".messages:not([hidden])"); l.scrollTop = 0; });
  await settle(100);
  check("scrolling it out of view closes it", !(await page.$(".emote-tip")));
  await page.evaluate(() => scrollToBottom(active));
}

// =============== moderator tools, whispers, block list, subscription chip, alerts, discovery ===============
{
  const L = () => log.tools.filter((x) => x !== "GET /api/blocks").at(-1); // (the block list reloads by itself a few seconds after sign-in)
  await page.evaluate(() => activate(tabs.get("yappa")));
  await settle(300);

  // Subscription chip
  check("subscription chip shows your tier on a channel you're subscribed to", await page.$eval("#sub-chip", (c) => !c.hidden && c.textContent === "Sub · T2" && /Tier 2/.test(c.title) && /KindPerson/.test(c.title)));
  await page.evaluate(() => activate(tabs.get("otherchan")));
  await settle(300);
  check("no chip where you're not subscribed", await page.$eval("#sub-chip", (c) => c.hidden));
  await page.evaluate(() => activate(tabs.get("yappa")));

  // Info bar: tight icon spacing, and a long stream title scrolls instead of being cut off.
  const gaps = await page.evaluate(() => { const ids = ["video-btn", "pin-btn", "pip-btn", "follow-btn", "modtools-btn"].map((i) => document.getElementById(i)).filter((b) => b && !b.hidden); const r = ids.map((b) => b.getBoundingClientRect()); return r.slice(1).map((x, i) => Math.round(x.left - r[i].right)).filter((g) => g > -50 && g < 50); });
  check("info bar icon buttons sit close together", gaps.length >= 2 && gaps.every((g) => g <= 4), JSON.stringify(gaps));
  await page.evaluate(() => { tabs.get("yappa").stream.title = "A very long stream title that cannot possibly fit in the space the info bar gives it on a phone screen, so it has to scroll"; renderInfo(); });
  const scroll = await page.evaluate(() => { const t = document.querySelector("#live .title"); return { scrolls: t.classList.contains("scrolls"), shift: parseFloat(t.style.getPropertyValue("--shift")), anim: getComputedStyle(t.firstElementChild).animationName }; });
  check("a stream title too long for its space scrolls (slides left to its end)", scroll.scrolls && scroll.shift < -20 && scroll.anim === "title-scroll", JSON.stringify(scroll));
  await page.evaluate(() => { const st = tabs.get("yappa").stream; st.title = "Hi"; st.game_name = ""; renderInfo(); });
  check("a short title stays put", await page.evaluate(() => !document.querySelector("#live .title").classList.contains("scrolls")));
  await page.evaluate(() => { const st = tabs.get("yappa").stream; st.title = "Building a chat app"; st.game_name = "Software and Game Development"; renderInfo(); });

  // Mod tools button: only where you moderate
  check("Mod tools button shows in a channel you moderate", await page.$eval("#modtools-btn", (b) => !b.hidden));
  await page.evaluate(() => activate(tabs.get("otherchan")));
  check("and not elsewhere", await page.$eval("#modtools-btn", (b) => b.hidden));
  await page.evaluate(() => activate(tabs.get("yappa")));

  await page.click("#modtools-btn");
  await page.waitForSelector(".modtools .modes-grid");
  check("mod tools has Chat modes, Announce, Shoutout, Blocked terms, Shield Mode, Unbans, Chatters (and no Banned: it isn't your channel)", JSON.stringify(await page.$$eval(".modtools .browse-tabs button", (b) => b.map((x) => x.textContent))) === '["Chat modes","Announce","Shoutout","Blocked terms","Shield Mode","Unbans","Chatters"]');
  await page.click('.modtools .browse-tabs button:has-text("Announce")');
  await page.waitForSelector(".modtools .tool-body input[type=text]");
  await page.fill(".modtools .tool-body input", "Giveaway at the top of the hour");
  await page.selectOption(".modtools .tool-body select", "purple");
  await page.screenshot({ path: dir + "/t69-modtools.png" });
  await shot("mod-tools");
  await page.click('.modtools button:has-text("Send announcement")');
  await page.waitForSelector('.modtools .tool-msg:has-text("Announcement sent")');
  check("announcement is sent to this channel with the chosen color", L() === 'POST /api/mod/announce {"broadcaster_id":"999","message":"Giveaway at the top of the hour","color":"purple"}', L());
  await page.click('.modtools .browse-tabs button:has-text("Shoutout")');
  await page.fill(".modtools .tool-body input", "@OtherChan");
  await page.click('.modtools button:has-text("Send shoutout")');
  await page.waitForSelector('.modtools .tool-msg:has-text("Shouted out OtherChan")');
  check("shoutout names the channel to promote", L() === 'POST /api/mod/shoutout {"broadcaster_id":"999","to_login":"@OtherChan"}', L());
  await page.click('.modtools .browse-tabs button:has-text("Blocked terms")');
  await page.waitForSelector(".modtools .tool-row");
  check("blocked terms lists the current ones", (await page.textContent(".modtools .tool-row")).includes("spoiler"));
  await page.fill(".modtools .tool-body input", "leaked");
  await page.click('.modtools button:has-text("Block this term")');
  await page.waitForSelector('.modtools .tool-msg:has-text("Term blocked")');
  check("adding a term puts it first", (await page.$$eval(".modtools .tool-row span", (r) => r.map((x) => x.textContent))).join() === "leaked,spoiler");
  await page.click('.modtools .tool-row:has-text("spoiler") button');
  await page.waitForSelector('.modtools .tool-msg:has-text("Term removed")');
  check("removing a term sends its id", L() === 'POST /api/mod/terms/remove {"broadcaster_id":"999","id":"t1"}' && (await page.$$(".modtools .tool-row")).length === 1, L());
  await page.click('.modtools .browse-tabs button:has-text("Shield Mode")');
  await page.waitForSelector('.modtools button:has-text("Turn Shield Mode on")');
  await page.click('.modtools button:has-text("Turn Shield Mode on")');
  await page.waitForSelector('.modtools button:has-text("Turn Shield Mode off")');
  check("Shield Mode turns on", L() === 'POST /api/mod/shield {"broadcaster_id":"999","active":true}' && /is ON/.test(await page.textContent(".modtools .tool-body")), L());
  await page.click('.modtools button:has-text("Turn Shield Mode off")');
  await page.waitForSelector('.modtools button:has-text("Turn Shield Mode on")');
  await page.click('.modtools .browse-tabs button:has-text("Unbans")');
  await page.waitForSelector(".modtools .tool-card");
  check("unban requests show who asked and why", (await page.textContent(".modtools .tool-card")).includes("OldTimer") && (await page.textContent(".modtools .tool-card")).includes("sorry about before!"));
  await page.fill(".modtools .tool-body input", "Welcome back");
  await page.click('.modtools .tool-card button:has-text("Unban")');
  await page.waitForSelector('.modtools .tool-msg:has-text("was unbanned")');
  check("approving sends the note and clears the request", L() === 'POST /api/mod/unbans {"broadcaster_id":"999","id":"r1","status":"approved","text":"Welcome back"}' && !(await page.$(".modtools .tool-card")), L());
  await page.click('.modtools .browse-tabs button:has-text("Chatters")');
  await page.waitForSelector("#tool-chatters .chatter");
  check("chatters shows the total and the names", /1,500 in chat/.test(await page.textContent(".modtools .tool-body")) && (await page.$$("#tool-chatters .chatter")).length === 4);
  await page.fill(".modtools .tool-body input", "car");
  check("and filters them", (await page.$$eval("#tool-chatters .chatter", (c) => c.map((x) => x.textContent))).join() === "Carol");
  await page.keyboard.press("Escape");

  // User card: moderator actions, whisper, block
  sockets[0].send(chat("999", "toolmsg1", "Target", "7001", "hello mods"));
  await page.waitForSelector('li[data-id="toolmsg1"]');
  await page.evaluate(() => { window.prompt = () => "Please stop that"; });
  await page.evaluate(() => document.querySelector('li[data-id="toolmsg1"] .name').click());
  await page.waitForSelector("#sheet .card-actions");
  const cardBtns = await page.$$eval("#sheet .card-actions button", (b) => b.map((x) => x.textContent));
  check("the user card offers Warn, Monitor/Restrict/Clear, Shout out, Whisper and Block", ["Warn", "Monitor", "Restrict", "Clear mark", "Shout out", "Whisper", "Block"].every((x) => cardBtns.includes(x)), JSON.stringify(cardBtns));
  await page.click('#sheet .card-actions button:has-text("Warn")');
  await settle(200);
  check("Warn sends the reason", log.tools.some((x) => x === 'POST /api/mod/warn {"broadcaster_id":"999","user_id":"7001","reason":"Please stop that"}'), JSON.stringify(log.tools.slice(-3)));
  await page.evaluate(() => document.querySelector('li[data-id="toolmsg1"] .name').click());
  await page.waitForSelector("#sheet .card-actions");
  await page.click('#sheet .card-actions button:has-text("Restrict")');
  await settle(200);
  check("Restrict marks them as a suspicious user", log.tools.some((x) => x === 'POST /api/mod/suspicious {"broadcaster_id":"999","user_id":"7001","status":"RESTRICTED"}'));
  await page.evaluate(() => document.querySelector('li[data-id="toolmsg1"] .name').click());
  await page.waitForSelector("#sheet .card-actions");
  await page.click('#sheet .card-actions button:has-text("Block")');
  await settle(200);
  check("Block blocks them on Twitch and hides their messages", log.tools.some((x) => x === 'POST /api/blocks {"user_id":"7001","block":true}') && await page.$eval('li[data-id="toolmsg1"]', (l) => l.classList.contains("ignored")));
  await page.evaluate(() => document.querySelector('li[data-id="toolmsg1"] .name').click());
  await page.waitForSelector("#sheet .card-actions");
  await page.click('#sheet .card-actions button:has-text("Unblock")');
  await settle(200);
  check("Unblock undoes it", log.tools.some((x) => x === 'POST /api/blocks {"user_id":"7001","block":false}') && await page.$eval('li[data-id="toolmsg1"]', (l) => !l.classList.contains("ignored")));
  // Your Twitch block list is applied when you connect.
  sockets[0].send(chat("999", "blockedmsg", "BlockedGuy", "7777", "you can't see me"));
  await page.waitForSelector('li[data-id="blockedmsg"]', { state: "attached" });
  await page.evaluate(() => toolsReloadBlocks());
  await settle(300);
  check("messages from people on your Twitch block list are hidden", await page.$eval('li[data-id="blockedmsg"]', (l) => l.classList.contains("ignored")));
  await page.evaluate(() => { settings.syncBlocks = false; saveSettings(); toolsReloadBlocks(); });
  await settle(200);
  check("unless you turn that off", await page.$eval('li[data-id="blockedmsg"]', (l) => !l.classList.contains("ignored")));
  await page.evaluate(() => document.querySelector('li[data-id="blockedmsg"] .name').click());
  await page.waitForSelector("#sheet .card-actions");
  const offCard = await page.$$eval("#sheet .card-actions button", (b) => b.map((x) => x.textContent));
  check("with the block list setting off, someone you blocked is still offered Unblock", offCard.includes("Unblock") && !offCard.includes("Block"), JSON.stringify(offCard));
  await page.keyboard.press("Escape");
  await page.evaluate(() => { settings.syncBlocks = true; saveSettings(); toolsReloadBlocks(); });
  await settle(200);

  // Feeds
  sockets[0].send(chat("999", "susp1", "Shady", "7002", "buy my stuff"));
  await page.waitForSelector('li[data-id="susp1"]');
  sockets[0].send(msg("notification", { subscription: { type: "channel.suspicious_user.message" }, event: { broadcaster_user_id: "999", user_id: "7002", user_login: "shady", user_name: "Shady", low_trust_status: "restricted", ban_evasion_evaluation: "likely", types: ["ban_evader"], message: { message_id: "susp1", text: "buy my stuff", fragments: [] } } }));
  await page.waitForSelector('li[data-id="susp1"] .flag.suspicious');
  check("a message from a suspicious user is flagged, saying why", /restricted, likely ban evader/.test(await page.textContent('li[data-id="susp1"] .flag.suspicious')));
  sockets[0].send(msg("notification", { subscription: { type: "channel.suspicious_user.message" }, event: { broadcaster_user_id: "999", user_id: "7003", user_login: "early", user_name: "Early", low_trust_status: "active_monitoring", ban_evasion_evaluation: "possible", types: [], message: { message_id: "susp2", text: "first", fragments: [] } } }));
  sockets[0].send(chat("999", "susp2", "Early", "7003", "first"));
  await page.waitForSelector('li[data-id="susp2"] .flag.suspicious');
  check("the flag also lands when the flagged event arrives before the message", /monitored, possible ban evader/.test(await page.textContent('li[data-id="susp2"] .flag.suspicious')));
  const restricted = (id, uid, login, text) => msg("notification", { subscription: { type: "channel.suspicious_user.message" }, event: { broadcaster_user_id: "999", user_id: uid, user_login: login, user_name: login[0].toUpperCase() + login.slice(1), low_trust_status: "restricted", ban_evasion_evaluation: "possible", types: [], message: { message_id: id, text, fragments: [{ type: "text", text }] } } });
  sockets[0].send(restricted("held1", "7020", "muzzled", "nobody hears me"));
  await page.waitForSelector('li[data-id="held1"]');
  const held = await page.$eval('li[data-id="held1"]', (l) => ({ text: l.textContent, buttons: l.querySelectorAll("button").length }));
  check("a restricted person's message, which never reaches chat, is shown to moderators and says so", /Restricted: only moderators see this \(possible ban evader\)/.test(held.text) && /Muzzled: nobody hears me/.test(held.text) && held.buttons === 0, JSON.stringify(held));
  await page.evaluate(() => {
    const ev = (id, uid) => ({ broadcaster_user_id: "999", user_id: uid, user_login: "x", user_name: "X", low_trust_status: "restricted", message: { message_id: id, text: "older", fragments: [] } });
    handleEvent("channel.suspicious_user.message", ev("held2", "7021"), Number(document.querySelector('li[data-id="held1"]').dataset.ts) - 1);
    handleEvent("channel.suspicious_user.message", ev("held3", "7022"), Date.now());
    settings.hidden.push({ id: "7022", name: "X" });
  });
  await page.waitForSelector('li[data-id="held3"]', { state: "attached" });
  check("...in time order, and hidden if you ignore them", await page.evaluate(() => { const h2 = document.querySelector('li[data-id="held2"]'), h3 = document.querySelector('li[data-id="held3"]'); return !!(h2.compareDocumentPosition(document.querySelector('li[data-id="held1"]')) & Node.DOCUMENT_POSITION_FOLLOWING) && h3.classList.contains("ignored"); }));
  await page.evaluate(() => { settings.hidden = settings.hidden.filter((h) => h.id !== "7022"); });
  sockets[0].send(chat("999", "held1", "Muzzled", "7020", "nobody hears me"));
  await page.waitForSelector('li[data-id="held1"] .actions', { state: "attached" });
  check("...and if it turns up in chat after all, that replaces the line", await page.$$eval('li[data-id="held1"]', (l) => l.length === 1 && !l[0].classList.contains("withheld")));
  const ev2 = (extra) => msg("notification", { subscription: { type: "channel.moderate" }, event: { broadcaster_user_id: "999", moderator_user_id: "50", moderator_user_login: "modbot", moderator_user_name: "ModBot", ...extra } });
  sockets[0].send(ev2({ action: "ban", ban: { user_name: "Troll", reason: "spam" } }));
  await settle(200);
  check("moderator actions aren't shown unless you turn the log on", !(await page.$$eval("li.modlog", (l) => l.some((x) => /banned Troll/.test(x.textContent)))));
  await page.evaluate(() => { settings.modLog = true; saveSettings(); });
  sockets[0].send(ev2({ action: "ban", ban: { user_name: "Troll", reason: "spam" } }));
  sockets[0].send(ev2({ action: "timeout", timeout: { user_name: "Mouthy", reason: "rude", expires_at: new Date(Date.now() + 600e3).toISOString() } }));
  sockets[0].send(ev2({ action: "delete", delete: { user_name: "Mouthy", message_body: "bad words" } }));
  sockets[0].send(ev2({ action: "slow", slow: { wait_time_seconds: 30 } }));
  await settle(300);
  const logLines = await page.$$eval("li.modlog", (l) => l.map((x) => x.textContent));
  check("with the log on, bans, timeouts, deletions and chat modes appear as lines", ["ModBot banned Troll: spam", "ModBot timed out Mouthy for 10m: rude", "ModBot deleted a message from Mouthy: \u201cbad words\u201d", "ModBot turned on slow mode (30s)"].every((t) => logLines.includes(t)), JSON.stringify(logLines.slice(-5)));
  sockets[0].send(ev2({ action: "approve_unban_request", unban_request: { is_approved: true, user_name: "Sorry", user_login: "sorry", moderator_message: "" } }));
  sockets[0].send(ev2({ action: "add_blocked_term", automod_terms: { action: "add", list: "blocked", terms: ["one", "two", "three", "four", "five", "six"], from_automod: false } }));
  sockets[0].send(ev2({ action: "shared_chat_ban", shared_chat_ban: { user_name: "Visitor", reason: "spam" } }));
  sockets[0].send(ev2({ action: "timeout", timeout: { user_name: "Longer", reason: "", expires_at: new Date(Date.now() + 90 * 60e3).toISOString() } }));
  await page.waitForFunction(() => [...document.querySelectorAll("li.modlog")].some((l) => /Longer/.test(l.textContent)));
  const more = await page.$$eval("li.modlog", (l) => l.map((x) => x.textContent));
  check("the log names who an unban request was from, which terms, shared-chat actions, and exact timeout lengths", ["ModBot approved an unban request from Sorry", "ModBot added a blocked term: \u201cone\u201d, \u201ctwo\u201d, \u201cthree\u201d, \u201cfour\u201d, \u201cfive\u201d and 1 more", "ModBot banned Visitor in shared chat: spam", "ModBot timed out Longer for 1h 30m"].every((t) => more.includes(t)), JSON.stringify(more.slice(-4)));
  await page.evaluate(() => { settings.modLog = false; saveSettings(); });
  sockets[0].send(msg("notification", { subscription: { type: "channel.unban_request.create" }, event: { id: "r2", broadcaster_user_id: "999", user_id: "7004", user_login: "banned1", user_name: "Banned1", text: "I'm sorry", created_at: new Date().toISOString() } }));
  await page.waitForFunction(() => document.getElementById("modtools-count").textContent === "1" && !document.getElementById("modtools-count").hidden);
  check("a new unban request says so in chat and puts a count on the Mod tools icon", (await page.$$eval("li.modlog", (l) => l.some((x) => /Banned1 asked to be unbanned: \u201cI'm sorry\u201d/.test(x.textContent)))));
  await page.evaluate(() => { tabs.get("yappa").unbanCount = 0; renderInfo(); });
  // Shared chat
  sockets[0].send(chat("999", "shared1", "Visitor", "7005", "hi from another chat", { source_broadcaster_user_id: "888", source_broadcaster_user_name: "OtherChan" }));
  await page.waitForSelector('li[data-id="shared1"] .shared-pill');
  check("a message from another channel in a shared chat names where it came from", (await page.textContent('li[data-id="shared1"] .shared-pill')) === "OtherChan");
  sockets[0].send(chat("999", "notshared", "Local", "7006", "just us", { source_broadcaster_user_id: "999", source_broadcaster_user_name: "Yappa" }));
  await page.waitForSelector('li[data-id="notshared"]');
  check("messages from this channel itself get no label", !(await page.$('li[data-id="notshared"] .shared-pill')));

  // Whispers
  sockets[0].send(msg("notification", { subscription: { type: "user.whisper.message" }, event: { from_user_id: "7010", from_user_login: "whisperer", from_user_name: "Whisperer", to_user_id: "111", whisper_id: "w1", whisper: { text: "psst, got a minute?" } } }));
  await page.waitForSelector("#profile-btn.has-whisper");
  check("an incoming whisper puts a dot on your picture", true);
  await page.click("#profile-btn");
  check("and a count on Whispers in the menu", (await page.$$eval("#account-menu button", (b) => b.map((x) => x.textContent))).includes("Whispers (1)"));
  await page.click('#account-menu button:has-text("Whispers")');
  await page.waitForSelector(".tool-thread");
  await page.click(".tool-thread");
  await page.waitForSelector(".whisper-msg");
  check("opening the thread shows the message and clears the dot", (await page.textContent(".whisper-log")).includes("psst, got a minute?") && await page.$eval("#profile-btn", (b) => !b.classList.contains("has-whisper")));
  await page.fill('.tools input[type=text]', "sure, what's up");
  await page.screenshot({ path: dir + "/t70-whispers.png" });
  await shot("whispers");
  await page.click('.tools button:has-text("Send")');
  await page.waitForSelector(".whisper-msg.mine");
  check("replying sends the whisper and shows it", log.tools.some((x) => x === 'POST /api/whisper {"user_id":"7010","message":"sure, what\'s up"}') && (await page.textContent(".whisper-msg.mine")) === "sure, what's up");
  const whisper = (id, uid, name, text) => sockets[0].send(msg("notification", { subscription: { type: "user.whisper.message" }, event: { from_user_id: uid, from_user_login: name.toLowerCase(), from_user_name: name, to_user_id: "111", whisper_id: id, whisper: { text } } }));
  const whisperBox = () => page.evaluate(() => { const i = document.querySelector(".tools input[type=text]"); return { value: i.value, focused: document.activeElement === i, log: document.querySelector(".whisper-log").textContent }; });
  await page.focus(".tools input[type=text]");
  await page.keyboard.type("half a re");
  whisper("w2", "7010", "Whisperer", "still there?");
  await page.waitForFunction(() => document.querySelector(".whisper-log").textContent.includes("still there?"));
  await page.keyboard.type("ply");
  let wb = await whisperBox();
  check("a whisper arriving while you type joins the thread without taking the reply box away", wb.focused && wb.value === "half a reply", JSON.stringify(wb));
  whisper("w3", "7011", "Otherone", "hi, someone else");
  await page.waitForSelector("#profile-btn.has-whisper");
  await page.click('.tools button:has-text("All whispers")');
  await page.click('.tool-thread:has-text("Otherone")');
  wb = await whisperBox();
  check("a reply half-written to one person isn't carried into another's thread", wb.value === "" && /someone else/.test(wb.log), JSON.stringify(wb));
  await page.click('.tools button:has-text("All whispers")');
  await page.click('.tool-thread:has-text("Whisperer")');
  check("...and is still there when you go back", (await whisperBox()).value === "half a reply");
  let letWhisper;
  const whisperGate = new Promise((ok) => { letWhisper = ok; });
  toolHook = async (u) => { if (u.pathname === "/api/whisper") await whisperGate; };
  const whispersSent = () => log.tools.filter((x) => x.startsWith("POST /api/whisper ")).length;
  const sent0 = whispersSent();
  await page.focus(".tools input[type=text]");
  await page.click('.tools button:has-text("Send")');
  whisper("w4", "7010", "Whisperer", "hello?");
  await page.waitForFunction(() => document.querySelector(".whisper-log").textContent.includes("hello?"));
  await page.keyboard.press("Enter");
  const midSend = await page.$eval('.tools button:has-text("Send")', (b) => b.disabled);
  letWhisper();
  await page.waitForFunction(() => [...document.querySelectorAll(".whisper-msg.mine")].some((x) => x.textContent === "half a reply"));
  toolHook = null;
  wb = await whisperBox();
  check("a whisper can't be sent twice while it's on its way; then the box is empty and keeps the focus", midSend && whispersSent() === sent0 + 1 && wb.value === "" && wb.focused, JSON.stringify([midSend, whispersSent() - sent0, wb]));
  await page.keyboard.press("Escape");
  // System notifications follow the Notifications setting.
  await page.evaluate(() => {
    window.__notes = [];
    window.__realNotification = window.Notification;
    window.Notification = class { constructor(t) { __notes.push(t); } static permission = "granted"; };
    window.__realShow = ServiceWorkerRegistration.prototype.showNotification;
    ServiceWorkerRegistration.prototype.showNotification = async (t) => { __notes.push(t); };
  });
  const unbanAsk = (id) => sockets[0].send(msg("notification", { subscription: { type: "channel.unban_request.create" }, event: { id, broadcaster_user_id: "999", user_id: "7030", user_login: "asker", user_name: "Asker", text: "please", created_at: new Date().toISOString() } }));
  await page.evaluate(() => { activate(tabs.get("otherchan")); settings.notify = false; });
  whisper("w5", "7011", "Otherone", "quietly"); unbanAsk("n1");
  await settle(300);
  const quiet = await page.evaluate(() => __notes.splice(0));
  await page.evaluate(() => { settings.notify = true; });
  whisper("w6", "7011", "Otherone", "loudly"); unbanAsk("n2");
  await settle(300);
  const loud = await page.evaluate(() => __notes.splice(0));
  await page.evaluate(() => { settings.channels.yappa = { notify: "off" }; });
  unbanAsk("n3");
  await settle(300);
  const chanOff = await page.evaluate(() => __notes.splice(0));
  check("whispers and unban requests only notify with Notifications on (and the channel not set to Never)", quiet.length === 0 && loud.join() === "Whisper from Otherone,Unban request in #Yappa" && chanOff.length === 0, JSON.stringify([quiet, loud, chanOff]));
  await page.evaluate(() => { window.Notification = window.__realNotification; ServiceWorkerRegistration.prototype.showNotification = window.__realShow; delete settings.channels.yappa; settings.notify = false; saveSettings(); const t = tabs.get("yappa"); t.unbanIds = new Set(); t.unbanCount = 0; activate(t); });

  // Go-live alerts and stream changes
  await page.evaluate(() => { settings.liveAlerts = true; saveSettings(); toolsLiveSettingChanged(); });
  await settle(300);
  const before = await page.$$eval("li.live-note", (l) => l.length);
  await page.evaluate(() => { following = null; });
  await page.evaluate(async () => { await toolsPollLive(); });
  check("the first look only learns who is live (no alerts for existing streams)", (await page.$$eval("li.live-note", (l) => l.length)) === before);
  await page.evaluate(() => { toolsLiveSettingChanged(); });
  await settle(300);
  log.followingMode = 1;
  followingMode = "newlive";
  await page.evaluate(async () => { await toolsPollLive(); });
  await page.waitForSelector("li.live-note");
  check("a followed channel going live is announced in chat with an Open button", (await page.textContent("li.live-note")).includes("NewStreamer went live") && !!(await page.$("li.live-note button")));
  followingMode = "ok";
  await page.evaluate(() => { settings.liveAlerts = false; saveSettings(); });
  await page.evaluate(() => { tabs.get("yappa").stream = { user_id: "999", title: "old title", game_name: "Old Game", viewer_count: 1, started_at: new Date().toISOString() }; });
  await page.evaluate(async () => { await refreshStreams(); });
  await settle(200);
  const lines = await page.$$eval("li.sys", (l) => l.map((x) => x.textContent));
  check("a title and category change in a channel you have open is noted in its chat", lines.some((x) => x === "Stream title changed: Building a chat app") && lines.some((x) => x === "Category changed: Old Game → Software and Game Development"), JSON.stringify(lines.slice(-4)));

  // Discovery
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Discover streams")');
  await page.waitForSelector(".discover .disc-row");
  check("Discover starts with the top live streams", (await page.textContent(".discover")).includes("Top live streams") && (await page.textContent(".disc-row")).includes("TopStreamer") && (await page.textContent(".disc-row")).includes("45k watching"));
  await page.screenshot({ path: dir + "/t71-discover.png" });
  await shot("discover");
  await page.focus(".discover input");
  await page.keyboard.type("mi");
  await page.waitForSelector(".discover .disc-row:has-text(\"Findable\")");
  await page.keyboard.type("ne");
  const typed = await page.evaluate(() => { const i = document.querySelector(".discover input"); return [i.value, document.activeElement === i]; });
  check("results arriving while you type leave the search box (and the phone keyboard) alone", typed[0] === "mine" && typed[1], JSON.stringify(typed));
  await page.fill(".discover input", "mine");
  await page.waitForSelector(".discover .disc-row:has-text(\"Findable\")");
  check("typing searches channels (live first) and offers matching categories", (await page.$$eval(".discover .disc-row b", (b) => b.map((x) => x.textContent))).join() === "Findable,Sleepy (offline)" && (await page.$$eval(".discover .browse-tabs button", (b) => b.map((x) => x.textContent))).includes("Minecraft"));
  await page.click('.discover .browse-tabs button:has-text("Minecraft")');
  await page.waitForSelector('.discover:has-text("Live in Minecraft")');
  check("choosing a category lists its live streams", log.discover.at(-1) === "/api/discover/top?game_id=27471" && (await page.textContent(".disc-row")).includes("Minecraft run"));
  check("...and empties the search box", (await page.inputValue(".discover input")) === "");
  // A page cursor Twitch no longer takes: Try again starts the list over instead of repeating it.
  discoverRestart = true;
  await page.click('.discover button:has-text("All categories")');
  await page.waitForSelector('.discover button:has-text("Load more")');
  await page.click('.discover button:has-text("Load more")');
  await page.waitForSelector(".discover .tool-msg.err");
  check("a refused next page says so", /didn't accept/.test(await page.textContent(".discover .tool-msg.err")));
  await page.click('.discover button:has-text("Try again")');
  await page.waitForSelector('.discover button:has-text("Load more")');
  check("...and Try again reloads the list from the start", log.discover.at(-1) === "/api/discover/top" && (await page.$$(".disc-row")).length === 1, log.discover.at(-1));
  discoverRestart = false;
  await page.click('.discover .disc-row button:has-text("Open")');
  await page.waitForFunction(() => location.hash === "#topstreamer");
  check("Open opens the channel in a tab", true);
  await page.evaluate(() => closeTab(tabs.get("topstreamer")));
  await page.evaluate(() => activate(tabs.get("yappa")));
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Discover streams")');
  await page.waitForSelector(".discover .disc-row");
  await page.fill(".discover input", "ab");
  await page.click("#sheet-close");
  await sleep(500); // (the search waits 350ms after the last key)
  check("closing Discover right after typing keeps it closed", await page.$eval("#sheet", (n) => n.hidden));
  // The channel box also searches Twitch.
  await page.fill("#channel", "");
  await page.type("#channel", "find");
  await page.waitForSelector('#follow-list .fl-row[data-find="findable"]');
  check("typing in the channel box also lists matching channels from all of Twitch", (await page.textContent("#follow-list")).includes("On Twitch") && (await page.textContent('#follow-list .fl-row[data-find="findable"]')).includes("Minecraft"));
  await page.click('#follow-list .fl-row[data-find="findable"]');
  await page.waitForFunction(() => location.hash === "#findable");
  await page.evaluate(() => closeTab(tabs.get("findable")));
  await page.evaluate(() => activate(tabs.get("yappa")));
  await settle(300);
  log.unsubs.length = 0; // (the tabs opened just above)
  // Schedule
  await page.click("#clips-btn");
  await page.click('#browse-body .browse-tabs button:has-text("Schedule")');
  await page.waitForSelector("#browse-body .brow.sched");
  const sched = await page.$$eval("#browse-body .brow.sched", (r) => r.map((x) => ({ t: x.querySelector(".bt").textContent, s: x.querySelector(".bs").textContent, c: x.classList.contains("canceled") })));
  check("the Schedule tab lists upcoming streams, marking recurring and canceled ones", sched.length === 2 && sched[0].t === "Friday night stream" && /Just Chatting · weekly/.test(sched[0].s) && sched[1].c && /canceled/.test(sched[1].s), JSON.stringify(sched));
  await page.keyboard.press("Escape");

  // Without the new permissions: nothing offered, reconnect inside the panels.
  toolsScope = false;
  await page.evaluate(() => { status.twitch.missingOptionalScopes = ["moderator:manage:announcements", "user:manage:whispers", "user:read:subscriptions"]; renderInfo(); });
  check("the Mod tools icon stays (chat modes need no new permission)", await page.$eval("#modtools-btn", (b) => !b.hidden));
  await page.evaluate(() => { status.twitch.missingOptionalScopes = []; renderInfo(); });
  await page.click("#modtools-btn");
  await page.click('.modtools .browse-tabs button:has-text("Announce")');
  await page.fill(".modtools .tool-body input[type=text]", "hello");
  await page.click('.modtools button:has-text("Send announcement")');
  await page.waitForSelector('.modtools a[href="/auth/login"]');
  check("a tool whose permission is missing shows a reconnect link, and the other tabs still work", (await page.textContent(".modtools")).includes("Reconnect Twitch") && (await page.$$(".modtools .browse-tabs button")).length === 7);
  await page.click('.modtools .browse-tabs button:has-text("Chat modes")');
  await page.waitForSelector(".modtools .modes-grid");
  check("chat modes still work then", true);
  toolsScope = true;
  await page.keyboard.press("Escape");
}

// close tab
await page.click(".tab:nth-child(2) .tab-close");
await settle(150);
s = await state();
check("closing tab unsubscribes it", JSON.stringify(log.unsubs) === '["otherchan-s1","otherchan-s2"]' && s.tabs === "Yappa*[MOD]", s.tabs + " " + JSON.stringify(log.unsubs));
check("tabs persisted", (await page.evaluate(() => localStorage.getItem("tabs"))) === '["yappa"]');

// session migration then hard drop
sockets[0].send(msg("session_reconnect", { session: { reconnect_url: "wss://eventsub.wss.twitch.tv/ws?r=1" } }));
await settle(300);
const subsBefore = log.subs.length;
check("migration does not resubscribe", log.subs.length === subsBefore);
sockets[1].close();
await page.waitForFunction(() => document.body.innerText.match(/Reconnected to #Yappa/g)?.length >= 1, null, { timeout: 5000 });
check("hard drop → reconnect + resubscribe", log.subs.at(-1) === "yappa@sess3", JSON.stringify(log.subs));

// reload restores tabs
await page.fill("#channel", "otherchan"); await page.press("#channel", "Enter");
await page.waitForFunction(() => document.querySelectorAll(".tab").length === 2);
await page.reload();
await page.waitForFunction(() => document.querySelectorAll(".tab.joined").length === 2, null, { timeout: 5000 });
s = await state();
check("reload restores tabs", s.tabs.replace("*", "") === "Yappa[MOD] | OtherChan", s.tabs);

// ---- color cycling: per message ----
const hdr = await page.evaluate(() => { const h = document.querySelector("header"); const open = h.querySelector("form button").getBoundingClientRect(), gear = document.getElementById("profile-btn").getBoundingClientRect(); return { h: Math.round(h.getBoundingClientRect().height), sameRow: Math.abs(open.top - gear.top) < 8 && gear.left > open.right, swatchInHeader: !!h.querySelector(".swatch") }; });
check("the header is one row, with no color swatch in it", hdr.sameRow && !hdr.swatchInHeader && hdr.h < 70, JSON.stringify(hdr));
await openSettingsUI();
check("color controls in Settings", (await page.textContent("#sheet-body")).includes("Chat color") && !!(await page.$("#sheet-body #cycle")));
await page.click("#cycle");
await page.waitForFunction(() => document.getElementById("cycle").textContent === "Stop cycling");
check("toggle on → POST /api/cycle and header shows new color", JSON.stringify(log.cycle) === "[true]" && (await page.textContent("#color")) === "#11AA22 - 1", await page.textContent("#color"));
await page.screenshot({ path: dir + "/t5-cycle.png" });
await shot("color-cycling");
await page.click("#sheet-close");
await page.fill("#message", "colorful message");
await page.press("#message", "Enter");
await settle(300);
await openSettingsUI();
await page.waitForFunction(() => document.getElementById("color").textContent.endsWith(" - 2"), null, { timeout: 3000 });
check("sending a message updates the color (seen in Settings)", (await page.textContent("#color")).endsWith(" - 2"), await page.textContent("#color"));
await page.click("#cycle");
await page.waitForFunction(() => document.getElementById("cycle").textContent === "Cycle color");
check("toggle off", JSON.stringify(log.cycle) === "[true,false]");
await page.click("#sheet-close");

// ---- first-time chatters, history, deletions ----
await page.click(".tab:first-child .tab-name");
await page.waitForSelector(".messages:not([hidden]) li.historical", { timeout: 3000 }).catch(() => {});
s = await state();
check("history loaded above join line", s.visibleMsgs.length && (await page.$$eval('.messages:not([hidden]) li', (ls) => ls.map((l) => l.textContent)).then((t) => t.findIndex((x) => x.includes(" from history")) < t.findIndex((x) => x.includes("Joined #Yappa")) && t.findIndex((x) => x.includes(" from history")) > t.findIndex((x) => x.includes("start of chat history")))));
check("history emote parsed from IRC tags", await page.$eval('li[data-id="h1"]', (l) => !!l.querySelector('img[alt="Kappa"]')));
check("first-time flag from history", await page.$eval('li[data-id="h2"]', (l) => l.classList.contains("first") && l.textContent.includes("First-time chatter")));
check("anon IRC joined channels", ircSockets.length >= 1 && /JOIN #yappa/.test(ircSockets.at(-1).joined) && /NICK justinfan/.test(ircSockets.at(-1).joined), ircSockets.at(-1)?.joined);
const cur = () => sockets.at(-1);
// live message, IRC says it's a first message (IRC arrives after EventSub)
cur().send(chat("999", "live-first", "FreshFace", "601", "hello!!"));
await settle(100);
ircSockets.at(-1).send("@badges=;first-msg=1;id=live-first;room-id=999 :freshface!freshface@x PRIVMSG #yappa :hello!!\r\n");
await settle(100);
check("first-time flag from IRC (arriving after EventSub)", await page.$eval('li[data-id="live-first"]', (l) => l.classList.contains("first")));
// IRC first, then EventSub
ircSockets.at(-1).send("@first-msg=1;id=live-first2 :a!a@x PRIVMSG #yappa :yo\r\n");
await settle(50);
cur().send(chat("999", "live-first2", "Another", "602", "yo"));
await settle(100);
check("first-time flag from IRC (arriving before EventSub)", await page.$eval('li[data-id="live-first2"]', (l) => l.classList.contains("first")));
// deletion keeps content
cur().send(chat("999", "del1", "Rude", "603", "something rude"));
await settle(50);
cur().send(msg("notification", { subscription: { type: "channel.chat.message_delete" }, event: { broadcaster_user_id: "999", message_id: "del1" } }));
cur().send(chat("999", "ban1", "Banned", "604", "spam spam"));
await settle(50);
cur().send(msg("notification", { subscription: { type: "channel.chat.clear_user_messages" }, event: { broadcaster_user_id: "999", target_user_id: "604", target_user_name: "Banned" } }));
await settle(100);
check("deleted message keeps its content + flag", await page.$eval('li[data-id="del1"]', (l) => l.classList.contains("deleted") && l.querySelector(".body").textContent === "something rude" && l.textContent.includes("Deleted by a moderator")));
check("banned user's message keeps content + flag", await page.$eval('li[data-id="ban1"]', (l) => l.classList.contains("deleted") && l.querySelector(".body").textContent === "spam spam" && l.textContent.includes("timed out or banned")));
await page.evaluate(() => document.querySelector('.messages:not([hidden])').scrollTop = 1e9);
await page.screenshot({ path: dir + "/t4-flags.png" });
await shot("message-flags");

// ---- hidden: unread in title ----
await page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); document.dispatchEvent(new Event("visibilitychange")); });
cur().send(chat("999", "bg1", "Someone", "605", "while you were away"));
cur().send(chat("888", "bg2", "Else", "606", "other tab too"));
await settle(150);
check("title shows unread while hidden", (await page.title()) === "(2) Yappa", await page.title());
await page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => false }); document.dispatchEvent(new Event("visibilitychange")); });
await settle(50);
check("title resets when visible", (await page.title()) === "Yappa", await page.title());

// ---- dead socket: watchdog notices silence, reconnects, backfills the gap ----
const subsBeforeDeath = log.subs.length;
const socketsBefore = sockets.length;
await page.evaluate(() => { keepaliveMs = 1000; silenceGraceMs = 300; resumedAt = 0; });   // speed up the watchdog for the test
gapMode = true; gapTs = Date.now() + 200;                              // messages sent "while dead"
await page.waitForFunction(() => document.body.innerText.includes("Caught up on"), null, { timeout: 15000 });
await settle(400);
await page.evaluate(() => { silenceGraceMs = 5000; });
check("silent socket detected and replaced", sockets.length > socketsBefore && log.subs.length > subsBeforeDeath, sockets.length + " sockets");
const gap = await page.$$eval('.messages:not([hidden]) li', (ls) => ls.map((l) => l.textContent));
const iG1 = gap.findIndex((t) => t.includes("you missed this one")), iRe = gap.findIndex((t) => t.includes("Caught up on"));
check("missed messages backfilled above the reconnect line", iG1 >= 0 && iG1 < iRe, gap.slice(-5).join(" ‖ "));
check("reconnect line reports catch-up", gap[iRe] && gap[iRe].includes("Caught up on 2 missed messages"), gap[iRe]);
check("backfilled @mention highlighted", await page.$eval('li[data-id="g2"]', (l) => l.classList.contains("mentioned")));
check("reconnect asks only for the gap; first join asks for 100", log.history.some((h) => h === "yappa?limit=100") && log.history.slice(-2).some((h) => /^yappa\?limit=100&after=\d+$/.test(h)), JSON.stringify(log.history.slice(-3)));
check("no duplicate history after reconnect", (await page.$$('.messages:not([hidden]) li[data-id="h1"]')).length === 1);
await page.evaluate(() => { keepaliveMs = 30000; });

// =============== batch: live status, modes, BTTV/FFZ, cheers, AutoMod, user cards, hide, search, highlights, cycle bump, font ===============
await page.click(".tab:first-child .tab-name");
await page.waitForFunction(() => !document.querySelector(".tab:first-child .live-pill").hidden, null, { timeout: 5000 });
check("tab shows live viewer count", (await page.textContent(".tab:first-child .live-pill")) === "1.2k");
check("info bar: live + title + mode chips", await page.$eval("#infobar", (b) => !b.hidden && b.textContent.includes("1.2k") && b.textContent.includes("Building a chat app") && b.textContent.includes("Slow 10s")), await page.textContent("#infobar"));
check("other (offline, non-mod) tab has no live pill", await page.$eval(".tab:nth-child(2) .live-pill", (p) => p.hidden));
// Modes panel
await page.click("#modtools-btn");
await page.waitForSelector(".modtools .modes-grid");
check("Chat modes is the first tab of Mod tools, and the old Modes button is gone", (await page.$$eval(".modtools .browse-tabs button", (b) => b[0].textContent + (b[0].classList.contains("on") ? "*" : ""))) === "Chat modes*" && !(await page.$("#modes-btn")));
await page.selectOption(".modtools .modes-grid select >> nth=0", "30");
await page.waitForFunction(() => document.getElementById("modes").textContent.includes("Slow 30s"), null, { timeout: 3000 });
check("modes panel → slow 30s", JSON.stringify(log.settings.at(-1)) === '{"broadcaster_id":"999","slow_mode":true,"slow_mode_wait_time":30}', JSON.stringify(log.settings.at(-1)));
await page.click(".modtools .modes-grid input[type=checkbox] >> nth=1"); // emote-only
await page.waitForFunction(() => document.getElementById("modes").textContent.includes("Emote-only"), null, { timeout: 3000 });
check("modes panel → emote-only toggle", log.settings.at(-1).emote_mode === true);
await page.screenshot({ path: dir + "/t7-modes.png" });
await shot("chat-modes");
await page.keyboard.press("Escape");
// live settings event
cur().send(msg("notification", { subscription: { type: "channel.chat_settings.update" }, event: { broadcaster_user_id: "999", emote_mode: false, follower_mode: true, follower_mode_duration_minutes: 10, slow_mode: false, slow_mode_wait_time_seconds: null, subscriber_mode: true, unique_chat_mode: false } }));
await settle(150);
check("chat_settings.update event updates chips", (await page.textContent("#modes")) === "Followers 10mSub-only", await page.textContent("#modes"));
// BTTV / FFZ / cheers
cur().send(chat("999", "ext1", "EmoteFan", "701", "OMEGALUL uwuDance sharedOne ZrehplaR"));
cur().send(chat("999", "cheer1", "Cheerer", "702", "Cheer100 nice", { fragments: [{ type: "cheermote", text: "Cheer100", cheermote: { prefix: "Cheer", bits: 100, tier: 100 } }, { type: "text", text: " nice" }] }));
await settle(150);
const extImgs = await page.$$eval('li[data-id="ext1"] img', (is) => is.map((i) => i.title));
check("BTTV global/channel/shared + FFZ emotes render", extImgs.join("|") === "OMEGALUL (BTTV, global emote)|uwuDance (BTTV, this channel's emote)|sharedOne (BTTV, this channel's emote)|ZrehplaR (FFZ, global emote)", extImgs.join("|"));
check("cheermote renders tier image + bits", await page.$eval('li[data-id="cheer1"]', (l) => l.querySelector("img").src.endsWith("cheer100.gif") && l.querySelector(".cheer-bits").textContent === "100"));
// AutoMod
cur().send(msg("notification", { subscription: { type: "automod.message.hold" }, event: { broadcaster_user_id: "999", user_id: "703", user_login: "edgy", user_name: "Edgy", message_id: "held1", message: { text: "something spicy", fragments: [{ type: "text", text: "something spicy" }] }, reason: "automod", automod: { category: "aggressive", level: 2, boundaries: [] }, blocked_term: null, held_at: new Date().toISOString() } }));
await page.waitForSelector('.automod[data-automod-id="held1"]');
check("AutoMod held message shown with reason", (await page.textContent('.automod[data-automod-id="held1"]')).includes("Held by AutoMod · aggressive (level 2)"));
await page.click('.automod[data-automod-id="held1"] button.allow');
await settle(100);
check("Allow calls API", JSON.stringify(log.automod.at(-1)) === '{"msg_id":"held1","allow":true}', JSON.stringify(log.automod));
cur().send(msg("notification", { subscription: { type: "automod.message.update" }, event: { broadcaster_user_id: "999", moderator_user_name: "testuser", user_id: "703", message_id: "held1", status: "approved", message: { text: "", fragments: [] } } }));
await settle(100);
check("AutoMod resolution shown", (await page.textContent('.automod[data-automod-id="held1"] .am-actions')) === "Allowed by testuser");
await page.screenshot({ path: dir + "/t8-automod.png" });
await shot("automod");
// User card
cur().send(chat("999", "card1", "Spammer", "333", "buy followers again"));
await page.waitForSelector('li[data-id="card1"]');
await page.click('li[data-id="card1"] .name');
await page.waitForFunction(() => document.getElementById("sheet-body").textContent.includes("Account created"), null, { timeout: 3000 });
const card = await page.textContent("#sheet-body");
check("user card: profile, follow age, recent messages, mod timeouts", card.includes("Following since") && card.includes("I sell followers") && card.includes("Recent messages here (1)") && card.includes("Timeout 1h"), card.slice(0, 200));
await page.screenshot({ path: dir + "/t9-card.png" });
await shot("user-card");
await page.click('#sheet-body button:has-text("Timeout 1h")');
check("card timeout 1h", log.mods.at(-1).action === "timeout" && log.mods.at(-1).duration === 3600 && log.mods.at(-1).user_id === "333", JSON.stringify(log.mods.at(-1)));
// Hide user
await page.click('li[data-id="card1"] .name');
await page.click('#sheet-body button:has-text("Ignore")');
check("hide user hides their messages", await page.$eval('li[data-id="card1"]', (l) => getComputedStyle(l).display === "none"));
cur().send(chat("999", "u2b", "Spammer", "333", "more spam"));
await settle(100);
check("new messages from hidden user are hidden too", await page.$eval('li[data-id="u2b"]', (l) => getComputedStyle(l).display === "none"));
await openSettingsUI();
check("settings lists the ignored user, with Unignore", (await page.textContent("#sheet-body")).includes("Ignored users") && (await page.textContent("#sheet-body")).includes("Spammer") && !!(await page.$('#sheet-body button:has-text("Unignore")')));
check("header shows the app icon (named for screen readers), not the word", await page.evaluate(() => { const h = document.querySelector("header h1"); const i = h.querySelector("img"); return !!i && i.alt === "Yappa" && h.textContent.trim() === "" && i.complete && i.naturalWidth > 0 && Math.round(i.getBoundingClientRect().width) === 30; }));
await page.click('#sheet-body .row button:has-text("Unignore")');
await page.click("#sheet-close");
check("unhide restores messages", await page.$eval('li[data-id="u2b"]', (l) => getComputedStyle(l).display !== "none"));
// Search
await page.click("#search-btn");
await page.fill("#search", "from:spam");
await settle(50);
const vis = await page.$$eval(".messages:not([hidden]) > li", (ls) => ls.filter((l) => getComputedStyle(l).display !== "none").map((l) => l.dataset.id));
check("search from:user filters", vis.join(",") === "card1,u2b" && (await page.textContent("#search-count")) === "2 matches", vis.join(",") + " / " + (await page.textContent("#search-count")));
await page.fill("#search", "spicy");
await settle(50);
check("search by text includes AutoMod items", (await page.textContent("#search-count")) === "1 match");
const shownIds = () => page.$$eval(".messages:not([hidden]) > li", (ls) => ls.filter((l) => getComputedStyle(l).display !== "none").map((l) => l.dataset.id || l.textContent));
await page.fill("#search", "translate");
const byButton = await shownIds();
await page.fill("#search", "timeout");
byButton.push(...(await shownIds()));
check("search ignores the buttons every message carries", byButton.every((x) => /translate|timeout/i.test(x)), JSON.stringify(byButton));
await page.fill("#search", "omegalul");
check("search finds an emote by its name", (await shownIds()).join() === "ext1", (await shownIds()).join());
await page.fill("#search", "from:spam");
cur().send(chat("999", "u2c", "Spammer", "333", "spam while searching"));
check("the match count grows with a new match", await happens(() => document.getElementById("search-count").textContent === "3 matches"), await page.textContent("#search-count"));
await page.evaluate(() => setHidden({ id: "333", name: "Spammer" }, true));
check("...and doesn't count messages you can't see", await happens(() => document.getElementById("search-count").textContent === "0 matches"), await page.textContent("#search-count"));
await page.evaluate(() => { setHidden({ id: "333", name: "Spammer" }, false); document.querySelector('li[data-id="u2c"]').remove(); });
await page.click("#search-close");
check("closing search restores all", await page.$$eval(".messages:not([hidden]) > li.filtered", (ls) => ls.length) === 0);
// Highlights + font size
await openSettingsUI();
await page.fill('#sheet-body .rule-form input >> nth=0', "giveaway");
await page.click('#sheet-body .rule-form button');
await page.fill('#sheet-body .rule-form input >> nth=0', "deploy now");
await page.fill('#sheet-body .rule-form input >> nth=1', "@Host2");
await page.click('#sheet-body .rule-form button');
check("rules editor lists both rules", (await page.textContent("#sheet-body .rules")).includes("“deploy now”only from @host2"), await page.textContent("#sheet-body .rules"));
await page.click('#sheet-body .seg button:has-text("XL")');
await page.screenshot({ path: dir + "/t10-settings.png" });
await page.click("#sheet-close");
cur().send(chat("999", "hl1", "Host", "704", "GIVEAWAY starts now"));
cur().send(chat("999", "hl2", "Host", "704", "giveaways are fun")); // not a whole-word match
await settle(100);
cur().send(chat("999", "hl3", "Host2", "705", "time to DEPLOY   now folks"));
cur().send(chat("999", "hl4", "Random", "706", "deploy now please"));
await settle(100);
check("user-scoped rule: phrase only from that user", await page.$eval('li[data-id="hl3"]', (l) => l.classList.contains("highlighted")) && !(await page.$eval('li[data-id="hl4"]', (l) => l.classList.contains("highlighted"))));
await page.click('li[data-id="hl4"] .name');
await page.click('#sheet-body button:has-text("Highlight")');
cur().send(chat("999", "hl5", "Random", "706", "anything at all"));
await settle(100);
check("user-only rule from the user card", await page.$eval('li[data-id="hl5"]', (l) => l.classList.contains("highlighted")));
check("old comma-separated words migrate to rules", await page.evaluate(() => { localStorage.setItem("settings", JSON.stringify({ highlights: "foo, bar baz" })); const r = loadSettings().rules; localStorage.setItem("settings", JSON.stringify(settings)); return JSON.stringify(r); }) === '[{"phrase":"foo","user":""},{"phrase":"bar baz","user":""}]');
check("highlight words (whole word, case-insensitive)", await page.$eval('li[data-id="hl1"]', (l) => l.classList.contains("highlighted")) && !(await page.$eval('li[data-id="hl2"]', (l) => l.classList.contains("highlighted"))));
check("font size XL applied", (await page.$eval(".messages:not([hidden]) .msg .body", (b) => getComputedStyle(b).fontSize)) === "18px");
// Color cycling from other apps
cycle.enabled = true;
await page.evaluate(() => refreshStatus());
await settle(100);
cur().send(chat("999", "official-app-msg", "testuser", "111", "sent from the official app"));
await settle(400);
check("own message from another app bumps color (with its id, so other devices don't double it)", log.bumps === 1 && log.bumpIds[0] === "official-app-msg", JSON.stringify(log.bumpIds));
await page.fill("#message", "sent from here");
await page.press("#message", "Enter");
await settle(150);
cur().send(chat("999", "sent-" + sendCounter, "testuser", "111", "sent from here"));
await settle(400);
check("own message sent from this app does not double-bump", log.bumps === 1, String(log.bumps));
cycle.enabled = false;

cur().send(chat("999", "own-nohex", "testuser", "111", "my own message"));
await page.waitForSelector('li[data-id="own-nohex"]');
check("own messages show no hex code", await page.$eval('li[data-id="own-nohex"]', (l) => !l.querySelector(".hex") && !/#[0-9A-F]{6}/i.test(l.textContent)), await page.textContent('li[data-id="own-nohex"]'));
// =============== stream player ===============
await page.click(".tab:first-child .tab-name");
await page.waitForSelector("#video:not([hidden]) iframe", { timeout: 5000 });
const src = await page.getAttribute("#video iframe", "src");
check("player for the live tab, with parent=", src.includes("channel=yappa") && src.includes("parent=yappa.test"), src);
await page.screenshot({ path: dir + "/t11-video-phone.png" });
await shot("video");
const vbox = await page.$eval("#video", (v) => { const r = v.getBoundingClientRect(); return { w: r.width, h: r.height }; });
check("phone: video full width and exactly 16:9, so no letterbox bars", vbox.w >= 388 && Math.abs(vbox.w / vbox.h - 16 / 9) < 0.02, JSON.stringify(vbox));
await page.setViewportSize({ width: 430, height: 932 });
await settle(200);
const vbig = await page.$eval("#video iframe", (v) => { const r = v.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; });
check("430px-wide phone: the player fills a 16:9 box too", vbig.w >= 400 && Math.abs(vbig.w / vbig.h - 16 / 9) < 0.02, JSON.stringify(vbig));
await page.setViewportSize({ width: 390, height: 760 });
await settle(200);
await page.click(".tab:nth-child(2) .tab-name");
await settle(100);
check("offline tab: player hidden and paused", await page.$eval("#video", (v) => v.hidden) && (await page.evaluate(() => __player.calls.at(-1)[0])) === "pause");
await page.click(".tab:first-child .tab-name");
await page.waitForSelector("#video:not([hidden]) iframe");
await page.click("#video-btn");
check("toggle hides the player and remembers it", await page.$eval("#video", (v) => v.hidden) && JSON.parse(await page.evaluate(() => localStorage.getItem("settings"))).video === false && (await page.getAttribute("#video-btn", "aria-pressed")) === "false");
await page.click("#video-btn");
await page.waitForSelector("#video:not([hidden]) iframe");
const pc = () => page.evaluate(() => __player.calls);
let calls = await pc();
check("one player created with autoplay + parent", calls.filter((c) => c[0] === "new").length === 1 && calls[0][1].autoplay === true && calls[0][1].parent[0] === "yappa.test" && calls[0][1].channel === "yappa", JSON.stringify(calls[0]));
// Twitch's embed rules: only Twitch's own player UI, never covered by other elements.
check("player uses Twitch's own controls, nothing drawn over it", calls[0][1].controls === undefined && (await page.$$("#video > :not(.player-host)")).length === 0, JSON.stringify(calls[0][1]));
check("starts muted only if the page hasn't been interacted with yet", calls[0][1].muted === !calls[0][2], JSON.stringify(calls[0]));
// another live tab: same player, setChannel (keeps unmuted state)
await page.evaluate(() => { tabs.get("otherchan").stream = { user_id: "888", title: "x", game_name: "y", viewer_count: 5, started_at: new Date().toISOString() }; });
await page.click(".tab:nth-child(2) .tab-name");
await settle(150);
calls = await pc();
check("switching live tabs reuses the player via setChannel", calls.filter((c) => c[0] === "new").length === 1 && JSON.stringify(calls.slice(-2)) === '[["setChannel","otherchan"],["play"]]', JSON.stringify(calls.slice(-3)));
// autoplay with sound blocked → muted fallback
await page.evaluate(() => __player.handlers.playbackBlocked());
calls = await pc();
check("playback blocked → mute and play", JSON.stringify(calls.slice(-2)) === '[["setMuted",true],["play"]]', JSON.stringify(calls.slice(-2)));
await page.evaluate(() => { tabs.get("otherchan").stream = null; });
await page.click(".tab:first-child .tab-name");
await settle(150);
calls = await pc();
check("back to first tab: setChannel back", JSON.stringify(calls.slice(-2)) === '[["setChannel","yappa"],["play"]]', JSON.stringify(calls.slice(-2)));
// ---- picture-in-picture ----
check("player iframe allows picture-in-picture", /picture-in-picture/.test(await page.getAttribute("#video iframe", "allow")), await page.getAttribute("#video iframe", "allow"));
check("PiP button shown while video is up", !(await page.$eval("#pip-btn", (b) => b.hidden)));
const popupP = ctx.waitForEvent("page");
await page.click("#pip-btn");
const pip = await popupP;
await sleep(300);
check("PiP: player moved into the PiP window", (await pip.$$("#video.in-pip iframe")).length === 1 && !(await page.$("#video")) && !(await page.$eval(".app", (a) => a.classList.contains("with-video"))));
await pip.setViewportSize({ width: 480, height: 270 });
await sleep(400);
const pipBox = await pip.evaluate(() => { const f = document.querySelector("#video iframe").getBoundingClientRect(); return { w: Math.round(f.width), h: Math.round(f.height), css: [...document.styleSheets].length }; });
check("PiP: player fills the PiP window", pipBox.w === 480 && pipBox.h === 270, JSON.stringify(pipBox));
await pip.screenshot({ path: dir + "/t15-pip.png" });
await page.evaluate(() => { tabs.get("otherchan").stream = { user_id: "888", title: "x", game_name: "y", viewer_count: 5, started_at: new Date().toISOString() }; });
await page.click(".tab:nth-child(2) .tab-name");
await settle(150);
check("PiP: switching tabs switches the PiP stream", JSON.stringify((await pc()).slice(-2)) === '[["setChannel","otherchan"],["play"]]' && (await pip.$$("#video iframe")).length === 1);
await page.evaluate(() => { tabs.get("otherchan").stream = null; });
await page.click(".tab:first-child .tab-name");
await settle(150);
await pip.close();
await sleep(300);
check("closing PiP brings the player back", await page.$eval("#video", (v) => !v.hidden && !v.classList.contains("in-pip") && !!v.querySelector("iframe")) && await page.$eval(".app", (a) => a.classList.contains("with-video")) && (await page.getAttribute("#pip-btn", "aria-pressed")) === "false");
check("PiP button hidden where unsupported", await page.evaluate(() => { const keep = window.documentPictureInPicture; delete window.documentPictureInPicture; renderVideo(); const hidden = document.getElementById("pip-btn").hidden; window.documentPictureInPicture = keep; renderVideo(); return hidden; }));
await page.setViewportSize({ width: 1280, height: 800 });
await sleep(200);
const lay = await page.evaluate(() => {
  const v = document.getElementById("video").getBoundingClientRect(), c = document.getElementById("chat").getBoundingClientRect(), f = document.querySelector("#video iframe").getBoundingClientRect();
  return { vRight: Math.round(v.right), cLeft: Math.round(c.left), cW: Math.round(c.width), fRatio: f.width / f.height, docW: document.documentElement.scrollWidth };
});
check("wide: video left, 380px chat column right", lay.vRight <= lay.cLeft + 1 && lay.cW === 380 && Math.abs(lay.fRatio - 16 / 9) < 0.05 && lay.docW === 1280, JSON.stringify(lay));
await page.screenshot({ path: dir + "/t12-video-wide.png" });
// =============== pinned stream ===============
{
  await page.setViewportSize({ width: 390, height: 760 });
  await settle(200);
  const live = () => ({ user_id: "1", title: "other title", game_name: "g", viewer_count: 5, started_at: new Date().toISOString() });
  await page.evaluate(() => { settings.video = true; saveSettings(); activate(tabs.get("yappa")); });
  await page.waitForSelector("#video:not([hidden]) iframe");
  const calls = () => page.evaluate(() => __player.calls.filter((c) => c[0] === "setChannel").map((c) => c[1]));
  const before = (await calls()).length;
  check("pin button is offered while a stream shows, and starts unpinned", await page.$eval("#pin-btn", (b) => !b.hidden && b.getAttribute("aria-pressed") === "false" && /Pin this stream/.test(b.title)));
  await page.click("#pin-btn");
  check("pinning marks the button and the tab", await page.$eval("#pin-btn", (b) => b.getAttribute("aria-pressed") === "true") && await page.$eval(".tab:first-child .tab-pin", (p) => !p.hidden) && (await page.evaluate(() => localStorage.getItem("pinnedVideo"))) === "yappa");
  await page.screenshot({ path: dir + "/t62-pinned.png" });
  await shot("pinned-stream");
  // Switch to a channel that isn't live: the pinned stream keeps playing, untouched.
  await page.evaluate(() => { tabs.get("otherchan").stream = null; activate(tabs.get("otherchan")); });
  await settle(200);
  check("switching tabs keeps the pinned video (same player, no channel change, layout unchanged)",
    (await calls()).length === before && await page.$eval("#video", (v) => !v.hidden && !!v.querySelector("iframe")) && await page.$eval(".app", (a) => a.classList.contains("with-video")) && await page.evaluate(() => playerChannel === "yappa"));
  check("the pin button still shows (pressed) on the other tab, offering to unpin", await page.$eval("#pin-btn", (b) => !b.hidden && b.getAttribute("aria-pressed") === "true" && /Tap to unpin/.test(b.title)));
  // Another channel going live doesn't take the video over.
  await page.evaluate((st) => { tabs.get("otherchan").stream = st; renderInfo(); renderVideo(); }, live());
  await settle(200);
  check("another live channel doesn't take over while pinned", (await calls()).length === before && await page.evaluate(() => playerChannel === "yappa"));
  // Unpin: the video follows the open tab again.
  await page.click("#pin-btn");
  await page.waitForFunction(() => playerChannel === "otherchan");
  check("unpinning makes the video follow the open tab again", await page.$eval("#pin-btn", (b) => b.getAttribute("aria-pressed") === "false") && await page.$eval(".tab:first-child .tab-pin", (p) => p.hidden) && (await page.evaluate(() => localStorage.getItem("pinnedVideo"))) === null);
  // Pinned stream goes offline: fall back to the open tab's stream, and keep the pin for when it's back.
  await page.evaluate((st) => { tabs.get("otherchan").stream = st; activate(tabs.get("yappa")); setPinned("otherchan"); }, live());
  await page.waitForFunction(() => playerChannel === "otherchan");
  await page.evaluate(() => { tabs.get("otherchan").stream = null; activate(tabs.get("yappa")); renderVideo(); });
  await page.waitForFunction(() => playerChannel === "yappa");
  check("a pinned channel that went offline falls back to the open tab's stream (pin kept)", await page.evaluate(() => pinnedLogin === "otherchan") && await page.$eval("#pin-btn", (b) => /offline right now/.test(b.title)));
  // Closing the pinned tab unpins.
  await page.evaluate((st) => { tabs.get("otherchan").stream = st; }, live());
  await page.evaluate(() => closeTab(tabs.get("otherchan")));
  check("closing the pinned tab unpins", await page.evaluate(() => pinnedLogin === null && localStorage.getItem("pinnedVideo") === null));
  await page.evaluate(() => openTab("otherchan"));
  await page.waitForFunction(() => tabs.get("otherchan") && tabs.get("otherchan").broadcaster);
  await page.evaluate(() => activate(tabs.get("yappa")));
}

// A phone turned sideways: video on the left, chat on the right (not stacked).
for (const [w, h] of [[844, 390], [740, 360], [932, 430]]) {
  await page.setViewportSize({ width: w, height: h });
  await settle(250);
  const side = await page.evaluate(() => {
    const r = (sel) => document.querySelector(sel).getBoundingClientRect();
    const v = r("#video"), c = r("#chat"), t = r("header"), f = r("footer"), i = r("#video iframe");
    return { vRight: Math.round(v.right), cLeft: Math.round(c.left), cW: Math.round(c.width), tLeft: Math.round(t.left), fLeft: Math.round(f.left), vH: Math.round(v.height), appH: Math.round(r(".app").height), iRatio: i.width / i.height, docW: document.documentElement.scrollWidth };
  });
  check(`landscape phone ${w}×${h}: video left, chat column (header, chat, message box) right, video fills the height`,
    side.vRight <= side.cLeft + 1 && side.cW >= 280 && side.cW <= 380 && side.tLeft >= side.vRight - 1 && side.fLeft >= side.vRight - 1 && Math.abs(side.vH - side.appH) <= 1 && Math.abs(side.iRatio - 16 / 9) < 0.05 && side.docW === w, JSON.stringify(side));
  if (w === 844) {
    await page.screenshot({ path: dir + "/t61-landscape.png" });
    if (process.env.SHOTS) await page.screenshot({ path: galleryDir + "/video-landscape.png" });
  }
}
// ...and upright it's stacked again.
await page.setViewportSize({ width: 390, height: 760 });
await settle(250);
check("upright phone: video on top of the chat again", await page.evaluate(() => document.getElementById("video").getBoundingClientRect().bottom <= document.getElementById("chat").getBoundingClientRect().top + 1));

// =============== native (HLS) player, opt-in ===============
{
  await page.click(".tab:first-child .tab-name");
  await page.waitForSelector("#video:not([hidden]) iframe");
  // Make this browser take the hls.js path (headless Chromium may claim built-in HLS).
  await page.evaluate(() => { HTMLMediaElement.prototype.canPlayType = () => ""; });
  await openSettingsUI();
  check("Settings offers Twitch player / Native", (await page.textContent("#sheet-body")).includes("Native (HLS)"));
  await page.click('#sheet-body .seg button:has-text("Native (HLS)")');
  await page.click("#sheet-close");
  await page.waitForFunction(() => window.__hls && __hls.instances.length === 1 && __hls.instances[0].calls.length >= 2, null, { timeout: 5000 });
  const nat = await page.evaluate(() => {
    const v = document.querySelector("#video video"), h = __hls.instances[0];
    return { iframe: !!document.querySelector("#video iframe"), video: !!v, mutedOk: v && v.muted === !navigator.userActivation.hasBeenActive, inline: v && v.playsInline, controls: v && v.controls,
      worker: h.cfg.enableWorker, src: h.calls[0][1], attach: h.calls[1] };
  });
  const su = new URL(nat.src);
  check("Native: a <video> (inline, browser controls; muted until the page has been tapped) replaces the embed", nat.video && !nat.iframe && nat.mutedOk && nat.inline && nat.controls, JSON.stringify(nat));
  check("Native: playback token from Twitch's GQL in the browser, as Twitch's web client", log.gql.at(-1).login === "yappa" && log.gql.at(-1).clientId === "kimne78kx3ncx6brgo4mv6wki5h1ko", JSON.stringify(log.gql.at(-1)));
  check("Native: hls.js loads the usher playlist with the token (no web worker: CSP)",
    su.host === "usher.ttvnw.net" && su.pathname === "/api/channel/hls/yappa.m3u8" && su.searchParams.get("sig") === "sig-yappa" && JSON.parse(su.searchParams.get("token")).channel === "yappa" &&
    nat.attach[1] === "VIDEO" && nat.worker === false, nat.src);
  check("Native: saved", JSON.parse(await page.evaluate(() => localStorage.getItem("settings"))).player === "native");
  const nativeH = await page.$eval("#video", (v) => Math.round(v.getBoundingClientRect().height));
  check("Native on a phone: plain 16:9 without the embed's extra height (more chat)", nativeH > 200 && nativeH < 260, String(nativeH));
  // Switching to another live tab loads that channel; the old pipeline is torn down.
  await page.evaluate(() => { tabs.get("otherchan").stream = { user_id: "888", title: "x", game_name: "y", viewer_count: 5, started_at: new Date().toISOString() }; });
  await page.click(".tab:nth-child(2) .tab-name");
  await page.waitForFunction(() => __hls.instances.length === 2 && __hls.instances[1].calls.length >= 2, null, { timeout: 5000 });
  check("Native: switching tabs loads the new channel, same <video>", await page.evaluate(() => __hls.instances[0].destroyed && __hls.instances[1].calls[0][1].includes("/otherchan.m3u8") && document.querySelectorAll("#video video").length === 1));
  // A fatal error falls back to Twitch's player, saying why.
  await page.evaluate(() => __hls.instances[1].fire("hlsError", { fatal: true, type: "networkError", details: "manifestLoadError" }));
  await page.waitForSelector("#video iframe", { timeout: 5000 });
  const fb = await page.evaluate(() => ({ video: !!document.querySelector("#video video"), msg: [...active.list.querySelectorAll(".sys.err")].at(-1).textContent }));
  check("Native failure falls back to Twitch's player with the reason", !fb.video && fb.msg.includes("manifestLoadError") && fb.msg.includes("Twitch's player"), JSON.stringify(fb));
  // A token error does the same; choosing Native again in Settings retries.
  await page.evaluate(() => { tabs.get("otherchan").stream = null; });
  await page.click(".tab:first-child .tab-name");
  await page.evaluate(() => setPlayer("native"));
  await page.waitForFunction(() => !!document.querySelector("#video video"), null, { timeout: 5000 });
  check("Choosing Native again retries after a fallback", await page.evaluate(() => !document.querySelector("#video iframe")));
  // Built-in HLS fails (as in Chrome) → hls.js gets a turn → it fails too (CORS) → embed, with both reasons.
  const hlsBefore = await page.evaluate(() => { HTMLMediaElement.prototype.canPlayType = () => "maybe"; const n = __hls.instances.length; setPlayer("native"); return n; });
  await page.waitForFunction(() => { const v = document.querySelector("#video video"); return v && (v.getAttribute("src") || "").includes("usher.ttvnw.net"); }, null, { timeout: 5000 });
  check("built-in HLS is tried first, with the playlist URL", await page.evaluate((n) => __hls.instances.length === n && !document.querySelector("#video iframe"), hlsBefore));
  await page.evaluate(() => document.querySelector("#video video").dispatchEvent(new Event("error")));
  await page.waitForFunction((n) => __hls.instances.length === n + 1 && __hls.instances.at(-1).calls.length >= 2, hlsBefore, { timeout: 5000 });
  check("built-in failure → hls.js tries as the last resort", true);
  await page.evaluate(() => __hls.instances.at(-1).fire("hlsError", { fatal: true, type: "networkError", details: "manifestLoadError", response: { code: 0 }, url: "https://usher.ttvnw.net/api/channel/hls/yappa.m3u8" }));
  await page.waitForSelector("#video iframe", { timeout: 5000 });
  const both = await page.evaluate(() => [...active.list.querySelectorAll(".sys.err")].at(-1).textContent);
  check("all attempts failed → embed, message names each reason", both.includes("built-in: unknown error") && both.includes("hls.js: manifestLoadError (blocked by the browser, likely CORS) loading usher.ttvnw.net"), both);
  await page.evaluate(() => { HTMLMediaElement.prototype.canPlayType = () => ""; });
  const tokErr = await page.evaluate(async () => { try { await hlsUrl("brokenchan"); return "no error"; } catch (e) { return e.message; } });
  check("Token errors are reported", tokErr === "service error", tokErr);
  await page.evaluate(() => { window.realCanPlaySound = canPlaySound; window.canPlaySound = () => false; setPlayer("embed"); }); // as on a page nobody has tapped yet
  await page.waitForSelector("#video iframe", { timeout: 5000 });
  check("an untouched page starts Twitch's player muted", await page.evaluate(() => { window.canPlaySound = window.realCanPlaySound; delete window.realCanPlaySound; const c = __player.calls.filter((x) => x[0] === "new").at(-1); return c[1].muted === true && c[2] === false; }));
  await page.evaluate(() => player.setMuted(false));
  check("Back to Twitch's player", await page.evaluate(() => !document.querySelector("#video video") && JSON.parse(localStorage.getItem("settings")).player === "embed"));
  check("Embed is the same plain 16:9 as native", await page.$eval("#video", (v) => { const r = v.getBoundingClientRect(); return Math.abs(r.width / r.height - 16 / 9) < 0.02; }));
  await page.evaluate(() => { tabs.get("otherchan").stream = null; });
  // The real hls.js must load under the page's CSP (script-src 'self', no eval, no blob: workers).
  const real = await page.evaluate(() => new Promise((resolve) => {
    const keep = window.Hls;
    const sc = document.createElement("script");
    sc.src = "/hls.js?real";
    sc.onload = () => { const ok = typeof Hls === "function" && Hls.isSupported() !== undefined && Hls !== keep; window.Hls = keep; resolve(ok); };
    sc.onerror = () => resolve(false);
    document.head.appendChild(sc);
  }));
  check("real hls.js loads under the CSP", real);
}

// =============== Open on Twitch (Bits and channel points) ===============
{
  const m = await page.evaluate(() => Object.fromEntries(["emote-btn", "twitch-btn", "message", "send"].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return [id, { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, top: Math.round(r.top * 10) / 10, bottom: Math.round(r.bottom * 10) / 10 }]; })));
  check("emote and gem buttons are the same size, and aligned with each other and the message box",
    m["emote-btn"].w === m["twitch-btn"].w && m["emote-btn"].h === m["twitch-btn"].h && m["emote-btn"].w === 38 && m["emote-btn"].h === 38 &&
    m["emote-btn"].top === m["twitch-btn"].top && m["emote-btn"].bottom === m["twitch-btn"].bottom && m["emote-btn"].top === m["message"].top, JSON.stringify(m));
  check("the Chat button is the same height and top/bottom as the message box", m.send.h === m.message.h && m.send.top === m.message.top && m.send.bottom === m.message.bottom, JSON.stringify(m.send));
  const gap = await page.evaluate(() => { const r = ["emote-btn", "twitch-btn", "snip-btn", "message"].map((id) => document.getElementById(id).getBoundingClientRect()); return [Math.round(r[1].left - r[0].right), Math.round(r[2].left - r[1].right), Math.round(r[3].left - r[2].right)]; });
  check("even spacing between the buttons and the message box", gap[0] === gap[1] && gap[1] === gap[2], JSON.stringify(gap));
}
{
  await page.click(".tab:first-child .tab-name");
  const btn = await page.$eval("#twitch-btn", (b) => ({ disabled: b.disabled, label: b.getAttribute("aria-label"), next: b.previousElementSibling.id, w: Math.round(b.getBoundingClientRect().width) }));
  check("button sits right after the emote button, small, labelled", !btn.disabled && btn.next === "emote-btn" && btn.w < 44 && btn.label.includes("Bits and channel points"), JSON.stringify(btn));
  await page.screenshot({ path: dir + "/t26-twitch-btn.png" });
  await shot("bits-and-points");
  await page.evaluate(() => {
    window.__calls = [];
    appFallbackMs = 150;
    launchers.app = (u) => __calls.push(["app", u]);
    launchers.window = (u, n, f) => { __calls.push(["window", u, n || "", f || ""]); return window.__popupBlocked ? null : {}; };
  });
  // Phone: the app first, then the website if this page is still in front.
  await page.tap("#twitch-btn");
  check("phone: tries the Twitch app first", JSON.stringify(await page.evaluate(() => __calls)) === '[["app","twitch://stream/yappa"]]');
  await settle(400);
  check("phone: app didn't take over → opens twitch.tv", JSON.stringify((await page.evaluate(() => __calls)).slice(1)) === '[["window","https://www.twitch.tv/yappa","_blank",""]]', JSON.stringify(await page.evaluate(() => __calls)));
  // The app opening (page loses focus) cancels the website fallback.
  await page.evaluate(() => { __calls.length = 0; });
  await page.tap("#twitch-btn");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await settle(400);
  check("phone: app opened (page blurred) → no website fallback", JSON.stringify(await page.evaluate(() => __calls)) === '[["app","twitch://stream/yappa"]]');
  // A blocked fallback leaves a link in chat instead.
  await page.evaluate(() => { __calls.length = 0; window.__popupBlocked = true; });
  await page.tap("#twitch-btn");
  await sleep(400);
  const linkLine = await page.evaluate(() => { const a = [...active.list.querySelectorAll(".sys a.link")].at(-1); return a && a.href; });
  check("blocked fallback → tappable link in chat", linkLine === "https://www.twitch.tv/yappa", String(linkLine));
  // Desktop: the pop-out chat window (or a tab if the popup is blocked).
  await page.evaluate(() => { __calls.length = 0; window.__popupBlocked = false; openOnTwitch(active, false); });
  check("desktop: pop-out chat window", JSON.stringify(await page.evaluate(() => __calls)) === '[["window","https://www.twitch.tv/popout/yappa/chat?popout=","twitch-popout","popup,width=420,height=720"]]', JSON.stringify(await page.evaluate(() => __calls)));
  await page.evaluate(() => { __calls.length = 0; window.__popupBlocked = true; openOnTwitch(active, false); });
  check("desktop, popup blocked → opens a tab instead", (await page.evaluate(() => __calls)).length === 2 && (await page.evaluate(() => __calls[1][1])) === "https://www.twitch.tv/yappa");
  await page.evaluate(() => { window.__popupBlocked = false; });
}

// =============== chat embed window (experimental) ===============
{
  await page.click(".tab:first-child .tab-name");
  await page.evaluate(() => { __calls.length = 0; });
  // Default: the gem button still hands off to Twitch.
  await page.evaluate(() => { launchers.app = (u) => __calls.push(["app", u]); });
  await page.tap("#twitch-btn");
  check("default: gem button does not open the embed", await page.$eval("#embed-modal", (m) => m.hidden) && (await page.evaluate(() => __calls.length)) === 1);
  await settle(400); // let that tap's website-fallback timer run out
  await page.evaluate(() => { __calls.length = 0; });
  await openSettingsUI();
  check("Settings has the Bits and channel points option", (await page.textContent("#sheet-body")).includes("Bits and channel points") && (await page.textContent("#sheet-body")).includes("Chat embed (experimental)"));
  await page.click('#sheet-body .seg button:has-text("Chat embed")');
  await page.click("#sheet-close");
  check("saved", JSON.parse(await page.evaluate(() => localStorage.getItem("settings"))).bitsButton === "embed");
  await page.tap("#twitch-btn");
  await page.waitForSelector("#embed-modal:not([hidden]) .chat-embed:not([hidden])");
  const emb = await page.evaluate(() => { const f = document.querySelector("#embed-modal .chat-embed:not([hidden])"); const r = f.getBoundingClientRect(); return { src: f.src, h: Math.round(r.height), w: Math.round(r.width), title: document.getElementById("embed-title").textContent }; });
  check("embed window: Twitch's official chat embed, parent= this site, dark", emb.src === "https://www.twitch.tv/embed/yappa/chat?parent=yappa.test&darkpopout" && emb.title === "Twitch chat: Yappa", JSON.stringify(emb));
  check("embed window is big enough to use on a phone", emb.h >= 300 && emb.w >= 330, JSON.stringify(emb));
  await settle(300);
  check("the embed page actually loaded", log.chatEmbeds.includes("/embed/yappa/chat?parent=yappa.test&darkpopout"), JSON.stringify(log.chatEmbeds));
  await page.screenshot({ path: dir + "/t27-chat-embed.png" });
  check("light theme: no darkpopout", await page.evaluate(() => { document.documentElement.dataset.theme = "light"; const u = chatEmbedUrl("x"); document.documentElement.dataset.theme = "dark"; return u === "https://www.twitch.tv/embed/x/chat?parent=yappa.test"; }));

  // Minimizing keeps the same loaded iframe, so Twitch's sign-in and storage grant survive.
  await page.evaluate(() => { document.querySelector("#embed-modal .chat-embed").__marker = "loaded-once"; });
  const loadsBefore = (await page.evaluate(() => 0)) + log.chatEmbeds.length;
  await page.click("#embed-close");
  check("× minimizes: window hidden, iframe still in the page", await page.$eval("#embed-modal", (m) => m.hidden) && (await page.$$("#embed-frames iframe")).length === 1);
  await page.tap("#twitch-btn");
  await page.waitForSelector("#embed-modal:not([hidden])");
  await settle(300);
  check("reopening shows the same loaded iframe (no reload)", await page.evaluate(() => document.querySelector("#embed-modal .chat-embed:not([hidden])").__marker === "loaded-once") && log.chatEmbeds.length === loadsBefore, String(log.chatEmbeds.length - loadsBefore));
  await page.keyboard.press("Escape");
  check("Escape also just minimizes", await page.$eval("#embed-modal", (m) => m.hidden) && (await page.$$("#embed-frames iframe")).length === 1);
  // Another channel gets its own frame; the first stays loaded but hidden.
  await page.click(".tab:nth-child(2) .tab-name");
  await page.tap("#twitch-btn");
  await page.waitForSelector("#embed-modal:not([hidden])");
  const two = await page.evaluate(() => [...document.querySelectorAll("#embed-frames iframe")].map((f) => f.src.split("/embed/")[1].split("/")[0] + (f.hidden ? ":hidden" : ":shown")));
  check("each channel keeps its own frame; only the current one is shown", JSON.stringify(two) === '["yappa:hidden","otherchan:shown"]', JSON.stringify(two));
  await page.click("#embed-close");
  // Only the last few stay loaded.
  await page.evaluate(() => { for (const l of ["fakea", "fakeb", "fakec"]) openChatEmbed({ login: l }); hideChatEmbed(); });
  const kept = await page.evaluate(() => [...embedFrames.keys()].join(","));
  check("at most 3 chats stay loaded (oldest dropped)", kept === "fakea,fakeb,fakec" && (await page.$$("#embed-frames iframe")).length === 3, kept);
  // Closing a channel's tab drops its chat; Reload recreates the current one.
  await page.evaluate(() => { dropChatEmbed("fakea"); dropChatEmbed("fakeb"); dropChatEmbed("fakec"); openChatEmbed({ login: "yappa" }); });
  await page.evaluate(() => { document.querySelector("#embed-modal .chat-embed:not([hidden])").__marker = "old"; });
  await page.click("#embed-reload");
  await settle(200);
  check("Reload makes a fresh frame", await page.evaluate(() => document.querySelector("#embed-modal .chat-embed:not([hidden])").__marker === undefined && embedFrames.size === 1));
  check("the embed window has no disclaimer text, just title, chat and buttons", await page.evaluate(() => !document.getElementById("embed-note") && /^× Twitch chat: \w+ ReloadOpen the app$/i.test(document.querySelector("#embed-modal .sheet").textContent.replace(/\s+/g, " ").trim())), await page.evaluate(() => document.querySelector("#embed-modal .sheet").textContent.replace(/\s+/g, " ").trim()));
  // The Firefox tip lives in Settings (and only shows on Firefox).
  const tipFor = (ua) => page.evaluate(async (ua) => {
    Object.defineProperty(navigator, "userAgent", { value: ua, configurable: true });
    openSettings();
    const text = document.getElementById("sheet-body").textContent;
    closeSheet();
    delete navigator.userAgent;
    return text.includes("Enhanced Tracking Protection");
  }, ua);
  check("Settings shows the tracking-protection tip on Firefox only", (await tipFor("Mozilla/5.0 (Android 16; Mobile; rv:157.0) Gecko/157.0 Firefox/157.0")) && !(await tipFor("Mozilla/5.0 Chrome/126 Mobile Safari/537.36")));
  // The escape hatch to the real thing.
  await page.tap("#embed-go");
  check("'Open the app' minimizes and hands off to Twitch", await page.$eval("#embed-modal", (m) => m.hidden) && JSON.stringify(await page.evaluate(() => __calls)) === '[["app","twitch://stream/yappa"]]', JSON.stringify(await page.evaluate(() => __calls)));
  await settle(400); // the pending website-fallback timer
  await page.evaluate(() => { for (const l of [...embedFrames.keys()]) dropChatEmbed(l); settings.bitsButton = "twitch"; saveSettings(); __calls.length = 0; });
}

// =============== Twitch player script blocked (Firefox tracking protection, ad blockers) ===============
{
  await page.click(".tab:first-child .tab-name");
  await page.evaluate(() => { HTMLMediaElement.prototype.canPlayType = () => "maybe"; });
  embedScriptFails = true;
  await page.evaluate(() => { teardownEmbed(); embedScript = null; renderVideo(); });
  await page.waitForSelector("#video .video-error");
  const ve = await page.textContent("#video .video-error");
  check("blocked player script → explanation in the video box with Try again and native buttons",
    ve.includes("Twitch's player couldn't load") && ve.includes("tracking protection") && ve.includes("Try again") && ve.includes("Use native player") && !(await page.$("#video iframe")), ve);
  await page.screenshot({ path: dir + "/t25-player-blocked.png" });
  await page.evaluate(() => { renderVideo(); renderVideo(); });
  await settle(300);
  check("no retry loop or duplicate panels on refresh", await page.evaluate(() => document.querySelectorAll("#video .video-error").length === 1));
  embedScriptFails = false;
  await page.click('#video button:has-text("Try again")');
  await page.waitForSelector("#video iframe", { timeout: 5000 });
  check("Try again loads the player once the block is lifted", !(await page.$("#video .video-error")));
  // Offer the native player from the panel.
  embedScriptFails = true;
  await page.evaluate(() => { teardownEmbed(); embedScript = null; renderVideo(); });
  await page.waitForSelector("#video .video-error");
  await page.click('#video button:has-text("Use native player")');
  await page.waitForSelector("#video video", { timeout: 5000 });
  check("Use native player switches (and saves) the setting", JSON.parse(await page.evaluate(() => localStorage.getItem("settings"))).player === "native" && !(await page.$("#video .video-error")));
  embedScriptFails = false;
  await page.evaluate(() => { setPlayer("embed"); HTMLMediaElement.prototype.canPlayType = () => ""; });
  await page.waitForSelector("#video iframe", { timeout: 5000 });
}

// =============== chat holds still once you scroll up ===============
{
  await page.click(".tab:first-child .tab-name");
  for (let i = 0; i < 30; i++) cur().send(chat("999", "fill" + i, "Filler", "990", "filler line " + i));
  await page.waitForSelector('li[data-id="fill29"]');
  check("at the bottom: new messages follow", await page.evaluate(() => atBottom(active)));
  await page.evaluate(() => { active.list.scrollTop -= 10; });   // the smallest scroll up
  await settle(100);
  const topBefore = await page.evaluate(() => active.list.scrollTop);
  cur().send(chat("999", "hold1", "Viewer", "701", "arrives while scrolled up a little"));
  await page.waitForSelector('li[data-id="hold1"]');
  await settle(100);
  check("scrolled up even 10px: chat stays put, 'More messages below' shown", (await page.evaluate(() => active.list.scrollTop)) === topBefore && !(await page.$eval("#more", (b) => b.hidden)), String(topBefore));
  await page.click("#more");
  await settle(100);
  cur().send(chat("999", "hold2", "Viewer", "701", "after returning to the bottom"));
  await page.waitForSelector('li[data-id="hold2"]');
  await settle(100);
  check("'More messages below' resumes following", await page.evaluate(() => atBottom(active)));
  // Text selected in chat (copying an error, say) also holds it still.
  await page.evaluate(() => { const r = document.createRange(); r.selectNodeContents(document.querySelector('li[data-id="hold2"] .body')); getSelection().removeAllRanges(); getSelection().addRange(r); });
  const selTop = await page.evaluate(() => active.list.scrollTop);
  cur().send(chat("999", "hold3", "Viewer", "701", "arrives while text is selected"));
  await page.waitForSelector('li[data-id="hold3"]');
  await settle(100);
  check("selected text: chat holds still", (await page.evaluate(() => active.list.scrollTop)) === selTop && (await page.evaluate(() => getSelection().toString())) === "after returning to the bottom");
  await page.evaluate(() => getSelection().removeAllRanges());
  // A finger on the chat holds it too.
  await page.evaluate(() => scrollToBottom(active));
  await page.dispatchEvent(".messages:not([hidden])", "pointerdown");
  const holdTop = await page.evaluate(() => active.list.scrollTop);
  cur().send(chat("999", "hold4", "Viewer", "701", "arrives under a finger"));
  await page.waitForSelector('li[data-id="hold4"]');
  await settle(100);
  check("finger on the chat: holds still", (await page.evaluate(() => active.list.scrollTop)) === holdTop);
  await page.evaluate(() => window.dispatchEvent(new Event("pointerup")));
  cur().send(chat("999", "hold5", "Viewer", "701", "after lifting the finger"));
  await page.waitForSelector('li[data-id="hold5"]');
  await settle(100);
  check("finger lifted: follows again", await page.evaluate(() => atBottom(active)));
}

// =============== native player recovers when playback stops ===============
{
  await page.click(".tab:first-child .tab-name");
  await page.evaluate(() => { HTMLMediaElement.prototype.canPlayType = () => "maybe"; setPlayer("native"); });
  await page.waitForFunction(() => native && native.way === "built-in" && !!document.querySelector("#video video").getAttribute("src"), null, { timeout: 5000 });
  const stopped = () => page.evaluate(() => [...active.list.querySelectorAll(".sys")].filter((l) => l.textContent.startsWith("The native stream stopped")).map((l) => l.textContent));
  const tokens0 = log.gql.length;
  const freeze = (secs, paused) => page.evaluate(([secs, paused]) => {
    const v = document.querySelector("#video video");
    Object.defineProperty(v, "paused", { get: () => paused, configurable: true });
    native.hasPlayed = true; native.progressAt = Date.now() - secs * 1000; native.lastTime = v.currentTime;
    v.dispatchEvent(new Event("waiting")); v.dispatchEvent(new Event("stalled"));
    nativeWatchdog();
  }, [secs, paused]);
  await freeze(60, true);
  await settle(300);
  check("a paused video isn't treated as stalled", log.gql.length === tokens0 && (await stopped()).length === 0);
  await freeze(3, false);
  await settle(300);
  check("briefly slow isn't a stall either", log.gql.length === tokens0 && (await stopped()).length === 0);
  await freeze(12, false);
  await settle(500);
  let msgs = await stopped();
  check("frozen for 12s → fresh playback token, playlist reloaded, said in chat with what the video did",
    log.gql.length === tokens0 + 1 && msgs.length === 1 && msgs[0].includes("no video for 12s") && msgs[0].includes("waiting") && msgs[0].includes("stalled") && msgs[0].includes("Reconnecting"), JSON.stringify(msgs));
  check("still the native player after recovering", await page.evaluate(() => !!document.querySelector("#video video") && !document.querySelector("#video iframe") && (document.querySelector("#video video").getAttribute("src") || "").includes("usher.ttvnw.net")));
  await page.evaluate(() => document.querySelector("#video video").dispatchEvent(new Event("ended")));
  await settle(500);
  msgs = await stopped();
  check("a live stream 'ending' reconnects", log.gql.length === tokens0 + 2 && msgs.at(-1).includes("the stream ended"), JSON.stringify(msgs.at(-1)));
  await page.evaluate(() => document.querySelector("#video video").dispatchEvent(new Event("error")));
  await settle(500);
  check("an error after it was playing reconnects instead of giving up", log.gql.length === tokens0 + 3 && !(await page.$("#video iframe")), String(log.gql.length - tokens0));
  await page.evaluate(() => document.querySelector("#video video").dispatchEvent(new Event("ended")));
  await page.waitForSelector("#video iframe", { timeout: 5000 });
  const gaveUp = await page.evaluate(() => [...active.list.querySelectorAll(".sys.err")].at(-1).textContent);
  check("stopping over and over → gives up and uses Twitch's player, saying why", log.gql.length === tokens0 + 3 && gaveUp.includes("kept stopping"), gaveUp);
  await page.evaluate(() => { setPlayer("embed"); HTMLMediaElement.prototype.canPlayType = () => ""; });
  await page.waitForSelector("#video iframe", { timeout: 5000 });
  check("no watchdog left running after teardown", await page.evaluate(() => native === null));
}

// =============== native player: hiding, picture-in-picture, a slow embed ===============
{
  await page.evaluate(() => { HTMLMediaElement.prototype.canPlayType = () => "maybe"; });
  const look = () => page.evaluate(() => { const v = native && native.video; return { hidden: videoBox.hidden, paused: v && v.paused, muted: v && v.muted, src: !!(v && v.getAttribute("src")) }; });
  slowToken = 300;
  await page.evaluate(() => setPlayer("native"));
  await sleep(100);
  await page.click("#video-btn");
  await sleep(500);
  let v = await look();
  check("hiding the native player while it loads cancels the load", v.hidden && v.paused && !v.src, JSON.stringify(v));
  slowToken = 0;
  await page.click("#video-btn");
  await page.waitForFunction(() => native.way === "built-in" && !!native.video.getAttribute("src") && !native.video.paused);
  check("showing it again loads it afresh", !(await look()).hidden);
  await page.evaluate(() => { native.video.muted = false; });
  await page.waitForFunction(() => native.variants.length > 0);
  await page.evaluate(() => chooseQuality("480p30"));
  await sleep(150);
  v = await look();
  check("changing the quality while it loads doesn't mute it", !v.muted && !v.paused, JSON.stringify(v));
  await page.click("#video-btn");
  await sleep(150);
  v = await look();
  check("hiding it while it buffers keeps it stopped, sound setting untouched", v.hidden && v.paused && !v.muted, JSON.stringify(v));
  const tokens = log.gql.length;
  await page.evaluate(() => nativeRestart("test"));
  await sleep(150);
  check("a player that breaks while hidden waits until it's shown", log.gql.length === tokens && (await look()).paused);
  await page.click("#video-btn");
  await page.waitForFunction(() => native.way === "built-in" && !native.video.paused);
  check("and then reconnects", log.gql.length === tokens + 1);
  await page.evaluate(() => { settings.nativeQuality = "auto"; saveSettings(); });

  // Giving up while in picture-in-picture: the embed can only be created in the page itself.
  const embeds = () => page.evaluate(() => __player.calls.filter((c) => c[0] === "new").length);
  const inPage = () => page.evaluate(() => !pipWindow && !!document.querySelector("#video iframe") && !videoBox.classList.contains("in-pip"));
  for (const [what, act] of [["the native player giving up", () => nativeFail("test")], ["choosing Twitch's player", () => setPlayer("embed")]]) {
    const popup = ctx.waitForEvent("page");
    await page.click("#pip-btn");
    await popup;
    await page.waitForFunction(() => pipWindow && native && pipWindow.document.contains(native.video));
    const n = await embeds();
    await page.evaluate(act);
    await page.waitForSelector("#video iframe", { timeout: 5000 });
    check(what + " in picture-in-picture closes that window and puts the embed in the page", (await inPage()) && (await embeds()) === n + 1);
    if (what.startsWith("the native")) {
      await page.evaluate(() => setPlayer("native"));
      await page.waitForFunction(() => native && native.way === "built-in" && !!native.video.getAttribute("src"));
    }
  }

  // Switching to the native player while the embed's script is still on its way.
  slowEmbedScript = 400;
  await page.evaluate(() => { teardownEmbed(); embedScript = null; renderVideo(); });
  await sleep(100);
  await page.evaluate(() => setPlayer("native"));
  await sleep(700);
  slowEmbedScript = 0;
  check("an embed script that arrives late doesn't replace the native player", await page.evaluate(() => !player && native && native.video.isConnected && !document.querySelector("#video iframe")));
  await page.evaluate(() => { setPlayer("embed"); HTMLMediaElement.prototype.canPlayType = () => ""; });
  await page.waitForSelector("#video iframe", { timeout: 5000 });
}

// =============== native player: choosing the quality ===============
{
  // Parsing and choosing.
  const parsed = await page.evaluate((text) => parseMaster(text).map((v) => [v.group, v.name, v.height, v.fps]), MASTER);
  check("master playlist parsed: best first, source included, audio-only last", JSON.stringify(parsed) === JSON.stringify([["chunked", "1080p60 (source)", 1080, 60], ["720p60", "720p60", 720, 60], ["480p30", "480p", 480, 30], ["360p30", "360p", 360, 30], ["160p30", "160p", 160, 30], ["audio_only", "audio_only", 0, 0]]), JSON.stringify(parsed));
  const picks = await page.evaluate((text) => { const l = parseMaster(text); const g = (p) => { const v = pickVariant(l, p); return v ? v.group : null; }; return { auto: g("auto"), exact: g("360p30"), source: g("chunked"), audio: g("audio_only"), higher: g("1440p60"), missing: g("720p30"), small: g("100p30"), none: g(undefined), empty: pickVariant([], "720p60") }; }, MASTER);
  check("a saved choice maps to what the channel offers (exact, else best that's no taller)", JSON.stringify(picks) === JSON.stringify({ auto: null, exact: "360p30", source: "chunked", audio: "audio_only", higher: "chunked", missing: "720p60", small: "160p30", none: null, empty: null }), JSON.stringify(picks));

  // In the page.
  await page.click(".tab:first-child .tab-name");
  await page.evaluate(() => { HTMLMediaElement.prototype.canPlayType = () => "maybe"; settings.nativeQuality = "auto"; setPlayer("native"); });
  await page.waitForFunction(() => native && native.way === "built-in" && native.variants.length === 6, null, { timeout: 8000 });
  const startSrc = await page.evaluate(() => document.querySelector("#video video").getAttribute("src"));
  check("Auto starts right away on the usher master playlist", startSrc.includes("usher.ttvnw.net") && !startSrc.includes("allow_audio_only"), startSrc);
  const lastMaster = log.master.at(-1);
  check("the page asked the Worker for the quality list, with the playback token", lastMaster.login === "yappa" && lastMaster.sig === "sig-yappa" && JSON.parse(lastMaster.token).channel === "yappa", JSON.stringify(lastMaster).slice(0, 120));
  check("quality button appears, showing Auto", await page.$eval("#quality-btn", (b) => !b.hidden && b.textContent === "Auto"));
  await page.click("#quality-btn");
  const menu = await page.$$eval("#quality-menu button", (bs) => bs.map((b) => b.textContent + (b.classList.contains("on") ? "*" : "")));
  check("menu lists Auto (current), each rendition and Audio only", JSON.stringify(menu) === JSON.stringify(["Auto*", "1080p60 (source)", "720p60", "480p", "360p", "160p", "Audio only"]), JSON.stringify(menu));
  const tapH = await page.$eval("#quality-menu button", (b) => Math.round(b.getBoundingClientRect().height));
  check("menu rows are touch-sized", tapH >= 44, String(tapH));
  await page.screenshot({ path: dir + "/t30-quality-menu.png" });
  await shot("video-quality");
  await page.click('#quality-menu button:has-text("480p")');
  const picked = await page.evaluate(() => ({ src: document.querySelector("#video video").getAttribute("src"), saved: JSON.parse(localStorage.getItem("settings")).nativeQuality, label: document.getElementById("quality-btn").textContent, open: !document.getElementById("quality-menu").hidden }));
  check("picking 480p plays that rendition's own playlist, remembers it, shows it, closes the menu",
    picked.src === "https://use23.playlist.ttvnw.net/v1/playlist/480p30.m3u8" && picked.saved === "480p30" && picked.label === "480p" && !picked.open, JSON.stringify(picked));
  await page.click("#quality-btn");
  await page.click('#quality-menu button:has-text("Audio only")');
  check("Audio only works too, button says Audio", (await page.getAttribute("#video video", "src")).endsWith("/audio_only.m3u8") && (await page.textContent("#quality-btn")) === "Audio");
  await page.click("#quality-btn");
  await page.click('#quality-menu button:has-text("1080p60")');
  check("Source is labelled Source on the button", (await page.textContent("#quality-btn")) === "Source" && (await page.getAttribute("#video video", "src")).endsWith("/chunked.m3u8"));
  await page.click("#quality-btn");
  await page.click('#quality-menu button:has-text("Auto")');
  check("back to Auto: the master playlist again", (await page.getAttribute("#video video", "src")).includes("usher.ttvnw.net") && (await page.textContent("#quality-btn")) === "Auto" && JSON.parse(await page.evaluate(() => localStorage.getItem("settings"))).nativeQuality === "auto");
  await page.click("#quality-btn");
  await page.keyboard.press("Escape");
  check("Escape closes the menu", await page.$eval("#quality-menu", (m) => m.hidden));

  // A saved choice is applied when the stream (re)starts, with a fresh token.
  await page.evaluate(() => { settings.nativeQuality = "720p60"; saveSettings(); });
  const masters0 = log.master.length;
  await page.evaluate(() => nativeRestart("test"));
  await page.waitForFunction(() => (document.querySelector("#video video").getAttribute("src") || "").endsWith("/720p60.m3u8"), null, { timeout: 8000 });
  check("a restart plays the saved quality (waiting for the list first)", log.master.length === masters0 + 1 && (await page.textContent("#quality-btn")) === "720p60");
  // ...and when you open another channel.
  await page.evaluate(() => { tabs.get("otherchan").stream = { user_id: "888", title: "x", game_name: "y", viewer_count: 5, started_at: new Date().toISOString() }; });
  await page.click(".tab:nth-child(2) .tab-name");
  await page.waitForFunction(() => native && native.master && native.master.includes("/otherchan.m3u8") && native.activeGroup === "720p60" && (document.querySelector("#video video").getAttribute("src") || "").endsWith("/720p60.m3u8"), null, { timeout: 8000 });
  check("the choice follows you to another channel", log.master.at(-1).login === "otherchan");
  await page.evaluate(() => { tabs.get("otherchan").stream = null; });
  await page.click(".tab:first-child .tab-name");

  // If the list can't be had: play Auto, say why once, and don't show a useless button.
  masterFails = true;
  await page.evaluate(() => nativeRestart("test"));
  await page.waitForFunction(() => native && (document.querySelector("#video video").getAttribute("src") || "").includes("usher.ttvnw.net"), null, { timeout: 8000 });
  await page.waitForFunction(() => [...active.list.querySelectorAll(".sys")].some((l) => l.textContent.startsWith("Couldn't load the quality list")), null, { timeout: 8000 });
  const noList = await page.evaluate(() => ({ btn: document.getElementById("quality-btn").hidden, msg: [...active.list.querySelectorAll(".sys")].filter((l) => l.textContent.startsWith("Couldn't load the quality list")).at(-1).textContent }));
  check("relay failure: plays Auto, no quality button, explains why", noList.btn && noList.msg.includes("answered 403"), JSON.stringify(noList));
  masterFails = false;
  // Leaving native hides the button and menu.
  await page.evaluate(() => { settings.nativeQuality = "auto"; saveSettings(); setPlayer("embed"); HTMLMediaElement.prototype.canPlayType = () => ""; });
  await page.waitForSelector("#video iframe", { timeout: 5000 });
  check("back on Twitch's player: no quality button", await page.$eval("#quality-btn", (b) => b.hidden) && await page.$eval("#quality-menu", (m) => m.hidden));
}

// =============== recent emotes: only what works in this channel ===============
await page.click(".tab:first-child .tab-name");
await page.evaluate(() => localStorage.setItem("recentEmotes", JSON.stringify([
  { name: "otherChanOnly", url: "https://cdn.7tv.app/emote/X/2x.webp" },     // 7TV, another channel's
  { name: "PETPET", url: "https://cdn.7tv.app/emote/P/2x.webp" },            // 7TV global
  { name: "Kappa", url: "https://static-cdn.jtvnw.net/emoticons/v2/25/static/dark/2.0" },
  { name: "otherFollowerEmote", url: "https://static-cdn.jtvnw.net/emoticons/v2/999/static/dark/2.0" }, // not in your list here
  { name: "catJAM", url: "https://cdn.7tv.app/emote/OLD/2x.webp" },          // this channel's 7TV, stored with an old image
])));
await page.click("#emote-btn");
await page.waitForSelector("#picker:not([hidden]) .grid button");
const recent = await page.evaluate(() => {
  const h = [...document.querySelectorAll("#picker-list h3")].find((x) => x.textContent.startsWith("Recent"));
  return [...h.nextElementSibling.querySelectorAll("button")].map((b) => b.dataset.name + "|" + b.dataset.url);
});
check("recent emotes: only ones usable in this channel, with this channel's image",
  JSON.stringify(recent.map((r) => r.split("|")[0])) === '["PETPET","Kappa","catJAM"]' && recent[2].endsWith("//cdn.7tv.app/emote/J/2x.webp"), JSON.stringify(recent));
await page.click("#emote-btn");
await page.evaluate(() => localStorage.removeItem("recentEmotes"));

// =============== composer: emote images ===============
await page.evaluate(() => composer.setText(""));
await page.click("#message");
await page.keyboard.type("hi Kappa catJAM OMEGALUL");
let ce = await page.evaluate(() => ({ text: composer.getText(), imgs: [...document.querySelectorAll("#message .ce-emote")].map((i) => i.dataset.name) }));
check("finished emote names become images, including the last one once fully typed (its space is added)", ce.imgs.join(",") === "Kappa,catJAM,OMEGALUL" && ce.text === "hi Kappa catJAM OMEGALUL ", JSON.stringify(ce));
await page.keyboard.type(" and more");
ce = await page.evaluate(() => ({ text: composer.getText(), imgs: [...document.querySelectorAll("#message .ce-emote")].map((i) => i.dataset.name), caretAtEnd: composer.caret() === composer.getText().length }));
check("typing continues normally after conversion (caret stays at end)", ce.imgs.join(",") === "Kappa,catJAM,OMEGALUL" && ce.text === "hi Kappa catJAM OMEGALUL and more" && ce.caretAtEnd, JSON.stringify(ce));
await settle(400);
await page.screenshot({ path: dir + "/t14-composer.png" });
await shot("composer");
check("emotes stay real text in the box (what phone keyboards read for predictions)", await page.evaluate(() => {
  const box = document.getElementById("message");
  return !box.querySelector("img") && box.textContent.replace(/\u00a0/g, " ") === composer.getText();
}));
// Typing more must not rebuild the emotes already shown (that resets keyboard predictions).
check("typing after an emote leaves earlier nodes untouched", await page.evaluate(() => {
  const before = document.querySelector('#message .ce-emote[data-name="Kappa"]');
  document.getElementById("message").lastChild.appendData("x");
  document.getElementById("message").dispatchEvent(new InputEvent("input", { bubbles: true }));
  const same = document.querySelector('#message .ce-emote[data-name="Kappa"]') === before;
  const t = document.getElementById("message").lastChild; t.deleteData(t.length - 1, 1);
  document.getElementById("message").dispatchEvent(new InputEvent("input", { bubbles: true }));
  return same;
}));
await page.keyboard.press("Control+Home");
await page.keyboard.type("so ");
ce = await page.evaluate(() => composer.getText());
check("editing in the middle keeps the caret in place", ce === "so hi Kappa catJAM OMEGALUL and more", ce);
const sentBefore = log.sent.length;
await page.keyboard.press("End");
await page.keyboard.press("Enter");
await settle(200);
check("sends plain text with emote names", log.sent.at(-1) === "so hi Kappa catJAM OMEGALUL and more" && log.sent.length === sentBefore + 1 && (await page.evaluate(() => composer.getText())) === "", log.sent.at(-1));
await page.click("#emote-btn");
await page.click('#picker-list button[data-name="yappaHype"]');
check("picker inserts an image", await page.evaluate(() => !!document.querySelector('#message .ce-emote[data-name="yappaHype"]') && composer.getText() === "yappaHype "));
await page.keyboard.press("Escape");
await page.evaluate(() => composer.setText(""));

// =============== composer: caret, selection, limit, undo, input methods, /timeout lengths ===============
{
  const text = () => page.evaluate(() => composer.getText());
  const start = async (t) => { await page.evaluate((t) => { closePicker(); composer.setText(t); }, t); await page.click("#message"); await page.keyboard.press("Control+End"); };
  const blur = () => page.evaluate(() => document.activeElement.blur());
  const paste = (t) => page.evaluate((t) => {
    const d = new DataTransfer(); d.setData("text/plain", t);
    const at = performance.now();
    document.getElementById("message").dispatchEvent(new ClipboardEvent("paste", { clipboardData: d, bubbles: true, cancelable: true }));
    return performance.now() - at;
  }, t);
  const noteText = () => page.$eval("#compose-note", (n) => (n.hidden ? "" : n.textContent));

  // Emotes picked while the box has no focus (on phones it's left alone so the keyboard stays down).
  await start("");
  await page.keyboard.type("hello");
  await blur();
  await page.evaluate(() => { insertEmote("Kappa"); insertEmote("yappaHype"); insertEmote("catJAM"); });
  check("several emotes picked without focus go in one after the other", (await text()) === "hello Kappa yappaHype catJAM ", await text());
  await start("");
  await page.keyboard.type("hello");
  await blur();
  await page.evaluate(() => { composer.refresh(); insertEmote("Kappa"); });
  check("also after the box was redrawn without focus (a tab switch)", (await text()) === "hello Kappa ", await text());

  // Selected text is replaced.
  await start("old text");
  await page.keyboard.press("Control+a");
  await paste("NEW");
  check("pasting replaces the selected text", (await text()) === "NEW", await text());
  await start("one two");
  await page.keyboard.press("Control+Shift+ArrowLeft");
  await page.evaluate(() => insertEmote("Kappa"));
  check("so does inserting an emote", (await text()) === "one Kappa ", await text());

  // Pasted whitespace.
  await start("");
  const ms = await paste(" ".repeat(200000) + "end");
  check("pasting a huge run of spaces doesn't hang", ms < 1000, ms + " ms");
  await start("");
  await paste("a \n\n b");
  await paste("word ");
  check("pasted lines are joined by one space, and a trailing space stays", (await text()) === "a bword ", JSON.stringify(await text()));

  // Caret next to emotes.
  await start("");
  await page.keyboard.type("xKappa ");
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Backspace");
  check("deleting back to a leading emote leaves the caret before it", (await page.evaluate(() => composer.caret())) === 0, String(await page.evaluate(() => composer.caret())));
  await page.keyboard.type("yo ");
  check("so typing goes on in front of it", (await text()) === "yo Kappa ", await text());
  await start(" hello");
  await page.keyboard.press("Control+Home");
  await page.keyboard.type("catJAM");
  check("finishing an emote in front of a space doesn't add another", (await text()) === "catJAM hello", JSON.stringify(await text()));
  await page.keyboard.type(" so");
  check("and the caret is past that space, a habitual one being swallowed", (await text()) === "catJAM sohello", JSON.stringify(await text()));

  // The length limit counts characters (code points), and says when it cuts.
  await start("a".repeat(500));
  check("a message of exactly 500 characters gets no note", (await noteText()) === "" && (await text()).length === 500);
  await page.keyboard.type("b");
  check("typing past the limit is cut, with a note", (await text()) === "a".repeat(500) && /500 characters/.test(await noteText()), await noteText());
  await page.keyboard.press("Backspace");
  check("the note goes away once there's room", (await noteText()) === "");
  await page.evaluate(() => insertEmote("Kappa"));
  check("an emote that doesn't fit says so and changes nothing", (await text()) === "a".repeat(499) && /doesn't fit/.test(await noteText()), await noteText());
  await page.evaluate(() => composer.setText("\u{1F600}".repeat(501)));
  check("an emoji counts as one character, and none is split", (await text()) === "\u{1F600}".repeat(500), String((await text()).length));
  const thumb = "\u{1F44D}\u{1F3FD}"; // (thumbs up + skin tone)
  await page.evaluate((t) => composer.setText("a".repeat(499) + t), thumb);
  check("an emoji made of several characters is dropped whole at the limit", (await text()) === "a".repeat(499), JSON.stringify((await text()).slice(-4)));

  // Undo and redo.
  await page.evaluate(() => { composer.setText(""); composer.forgetUndo(); });
  await start("");
  await page.keyboard.type("one Kappa two");
  await page.keyboard.press("Control+z");
  const u1 = await text();
  await page.keyboard.press("Control+z");
  const u2 = await text();
  await page.keyboard.press("Control+z");
  const u3 = await text();
  await page.keyboard.press("Control+z");
  check("Ctrl+Z undoes word by word, emotes included", JSON.stringify([u1, u2, u3]) === '["one Kappa ","one ",""]' && (await text()) === "", JSON.stringify([u1, u2, u3]));
  await page.keyboard.press("Control+y");
  await page.keyboard.press("Control+Shift+z");
  check("Ctrl+Y and Ctrl+Shift+Z redo", (await text()) === "one Kappa ", await text());
  await paste("PASTED");
  await page.keyboard.press("Control+z");
  check("a paste can be undone", (await text()) === "one Kappa ", await text());
  await page.evaluate(() => document.getElementById("message").dispatchEvent(new InputEvent("beforeinput", { inputType: "historyUndo", bubbles: true, cancelable: true })));
  check("so can it from the browser's or phone's own undo", (await text()) === "one ", await text());
  await page.keyboard.press("Enter");
  await settle(200);
  await page.keyboard.press("Control+z");
  check("undo doesn't bring back a message that was sent", log.sent.at(-1) === "one" && (await text()) === "", await text());

  // Replacing or deleting selected text is a step of its own, even right after typing or deleting.
  const fresh = async (t) => { await page.evaluate(() => { composer.setText(""); composer.forgetUndo(); }); await start(""); await page.keyboard.type(t); };
  const undone = async () => { await page.keyboard.press("Control+z"); return text(); };
  await fresh("hello world");
  await page.keyboard.press("Control+a");
  await page.keyboard.type("xy");
  const r1 = [await text(), await undone(), await undone()];
  check("typing over everything can be undone", JSON.stringify(r1) === '["xy","hello world","hello "]', JSON.stringify(r1));
  await fresh("important words here");
  await page.keyboard.press("Control+Shift+ArrowLeft");
  await page.keyboard.press("Control+Shift+ArrowLeft");
  await page.keyboard.type("z");
  const r2 = [await text(), await undone()];
  check("so can typing over the last words", JSON.stringify(r2) === '["important z","important words here"]', JSON.stringify(r2));
  await fresh("keep these words");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Control+Shift+ArrowLeft");
  await page.keyboard.press("Backspace");
  const r3 = [await text(), await undone(), await undone()];
  check("deleting a selection right after Backspace is its own step", JSON.stringify(r3) === '["keep these ","keep these wor","keep these words"]', JSON.stringify(r3));

  // A fully typed name wins over a longer one.
  await page.evaluate(() => { for (const n of ["bob", "bobby"]) active.chatters.set(n, { name: n, ts: Date.now() }); });
  await start("");
  await page.keyboard.type("hey @bob");
  check("the exact name is suggested first", /^@bobchatter, @bobby/.test((await state()).suggest || ""), (await state()).suggest);
  await page.keyboard.press("Enter");
  check("Enter on a fully typed @name keeps that name", (await text()) === "hey @bob ", await text());

  // Input methods (synthetic events; a real one can't be driven here).
  const key = (init) => page.evaluate((init) => document.getElementById("message").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })), init);
  const breakLine = (init) => page.evaluate((init) => document.getElementById("message").dispatchEvent(new InputEvent("beforeinput", { inputType: "insertParagraph", bubbles: true, cancelable: true, ...init })), init);
  await start("");
  await page.keyboard.type("@bo");
  await key({ isComposing: true });
  check("Enter that belongs to an input method doesn't accept a suggestion", (await text()) === "@bo", await text());
  await start("nihongo");
  const sent0 = log.sent.length;
  await key({ keyCode: 229 });
  const allowed = await breakLine({ isComposing: true });
  await settle(150);
  check("nor sends, nor breaks the line", log.sent.length === sent0 && (await text()) === "nihongo" && allowed === false);
  await breakLine({});
  await settle(150);
  check("a phone's Send key that arrives only as a line break still sends", log.sent.length === sent0 + 1 && log.sent.at(-1) === "nihongo", JSON.stringify(log.sent.slice(sent0)));
  await page.evaluate(() => { active.chatters.delete("bob"); active.chatters.delete("bobby"); });

  // /timeout lengths.
  const cmd = async (c) => {
    const n = log.mods.length;
    await page.evaluate((c) => runCommand(active, c), c);
    await settle(100);
    return log.mods.slice(n).map((m) => m.duration + "|" + m.reason).join();
  };
  const good = [];
  for (const c of ["/timeout bob 1h30m spam", "/timeout bob 90min", "/timeout bob 2Days x", "/timeout bob 600", "/timeout bob", "/timeout bob being rude", "/timeout bob 2w"]) good.push(await cmd(c));
  check("/timeout understands mixed and written-out lengths", JSON.stringify(good) === '["5400|spam","5400|","172800|x","600|","600|","600|being rude","1209600|"]', JSON.stringify(good));
  const refused = [];
  for (const c of ["/timeout bob 0", "/timeout bob 15d", "/timeout bob 10x spam", "/timeout bob 1h30", "/timeout bob 3rd warning"]) refused.push(await cmd(c));
  check("a length it can't use is refused with an explanation, and nobody is timed out", refused.every((x) => x === "") && /Nobody was timed out: “3rd”/.test(await page.evaluate(() => [...active.list.querySelectorAll(".sys.err")].at(-1).textContent)), JSON.stringify(refused));
  await page.evaluate(() => { composer.setText(""); composer.forgetUndo(); });
}

// =============== links + clip cards ===============
await page.click(".tab:first-child .tab-name");
cur().send(chat("999", "lnk1", "Linker", "801", "see https://example.com/page?x=1). and twitch.tv/foo, but hi.there ok.so stays text"));
await page.waitForSelector('li[data-id="lnk1"]');
const links = await page.$$eval('li[data-id="lnk1"] a.link', (as) => as.map((a) => [a.textContent, a.href, a.target, a.rel]));
check("links: full URL + bare domain, trailing punctuation excluded, plain words untouched",
  JSON.stringify(links.map((l) => l.slice(0, 2))) === '[["https://example.com/page?x=1","https://example.com/page?x=1"],["twitch.tv/foo","https://twitch.tv/foo"]]' &&
  links.every((l) => l[2] === "_blank" && l[3].includes("noopener")) &&
  (await page.textContent('li[data-id="lnk1"] .body')).includes("x=1). and twitch.tv/foo, but hi.there ok.so"), JSON.stringify(links));
const selectedAfterLinkClick = await page.evaluate(() => {
  const a = document.querySelector('li[data-id="lnk1"] a.link');
  addEventListener("click", (e) => e.preventDefault(), { once: true }); // don't actually navigate in the test
  a.click();
  return a.closest(".msg").classList.contains("selected");
});
check("clicking a link doesn't select the message", !selectedAfterLinkClick);
cur().send(chat("999", "clip1", "Clipper", "802", "lol https://clips.twitch.tv/FunnyClipSlug-AbC123 and https://www.twitch.tv/yappa/clip/SecondSlug?filter=clips"));
cur().send(chat("999", "clip2", "Again", "803", "reposting clips.twitch.tv/FunnyClipSlug-AbC123"));
cur().send(chat("999", "clip3", "Nope", "804", "https://clips.twitch.tv/MissingClip"));
await page.waitForFunction(() => document.querySelectorAll('li[data-id="clip1"] .clip-card').length === 2, null, { timeout: 3000 });
const cards = await page.$$eval('li[data-id="clip1"] .clip-card', (cs) => cs.map((c) => ({ href: c.href, target: c.target, text: c.textContent, img: c.querySelector("img").src })));
check("clip cards: both URL styles, thumbnail + duration + metadata",
  cards[0].href === "https://clips.twitch.tv/FunnyClipSlug-AbC123" && cards[0].target === "_blank" && cards[0].img.endsWith("clip-FunnyClipSlug-AbC123.jpg") &&
  cards[0].text.includes("0:27") && cards[0].text.includes("Yappa · Just Chatting") && cards[0].text.includes("Clipped by Clipper · 12.3k views · 3d ago") &&
  cards[1].text.includes("Second clip"), JSON.stringify(cards));
await settle(200);
check("repeated clip fetched once; missing clip shows no card",
  log.clips.filter((x) => x === "FunnyClipSlug-AbC123").length === 1 && (await page.$$('li[data-id="clip2"] .clip-card')).length === 1 && (await page.$$('li[data-id="clip3"] .clip-card')).length === 0,
  JSON.stringify(log.clips));
await page.evaluate(() => document.querySelector('li[data-id="clip1"]').scrollIntoView());
await page.screenshot({ path: dir + "/t16-clips.png" });
await shot("clip-cards");
// A clip link in chat history gets its card too (merged in by time, like scrolled-back history).
await page.evaluate(() => {
  const ev = ircToEvent("@id=hist-clip;tmi-sent-ts=" + (Date.now() - 90000) + ";user-id=9;display-name=Old :old!old@x PRIVMSG #yappa :earlier https://clips.twitch.tv/SecondSlug");
  renderMessage(active, ev, { merge: true, historical: true });
});
await page.waitForSelector('li[data-id="hist-clip"] .clip-card', { timeout: 3000 }).catch(() => {});
check("clip link in history shows its card", (await page.$$('li[data-id="hist-clip"] .clip-card')).length === 1);
await page.evaluate(() => {
  const t = [...tabs.values()].find((x) => x !== active);
  const ev = ircToEvent("@id=hist-clip2;tmi-sent-ts=" + (Date.now() - 80000) + ";user-id=9;display-name=Old :old!old@x PRIVMSG #" + t.login + " :bg https://clips.twitch.tv/FunnyClipSlug-AbC123");
  renderMessage(t, ev, { merge: true, historical: true });
});
await settle(300);
check("clip card also appears in a background tab's history", (await page.$$('li[data-id="hist-clip2"] .clip-card')).length === 1);
await page.evaluate(() => {
  const ev = ircToEvent("@id=hist-flaky;tmi-sent-ts=" + (Date.now() - 70000) + ";user-id=9;display-name=Old :old!old@x PRIVMSG #yappa :try https://clips.twitch.tv/FlakySlug");
  renderMessage(active, ev, { merge: true, historical: true });
});
await page.waitForSelector('li[data-id="hist-flaky"] .clip-card', { timeout: 6000 }).catch(() => {});
check("a clip lookup that fails once is retried and the card appears", (await page.$$('li[data-id="hist-flaky"] .clip-card')).length === 1 && log.clips.filter((x) => x === "FlakySlug").length === 2, JSON.stringify(log.clips.filter((x) => x === "FlakySlug")));

// =============== raids ===============
const raid = (fromId, fromName, to, viewers) => msg("notification", { subscription: { type: "channel.raid" }, event: { from_broadcaster_user_id: fromId, from_broadcaster_user_login: fromName.toLowerCase(), from_broadcaster_user_name: fromName, to_broadcaster_user_id: ids[to] || "1", to_broadcaster_user_login: to, to_broadcaster_user_name: to === "targetchan" ? "TargetChan" : to, viewers } });
await page.click(".tab:first-child .tab-name");
cur().send(raid("999", "Yappa", "targetchan", 1234));
await page.waitForSelector(".messages:not([hidden]) .notice.raid");
const raidText = await page.textContent(".messages:not([hidden]) .notice.raid");
check("raid notice + countdown on watched tab", raidText.includes("Yappa raided TargetChan with 1,234 viewers.") && raidText.includes("Following in 5s"), raidText);
await page.screenshot({ path: dir + "/t13-raid.png" });
await shot("raid");
await page.waitForFunction(() => location.hash === "#targetchan", null, { timeout: 8000 });
await page.waitForFunction(() => document.body.innerText.includes("Joined #TargetChan"), null, { timeout: 5000 });
check("followed the raid: new tab opened, active, joined", (await state()).tabs.includes("TargetChan*") && log.subs.some((x) => x.startsWith("targetchan@")), (await state()).tabs);
check("original tab kept, notice says followed", (await page.$eval(".tab:first-child .tab-name", (n) => n.textContent)) === "Yappa");
// Stay here
await page.click(".tab:first-child .tab-name");
cur().send(raid("999", "Yappa", "targetchan", 50));
await page.waitForSelector('.messages:not([hidden]) .notice.raid:last-of-type button:has-text("Stay here")');
await page.click('.messages:not([hidden]) .notice.raid:last-of-type button:has-text("Stay here")');
await sleep(500);
check("Stay here cancels following", (await page.evaluate(() => location.hash)) === "#yappa");
// background tab raids: no switch, red badge
cur().send(raid("888", "OtherChan", "targetchan", 3));
await settle(200);
check("background tab raid: no switch, badge flagged", (await page.evaluate(() => location.hash)) === "#yappa" && (await page.$eval(".tab:nth-child(2)", (t) => t.classList.contains("mentioned"))));
// setting off
await page.evaluate(() => { settings.followRaids = false; });
cur().send(raid("999", "Yappa", "targetchan", 9));
await sleep(500);
check("follow-raids off: notice only", (await page.evaluate(() => location.hash)) === "#yappa" && !(await page.textContent(".messages:not([hidden]) .notice.raid:last-of-type")).includes("Following"));
await page.evaluate(() => { settings.followRaids = true; });

// =============== review fixes ===============
check("CSP blocks injected inline script", await page.evaluate(() => {
  const sc = document.createElement("script");
  sc.textContent = "window.__injected = 1";
  document.body.appendChild(sc);
  return window.__injected === undefined;
}));
// A failed status request (mid-deploy, offline) must not swap the chat for "Connect Twitch".
statusDown = true;
await page.evaluate(() => refreshStatus());
await settle(150);
check("status error keeps chat visible", await page.evaluate(() => !document.getElementById("chat").hidden && document.getElementById("connect").hidden));
statusDown = false;
const net = await page.evaluate(() => api("/api/netfail"));
check("network error is a retryable failure, not a throw", net.ok === false && net.retry === true, JSON.stringify(net));
// Enter twice while a send is in flight sends once; text typed meanwhile survives.
slowSend = 400;
const sendsBefore = log.sent.length;
await page.fill("#message", "only once please");
await page.evaluate(() => { document.getElementById("send-form").requestSubmit(); document.getElementById("send-form").requestSubmit(); });
await settle(100);
await page.evaluate(() => composer.setText("next message"));
await settle(600);
slowSend = 0;
check("no double send on repeated Enter", log.sent.length === sendsBefore + 1, JSON.stringify(log.sent.slice(sendsBefore)));
check("text typed during a send is kept", (await page.evaluate(() => composer.getText())) === "next message");
await page.evaluate(() => composer.setText(""));
// A send that finishes after you've moved on leaves the new channel alone.
{
  const other = await page.evaluate(() => [...tabs.keys()].find((k) => k !== active.login));
  const go = (n) => page.evaluate((n) => activate(tabs.get(n)), n);
  const home = await page.evaluate(() => active.login);
  slowSend = 400;
  await page.evaluate(() => { composer.setText("slow one here"); composer.focus(); $("send-form").requestSubmit(); });
  await go(other);
  await page.evaluate(() => { setReply({ id: "r9", user: "Someone", text: "hi" }); $("search-btn").click(); $("search").focus(); });
  await sleep(600);
  const later = await page.evaluate(() => ({ reply: replyTo && replyTo.id, focus: document.activeElement.id, draft: composer.getText() }));
  check("a late send keeps the reply you've started since, and the focus", later.reply === "r9" && later.focus === "search" && later.draft === "", JSON.stringify(later));
  await page.evaluate(() => { setReply(null); $("search-close").click(); });
  await go(home);
  sendFailure = "You are banned from this channel.";
  await page.evaluate(() => { composer.setText("refused later"); composer.focus(); $("send-form").requestSubmit(); });
  await go(other);
  await sleep(600);
  const where = await page.evaluate((h) => ({ under: !$("send-error").hidden, there: tabs.get(h).list.textContent.includes("You are banned"), here: active.list.textContent.includes("You are banned") }), home);
  check("a late refusal is reported in the channel it was for", !where.under && where.there && !where.here, JSON.stringify(where));
  slowSend = 0;
  await go(home);
  await page.evaluate(() => { composer.setText("refused now"); $("send-form").requestSubmit(); });
  await settle(200);
  const shown = await page.$eval("#send-error", (n) => !n.hidden);
  await go(other);
  check("an error under the box goes when you switch channel", shown && await page.$eval("#send-error", (n) => n.hidden));
  sendFailure = null;
  await go(home);
  await page.evaluate(() => composer.setText(""));
}
// Localized display names: mention by login.
cur().send(chat("999", "kanji1", "テスト", "601", "こんにちは", { chatter_user_login: "tesuto_jp" }));
await page.waitForSelector('li[data-id="kanji1"]');
await page.fill("#message", "@tes");
await settle(100);
check("@ autocomplete uses login for localized names", ((await state()).suggest || "").includes("@tesuto_jp"), (await state()).suggest);
await page.evaluate(() => composer.setText(""));
// The periodic live-status refresh must not resume a stream you paused.
await page.evaluate(() => { __player.calls.length = 0; });
await page.evaluate(() => refreshStreams());
await settle(200);
check("stream refresh doesn't call play() again", !(await page.evaluate(() => __player.calls.some((c) => c[0] === "play"))), JSON.stringify(await page.evaluate(() => __player.calls)));

// =============== followed channels (channel box dropdown) ===============
await page.evaluate(() => { following = null; }); // start from a cold cache
const followFetches = log.following || 0;
await page.tap("#channel");
await page.waitForSelector("#follow-list .fl-row");
const fl = await page.$$eval("#follow-list > *", (ns) => ns.map((n) => n.textContent));
check("focusing the channel box lists followed channels: live first by viewers, then A–Z", JSON.stringify(fl) === JSON.stringify(["Live now", "TargetChanCeleste · speedrun attempts4.3kopen", "YappaSoftware and Game Development · Building a chat app1.2kopen", "Offline", "AlphaChan", "ZetaChan"]), JSON.stringify(fl));
const flBox = await page.$eval("#follow-list", (b) => { const r = b.getBoundingClientRect(), h = document.querySelector("header").getBoundingClientRect(); return { top: Math.round(r.top - h.bottom), w: Math.round(r.width) }; });
check("dropdown sits under the header, full width on phones", flBox.top <= 0 && flBox.w >= 360, JSON.stringify(flBox));
await page.screenshot({ path: dir + "/t20-following.png" });
await shot("channel-picker");
await page.type("#channel", "zet");
check("typing filters the list", JSON.stringify(await page.$$eval("#follow-list .fl-row", (r) => r.map((x) => x.textContent))) === '["ZetaChan"]');
await page.fill("#channel", "");
await page.type("#channel", "alp");
await page.tap('#follow-list .fl-row:has-text("AlphaChan")');
await page.waitForFunction(() => location.hash === "#alphachan");
check("tapping a channel opens it and closes the list", await page.$eval("#follow-list", (b) => b.hidden) && (await page.inputValue("#channel")) === "" && log.subs.some((x) => x.startsWith("alphachan@")));
await page.focus("#channel");
await page.waitForSelector("#follow-list .fl-row");
await page.keyboard.press("ArrowDown");
await page.keyboard.press("ArrowDown");
await page.keyboard.press("Enter");
await page.waitForFunction(() => location.hash === "#yappa");
check("arrow keys + Enter pick a channel", await page.$eval("#follow-list", (b) => b.hidden));
check("list is cached briefly (one fetch for two opens)", log.following - followFetches === 1, String(log.following - followFetches));
await page.evaluate(() => closeTab(tabs.get("alphachan")));
followingMode = "scope";
await page.evaluate(() => { following = null; });
await page.focus("#channel");
await page.waitForSelector("#follow-list .fl-note a");
check("without the follows permission: reconnect prompt", (await page.textContent("#follow-list")).includes("Reconnect Twitch to see channels you follow"));
await page.keyboard.press("Escape");
check("Escape closes the list", await page.$eval("#follow-list", (b) => b.hidden));
followingMode = "ok";
await page.evaluate(() => { following = null; return loadFollowing(); });

check("a channel can be given as any kind of Twitch link", await page.evaluate(() => ["https://m.twitch.tv/Foo", "twitch.tv/foo", "www.twitch.tv/foo?sr=a", "https://www.twitch.tv/foo/videos", "http://twitch.tv/foo", "m.twitch.tv/foo#x", "#foo", "@foo", "foo"].every((x) => normalizeChannel(x) === "foo")));
await page.fill("#channel", "https://m.twitch.tv/zetachan");
check("...and the followed list matches a pasted link", (await page.$$eval("#follow-list .fl-name", (n) => n.map((x) => x.textContent))).join() === "ZetaChan", (await page.textContent("#follow-list")).slice(0, 80));
await page.fill("#channel", "");
await page.keyboard.press("Escape");

// =============== follow button ===============
{
  await page.evaluate(() => { following = null; });
  await page.evaluate(() => openTab("yappa"));
  await page.waitForFunction(() => active && active.login === "yappa" && active.broadcaster);
  await page.waitForSelector("#follow-btn:not([hidden])");
  check("follow button shows 'following' for a followed channel", await page.$eval("#follow-btn", (b) => b.classList.contains("on") && b.getAttribute("aria-pressed") === "true" && /unfollow/i.test(b.title)));
  await page.screenshot({ path: dir + "/t60-follow-on.png" });
  await shot("follow-button");
  await page.evaluate(() => openTab("otherchan"));
  await page.waitForFunction(() => active && active.login === "otherchan" && active.broadcaster);
  await page.waitForFunction(() => !document.getElementById("follow-btn").classList.contains("on"));
  check("follow button is outline and offers Follow for a channel you don't follow", await page.$eval("#follow-btn", (b) => !b.hidden && b.getAttribute("aria-pressed") === "false" && /^Follow /.test(b.title)), await page.$eval("#follow-btn", (b) => b.title));
  await page.evaluate(() => { following.more = true; renderFollowBtn(); });
  check("when the list of followed channels was cut off, it doesn't claim you don't follow", await page.$eval("#follow-btn", (b) => b.getAttribute("aria-pressed") === "mixed" && /follow or unfollow/.test(b.title) && b.title === b.ariaLabel));
  await page.evaluate(() => { following.more = false; renderFollowBtn(); });
  await page.evaluate(() => { window.__calls = []; launchers.window = (u, n) => { __calls.push(["window", u, n || ""]); return {}; }; });
  const fb = log.following;
  await page.tap("#follow-btn");
  check("tapping it opens the channel on Twitch", JSON.stringify(await page.evaluate(() => __calls)) === '[["window","https://www.twitch.tv/otherchan","_blank"]]', JSON.stringify(await page.evaluate(() => __calls)));
  followedExtra = true; // the user followed on Twitch meanwhile
  await page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => false }); document.dispatchEvent(new Event("visibilitychange")); });
  await page.waitForFunction(() => document.getElementById("follow-btn").classList.contains("on"));
  check("coming back refreshes it (fresh fetch)", log.following === fb + 1 && log.followingFresh === 1, String(log.followingFresh));
  // One failed request doesn't hide it for good.
  followingMode = "down";
  const fd = log.following;
  await page.evaluate(() => { following = null; renderInfo(); });
  await settle(200);
  await page.evaluate(() => { renderInfo(); renderInfo(); });
  await settle(200);
  check("a failed lookup hides the follow button and isn't repeated at once", log.following === fd + 1 && !(await page.isVisible("#follow-btn")), String(log.following - fd));
  followingMode = "ok";
  await page.evaluate(() => { followingAt -= 61000; renderInfo(); });
  check("...but it's tried again after a minute", await happens(() => !document.getElementById("follow-btn").hidden));
  await page.evaluate(() => loadFollowing());
  // Coming back after a while looks up who's live, once; a quick switch away and back doesn't.
  await page.evaluate(() => refreshStreams());
  const streams0 = log.streams;
  const comeBack = () => page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); window.dispatchEvent(new Event("focus")); });
  await comeBack();
  await sleep(450);
  const quick = log.streams - streams0;
  await page.evaluate(() => { streamsAt = Date.now() - 20000; });
  await comeBack();
  await sleep(450);
  check("coming back refreshes the live status if it's old, with one request", quick === 0 && log.streams - streams0 === 1, quick + " " + (log.streams - streams0));
  await page.evaluate(() => openTab("yappa"));
  followedExtra = false;
}

// =============== chat history opt-in ===============
{
  await page.evaluate(() => { settings.history = null; saveSettings(); });
  const histBefore = log.history.length;
  await page.evaluate(() => openTab("alphachan"));
  await page.waitForSelector(".messages:not([hidden]) .history-ask");
  const ask = await page.textContent(".messages:not([hidden]) .history-ask");
  check("not asked yet: no history fetched, opt-in card explains the service with a link",
    log.history.length === histBefore && ask.includes("Load chat history?") && ask.includes("recent-messages.robotty.de") &&
    (await page.getAttribute(".history-ask a.link", "href")) === "https://recent-messages.robotty.de/", ask);
  await page.screenshot({ path: dir + "/t21-history-optin.png" });
  await shot("history-optin");
  // A live message arrives before opting in; history must merge in above it, in time order.
  cur().send(chat("666", "live-before-optin", "Viewer", "701", "live message before opting in"));
  await page.waitForSelector('li[data-id="live-before-optin"]');
  await page.click('.history-ask button:has-text("Load history")');
  await page.waitForSelector('.messages:not([hidden]) li[data-id="h1"]');
  const order = await page.$$eval(".messages:not([hidden]) > li", (ls) => ls.map((l) => l.dataset.id || l.textContent.slice(0, 30)));
  const iH1 = order.indexOf("h1"), iH2 = order.indexOf("h2"), iLive = order.indexOf("live-before-optin");
  const tsSorted = await page.$$eval(".messages:not([hidden]) > li", (ls) => ls.every((l, i) => i === 0 || Number(l.dataset.ts) >= Number(ls[i - 1].dataset.ts)));
  check("opting in merges history by time around what's on screen", iH1 >= 0 && iH1 < iH2 && iH2 < iLive && tsSorted && !(await page.$(".history-ask")), JSON.stringify(order));
  check("saved as opted in; asked for 100", JSON.parse(await page.evaluate(() => localStorage.getItem("settings"))).history === true && log.history.at(-1) === "alphachan?limit=100", log.history.at(-1));
  // Opt out from Settings: the toggle carries the same info and link.
  await openSettingsUI();
  const histRow = page.locator('#sheet-body .row:has-text("Load chat history")');
  check("Settings has the history toggle with info and link", (await histRow.textContent()).includes("recent-messages.robotty.de") && await histRow.locator("input").isChecked());
  await histRow.locator("input").click();
  await page.click("#sheet-close");
  const n = log.history.length;
  await page.evaluate(() => closeTab(tabs.get("alphachan")));
  await page.evaluate(() => openTab("alphachan"));
  await page.waitForFunction(() => document.body.innerText.includes("Joined #AlphaChan"));
  await settle(300);
  check("opted out: no fetch and no prompt", log.history.length === n && !(await page.$(".history-ask")));
  // "No thanks" from the prompt.
  await page.evaluate(() => { settings.history = null; closeTab(tabs.get("alphachan")); openTab("alphachan"); });
  await page.waitForSelector(".history-ask");
  await page.click('.history-ask button:has-text("No thanks")');
  check("No thanks: saved, card gone, nothing fetched", JSON.parse(await page.evaluate(() => localStorage.getItem("settings"))).history === false && !(await page.$(".history-ask")) && log.history.length === n);
  await page.evaluate(() => { closeTab(tabs.get("alphachan")); settings.history = true; saveSettings(); });
}
// Scrolling up pages in older history, keeping your place.
{
  ids.deepchan = "444";
  const n0 = log.history.length;
  await page.evaluate(() => openTab("deepchan"));
  await page.waitForSelector('li[data-id="deep249"]');
  await settle(300);
  const first = await page.evaluate(() => ({ msgs: active.list.querySelectorAll(".msg").length, divider: active.list.querySelector(".history-divider").textContent, atBottom: atBottom(active) }));
  check("first load: newest 100, divider invites scrolling up, scrolled to the bottom", first.msgs === 100 && first.divider.includes("scroll up for older messages") && first.atBottom && log.history[n0] === "deepchan?limit=100", JSON.stringify(first));
  const anchorTop = await page.evaluate(() => { const l = active.list; l.scrollTop = 0; return null; });
  await page.waitForFunction(() => active.list.querySelectorAll(".msg").length === 200, null, { timeout: 5000 });
  await settle(200);
  const second = await page.evaluate(() => {
    const l = active.list, d150 = l.querySelector('[data-id="deep150"]');
    const ts = [...l.children].map((n) => Number(n.dataset.ts));
    return { req: null, sorted: ts.every((t, i) => i === 0 || t >= ts[i - 1]), firstId: l.querySelector(".msg").dataset.id, kept: d150.getBoundingClientRect().top - l.getBoundingClientRect().top > 0, top: l.scrollTop };
  });
  check("scrolling to the top loads the next 100 older, in order, without jumping to them", second.sorted && second.firstId === "deep50" && second.top > 400 && /^deepchan\?limit=100&before=\d+$/.test(log.history.at(-1)), JSON.stringify(second) + " " + log.history.at(-1));
  await page.evaluate(() => { active.list.scrollTop = 0; });
  await page.waitForFunction(() => active.list.querySelectorAll(".msg").length === 250, null, { timeout: 5000 });
  await settle(200);
  const done = await page.evaluate(() => ({ div: active.list.querySelector(".history-divider").textContent, firstAfterDivider: active.list.querySelector(".history-divider").nextElementSibling.dataset.id, dividers: active.list.querySelectorAll(".history-divider").length }));
  check("runs out cleanly: start-of-history divider above the oldest message", done.div.includes("start of chat history") && done.firstAfterDivider === "deep0" && done.dividers === 1, JSON.stringify(done));
  const reqs = log.history.length;
  await page.evaluate(() => { active.list.scrollTop = 0; });
  await settle(300);
  check("no more requests once history is exhausted", log.history.length === reqs);
  await page.screenshot({ path: dir + "/t22-history-top.png" });
  await page.evaluate(() => closeTab(tabs.get("deepchan")));
}
// A search can fetch one more page of history, and keeps what it found while it's open.
{
  await page.evaluate(() => openTab("deepchan"));
  await page.waitForSelector('li[data-id="deep249"]');
  await settle(300);
  await page.click("#search-btn");
  await page.fill("#search", "history line 1");
  await settle(100);
  const c1 = await page.textContent("#search-count");
  check("search offers earlier history while there is more", await page.isVisible("#search-older"), c1);
  await page.evaluate(() => { active.list.scrollTop = 600; }); // (reading up in the results)
  await settle(100);
  const reading = await page.evaluate(() => { const top = active.list.getBoundingClientRect().top; const n = [...active.list.children].find((x) => x.getBoundingClientRect().bottom > top); return { id: n.dataset.id, y: n.getBoundingClientRect().top }; });
  await page.click("#search-older");
  await page.waitForFunction(() => active.list.querySelectorAll(".msg").length === 200, null, { timeout: 5000 });
  await settle(400);
  const moved = await page.evaluate((x) => active.list.querySelector('[data-id="' + x.id + '"]').getBoundingClientRect().top - x.y, reading);
  check("Search earlier keeps your place instead of jumping to the bottom", Math.abs(moved) < 3, String(moved));
  const c2 = await page.textContent("#search-count");
  check("searching earlier history adds matches from the older page", parseInt(c2) > parseInt(c1), c1 + " -> " + c2);
  await page.click("#search-older");
  await page.waitForFunction(() => active.list.querySelectorAll(".msg").length === 250, null, { timeout: 5000 });
  await settle(100);
  check("button goes away once history is exhausted", !(await page.isVisible("#search-older")));
  await page.click("#search-close");
  await page.evaluate(() => closeTab(tabs.get("deepchan")));
}
// Holding Chat repeats the message, slowly, a few times; tapping it again (or a refused send) ends that.
{
  await page.evaluate(() => { activate(tabs.get("yappa")); active.settings = { ...(active.settings || {}), slow_mode: false }; });
  await page.evaluate(() => { active.exemptDup = false; active.isMod = false; }); // (the ordinary, non-exempt case first)
  await settle(100);
  const press = async (ms) => { // (0 = a plain tap)
    const box = await page.locator("#send").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    if (ms) await page.waitForTimeout(ms);
    await page.mouse.up();
  };
  const sentOf = (t) => log.sent.filter((m) => m === t).length;
  await page.evaluate(() => composer.setText("tap once"));
  await press(0);
  await settle(300);
  check("a normal tap still sends exactly once", sentOf("tap once") === 1 && (await page.textContent("#send")) === "Chat");
  await page.evaluate(() => composer.setText("again and again"));
  await press(300);
  await page.waitForFunction(() => document.getElementById("send").textContent.startsWith("Stop"));
  check("holding sends it now and the button counts, saying Stop", sentOf("again and again") >= 1 && /^Stop \d\/6$/.test(await page.textContent("#send")), await page.textContent("#send"));
  await page.waitForFunction((n) => document.getElementById("send").textContent === "Stop " + n + "/6", 3, { timeout: 5000 });
  check("it keeps sending after you let go, one every so often", sentOf("again and again") >= 3 && !(await page.isDisabled("#send")), String(sentOf("again and again")));
  const before = sentOf("again and again");
  await press(0);
  await settle(100);
  const label = await page.textContent("#send");
  await page.waitForTimeout(700);
  check("tapping the button stops it, sending nothing itself", label === "Chat" && sentOf("again and again") === before && (await page.evaluate(() => composer.getText())) === "", JSON.stringify([label, before, sentOf("again and again")]));
  // The keyboard and screen readers only "click" the button.
  const startOver = async (t) => { await page.evaluate((t) => composer.setText(t), t); await press(300); await page.waitForFunction(() => $("send").textContent.startsWith("Stop") && !$("send").disabled); };
  for (const [key, on] of [["Enter", "#send"], ["Space", "#send"], ["Escape", "#message"]]) {
    const t = "by " + key;
    await startOver(t);
    await page.evaluate(() => composer.setText("unfinished"));
    await sleep(450); // (a click soon after the hold counts as its release)
    await page.focus(on);
    await page.keyboard.press(key);
    const n = sentOf(t);
    const ended = await page.evaluate(() => repeater === null && $("send").textContent === "Chat");
    await page.waitForTimeout(500);
    check(key + " stops a repeat and sends nothing", ended && sentOf(t) === n && sentOf("unfinished") === 0, JSON.stringify([ended, n, sentOf(t), sentOf("unfinished")]));
  }
  // Escape that closes something leaves the repeat alone.
  await startOver("still going");
  await page.evaluate(() => { document.activeElement.blur(); repeater.n = -100; }); // (far from its cap meanwhile)
  const closed = {};
  for (const [what, open, isOpen] of [
    ["Settings", () => openSettings(), () => !$("sheet").hidden],
    ["Clips", () => openBrowse(), () => !$("browse-modal").hidden],
    ["the account menu", () => $("profile-btn").click(), () => !$("account-menu").hidden],
    ["the emote picker", () => $("emote-btn").click(), () => !$("picker").hidden],
    ["quick messages", () => $("snip-btn").click(), () => !$("snippets").hidden],
    ["the quick switcher", () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true })), () => !!document.querySelector(".switcher")],
    ["a reply", () => setReply({ id: "x", user: "someone", text: "hi" }), () => !!replyTo],
    ["focus mode", () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", altKey: true, bubbles: true, cancelable: true })), () => document.querySelector(".app").classList.contains("focus")],
  ]) {
    await page.evaluate(open);
    const was = await page.evaluate(isOpen);
    await page.keyboard.press("Escape");
    closed[what] = [was, await page.evaluate(isOpen), await page.evaluate(() => !!repeater)].join();
  }
  check("Escape that closes something else doesn't stop a repeat", Object.values(closed).every((x) => x === "true,false,true"), JSON.stringify(closed));
  await page.keyboard.press("Escape");
  check("...the next one does", await page.evaluate(() => repeater === null && $("send").textContent === "Chat"));
  await page.evaluate(() => composer.setText(""));
  await settle(200);
  await startOver("held key");
  await page.evaluate(() => composer.setText("held draft"));
  await sleep(450);
  await page.focus("#send");
  for (let i = 0; i < 4; i++) await page.keyboard.down("Enter"); // (after the first, these are the key's auto-repeat)
  await page.keyboard.up("Enter");
  await settle(200);
  check("holding Enter on Stop doesn't send the draft", sentOf("held draft") === 0 && (await page.textContent("#send")) === "Chat" && (await page.evaluate(() => composer.getText())) === "held draft");
  await startOver("slow stop");
  await page.evaluate(() => composer.setText("my draft"));
  await press(900);
  await settle(200);
  check("a slow press on Stop doesn't send the draft", sentOf("my draft") === 0 && (await page.textContent("#send")) === "Chat" && (await page.evaluate(() => composer.getText())) === "my draft");
  await page.evaluate(() => composer.setText("capped"));
  await press(300);
  await page.waitForFunction(() => document.getElementById("send").textContent === "Chat" && !document.getElementById("send").disabled, null, { timeout: 8000 });
  await page.waitForTimeout(100);
  check("left alone it stops by itself after 1 + 5 sends", sentOf("capped") === 6, String(sentOf("capped")));
  sendFailure = "Your message was not sent because it is identical to the previous one you sent less than 30 seconds ago.";
  await page.evaluate(() => composer.setText("dupe"));
  await press(300);
  await page.waitForFunction(() => document.getElementById("send").textContent === "Chat", null, { timeout: 5000 });
  sendFailure = null;
  const err = await page.textContent("#send-error");
  check("a refused send ends the repeat and says so, under the box and in the chat", (log.sendTries || []).filter((m) => m === "dupe").length === 1 && /identical/.test(err) && /Stopped repeating/.test(await page.textContent(".messages:not([hidden])")), err);
  await page.evaluate(() => { show("send-error", false); composer.setText(""); });
  await page.evaluate(() => { active.settings = { ...active.settings, slow_mode: true, slow_mode_wait_time: 2 }; composer.setText("slow one"); });
  await press(300);
  await page.waitForTimeout(700);
  check("in slow mode the repeat waits for the slow-mode time (nothing repeated within 0.7 s)", sentOf("slow one") === 1);
  await press(0);
  await page.evaluate(() => { active.settings = { ...active.settings, slow_mode: false }; composer.setText(""); });
  await settle(100);
  // A VIP, moderator or broadcaster (known from the badges on their own messages) can repeat quickly: Twitch doesn't apply the duplicate rule to them.
  cur().send(chat("999", "own-vip", "TestUser", "111", "hello", { badges: [{ set_id: "vip", id: "1" }] }));
  await page.waitForSelector('li[data-id="own-vip"]', { state: "attached" });
  check("your own VIP badge marks you exempt from the duplicate rule here", await page.evaluate(() => active.exemptDup === true));
  await page.waitForFunction(() => document.getElementById("slow-note").hidden); // (its going moves the button, which the press must not miss)
  await page.evaluate(() => composer.setText("fast one"));
  await press(300);
  await page.waitForTimeout(450);
  const fastCount = sentOf("fast one");
  await press(0);
  check("so the repeat goes out quickly for you (several within 0.5 s here, where others wait longer)", fastCount >= 5, String(fastCount));
  cur().send(chat("999", "own-plain", "TestUser", "111", "hi", {}));
  await page.waitForSelector('li[data-id="own-plain"]', { state: "attached" });
  check("and without such a badge you are not", await page.evaluate(() => active.exemptDup === false));
  await page.evaluate(() => { composer.setText(""); });
  await settle(100);
  const other = await page.evaluate(() => { composer.setText("leaving"); return [...tabs.keys()].find((k) => k !== "yappa"); });
  await press(300);
  await page.waitForFunction(() => document.getElementById("send").textContent.startsWith("Stop"));
  await page.evaluate((n) => activate(tabs.get(n)), other);
  await page.waitForFunction(() => document.getElementById("send").textContent === "Chat", null, { timeout: 3000 });
  check("switching channel ends the repeat", sentOf("leaving") <= 2);
  await page.evaluate(() => activate(tabs.get("yappa")));
  await settle(100);
}
// =============== light theme ===============
{
  check("dark by default, applied before app.js", (await page.evaluate(() => document.documentElement.dataset.theme)) === "dark");
  cur().send(chat("999", "yellow1", "Sunny", "702", "bright name", { color: "#FFFF00" }));
  await page.waitForSelector('li[data-id="yellow1"]');
  await openSettingsUI();
  await page.click('#sheet-body .seg button:has-text("Light")');
  const lt = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.querySelector(".app")).backgroundColor,
    meta: document.querySelector('meta[name="theme-color"]').content, saved: JSON.parse(localStorage.getItem("settings")).theme,
    yellow: document.querySelector('li[data-id="yellow1"] .name').style.color,
  }));
  const lum = (rgb) => { const [r, g, b] = rgb.match(/\d+/g).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  check("Light: white panels, saved, browser bar color", lt.theme === "light" && lt.bg === "rgb(255, 255, 255)" && lt.meta === "#ffffff" && lt.saved === "light", JSON.stringify(lt));
  check("Light: bright names darkened enough to read on white", lum(lt.yellow) <= 0.183 && lum(lt.yellow) > 0.1, lt.yellow);
  await page.click("#sheet-close");
  await page.screenshot({ path: dir + "/t23-light.png" });
  await shot("light-theme");
  await openSettingsUI();
  await page.screenshot({ path: dir + "/t24-light-settings.png" });
  await page.click("#sheet-close");
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll(".tab.joined").length >= 1, null, { timeout: 5000 });
  check("Light survives reload (set before first paint by theme.js)", (await page.evaluate(() => document.documentElement.dataset.theme)) === "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => { settings.theme = "system"; saveSettings(); });
  const sysDark = await page.evaluate(() => document.documentElement.dataset.theme);
  await page.emulateMedia({ colorScheme: "light" });
  await settle(100);
  check("Match device follows the system setting live", sysDark === "dark" && (await page.evaluate(() => document.documentElement.dataset.theme)) === "light");
  await page.emulateMedia({ colorScheme: null });
  await page.evaluate(() => { settings.theme = "dark"; saveSettings(); });
  check("back to Dark restores real name colors", (await page.evaluate(() => { const n = document.querySelector(".name[data-color='#FFFF00']"); return !n || n.style.color === "rgb(255, 255, 0)"; })));
}
// Deleted-before-load messages from history are flagged like live deletions.
check("history marks messages deleted before they were loaded", await page.evaluate(() => {
  const ev = ircToEvent("@id=d1;tmi-sent-ts=1;user-id=9;display-name=X;rm-deleted=1 :x!x@x PRIVMSG #c :gone");
  return ev.deleted === true;
}));

// =============== review fixes (second pass) ===============
{
  await page.click(".tab:first-child .tab-name");
  // Signed out (cookie expired, or taken off the allowlist): say so, with a way back in.
  sessionExpiredMock = true;
  const exp = await page.evaluate(() => api("/api/netfail"));
  check("a signed-out answer is explained, with a link to sign in again", exp.ok === false && /sign-in ended/.test(exp.error) && !(await page.$eval("#expired", (b) => b.hidden)) && (await page.getAttribute("#expired a", "href")) === "/auth/login", JSON.stringify(exp));
  // Logged out on another device: status says so, while public lookups still answer.
  await page.evaluate(async () => { show("expired", false); await api("/api/status"); });
  const told = !(await page.$eval("#expired", (b) => b.hidden));
  const lookup = await page.evaluate(() => api("/api/streams?ids=999"));
  check("a public lookup that still answers doesn't hide the signed-out banner", told && Array.isArray(lookup) && !(await page.$eval("#expired", (b) => b.hidden)));
  sessionExpiredMock = false;
  const offline = await page.evaluate(() => api("/api/netfail"));
  check("a plain network error is still just a network error", offline.retry === true && /Network error/.test(offline.error));
  await page.evaluate(() => api("/api/status"));
  check("banner clears once requests work again", await page.$eval("#expired", (b) => b.hidden));

  // A failed live-status lookup must not mark everyone offline (and pause the video).
  await page.evaluate(() => { tabs.get("yappa").stream = { user_id: "999", title: "t", game_name: "g", viewer_count: 1, started_at: new Date().toISOString() }; });
  streamsFail = true;
  await page.evaluate(() => refreshStreams());
  await settle(200);
  check("failed live-status lookup keeps the previous state", await page.evaluate(() => !!tabs.get("yappa").stream));
  streamsFail = false;

  // A failed badge/cheermote lookup is retried at the next join, not forgotten all session.
  extrasFail = true;
  await page.evaluate(() => { const t = tabs.get("yappa"); t.loadedExtras = true; return loadTabExtras(t); });
  check("failed badges/cheermotes lookup → what we had is kept, retried next join", await page.evaluate(() => { const t = tabs.get("yappa"); return t.loadedExtras === false && !!t.badges["moderator/1"] && t.cheermotes.has("cheer"); }));
  extrasFail = false;
  await page.evaluate(() => { const t = tabs.get("yappa"); return loadTabExtras(t).then(() => { t.loadedExtras = true; }); });
  check("…and a later success sticks", await page.evaluate(() => tabs.get("yappa").loadedExtras === true));

  // Joining: transient failures retry, permanent ones don't.
  await page.evaluate(() => { joinRetryMs = 100; });
  ids.retrychan = "555";
  const joinsBefore = log.subs.length;
  subFailures.push("Subscribe to channel.chat.message failed (503): temporarily unavailable");
  await page.evaluate(() => openTab("retrychan", false));
  await page.waitForFunction(() => tabs.get("retrychan") && tabs.get("retrychan").joined, null, { timeout: 8000 });
  check("transient join failure (503) is retried and succeeds", log.subs.slice(joinsBefore).filter((x) => x.includes("retrychan")).join(",") === "failed:retrychan,retrychan@" + log.subs.at(-1).split("@")[1], JSON.stringify(log.subs.slice(joinsBefore)));
  await page.evaluate(() => closeTab(tabs.get("retrychan")));
  ids.nopechan = "556";
  const before2 = log.subs.length;
  subFailures.push("No Twitch channel named nopechan.");
  await page.evaluate(() => openTab("nopechan", false));
  await sleep(400);
  check("a permanent join failure ('No Twitch channel…') is not retried", log.subs.slice(before2).length === 1 && !(await page.evaluate(() => tabs.get("nopechan").joined)), JSON.stringify(log.subs.slice(before2)));
  await page.evaluate(() => closeTab(tabs.get("nopechan")));

  // Closing and quickly reopening a channel: the new join waits until the old subscriptions are gone.
  ids.quickchan = "557";
  await page.evaluate(() => openTab("quickchan", false));
  await page.waitForFunction(() => tabs.get("quickchan").joined);
  let unsubDone; unsubGate = new Promise((r) => { unsubDone = r; });
  const quick = log.subs.length;
  await page.evaluate(() => { closeTab(tabs.get("quickchan")); openTab("quickchan", false); });
  await sleep(200);
  const waited = log.subs.length === quick;
  unsubDone(); unsubGate = null;
  await page.waitForFunction(() => tabs.get("quickchan").joined);
  check("reopening a channel at once waits for its unsubscribe, then joins", waited && log.subs.length === quick + 1);
  await page.evaluate(() => closeTab(tabs.get("quickchan")));

  // Twitch can't say whether you moderate the channel: asked again, for the moderator part.
  ids.maybemod = "558";
  subExtra = (b) => (b.mod_only ? { isMod: true, automod: true, subscriptionIds: ["mm-mod"] } : { isMod: null, modUnknown: true });
  await page.evaluate(() => openTab("maybemod", false));
  await page.waitForFunction(() => tabs.get("maybemod").isMod === true);
  check("an unknown moderator status is looked up again after joining, and the feeds added", await page.evaluate(() => { const t = tabs.get("maybemod"); return t.automod && t.subIds.join() === "maybemod-s1,maybemod-s2,mm-mod" && t.list.textContent.includes("You're a moderator here"); }));
  const only = log.subBodies.filter((b) => b.channel === "maybemod");
  check("...without joining the chat twice", only.length === 2 && !only[0].mod_only && only[1].mod_only === true, JSON.stringify(only));
  subExtra = () => ({ isMod: null, modUnknown: true });
  await page.evaluate(() => { const t = tabs.get("maybemod"); t.joined = false; return subscribeTab(t); });
  check("rejoining without an answer keeps what was known", await page.evaluate(() => tabs.get("maybemod").isMod === true));
  await page.waitForFunction(() => /Couldn't check whether you moderate/.test(tabs.get("maybemod").list.textContent));
  check("...and it says so when it gives up asking", log.subBodies.filter((b) => b.channel === "maybemod" && b.mod_only).length === 5);
  await page.evaluate(() => closeTab(tabs.get("maybemod")));

  // The moderator log was asked for, but Twitch didn't turn it on.
  subExtra = () => ({ isMod: true, feeds: { suspicious: true, unbans: true, modLog: false } });
  ids.logchan = "559";
  const missingWas = await page.evaluate(() => { const m = status.twitch.missingOptionalScopes; status.twitch.missingOptionalScopes = ["moderator:read:vips"]; settings.modLog = true; openTab("logchan", false); return m; });
  await page.waitForFunction(() => tabs.get("logchan").joined);
  await page.evaluate(() => { const t = tabs.get("logchan"); t.joined = false; return subscribeTab(t); });
  const off = await page.evaluate(() => [...tabs.get("logchan").list.querySelectorAll("li")].filter((l) => /Moderator actions can't be shown/.test(l.textContent)).map((l) => !!l.querySelector('a[href="/auth/login"]')));
  check("a moderator log that couldn't start says so once, with a reconnect link when a permission is missing", JSON.stringify(off) === "[true]", JSON.stringify(off));
  await page.evaluate((m) => { status.twitch.missingOptionalScopes = m; const t = tabs.get("logchan"); t.modLogNoted = false; t.joined = false; return subscribeTab(t); }, missingWas);
  check("...and without one when reconnecting wouldn't help", await page.evaluate(() => { const l = [...tabs.get("logchan").list.querySelectorAll("li")].filter((x) => /Moderator actions can't be shown/.test(x.textContent)).at(-1); return /Twitch didn't turn them on/.test(l.textContent) && !l.querySelector("a"); }));
  subExtra = null;
  await page.evaluate(() => { settings.modLog = false; closeTab(tabs.get("logchan")); });

  // History auto-fill must never spin when its load returns early (history off, load in progress).
  const spun = await page.evaluate(async () => {
    const t = active;
    Object.defineProperty(t.list, "scrollHeight", { get: () => 100, configurable: true });
    t.historyDone = false; t.historyBefore = 123;
    const was = settings.history;
    settings.history = false;
    fillScreen(t);                         // before the fix this re-entered itself without yielding, freezing the page
    await new Promise((r) => setTimeout(r, 50));
    settings.history = was;
    delete t.list.scrollHeight;
    return "responsive";
  });
  check("history auto-fill can't freeze the page when history is off", spun === "responsive");
  check("loadOlder reports whether it loaded", await page.evaluate(async () => { const was = settings.history; settings.history = false; const r = await loadOlder(active); settings.history = was; return r === false; }));

  // Search filtering: another tab's stale filter marks don't linger.
  await page.evaluate(() => { document.getElementById("search-btn").click(); });
  await page.fill("#search", "zzzz-no-match");
  await page.evaluate(() => { filterText = "zzzz-no-match"; applyFilter(); });
  const hiddenA = await page.evaluate(() => active.list.querySelectorAll(".filtered").length);
  await page.click(".tab:nth-child(2) .tab-name");
  await page.click("#search-close");
  await page.click(".tab:first-child .tab-name");
  check("filter marks are cleared when you come back to a tab after clearing the search", hiddenA > 0 && (await page.evaluate(() => active.list.querySelectorAll(".filtered").length)) === 0, String(hiddenA));

  // Emote picker: Enter picks from what was just typed (the grid is debounced).
  await page.evaluate(() => composer.setText(""));
  await page.click("#emote-btn");
  await page.fill("#emote-search", "yappaH");
  await page.press("#emote-search", "Enter");
  check("emote picker: Enter right after typing picks the matching emote", (await page.evaluate(() => composer.getText())).startsWith("yappaHype"), await page.evaluate(() => composer.getText()));
  await page.evaluate(() => { composer.setText(""); closePicker(); });
}

// =============== joining, reconnecting and history when things go wrong (on a page of its own) ===============
{
  const keep = await page.evaluate(() => ({ ...localStorage })), keepSync = syncStore, keepOff = syncMockOff;
  syncMockOff = true;
  const chans = ["c1", "c2", "c3", "c4", "c5"];
  chans.forEach((c, i) => { ids[c] = "900" + (i + 1); });
  const p = await ctx.newPage();
  await p.addInitScript(() => {
    Object.assign(window.__timing, { extWait: 300, extTimeout: 900 });
    if (/slowclock/.test(location.search)) { const real = Date.now; Date.now = () => real() - 120000; }
  });
  const pageErrors = [];
  p.on("pageerror", (e) => pageErrors.push(e.message));
  let holdWelcome = false, pongs = true;
  const ps = [], pIrc = [];
  const welcome = (ws) => ws.send(JSON.stringify({ metadata: { message_type: "session_welcome", message_timestamp: new Date().toISOString() }, payload: { session: { id: ws.sid, keepalive_timeout_seconds: 600 } } }));
  await p.routeWebSocket(/eventsub\.wss\.twitch\.tv/, (ws) => { ps.push(ws); ws.sid = "p" + ps.length; if (!holdWelcome) welcome(ws); });
  await p.routeWebSocket(/irc-ws\.chat\.twitch\.tv/, (ws) => { pIrc.push(ws); ws.onMessage((m) => { if (pongs && String(m).startsWith("PING")) ws.send(":tmi.twitch.tv PONG tmi.twitch.tv :yappa\r\n"); }); });
  const live = (id, user, uid, text, extra = {}, bid = ids.c1) => ps.at(-1).send(chat(bid, id, user, uid, text, extra).replace('"metadata":{', '"metadata":{"message_timestamp":"' + new Date().toISOString() + '",'));
  const event = (type, ev) => ps.at(-1).send(msg("notification", { subscription: { type }, event: { broadcaster_user_id: ids.c1, ...ev } }));
  const line = (id, user, uid, text, ts, tags = "") => "@badges=moderator/1;color=;rm-received-ts=" + (ts + 50) + ";display-name=" + user + ";id=" + id + ";tmi-sent-ts=" + ts + ";user-id=" + uid + tags + " :" + user.toLowerCase() + "!x@x PRIVMSG #c1 :" + text;
  // What the services answer in here; each step sets what it needs.
  const hist = {}, ext = {}, joins = [], given = new Set();
  let answerJoin = null, emoteFail = null;
  override = async (u, route, j) => {
    const chan = u.pathname.split("/").pop();
    if (u.host === "recent-messages.robotty.de" && chans.includes(chan)) {
      const lines = hist[chan] ? hist[chan](u.searchParams) : [];
      await (lines ? j({ messages: lines }) : route.fulfill({ status: 500, body: "" }));
      return true;
    }
    if (/7tv\.io|betterttv\.net/.test(u.host) && emoteFail) {
      const how = emoteFail(u);
      if (how === "hang") return new Promise(() => {}); // never answers
      if (how) { await route.fulfill({ status: how, body: "" }); return true; }
    }
    if (ext[u.pathname]) { await j(ext[u.pathname]); return true; }
    const b = u.pathname === "/api/chat/subscribe" || u.pathname === "/api/chat/unsubscribe" ? route.request().postDataJSON() : {};
    if (u.pathname === "/api/chat/unsubscribe" && b.ids.some((i) => given.has(i))) { b.ids.forEach((i) => given.delete(i)); await j({ ok: true }); return true; }
    if (u.pathname !== "/api/chat/subscribe" || !chans.includes(b.channel)) return false;
    joins.push(b.channel + "@" + b.session_id);
    const id = b.channel + "@" + b.session_id;
    const taken = given.has(id);
    given.add(id); // (from the moment it's asked for, not from the answer)
    const failure = answerJoin && await answerJoin(b);
    if (failure) { given.delete(id); await route.fulfill({ status: 502, json: failure }); return true; }
    if (taken) { await route.fulfill({ status: 502, json: { ok: false, error: "Subscribe to channel.chat.message failed (409): subscription already exists" } }); return true; } // as Twitch does
    await j({ ok: true, broadcaster: { id: ids[b.channel], login: b.channel, name: b.channel.toUpperCase() }, isMod: false, subscriptionIds: [id], automod: false, settings: {}, feeds: {} });
    return true;
  };
  let visit = 0;
  const open = async (list, query = "", extra = {}) => {
    await page.evaluate(([list, extra]) => { localStorage.setItem("tabs", JSON.stringify(list)); localStorage.setItem("lastChannel", list[0]); localStorage.setItem("chanIds", "{}"); localStorage.removeItem("pinnedVideo"); localStorage.setItem("settings", JSON.stringify({ history: true, video: false, ...extra })); }, [list, extra]);
    joins.length = 0; given.clear();
    await p.goto("https://yappa.test/?v=" + ++visit + query + "#" + list[0]);
  };
  const joined = (n = 1) => p.waitForFunction((n) => document.querySelectorAll(".tab.joined").length >= n, n, { timeout: 5000 });
  const text = () => p.evaluate(() => [...active.list.children].map((l) => l.textContent.replace(/ReplySave.*$/, "")).join("\n"));
  const has = (t, ms = 5000) => p.waitForFunction((t) => active && active.list.textContent.includes(t), t, { timeout: ms }).then(() => true, () => false);
  const now = () => Date.now();

  // ---- emote services that are slow, down or send nonsense ----
  hist.c1 = () => [line("e1", "Early", "1", "from history", now() - 60000)];
  ext["/3/cached/frankerfacez/users/twitch/9001"] = [{ id: 1, code: "NoPicture" }, null, { id: 2, images: { "1x": "https://cdn.betterttv.net/x" } }, { id: 3, code: "GoodOne", images: { "1x": "https://cdn.betterttv.net/frankerfacez_emote/3/1" } }];
  emoteFail = (u) => (u.pathname.startsWith("/v3/users/") ? "hang" : u.pathname === "/v3/emote-sets/global" ? 503 : 0);
  await open(chans);
  await joined(5).catch(() => {});
  check("an emote service that never answers doesn't keep other channels from joining", (await p.$$(".tab.joined")).length === 5 && await p.evaluate(() => !active.ext.has("catJAM") && active.emotesLogged === undefined));
  check("...or history and badges from showing", await has("from history", 800) && await p.$eval('li[data-id="e1"]', (l) => !!l.querySelector("img.badge")));
  check("a malformed entry is skipped, the good ones still load", await p.evaluate(() => active.ext.has("GoodOne") && !active.ext.has("NoPicture") && active.ext.has("uwuDance")));
  check("the service that didn't answer is named in the chat", await has("Couldn't load 7TV emotes"));
  emoteFail = null;
  await p.evaluate(() => { retriedAt = 0; onResume(); });
  await p.waitForFunction(() => active.ext.has("catJAM") && extGlobal.has("PETPET"), null, { timeout: 3000 }).catch(() => {});
  check("coming back to the app loads what failed, this channel's and the global emotes", await p.evaluate(() => active.ext.has("catJAM") && active.ext.has("uwuDance") && extGlobal.has("PETPET") && extGlobal.has("OMEGALUL") && active.loadedExtras && !extGlobalFailed));
  emoteFail = (u) => (u.pathname.startsWith("/v3/users/") ? 503 : 0);
  await p.evaluate(() => { active.loadedExtras = true; return loadTabExtras(active); });
  check("a later failure keeps the emotes already loaded", await p.evaluate(() => active.ext.has("catJAM") && active.loadedExtras === false));
  emoteFail = (u) => (u.pathname.includes("/twitch/") ? 404 : 0);
  await p.evaluate(() => { active.loadedExtras = true; return loadTabExtras(active); });
  check("no account with a service (404) isn't a failure", await p.evaluate(() => active.loadedExtras === true));
  emoteFail = null;
  await p.evaluate(() => { active.cheermotes.set("4head", active.cheermotes.get("cheer")); });
  check("a cheer whose name holds a digit is recognised in history", await p.evaluate(() => { const d = document.createElement("div"); appendText(active, d, "4Head100 Cheer1 word5", true); return d.querySelectorAll("img").length === 2 && d.textContent.includes("word5"); }));

  // ---- a gap: live messages during the rejoin, moderation and mentions missed meanwhile ----
  hist.c1 = hist.c2 = () => [];
  await open(["c1", "c2"], "", { hidden: [{ id: "66", name: "Pest" }] });
  await joined(2);
  const before = now();
  live("m1", "Rude", "5", "about to be deleted");
  live("n1", "Other", "7", "in the other tab", {}, ids.c2);
  await has("about to be deleted");
  await sleep(30);
  const lost = now();
  hist.c1 = (q) => (q.get("after") ? [line("m1", "Rude", "5", "about to be deleted", before, ";rm-deleted=1"), line("g1", "Gap", "8", "said while away", lost), line("g2", "Asker", "9", "@testuser are you there", lost + 1)] : []);
  hist.c2 = (q) => (q.get("after") ? [line("n1", "Other", "7", "in the other tab", before), line("n2", "Pest", "66", "ignored words", lost)] : []);
  answerJoin = async (b) => { if (b.channel === "c1") { live("m2", "Quick", "6", "live before the join is answered"); await sleep(80); } };
  const c2unread = await p.evaluate(() => tabs.get("c2").unread);
  await ps.at(-1).close();
  check("a live message during the rejoin doesn't hide what was missed", await has("Caught up on 2 missed messages") && /said while away[^]*live before the join is answered/.test(await text()), await text());
  answerJoin = null;
  check("a message deleted while we were away is marked where it already stands", await p.$eval('li[data-id="m1"]', (l) => l.classList.contains("deleted")));
  check("the gap is settled once fetched", await p.evaluate(() => active.gapFrom === null));
  await p.waitForSelector('li[data-id="n2"]', { state: "attached" });
  check("missed messages from someone you ignore don't count as unread", (await p.evaluate(() => tabs.get("c2").unread)) === c2unread, String(c2unread));
  live("men9", "Later", "10", "@testuser again", { fragments: [{ type: "mention", text: "@testuser", mention: { user_id: "111" } }] });
  await has("@testuser again");
  await p.keyboard.press("Alt+m");
  const mentions = await p.$$eval("#sheet .mention-row .mr-text", (r) => r.map((x) => x.textContent));
  check("mentions missed while disconnected are in the Mentions list, in time order", mentions.join("|") === "@testuser again|@testuser are you there", mentions.join("|"));
  await p.keyboard.press("Escape");

  // ---- a gap longer than one fill ----
  const base = now() - 1300 * 1000;
  hist.c1 = (q) => {
    let all = Array.from({ length: 1000 }, (_, i) => ({ i, ts: base + 1000 + i * 1000 }));
    if (q.get("before")) all = all.filter((m) => m.ts + 50 < Number(q.get("before")));
    return all.slice(-100).map((m) => line("b" + m.i, "Busy", "20", "busy line " + m.i, m.ts));
  };
  await p.evaluate((t) => { active.gapFrom = t; }, base);
  await ps.at(-1).close();
  check("a gap too long to fill says so instead of claiming to have caught up", await has("Caught up on the last 800 missed messages; some before that are missing.", 15000), (await text()).slice(-200));
  const hole = await p.evaluate(() => { const h = active.list.querySelector(".history-hole"), ts = (n) => Number(n.dataset.ts); return h && { next: h.nextElementSibling.dataset.id, sorted: ts(h) <= ts(h.nextElementSibling) && (!h.previousElementSibling || ts(h.previousElementSibling) <= ts(h)) }; });
  check("the hole is marked just above the oldest message loaded, in time order", !!hole && hole.next === "b200" && hole.sorted, JSON.stringify(hole));
  await p.click(".history-hole button");
  await p.waitForSelector('li[data-id="b0"]', { state: "attached", timeout: 10000 }).catch(() => {});
  await sleep(100);
  check("Load more fetches the rest of it", await p.evaluate(() => !!active.list.querySelector('[data-id="b0"]') && active.list.querySelectorAll('[data-id^="b"]').length === 1000));

  // ---- the history service failing ----
  hist.c1 = () => null;
  await open(["c1"]);
  await joined();
  check("history that can't be loaded says so", await has("Couldn't load the chat history."));
  await p.click('.sys:has-text("load the chat history") button');
  await sleep(200);
  check("retrying while it's still down keeps a single line", await p.evaluate(() => active.list.querySelectorAll(".sys.err").length === 1));
  hist.c1 = () => [line("r1", "Back", "1", "history is back", now() - 5000)];
  await p.click('.sys:has-text("load the chat history") button');
  check("Retry loads it and the line goes away", await has("history is back") && await p.evaluate(() => !active.list.querySelector(".sys.err")));
  live("r2", "Someone", "2", "before the drop");
  await has("before the drop");
  hist.c1 = () => null;
  const from = await p.evaluate(() => active.lastTs);
  await ps.at(-1).close();
  check("a gap that can't be fetched says so, and is remembered", await has("Couldn't load all the messages you missed.") && (await p.evaluate(() => active.gapFrom)) === from);
  hist.c1 = () => [line("r2", "Someone", "2", "before the drop", from - 5), line("r3", "Missed", "3", "missed at last", from + 5)];
  await p.click('.sys:has-text("messages you missed") button');
  check("...and Retry fills it", await has("missed at last") && await has("Caught up on 1 missed message.") && await p.evaluate(() => active.gapFrom === null && !active.list.querySelector(".sys.err")));

  // ---- lost before anything was said, then lost again; a shared chat's message missed in two channels ----
  hist.c1 = hist.c2 = () => [];
  await open(["c1", "c2"]);
  await joined(2);
  await ps.at(-1).close();
  await has("Reconnected to #C1");
  await joined(2);
  live("z1", "Someone", "2", "first words");
  live("z2", "Someone", "2", "first words there", {}, ids.c2);
  live("z3-copy", "Friend", "4", "@testuser seen live", { fragments: [{ type: "mention", text: "@testuser", mention: { user_id: "111" } }], source_message_id: "z3", source_broadcaster_user_id: ids.c1 }, ids.c2);
  await has("first words");
  await p.waitForSelector('li[data-id="z3-copy"]', { state: "attached" });
  const quiet = await p.evaluate(() => Math.max(...[...tabs.values()].map((t) => t.lastTs)));
  await sleep(350); // (the missed ones are a millisecond apart)
  hist.c1 = (q) => {
    let all = [line("z1", "Someone", "2", "first words", quiet - 5), line("z3", "Friend", "4", "@testuser seen live", quiet + 1, ";source-id=z3;source-room-id=9001"),
      line("z4", "Friend", "4", "@testuser missed in both", quiet + 2, ";source-id=z4;source-room-id=9001"),
      ...Array.from({ length: 248 }, (_, i) => line("y" + i, "Busy", "20", "missed line " + i, quiet + 3 + i))];
    const at = (l) => Number(/rm-received-ts=(\d+)/.exec(l)[1]);
    if (q.get("after")) all = all.filter((l) => at(l) > Number(q.get("after")));
    if (q.get("before")) all = all.filter((l) => at(l) < Number(q.get("before")));
    return all.slice(-100);
  };
  hist.c2 = (q) => (q.get("after") ? [line("z4-copy", "Friend", "4", "@testuser missed in both", quiet + 2, ";source-id=z4;source-room-id=9001")] : []);
  await ps.at(-1).close();
  check("a connection lost before anything was said doesn't stop later gaps from being filled", await has("Caught up on 250 missed messages.") && await p.evaluate(() => active.gapFrom === null && !active.list.querySelector(".historical")), (await text()).slice(-200));
  await p.waitForSelector('li[data-id="z4-copy"]', { state: "attached", timeout: 3000 }).catch(() => {});
  await p.keyboard.press("Alt+m");
  const once = await p.$$eval("#sheet .mention-row .mr-text", (r) => r.map((x) => x.textContent));
  check("a shared chat's mention is listed once, whether missed in both channels or seen live in one", once.join("|") === "@testuser missed in both|@testuser seen live" && await p.evaluate(() => !!tabs.get("c2").list.querySelector('[data-id="z4-copy"]')), once.join("|"));
  await p.keyboard.press("Escape");
  check("...and a channel's own messages from history aren't marked as from elsewhere", await p.evaluate(() => !active.list.querySelector(".shared-pill")));

  // ---- Twitch moving the session ----
  hist.c1 = () => [];
  await open(["c1", "c2"]);
  await joined(2);
  holdWelcome = true;
  const first = ps.at(-1);
  first.send(msg("session_reconnect", { session: { reconnect_url: "wss://eventsub.wss.twitch.tv/ws?r=2" } }));
  await p.waitForFunction(() => !!migratingSock);
  await sleep(50);
  const moved = ps.at(-1);
  holdWelcome = false;
  await first.close();
  await has("Reconnected to #C1");
  welcome(moved);
  await sleep(150);
  check("the old socket dying first: a late welcome doesn't take over from the reconnect", moved !== first && await p.evaluate(() => [...tabs.values()].every((t) => t.joined) && !document.getElementById("send").disabled) && (await p.evaluate(() => sessionId)) !== moved.sid);
  let release;
  answerJoin = (b) => (b.channel === "c3" ? new Promise((r) => { release = r; }) : null);
  await p.evaluate(() => { openTab("c3"); });
  await sleep(100);
  ps.at(-1).send(msg("session_reconnect", { session: { reconnect_url: "wss://eventsub.wss.twitch.tv/ws?r=3" } }));
  await sleep(150);
  release();
  answerJoin = null;
  await p.waitForFunction(() => tabs.get("c3").joined, null, { timeout: 2000 }).catch(() => {});
  check("a join answered after the session moved still counts", await p.evaluate(() => tabs.get("c3").joined && tabs.get("c3").subIds.length === 1));

  // ---- a socket that never says welcome ----
  await p.evaluate(() => { welcomeMs = 300; resumedAt = 0; });
  holdWelcome = true;
  const count = ps.length;
  await ps.at(-1).close();
  await sleep(100);
  holdWelcome = false;
  await p.waitForFunction(() => [...tabs.values()].every((t) => t.joined), null, { timeout: 6000 }).catch(() => {});
  check("a socket that never gets its welcome is replaced", ps.length >= count + 2 && await p.evaluate(() => active.joined), String(ps.length - count));

  // ---- joins that keep failing ----
  await open(["c1"]);
  await joined();
  await p.evaluate(() => { joinRetryMs = 5; });
  answerJoin = () => ({ ok: false, error: "Network connection lost.", retry: true });
  joins.length = 0;
  await p.evaluate(() => openTab("c4"));
  await p.waitForSelector('.messages:not([hidden]) .sys.err button:has-text("Retry")', { timeout: 5000 });
  check("a dropped connection while joining is retried a few times, then offers Retry, in one line", joins.length === 5 && await p.evaluate(() => active.list.querySelectorAll(".sys.err").length === 1), joins.length + " joins");
  answerJoin = null;
  await p.evaluate(() => { retriedAt = 0; onResume(); });
  await joined(2);
  check("coming back to the app joins it after all, and clears the error", await p.evaluate(() => active.login === "c4" && active.joined && !active.list.querySelector(".sys.err")));
  answerJoin = () => ({ ok: false, error: "No Twitch channel named c5." });
  joins.length = 0;
  await p.evaluate(() => openTab("c5"));
  await has("Couldn't join");
  await p.evaluate(() => { retriedAt = 0; onResume(); });
  await sleep(100);
  check("a wrong channel name isn't tried again when you come back", joins.length === 1);
  answerJoin = null;
  await p.click('.messages:not([hidden]) .sys.err button:has-text("Retry")');
  await p.waitForFunction(() => active.joined, null, { timeout: 2000 }).catch(() => {});
  check("its Retry button does try", await p.evaluate(() => active.joined));

  // ---- closing and reopening a channel while it joins; a reply doesn't follow you ----
  let slow = true;
  answerJoin = async (b) => { if (b.channel === "c3" && slow) { slow = false; await sleep(150); } };
  await p.evaluate(() => { openTab("c3"); });
  await sleep(40);
  await p.evaluate(() => { closeTab(tabs.get("c3")); openTab("c3"); });
  await p.waitForFunction(() => active.joined, null, { timeout: 2000 }).catch(() => {});
  answerJoin = null;
  check("a channel reopened while it was still joining joins, with its own subscription", await p.evaluate(() => active.login === "c3" && active.joined && !active.list.querySelector(".sys.err")), await text());
  await p.evaluate(() => { setReply({ id: "x1", user: "Bob", text: "hi" }); closeTab(active); });
  check("closing a tab drops the reply you were writing there", await p.evaluate(() => replyTo === null && document.getElementById("replying").hidden && !!active));

  // ---- a device clock that runs slow ----
  hist.c1 = () => [line("k1", "Older", "1", "five minutes ago", now() - 300000), line("k2", "Recent", "2", "a minute ago", now() - 60000)];
  await open(["c1"], "&slowclock=1");
  await joined();
  await has("five minutes ago");
  check("a slow device clock doesn't hide the latest history, nor put it below the join line", /five minutes ago[^]*a minute ago[^]*Joined #C1/.test(await text()), await text());

  // ---- the first-time-chatter connection ----
  await p.evaluate(() => { resumedAt = 0; ircPongMs = 200; ircMsgAt = Date.now() - 7 * 60000; });
  const ircBefore = pIrc.length;
  await sleep(900);
  const ircAfter = pIrc.length;
  pongs = false;
  await p.evaluate(() => { ircMsgAt = Date.now() - 7 * 60000; });
  await sleep(900);
  check("a silent IRC connection is asked if it's alive, and replaced only if it doesn't answer", ircAfter === ircBefore && pIrc.length === ircBefore + 1, [ircBefore, ircAfter, pIrc.length].join());
  pongs = true;

  // ---- hidden people's words in notices and reply quotes ----
  hist.c1 = () => [];
  await open(["c1", "c2"], "", { hidden: [{ id: "66", name: "Pest" }], mute: { words: ["slurword"], bots: false, commands: false } });
  await joined(2);
  const notice = (id, uid, user, words, sys = user + " resubscribed", bid = ids.c1) => event("channel.chat.notification", { broadcaster_user_id: bid, message_id: id, chatter_user_id: uid, chatter_user_login: user.toLowerCase(), chatter_user_name: user, color: "", badges: [], system_message: sys, notice_type: sys ? "resub" : "announcement", message: { text: words, fragments: [{ type: "text", text: words }] } });
  notice("s1", "66", "Pest", "rude stuff");
  notice("s2", "67", "Muted", "a slurword here");
  notice("s3", "68", "Nice", "thanks all");
  notice("s4", "66", "Pest", "announced rudeness", "");
  notice("s5", "66", "Pest", "rude elsewhere", "Pest resubscribed", ids.c2);
  live("q1", "Answerer", "70", "no", { reply: { parent_message_id: "z", parent_user_id: "66", parent_user_login: "pest", parent_user_name: "Pest", parent_message_body: "quoted rudeness" } });
  live("q2", "Answerer", "70", "yes", { reply: { parent_message_id: "y", parent_user_id: "68", parent_user_login: "nice", parent_user_name: "Nice", parent_message_body: "quoted kindness" } });
  live("q3", "Answerer", "70", "hm", { reply: { parent_message_id: "w", parent_user_id: "111", parent_user_login: "testuser", parent_user_name: "testuser", parent_message_body: "my own slurword" } });
  await p.waitForSelector('li[data-id="q3"]');
  const seen = () => p.evaluate(() => active.list.innerText);
  let vis = await seen();
  check("an ignored person's and a muted resub message is left out; Twitch's line stays", /Pest resubscribed/.test(vis) && /Muted resubscribed/.test(vis) && !/rude stuff|slurword here/.test(vis) && /thanks all/.test(vis), vis);
  check("a notice that is nothing but their words isn't shown at all", !/announce/.test(vis));
  check("...nor counted as unread", await p.evaluate(() => tabs.get("c2").unread === 0));
  check("a reply doesn't quote them; other quotes, and your own words, stay", /Replying to @Pest/.test(vis) && !/quoted rudeness/.test(vis) && /@Nice: quoted kindness/.test(vis) && /my own slurword/.test(vis), vis);
  const finds = (text) => p.evaluate((t) => { filterText = t; applyFilter(); const ids = [...active.list.querySelectorAll(".msg:not(.filtered)")].map((n) => n.dataset.id).join(); filterText = ""; applyFilter(); return ids; }, text);
  check("search doesn't find their hidden words, only the quotes you can see", (await finds("quoted rudeness")) === "" && (await finds("quoted kindness")) === "q2", JSON.stringify([await finds("quoted rudeness"), await finds("quoted kindness")]));
  await p.evaluate(() => { setHidden({ id: "68", name: "Nice" }, true); setHidden({ id: "66", name: "Pest" }, false); });
  vis = await seen();
  check("ignoring or unignoring someone later applies there too; a muted one stays hidden", !/thanks all|quoted kindness/.test(vis) && /rude stuff/.test(vis) && /announced rudeness/.test(vis) && /quoted rudeness/.test(vis) && !/slurword here/.test(vis), vis);
  await p.evaluate(() => setHidden({ id: "68", name: "Nice" }, false));
  event("channel.chat.message_delete", { message_id: "s3" });
  event("channel.chat.clear_user_messages", { target_user_id: "66", target_user_name: "Pest" });
  await has("Pest was timed out");
  check("a deleted or banned person's words in a notice are marked like a message", await p.evaluate(() => { const f = (id) => (active.list.querySelector('.user-text[data-id="' + id + '"] .flag.deleted') || {}).textContent; return f("s3") === "Deleted by a moderator" && /timed out or banned/.test(f("s1")) && !f("s2"); }));
  event("channel.chat.clear", {});
  await has("Chat was cleared");
  check("clearing chat marks them too, but not Twitch's own notices", await p.evaluate(() => !!active.list.querySelector('.user-text[data-id="s2"] .flag.deleted') && !active.list.querySelector(".notice.deleted")));

  // ---- who spoke last comes first ----
  live("w0", "Samwise", "300", "first");
  for (let i = 0; i < 9; i++) live("w" + (i + 1), "Sa" + i, String(301 + i), "hi");
  await p.waitForSelector('li[data-id="w9"]');
  await sleep(5);
  live("w10", "Samwise", "300", "me again");
  await p.waitForSelector('li[data-id="w10"]');
  const sugg = await p.evaluate(() => { noteChatter(active, { chatter_user_login: "saold", chatter_user_name: "SaOld", ts: Date.now() - 3600e3 }); return computeSuggestions("@sa").map((x) => x.user); });
  check("@ suggests whoever spoke last first; people from older history don't push in", sugg[0] === "Samwise" && !sugg.includes("SaOld") && sugg.length === 8, sugg.join());

  // ---- one message in two channels sharing a chat ----
  await p.evaluate(() => { window.__pings = 0; ping = () => { window.__pings++; }; settings.sound = true; status.cycle = { enabled: true, changes: 0 }; });
  const bumps = log.bumps;
  const at = [{ type: "mention", text: "@testuser", mention: { user_id: "111" } }];
  live("sh1", "Friend", "400", "@testuser hey", { fragments: at });
  live("sh1-copy", "Friend", "400", "@testuser hey", { fragments: at, source_message_id: "sh1", source_broadcaster_user_id: ids.c1 }, ids.c2);
  live("sh2-copy", "Friend", "400", "@testuser copy first", { fragments: at, source_message_id: "sh2", source_broadcaster_user_id: ids.c1 }, ids.c2);
  live("sh3-copy", "Friend", "400", "@testuser from elsewhere", { fragments: at, source_message_id: "sh3", source_broadcaster_user_id: "12345" }, ids.c2);
  live("sh3-copy2", "Friend", "400", "@testuser from elsewhere", { fragments: at, source_message_id: "sh3", source_broadcaster_user_id: "12345" }, ids.c2);
  await p.waitForSelector('li[data-id="sh3-copy2"]', { state: "attached" });
  check("a mention you're looking at doesn't alert again from another channel's copy; one from elsewhere does, once", (await p.evaluate(() => window.__pings)) === 1, String(await p.evaluate(() => window.__pings)));
  await p.keyboard.press("Alt+m");
  check("...and is listed once under Mentions", (await p.$$eval("#sheet .mention-row", (r) => r.filter((x) => x.textContent.includes("@testuser hey")).length)) === 1);
  await p.keyboard.press("Escape");
  await p.evaluate(() => { sentIds.add("mine1"); });
  live("mine1", "TestUser", "111", "my message");
  live("mine1-copy", "TestUser", "111", "my message", { source_message_id: "mine1", source_broadcaster_user_id: ids.c1 }, ids.c2);
  await p.waitForSelector('li[data-id="mine1-copy"]', { state: "attached" });
  await sleep(300);
  check("your own message coming back in the other channel doesn't change the color again", log.bumps === bumps, String(log.bumps - bumps));
  await p.evaluate(() => { settings.sound = false; status.cycle.enabled = false; });

  // ---- raids: only follow when nothing is lost, and say what happened ----
  const raidTo = (to) => event("channel.raid", { from_broadcaster_user_id: ids.c1, from_broadcaster_user_name: "C1", to_broadcaster_user_login: to, to_broadcaster_user_name: to, viewers: 5 });
  const note = () => p.evaluate(() => { const n = tabs.get("c1").list.querySelectorAll(".notice.raid"); return n[n.length - 1].querySelector(".raid-actions").textContent; });
  await p.evaluate(() => composer.setText("half a sentence"));
  raidTo("c2");
  await has("Not following");
  check("a raid isn't followed while you have an unsent message", (await note()) === "Go to #c2Not following: you have an unsent message." && (await p.evaluate(() => active.login + composer.getText())) === "c1half a sentence", await note());
  await p.evaluate(() => { composer.setText(""); raidTickMs = 400; });
  raidTo("c2");
  await has("Following in");
  await p.click('.notice.raid:last-of-type button:has-text("Go to")');
  await p.waitForFunction(() => active.login === "c2");
  check("going there yourself ends the countdown and its Stay button", (await note()) === "Go to #c2", await note());
  await p.evaluate(() => { activate(tabs.get("c1")); raidTickMs = 20; for (let i = 0; tabs.size < 20; i++) tabs.set("full" + i, { login: "full" + i }); }); // (bare stand-ins: only the count matters)
  raidTo("c5");
  await has("Couldn't follow");
  check("a raid that can't be followed at the tab limit says why", /Couldn't follow: 20 tabs are open/.test(await note()) && (await p.evaluate(() => active.login)) === "c1", await note());
  await p.evaluate(() => { setError(""); for (const k of [...tabs.keys()]) if (k.startsWith("full")) tabs.delete(k); });

  // ---- lists stop growing ----
  await p.evaluate(() => { window.__fill = (tab, n, tag) => { for (let i = 0; i < n; i++) handleEvent("channel.chat.message", { broadcaster_user_id: tab.broadcaster.id, message_id: tag + i, chatter_user_id: "1", chatter_user_name: "F", chatter_user_login: "f", badges: [], message: { text: "x", fragments: [{ type: "text", text: "row " + tag + i }] } }, Date.now()); }; });
  const grown = await p.evaluate(async () => {
    const t = active, out = {};
    __fill(t, 300, "a");
    maxRows = 400;
    t.list.scrollTop -= 1500;
    await new Promise((r) => setTimeout(r, 60));
    const top = t.list.getBoundingClientRect().top;
    const reading = [...t.list.children].find((n) => n.getBoundingClientRect().bottom > top);
    const y = reading.getBoundingClientRect().top;
    __fill(t, 200, "b");
    out.rows = t.list.childElementCount;
    out.still = reading.isConnected && Math.abs(reading.getBoundingClientRect().top - y) < 2 && !!t.list.querySelector('[data-id="b199"]');
    out.older = await loadOlder(Object.assign(t, { historyDone: false, historyBefore: 5 }));
    __fill(t, 600, "c");
    out.end = t.list.childElementCount;
    out.follows = atBottom(t) && t.list.textContent.includes("Chat went back to the newest messages");
    return out;
  });
  check("scrolled up, the list stops growing without moving or dropping what you're reading", grown.rows <= 400 && grown.still, JSON.stringify(grown));
  check("far too far behind, it returns to the newest messages and says so", grown.end <= 1000 && grown.follows, JSON.stringify(grown));
  const older = await p.evaluate(async () => { const t = active; maxRows = 100; t.historyDone = false; t.historyBefore = 5; const r = await loadOlder(t); return r; });
  check("a full list doesn't load older history on top (it would be dropped again)", older === false);
  const searching = await p.evaluate(() => {
    const bg = tabs.get("c2");
    maxRows = 1500;
    filterText = "row d1"; applyFilter();
    __fill(bg, 1200, "d");
    __fill(active, 1700, "e");
    const r = [bg.list.childElementCount, active.list.childElementCount];
    filterText = ""; applyFilter();
    return r;
  });
  check("a search pauses trimming in its own channel only, and not without end", searching[0] === 1000 && searching[1] > 1000 && searching[1] <= 1500, searching.join());

  check("no errors on that page", pageErrors.length === 0, pageErrors.join(" | "));
  await p.close();
  override = null;
  syncStore = keepSync; syncMockOff = keepOff;
  await page.evaluate((k) => { localStorage.clear(); for (const [a, b] of Object.entries(k)) localStorage.setItem(a, b); }, keep);
}

// =============== channel points redemptions that show up in chat ===============
{
  await page.click(".tab:first-child .tab-name");
  cur().send(chat("999", "pts1", "Pointer", "801", "look at me", { message_type: "channel_points_highlighted" }));
  cur().send(chat("999", "pts2", "Pointer", "801", "talking in sub-only mode", { message_type: "channel_points_sub_only" }));
  cur().send(chat("999", "pts3", "Pointer", "801", "my reward answer", { message_type: "text", channel_points_custom_reward_id: "abc-123" }));
  cur().send(chat("999", "pts4", "Pointer", "801", "just chatting", { message_type: "text", channel_points_custom_reward_id: null }));
  cur().send(chat("999", "pts5", "Pointer", "801", "hey @testuser highlighted too", { message_type: "channel_points_highlighted",
    fragments: [{ type: "text", text: "hey " }, { type: "mention", text: "@testuser", mention: { user_id: "111", user_login: "testuser", user_name: "testuser" } }, { type: "text", text: " highlighted too" }] }));
  await page.waitForSelector('li[data-id="pts5"]');
  const labels = await page.evaluate(() => Object.fromEntries(["pts1", "pts2", "pts3", "pts4"].map((id) => { const li = document.querySelector('li[data-id="' + id + '"]'); const f = li.querySelector(".flag.points"); return [id, f ? f.textContent : null]; })));
  check("highlighted message is marked", labels.pts1 === "Highlighted message · channel points", JSON.stringify(labels));
  check("sub-only-mode message is marked", labels.pts2 === "Sub-only mode message · channel points");
  check("a message carrying a reward id is marked", labels.pts3 === "Redeemed a channel points reward");
  check("ordinary messages (even with a null reward id) are not marked", labels.pts4 === null && await page.$eval('li[data-id="pts4"]', (l) => !l.classList.contains("points")));
  check("the message itself is intact under the marker", await page.$eval('li[data-id="pts1"] .body', (b) => b.textContent === "look at me"));
  const colors = await page.evaluate(() => { const bg = (id) => getComputedStyle(document.querySelector('li[data-id="' + id + '"]')).backgroundColor; return { pts1: bg("pts1"), pts4: bg("pts4"), pts5: bg("pts5"), mention: getComputedStyle(document.documentElement).getPropertyValue("--mention").trim() }; });
  check("marked messages get their own background; a mention in one still shows as a mention", colors.pts1 !== colors.pts4 && colors.pts5 === "rgb(92, 22, 24)", JSON.stringify(colors));
  await page.evaluate(() => document.querySelector('li[data-id="pts1"]').scrollIntoView());
  await page.screenshot({ path: dir + "/t28-points.png" });
  await shot("channel-points");
  // Loaded history uses IRC tags for the same things.
  const hist = await page.evaluate(() => {
    const line = (tags) => ircToEvent("@" + tags + ";tmi-sent-ts=1;user-id=9;display-name=X :x!x@x PRIVMSG #c :hi");
    return [line("id=h1;msg-id=highlighted-message"), line("id=h2;msg-id=skip-subs-mode-message"), line("id=h3;custom-reward-id=abc"), line("id=h4")].map((e) => [e.message_type, e.channel_points_custom_reward_id]);
  });
  check("history lines map IRC tags to the same markers", JSON.stringify(hist) === '[["channel_points_highlighted",null],["channel_points_sub_only",null],["text","abc"],["text",null]]', JSON.stringify(hist));
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  check("light theme has its own colors for the marker", await page.evaluate(() => { const c = getComputedStyle(document.querySelector('li[data-id="pts1"]')).backgroundColor; document.documentElement.dataset.theme = "dark"; return c === "rgb(237, 227, 255)"; }));
}

// =============== GIFs from Tier 2+ subscribers ===============
{
  await page.click(".tab:first-child .tab-name");
  const gifUrl = "https://media4.giphy.com/media/joSNxeswxuc74Juo8X/giphy.gif?cid=abc123&ep=v1_gifs_search&rid=giphy.gif&ct=g";
  const placeholder = "[Y A Y Yes GIF by Djemilah Birnie]";
  cur().send(chat("999", "gif1", "Gifster", "901", "hey " + placeholder, { fragments: [
    { type: "text", text: "hey " }, { type: "gif", text: placeholder, gif: { id: "joSNxeswxuc74Juo8X", url: gifUrl } }] }));
  await page.waitForSelector('li[data-id="gif1"] img.chat-gif.loaded');
  const g = await page.$eval('li[data-id="gif1"]', (li) => { const i = li.querySelector("img.chat-gif"); const r = i.getBoundingClientRect(); return { src: i.getAttribute("src"), alt: i.alt, inBody: !!i.closest(".body"), text: li.querySelector(".body").textContent, h: Math.round(r.height), w: Math.round(r.width), rp: i.referrerPolicy }; });
  check("a GIF fragment becomes an image, with the URL exactly as Twitch sent it", g.src === gifUrl && g.inBody, JSON.stringify(g));
  check("its placeholder text is the alt text, and the text before it is kept", g.alt === placeholder && g.text.trim() === "hey");
  check("sized sensibly (capped at 160px tall, 320px wide)", g.h > 0 && g.h <= 160 && g.w <= 320, JSON.stringify(g));
  check("GIF requests don't send a referrer", g.rp === "no-referrer" && log.gifs.every((x) => x.referer === null), JSON.stringify(log.gifs));
  await page.evaluate(() => document.querySelector('li[data-id="gif1"]').scrollIntoView());
  await page.screenshot({ path: dir + "/t29-gif.png" });
  await shot("gifs");
  // Anything that isn't https is shown as text and never loaded.
  const before = log.gifs.length;
  cur().send(chat("999", "gif2", "Gifster", "901", "bad", { fragments: [{ type: "gif", text: "[evil GIF]", gif: { id: "x", url: "http://tracker.example/pixel.gif" } }, { type: "gif", text: "[js GIF]", gif: { id: "y", url: "javascript:alert(1)" } }] }));
  await page.waitForSelector('li[data-id="gif2"]');
  check("non-https GIF URLs are never loaded (text only)", await page.$eval('li[data-id="gif2"]', (li) => !li.querySelector("img") && !li.querySelector("a") && li.querySelector(".body").textContent === "[evil GIF][js GIF]") && log.gifs.length === before);
  // The Settings toggle: off = a link instead of an image.
  check("Settings has the GIF toggle, on by default", await page.evaluate(() => { openSettings(); const row = [...document.querySelectorAll("#sheet-body .row")].find((r) => r.textContent.includes("Show GIFs")); const on = row && row.querySelector("input").checked; closeSheet(); return !!row && on; }));
  await page.evaluate(() => { settings.gifs = false; });
  cur().send(chat("999", "gif3", "Gifster", "901", placeholder, { fragments: [{ type: "gif", text: placeholder, gif: { id: "j", url: gifUrl } }] }));
  await page.waitForSelector('li[data-id="gif3"]');
  check("with GIFs off: a link with the placeholder text, no image", await page.$eval('li[data-id="gif3"]', (li, url) => { const a = li.querySelector(".body a.link"); return !li.querySelector("img.chat-gif") && !!a && a.href === url && a.textContent === "[Y A Y Yes GIF by Djemilah Birnie]" && a.target === "_blank" && a.rel.includes("noopener"); }, gifUrl));
  await page.evaluate(() => { settings.gifs = true; });

  // History: the IRC `gifs` tag, positioned like emotes.
  const irc = (tags, text) => page.evaluate(([tags, text]) => ircToEvent("@" + tags + ";tmi-sent-ts=1;user-id=9;display-name=X :x!x@x PRIVMSG #c :" + text).message.fragments, [tags, text]);
  let f = await irc("id=a;gifs=0-33|joSNxeswxuc74Juo8X|" + gifUrl, placeholder);
  check("history: a gifs tag becomes a gif fragment over the placeholder", JSON.stringify(f) === JSON.stringify([{ type: "gif", text: placeholder, gif: { id: "joSNxeswxuc74Juo8X", url: gifUrl } }]), JSON.stringify(f));
  f = await irc("id=b;emotes=25:0-4;gifs=6-12|g1|https://media.giphy.com/media/g1/giphy.gif", "Kappa [A GIF] done");
  check("history: text, an emote and a gif in one message", JSON.stringify(f.map((x) => x.type + ":" + x.text)) === '["emote:Kappa","text: ","gif:[A GIF]","text: done"]', JSON.stringify(f.map((x) => x.type + ":" + x.text)));
  f = await irc("id=c;gifs=0-4|g1|https://media.giphy.com/a.gif?x=1,2&y=3,5-6|g2|https://media.giphy.com/b.gif", "[One] [Two]");
  check("history: a comma inside a URL doesn't split the entry", JSON.stringify(f.filter((x) => x.type === "gif").map((x) => x.gif.url)) === '["https://media.giphy.com/a.gif?x=1,2&y=3","https://media.giphy.com/b.gif"]', JSON.stringify(f.filter((x) => x.type === "gif").map((x) => x.gif.url)));
  f = await irc("id=d;gifs=0-4|g1|https://media.giphy.com/a.gif?x=1\\:2", "[One]");
  check("history: IRC tag escapes in the URL are undone (\\: is ;)", f[0].gif.url === "https://media.giphy.com/a.gif?x=1;2", f[0].gif.url);
  f = await irc("id=e", "plain text");
  check("history: messages without the tag are unchanged", f.length === 1 && f[0].type === "text");
  // ...and a loaded history message actually renders the image.
  await page.evaluate(([url]) => { const ev = ircToEvent("@id=hist-gif;gifs=0-9|g9|" + url + ";tmi-sent-ts=" + (Date.now() - 5000) + ";user-id=9;display-name=Old :old!old@x PRIVMSG #yappa :[Old GIF!]"); renderMessage(active, ev, { merge: true, historical: true }); }, [gifUrl]);
  check("a history GIF message renders the image", await page.$eval('li[data-id="hist-gif"]', (li) => !!li.querySelector("img.chat-gif")));
}

// =============== Gigantify an Emote (Bits Power-up) ===============
{
  await page.click(".tab:first-child .tab-name");
  const emote = (id, name) => ({ type: "emote", text: name, emote: { id } });
  const text = (t) => ({ type: "text", text: t });
  cur().send(chat("999", "giga1", "Spender", "951", "hi Kappa and PogChamp", { message_type: "power_ups_gigantified_emote", fragments: [text("hi "), emote("25", "Kappa"), text(" and "), emote("88", "PogChamp")] }));
  cur().send(chat("999", "giga2", "Spender", "951", "Kappa PogChamp", { message_type: "text", fragments: [emote("25", "Kappa"), text(" "), emote("88", "PogChamp")] }));
  cur().send(chat("999", "giga3", "Spender", "951", "no emote here", { message_type: "power_ups_gigantified_emote" }));
  await page.waitForSelector('li[data-id="giga3"]');
  await settle(300);
  const look = (id) => page.$$eval('li[data-id="' + id + '"] .body img', (imgs) => imgs.map((i) => ({ alt: i.alt, giant: i.classList.contains("giant"), h: Math.round(i.getBoundingClientRect().height), scale: i.src.split("/").pop() })));
  const g1 = await look("giga1");
  check("gigantified message: only the LAST emote is enlarged (bigger image, larger height)", JSON.stringify(g1.map((x) => [x.alt, x.giant, x.scale])) === '[["Kappa",false,"2.0"],["PogChamp",true,"4.0"]]' && g1[0].h <= 40 && g1[1].h >= 90, JSON.stringify(g1));
  const g2 = await look("giga2");
  check("an ordinary message with the same emotes is unchanged", g2.every((x) => !x.giant && x.scale === "2.0" && x.h <= 40), JSON.stringify(g2));
  check("a gigantified message without any emote doesn't break", await page.$eval('li[data-id="giga3"] .body', (b) => b.textContent === "no emote here") && (await look("giga3")).length === 0);
  await page.evaluate(() => document.querySelector('li[data-id="giga1"]').scrollIntoView());
  await page.screenshot({ path: dir + "/t31-gigantified.png" });
  await shot("giant-emotes");
  // History: the raw IRC line carries msg-id=gigantified-emote-message (shape taken from real chat).
  const hist = await page.evaluate(() => {
    const ev = ircToEvent("@badge-info=;badges=;color=#FF7F50;display-name=Spender;emotes=25:0-4;id=giga-hist;msg-id=gigantified-emote-message;tmi-sent-ts=" + (Date.now() - 9000) + ";user-id=951 :spender!spender@spender.tmi.twitch.tv PRIVMSG #yappa :Kappa");
    renderMessage(active, ev, { merge: true, historical: true });
    const img = document.querySelector('li[data-id="giga-hist"] .body img');
    return { type: ev.message_type, giant: !!img && img.classList.contains("giant"), src: img && img.src };
  });
  check("history: msg-id=gigantified-emote-message gives a giant emote too", hist.type === "power_ups_gigantified_emote" && hist.giant && hist.src.endsWith("/25/default/dark/4.0"), JSON.stringify(hist));
  check("history: other messages keep type 'text'", await page.evaluate(() => ircToEvent("@id=z;tmi-sent-ts=1;user-id=9;display-name=X :x!x@x PRIVMSG #c :hi").message_type === "text"));
}

// =============== clips and VODs: browsing and creating clips ===============
{
  // The window.
  await page.evaluate(() => { clipPollMs = 100; tabs.get("yappa").stream = null; });
  await page.click(".tab:first-child .tab-name");
  check("the Clips & VODs button is in the info bar", await page.$eval("#clips-btn", (b) => !b.hidden && b.getAttribute("aria-label") === "Clips and VODs"));
  const before = (log.browse || []).length;
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-modal:not([hidden]) .bcard");
  check("opens on the channel's most-viewed clips (all time)", (await page.textContent("#browse-title")) === "Clips & VODs: Yappa" && log.browse[before] === "/api/channel/clips?broadcaster_id=999&period=all", log.browse[before]);
  const cards = await page.$$eval("#browse-body .bcard", (cs) => cs.map((c) => ({ t: c.querySelector(".bt").textContent, s: c.querySelector(".bs").textContent, d: c.querySelector(".dur").textContent, img: c.querySelector("img").getAttribute("src") })));
  check("cards show thumbnail, length, title, views, age, category and clipper", cards.length === 3 && cards[0].d === "0:27" && cards[0].s === "12.3k views · 2d ago · Just Chatting · by ClipperT1".replace("T1", "1") && cards[0].img === "https://img.test/clip-TopClip1.jpg", JSON.stringify(cards[0]));
  await page.screenshot({ path: dir + "/t32-browse.png" });
  await shot("browse-clips");
  await page.click('#browse-body .browse-more');
  await page.waitForFunction(() => document.querySelectorAll("#browse-body .bcard").length === 5);
  check("Load more fetches the next page by cursor, then the button goes away", log.browse.at(-1) === "/api/channel/clips?broadcaster_id=999&period=all&after=c1" && !(await page.$("#browse-body .browse-more")));
  await page.selectOption("#browse-body .browse-filter select", "week");
  await page.waitForFunction(() => document.querySelectorAll("#browse-body .bcard").length === 1);
  check("changing the period reloads from the start", log.browse.at(-1) === "/api/channel/clips?broadcaster_id=999&period=week" && (await page.textContent("#browse-body .bt")) === "This week's best");

  // VODs.
  await page.click('#browse-body .browse-tabs button:has-text("Past broadcasts")');
  await page.waitForFunction(() => document.querySelector("#browse-body .bt") && document.querySelector("#browse-body .bt").textContent === "Friday night stream");
  const vod = await page.$$eval("#browse-body .bcard", (cs) => cs.map((c) => [c.querySelector(".dur").textContent, c.querySelector(".bs").textContent]));
  check("past broadcasts: type=archive newest first, hour-long durations as h:mm:ss", log.browse.at(-1) === "/api/channel/videos?user_id=999&type=archive&sort=time" && JSON.stringify(vod) === '[["3:25:10","4.2k views · 3d ago"],["1:35","120 views · 3d ago"]]', JSON.stringify(vod));
  await page.selectOption("#browse-body .browse-filter select", "views");
  await page.waitForFunction(() => document.querySelector("#browse-body .bt") && document.querySelector("#browse-body .bt").textContent === "Most viewed stream");
  check("sorting by views reloads", log.browse.at(-1) === "/api/channel/videos?user_id=999&type=archive&sort=views");
  await page.click('#browse-body .browse-tabs button:has-text("Highlights")');
  await page.waitForFunction(() => document.querySelector("#browse-body .bt") && document.querySelector("#browse-body .bt").textContent === "Best moments");
  await page.click('#browse-body .browse-tabs button:has-text("Uploads")');
  await page.waitForFunction(() => document.querySelector("#browse-body .browse-note") && document.querySelector("#browse-body .browse-note").textContent === "Nothing here yet.");
  check("an empty tab says so", true);
  // Playing.
  await page.click('#browse-body .browse-tabs button:has-text("Past broadcasts")');
  await page.waitForSelector("#browse-body .bcard");
  await page.click("#browse-body .bcard");
  await page.waitForSelector("#browse-body iframe.browse-player");
  const vp = await page.evaluate(() => ({ src: document.querySelector(".browse-player").src, link: document.querySelector("#browse-body a.btn.small").href, title: document.querySelector("#browse-body .ptitle").textContent }));
  check("a VOD plays in Twitch's own embed (with parent=), and can be opened on Twitch", vp.src === "https://player.twitch.tv/?video=v2002&parent=yappa.test&autoplay=true" && vp.link === "https://www.twitch.tv/videos/2002", JSON.stringify(vp));
  await page.screenshot({ path: dir + "/t33-browse-player.png" });
  await shot("clip-player");
  await page.click('#browse-body button:has-text("Back")');
  await page.waitForSelector("#browse-body .bcard");
  check("Back returns to the list (same tab, no player)", !(await page.$("#browse-body iframe")) && (await page.$$("#browse-body .bcard")).length === 1);
  await page.click('#browse-body .browse-tabs button:has-text("Clips")');
  await page.waitForFunction(() => document.querySelector("#browse-body .bt") && document.querySelector("#browse-body .bt").textContent === "This week's best");
  await page.click("#browse-body .bcard");
  await page.waitForSelector("#browse-body iframe.browse-player");
  check("a clip plays in the clip embed", (await page.getAttribute(".browse-player", "src")) === "https://clips.twitch.tv/embed?clip=WeekOne&parent=yappa.test&autoplay=true");
  await page.evaluate(() => composer.setText(""));
  await page.click('#browse-body button:has-text("Put link in chat box")');
  check("'Put link in chat box' closes the window and drops the clip's link in the message box", await page.$eval("#browse-modal", (m) => m.hidden) && (await page.evaluate(() => composer.getText())).startsWith("https://clips.twitch.tv/WeekOne"));
  await page.evaluate(() => composer.setText(""));
  check("closing removed the embed", (await page.$$("#browse-body iframe")).length === 0);

  // A player that's on stays on while the rest of the window is redrawn.
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .bcard");
  const [morePage, sendMore] = gate();
  browseGate = morePage;
  await page.click("#browse-body .browse-more");
  await page.click("#browse-body .bcard");
  await page.evaluate(() => { window.__frame = document.querySelector(".browse-player"); });
  const embeds = log.clipEmbeds.length;
  browseGate = null; sendMore();
  await page.waitForFunction(() => browse.items.length === 5);
  await page.evaluate(() => renderBrowse());
  await settle(200);
  check("a clip being watched isn't restarted when more clips load", await page.evaluate(() => __frame.isConnected && document.querySelector(".browse-player") === __frame) && log.clipEmbeds.length <= embeds + 1, String(log.clipEmbeds.length - embeds));
  await page.click('#browse-body button:has-text("Back")');
  check("...and they're in the list afterwards", (await page.$$("#browse-body .bcard")).length === 5);
  await page.keyboard.press("Escape");
  // Keyboard: Load more carries on at the first new clip, and a tab keeps the focus.
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .browse-more");
  await page.focus("#browse-body .browse-more");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll("#browse-body .bcard").length === 5);
  check("after Load more the focus is on the first new clip", await page.evaluate(() => document.activeElement === document.querySelectorAll("#browse-body .bcard")[3]));
  await page.focus('#browse-body .browse-tabs button:has-text("Uploads")');
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.getElementById("browse-body").textContent.includes("Nothing here yet."));
  check("switching tabs keeps the focus on the tab", await page.evaluate(() => document.activeElement.textContent === "Uploads" && document.activeElement.classList.contains("on")));
  await page.keyboard.press("Escape");

  // Failures can be retried.
  browseFails = true;
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .browse-note button");
  check("a failed load says so, with Try again", (await page.textContent("#browse-body .browse-note")).includes("Couldn't reach Twitch."));
  browseFails = false;
  await page.click("#browse-body .browse-note button");
  await page.waitForSelector("#browse-body .bcard");
  check("Try again works", (await page.$$("#browse-body .bcard")).length === 3);
  discoverRestart = true;
  await page.click("#browse-body .browse-more");
  await page.waitForSelector("#browse-body .browse-note button");
  await page.click("#browse-body .browse-note button");
  await page.waitForSelector("#browse-body .browse-more");
  discoverRestart = false;
  check("after a refused page cursor, Try again starts the list over", !/after=/.test(log.browse.at(-1)) && (await page.$$("#browse-body .bcard")).length === 3, log.browse.at(-1));
  await page.keyboard.press("Escape");
  check("Escape closes the window", await page.$eval("#browse-modal", (m) => m.hidden));

  // Creating clips.
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .clipper");
  check("offline: clipping says it needs a live stream, no buttons", (await page.textContent("#browse-body .clipper")).includes("while #Yappa is live") && !(await page.$("#browse-body .clipper button")));
  await page.keyboard.press("Escape");
  noClipsScope = true;
  await page.evaluate(() => { tabs.get("yappa").stream = { user_id: "999", title: "t", game_name: "g", viewer_count: 9, started_at: new Date().toISOString() }; return refreshStatus(); });
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .clipper");
  check("live but without the permission: a Reconnect link, no buttons", (await page.$eval("#browse-body .clipper a", (a) => a.getAttribute("href"))) === "/auth/login" && !(await page.$("#browse-body .clipper button")));
  await page.keyboard.press("Escape");
  noClipsScope = false;
  await page.evaluate(() => refreshStatus());
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .clipper button");
  const lens = await page.$$eval("#browse-body .clipper button", (bs) => bs.map((b) => b.textContent));
  check("live with the permission: a title box and 15 / 30 / 60 second buttons", JSON.stringify(lens) === '["Clip last 15s","Clip last 30s","Clip last 60s"]' && !!(await page.$("#clip-title")), JSON.stringify(lens));
  await page.screenshot({ path: dir + "/t34-clipper.png" });
  await shot("create-clip");
  // Typing a title while the list is still loading.
  await page.keyboard.press("Escape");
  const [firstPage, sendFirst] = gate();
  browseGate = firstPage;
  await page.click("#clips-btn");
  await page.click("#clip-title");
  await page.keyboard.type("my ti");
  browseGate = null; sendFirst();
  await page.waitForSelector("#browse-body .bcard");
  await page.keyboard.type("tle");
  check("typing a clip title isn't interrupted by the list arriving", (await page.inputValue("#clip-title")) === "my title" && await page.evaluate(() => document.activeElement === document.getElementById("clip-title")), await page.inputValue("#clip-title"));
  await page.fill("#clip-title", "great play");
  await page.evaluate(() => composer.setText(""));
  const sentBeforeClip = log.sent.length;
  check("the 'post the link in chat' box is on by default", await page.$eval("#clip-post", (c) => c.checked));
  const [firstClip, sendClip] = gate();
  clipGate = firstClip; // (so "Creating" is up long enough to be seen)
  const creating = page.waitForRequest("**/api/clips/create");
  await page.click('#browse-body .clipper button:has-text("30s")');
  await page.waitForSelector('#browse-body .clipper .state:has-text("Creating")');
  await creating;
  await settle(100);
  check("tapping a length creates the clip with that title (buttons disabled meanwhile)", JSON.stringify(log.clipCreates.at(-1)) === '{"broadcaster_id":"999","duration":30,"title":"great play"}' && await page.$eval('#browse-body .clipper button', (b) => b.disabled));
  clipGate = null; sendClip();
  await page.waitForSelector("#browse-body .clipper .state.ok", { timeout: 10000 });
  check("it waits for Twitch to publish it (first lookup came back empty), then posts the link in chat as you",
    log.clips.filter((x) => x === "NewClip1").length >= 2 && (await page.textContent("#browse-body .clipper .state")) === "Clip created, and its link is posted in chat." &&
    log.sent.length === sentBeforeClip + 1 && log.sent.at(-1) === "https://clips.twitch.tv/NewClip1", JSON.stringify(log.sent.slice(sentBeforeClip)));
  check("the posted message is tracked as sent from here (so color cycling doesn't count it twice)", await page.evaluate(() => [...sentIds].some((id) => id.startsWith("sent-"))));
  check("the new clip is first in the list, highlighted", await page.$eval("#browse-body .brow", (r) => r.classList.contains("fresh") && r.querySelector(".bt").textContent.length > 0));
  const note = await page.evaluate(() => { const li = [...active.list.querySelectorAll("li.clip-made")].at(-1); return li && { head: li.querySelector(".sysmsg").textContent, card: !!li.querySelector("a.clip-card"), edit: (li.querySelector("a.btn") || {}).href, buttons: [...li.querySelectorAll("button")].map((b) => b.textContent) }; });
  check("chat also gets a 'Clip created and posted' notice with the Edit link and share buttons (the card is on the posted message)", note && !note.card && note.head === "Clip created and posted in chat" && note.edit === "https://clips.twitch.tv/NewClip1/edit" && note.buttons[0] === "Put link in chat box", JSON.stringify(note));
  const lookups = log.clips.length;
  cur().send(chat("999", "clipback", "TestUser", "111", "https://clips.twitch.tv/NewClip1"));
  check("the posted link gets its card without looking the clip up again", await happens(() => document.querySelector('li[data-id="clipback"] a.clip-card')) && log.clips.length === lookups, String(log.clips.length - lookups));
  // Closed and reopened while Twitch is still at it: the progress is there, for this channel or another.
  await page.keyboard.press("Escape");
  const [created, finishClip] = gate();
  clipGate = created;
  await page.evaluate(() => { settings.postClips = false; });
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .clipper button");
  await page.click('#browse-body .clipper button:has-text("15s")');
  await page.keyboard.press("Escape");
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .clipper button");
  const clipperNow = () => page.evaluate(() => ({ off: [...document.querySelectorAll("#browse-body .clipper .lens button")].every((b) => b.disabled), said: (document.querySelector("#browse-body .clipper .state") || {}).textContent || "" }));
  const reopened = await clipperNow();
  check("reopened while a clip is being created: the buttons are off and it says why", reopened.off && /Creating a 15-second clip/.test(reopened.said), JSON.stringify(reopened));
  await page.keyboard.press("Escape");
  await page.evaluate(() => { const t = tabs.get("otherchan"); t.stream = { ...tabs.get("yappa").stream, user_id: "888" }; activate(t); });
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .clipper button");
  const elsewhere = await clipperNow();
  check("...and in another channel's window it names the channel", elsewhere.off && /clip of #Yappa is being created/.test(elsewhere.said), JSON.stringify(elsewhere));
  clipCreateError = "Twitch said no.";
  clipGate = null; finishClip();
  check("a failure is written in the clip's own chat when another window is open, and the buttons come back",
    await happens(() => [...tabs.get("yappa").list.querySelectorAll(".sys.err")].some((n) => n.textContent.includes("Couldn't create the clip: Twitch said no."))) && !(await clipperNow()).off && (await clipperNow()).said === "", JSON.stringify(await clipperNow()));
  clipCreateError = null;
  await page.keyboard.press("Escape");
  await page.evaluate(() => { settings.postClips = true; tabs.get("otherchan").stream = null; activate(tabs.get("yappa")); });
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .clipper button");
  check("an old result is gone when the window is next opened", (await clipperNow()).said === "", (await clipperNow()).said);
  // No title: the clip is named after the stream.
  await page.keyboard.press("Escape");
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .clipper button");
  check("the title box says a blank title uses the stream's", (await page.getAttribute("#clip-title", "placeholder")).includes("stream's title"));
  await page.evaluate(() => { settings.postClips = false; saveSettings(); });
  const streamTitle = await page.evaluate(() => active.stream.title);
  await page.click('#browse-body .clipper button:has-text("15s")');
  await page.waitForSelector("#browse-body .clipper .state.ok", { timeout: 10000 });
  check("a blank title becomes the stream's title", !!streamTitle && JSON.stringify(log.clipCreates.at(-1)) === JSON.stringify({ broadcaster_id: "999", duration: 15, title: streamTitle }), JSON.stringify(log.clipCreates.at(-1)));
  check("a long stream title is cut to 100 characters", await page.evaluate(() => defaultClipTitle({ stream: { title: "é".repeat(140) } }).length === 100));
  const emojiTitle = await page.evaluate(() => defaultClipTitle({ stream: { title: "a" + "\u{1F3AE}".repeat(60) + " end" } }));
  check("...counted as the Worker counts it, with no emoji cut in half", emojiTitle === "a" + "\u{1F3AE}".repeat(49) && typeof lib.parseCreateClip({ broadcaster_id: "999", duration: 30, title: emojiTitle }) !== "string", emojiTitle.length + " " + JSON.stringify(lib.parseCreateClip({ broadcaster_id: "999", duration: 30, title: emojiTitle })));
  await page.evaluate(() => { settings.postClips = true; saveSettings(); });
  await page.keyboard.press("Escape");
  await page.evaluate(() => { [...active.list.querySelectorAll("li.clip-made button")][0].click(); });
  check("the notice's button puts the clip link in the message box", (await page.evaluate(() => composer.getText())).startsWith("https://clips.twitch.tv/NewClip1"));
  await page.evaluate(() => composer.setText(""));
  // Twitch refusing (not live / restricted): the reason shows, and it can be retried.
  clipCreateError = "This channel isn't live, so there's nothing to clip.";
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .clipper button");
  await page.click('#browse-body .clipper button:has-text("15s")');
  await page.waitForSelector("#browse-body .clipper .state.err");
  check("a refused clip shows Twitch's reason, and the buttons work again", (await page.textContent("#browse-body .clipper .state")).includes("isn't live") && !(await page.$eval('#browse-body .clipper button', (b) => b.disabled)));
  clipCreateError = null;
  await page.keyboard.press("Escape");

  // Not posting: switch the box off, and nothing is sent.
  const makeClip = async () => {
    await page.click("#clips-btn");
    await page.waitForSelector("#browse-body .clipper button");
    await page.click('#browse-body .clipper button:has-text("30s")');
    await page.waitForSelector("#browse-body .clipper .state.ok, #browse-body .clipper .state.err", { timeout: 10000 });
  };
  await page.click("#clips-btn");
  await page.waitForSelector("#clip-post");
  await page.uncheck("#clip-post");
  check("unchecking the box turns it off for good", (await page.evaluate(() => settings.postClips)) === false && JSON.parse(await page.evaluate(() => localStorage.getItem("settings"))).postClips === false);
  await page.keyboard.press("Escape");
  const sent2 = log.sent.length;
  await makeClip();
  check("with posting off: nothing is sent, the notice keeps the clip card", log.sent.length === sent2 && (await page.textContent("#browse-body .clipper .state")) === "Clip created!" && await page.evaluate(() => { const li = [...active.list.querySelectorAll("li.clip-made")].at(-1); return !!li.querySelector("a.clip-card") && li.querySelector(".sysmsg").textContent === "Clip created"; }));
  await page.keyboard.press("Escape");
  // Settings has the same switch.
  const row = await page.evaluate(() => { openSettings(); const r = [...document.querySelectorAll("#sheet-body .row")].find((x) => x.textContent.includes("Post new clips in chat")); const on = r && r.querySelector("input").checked; if (r) r.querySelector("input").click(); const now = settings.postClips; closeSheet(); return { found: !!r, was: on, now }; });
  check("Settings has 'Post new clips in chat' (reflecting the box), and toggling it works", row.found && row.was === false && row.now === true, JSON.stringify(row));
  // Posting fails (slow mode, links blocked...): the clip still exists, and the reason is shown.
  sendFailure = "Your message was not sent: slow mode is on.";
  const tries0 = (log.sendTries || []).length;
  await makeClip();
  const failed = await page.evaluate(() => { const li = [...active.list.querySelectorAll("li.clip-made")].at(-1); return { state: document.querySelector("#browse-body .clipper .state").textContent, cls: document.querySelector("#browse-body .clipper .state").className, err: (li.querySelector(".sys.err") || {}).textContent, card: !!li.querySelector("a.clip-card") }; });
  check("a failed post says why, still shows the clip card and its buttons", (log.sendTries || []).length === tries0 + 1 && failed.cls.includes("err") && failed.state === "Clip created, but its link wasn't posted: Your message was not sent: slow mode is on." && failed.err.includes("slow mode") && failed.card, JSON.stringify(failed));
  sendFailure = null;
  await page.keyboard.press("Escape");
  await page.evaluate(() => { tabs.get("yappa").stream = null; });
}

// =============== account menu (profile picture), your clips, and sharing ===============
{
  await page.click(".tab:first-child .tab-name");
  check("the gear is gone; your picture is in the corner", !(await page.$("#settings-btn")) && await page.evaluate(() => { const b = document.getElementById("profile-btn"), i = document.getElementById("avatar-img"); return !b.hidden === true && b.querySelector("img") === i; }));
  await page.waitForFunction(() => { const i = document.getElementById("avatar-img"); return !i.hidden && i.naturalWidth > 0; });
  const av = await page.evaluate(() => { const i = document.getElementById("avatar-img"), b = document.getElementById("profile-btn").getBoundingClientRect(), s = document.querySelector("header form button").getBoundingClientRect(); return { src: i.getAttribute("src"), title: document.getElementById("profile-btn").title, round: getComputedStyle(document.getElementById("profile-btn")).borderRadius, w: Math.round(b.width), sameRow: Math.abs(b.top + b.height / 2 - (s.top + s.height / 2)) < 12, rightOfOpen: b.left > s.right }; });
  check("it shows your Twitch picture, round, on the header row next to Open", av.src === "https://img.test/avatar.png" && av.title === "Account: TestUser" && av.round === "50%" && av.w === 32 && av.sameRow && av.rightOfOpen, JSON.stringify(av));
  await page.click("#profile-btn");
  const menu = await page.evaluate(() => ({ expanded: document.getElementById("profile-btn").getAttribute("aria-expanded"), name: document.querySelector("#account-menu .dn").textContent, login: document.querySelector("#account-menu .ln").textContent, items: [...document.querySelectorAll("#account-menu button")].map((b) => b.textContent), h: Math.round(document.querySelector("#account-menu button").getBoundingClientRect().height), pic: !!document.querySelector("#account-menu .who img") }));
  check("the menu shows who you are (picture, name, @username) and Settings / Your clips / Log out",
    menu.expanded === "true" && menu.name === "TestUser" && menu.login === "@testuser" && JSON.stringify(menu.items.map((x) => x.replace(/ \(\d+\)$/, ""))) === '["Settings","Your clips","Tab options","Settings for #Yappa","Whispers","Bookmarks","Mentions","All chats in one feed","Focus mode","Quick switcher","Discover streams","Save this chat (text)","Save this chat (JSON)","Log out"]' && menu.pic && menu.h >= 44, JSON.stringify(menu));
  await page.screenshot({ path: dir + "/t35-account-menu.png" });
  await shot("account-menu");
  await page.keyboard.press("Escape");
  check("Escape closes it", await page.$eval("#account-menu", (m) => m.hidden) && (await page.getAttribute("#profile-btn", "aria-expanded")) === "false");
  await page.click("#profile-btn");
  await page.mouse.click(8, 700);
  check("tapping elsewhere closes it", await page.$eval("#account-menu", (m) => m.hidden));
  await openSettingsUI();
  check("Settings opens from the menu (and the menu closes)", (await page.textContent("#sheet-body")).includes("Settings") && await page.$eval("#account-menu", (m) => m.hidden));
  await page.click("#sheet-close");
  // Log out asks first.
  await page.evaluate(() => { window.__realConfirm = window.confirm; window.confirm = (m) => { window.__asked = m; return false; }; });
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Log out")');
  await settle(200);
  const asked = await page.evaluate(() => { window.confirm = window.__realConfirm; return window.__asked; });
  check("Log out asks for confirmation, and cancelling does nothing", /Log out/.test(asked || "") && !(log.logouts || 0) && await page.evaluate(() => !!me));
  // No picture (or it can't load): your initial instead.
  noAvatar = true;
  await page.evaluate(() => { document.getElementById("avatar-img").removeAttribute("src"); return refreshStatus(); });
  check("no picture → your initial in the circle", await page.evaluate(() => document.getElementById("avatar-img").hidden && getComputedStyle(document.getElementById("avatar-letter")).display !== "none" && document.getElementById("avatar-letter").textContent === "T"));
  noAvatar = false;
  await page.evaluate(() => refreshStatus());
  await page.waitForFunction(() => !document.getElementById("avatar-img").hidden);

  // Your clips.
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Your clips")');
  await page.waitForSelector("#browse-modal:not([hidden]) .bcard");
  const mine = await page.evaluate(() => ({ title: document.getElementById("browse-title").textContent, tabs: !!document.querySelector("#browse-body .browse-tabs"), clipper: !!document.querySelector("#browse-body .clipper"), note: document.querySelector("#browse-body .browse-note").textContent, titles: [...document.querySelectorAll("#browse-body .bt")].map((x) => x.textContent) }));
  check("Your clips lists the clips you made through Yappa (no tabs or create box), and says why only those",
    mine.title === "Your clips" && !mine.tabs && !mine.clipper && /made with Yappa/.test(mine.note) && /aren't here/.test(mine.note) && JSON.stringify(mine.titles) === '["My first clip","My second clip"]', JSON.stringify(mine));
  await page.screenshot({ path: dir + "/t36-your-clips.png" });
  await shot("your-clips");
  await page.click("#browse-body .browse-more");
  await page.waitForFunction(() => document.querySelectorAll("#browse-body .bcard").length === 3);
  check("Load more pages through them", log.mine.at(-1) === "?after=20" && !(await page.$("#browse-body .browse-more")));

  // Sharing: the phone's share sheet when there is one...
  await page.evaluate(() => { window.__shared = []; navigator.share = async (d) => { window.__shared.push(d); }; });
  await page.click("#browse-body .brow >> nth=0 >> .bshare");
  check("Share on a card opens the share sheet with the clip's title and link", JSON.stringify(await page.evaluate(() => window.__shared)) === '[{"title":"My first clip","text":"My first clip","url":"https://clips.twitch.tv/MineOne"}]', JSON.stringify(await page.evaluate(() => window.__shared)));
  // A share that never finishes (some Android browsers) makes later ones throw: copy instead of going dead.
  await page.evaluate(() => {
    window.__copied = []; window.__shareCalls = 0;
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t) => { window.__copied.push(t); } }, configurable: true });
    navigator.share = (d) => { window.__shareCalls++; return window.__shareCalls === 1 ? new Promise(() => {}) : Promise.reject(new DOMException("An earlier share has not yet completed.", "InvalidStateError")); };
  });
  await page.click("#browse-body .brow >> nth=0 >> .bshare"); // never settles
  await page.click("#browse-body .brow >> nth=1 >> .bshare");
  await page.waitForFunction(() => window.__copied.length === 1);
  check("after a share that never finished, the next one falls back to copying the link", JSON.stringify(await page.evaluate(() => window.__copied)) === '["https://clips.twitch.tv/MineTwo"]');
  await page.waitForFunction(() => document.querySelectorAll("#browse-body .bshare")[1].textContent === "Share", null, { timeout: 4000 });
  await page.evaluate(() => { navigator.share = () => Promise.reject(new DOMException("closed", "AbortError")); window.__copied = []; });
  await page.click("#browse-body .brow >> nth=1 >> .bshare");
  await settle(150);
  check("closing the share sheet is silent (no copy, label unchanged)", (await page.evaluate(() => window.__copied.length)) === 0 && (await page.textContent("#browse-body .brow >> nth=1 >> .bshare")) === "Share");
  await page.waitForFunction(() => document.querySelectorAll("#browse-body .bshare")[1].textContent === "Share", null, { timeout: 4000 });
  // ...otherwise it copies the link.
  await page.evaluate(() => { delete navigator.share; window.__copied = []; Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t) => { window.__copied.push(t); } }, configurable: true }); });
  await page.click("#browse-body .brow >> nth=1 >> .bshare");
  check("without a share sheet it copies the link and says so, then goes back to 'Share'", JSON.stringify(await page.evaluate(() => window.__copied)) === '["https://clips.twitch.tv/MineTwo"]' && (await page.textContent("#browse-body .brow >> nth=1 >> .bshare")) === "Copied!");
  await page.waitForFunction(() => document.querySelectorAll("#browse-body .bshare")[1].textContent === "Share", null, { timeout: 4000 });
  // In the player view too.
  await page.click("#browse-body .brow >> nth=0 >> .bcard");
  await page.waitForSelector("#browse-body iframe.browse-player");
  await page.evaluate(() => { window.__copied = []; });
  await page.click('#browse-body .browse-actions button:has-text("Share")');
  check("the player view has Share too", JSON.stringify(await page.evaluate(() => window.__copied)) === '["https://clips.twitch.tv/MineOne"]');
  await page.screenshot({ path: dir + "/t37-share-player.png" });
  await page.keyboard.press("Escape");
  // ...and on VODs.
  await page.click("#clips-btn");
  await page.click('#browse-body .browse-tabs button:has-text("Past broadcasts")');
  await page.waitForFunction(() => document.querySelector("#browse-body .bt") && document.querySelector("#browse-body .bt").textContent === "Friday night stream");
  await page.evaluate(() => { window.__copied = []; });
  await page.click("#browse-body .brow >> nth=0 >> .bshare");
  check("VODs can be shared too", JSON.stringify(await page.evaluate(() => window.__copied)) === '["https://www.twitch.tv/videos/1001"]');
  await page.keyboard.press("Escape");
  // Nothing made yet.
  noMyClips = true;
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Your clips")');
  await page.waitForFunction(() => document.getElementById("browse-body").textContent.includes("You haven't made any clips"));
  check("empty state for no clips yet", (await page.textContent("#browse-body")).includes("You haven't made any clips with Yappa yet."));
  noMyClips = false;
  await page.keyboard.press("Escape");
  // The newest ones were deleted on Twitch: the page comes back empty, with more behind it.
  const openMine = () => page.evaluate(() => { closeBrowse(); openBrowse({ mine: true }); });
  myClipsGap = "first";
  await openMine();
  check("an empty page of your clips is skipped for the next one", await happens(() => document.querySelector("#browse-body .bt") && document.querySelector("#browse-body .bt").textContent === "Third of mine"), await page.textContent("#browse-body"));
  myClipsGap = "endless";
  const mine0 = log.mine.length;
  await openMine();
  const gaveUp = await happens(() => document.querySelector("#browse-body .browse-more"));
  check("...up to five pages; then it offers Load more instead of saying you have none", gaveUp && log.mine.length === mine0 + 5 && !(await page.textContent("#browse-body")).includes("haven't made any"), log.mine.length - mine0 + " " + (await page.textContent("#browse-body")));
  myClipsGap = null;
  await page.keyboard.press("Escape");
}


// =============== sync, mute filters, mentions, combined feed, stats, slow mode, export, shortcuts ===============
{
  // ---- sync between devices ----
  await page.evaluate(() => { settings.sync = true; settings.liveAlerts = !settings.liveAlerts; saveSettings(); });
  await settle(350);
  const pushed = (log.sync || []).at(-1);
  check("a changed setting is pushed to the account, with the tabs", !!pushed && typeof pushed.at === "number" && Array.isArray(pushed.tabs) && pushed.tabs.length > 0 && "liveAlerts" in pushed.settings, JSON.stringify(pushed).slice(0, 200));
  check("per-device settings stay out of the sync", !!pushed && ["player", "theme", "fontSize", "history", "notify", "sound", "nativeQuality", "bitsButton", "sync"].every((k) => !(k in pushed.settings)), Object.keys(pushed.settings).join());
  const before = await page.evaluate(() => ({ fontSize: settings.fontSize, player: settings.player, tabs: localStorage.getItem("tabs") }));
  syncStore = { at: Date.now() + 5000, settings: { liveAlerts: false, rules: [{ phrase: "fromphone", user: "" }], fontSize: 99, player: "native", mute: { words: ["zzz"], bots: true, commands: false } }, tabs: ["alphachan"], pinned: "alphachan" };
  await page.evaluate(() => syncPull(false));
  let got = await page.evaluate(() => ({ rules: settings.rules, fontSize: settings.fontSize, player: settings.player, mute: settings.mute, tabs: localStorage.getItem("tabs"), pinned: localStorage.getItem("pinnedVideo"), syncAt: Number(localStorage.getItem("syncAt")) }));
  check("a newer copy from another device is adopted", got.rules[0].phrase === "fromphone" && got.mute.words[0] === "zzz" && got.syncAt === syncStore.at, JSON.stringify(got));
  check("...but not the other device's player, text size...", got.fontSize === before.fontSize && got.player === before.player);
  check("...and tabs are left alone while the app is running", got.tabs === before.tabs && got.pinned !== "alphachan");
  syncStore.at += 1000;
  await page.evaluate(() => syncPull(true));
  got = await page.evaluate(() => ({ tabs: localStorage.getItem("tabs"), pinned: localStorage.getItem("pinnedVideo") }));
  check("at startup the other device's tabs and pinned stream are adopted", got.tabs === '["alphachan"]' && got.pinned === "alphachan", JSON.stringify(got));
  // Put things back the way the rest of the run expects.
  await page.evaluate(() => { setPinned(null); settings.rules = []; settings.mute = { words: [], bots: false, commands: false }; saveSettings(); saveTabs(); });
  const pushesBefore = (log.sync || []).length;
  await page.evaluate(() => { syncedJson = JSON.stringify(syncBlob()); syncChanged(); });
  await settle(350);
  check("an unchanged copy isn't pushed again", (log.sync || []).length === pushesBefore);
  await page.evaluate(() => { settings.sync = false; saveSettings(); });
  const off = (log.sync || []).length;
  await page.evaluate(() => { settings.liveAlerts = !settings.liveAlerts; saveSettings(); });
  await settle(350);
  check("with syncing switched off nothing is sent", (log.sync || []).length === off);
  await page.evaluate(() => { settings.sync = true; saveSettings(); });
  syncStore = null;

  // ---- emote picker: one section per channel ----
  await page.evaluate(() => {
    const te = active.twitchEmotes;
    te.emotes.push({ id: "o1", name: "zedWave", group: "Other channels", animated: false, owner: "Zed" }, { id: "o2", name: "alphaHi", group: "Other channels", animated: false, owner: "alpha" },
      { id: "o3", name: "alphaBye", group: "Other channels", animated: false, owner: "alpha" }, { id: "o4", name: "mysteryEmote", group: "Other channels", animated: false, owner: "" });
  });
  await page.click("#emote-btn");
  await page.waitForSelector("#picker-list");
  const heads = await page.$$eval("#picker-list h3", (n) => n.map((x) => x.textContent.replace(/ \(\d+\)$/, "")));
  check("emotes from other channels are grouped by channel, A to Z, unnamed last", JSON.stringify(heads.filter((h) => /Twitch · (alpha|Zed|other channels)/.test(h))) === '["Twitch · alpha","Twitch · Zed","Twitch · other channels"]' && !heads.some((h) => /your other subs/.test(h)), JSON.stringify(heads));
  await shot("emote-picker-by-channel");
  await page.keyboard.press("Escape");
  await page.evaluate(() => { closePicker(); const te = active.twitchEmotes; te.emotes = te.emotes.filter((e) => e.group !== "Other channels"); });

  // ---- mute filters ----
  const bid = await page.evaluate(() => active.broadcaster.id);
  await page.evaluate(() => { settings.mute = { words: ["spoilerword", "/^gg+$/"], bots: true, commands: true }; saveSettings(); });
  cur().send(chat(bid, "mu1", "Nightbot", "9101", "Follow us on socials"));
  cur().send(chat(bid, "mu2", "SomeoneElse", "9102", "!so friend"));
  cur().send(chat(bid, "mu3", "SomeoneElse", "9102", "this has a SpoilerWord inside"));
  cur().send(chat(bid, "mu4", "SomeoneElse", "9102", "ggggg"));
  cur().send(chat(bid, "mu5", "SomeoneElse", "9102", "a perfectly fine message"));
  cur().send(chat(bid, "mu6", "TestUser", "111", "!mine is never hidden"));
  await settle(500);
  await page.waitForSelector('li[data-id="mu6"]', { state: "attached" });
  const muted = await page.evaluate(() => ["mu1", "mu2", "mu3", "mu4", "mu5", "mu6"].map((id) => document.querySelector('li[data-id="' + id + '"]').classList.contains("ignored")));
  check("bots, !commands and muted words/patterns are hidden; normal and own messages stay", JSON.stringify(muted) === "[true,true,true,true,false,false]", JSON.stringify(muted));
  check("an invalid pattern is refused and doesn't hide anything", await page.evaluate(() => muteMatcher("/(/") === null && !isMuted({ chatter_user_id: "1", chatter_user_login: "x", message: { text: "(" } })));
  await page.evaluate(() => toolsReloadBlocks());
  await settle(300);
  check("reloading the block list doesn't bring muted messages back", await page.$eval('li[data-id="mu3"]', (l) => l.classList.contains("ignored")));
  const isOff = (id) => page.$eval('li[data-id="' + id + '"]', (l) => l.classList.contains("ignored"));
  await page.evaluate(() => setHidden({ id: "9102", name: "SomeoneElse" }, true));
  cur().send(chat(bid, "mu7", "SomeoneElse", "9102", "a SpoilerWord while ignored"));
  await page.waitForSelector('li[data-id="mu7"]', { state: "attached" });
  const whileIgnored = await isOff("mu5");
  await page.evaluate(() => setHidden({ id: "9102", name: "SomeoneElse" }, false));
  check("unignoring someone brings their messages back, but not the muted ones", whileIgnored && !(await isOff("mu5")) && await isOff("mu3") && await isOff("mu7"), JSON.stringify([whileIgnored, await isOff("mu5"), await isOff("mu3"), await isOff("mu7")]));
  // Hidden only by the Twitch block list: Unignore would do nothing, so it isn't offered.
  const cardOf = async (id) => { await page.evaluate((x) => document.querySelector('li[data-id="' + x + '"] .name').click(), id); await page.waitForSelector("#sheet .card-actions"); return page.$$eval("#sheet .card-actions button", (b) => b.map((x) => x.textContent)); };
  await page.evaluate(() => { blockedIds.add("9102"); });
  const blockedCard = await cardOf("mu5");
  check("someone you only blocked on Twitch gets Unblock, not Unignore", blockedCard.includes("Unblock") && !blockedCard.includes("Unignore"), JSON.stringify(blockedCard));
  await page.keyboard.press("Escape");
  await page.evaluate(() => setHidden({ id: "9102", name: "SomeoneElse" }, true));
  await cardOf("mu5");
  await page.click('#sheet .card-actions button:has-text("Unignore")');
  check("unignoring someone who is also blocked keeps them hidden and says why", await isOff("mu5") && /stay hidden because they're on your Twitch block list/.test(await page.evaluate(() => active.list.lastElementChild.textContent)));
  await page.evaluate(() => { toolsReloadBlocks(); });
  await settle(300);
  // The chime's audio: blocked until a tap, or interrupted by a call.
  const audio = await page.evaluate(() => {
    const real = window.AudioContext, had = audioCtx, was = [settings.sound, settings.channels];
    const out = { resumes: 0, chimes: 0 };
    window.AudioContext = class { constructor() { this.state = "suspended"; this.currentTime = 0; } resume() { out.resumes++; return Promise.resolve(); }
      createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
      createOscillator() { return { frequency: {}, connect: (x) => x, start() { out.chimes++; }, stop() {} }; } };
    const tap = () => document.body.dispatchEvent(new Event("pointerup", { bubbles: true }));
    audioCtx = null; settings.sound = false; settings.channels = {};
    tap(); out.madeWhenOff = !!audioCtx;
    settings.channels = { somechannel: { sound: "on" } };
    tap(); out.madeForChannel = !!audioCtx; out.afterTap = out.resumes;
    if (audioCtx) audioCtx.state = "interrupted";
    tap(); out.afterCall = out.resumes;
    ping(); out.afterPing = out.resumes; out.once = out.chimes;
    ping(); out.burst = out.chimes;
    if (audioCtx) audioCtx.state = "running";
    tap(); out.whenRunning = out.resumes;
    window.AudioContext = real; audioCtx = had; [settings.sound, settings.channels] = was;
    return out;
  });
  check("a tap or a chime wakes audio that is blocked or interrupted, only if a sound is on", !audio.madeWhenOff && audio.madeForChannel && audio.afterTap === 1 && audio.afterCall === 2 && audio.afterPing === 3 && audio.whenRunning === 3, JSON.stringify(audio));
  check("a burst of alerts is one chime", audio.once === 2 && audio.burst === 2, JSON.stringify(audio)); // (a chime is two notes)
  await openSettingsUI();
  await page.waitForSelector("#sheet");
  check("Settings has the mute filters", /Mute filters/.test(await page.textContent("#sheet")) && /Hide known bots/.test(await page.textContent("#sheet")));
  await page.fill('#sheet input[placeholder="Word, phrase or /pattern/"]', "/(/");
  await page.click('#sheet button:has-text("Mute")');
  check("a bad pattern shows an error in Settings", /isn't a valid pattern/.test(await page.textContent("#sheet")));
  await page.fill('#sheet input[placeholder="Word, phrase or /pattern/"]', "newword");
  await page.click('#sheet button:has-text("Mute")');
  check("a word is added from Settings", await page.evaluate(() => settings.mute.words.includes("newword")));
  await shot("mute-filters");
  await page.keyboard.press("Escape");
  await page.evaluate(() => { settings.mute = { words: [], bots: false, commands: false }; saveSettings(); });

  // ---- mentions across channels ----
  cur().send(chat(bid, "men1", "Talker", "9201", "hey @testuser look", { fragments: [{ type: "text", text: "hey " }, { type: "mention", text: "@testuser", mention: { user_id: "111" } }, { type: "text", text: " look" }] }));
  await page.waitForSelector('li[data-id="men1"]', { state: "attached" });
  await page.click("#profile-btn");
  check("the account menu shows how many mentions are unread", /Mentions \(\d+\)/.test(await page.textContent("#account-menu")));
  await page.click('#account-menu button:has-text("Mentions")');
  await page.waitForSelector("#sheet [data-mentions]");
  const rows = await page.$$eval("#sheet .mention-row", (r) => r.map((x) => x.textContent));
  check("the Mentions sheet lists mentions from the open channels", rows.length >= 2 && rows.some((r) => r.includes("Talker") && r.includes("hey @testuser look")), JSON.stringify(rows));
  await shot("mentions");
  await page.click("#sheet .mention-row >> nth=0");
  check("tapping a mention closes the sheet and goes to that channel", await page.$eval("#sheet", (s) => s.hidden));
  await page.click("#profile-btn");
  check("the unread count resets after opening it", !/Mentions \(\d+\)/.test(await page.textContent("#account-menu")));
  await page.keyboard.press("Escape");

  // ---- all chats in one feed ----
  const tabCount = await page.evaluate(() => tabs.size);
  if (tabCount < 2) { await page.evaluate(() => openTab("alphachan", false)); await page.waitForFunction(() => tabs.get("alphachan") && tabs.get("alphachan").joined); }
  const names = await page.evaluate(() => [...tabs.keys()]);
  const other = names.find((n) => n !== "yappa") || names[0];
  const otherId = await page.evaluate((n) => tabs.get(n).broadcaster.id, other);
  cur().send(chat(otherId, "cmb0", "Early", "9301", "before opening the feed"));
  await page.waitForFunction(() => document.querySelector('li[data-id="cmb0"]'));
  await page.keyboard.press("Alt+a");
  await page.waitForSelector("#sheet [data-combined]");
  check("Alt+A opens all chats with earlier lines and channel tags", await page.evaluate(() => { const l = document.querySelector("#sheet .combined"); return !!l.querySelector(".shared-pill") && l.textContent.includes("before opening the feed"); }));
  cur().send(chat(otherId, "cmb1", "Livetalk", "9302", "arrives while it is open"));
  await page.waitForFunction(() => document.querySelector("#sheet .combined").textContent.includes("arrives while it is open"));
  const bidNow = await page.evaluate(() => active.broadcaster.id);
  cur().send(chat(bidNow, "cmb2", "Livetalk", "9302", "and in the other channel"));
  await page.waitForFunction(() => document.querySelector("#sheet .combined").textContent.includes("and in the other channel"));
  check("new messages from every channel arrive live, without action buttons", await page.evaluate(() => !document.querySelector("#sheet .combined .actions")));
  cur().send(chat(otherId, "cmb3", "Livetalk", "9303", "see https://example.com/page"));
  await page.waitForSelector('#sheet .combined li[data-id="cmb3"] a.link');
  cur().send(msg("notification", { subscription: { type: "channel.chat.message_delete" }, event: { broadcaster_user_id: otherId, message_id: "cmb1" } }));
  cur().send(msg("notification", { subscription: { type: "channel.chat.clear_user_messages" }, event: { broadcaster_user_id: otherId, target_user_id: "9301", target_user_name: "Early" } }));
  await page.waitForFunction(() => document.querySelector('.messages:not(.combined) li[data-id="cmb0"].deleted'));
  check("messages removed by a moderator are marked in the feed too", await page.evaluate(() => ["cmb0", "cmb1"].every((id) => document.querySelector('#sheet .combined li[data-id="' + id + '"] .flag.deleted')) && !document.querySelector('#sheet .combined li[data-id="cmb2"].deleted')));
  await page.evaluate(() => { document.addEventListener("click", (e) => e.preventDefault(), { once: true, capture: true }); document.querySelector('#sheet .combined li[data-id="cmb3"] a.link').click(); });
  check("a link in the feed only opens the link", await page.$eval("#sheet", (n) => !n.hidden));
  await shot("combined-feed");
  await page.evaluate((n) => { [...document.querySelectorAll("#sheet .combined li")].find((li) => li.dataset.channel === n).click(); }, other);
  check("tapping a line opens that channel", (await page.evaluate(() => active.login)) === other && await page.$eval("#sheet", (s) => s.hidden));

  // ---- stream stats ----
  await page.evaluate(() => activate(tabs.get("yappa")));
  await page.evaluate(() => refreshStreams());
  await settle(150);
  await page.evaluate(() => refreshStreams());
  await settle(150);
  check("the info bar shows how long the stream has been live", /^3h\d\d$/.test(await page.textContent("#live .uptime")), await page.textContent("#live"));
  await page.click("#live");
  await page.waitForSelector("#sheet [data-stats]");
  const stats = await page.textContent("#sheet");
  check("tapping the live chip opens stream stats with a viewer graph", /Live for\s*3h/.test(stats) && /1,234/.test(stats) && !!(await page.$("#sheet svg.sparkline polyline")), stats.slice(0, 160));
  await shot("stream-stats");
  await page.keyboard.press("Escape");

  // ---- slow mode countdown ----
  await page.evaluate((n) => activate(tabs.get(n)), other);
  await page.evaluate(() => { active.settings = { ...(active.settings || {}), slow_mode: true, slow_mode_wait_time: 10 }; active.isMod = false; });
  await page.evaluate(() => { composer.setText("hello there"); });
  await page.click("#send");
  await page.waitForFunction(() => !document.getElementById("slow-note").hidden);
  // On a phone, sending must leave the message box focused so the keyboard stays up.
  await page.evaluate(() => { composer.setText("second one"); composer.focus(); });
  const focusBefore = await page.evaluate(() => { window.__blurs = 0; document.getElementById("message").addEventListener("blur", () => window.__blurs++); return document.activeElement && document.activeElement.id; });
  await page.click("#send"); // (a real press: mousedown moves focus to a button unless it is prevented)
  await settle(300);
  const focusAfter = await page.evaluate(() => ({ id: document.activeElement && document.activeElement.id, blurs: window.__blurs }));
  check("tapping Chat never takes focus from the message box (so a phone keyboard stays open)", focusBefore === "message" && focusAfter.id === "message" && focusAfter.blurs === 0, JSON.stringify([focusBefore, focusAfter]));
  check("after sending in a slow-mode channel a countdown shows", /Slow mode: you can chat again in (9|10)s/.test(await page.textContent("#slow-note")), await page.textContent("#slow-note"));
  await page.evaluate(() => activate(tabs.get("yappa")));
  check("the countdown belongs to its channel", await page.$eval("#slow-note", (n) => n.hidden));
  await page.evaluate((n) => { tabs.get(n).slowUntil = Date.now() + 1200; activate(tabs.get(n)); }, other);
  await page.waitForFunction(() => document.getElementById("slow-note").hidden, null, { timeout: 4000 });
  check("and it clears itself when the time is up", true);
  await page.evaluate(() => activate(tabs.get("yappa")));

  // ---- export ----
  cur().send(chat("999", "exp1", "Emoter", "9310", "hello Kappa catJAM", { fragments: [{ type: "text", text: "hello " }, { type: "emote", text: "Kappa", emote: { id: "25" } }, { type: "text", text: " catJAM" }] }));
  cur().send(chat("999", "exp2", "Emoter", "9310", "[Cat GIF by Someone]", { fragments: [{ type: "gif", text: "[Cat GIF by Someone]", gif: { url: "https://media.giphy.com/cat.gif" } }] }));
  await page.waitForSelector('li[data-id="exp2"]', { state: "attached" });
  await page.click("#profile-btn");
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click('#account-menu button:has-text("Save this chat (text)")')]);
  const dlText = readFileSync(await dl.path(), "utf8");
  check("Save this chat (text) downloads the visible messages", /^yappa-chat-.*\.txt$/i.test(dl.suggestedFilename()) && /SomeoneElse: a perfectly fine message/.test(dlText) && !/Nightbot/.test(dlText), dl.suggestedFilename() + " " + dlText.slice(0, 120));
  check("emotes are saved by name and GIFs as their link", dlText.includes("Emoter: hello Kappa catJAM\n") && dlText.includes("Emoter: https://media.giphy.com/cat.gif\n"), dlText.slice(-300));
  await page.click("#profile-btn");
  const [dl2] = await Promise.all([page.waitForEvent("download"), page.click('#account-menu button:has-text("Save this chat (JSON)")')]);
  const parsed = JSON.parse(readFileSync(await dl2.path(), "utf8"));
  check("...and as JSON with times", parsed.channel && parsed.messages.length > 3 && !!parsed.messages[0].time && /^\d{4}-/.test(parsed.messages[0].time));

  // ---- keyboard shortcuts ----
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await page.keyboard.press("?");
  await page.waitForSelector("#sheet [data-shortcuts]");
  check("? lists the keyboard shortcuts", /Alt \+ M/.test(await page.textContent("#sheet")));
  await page.keyboard.press("Escape");
  const a0 = await page.evaluate(() => active.login);
  await page.keyboard.press("Alt+ArrowRight");
  const a1 = await page.evaluate(() => active.login);
  await page.keyboard.press("Alt+ArrowLeft");
  check("Alt+arrows move between tabs", a1 !== a0 && (await page.evaluate(() => active.login)) === a0, a0 + " " + a1);
  const vid = await page.evaluate(() => settings.video);
  await page.keyboard.press("Alt+v");
  check("Alt+V toggles the video", (await page.evaluate(() => settings.video)) === !vid);
  await page.keyboard.press("Alt+v");
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  // On a Mac, Option moves the caret and types symbols (e.key is then the symbol).
  await page.evaluate(() => { Object.defineProperty(navigator, "platform", { configurable: true, get: () => "MacIntel" }); window.__closed = []; window.__closeTab = closeTab; window.closeTab = (t) => window.__closed.push(t.login); });
  const press = (init) => page.evaluate((i) => { (document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, altKey: true, ...i })); return active.login; }, init);
  const second1 = await page.evaluate(() => [...tabs.keys()][1]), first1 = await page.evaluate(() => [...tabs.keys()][0]);
  await page.evaluate(() => { activate([...tabs.values()][1]); composer.setText("half a thought"); composer.focus(); });
  const typingMac = [await press({ key: "ArrowLeft", code: "ArrowLeft" }), await press({ key: "å", code: "KeyA" }), await press({ key: "∑", code: "KeyW" }), await press({ key: "[", code: "Digit1" }), await press({ key: "¡", code: "Digit1", ctrlKey: true })];
  check("on a Mac, Option with arrows and letters is left alone while you're typing", typingMac.every((l) => l === second1) && await page.evaluate(() => document.getElementById("sheet").hidden && window.__closed.length === 0), JSON.stringify(typingMac));
  await page.evaluate(() => { activate([...tabs.values()][1]); composer.focus(); });
  const money = [];
  for (const key of ["€", "£", "¥", "¢"]) money.push(await press({ key, code: "Digit1" }));
  check("...and so are the currency signs some layouts have on Option+digit", money.every((l) => l === second1), JSON.stringify(money));
  check("Option+1 goes to the first tab though its key is a symbol", (await press({ key: "¡", code: "Digit1" })) === first1);
  await page.evaluate(() => { composer.setText(""); document.activeElement.blur(); });
  const right = await press({ key: "ArrowRight", code: "ArrowRight" });
  await press({ key: "∑", code: "KeyW" });
  check("outside a text box Option+arrows switch tabs and Option+W closes one", right === second1 && (await page.evaluate(() => window.__closed.join())) === second1, right);
  await page.evaluate((n) => { delete navigator.platform; window.closeTab = window.__closeTab; activate(tabs.get(n)); }, a0);
  await page.keyboard.press("/");
  check("/ jumps to the message box", await page.evaluate(() => document.activeElement === document.getElementById("message")));
  syncMockOff = true;
}


// =============== per-channel settings, notes, quick messages, favorites, bookmarks, translate ===============
{
  const names = await page.evaluate(() => [...tabs.keys()]);
  const first = names[0], second = names.find((n) => n !== first);
  await page.evaluate((n) => activate(tabs.get(n)), first);
  const idOf = (n) => page.evaluate((x) => tabs.get(x).broadcaster.id, n);
  const secondId = await idOf(second);

  // ---- settings for one channel ----
  await page.evaluate(() => { window.__pings = 0; window.ping = () => { window.__pings++; }; settings.sound = true; settings.notify = false; saveSettings(); });
  const mentionFrags = [{ type: "text", text: "yo " }, { type: "mention", text: "@testuser", mention: { user_id: "111" } }];
  cur().send(chat(secondId, "pc1", "Pinger", "9401", "yo @testuser", { fragments: mentionFrags }));
  await page.waitForSelector('li[data-id="pc1"]', { state: "attached" });
  const p1 = await page.evaluate(() => window.__pings);
  await page.evaluate((n) => { settings.channels[n] = { sound: "off" }; saveSettings(); }, second);
  cur().send(chat(secondId, "pc2", "Pinger", "9401", "yo @testuser again", { fragments: mentionFrags }));
  await page.waitForSelector('li[data-id="pc2"]', { state: "attached" });
  const p2 = await page.evaluate(() => window.__pings);
  check("sound for mentions is on globally, and a channel can switch it off", p1 === 1 && p2 === 1, p1 + " " + p2);
  await page.evaluate((n) => { settings.sound = false; settings.channels[n] = { sound: "on" }; saveSettings(); }, second);
  cur().send(chat(secondId, "pc3", "Pinger", "9401", "third @testuser", { fragments: mentionFrags }));
  await page.waitForSelector('li[data-id="pc3"]', { state: "attached" });
  check("...or on when it's off globally", (await page.evaluate(() => window.__pings)) === 2);
  // A message held by AutoMod in a tab you aren't looking at alerts too (it expires if nobody decides).
  await page.evaluate(() => {
    window.__shown = []; settings.notify = true;
    window.__realNotify = [ServiceWorkerRegistration.prototype.showNotification, window.Notification];
    ServiceWorkerRegistration.prototype.showNotification = async (title, o) => { __shown.push([title, o.body, o.tag]); };
    window.Notification = class { static permission = "granted"; constructor(title, o) { __shown.push([title, o.body, o.tag]); } };
  });
  const hold = (id, message) => cur().send(msg("notification", { subscription: { type: "automod.message.hold" }, event: { broadcaster_user_id: secondId, user_id: "703", user_login: "edgy", user_name: "Edgy", message_id: id, message, automod: { category: "aggressive", level: 2 }, held_at: new Date().toISOString() } }));
  hold("heldaway", { text: "something spicy", fragments: [{ type: "text", text: "something spicy" }] });
  await page.waitForSelector('.automod[data-automod-id="heldaway"]', { state: "attached" });
  await happens(() => __shown.length, null, 1000);
  const heldAlert = await page.evaluate(() => ({ pings: __pings, shown: __shown[0] }));
  check("a message held by AutoMod in another tab chimes and notifies", heldAlert.pings === 3 && /^Edgy in #/.test((heldAlert.shown || [])[0]) && heldAlert.shown[1] === "Held by AutoMod: something spicy" && heldAlert.shown[2] === "heldaway", JSON.stringify(heldAlert));
  await page.evaluate(() => { [ServiceWorkerRegistration.prototype.showNotification, window.Notification] = __realNotify; settings.notify = false; document.querySelector('.automod[data-automod-id="heldaway"]').remove(); });
  await page.evaluate((n) => { delete settings.channels[n]; saveSettings(); }, second);

  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Settings for #")');
  await page.waitForSelector("#sheet [data-chansettings]");
  const chanSound = await page.evaluate(() => { const l = [...document.querySelectorAll("#sheet .row label")].find((x) => x.textContent.startsWith("Sound")); return !!l && l.control === document.querySelectorAll("#sheet select")[1]; });
  check("its rows are labels of their controls", chanSound);
  await page.fill('#sheet input[placeholder="Word, phrase or /pattern/"]', "blahword");
  await page.click('#sheet button:has-text("Mute here")');
  const firstId = await idOf(first);
  check("a muted word is stored for just this channel", await page.evaluate((n) => JSON.stringify(settings.channels[n]) === '{"muteWords":["blahword"]}', first));
  await shot("channel-settings");
  await page.selectOption("#sheet select >> nth=1", "off");
  check("a dropdown sets the channel's sound", await page.evaluate((n) => settings.channels[n].sound === "off", first));
  await page.keyboard.press("Escape");
  cur().send(chat(firstId, "cm1", "Someone", "9402", "this has blahword in it"));
  cur().send(chat(secondId, "cm2", "Someone", "9402", "this has blahword in it"));
  await page.waitForSelector('li[data-id="cm2"]', { state: "attached" });
  check("it hides there and nowhere else", await page.evaluate(() => document.querySelector('li[data-id="cm1"]').classList.contains("ignored") && !document.querySelector('li[data-id="cm2"]').classList.contains("ignored")));
  await page.evaluate((n) => { delete settings.channels[n]; saveSettings(); }, first);

  // "Always" needs the browser's permission, which doesn't sync with the setting.
  await page.evaluate((n) => {
    window.__asked = 0; window.__realNotification = window.Notification;
    window.Notification = class { static permission = "default"; static async requestPermission() { window.__asked++; return (this.permission = window.__answer); } };
    window.__answer = "denied";
    activate(tabs.get(n));
  }, first);
  const openChan = async () => { await page.click("#profile-btn"); await page.click('#account-menu button:has-text("Settings for #")'); await page.waitForSelector("#sheet [data-chansettings]"); };
  const permNotes = () => page.$$eval("#sheet .perm-note", (n) => n.filter((x) => !x.hidden).map((x) => x.textContent));
  await openChan();
  const notes00 = await permNotes();
  await page.selectOption("#sheet select >> nth=0", "on");
  await settle(150);
  const asked1 = await page.evaluate(() => window.__asked), notes01 = await permNotes();
  check("setting a channel's notifications to Always asks the browser, and says so if they stay blocked", notes00.length === 0 && asked1 === 1 && notes01.length === 1 && /blocked in your browser/.test(notes01[0]), JSON.stringify([notes00, asked1, notes01]));
  await page.keyboard.press("Escape");
  await page.evaluate((n) => { Notification.permission = "default"; window.__answer = "granted"; settings.channels[n] = { live: "on" }; }, first);
  await openChan();
  const notes02 = await permNotes();
  await page.click('#sheet button:has-text("Allow notifications")');
  await settle(150);
  check("an Always that came from another device offers to allow notifications here", notes02.length === 1 && /hasn't been allowed/.test(notes02[0]) && (await page.evaluate(() => window.__asked)) === 2 && (await permNotes()).length === 0, JSON.stringify(notes02));
  await page.keyboard.press("Escape");
  await page.evaluate((n) => { window.Notification = window.__realNotification; delete settings.channels[n]; saveSettings(); }, first);

  // go-live alerts per channel
  const notes0 = await page.$$eval("li.live-note", (l) => l.length);
  await page.evaluate(() => { settings.liveAlerts = false; settings.channels.newstreamer = { live: "on" }; saveSettings(); });
  followingMode = "ok";
  await page.evaluate(async () => { await toolsPollLive(); });
  followingMode = "newlive";
  await page.evaluate(async () => { await toolsPollLive(); });
  await settle(200);
  check("a channel set to Always is announced even with go-live alerts off", (await page.$$eval("li.live-note", (l) => l.length)) === notes0 + 1);
  await page.evaluate(() => { settings.liveAlerts = true; settings.channels.newstreamer = { live: "off" }; saveSettings(); });
  followingMode = "ok";
  await page.evaluate(async () => { await toolsPollLive(); });
  await settle(200);
  const notes1 = await page.$$eval("li.live-note", (l) => l.length);
  followingMode = "newlive";
  await page.evaluate(async () => { await toolsPollLive(); });
  await settle(200);
  check("...and one set to Never is not, even with them on", (await page.$$eval("li.live-note", (l) => l.length)) === notes1);
  followingMode = "ok";
  await page.evaluate(() => { settings.liveAlerts = false; delete settings.channels.newstreamer; saveSettings(); });

  // ---- notes on people ----
  cur().send(chat(firstId, "nt1", "Regular", "9501", "hello from a regular"));
  await page.waitForSelector('li[data-id="nt1"]', { state: "attached" });
  await page.evaluate(() => document.querySelector('li[data-id="nt1"] .name').click());
  await page.waitForSelector("#sheet .card-actions");
  await page.click('#sheet .card-actions button:has-text("Add note")');
  await page.fill('#sheet input[placeholder^="Label"]', "friend");
  await page.fill('#sheet input[placeholder^="Note"]', "met at a meetup");
  await page.click("#sheet .swatch >> nth=3");
  await shot("user-note");
  await page.click('#sheet button:has-text("Save")');
  const tagInfo = await page.$eval('li[data-id="nt1"] .user-tag', (t) => ({ text: t.textContent, title: t.title, after: t.previousElementSibling.classList.contains("name") }));
  check("a note shows as a colored label after their name, with the note as its tooltip", tagInfo.text === "friend" && tagInfo.title === "met at a meetup" && tagInfo.after, JSON.stringify(tagInfo));
  cur().send(chat(firstId, "nt2", "Regular", "9501", "second message"));
  await page.waitForSelector('li[data-id="nt2"]', { state: "attached" });
  check("new messages from them carry it too", !!(await page.$('li[data-id="nt2"] .user-tag')));
  await page.evaluate(() => document.querySelector('li[data-id="nt2"] .name').click());
  await page.waitForSelector("#sheet .card-note");
  check("the user card shows the note", /friend: met at a meetup/.test(await page.textContent("#sheet .card-note")));
  await page.click('#sheet .card-actions button:has-text("Edit note")');
  await page.click('#sheet button:has-text("Remove")');
  check("removing a note removes the label everywhere", (await page.$$('.msg[data-user="9501"] .user-tag')).length === 0 && !(await page.evaluate(() => "9501" in settings.notes)));

  // ---- quick messages ----
  await page.click("#snip-btn");
  await page.waitForSelector("#snippets:not([hidden])");
  await page.fill('#snippets input[placeholder="Name"]', "hi");
  await page.fill('#snippets input[placeholder="Message"]', "hello everyone!");
  await page.click('#snippets button:has-text("Add")');
  check("a quick message is saved", await page.evaluate(() => JSON.stringify(settings.snippets) === '[{"label":"hi","text":"hello everyone!"}]'));
  await shot("quick-messages");
  await page.evaluate(() => composer.setText(""));
  await page.click("#snippets .snip-main");
  check("tapping one puts it in the message box and closes the list", (await page.evaluate(() => composer.getText())) === "hello everyone!" && await page.$eval("#snippets", (n) => n.hidden));
  await page.evaluate(() => composer.setText(""));
  await page.click("#snip-btn");
  const sentBefore = log.sent.length;
  await page.click('#snippets button:has-text("Send")');
  await settle(400);
  check("Send posts it straight away", log.sent.length === sentBefore + 1 && log.sent.at(-1) === "hello everyone!", JSON.stringify(log.sent.at(-1)));
  await page.evaluate(() => composer.setText("half a draft"));
  await page.click("#snip-btn");
  check("with a draft in the box there's no Send, so it can't be lost", (await page.$$('#snippets button:has-text("Send")')).length === 0);
  await page.evaluate(() => { composer.setText(""); });
  await page.keyboard.press("Escape");
  await page.evaluate(() => { settings.snippets = []; saveSettings(); });

  // ---- favorite emotes ----
  await page.click("#emote-btn");
  await page.waitForSelector("#picker-list .grid button");
  const emoteName = await page.$eval("#picker-list .grid button", (b) => b.dataset.name);
  await page.click(`#picker-list .grid button[data-name="${emoteName}"]`, { button: "right" });
  const heads2 = await page.$$eval("#picker-list h3", (n) => n.map((x) => x.textContent));
  check("right-click or long-press favorites an emote, listed first", heads2[0].startsWith("★ Favorites") && await page.evaluate((n) => settings.favEmotes[0].name === n, emoteName), JSON.stringify(heads2));
  await shot("favorite-emotes");
  await page.click(`#picker-list .grid button[data-name="${emoteName}"]`, { button: "right" });
  check("doing it again removes it", (await page.evaluate(() => settings.favEmotes.length)) === 0);
  {
    // A long touch, without counting on "contextmenu" (iOS has none).
    const cdp = await ctx.newCDPSession(page);
    const hold = async (ms, dy = 0) => {
      const p = await page.$eval("#picker-list .grid button", (b) => { b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [p] });
      if (dy) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: p.x, y: p.y + dy }] });
      await sleep(ms);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await settle(100);
    };
    await page.evaluate(() => { composer.setText(""); window.__noMenu = (e) => e.stopImmediatePropagation(); window.addEventListener("contextmenu", window.__noMenu, true); });
    const favs = () => page.evaluate(() => settings.favEmotes.length + "|" + composer.getText());
    await hold(300);
    const held = await favs();
    check("holding an emote with a finger favorites it, without inserting it", held === "1|", held);
    await sleep(450);
    await hold(300, 40);
    check("dragging to scroll doesn't", (await favs()) === "1|", await favs());
    await page.evaluate(() => { window.removeEventListener("contextmenu", window.__noMenu, true); settings.favEmotes = []; saveSettings(); renderPicker(); });
    // Android sends "contextmenu" for the same press: it must not undo the change.
    await hold(900);
    check("where the phone reports the long press as well, it counts once", (await favs()) === "1|", await favs());
    await page.evaluate(() => { settings.favEmotes = []; saveSettings(); renderPicker(); });
    await cdp.detach();
  }
  await page.keyboard.press("Escape");
  await page.evaluate(() => closePicker());

  // ---- bookmarks ----
  await page.evaluate(() => document.querySelector('li[data-id="nt1"]').click());
  await page.click('li[data-id="nt1"] .actions button:has-text("Save")');
  check("Save in the message menu bookmarks it", await page.evaluate(() => settings.bookmarks.length === 1 && settings.bookmarks[0].text === "hello from a regular"));
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Bookmarks")');
  await page.waitForSelector("#sheet [data-bookmarks] .mention-row");
  check("the Bookmarks sheet lists it with channel and author", /Regular/.test(await page.textContent("#sheet .mention-row")) && /hello from a regular/.test(await page.textContent("#sheet .mention-row")));
  await shot("bookmarks");
  await page.click('#sheet button:has-text("Remove")');
  check("and can remove it", (await page.evaluate(() => settings.bookmarks.length)) === 0);
  await page.keyboard.press("Escape");

  // ---- translate ----
  await page.evaluate(() => { window.__opened = []; launchers.window = (url) => { window.__opened.push(url); }; });
  await page.evaluate(() => document.querySelector('li[data-id="nt1"]').click());
  await page.click('li[data-id="nt1"] .actions button:has-text("Translate")');
  await settle(200);
  const opened = await page.evaluate(() => window.__opened);
  check("without a built-in translator, Translate opens Google Translate with the text", opened.length === 1 && /translate\.google\.com\/\?sl=auto&tl=\w+&op=translate&text=hello%20from%20a%20regular/.test(opened[0]), JSON.stringify(opened));
  await page.evaluate(() => {
    self.LanguageDetector = { create: async () => ({ detect: async () => [{ detectedLanguage: "fr" }] }) };
    self.Translator = { create: async (o) => ({ translate: async (t) => "[" + o.sourceLanguage + ">" + o.targetLanguage + "] " + t }) };
  });
  await page.evaluate(() => document.querySelector('li[data-id="nt1"]').click());
  await page.click('li[data-id="nt1"] .actions button:has-text("Translate")');
  await page.waitForSelector('li[data-id="nt1"] .translation');
  check("with one, the translation shows under the message", /\[fr>\w+\] hello from a regular/.test(await page.textContent('li[data-id="nt1"] .translation')));
  await page.evaluate(() => { self.Translator = { create: async () => ({ translate: (t) => new Promise((ok) => setTimeout(() => ok("slow " + t), 120)) }) }; });
  const tapTranslate = () => page.evaluate(() => { [...document.querySelectorAll('li[data-id="nt1"] .actions button')].find((b) => b.textContent === "Translate").click(); return [...document.querySelectorAll('li[data-id="nt1"] .translation')].map((x) => x.textContent); });
  await tapTranslate(); // (takes the last one away)
  const slow1 = await tapTranslate(), slow2 = await tapTranslate();
  await settle(400);
  const slowEnd = await page.$$eval('li[data-id="nt1"] .translation', (x) => x.length);
  check("a slow translation says it's under way, and a second tap cancels it instead of adding another", slow1.join() === "Translating…" && slow2.length === 0 && slowEnd === 0 && (await page.evaluate(() => window.__opened.length)) === 1, JSON.stringify([slow1, slow2, slowEnd]));
  await tapTranslate();
  await page.waitForFunction(() => /slow hello/.test(document.querySelector('li[data-id="nt1"] .translation').textContent));
  check("left alone, the translation takes its place", (await page.$$('li[data-id="nt1"] .translation')).length === 1);
  await page.evaluate(() => { delete self.LanguageDetector; delete self.Translator; });
}


// =============== chat layout options, tab menu, second stream, backup ===============
{
  // ---- chat layout ----
  await openSettingsUI();
  await page.waitForSelector("#sheet");
  check("Settings has chat layout options", /Chat layout/.test(await page.textContent("#sheet")) && /Alternate row shading/.test(await page.textContent("#sheet")));
  await page.evaluate(() => { settings.compact = true; settings.zebra = true; settings.showTime = false; settings.showBadges = false; settings.chatFont = "mono"; saveSettings(); });
  const lay = await page.evaluate(() => { const a = document.querySelector(".app").classList; return ["compact", "zebra", "no-time", "no-badges", "font-mono"].every((c) => a.contains(c)); });
  const timeHidden = await page.$eval(".messages:not([hidden]) .msg .time", (t) => getComputedStyle(t).display === "none");
  check("compact, shading, hidden times/badges and the font take effect", lay && timeHidden);
  // Shading is fixed per row: new messages and trimming old ones must not flip the rows that stay.
  const shades = () => page.evaluate(() => [...document.querySelectorAll(".messages:not([hidden]) > .msg")].map((m) => [m.dataset.id, getComputedStyle(m).backgroundImage !== "none"]));
  const shadesBefore = await shades();
  const cid = await page.evaluate(() => active.broadcaster.id);
  cur().send(chat(cid, "zebra1", "Zed", "9701", "one more message"));
  await page.waitForSelector('li[data-id="zebra1"]', { state: "attached" });
  await page.evaluate(() => document.querySelector(".messages:not([hidden]) > .msg").remove()); // what trimming old messages does
  cur().send(chat(cid, "zebra2", "Zed", "9701", "and another"));
  await page.waitForSelector('li[data-id="zebra2"]', { state: "attached" });
  const shadesAfter = new Map(await shades());
  const kept = shadesBefore.slice(1);
  check("alternate shading doesn't flip when messages are added or old ones trimmed", kept.length > 3 && kept.every(([id, on]) => shadesAfter.get(id) === on), JSON.stringify([kept.length, kept.filter(([id, on]) => shadesAfter.get(id) !== on).length]));
  const alt = await page.evaluate(() => [...document.querySelectorAll(".messages:not([hidden]) > .msg:not(.ignored)")].slice(-6).map((m) => m.dataset.alt));
  check("neighbouring messages take opposite shades", alt.every((a, i) => i === 0 || a !== alt[i - 1]), JSON.stringify(alt));
  // Two in a row, so that one of them is on a shaded row.
  for (const id of ["zebraM1", "zebraM2"]) cur().send(chat(cid, id, "Zed", "9701", "@you look", { fragments: [{ type: "mention", text: "@you", mention: { user_id: await page.evaluate(() => me.userId) } }, { type: "text", text: " look" }] }));
  await page.waitForSelector('li[data-id="zebraM2"]', { state: "attached" });
  check("shading doesn't paint over a mention's own color", await page.evaluate(() => {
    const m = document.querySelector('.messages:not([hidden]) > .msg.mentioned[data-id^="zebraM"][data-alt="1"]');
    if (!m) return false;
    const probe = document.createElement("div");
    probe.style.background = "var(--mention)";
    document.body.appendChild(probe);
    const want = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return getComputedStyle(m).backgroundColor === want;
  }));
  await page.evaluate(() => document.querySelectorAll('li[data-id^="zebraM"]').forEach((l) => l.remove()));
  check("layout choices stay out of sync (they're per device)", await page.evaluate(() => { const b = syncBlob().settings; return !("compact" in b) && !("zebra" in b) && !("chatFont" in b); }));
  await page.keyboard.press("Escape");
  await shot("chat-layout");
  await page.evaluate(() => { settings.compact = false; settings.zebra = false; settings.showTime = true; settings.showBadges = true; settings.chatFont = "default"; saveSettings(); });

  // ---- tab menu and reordering ----
  const order0 = await page.evaluate(() => [...tabs.keys()]);
  await page.click(".tab >> nth=0", { button: "right" });
  await page.waitForSelector(".tab-menu");
  const items = await page.$$eval(".tab-menu button", (b) => b.map((x) => x.textContent));
  check("right-clicking a tab opens its menu", ["Move right", "Pin stream", "Close"].every((x) => items.includes(x)) && items.some((x) => x.startsWith("Settings for #")), JSON.stringify(items));
  await shot("tab-menu");
  await page.click('.tab-menu button:has-text("Move right")');
  const order1 = await page.evaluate(() => [...tabs.keys()]);
  check("Move right reorders the tabs, the bar and the saved order", order1[1] === order0[0] && order1[0] === order0[1] && (await page.$$eval(".tab .tab-name", (n) => n[1].textContent.toLowerCase())) === order0[0].toLowerCase() && (await page.evaluate(() => localStorage.getItem("tabs"))) === JSON.stringify(order1), JSON.stringify([order0, order1]));
  await page.dragAndDrop(".tab >> nth=1", ".tab >> nth=0");
  const order2 = await page.evaluate(() => [...tabs.keys()]);
  check("a tab can be dragged to a new place", JSON.stringify(order2) === JSON.stringify(order0), JSON.stringify(order2));
  await page.click(".tab >> nth=0", { button: "right" });
  await page.click('.tab-menu button:has-text("Live channels first")');
  const liveFirst = await page.evaluate(() => [...tabs.values()].map((t) => !!t.stream));
  check("Live channels first puts live tabs ahead of the rest", liveFirst.every((v, i) => i === 0 || !(v && !liveFirst[i - 1])), JSON.stringify(liveFirst));

  // ---- a second stream (wide windows) ----
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => { settings.video = true; saveSettings(); activate(tabs.get("yappa")); });
  await page.waitForSelector("#video:not([hidden])");
  const other2 = await page.evaluate(() => [...tabs.keys()].find((n) => n !== "yappa"));
  await page.click(`.tab:has(.tab-name:text-is("${other2}")), .tab >> nth=1`, { button: "right" });
  await page.click('.tab-menu button:has-text("Watch alongside")');
  await page.waitForSelector("#video2:not([hidden]) iframe");
  const two = await page.evaluate(() => ({ src: document.querySelector("#v2-frame iframe").src, dual: document.querySelector(".app").classList.contains("dual"), w1: document.getElementById("video").getBoundingClientRect().width, w2: document.getElementById("video2").getBoundingClientRect().width, saved: localStorage.getItem("secondVideo") }));
  check("Watch alongside shows a second player next to the first", /player\.twitch\.tv\/\?channel=\w+&parent=yappa\.test&muted=true/.test(two.src) && two.dual && two.w1 > 300 && two.w2 > 300 && !!two.saved, JSON.stringify(two));
  await shot("watch-alongside");
  await page.setViewportSize({ width: 1280, height: 800 }); // (shot() leaves the phone size behind)
  await settle(350);
  await page.click("#v2-close");
  check("Close puts the layout back", await page.evaluate(() => document.getElementById("video2").hidden && !document.querySelector(".app").classList.contains("dual") && !localStorage.getItem("secondVideo")));
  await page.evaluate((n) => { tabs.get(n).stream = null; activate(tabs.get(n)); }, other2);
  await page.waitForSelector("#video", { state: "hidden" });
  await page.click(".tab >> nth=0", { button: "right" });
  await page.click('.tab-menu button:has-text("Watch alongside")');
  check("Watch alongside with no main video showing says when it will appear", /will play alongside once the main video is showing/.test(await page.textContent(".messages:not([hidden]) li:last-child")) && await page.evaluate(() => document.getElementById("video2").hidden));
  await page.click(".tab >> nth=0", { button: "right" });
  await page.click('.tab-menu button:has-text("Stop watching alongside")');
  await page.evaluate(() => activate(tabs.get("yappa")));
  await page.setViewportSize({ width: 390, height: 760 });
  await page.evaluate(() => closeSheet());

  // ---- backup ----
  await page.evaluate(() => { settings.snippets = [{ label: "x", text: "backup me" }]; saveSettings(); });
  await openSettingsUI();
  await page.waitForSelector("#sheet");
  const [dlb] = await Promise.all([page.waitForEvent("download"), page.click('#sheet button:has-text("Save file")')]);
  const backup = JSON.parse(readFileSync(await dlb.path(), "utf8"));
  check("Save file downloads settings, tabs and notes as JSON", /^yappa-settings-\d{4}-\d\d-\d\d\.json$/.test(dlb.suggestedFilename()) && backup.app === "yappa-settings" && backup.settings.snippets[0].text === "backup me" && Array.isArray(backup.tabs));
  await page.evaluate(() => { window.__reloads = 0; nav.reload = () => { window.__reloads++; }; });
  const fileMk = (name, text) => ({ name, mimeType: "application/json", buffer: Buffer.from(text) });
  let dialogMsg = "";
  const grab = (d) => { dialogMsg = d.message(); };
  page.on("dialog", grab);
  await page.setInputFiles('#sheet input[type=file]', fileMk("bad.json", "not json"));
  await settle(300);
  check("a file that isn't a backup is refused with a message", /isn't a Yappa backup/.test(dialogMsg), dialogMsg);
  check("...and changes nothing", (await page.evaluate(() => window.__reloads)) === 0);
  const restored = { app: "yappa-settings", version: 1, settings: { snippets: [{ label: "r", text: "restored" }], fontSize: "huge", rules: [{ phrase: "back", user: "" }], bogus: 1 }, tabs: ["alphachan", "bad name!"], pinned: null };
  page.off("dialog", grab);
  const msgs = [];
  const grab2 = (d) => { msgs.push(d.message()); };
  page.on("dialog", grab2);
  await page.setInputFiles('#sheet input[type=file]', fileMk("good.json", JSON.stringify(restored)));
  await settle(400);
  const after = await page.evaluate(() => ({ snippets: settings.snippets, fontSize: settings.fontSize, rules: settings.rules, bogus: settings.bogus, tabs: localStorage.getItem("tabs"), reloads: window.__reloads }));
  check("restoring asks first, then applies valid parts only, and reloads", /Replace your settings/.test(msgs[0] || "") && after.snippets[0].text === "restored" && after.rules[0].phrase === "back" && after.fontSize === 14 && after.bogus === undefined && after.tabs === '["alphachan"]' && after.reloads === 1, JSON.stringify(after));
  page.off("dialog", grab2);
  // Put the run back as it was.
  await page.evaluate((o) => { settings.snippets = []; settings.rules = []; saveSettings(); localStorage.setItem("tabs", JSON.stringify(o)); }, order0);
  await page.keyboard.press("Escape");
}


// =============== Settings: collapsible sections and search ===============
{
  await openSettingsUI({ expand: false });
  await page.waitForSelector("#sheet details.set-group");
  const groups = await page.$$eval("#sheet details.set-group", (g) => g.map((d) => d.dataset.group));
  check("Settings is a short list of sections", JSON.stringify(groups) === '["color","chat","alerts","filters","video","look","account","diag"]', JSON.stringify(groups));
  const open0 = await page.$$eval("#sheet details.set-group[open]", (g) => g.length);
  const fits = await page.evaluate(() => { const b = document.getElementById("sheet-body"); return b.scrollHeight <= b.clientHeight + 2; });
  check("they start collapsed (apart from the one you had open last), so nothing needs scrolling", open0 <= 1 && fits, open0 + " open, fits " + fits);
  await page.evaluate(() => document.querySelectorAll("#sheet details.set-group").forEach((d) => { d.open = false; }));
  await shot("settings");
  await page.click('#sheet summary:has-text("Video")');
  check("tapping a section opens it", await page.$eval('#sheet details[data-group="video"]', (d) => d.open) && await page.isVisible('#sheet button:has-text("Native (HLS)")'));
  await page.click('#sheet summary:has-text("Appearance")');
  const open1 = await page.$$eval("#sheet details.set-group[open]", (g) => g.map((d) => d.dataset.group));
  check("opening another closes the first", JSON.stringify(open1) === '["look"]', JSON.stringify(open1));
  await shot("settings-section");
  await page.click('#sheet summary:has-text("Appearance")');
  check("tapping an open section closes it", (await page.$$eval("#sheet details.set-group[open]", (g) => g.length)) === 0);
  await page.click('#sheet summary:has-text("Alerts and highlights")');
  await page.click("#sheet-close");
  await openSettingsUI({ expand: false });
  check("Settings reopens on the section you were in", JSON.stringify(await page.$$eval("#sheet details.set-group[open]", (g) => g.map((d) => d.dataset.group))) === '["alerts"]');

  // Tapping the words of a setting works its checkbox.
  await page.click('#sheet summary:has-text("Appearance")');
  const times0 = await page.evaluate(() => settings.showTime !== false);
  await page.click('#sheet .row div:text-is("Show times")');
  const times1 = await page.evaluate(() => settings.showTime !== false);
  await page.click('#sheet .row div:text-is("Show times")');
  check("tapping a setting's name toggles it", times1 === !times0 && (await page.evaluate(() => settings.showTime !== false)) === times0, times0 + " " + times1);
  check("a setting is named by its title and described by its hint; text beside buttons is no label", await page.evaluate(() => {
    const boxes = [...document.querySelectorAll("#sheet .row > input[type=checkbox], #sheet .row > select")];
    const text = (n, a) => (document.getElementById(n.getAttribute(a)) || {}).textContent;
    const compact = boxes.find((b) => text(b, "aria-labelledby") === "Compact");
    return boxes.length > 10 && boxes.every((b) => b.labels.length === 1) && !!compact && text(compact, "aria-describedby") === "Tighter spacing between messages." && [...document.querySelectorAll("#sheet label")].every((l) => l.control);
  }));
  await page.click('#sheet summary:has-text("Alerts and highlights")');

  // Search.
  await page.fill("#sheet .set-find", "sound");
  const shown = await page.$$eval("#sheet details.set-group:not([hidden])", (g) => g.map((d) => d.dataset.group));
  const itemsShown = await page.$$eval("#sheet details.set-group:not([hidden]) .set-item:not([hidden])", (i) => i.length);
  check("searching shows only the matching settings, with their sections open", shown.includes("alerts") && !shown.includes("video") && await page.$eval('#sheet details[data-group="alerts"]', (d) => d.open) && itemsShown >= 1 && await page.isVisible('#sheet label:has-text("A short chime")'), JSON.stringify([shown, itemsShown]));
  await page.fill("#sheet .set-find", "bots");
  check("it finds settings in any section", (await page.$$eval("#sheet details.set-group:not([hidden])", (g) => g.map((d) => d.dataset.group))).join() === "filters" && await page.isVisible('#sheet label:has-text("Hide known bots")'));
  await page.fill("#sheet .set-find", "zzzzzz");
  check("no match says so", (await page.$$eval("#sheet details.set-group:not([hidden])", (g) => g.length)) === 0 && await page.isVisible("#sheet .set-none"));
  await page.fill("#sheet .set-find", "");
  const back = await page.$$eval("#sheet details.set-group:not([hidden])", (g) => g.length);
  check("clearing the search brings every section back", back === 8 && await page.$eval("#sheet .set-none", (n) => n.hidden) && (await page.$$eval("#sheet details.set-group[open]", (g) => g.length)) <= 1);
  await page.click("#sheet-close");
}


// =============== link previews: X/Twitter posts and image links ===============
{
  const cid = await page.evaluate(() => active.broadcaster.id);
  const say = async (id, text) => { cur().send(chat(cid, id, "Linker", "9801", text)); await page.waitForSelector(`li[data-id="${id}"]`, { state: "attached" }); await settle(150); };
  log.xPreviews = []; log.pics = [];
  await say("lp1", "look at this https://x.com/someone/status/8001 wow");
  await page.waitForSelector('li[data-id="lp1"] .x-card');
  const c1 = await page.$eval('li[data-id="lp1"] .x-card', (a) => ({ href: a.href, who: a.querySelector(".xc-who").textContent, text: a.querySelector(".xc-text").textContent, foot: a.querySelector(".xc-foot").textContent, rel: a.rel, target: a.target, imgs: [...a.querySelectorAll("img")].map((i) => i.referrerPolicy), note: (a.querySelector(".xc-note") || {}).textContent || "" }));
  check("a post link gets a card with author, text, picture and counts", c1.href === "https://x.com/someone/status/8001" && /Some One ✓@someone/.test(c1.who) && c1.text === "hello from X, a post worth a card" && /♥ 1.2k/.test(c1.foot) && /↻ 340/.test(c1.foot) && c1.imgs.length === 2 && c1.imgs.every((r) => r === "no-referrer") && /\+1 more/.test(c1.note), JSON.stringify(c1));
  check("the card opens the post in a new tab, safely", c1.target === "_blank" && /noopener/.test(c1.rel) && /nofollow/.test(c1.rel));
  check("its pictures load without a referrer", log.pics.length >= 2 && log.pics.every((p) => p.referer === null), JSON.stringify(log.pics));
  await shot("x-card");
  await say("lp2", "again https://twitter.com/someone/status/8001?s=20 and https://mobile.twitter.com/someone/statuses/8001");
  check("the same post, however it's linked, is fetched once", log.xPreviews.filter((x) => x === "8001").length === 1, JSON.stringify(log.xPreviews));
  check("...and each message still gets a card", (await page.$$('li[data-id="lp2"] .x-card')).length === 1);
  await say("lp3", "risky https://x.com/someone/status/8002");
  await page.waitForSelector('li[data-id="lp3"] .x-card');
  check("a sensitive post's media is never loaded", (await page.$$('li[data-id="lp3"] .xc-media')).length === 0 && /Sensitive media hidden/.test(await page.textContent('li[data-id="lp3"] .x-card')) && !log.pics.some((p) => p.url.includes("sensitive")));
  await say("lp4", "gone https://x.com/someone/status/8003");
  check("a post that isn't available leaves just the link", (await page.$$('li[data-id="lp4"] .x-card')).length === 0 && (await page.$$('li[data-id="lp4"] a.link')).length === 1);
  await say("lp5", "profile https://x.com/someone and https://x.com/home and https://example.com/someone/status/8001");
  check("only post links are previewed (not profiles, other pages or other sites)", (await page.$$('li[data-id="lp5"] .x-card')).length === 0 && !log.xPreviews.includes("home"));
  await say("lp6", "vid https://x.com/someone/status/8004");
  await page.waitForSelector('li[data-id="lp6"] .x-card .xc-play');
  check("a video shows its still frame with a play mark", (await page.textContent('li[data-id="lp6"] .xc-play')) === "▶");
  // A burst of links: three lookups at a time, and every one gets its card.
  await page.evaluate(() => { settings.previews.images = true; });
  let openGate; previewGate = new Promise((r) => { openGate = r; }); previewsMost = 0;
  for (let i = 0; i < 4; i++) cur().send(chat(cid, "burst" + i, "Linker", "9801", `https://x.com/a/status/${8100 + i * 2} https://x.com/a/status/${8101 + i * 2}` + (i === 3 ? " https://imgur.com/a/Burst01" : "")));
  await page.waitForSelector('li[data-id="burst3"]', { state: "attached" });
  await sleep(200);
  const held = previewsOpen;
  openGate();
  await page.waitForFunction(() => [0, 1, 2, 3].every((i) => document.querySelector(`li[data-id="burst${i}"] .x-card`)));
  await settle(500);
  previewGate = null;
  check("many preview links at once are looked up three at a time, X and Imgur together", held === 3 && previewsMost === 3 && Array.from({ length: 8 }, (_, i) => String(8100 + i)).every((id) => log.xPreviews.includes(id)) && log.imgurPreviews.includes("Burst01"), JSON.stringify([held, previewsMost, log.xPreviews]));
  await page.evaluate(() => { settings.previews.images = false; });
  // Settings
  await page.evaluate(() => { settings.previews.media = false; saveSettings(); });
  const picsBefore = log.pics.length;
  await say("lp7", "textonly https://x.com/someone/status/8005");
  await page.waitForSelector('li[data-id="lp7"] .x-card');
  check("with pictures off the card is text only and nothing loads from X", (await page.$$('li[data-id="lp7"] .x-card img')).length === 0 && log.pics.length === picsBefore);
  await page.evaluate(() => { settings.previews.x = false; saveSettings(); });
  const reqs = log.xPreviews.length;
  await say("lp8", "off https://x.com/someone/status/8006");
  check("with X previews off no card shows and nothing is requested", (await page.$$('li[data-id="lp8"] .x-card')).length === 0 && log.xPreviews.length === reqs);
  await page.evaluate(() => { settings.previews = { x: true, media: true, images: false }; saveSettings(); });

  // Image links are opt-in.
  const pics0 = log.pics.length;
  await say("im1", "pic https://pics.example.com/cat.png");
  check("an image link shows nothing by default (and loads nothing)", (await page.$$('li[data-id="im1"] .img-preview')).length === 0 && log.pics.length === pics0);
  await page.evaluate(() => { settings.previews.images = true; saveSettings(); });
  await say("im2", "pic https://pics.example.com/cat.png and https://pics.example.com/missing.png and http://pics.example.com/plain.png and https://pics.example.com/page.html");
  await page.waitForSelector('li[data-id="im2"] .img-preview');
  await settle(200);
  check("with it on: https image links show a picture, once it has loaded", (await page.$$('li[data-id="im2"] .img-preview')).length === 1 && await page.$eval('li[data-id="im2"] .img-preview', (a) => a.href === "https://pics.example.com/cat.png" && a.querySelector("img").referrerPolicy === "no-referrer"));
  check("...but not broken pictures, plain http, or non-images", !log.pics.slice(pics0).some((p) => p.url.startsWith("http://") || p.url.endsWith(".html")) && (await page.$$('li[data-id="im2"] .img-preview')).length === 1);
  await say("im3", 'quoted "https://pics.example.com/cat.png" and (https://pics.example.com/cat.png) and “https://pics.example.com/cat.png”');
  await page.waitForSelector('li[data-id="im3"] .img-preview');
  await settle(200);
  const q = await page.$eval('li[data-id="im3"]', (l) => ({ links: [...l.querySelectorAll("a.link")].map((a) => a.href + "|" + a.textContent), pics: l.querySelectorAll(".img-preview").length, text: l.querySelector(".body, .text")?.textContent || l.textContent }));
  check("a link inside quotes or brackets still links and previews, with the quotes left as text",
    q.links.length === 3 && q.links.every((x) => x === "https://pics.example.com/cat.png|https://pics.example.com/cat.png") && q.pics === 1 && q.text.includes('"https://') && q.text.includes("(https://") && q.text.includes("“https://"), JSON.stringify(q));
  await say("im4", 'html <div>https://pics.example.com/cat.png</div> and <a href="https://pics.example.com/cat.png">x</a> <img src="https://pics.example.com/cat.png">');
  await page.waitForSelector('li[data-id="im4"] .img-preview');
  await settle(200);
  const h = await page.$eval('li[data-id="im4"]', (l) => ({ links: [...l.querySelectorAll("a.link")].map((a) => a.href), pics: l.querySelectorAll(".img-preview").length, text: l.textContent }));
  check("links inside pasted HTML (tags, href=, src=) still link and preview, tags stay as text",
    h.links.length === 3 && h.links.every((x) => x === "https://pics.example.com/cat.png") && h.pics === 1 && h.text.includes("<div>https://") && h.text.includes("</div>") && h.text.includes('<a href="https://'), JSON.stringify(h));
  await page.evaluate(() => {
    const ev = ircToEvent("@id=hist-html;tmi-sent-ts=" + (Date.now() - 70000) + ";user-id=9;display-name=Old :old!old@x PRIVMSG #yappa :old <div>https://pics.example.com/cat.png</div>");
    renderMessage(active, ev, { merge: true, historical: true });
  });
  await page.waitForSelector('li[data-id="hist-html"] .img-preview', { timeout: 3000 }).catch(() => {});
  check("...and the same in a message that comes back from history", (await page.$$('li[data-id="hist-html"] a.link')).length === 1 && (await page.$$('li[data-id="hist-html"] .img-preview')).length === 1);
  const alb0 = (log.imgurPreviews || []).length;
  await say("al1", "album https://imgur.com/a/Album01 and gallery https://imgur.com/gallery/holiday-photos-Gall123 and again https://imgur.com/a/Album01");
  await page.waitForSelector('li[data-id="al1"] .im-card');
  await settle(200);
  const al = await page.$eval('li[data-id="al1"]', (l) => ({ cards: l.querySelectorAll(".im-card").length, thumbs: l.querySelectorAll(".im-thumb img").length, title: l.querySelector(".im-title").textContent, href: l.querySelector(".im-card").href, note: l.querySelector(".im-card .xc-note").textContent, play: l.querySelectorAll(".im-card .xc-play").length }));
  check("with image previews on, an Imgur album link gets a card with its first thumbnails",
    al.cards === 2 && al.thumbs === 8 && al.title === "Holiday photos" && al.href === "https://imgur.com/a/Album01" && /9 pictures/.test(al.note) && al.play === 2, JSON.stringify(al));
  check("the first picture keeps its own aspect ratio (here 3:2), the others stay square", await page.$eval('li[data-id="al1"] .im-card', (c) => { const [a, b] = [...c.querySelectorAll(".im-thumb")]; const r = (x) => x.getBoundingClientRect().width / x.getBoundingClientRect().height; return Math.abs(r(a) - 900 / 600) < 0.05 && Math.abs(r(b) - 1) < 0.05; }));
  check("...asked once per album (a gallery link's id comes after its title), thumbnails sent without a referrer",
    JSON.stringify(log.imgurPreviews.slice(alb0)) === '["Album01","Gall123"]' && log.pics.filter((p) => p.url.includes("i.imgur.com")).every((p) => p.referer === null), JSON.stringify(log.imgurPreviews.slice(alb0)));
  await page.evaluate(() => document.querySelector('li[data-id="al1"]').scrollIntoView());
  await (await page.$('li[data-id="al1"] .im-card')).screenshot({ path: dir + "/t-imgur-album.png" });
  await say("al2", "mature https://imgur.com/a/Mature1 gone https://imgur.com/a/Gone404");
  await page.waitForSelector('li[data-id="al2"] .im-card');
  await settle(200);
  const al2 = await page.$eval('li[data-id="al2"]', (l) => ({ cards: l.querySelectorAll(".im-card").length, thumbs: l.querySelectorAll(".im-thumb").length, text: l.querySelector(".im-card").textContent }));
  check("a mature album shows no pictures, and a missing album no card", al2.cards === 1 && al2.thumbs === 0 && /Mature content hidden/.test(al2.text), JSON.stringify(al2));
  await page.evaluate(() => {
    const ev = ircToEvent("@id=hist-album;tmi-sent-ts=" + (Date.now() - 60000) + ";user-id=9;display-name=Old :old!old@x PRIVMSG #yappa :old <div>https://imgur.com/a/Hist001</div>");
    renderMessage(active, ev, { merge: true, historical: true });
  });
  await page.waitForSelector('li[data-id="hist-album"] .im-card', { timeout: 3000 }).catch(() => {});
  check("...and one in a message that comes back from history", (await page.$$('li[data-id="hist-album"] .im-card')).length === 1);
  await shot("image-preview");
  const alb1 = (log.imgurPreviews || []).length;
  await page.evaluate(() => { settings.previews.images = false; saveSettings(); });
  await say("al3", "off https://imgur.com/a/Off0001");
  await settle(200);
  check("with image previews off, an album link loads nothing", (log.imgurPreviews || []).length === alb1 && (await page.$$('li[data-id="al3"] .im-card')).length === 0);
  // Link spam: few requests at once, and a queue that gives up on the oldest.
  previewDelay = 30; previewsPeak = 0;
  await page.evaluate(() => {
    const say = (id, url) => renderMessage(active, { broadcaster_user_id: active.broadcaster.id, message_id: id, chatter_user_id: "9802", chatter_user_name: "Flooder", chatter_user_login: "flooder", color: "#fff", badges: [], message: { text: url, fragments: [{ type: "text", text: url }] } });
    for (let i = 0; i < 60; i++) say("fl" + i, "https://x.com/someone/status/" + (90000 + i));
    for (let i = 0; i < 60; i++) say("fc" + i, "https://clips.twitch.tv/Flood" + i);
  });
  await page.waitForSelector('li[data-id="fl59"] .x-card');
  await page.waitForSelector('li[data-id="fc59"] .clip-card');
  await settle(1500);
  const asked = log.xPreviews.filter((x) => x.startsWith("900")).length, askedClips = log.clips.filter((x) => x.startsWith("Flood")).length;
  check("60 post links at once: never more than 3 lookups in flight, and the oldest waiting ones are dropped", previewsPeak === 3 && asked === 23, previewsPeak + " " + asked);
  check("clip lookups have the same kind of limit", askedClips === 44, String(askedClips));
  previewDelay = 0;
  await say("fl-again", "again https://x.com/someone/status/90010");
  await page.waitForSelector('li[data-id="fl-again"] .x-card', { timeout: 3000 }).catch(() => {});
  check("a dropped post gets its card the next time it's linked", !!(await page.$('li[data-id="fl-again"] .x-card')));
  await openSettingsUI();
  check("Settings has the link preview options", /Show X \/ Twitter posts/.test(await page.textContent("#sheet")) && /Show images from image links/.test(await page.textContent("#sheet")));
  await page.keyboard.press("Escape");
}


// =============== Mod tools: banned users (your own channel only) ===============
{
  await page.evaluate(() => openTab("testuser"));
  await page.waitForFunction(() => active && active.login === "testuser" && active.joined);
  await page.click("#modtools-btn");
  await page.waitForSelector("#sheet [data-modtools]");
  await page.click('#sheet .browse-tabs button:has-text("Banned")');
  await page.waitForSelector("#ban-list .ban-row");
  const rows0 = await page.$$eval("#ban-list .ban-row", (r) => r.map((x) => x.textContent));
  check("the Banned tab lists who is banned, saying who and why, and timeouts apart from bans", rows0.length === 2 && /Troll.*Banned by SomeMod.*spam links/.test(rows0[0]) && /Heated.*Timed out until.*by OtherMod/.test(rows0[1]), JSON.stringify(rows0));
  check("a long list says there's more to load", /more to load/.test(await page.textContent("#sheet")) && !!(await page.$('#sheet button:has-text("Load more")')));
  await shot("banned-users");
  await page.fill("#ban-find", "@tro");
  check("the list can be filtered by name", (await page.$$eval("#ban-list .ban-row", (r) => r.length)) === 1 && /Troll/.test(await page.textContent("#ban-list")));
  await page.fill("#ban-find", "nobody-like-this");
  check("and says when nothing matches", /Nobody in the list matches/.test(await page.textContent("#ban-list")));
  await page.fill("#ban-find", "");
  await page.click('#sheet button:has-text("Load more")');
  await page.waitForFunction(() => document.querySelectorAll("#ban-list .ban-row").length === 3);
  check("Load more adds the next page and the button goes", !(await page.$('#sheet button:has-text("Load more")')));
  const modsBefore = log.mods.length;
  await page.click('#ban-list .ban-row:has-text("Troll") button:has-text("Unban")');
  await settle(300);
  check("Unban sends the unban for that user and drops the row", log.mods.length === modsBefore + 1 && /unban/.test(JSON.stringify(log.mods.at(-1))) && /6001/.test(JSON.stringify(log.mods.at(-1))) && (await page.$$eval("#ban-list .ban-row", (r) => r.length)) === 2, JSON.stringify(log.mods.at(-1)));
  await page.click("#sheet-close");
  // The tab last used is remembered, but someone else's list can't be read.
  await page.evaluate(() => activate(tabs.get("yappa")));
  const toolsBefore = log.tools.filter((x) => x.includes("/banned")).length;
  await page.click("#modtools-btn");
  await page.waitForSelector(".modtools .modes-grid");
  check("in a channel you only moderate there's no Banned tab, and nothing asks for the list", !(await page.$('.modtools .browse-tabs button:has-text("Banned")')) && log.tools.filter((x) => x.includes("/banned")).length === toolsBefore);
  // Lists too long to fetch whole
  moreTools = true;
  await page.click('.modtools .browse-tabs button:has-text("Blocked terms")');
  await page.waitForSelector(".modtools .tool-row");
  check("a cut-off list of blocked terms says so", /More than \d+ blocked; only these are shown/.test(await page.textContent(".modtools .tool-body")));
  const keep = tools.unbans;
  tools.unbans = [{ id: "r9", userId: "7009", login: "waiter", name: "Waiter", text: "please", createdAt: new Date().toISOString(), status: "pending" }];
  await page.click('.modtools .browse-tabs button:has-text("Unbans")');
  await page.waitForSelector(".modtools .tool-card");
  check("so does a cut-off list of unban requests", /Only the first 1 are shown/.test(await page.textContent(".modtools .tool-body")) && (await page.textContent(".modtools .browse-tabs")).includes("Unbans (1+)"));
  tools.unbans = keep;
  moreTools = false;
  await page.click('.modtools .browse-tabs button:has-text("Chat modes")');
  await page.click("#sheet-close");
  await page.evaluate(() => { Object.assign(tabs.get("yappa"), { unbanIds: null, unbanCount: 0 }); closeTab(tabs.get("testuser")); renderInfo(); });
}

// =============== Mod tools: slow and failed answers, unusual chat modes, unban requests as they happen ===============
{
  const modTab = (name) => page.click(`#sheet .browse-tabs button:has-text("${name}")`);
  const modText = () => page.textContent("#sheet .modtools");
  // One channel's late answer, with another channel's panel open by then.
  await page.evaluate(() => { tabs.get("otherchan").isMod = true; activate(tabs.get("yappa")); });
  const [shieldWait, shieldGo] = gate();
  toolHook = async (u) => { if (u.pathname !== "/api/mod/shield") return null; const mine = u.searchParams.get("broadcaster_id") === "999"; if (mine) await shieldWait; return { json: { ok: true, active: mine } }; };
  await page.click("#modtools-btn");
  await modTab("Shield Mode");
  await page.click("#sheet-close");
  await page.evaluate(() => activate(tabs.get("otherchan")));
  await page.click("#modtools-btn");
  await page.waitForFunction(() => /Shield Mode is off/.test(document.getElementById("sheet").textContent));
  shieldGo();
  await settle(200);
  check("a late answer about one channel never shows in another channel's Mod tools", /#OtherChan/.test(await modText()) && /Shield Mode is off/.test(await modText()), await modText());
  await page.click("#sheet-close");
  await page.evaluate(() => { tabs.get("otherchan").isMod = false; activate(tabs.get("yappa")); });
  // A missing permission belongs to the tab that asked.
  const [termsWait, termsGo] = gate();
  toolHook = async (u) => { if (u.pathname !== "/api/mod/terms") return null; await termsWait; return { status: 403, json: { ok: false, error: "Reconnect Twitch to allow this.", needsScope: true } }; };
  await page.click("#modtools-btn");
  await modTab("Blocked terms");
  await modTab("Chat modes");
  termsGo();
  await settle(200);
  check("a missing permission is reported on its own tab only", !!(await page.$(".modtools .modes-grid")) && !(await page.$('.modtools a[href="/auth/login"]')));
  await page.click("#sheet-close");
  // A failed load.
  toolHook = async (u) => (u.pathname === "/api/mod/terms" ? { status: 502, json: { ok: false, error: "Couldn't load blocked terms." } } : null);
  await page.click("#modtools-btn");
  await modTab("Blocked terms");
  await page.waitForSelector('.modtools button:has-text("Try again")');
  const failedText = await modText();
  toolHook = null;
  await page.click('.modtools button:has-text("Try again")');
  await page.waitForSelector(".modtools .tool-row");
  check("a list that fails to load says why and can be tried again", /Couldn't load blocked terms/.test(failedText) && !/Loading/.test(failedText) && !/Couldn't load/.test(await modText()), failedText);
  // Load more, tapped twice (in your own channel, the only one with a Banned tab).
  await page.click("#sheet-close");
  await page.evaluate(() => openTab("testuser"));
  await page.waitForFunction(() => active && active.login === "testuser" && active.joined);
  await page.click("#modtools-btn");
  await modTab("Banned");
  await page.waitForSelector("#ban-list .ban-row");
  await page.evaluate(() => { const more = [...document.querySelectorAll("#sheet button")].find((b) => b.textContent === "Load more"); more.click(); more.click(); });
  await page.waitForFunction(() => document.querySelectorAll("#ban-list .ban-row").length >= 3);
  await settle(200);
  check("tapping Load more twice adds the page once", (await page.$$("#ban-list .ban-row")).length === 3);
  await modTab("Chat modes");
  await page.click("#sheet-close");
  await page.evaluate(() => { closeTab(tabs.get("testuser")); activate(tabs.get("yappa")); });
  // Lengths that aren't among the choices.
  const oldModes = { ...chatSettings };
  await page.evaluate(() => { const t = tabs.get("yappa"); window.__modes = t.settings; t.settings = { slow_mode: true, slow_mode_wait_time: 45, follower_mode: true, follower_mode_duration: 5 }; });
  await page.click("#modtools-btn");
  await modTab("Chat modes");
  const picked = await page.$$eval(".modes-grid select", (l) => l.map((x) => x.selectedOptions[0].textContent));
  check("a slow mode or followers-only length that isn't in the list is shown as it is", picked.join() === "45s,5 min", picked.join());
  await page.selectOption(".modes-grid select >> nth=0", { label: "Off" });
  await settle(200);
  check("...so it can be turned off", log.settings.at(-1).slow_mode === false, JSON.stringify(log.settings.at(-1)));
  Object.assign(chatSettings, oldModes);
  await page.evaluate(() => { tabs.get("yappa").settings = window.__modes; renderInfo(); });
  // Unban requests, with their tab open.
  const unbanEvent = (type, id) => cur().send(msg("notification", { subscription: { type: "channel.unban_request." + type }, event: { id, broadcaster_user_id: "999", user_id: "71" + id.slice(1), user_login: "asker" + id, user_name: "Asker" + id, text: "let me back", created_at: new Date().toISOString(), status: "approved" } }));
  const unbanState = () => page.evaluate(() => ({ cards: [...document.querySelectorAll(".modtools .tool-card b")].map((b) => b.textContent).join(), badge: document.getElementById("modtools-count").hidden ? "" : document.getElementById("modtools-count").textContent, tab: document.querySelector(".modtools .browse-tabs button.on")?.textContent }));
  tools.unbans = [{ id: "u5", userId: "715", login: "askeru5", name: "Askeru5", text: "sorry", createdAt: new Date().toISOString(), status: "pending" }];
  await modTab("Unbans");
  await page.waitForSelector(".modtools .tool-card");
  await page.focus(".modtools .tool-body input");
  await page.keyboard.type("wel");
  unbanEvent("create", "u6");
  await page.waitForFunction(() => document.querySelectorAll(".modtools .tool-card").length === 2);
  await page.keyboard.type("come");
  const u1 = await unbanState();
  check("a new unban request joins the open list, leaving the note you're typing alone", u1.cards === "Askeru5,Askeru6" && u1.badge === "2" && u1.tab === "Unbans (2)" && (await page.inputValue(".modtools .tool-body input")) === "welcome", JSON.stringify(u1));
  unbanEvent("resolve", "u5");
  unbanEvent("resolve", "u5");
  await page.waitForFunction(() => document.querySelectorAll(".modtools .tool-card").length === 1);
  const u2 = await unbanState();
  check("one answered by someone else leaves the list and the count (once)", u2.cards === "Askeru6" && u2.badge === "1", JSON.stringify(u2));
  await page.click("#sheet-close");
  unbanEvent("resolve", "u6");
  await settle(200);
  check("...also with the sheet closed", (await unbanState()).badge === "");
  tools.unbans = [];
}


// =============== channel info sheet and /user ===============
{
  await page.evaluate(() => activate(tabs.get("yappa")));
  await page.click("#live");
  await page.waitForSelector("#sheet [data-chaninfo] .ci-tags");
  const info = await page.evaluate(() => { const r = document.querySelector("#sheet [data-chaninfo]"); return { text: r.textContent, tags: [...r.querySelectorAll(".ci-tags .chip")].map((c) => c.textContent), flags: [...r.querySelectorAll(".ci-flags .chip")].map((c) => c.textContent), avatarShown: !r.querySelector(".ci-avatar").hidden, spark: !!r.querySelector("svg.sparkline") }; });
  check("tapping the live chip opens the channel info: tags, language, account, about", JSON.stringify(info.tags) === '["English","Coding","ChillVibes"]' && /Language/.test(info.text) && /Partner/.test(info.text) && /On Twitch since/.test(info.text) && /Come say hi/.test(info.text) && info.avatarShown, JSON.stringify(info));
  check("content labels and paid promotion are spelled out", JSON.stringify(info.flags) === '["Mature-rated game","Gambling","Paid promotion"]', JSON.stringify(info.flags));
  check("while live it still has the stats and the viewer graph", /Live for\s*3h/.test(info.text) && info.spark);
  check("it offers Clips and VODs and opening the channel on Twitch", !!(await page.$('#sheet button:has-text("Clips and VODs")')) && !!(await page.$('#sheet button:has-text("Open on Twitch")')));
  await shot("channel-info");
  await page.click('#sheet button:has-text("Clips and VODs")');
  await page.waitForSelector("#browse-modal:not([hidden])");
  check("Clips and VODs opens the browser for that channel", (await page.textContent("#browse-modal")).length > 0);
  await page.keyboard.press("Escape");
  // An offline channel has info too.
  await page.evaluate(() => { const t = tabs.get("otherchan"); t.stream = null; activate(t); });
  await page.click("#live");
  await page.waitForSelector("#sheet [data-chaninfo] .ci-tags");
  const off = await page.textContent("#sheet [data-chaninfo]");
  check("an offline channel's info says so and has no live numbers", /Offline right now/.test(off) && !/Live for/.test(off) && /Last category/.test(off));
  await page.keyboard.press("Escape");

  // /user
  await page.evaluate(() => activate(tabs.get("yappa")));
  await page.fill("#message", "/user @SomeBody");
  await page.press("#message", "Enter");
  await page.waitForSelector("#sheet .card-head");
  check("/user opens that person's card without needing a message from them", /Somebody/.test(await page.textContent("#sheet .card-head")) && log.lookups.at(-1) === "somebody" && log.sent.at(-1) !== "/user @SomeBody");
  await page.keyboard.press("Escape");
  await page.evaluate(async () => { const t = active, b = t.broadcaster; t.broadcaster = null; try { await toolsLookupUser(t, "somebody"); await new Promise((ok) => setTimeout(ok, 50)); } finally { t.broadcaster = b; } });
  const early = await page.textContent("#sheet");
  check("someone can be looked up before the channel has joined", /Somebody/.test(early) && /Account created/.test(early) && !/Loading/.test(early), early.slice(0, 160));
  await page.keyboard.press("Escape");
  await page.fill("#message", "/whois nobodyhere");
  await page.press("#message", "Enter");
  await page.waitForFunction(() => document.querySelector(".messages:not([hidden])").textContent.includes("No Twitch user named nobodyhere"));
  check("an unknown name is reported in chat", true);
  await page.fill("#message", "/user");
  await page.press("#message", "Enter");
  check("without a name it shows the usage", (await page.textContent(".messages:not([hidden])")).includes("Usage: /user <name>"));
}


// =============== Settings: diagnostics ===============
{
  streamsFail = true;
  await page.evaluate(() => api("/api/streams?ids=1"));
  streamsFail = false;
  await openSettingsUI();
  await page.waitForSelector("#sheet .diag-grid");
  const d = await page.textContent("#sheet .diag");
  check("Diagnostics shows the server version, who you're signed in as and the token's state", /abc123de/.test(d) && /@testuser/.test(d) && /good for about \d+ more minutes/.test(d), d.slice(0, 300));
  check("it counts the permissions and lists the missing ones with what they're for", /5 of 28 granted; 23 missing/.test(d) && /clips:edit/.test(d) && /creating clips/.test(d) && !!(await page.$('#sheet .diag a[href="/auth/login"]')), d.slice(0, 400));
  check("recent problems lists a failed request", /\/api\/streams/.test(await page.textContent("#sheet .diag-errors")) && /502/.test(await page.textContent("#sheet .diag-errors")));
  await page.evaluate(() => { window.__clip = null; navigator.clipboard.writeText = async (t) => { window.__clip = t; }; });
  await page.click('#sheet button:has-text("Copy diagnostics")');
  await settle(100);
  const copied = await page.evaluate(() => window.__clip);
  check("Copy diagnostics copies a plain-text report without secrets", /^Yappa diagnostics/.test(copied) && /Missing permissions: .*clips:edit/.test(copied) && /\/api\/streams 502/.test(copied) && !/token":|secret/i.test(copied), copied && copied.slice(0, 200));
  check("startup timings now live in Diagnostics", await page.$eval('#sheet details[data-group="diag"]', (g) => /Startup timings/.test(g.textContent)));
  await shot("diagnostics");
  await page.keyboard.press("Escape");
}


// =============== moderator presets: timeout lengths, message-menu timeout, reasons ===============
{
  await page.evaluate(() => activate(tabs.get("yappa")));
  await openSettingsUI();
  await page.waitForSelector("#sheet .mod-presets");
  const chips = () => page.$$eval("#sheet .mod-presets .chip", (c) => c.map((x) => x.textContent.replace("×", "")));
  check("the quick timeout lengths start as 1m, 10m, 1h, 1d", JSON.stringify(await chips()) === '["1m","10m","1h","1d"]', JSON.stringify(await chips()));
  const lenIn = '#sheet .mod-presets input[placeholder^="Add a length"]';
  await page.fill(lenIn, "30s");
  await page.click('#sheet .mod-presets .rule-form button:has-text("Add") >> nth=0');
  check("a length can be added, and they stay in order", JSON.stringify(await chips()) === '["30s","1m","10m","1h","1d"]', JSON.stringify(await chips()));
  await page.fill(lenIn, "abc");
  await page.click('#sheet .mod-presets .rule-form button:has-text("Add") >> nth=0');
  check("nonsense is refused with a hint", /between 1 second and 2 weeks/.test(await page.textContent("#sheet .mod-presets")) && (await chips()).length === 5);
  await page.fill(lenIn, "3w");
  await page.click('#sheet .mod-presets .rule-form button:has-text("Add") >> nth=0');
  check("so is anything longer than Twitch's 2 weeks", (await chips()).length === 5);
  await page.click('#sheet .mod-presets .chip:has-text("1d") .chip-x');
  check("a length can be removed", JSON.stringify(await chips()) === '["30s","1m","10m","1h"]');
  await page.fill('#sheet .mod-presets input[placeholder^="Add a reason"]', "Spam");
  await page.click('#sheet .mod-presets .rule-form button:has-text("Add") >> nth=1');
  check("a reason can be added", await page.evaluate(() => JSON.stringify(settings.modPresets.reasons) === '["Spam"]'));
  await page.selectOption("#sheet .mod-presets select", "3600");
  check("the message menu's timeout length is chosen from the lengths", await page.evaluate(() => settings.modPresets.messageTimeout === 3600));
  await shot("mod-presets");
  await page.keyboard.press("Escape");

  // The user card uses them.
  await page.evaluate(() => document.querySelector('li[data-id="mu5"] .name').click());
  await page.waitForSelector("#sheet .card-actions");
  const btns = await page.$$eval("#sheet .card-actions button", (b) => b.map((x) => x.textContent));
  check("the user card's timeout buttons follow the presets", btns.includes("Timeout 30s") && btns.includes("Timeout 1h") && !btns.includes("Timeout 1d"), JSON.stringify(btns));
  await page.selectOption("#sheet .reason-select", "Spam");
  await page.click('#sheet .card-actions button:has-text("Timeout 30s")');
  await settle(200);
  check("a picked reason goes with the timeout", /"duration":30/.test(JSON.stringify(log.mods.at(-1))) && /"reason":"Spam"/.test(JSON.stringify(log.mods.at(-1))), JSON.stringify(log.mods.at(-1)));
  await page.evaluate(() => document.querySelector('li[data-id="mu5"] .name').click());
  await page.waitForSelector("#sheet .card-actions");
  await page.click('#sheet .card-actions button:has-text("Timeout 1m")');
  await settle(200);
  check("with no reason picked none is sent", !/reason/.test(JSON.stringify(log.mods.at(-1))), JSON.stringify(log.mods.at(-1)));
  await page.evaluate(() => document.querySelector('li[data-id="mu5"] .name').click());
  await page.waitForSelector("#sheet .card-actions");
  await page.selectOption("#sheet .reason-select", "Spam");
  await page.click('#sheet .card-actions button:text-is("Ban")');
  await settle(200);
  check("a ban takes the reason too", /"action":"ban"/.test(JSON.stringify(log.mods.at(-1))) && /"reason":"Spam"/.test(JSON.stringify(log.mods.at(-1))), JSON.stringify(log.mods.at(-1)));
  // The message menu.
  await page.tap('li[data-id="mu5"] .body');
  await page.hover('li[data-id="mu5"] .actions button:has-text("Timeout")');
  check("the message menu's Timeout says how long it is", (await page.getAttribute('li[data-id="mu5"] .actions button:has-text("Timeout")', "title")) === "Time out for 1h");
  await page.click('li[data-id="mu5"] .actions button:has-text("Timeout")');
  await settle(200);
  check("...and uses that length", /"duration":3600/.test(JSON.stringify(log.mods.at(-1))), JSON.stringify(log.mods.at(-1)));
  await page.evaluate(() => { settings.modPresets = { timeouts: [60, 600, 3600, 86400], messageTimeout: 600, reasons: [] }; saveSettings(); });
  check("a damaged saved value falls back to the defaults", await page.evaluate(() => { settings.modPresets = { timeouts: "x", messageTimeout: -5, reasons: [1, "  ", "ok"] }; const p = modPresets(); settings.modPresets = { timeouts: [60, 600, 3600, 86400], messageTimeout: 600, reasons: [] }; return p.timeouts.length === 4 && p.messageTimeout === 600 && JSON.stringify(p.reasons) === '["ok"]'; }));
}


// =============== quick switcher ===============
{
  await page.evaluate(() => activate(tabs.get("yappa")));
  await page.evaluate(() => document.getElementById("message").focus());
  await page.keyboard.press("Control+k");
  await page.waitForSelector(".switcher input");
  check("Ctrl+K opens the quick switcher with the search focused", await page.evaluate(() => document.activeElement === document.querySelector(".switcher input")));
  await page.keyboard.type("oth");
  const first = await page.textContent(".switcher .sw-row.on .sw-label");
  check("typing finds an open tab", first === "#OtherChan", first);
  await page.keyboard.press("Enter");
  check("Enter goes there, closes the switcher and gives focus back", (await page.evaluate(() => active.login)) === "otherchan" && !(await page.$(".switcher")) && await page.evaluate(() => document.activeElement === document.getElementById("message")));
  await page.keyboard.press("Control+k");
  await page.keyboard.type("svid");
  check("letters in order are enough (svid → Settings: Video)", (await page.textContent(".switcher .sw-row.on .sw-label")) === "Settings: Video");
  await page.keyboard.press("Enter");
  await page.waitForSelector('#sheet details[data-group="video"][open]');
  check("a settings entry opens that section", await page.isVisible('#sheet button:has-text("Native (HLS)")'));
  await page.keyboard.press("Escape");
  await page.evaluate(() => { following = null; followingAt = 0; }); // (an earlier test left a different list cached)
  await page.keyboard.press("Control+k");
  await page.keyboard.type("zeta");
  await page.waitForFunction(() => [...document.querySelectorAll(".switcher .sw-label")].some((l) => l.textContent === "#ZetaChan"));
  check("followed channels you haven't opened are offered", (await page.$$eval(".switcher .sw-label", (l) => l.map((x) => x.textContent))).includes("#ZetaChan"));
  await page.keyboard.press("Control+a");
  ids.quickchan = "557";
  await page.keyboard.type("quickchan");
  const opts = await page.$$eval(".switcher .sw-label", (l) => l.map((x) => x.textContent));
  check("any channel name can be opened, and anyone looked up", opts.includes("Open channel quickchan") && opts.includes("Look up @quickchan"), JSON.stringify(opts));
  await page.keyboard.press("ArrowDown");
  check("the arrow keys move the highlight", (await page.textContent(".switcher .sw-row.on .sw-label")) === "Look up @quickchan");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => tabs.has("quickchan"));
  check("Enter on a channel opens it as a tab", await page.evaluate(() => active.login === "quickchan"));
  await page.evaluate(() => closeTab(tabs.get("quickchan")));
  await page.evaluate(() => activate(tabs.get("yappa")));
  await page.keyboard.press("Control+k");
  await page.keyboard.type("mod to");
  check("moderator actions show up in channels you moderate", (await page.$$eval(".switcher .sw-label", (l) => l.map((x) => x.textContent))).includes("Mod tools"));
  await page.keyboard.press("Control+a");
  await page.keyboard.type("zzzzqqq1");
  check("a name that matches nothing still offers to open it as a channel", /Open channel zzzzqqq1/.test(await page.textContent(".switcher-list")));
  await page.keyboard.press("Escape");
  check("Escape closes it", !(await page.$(".switcher")));
  await page.keyboard.press("Control+k");
  await page.keyboard.press("Control+k");
  check("Ctrl+K again closes it", !(await page.$(".switcher")));
  await page.evaluate(() => { window.__active = active; active = null; });
  await page.keyboard.press("Control+k");
  await page.keyboard.type("quickchan");
  const noTab = await page.$$eval(".switcher .sw-label", (l) => l.map((x) => x.textContent));
  await page.keyboard.press("Escape");
  await page.evaluate(() => { active = window.__active; });
  check("with no channel open, looking someone up isn't offered (their card needs one)", noTab.includes("Open channel quickchan") && !noTab.some((x) => /Look up/.test(x)), JSON.stringify(noTab));
  // By touch.
  await page.keyboard.press("Control+k");
  await page.keyboard.type("mentions");
  await page.tap('.switcher .sw-row:has-text("Mentions")');
  await settle(300);
  check("tapping an entry opens its sheet, and the same tap doesn't close it", !(await page.$(".switcher")) && await page.evaluate(() => !document.getElementById("sheet").hidden && !!document.querySelector("#sheet [data-mentions]")));
  await page.keyboard.press("Escape");
  const spot = await page.$eval("#emote-btn", (b) => { const q = b.getBoundingClientRect(); return [q.left + q.width / 2, q.top + q.height / 2]; });
  await page.keyboard.press("Control+k");
  await page.touchscreen.tap(...spot);
  await settle(300);
  check("tapping outside only closes the switcher", !(await page.$(".switcher")) && await page.$eval("#picker", (n) => n.hidden));
  const touch = await ctx.newCDPSession(page);
  const swipeUp = async (sel) => {
    const q = await page.$eval(sel, (n) => { const b = n.getBoundingClientRect(); return { x: b.left + 60, y: b.top + b.height / 2 }; });
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [q] });
    for (let i = 1; i <= 8; i++) { await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: q.x, y: q.y - i * 10 }] }); await sleep(16); }
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await settle(300);
  };
  await page.setViewportSize({ width: 390, height: 420 });
  await page.keyboard.press("Control+k");
  await page.waitForSelector(".switcher .sw-row");
  await swipeUp(".switcher .sw-row >> nth=2");
  check("swiping the switcher's list scrolls it instead of choosing", (await page.$eval(".switcher-list", (l) => l.scrollTop).catch(() => -1)) > 0);
  await page.evaluate(() => { [...document.querySelectorAll(".switcher .sw-row")].find((l) => /Mentions|Settings/.test(l.textContent))?.click(); });
  check("a plain click (assistive technology) chooses too", !(await page.$(".switcher")));
  await page.evaluate(() => closeSheet());
  // The suggestion list under the message box, the same way.
  await page.evaluate(() => { for (let i = 0; i < 12; i++) active.ext.set("zebra" + i + "Zz", { url: "https://cdn.7tv.app/emote/Z", source: "7TV" }); composer.setText(""); composer.focus(); });
  await page.keyboard.type("zeb");
  await page.waitForSelector("#suggest .row");
  await swipeUp("#suggest .row >> nth=2");
  const swiped = await page.evaluate(() => ({ text: composer.getText(), open: !document.getElementById("suggest").hidden, top: document.getElementById("suggest").scrollTop }));
  check("swiping the suggestions scrolls them instead of inserting one", swiped.text === "zeb" && swiped.open && swiped.top > 0, JSON.stringify(swiped));
  await page.evaluate(() => { document.getElementById("suggest").scrollTop = 0; });
  await page.tap("#suggest .row >> nth=1");
  check("a tap inserts one and keeps the message box focused", await page.evaluate(() => /^zebra\d+Zz $/.test(composer.getText()) && document.activeElement === document.getElementById("message")), await page.evaluate(() => composer.getText()));
  await page.evaluate(() => { for (let i = 0; i < 12; i++) active.ext.delete("zebra" + i + "Zz"); composer.setText(""); document.activeElement.blur(); });
  await page.setViewportSize({ width: 390, height: 760 });
  await settle(200);
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Quick switcher")');
  check("the account menu opens it too (for touch screens)", !!(await page.$(".switcher")));
  await shot("quick-switcher");
  await page.keyboard.press("Escape");
}


// =============== focus mode ===============
{
  await page.evaluate(() => activate(tabs.get("yappa")));
  const vis = () => page.evaluate(() => Object.fromEntries(["header", "#infobar", "#footer", ".tabs", ".messages:not([hidden])", "#focus-exit"].map((q) => { const n = document.querySelector(q); return [q, !!n && !n.hidden && getComputedStyle(n).display !== "none"]; })));
  const before = await vis();
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await page.keyboard.press("Alt+f");
  const on = await vis();
  check("Alt+F hides the header, info bar and message box, leaving the tabs and the chat", before.header && before["#infobar"] && before["#footer"] && !on.header && !on["#infobar"] && !on["#footer"] && on[".tabs"] && on[".messages:not([hidden])"], JSON.stringify([before, on]));
  check("a button to leave is shown", on["#focus-exit"]);
  await shot("focus-mode");
  await page.click("#focus-exit");
  const off = await vis();
  check("it brings everything back", off.header && off["#infobar"] && off["#footer"] && !off["#focus-exit"]);
  await page.keyboard.press("Alt+f");
  await page.keyboard.press("Escape");
  check("Escape leaves it too", (await vis())["#footer"]);
  await page.keyboard.press("Alt+f");
  await page.keyboard.press("Alt+m");
  await page.waitForSelector("#sheet [data-mentions]");
  await page.keyboard.press("Escape");
  const still = await vis();
  await page.keyboard.press("Escape");
  check("with a sheet open, Escape closes that first and focus mode only the next time", !still["#footer"] && await page.$eval("#sheet", (n) => n.hidden) && (await vis())["#footer"]);
  await page.keyboard.press("Control+k");
  await page.keyboard.type("focus");
  await page.keyboard.press("Enter");
  check("the quick switcher can turn it on", !(await vis())["#footer"]);
  await page.keyboard.press("Control+k");
  await page.keyboard.type("focus");
  check("...and the entry then says Leave focus mode", /Leave focus mode/.test(await page.textContent(".switcher .sw-row.on .sw-label")));
  await page.keyboard.press("Enter");
  check("choosing it leaves focus mode", (await vis())["#footer"]);
}


// =============== auto-translate foreign messages (per channel) ===============
{
  await page.evaluate(() => activate(tabs.get("yappa")));
  const cid = await page.evaluate(() => active.broadcaster.id);
  // No built-in translator (this Chromium has real ones; take them away): the option is there but can't be switched on.
  await page.evaluate(() => { delete self.LanguageDetector; delete self.Translator; });
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Settings for #")');
  await page.waitForSelector("#sheet [data-chansettings]");
  check("without a built-in translator the option is off and explains why", await page.$eval('#sheet [data-chansettings] input[type=checkbox]', (c) => c.disabled && !c.checked) && /no built-in translator/.test(await page.textContent("#sheet [data-chansettings]")));
  await page.keyboard.press("Escape");
  // With one.
  await page.evaluate(() => {
    self.LanguageDetector = { create: async () => (window.__detectors = (window.__detectors || 0) + 1, { detect: async (t) => [{ detectedLanguage: /bonjour|merci/i.test(t) ? "fr" : "en" }] }) };
    self.Translator = { create: async (o) => ({ translate: async (t) => "[" + o.sourceLanguage + ">" + o.targetLanguage + "] " + t }) };
  });
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Settings for #")');
  await page.waitForSelector("#sheet [data-chansettings]");
  check("with one the option can be turned on", await page.$eval('#sheet [data-chansettings] input[type=checkbox]', (c) => !c.disabled));
  await page.check('#sheet [data-chansettings] input[type=checkbox]');
  check("it's a per-channel setting", await page.evaluate(() => settings.channels.yappa && settings.channels.yappa.autoTranslate === true));
  check("switching it on readies the language detector while the tap allows it", (await page.evaluate(() => window.__detectors)) === 1);
  await shot("auto-translate");
  await page.keyboard.press("Escape");
  const say = async (id, user, uid, text) => { cur().send(chat(cid, id, user, uid, text)); await page.waitForSelector(`li[data-id="${id}"]`, { state: "attached" }); await settle(250); };
  await say("tr1", "Pierre", "9901", "Bonjour tout le monde, merci d'être là");
  await page.waitForSelector('li[data-id="tr1"] .translation');
  check("a foreign message gets its translation under it", /\[fr>\w+\] Bonjour tout le monde/.test(await page.textContent('li[data-id="tr1"] .translation')));
  await say("tr2", "Sam", "9902", "This is already in English, thanks");
  check("a message in your own language is left alone", (await page.$$('li[data-id="tr2"] .translation')).length === 0);
  await say("tr3", "Pierre", "9901", "Bonjour!");
  check("short messages are skipped", (await page.$$('li[data-id="tr3"] .translation')).length === 0);
  await say("tr4", "TestUser", "111", "Bonjour tout le monde, merci d'être là");
  check("your own messages aren't translated", (await page.$$('li[data-id="tr4"] .translation')).length === 0);
  await page.evaluate(() => { settings.channels.yappa.autoTranslate = undefined; saveSettings(); });
  await say("tr5", "Pierre", "9901", "Bonjour tout le monde, merci d'être là");
  check("with it off nothing is translated", (await page.$$('li[data-id="tr5"] .translation')).length === 0);
  // A language that isn't on this device yet: the browser only fetches it after a tap, so a line offers that.
  await page.evaluate(() => {
    settings.channels.yappa = { autoTranslate: true };
    window.__tapped = false;
    self.Translator = { create: async () => { if (!window.__tapped) throw new DOMException("needs a gesture", "NotAllowedError"); return { translate: async (t) => "ready " + t }; } };
  });
  await say("tr6", "Pierre", "9901", "Bonjour tout le monde, merci d'être là");
  await say("tr7", "Pierre", "9901", "Bonjour encore à tout le monde");
  const offers = await page.$$eval(".translate-offer", (l) => l.map((x) => x.textContent));
  check("a language the browser must fetch first is offered once, with a button", offers.length === 1 && /Some messages here are in French/.test(offers[0]), JSON.stringify(offers));
  // The line scrolls off and is trimmed in a busy chat: the next foreign message brings it back.
  await page.evaluate(() => document.querySelector(".translate-offer").remove());
  await say("tr6b", "Pierre", "9901", "Bonjour de nouveau à tout le monde");
  check("an offer that was trimmed from the chat is made again", (await page.$$(".translate-offer button")).length === 1);
  // Switching the option off and on starts over: the old line goes, a fresh one comes with the next message.
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Settings for #")');
  await page.waitForSelector("#sheet [data-chansettings]");
  await page.uncheck('#sheet [data-chansettings] input[type=checkbox]');
  await page.check('#sheet [data-chansettings] input[type=checkbox]');
  await page.keyboard.press("Escape");
  const cleared = (await page.$$(".translate-offer")).length;
  await say("tr6c", "Pierre", "9901", "Bonjour à toutes et à tous");
  check("switching the option on again replaces an unanswered offer with a fresh one", cleared === 0 && (await page.$$eval("li", (l) => l.filter((x) => x.dataset.id === "tr6c" || x.classList.contains("translate-offer")).map((x) => x.dataset.id || "offer"))).join() === "tr6c,offer", String(cleared));
  await page.evaluate(() => { window.__tapped = true; });
  await page.click(".translate-offer button");
  await page.waitForFunction(() => /ready for new messages/.test(document.querySelector(".translate-offer").textContent));
  await say("tr8", "Pierre", "9901", "Bonjour une dernière fois, merci");
  check("...and after that tap new messages are translated", (await page.$$('li[data-id="tr8"] .translation')).length === 1 && (await page.$$(".translate-offer")).length === 1);
  await page.evaluate(() => { delete settings.channels.yappa; saveSettings(); delete self.LanguageDetector; delete self.Translator; });
}


// =============== accessibility: high-contrast theme, tabs, sheets, unnamed controls ===============
{
  const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
  const rgbOf = (css) => page.evaluate((c) => { const p = document.createElement("div"); p.style.color = c; document.body.appendChild(p); const v = getComputedStyle(p).color.match(/\d+/g).slice(0, 3).map(Number); p.remove(); return v; }, css);
  // ---- high contrast ----
  await page.evaluate(() => { settings.theme = "contrast"; saveSettings(); });
  check("High contrast sets its own theme", await page.evaluate(() => document.documentElement.dataset.theme === "contrast" && getComputedStyle(document.body).backgroundColor === "rgb(0, 0, 0)" && document.querySelector('meta[name="theme-color"]').content === "#000000"));
  const vars = Object.fromEntries(await Promise.all(["--bg", "--text", "--muted", "--link", "--accent", "--err-text", "--ok-text", "--live-text", "--mod"].map(async (v) => [v, await rgbOf(await page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), v))])));
  const white = [255, 255, 255];
  const r = { text: ratio(vars["--text"], vars["--bg"]), muted: ratio(vars["--muted"], vars["--bg"]), link: ratio(vars["--link"], vars["--bg"]), err: ratio(vars["--err-text"], vars["--bg"]), ok: ratio(vars["--ok-text"], vars["--bg"]), live: ratio(vars["--live-text"], vars["--bg"]), onAccent: ratio(white, vars["--accent"]), onMod: ratio(white, vars["--mod"]), accentOnBg: ratio(vars["--accent"], vars["--bg"]) };
  check("its text colors are at least 7:1 on black, white-on-accent and white-on-MOD at least 4.5:1, the accent 3:1 on black", r.text >= 7 && r.muted >= 7 && r.link >= 7 && r.err >= 7 && r.ok >= 7 && r.live >= 7 && r.onAccent >= 4.5 && r.onMod >= 4.5 && r.accentOnBg >= 3, JSON.stringify(r));
  await shot("high-contrast");
  await page.evaluate(() => { settings.theme = "dark"; saveSettings(); });
  // The device's own contrast preference with "Match device".
  await page.emulateMedia({ contrast: "more" });
  await page.evaluate(() => { settings.theme = "system"; saveSettings(); });
  check("\"Match device\" follows the device's more-contrast setting", await page.evaluate(() => document.documentElement.dataset.theme) === "contrast");
  await page.emulateMedia({ contrast: "no-preference" });
  await settle(100);
  check("...and goes back when it's switched off", await page.evaluate(() => document.documentElement.dataset.theme === (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark")));
  await page.evaluate(() => { settings.theme = "dark"; saveSettings(); });

  // ---- tabs and chat as a screen reader sees them ----
  await page.evaluate(() => activate(tabs.get("yappa")));
  const sem = await page.evaluate(() => ({
    list: document.getElementById("tabs").getAttribute("role"),
    roles: [...document.querySelectorAll("#tabs button[role=tab]")].map((b) => [b.getAttribute("aria-selected"), b.getAttribute("aria-label")]),
    log: (() => { const l = document.querySelector(".messages:not([hidden])"); return [l.getAttribute("role"), l.getAttribute("aria-label"), l.getAttribute("aria-live"), l.getAttribute("aria-relevant")]; })(),
  }));
  check("the tab bar is a tab list; the open tab is the selected one", sem.list === "tablist" && sem.roles.filter(([sel]) => sel === "true").length === 1 && /^Yappa, live, [\d,]+ viewers, you moderate this channel/.test(sem.roles[0][1]), JSON.stringify(sem.roles));
  check("each tab's name carries its state (unread, mentions, connecting)", await page.evaluate(() => { const t = tabs.get("otherchan"); const old = [t.unread, t.mentioned]; t.unread = 3; t.mentioned = true; updateTabEl(t); const label = t.tabEl.btn.getAttribute("aria-label"); t.unread = old[0]; t.mentioned = old[1]; updateTabEl(t); return /3 unread, you were mentioned/.test(label); }));
  check("a chat is a labelled log that announces only additions", sem.log[0] === "log" && sem.log[1] === "Chat in #yappa" && sem.log[2] === "polite" && sem.log[3] === "additions", JSON.stringify(sem.log));
  await page.evaluate(() => { settings.announce = false; saveSettings(); });
  check("Settings can stop screen readers announcing every message (per device)", await page.evaluate(() => [...document.querySelectorAll(".messages")].every((l) => l.getAttribute("aria-live") === "off") && !("announce" in syncBlob().settings)));
  await page.evaluate(() => { settings.announce = true; saveSettings(); });
  check("announcing is back on", await page.evaluate(() => [...document.querySelectorAll(".messages")].every((l) => l.getAttribute("aria-live") === "polite")));
  check("errors, the ended sign-in and the slow-mode status are live regions", await page.evaluate(() => document.getElementById("error").getAttribute("role") === "alert" && document.getElementById("send-error").getAttribute("role") === "alert" && document.getElementById("slow-status").getAttribute("role") === "status" && document.getElementById("expired").getAttribute("role") === "alert"));

  // ---- the sheet takes focus, keeps it, and gives it back ----
  await page.focus("#profile-btn");
  await openSettingsUI({ expand: false });
  check("opening a sheet moves focus into it and names it", await page.evaluate(() => document.getElementById("sheet").contains(document.activeElement) && document.querySelector("#sheet .sheet").getAttribute("aria-label") === "Settings"));
  for (let i = 0; i < 30; i++) await page.keyboard.press("Tab");
  check("Tab stays inside the sheet", await page.evaluate(() => document.getElementById("sheet").contains(document.activeElement)));
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+Tab");
  check("so does Shift+Tab", await page.evaluate(() => document.getElementById("sheet").contains(document.activeElement)));
  await page.keyboard.press("Escape");
  check("closing it gives focus back", await page.evaluate(() => document.activeElement === document.getElementById("profile-btn")));

  // ---- every control has a name ----
  const unnamed = () => page.evaluate(() => {
    const visible = (n) => n.getClientRects().length && getComputedStyle(n).visibility !== "hidden" && !n.closest("[hidden]");
    const named = (n) => {
      if (n.getAttribute("aria-label") || n.getAttribute("aria-labelledby") || n.title) return true;
      if (n.matches("[role=dialog], [role=group], [role=listbox], [role=menu], [role=log], iframe")) return false; // (their contents don't name them)
      if (n.matches("input, select, textarea")) return !!(n.labels && n.labels.length) || !!n.placeholder || !!n.closest("label");
      return !!(n.textContent || "").trim() || !!n.querySelector("img[alt]:not([alt=''])");
    };
    return [...document.querySelectorAll("button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button], [role=textbox], [role=tab], [role=dialog], [role=group], [role=listbox], [role=option], [role=menu], [role=menuitem], [role=combobox], [role=log], iframe")]
      .filter(visible).filter((n) => !named(n)).map((n) => n.tagName.toLowerCase() + (n.type ? "[" + n.type + "]" : "") + (n.id ? "#" + n.id : "") + (n.className ? "." + String(n.className).split(" ")[0] : "") + " in " + ((n.closest("[class*=set-item], .row, .rule-form") || {}).textContent || "").slice(0, 30));
  });
  const main = await unnamed();
  check("every visible control on the main screen has a name", main.length === 0, JSON.stringify(main));
  await openSettingsUI();
  const inSettings = await unnamed();
  check("...and in Settings", inSettings.length === 0, JSON.stringify(inSettings));
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.querySelector('li[data-id="mu5"] .name').click());
  await page.waitForSelector("#sheet .card-actions");
  const inCard = await unnamed();
  check("...and on a user card", inCard.length === 0, JSON.stringify(inCard));
  await page.keyboard.press("Escape");
  await page.click("#modtools-btn");
  await page.waitForSelector("#sheet [data-modtools]");
  const inMod = await unnamed();
  check("...and in the mod tools", inMod.length === 0, JSON.stringify(inMod));
  await page.keyboard.press("Escape");
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .bcard");
  const inClips = await unnamed();
  await page.click("#browse-body .bcard");
  inClips.push(...await unnamed());
  check("...and in Clips & VODs and its player", inClips.length === 0, JSON.stringify(inClips));
  await page.keyboard.press("Escape");
  await page.click("#profile-btn");
  const inMenus = await unnamed();
  await page.keyboard.press("Escape");
  await page.click("#emote-btn");
  await page.waitForSelector("#picker-list button");
  inMenus.push(...await unnamed());
  await page.click("#emote-btn");
  await page.focus("#channel");
  await page.waitForSelector("#follow-list .fl-row");
  inMenus.push(...await unnamed());
  check("...and in the account menu, the emote picker and the list of channels", inMenus.length === 0, JSON.stringify(inMenus));
  await page.keyboard.press("Escape");
}

// =============== accessibility: the keyboard, windows, lists, contrast and small screens ===============
{
  const at = (fn, arg) => page.evaluate(fn, arg);
  const focused = () => at(() => { const n = document.activeElement; return n.dataset.id || n.id || n.textContent.trim().slice(0, 30) || n.tagName; });
  const press = async (...keys) => { for (const k of keys) await page.keyboard.press(k); };
  await at(() => { activate(tabs.get("yappa")); composer.setText(""); setReply(null); });
  const say = (id, text, extra) => cur().send(chat("999", id, "RowPerson" + id, "81" + id.slice(-1), text, extra));
  const emote = (id, name) => ({ type: "emote", text: name, emote: { id, owner_id: "0" } });
  for (let i = 1; i <= 6; i++) say("row" + i, "message number " + i, i === 5 ? { fragments: [emote("25", "Kappa"), { type: "text", text: " and " }, emote("26", "Keepo")] } : {});
  await page.waitForSelector('li[data-id="row6"]');

  // ---- messages ----
  await page.focus("#emote-btn");
  let stops = [];
  for (let i = 0; i < 40; i++) { await press("Shift+Tab"); const f = await at(() => { const n = document.activeElement; return { row: n.matches(".msg"), id: n.dataset.id || n.id || n.tagName, bar: !!n.closest("header") }; }); stops.push(f); if (f.bar) break; }
  check("the chat is one Tab stop, on the newest message", stops.filter((x) => x.row).length === 1 && stops.find((x) => x.row).id === "row6" && !stops.some((x) => /^chat-/.test(x.id)), JSON.stringify(stops));
  await page.focus("#emote-btn");
  for (let i = 0; i < 40 && (await focused()) !== "row6"; i++) await press("Shift+Tab");
  await press("ArrowUp", "ArrowUp");
  check("the arrow keys go from message to message", (await focused()) === "row4", await focused());
  const before = await at(() => active.list.scrollTop);
  say("row7", "arrives meanwhile");
  await page.waitForSelector('li[data-id="row7"]');
  check("a new message neither moves the focus nor scrolls", (await focused()) === "row4" && (await at(() => active.list.scrollTop)) === before);
  await press("ArrowDown", "Enter");
  const bar = await at(() => { const n = document.activeElement; const b = n.closest(".actions"); return { on: n.textContent, all: b && [...b.children].map((x) => x.textContent).join(), shown: !!b && b.getClientRects().length > 0 }; });
  check("Enter opens the message's buttons, with its emotes among them", bar.on === "Reply" && bar.shown && bar.all === "Reply,User,Emotes,Save,Translate,Delete,Timeout,Ban", JSON.stringify(bar));
  await press("ArrowRight", "ArrowRight", "Enter");
  const tip = () => at(() => { const t = document.querySelector(".emote-tip"); return t && { name: t.querySelector(".et-name").textContent, role: t.getAttribute("role"), label: t.getAttribute("aria-label"), in: t.contains(document.activeElement) }; });
  const t1 = await tip();
  await page.focus('.emote-tip button:has-text("Next emote")');
  await press("Enter");
  const t2 = await tip();
  await press("Escape");
  check("its emotes are explained one after another, and Escape goes back to the message", t1 && t1.name === "Kappa" && t1.in && t1.role === "dialog" && /^Emote Kappa, Twitch/.test(t1.label) && t2.name === "Keepo" && t2.in && !(await tip()) && (await focused()) === "row5", JSON.stringify([t1, t2, await focused()]));
  await press("Enter", "ArrowRight", "Enter");
  await page.waitForSelector("#sheet .card-name");
  check("the User button opens the person's card", (await page.textContent("#sheet .card-name")) === "RowPersonrow5" && await at(() => document.getElementById("sheet").contains(document.activeElement)));
  await press("Escape");
  check("...and closing it returns to the message", (await focused()) === "row5", await focused());
  const mods = log.mods.length;
  await press("ArrowUp", "Enter");
  await page.focus('li[data-id="row4"] .actions button:has-text("Delete")');
  await press("Enter");
  await settle(200);
  check("a moderator can delete a message from the keyboard, and stays on it", log.mods.length === mods + 1 && log.mods.at(-1).action === "delete" && log.mods.at(-1).message_id === "row4" && (await focused()) === "row4", JSON.stringify(log.mods.at(-1)));
  await at(() => { const r = tabs.get("yappa").list.querySelector('[data-id="row4"]'); setHidden({ id: r.dataset.user, name: "x" }, true); });
  const moved = [await focused(), await at(() => document.querySelectorAll('#chat-yappa [tabindex="0"]').length)];
  check("when that message is hidden, the next one takes over", moved[0] === "row5" && moved[1] === 1, JSON.stringify(moved));
  await at(() => setHidden({ id: "814", name: "x" }, false));
  await at(() => { const l = active.list; const n = [...l.children].indexOf(active.row); dropOldest(active, n + 1); });
  check("...and when it is trimmed away", (await focused()) === "row6", await focused());
  await press("Enter", "Escape");
  check("Escape closes the buttons first", (await focused()) === "row6" && !(await page.$(".msg.selected")));
  await press("Enter", "Enter");
  check("Reply starts a reply", await at(() => replyTo && replyTo.id === "row6"));
  await at(() => setReply(null));
  await at(() => {
    renderHeld(active, { message_id: "heldkey", user_id: "95", user_name: "Held", user_login: "held", automod: { category: "x", level: 2 }, message: { text: "held text", fragments: [{ type: "text", text: "held text" }] } });
    const li = sysLine(active, "Couldn't do it. ", "err"); li.appendChild(btn("Retry", () => li.remove(), "small"));
  });
  await page.waitForSelector('[data-automod-id="heldkey"]');
  await page.focus("#emote-btn");
  await press("Shift+Tab");
  const entered = await at(() => document.activeElement === active.row && active.row.textContent);
  await press("ArrowUp", "Enter", "ArrowRight");
  const heldOn = await focused();
  await press("Escape", "ArrowDown", "Enter");
  const retry = await focused();
  await press("Enter");
  await settle(100);
  const after = await at(() => [document.activeElement === active.row, active.row && active.row.className, active.list.querySelectorAll('a[href]:not([tabindex="-1"]), :not(.actions) > button:not([tabindex="-1"])').length]);
  check("lines with buttons of their own (AutoMod, Retry) work the same way, and one that goes away leaves you in the chat", entered === "Couldn't do it. Retry" && heldOn === "Deny" && retry === "Retry" && after[0] && after[1] === "automod" && after[2] === 2, JSON.stringify([entered, heldOn, retry, after]));
  await at(() => document.querySelector('[data-automod-id="heldkey"]').remove());
  await page.focus("#emote-btn");
  check("leaving the chat while it's at the newest message forgets the row", await at(() => active.row === null && active.list.tabIndex === 0));
  await page.tap('li[data-id="row6"] .body');
  say("row8", "after a tap");
  await page.waitForSelector('li[data-id="row8"]');
  check("a tap doesn't stop the chat from following", await at(() => sticking(active) && atBottom(active)));
  await at(() => document.querySelectorAll(".msg.selected").forEach((n) => n.classList.remove("selected")));

  // Only Tab puts you on a message. A window handing the focus back after a click in the chat doesn't.
  await at(() => document.activeElement.blur());
  await page.setViewportSize({ width: 1280, height: 800 });
  await settle(300);
  let next = 0;
  const following = async () => {
    for (let i = 0; i < 3; i++) say("fol" + ++next, "keeps coming " + next);
    await page.waitForSelector('li[data-id="fol' + next + '"]');
    await settle(100);
    return at(() => ({ sticking: sticking(active), bottom: atBottom(active), more: !document.getElementById("more").hidden, row: !!active.row, focus: document.activeElement.className || document.activeElement.id || document.activeElement.tagName }));
  };
  const follows = (f) => f.sticking && f.bottom && !f.more && !f.row;
  await following(); // (enough lines to scroll)
  await page.click('li[data-id="fol3"] .name');
  await page.waitForSelector("#sheet .card-name");
  await press("Escape");
  const afterCard = await following();
  check("clicking a name and closing the card with Escape leaves the chat following", follows(afterCard), JSON.stringify(afterCard));
  await page.click('li[data-id="fol6"] .body');
  await press("Control+k");
  await page.waitForSelector(".switcher input");
  await press("Escape");
  const afterSwitcher = await following();
  check("...and so does the quick switcher after clicking a message", !(await page.$(".switcher")) && follows(afterSwitcher), JSON.stringify(afterSwitcher));
  const ontoRow = async () => { await page.focus("#emote-btn"); for (let i = 0; i < 10 && !(await at(() => document.activeElement === active.row)); i++) await press("Shift+Tab"); return at(() => !!active.row && document.activeElement === active.row); };
  const on1 = await ontoRow();
  const blank = await at(() => { const h = document.querySelector("header").getBoundingClientRect(); return { x: h.left + 2, y: h.top + 2 }; });
  await page.mouse.click(blank.x, blank.y);
  const afterBlank = await following();
  check("clicking an empty part of the page leaves the message for good, and the chat follows", on1 && follows(afterBlank) && afterBlank.focus === "BODY", JSON.stringify([on1, afterBlank]));
  const on2 = await ontoRow();
  await at(() => { activate(tabs.get("otherchan")); });
  await settle(200);
  await at(() => { activate(tabs.get("yappa")); });
  const afterTabs = await following();
  check("...and so does going to another tab and back", on2 && follows(afterTabs) && afterTabs.focus === "BODY", JSON.stringify([on2, afterTabs]));
  await at(() => { for (const n of active.list.querySelectorAll('[data-id^="fol"]')) n.remove(); document.querySelectorAll(".msg.selected").forEach((n) => n.classList.remove("selected")); });
  await page.setViewportSize({ width: 390, height: 760 });
  await settle(200);

  // ---- the tab bar ----
  await page.focus('#tabs [role="tab"][aria-selected="true"]');
  const tabInfo = () => at(() => { const n = document.activeElement; const t = [...tabs.values()].find((x) => x.tabEl.btn === n); return { login: t && t.login, zero: [...document.querySelectorAll("#tabs button")].filter((b) => b.tabIndex === 0).length, active: active.login, order: [...tabs.keys()], controls: !!document.getElementById(n.getAttribute("aria-controls") || "") }; });
  const i0 = await tabInfo();
  await press("End");
  const i1 = await tabInfo();
  await press("ArrowRight");
  const i2 = await tabInfo();
  check("the tab bar is one Tab stop; arrows, Home and End move the focus without opening anything", i0.zero === 1 && i1.login === i1.order.at(-1) && i1.zero === 1 && i2.login === i2.order[0] && i2.active === "yappa" && i0.controls, JSON.stringify([i0, i1, i2]));
  await at(() => openTab("alphachan", false));
  await press("End");
  const last = await tabInfo();
  await press("Delete");
  const gone = await tabInfo();
  check("Delete closes a tab and goes to its neighbour", last.login === "alphachan" && !gone.order.includes("alphachan") && gone.login === gone.order.at(-1), JSON.stringify([last, gone]));
  check("the close button is at least 24px wide", await page.$eval(".tab-close", (b) => b.getBoundingClientRect().width >= 24));
  check("the page has one main area, the chat, with a heading naming the channel", await at(() => { const m = [...document.querySelectorAll('main, [role="main"]')].filter((n) => n.getClientRects().length); return m.length === 1 && m[0].id === "chat" && m[0].querySelector("h2").textContent === "Chat: Yappa"; }));

  // ---- the followed channels under the channel box ----
  await page.focus("#channel");
  await page.waitForSelector("#follow-list .fl-row");
  await press("ArrowDown");
  const combo = () => at(() => { const c = document.getElementById("channel"), id = c.getAttribute("aria-activedescendant"), r = id && document.getElementById(id); return { expanded: c.getAttribute("aria-expanded"), role: c.getAttribute("role"), chosen: r && r.getAttribute("aria-selected"), find: r && r.dataset.find, one: document.querySelectorAll('#follow-list [aria-selected="true"]').length, list: document.getElementById("follow-list").hidden ? null : document.getElementById("follow-list").getAttribute("role") }; });
  const c1 = await combo();
  check("the channel box says which channel the arrow keys chose", c1.role === "combobox" && c1.expanded === "true" && c1.chosen === "true" && c1.one === 1 && c1.list === "listbox", JSON.stringify(c1));
  await press("Tab");
  const onOpen = await at(() => document.activeElement.textContent);
  await press("Tab");
  const c2 = await combo();
  check("Tab passes the list by and closes it", onOpen === "Open" && c2.list === null && c2.expanded === "false" && c2.chosen === null && (await focused()) === "profile-btn", onOpen + JSON.stringify(c2) + await focused());
  await page.focus("#channel");
  await page.fill("#channel", "finda");
  await page.waitForSelector('#follow-list .fl-row[data-find="findable"]');
  await press("ArrowDown");
  const c3 = await combo();
  await press("Escape");
  const c4 = await combo();
  check("channels found on Twitch can be chosen with the arrow keys too", c3.find === "findable" && c3.chosen === "true", JSON.stringify(c3));
  check("Escape closes the list and stays in the box", c4.list === null && (await focused()) === "channel");
  await press("ArrowDown");
  check("the down arrow opens it again", (await combo()).expanded === "true");
  await page.fill("#channel", "");
  const wasFollowing = await at(() => { window.__f = following; following = { ok: false, needsScope: true }; followingAt = Date.now(); renderFollowList(); return true; });
  await press("Tab", "Tab");
  check("the Reconnect link in it can be reached", wasFollowing && (await at(() => document.activeElement.textContent)) === "Reconnect Twitch");
  await press("Escape");
  check("Escape works from there as well", (await combo()).list === null && (await focused()) === "channel");
  await at(() => { following = window.__f; document.activeElement.blur(); });

  // ---- suggestions while typing ----
  await at(() => composer.focus());
  await page.keyboard.type("@row");
  const sug = () => at(() => { const m = document.getElementById("message"), id = m.getAttribute("aria-activedescendant"), r = id && document.getElementById(id), l = document.getElementById("suggest"); return { label: l.getAttribute("aria-label"), auto: m.getAttribute("aria-autocomplete"), chosen: r && r.getAttribute("aria-selected"), index: r && r.dataset.index, options: l.querySelectorAll('[role="option"]').length, stray: [...l.children].filter((n) => n.getAttribute("role") !== "option" && n.getAttribute("aria-hidden") !== "true").length }; });
  const g1 = await sug();
  await press("ArrowDown");
  const g2 = await sug();
  check("suggestions are a named list whose chosen entry a screen reader is told", g1.label === "Suggestions" && g1.auto === "list" && g1.options > 1 && g1.stray === 0 && g1.index === "0" && g2.index === "1" && g2.chosen === "true", JSON.stringify([g1, g2]));
  check("...and that they appeared", await happens(() => /^\d+ suggestions\. Enter or Tab inserts/.test(document.getElementById("said").textContent)), await page.textContent("#said"));
  await press("Escape");
  check("nothing is chosen once they're closed", (await sug()).chosen === null);
  await at(() => { composer.setText(""); document.activeElement.blur(); });

  // ---- the windows ----
  const inside = (id) => at((x) => document.getElementById(x).contains(document.activeElement), id);
  await page.focus("#clips-btn");
  await press("Enter");
  await page.waitForSelector("#browse-body .bcard");
  const inert = await at(() => document.querySelector(".app").inert);
  let kept = await inside("browse-modal");
  for (let i = 0; i < 25; i++) { await press("Tab"); kept = kept && await inside("browse-modal"); }
  for (let i = 0; i < 25; i++) { await press("Shift+Tab"); kept = kept && await inside("browse-modal"); }
  check("Clips & VODs takes the focus and keeps it; what's behind is inert", kept && inert);
  await page.focus("#browse-body .bcard");
  await press("Enter");
  const back = await at(() => document.activeElement.textContent);
  await press("Enter");
  check("playing a clip focuses Back, and going back returns to the clip", back === "← Back" && await at(() => document.activeElement === document.querySelector("#browse-body .bcard")), back + " / " + await focused());
  await press("Escape");
  check("every window has its own status region, and results are said in the one on top", await at(async () => {
    const own = [...document.querySelectorAll(".sheet-backdrop")].every((d) => d.querySelectorAll(".said").length === 1);
    openChatEmbed(active);
    announce("said on top");
    await new Promise((r) => setTimeout(r, 120));
    const where = [...document.querySelectorAll(".said")].filter((n) => n.textContent === "said on top").map((n) => (n.closest(".sheet-backdrop") || n).id).join();
    hideChatEmbed();
    announce("");
    return own && where === "embed-modal";
  }));
  check("closing returns to the button that opened it", (await focused()) === "clips-btn" && !(await at(() => document.querySelector(".app").inert)), await focused());
  await page.focus("#twitch-btn");
  await at(() => openChatEmbed(active));
  const embedIn = await inside("embed-modal");
  await press("Shift+Tab");
  const wraps = await focused();
  await press("Escape");
  check("Twitch's chat window does the same", embedIn && wraps === "embed-go" && (await focused()) === "twitch-btn", embedIn + wraps + await focused());
  await page.focus("#search-btn");
  await at(() => openSettings());
  await page.focus(".set-find");
  await at(() => openUserCard(active, { id: "815", login: "rowpersonrow5", name: "RowPersonrow5", color: "#0000FF", badges: [] }));
  await settle(100);
  check("replacing a sheet's content keeps the focus inside and renames it", await inside("sheet") && (await at(() => document.querySelector("#sheet .sheet").getAttribute("aria-label"))) !== "Settings");
  await at(() => openBrowse());
  const stacked = await at(() => [document.getElementById("sheet").inert, document.getElementById("browse-modal").contains(document.activeElement)]);
  await press("Escape");
  const first = await at(() => [document.getElementById("browse-modal").hidden, document.getElementById("sheet").hidden, document.getElementById("sheet").contains(document.activeElement), document.querySelector(".app").inert]);
  await press("Escape");
  check("with one window over another, Escape closes the top one and goes back to the other", JSON.stringify([stacked, first]) === "[[true,true],[true,false,true,true]]" && (await focused()) === "search-btn", JSON.stringify([stacked, first, await focused()]));

  // ---- the account menu ----
  await page.focus("#profile-btn");
  await press("Enter");
  const m1 = await focused();
  await press("ArrowDown");
  const m2 = await focused();
  await press("End");
  const m3 = await focused();
  await press("ArrowDown");
  const m4 = await focused();
  await press("Escape");
  check("the account menu works with the arrow keys and gives the focus back", m1 === "Settings" && m2 === "Your clips" && m3 === "Log out" && m4 === "Settings" && (await focused()) === "profile-btn", [m1, m2, m3, m4, await focused()].join());
  await press("Enter", "Enter");
  const inSet = await inside("sheet");
  await press("Escape");
  check("a menu item that opens a sheet leaves the focus in it, and back on the picture afterwards", inSet && (await focused()) === "profile-btn");

  // ---- sets of buttons, and what fits ----
  await openSettingsUI();
  const sets = () => at(() => [...document.querySelectorAll("#sheet .seg[role=group]")].map((g) => [g.getAttribute("aria-label"), [...g.children].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent).join(), [...g.children].every((b) => b.classList.contains("on") === (b.getAttribute("aria-pressed") === "true"))]));
  const s1 = await sets();
  await page.click('#sheet .seg button:has-text("Light")');
  const s2 = await sets();
  await page.click('#sheet .seg button:text-is("Dark")');
  check("each set of choices in Settings is named and says which one is on", s1.length === 4 && s1.every(([n, on, same]) => n && on && !on.includes(",") && same) && s2.find(([n]) => n === "Theme")[1] === "Light", JSON.stringify([s1, s2]));
  const spill = {};
  for (const w of [320, 360, 390, 430]) {
    await page.setViewportSize({ width: w, height: 760 });
    spill[w] = await at(() => [...document.querySelectorAll("#sheet .set-group")].flatMap((g) => { const r = g.getBoundingClientRect(); return [...g.querySelectorAll("button, a, input, select")].filter((n) => n.getClientRects().length && n.getBoundingClientRect().right > r.right + 0.5).map((n) => n.textContent || n.id); }));
    if (w === 320) await page.screenshot({ path: dir + "/a11y-settings-320.png" });
  }
  await page.setViewportSize({ width: 390, height: 760 });
  check("no control in Settings is cut off at 320 to 430px", Object.values(spill).every((x) => !x.length), JSON.stringify(spill));
  await press("Escape");
  await at(() => document.querySelector('li[data-id="row6"] .name').click());
  await page.click('#sheet .card-actions button:has-text("note")');
  const swatches = await at(() => [...document.querySelectorAll("#sheet .swatches .swatch")].map((b) => b.getAttribute("aria-label") + ":" + b.getAttribute("aria-pressed")).join());
  check("the label colors have names and say which is chosen", swatches === "Red:false,Orange:false,Yellow:false,Green:false,Blue:true,Purple:false", swatches);
  await press("Escape");
  await page.emulateMedia({ forcedColors: "active" });
  await openSettingsUI();
  const forced = await at(() => { const look = (n) => getComputedStyle(n).backgroundColor; const g = document.querySelector('#sheet .seg[aria-label="Theme"]'); const line = (n) => getComputedStyle(n).borderBottomColor; return { on: look(g.querySelector('[aria-pressed="true"]')), off: look(g.querySelector('[aria-pressed="false"]')), open: line(document.querySelector(".tab.active")), other: line(document.querySelector(".tab:not(.active)")) }; });
  check("the device's forced colors still show the chosen button and the open tab", forced.on !== forced.off && forced.open !== forced.other, JSON.stringify(forced));
  await press("Escape");
  await page.emulateMedia({ forcedColors: null });

  // ---- history isn't read out ----
  const quiet = await at(async () => {
    const line = (i) => "@id=quiet" + i + ";tmi-sent-ts=" + (Date.now() - 9e6 + i) + ";user-id=77;display-name=Q :q!q@q PRIVMSG #yappa :old " + i;
    const saved = fetchHistory, tab = active, keep = [tab.historyDone, tab.historyBefore, tab.olderRetryAt], had = settings.history;
    settings.history = true;
    fetchHistory = async () => [line(1), line(2)];
    Object.assign(tab, { historyDone: false, historyBefore: Date.now(), olderRetryAt: 0 });
    await loadOlder(tab);
    const during = tab.list.getAttribute("aria-live");
    applySettings();
    const still = tab.list.getAttribute("aria-live");
    fetchHistory = saved;
    settings.history = had;
    [tab.historyDone, tab.historyBefore, tab.olderRetryAt] = keep;
    return [during, still];
  });
  check("loading older messages doesn't read them all out, just how many there are", quiet.join() === "off,off" && await happens(() => active.list.getAttribute("aria-live") === "polite" && document.getElementById("said").textContent === "2 earlier messages loaded."), JSON.stringify(quiet) + await page.textContent("#said"));

  // ---- motion ----
  await at(() => { const st = tabs.get("yappa").stream; window.__title = st.title; st.title = "A stream title that is much too long for the space it has on a phone and so slides to its end and back"; renderInfo(); });
  const slide = await at(() => { const n = document.querySelector("#live .title-text"), a = getComputedStyle(n); return [a.animationName, a.animationIterationCount, a.animationDirection]; });
  check("a long title slides to its end and back, then stops", slide.join() === "title-scroll,2,alternate", slide.join());
  const rested = await at(() => { titleSlide.since -= 1e6; renderInfo(); const n = document.querySelector("#live .title"); return [n.classList.contains("rested"), getComputedStyle(n.firstElementChild).animationName]; });
  check("...and redrawing the info bar doesn't start it again", rested.join() === "true,none", rested.join());
  await at(() => { tabs.get("yappa").stream.title = window.__title; renderInfo(); });
  const draw = () => at(() => { const d = document.createElement("div"); const tab = { ...active, ext: new Map([["Dance", stvEmotes([{ name: "Dance", flags: 0, data: { animated: true, host: { url: "//cdn.7tv.app/emote/D" } } }])[0]], ["Sit", stvEmotes([{ name: "Sit", flags: 0, data: { animated: false, host: { url: "//cdn.7tv.app/emote/S" } } }])[0]], ["Hop", bttvEmotes([{ id: "h", code: "Hop", animated: true }])[0]]]) }; renderFragments(tab, d, [{ type: "emote", text: "Kappa", emote: { id: "25" } }, { type: "text", text: " Dance Sit Hop " }, { type: "gif", text: "g", gif: { url: "https://img.test/a.gif" } }]); return [...d.querySelectorAll("img")].map((i) => i.src); });
  const moving = await draw();
  await at(() => { settings.animateEmotes = false; saveSettings(); });
  const calm = await draw();
  check("emotes can be still pictures; GIFs keep the address they came with", /\/25\/default\/dark/.test(moving[0]) && /D\/2x\.webp$/.test(moving[1]) && /\/25\/static\/dark/.test(calm[0]) && /D\/2x_static\.webp$/.test(calm[1]) && /S\/2x\.webp$/.test(calm[2]) && /h\/static\/2x\.webp$/.test(calm[3]) && calm[4] === "https://img.test/a.gif", JSON.stringify([moving, calm]));
  override = (u, route) => (/\/emote\/D\/2x_static/.test(u.pathname) ? route.abort().then(() => true) : false);
  const fell = await at(() => { const i = emoteImg(emotePicture("https://cdn.7tv.app/emote/D/2x.webp", "https://cdn.7tv.app/emote/D/2x_static.webp"), "Dance", "7TV"); i.loading = "eager"; i.id = "still-probe"; document.body.appendChild(i); return true; });
  check("an emote without a still picture falls back to the moving one", fell && await happens(() => /D\/2x\.webp$/.test(document.getElementById("still-probe").src)));
  override = null;
  await at(() => { document.getElementById("still-probe").remove(); noStill.clear(); settings.animateEmotes = null; });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const auto = await at(() => animateEmotes());
  await page.emulateMedia({ reducedMotion: null });
  check("until you choose, the device's reduced-motion setting decides, and the choice stays on the device", auto === false && await at(() => animateEmotes() && !("animateEmotes" in syncBlob().settings)));

  // ---- contrast, measured on what's on screen ----
  await at(() => {
    const colors = [...DEFAULT_COLORS, "#000000", "#FFFF00"];
    colors.forEach((c, i) => {
      const ev = (n, extra) => ({ message_id: "c" + n + i, chatter_user_id: "9" + i, chatter_user_name: "Color" + i, chatter_user_login: "color" + i, color: c, badges: [], broadcaster_user_id: "999", ts: serverNow(), message: { text: "hi", fragments: [{ type: "text", text: "hi https://example.com/x " }] }, ...extra });
      for (const k of ["plain", "mentioned", "highlighted", "points", "first", "deleted"]) {
        const li = renderMessage(active, ev(k, k === "points" ? { message_type: "channel_points_highlighted" } : {}));
        if (k !== "plain" && k !== "points") addFlag(li, k, "Flag " + k);
        if (k === "highlighted" || k === "mentioned") li.querySelector(".flags").remove();
      }
      renderMessage(active, ev("old"), { historical: true });
      renderNotification(active, ev("note", { system_message: "Notice", notice_type: "sub" }));
    });
    settings.notes = Object.fromEntries(NOTE_COLORS.map((c, i) => ["9" + i, { login: "color" + i, label: "tag", color: c, note: "" }]));
    NOTE_COLORS.forEach((c, i) => refreshUserTags("9" + i));
    renderMessage(active, { message_id: "cheer-c", chatter_user_id: "99", chatter_user_name: "Ch", chatter_user_login: "ch", color: "#8A2BE2", badges: [], bits: 100, message: { text: "Cheer100", fragments: [{ type: "cheermote", text: "Cheer100", cheermote: { prefix: "Cheer", bits: 100 } }] } });
    sysLine(active, "fine", "ok"); sysLine(active, "bad", "err"); sysLine(active, "plain");
    renderHeld(active, { message_id: "held-c", user_id: "95", user_name: "Held", user_login: "held", automod: { category: "x", level: 2 }, message: { text: "held", fragments: [{ type: "text", text: "held" }] } });
    const o = tabs.get("otherchan"); o.unread = 3; o.mentioned = true; updateTabEl(o);
  });
  /** Every text on screen against what's really behind it (see-through layers and faded elements included). */
  const measure = (root, min) => at(([root, min]) => {
    const parse = (c) => { const m = c.match(/[\d.]+/g).map(Number); return [m[0], m[1], m[2], m.length > 3 ? m[3] : 1]; };
    const on = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3]));
    const L = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const bad = new Map(); let seen = 0;
    const walk = document.createTreeWalker(document.querySelector(root), NodeFilter.SHOW_TEXT);
    for (let t; (t = walk.nextNode());) {
      const n = t.parentElement;
      if (!t.data.trim() || !n.getClientRects().length || n.closest("[aria-disabled=true], .video, .sr-only, option, svg") || n.closest("button")?.disabled) continue;
      const chain = []; for (let p = n; p; p = p.parentElement) chain.unshift(p);
      let back = [0, 0, 0], fade = 1;
      for (const p of chain) { const s = getComputedStyle(p), c = parse(s.backgroundColor); fade *= Number(s.opacity); c[3] *= fade; back = on(c, back); }
      const fg = parse(getComputedStyle(n).color); fg[3] *= fade;
      const a = L(on(fg, back)), b = L(back), ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      seen++;
      const need = min.name && n.matches("[data-color]") ? min.name : min.text;
      if (ratio < need) { const k = n.tagName + "." + n.className + " in " + (n.closest("li, .set-item, .tab, .sheet, header, footer, .infobar") || {}).className; if (!bad.has(k) || bad.get(k) > ratio) bad.set(k, Number(ratio.toFixed(2))); }
    }
    return { seen, bad: [...bad] };
  }, [root, min]);
  const fields = () => at(() => {
    const L = (c) => { const [r, g, b] = c.match(/[\d.]+/g).slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const ratio = (a, b) => { const [x, y] = [L(a), L(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
    const app = getComputedStyle(document.querySelector(".app")).backgroundColor;
    return ["#channel", "#message"].flatMap((q) => { const s = getComputedStyle(document.querySelector(q)); return [ratio(s.borderTopColor, app), ratio(s.borderTopColor, s.backgroundColor)]; })
      .concat(ratio(getComputedStyle(document.querySelector("#channel"), "::placeholder").color, getComputedStyle(document.querySelector("#channel")).backgroundColor) - 1.5);
  });
  for (const theme of ["dark", "light", "contrast"]) {
    await at((t) => { document.activeElement.blur(); settings.theme = t; settings.zebra = true; saveSettings(); }, theme);
    const chatRead = await measure(".app", { text: 4.5, name: theme === "contrast" ? 7 : 4.5 });
    check(theme + ": all text on the main screen is at least 4.5:1, in every kind of message" + (theme === "contrast" ? ", and names 7:1" : ""), chatRead.seen > 200 && !chatRead.bad.length, JSON.stringify(chatRead));
    const f = await fields();
    check(theme + ": field outlines are at least 3:1 and placeholders 4.5:1", f.every((r) => r >= 3), JSON.stringify(f));
    await page.screenshot({ path: dir + "/a11y-chat-" + theme + ".png" });
    await openSettingsUI();
    const inSettings = await measure("#sheet", { text: 4.5 });
    check(theme + ": ...and in Settings", inSettings.seen > 50 && !inSettings.bad.length, JSON.stringify(inSettings));
    await press("Escape");
    await at(() => openUserCard(active, { id: "91", login: "color1", name: "Color1", color: "#0000FF", badges: [] }));
    const card = await measure("#sheet", { text: 4.5 });
    check(theme + ": ...and on a user card", !card.bad.length, JSON.stringify(card));
    await press("Escape");
  }
  check("going back to dark restores a color that reads well as it is", await at(() => { settings.theme = "dark"; settings.zebra = false; saveSettings(); const n = document.querySelector('.msg [data-color="#FFFF00"]'); return n.style.color === "rgb(255, 255, 0)" && n.title.startsWith("#FFFF00"); }));
  await at(() => {
    for (const n of [...active.list.querySelectorAll('[data-id^="c"], .automod, .notice')]) if (/^c(plain|mentioned|highlighted|points|first|deleted|old|heer)/.test(n.dataset.id || "") || n.matches(".automod") || /Color\d/.test(n.textContent)) n.remove();
    settings.notes = {}; saveSettings();
    const o = tabs.get("otherchan"); o.unread = 0; o.mentioned = false; updateTabEl(o);
  });

  // ---- small and wide windows ----
  await at(() => { settings.video = true; saveSettings(); setPinned(null); });
  const room = () => at(() => {
    const l = active.list.getBoundingClientRect(), f = document.getElementById("footer").getBoundingClientRect(), v = document.getElementById("video").getBoundingClientRect(), b = document.getElementById("video-btn").getBoundingClientRect(), i = document.getElementById("infobar").getBoundingClientRect(), p = document.querySelector("#video iframe")?.getBoundingClientRect();
    return { list: Math.round(Math.min(l.bottom, f.top) - l.top), video: Math.round(v.height), foot: Math.round(f.bottom), bar: Math.round(i.height), button: b.width > 0 && b.left >= 0 && b.right <= innerWidth && b.top >= v.bottom - 1 && b.bottom <= f.top + 1, over: v.bottom > i.top + 1 || (!!p && (p.bottom > v.bottom + 1 || p.bottom > i.top + 1 || p.top < v.top - 1)), player: p ? Math.round(p.height) : 0, h: innerHeight };
  });
  const sizes = {};
  for (const [w, h] of [[390, 400], [390, 460], [320, 256]]) {
    await page.setViewportSize({ width: w, height: h });
    await settle(300);
    sizes[w + "x" + h] = await room();
    await page.screenshot({ path: dir + "/a11y-" + w + "x" + h + ".png" });
  }
  check("on short screens the chat keeps at least 100px, with the video still showing", ["390x400", "390x460"].every((k) => sizes[k].list >= 100 && sizes[k].video > 60 && sizes[k].foot <= sizes[k].h && !sizes[k].over), JSON.stringify(sizes));
  check("the player itself stays inside its box, clear of the info bar and the chat", Object.values(sizes).every((s) => s.player > 0 && Math.abs(s.player - s.video) <= 1 && !s.over), JSON.stringify(sizes));
  await page.click("#video-btn");
  await settle(200);
  const noVideo = await room();
  check("at 320x256 (400% zoom) some chat shows, and the button that hides the video is there to make it 100px", sizes["320x256"].list >= 40 && sizes["320x256"].button && sizes["320x256"].foot <= 256 && noVideo.list >= 100, JSON.stringify([sizes["320x256"], noVideo]));
  await page.screenshot({ path: dir + "/a11y-320x256-novideo.png" });
  await page.click("#video-btn");
  // The info bar in a short window: with everything in it, on a small phone held sideways and upright.
  const bars = {};
  for (const [w, h] of [[740, 320], [667, 290], [568, 320], [390, 400], [320, 256]]) {
    await page.setViewportSize({ width: w, height: h });
    await settle(200);
    bars[w + "x" + h] = await at(() => {
      const chip = document.getElementById("sub-chip"), modes = document.getElementById("modes"), box = document.getElementById("infobar");
      const extra = [...box.querySelectorAll("button")].filter((b) => b.hidden), wasChip = chip.hidden, kept = [...modes.childNodes];
      const measure = () => {
        const r = box.getBoundingClientRect(), out = [...box.querySelectorAll("button")].filter((b) => !b.hidden).map((b) => [b.id, b.getBoundingClientRect()]).filter(([, q]) => !q.width || q.left < r.left - 1 || q.right > r.right + 1 || q.top < r.top - 1 || q.bottom > r.bottom + 1).map(([id]) => id);
        const chips = box.querySelector(".chips")?.getBoundingClientRect();
        const cut = chips ? [chip, ...modes.children].map((n) => n.getBoundingClientRect()).filter((q) => q.top < chips.bottom && q.right > chips.right + 1).length : -1;
        return { out, cut, live: Math.round(document.getElementById("live").getBoundingClientRect().width), wide: box.scrollWidth - box.clientWidth };
      };
      chip.hidden = false; chip.textContent = "Sub · T1";
      modes.replaceChildren(...["Slow 10s", "Followers 10m"].map((t) => el("span", "chip", t)));
      document.getElementById("modtools-btn").hidden = false;
      const usual = measure();
      for (const b of extra) b.hidden = false;
      const all = measure();
      for (const b of extra) b.hidden = true;
      return { usual, all, undo: (chip.hidden = wasChip, modes.replaceChildren(...kept), renderInfo(), 1) };
    });
    await page.screenshot({ path: dir + "/a11y-bar-" + w + "x" + h + ".png" });
  }
  check("in a short window every info bar button lies inside the bar, and no chip is cut in half", Object.values(bars).every((b) => !b.usual.out.length && !b.all.out.length && !b.usual.cut && !b.all.cut), JSON.stringify(bars));
  check("...and the way into the channel's info stays", Object.values(bars).every((b) => b.usual.live >= 24), JSON.stringify(bars));
  await page.setViewportSize({ width: 320, height: 640 });
  await settle(200);
  await page.screenshot({ path: dir + "/a11y-320.png" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await settle(300);
  await page.focus("#channel");
  await page.waitForSelector("#follow-list .fl-viewers");
  const wide = await at(() => { const b = document.getElementById("follow-list").getBoundingClientRect(), v = document.querySelector(".fl-viewers").getBoundingClientRect(); return { video: document.querySelector(".app").classList.contains("with-video"), right: b.right, viewers: v.right, left: b.left, chat: document.getElementById("chat").getBoundingClientRect().left }; });
  check("beside the video the followed channels stay inside the window and off the player", wide.video && wide.right <= 1280 && wide.viewers < 1280 && wide.left >= wide.chat, JSON.stringify(wide));
  await press("ArrowDown");
  await page.screenshot({ path: dir + "/a11y-desktop-follow.png" });
  await press("Escape");
  await page.focus("#emote-btn");
  for (let i = 0; i < 10 && !(await at(() => document.activeElement.matches(".msg"))); i++) await press("Shift+Tab");
  await press("ArrowUp", "Enter");
  await page.screenshot({ path: dir + "/a11y-desktop-row.png" });
  await press("Escape", "Escape");
  await page.setViewportSize({ width: 390, height: 760 });
  await settle(200);
  await page.focus("#emote-btn");
  for (let i = 0; i < 20 && !(await at(() => document.activeElement.matches(".msg"))); i++) await press("Shift+Tab");
  await press("ArrowUp", "Enter");
  await page.screenshot({ path: dir + "/a11y-phone-row.png" });
  await press("Escape", "Escape");
  await at(() => document.activeElement.blur());
}

// =============== accessibility: names, focus and announcements in the tools ===============
{
  const ax = await ctx.newCDPSession(page);
  /** The names the browser itself works out, of every control it exposes: [role, name]. */
  const axControls = async () => (await ax.send("Accessibility.getFullAXTree")).nodes
    .filter((n) => !n.ignored && n.role && ["button", "link", "textbox", "searchbox", "combobox", "checkbox", "tab", "menuitem", "menuitemradio"].includes(n.role.value))
    .map((n) => [n.role.value, ((n.name && n.name.value) || "").trim()]);
  const noName = async () => (await axControls()).filter(([, name]) => !name);
  const focused = () => page.evaluate(() => { const a = document.activeElement; return { id: a.id, tag: a.tagName, key: a.dataset.key || "", text: (a.getAttribute("aria-label") || a.textContent || "").slice(0, 80), inSheet: document.getElementById("sheet").contains(a) }; });
  const said = (want) => happens((w) => [...document.querySelectorAll(".said")].some((n) => n.textContent.includes(w)), want);
  const key = (k) => page.keyboard.press(k);
  await page.evaluate(() => { activate(tabs.get("yappa")); closeSheet(); document.activeElement.blur(); });
  cur().send(chat("999", "axcard", "SomeoneElse", "9102", "someone to open a card for")); // (the block before trimmed the older messages)
  await page.waitForSelector('li[data-id="axcard"]');

  // ---- the info bar's channel info ----
  const live = await page.evaluate(() => { const b = document.getElementById("live"); b.focus(); return { tag: b.tagName, tab: b.tabIndex, name: b.getAttribute("aria-label"), focused: document.activeElement === b }; });
  check("the live text is a button that says what it opens and what it shows", live.tag === "BUTTON" && live.tab === 0 && live.focused && /^Channel info: live, [\d,]+ viewers?, for .+, .*Building a chat app/.test(live.name), JSON.stringify(live));
  await key("Enter");
  await page.waitForSelector("#sheet [data-chaninfo]");
  check("...Enter opens it, named after the channel", (await page.getAttribute("#sheet .sheet", "aria-label")) === "Yappa");
  await key("Escape");
  check("...and closing it gives the focus back", (await focused()).id === "live");

  // ---- mod tools: every panel has names, and keeps the focus ----
  await page.focus("#modtools-btn");
  await key("Enter");
  await page.waitForSelector("#sheet [data-modtools]");
  const panels = await page.$$eval(".modtools .browse-tabs button", (b) => b.map((x) => x.dataset.key));
  for (const panel of panels) {
    await page.focus(`.modtools [data-key="${panel}"]`);
    await key("Enter");
    await settle(400);
    const f = await focused(), bare = await noName();
    check("mod tools, " + panel + ": switching to it with the keyboard keeps the focus on its button, which is marked as current", f.key === panel && await page.evaluate(() => document.activeElement.getAttribute("aria-pressed") === "true" && document.querySelectorAll('.modtools [aria-pressed="true"]').length === 1), JSON.stringify(f));
    check("mod tools, " + panel + ": every control has a name", bare.length === 0, JSON.stringify(bare));
  }
  await page.click('.modtools [data-key="tab:modes"]');
  const modes = (await axControls()).filter(([role]) => role === "checkbox" || role === "combobox").map(([, name]) => name);
  check("the chat mode switches are named by labels", ["Slow mode", "Followers-only", "Subscribers-only", "Emote-only", "Unique chat (no repeats)"].every((n) => modes.includes(n)) && await page.$$eval(".modes-grid select, .modes-grid input", (c) => c.every((x) => x.labels.length === 1)), JSON.stringify(modes));
  const sentModes = log.settings.length;
  for (const l of await page.$$eval(".modes-grid label", (all) => all.map((x) => { const r = document.createRange(); r.selectNodeContents(x); const t = r.getBoundingClientRect(), c = x.control.getBoundingClientRect(); return { x: (t.right + c.left) / 2, y: (t.top + t.bottom) / 2, gap: c.left - t.right }; }))) {
    if (l.gap > 24) await page.mouse.click(l.x, l.y);
  }
  await settle(300);
  check("a tap on the empty space beside a chat mode's name changes nothing", log.settings.length === sentModes && await page.$$eval(".modes-grid label", (all) => all.every((x) => { const r = document.createRange(); r.selectNodeContents(x); return x.getBoundingClientRect().width <= r.getBoundingClientRect().width + 1; })), JSON.stringify(log.settings.slice(sentModes)));
  await page.focus('.modtools [data-key="mode-Emote-only"]');
  await key("Space");
  await settle(300);
  check("changing a chat mode keeps the focus on its switch", (await focused()).key === "mode-Emote-only", JSON.stringify(await focused()));
  await page.evaluate(() => { active.settings = { ...active.settings, emote_mode: false }; renderInfo(); });
  // Removing one of several terms.
  await page.click('.modtools [data-key="tab:terms"]');
  await page.waitForSelector(".modtools .tool-row");
  for (const word of ["alpha", "beta"]) {
    await page.fill('.modtools [data-key="term-box"]', word);
    await page.focus('.modtools [data-key="send"]');
    await key("Enter");
    await page.waitForSelector(`.modtools .tool-row:has-text("${word}")`);
  }
  check("a result is said by a status region that was there before", await said("Term blocked."));
  check("...and the button keeps the focus", (await focused()).key === "send");
  const removes = (await axControls()).filter(([, n]) => /^Remove/.test(n)).map(([, n]) => n);
  check("each Remove says what it removes", removes.length >= 2 && new Set(removes).size === removes.length && removes.includes("Remove “beta”"), JSON.stringify(removes));
  const rowsBefore = await page.$$eval(".modtools .tool-row [data-key]", (b) => b.map((x) => x.dataset.key));
  await page.focus(".modtools .tool-row [data-key]");
  await key("Enter");
  await page.waitForFunction((n) => document.querySelectorAll(".modtools .tool-row").length === n, rowsBefore.length - 1);
  await settle(200);
  check("after removing one, the focus is on the next one's Remove", (await focused()).key === rowsBefore[1], JSON.stringify([rowsBefore, await focused()]));
  // Answering several unban requests in a row: the focus stays on the same action, so Enter can't unban by accident.
  const keepUnbans = tools.unbans;
  tools.unbans = ["Wa", "Wb", "Wc"].map((name, i) => ({ id: "w" + i, userId: "72" + i, login: name.toLowerCase(), name, text: "please", createdAt: new Date().toISOString(), status: "pending" }));
  await page.evaluate(() => closeSheet());
  await page.click("#modtools-btn");
  await page.click('.modtools [data-key="tab:unbans"]');
  await page.waitForFunction(() => document.querySelectorAll(".modtools .tool-card").length === 3);
  const cardsLeft = async (n) => { await page.waitForFunction((k) => document.querySelectorAll(".modtools .tool-card").length === k, n); await settle(200); return page.evaluate(() => document.activeElement.getAttribute("aria-label")); };
  const answered = log.tools.length;
  await page.focus('.modtools [aria-label="Deny Wa"]');
  await key("Enter");
  const deny2 = await cardsLeft(2);
  await key("Enter");
  const deny3 = await cardsLeft(1);
  const answers = log.tools.slice(answered).filter((x) => x.startsWith("POST /api/mod/unbans")).map((x) => /"status":"(\w+)"/.exec(x)[1]);
  check("after denying an unban request, the focus is on the next one's Deny, and Enter denies that one", deny2 === "Deny Wb" && deny3 === "Deny Wc" && answers.join() === "denied,denied", JSON.stringify([deny2, deny3, answers]));
  tools.unbans = keepUnbans;
  await page.evaluate(() => { Object.assign(active, { unbanIds: null, unbanCount: 0 }); renderInfo(); });
  await page.click('.modtools [data-key="tab:terms"]');
  await page.waitForSelector('.modtools [data-key="term-box"]');
  // Text being composed isn't thrown away by an answer that comes in.
  const ime = await page.evaluate(async () => {
    const box = document.querySelector('.modtools [data-key="term-box"]');
    const again = () => document.querySelector('.modtools [data-key="tab:terms"]').click();
    box.focus();
    box.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    again();
    const kept = box.isConnected && document.activeElement === box;
    box.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    return [kept, box.isConnected, document.activeElement.dataset.key];
  });
  check("a field with text being composed is only redrawn afterwards", JSON.stringify(ime) === '[true,false,"term-box"]', JSON.stringify(ime));
  // A background answer doesn't take the focus.
  await page.focus("#sheet-close");
  await page.evaluate(() => toolsModesChanged(active));
  await page.click('.modtools [data-key="tab:modes"]');
  await page.focus("#sheet-close");
  await page.evaluate(() => toolsModesChanged(active));
  check("a redraw while the focus is elsewhere leaves it there", (await focused()).id === "sheet-close");
  await key("Escape");

  // The banned list exists only in your own channel.
  const wasMe = await page.evaluate(() => { const id = me.userId; me.userId = "999"; return id; });
  await page.click("#modtools-btn");
  await page.click('.modtools [data-key="tab:banned"]');
  await page.waitForSelector(".modtools .ban-row");
  const bans = (await axControls()).filter(([, n]) => /^Unban ./.test(n)).map(([, n]) => n), bareBans = await noName();
  check("each Unban in the banned list says who it's for, and nothing there is unnamed", bans.length > 0 && new Set(bans).size === bans.length && bareBans.length === 0, JSON.stringify([bans, bareBans]));
  await key("Escape");
  await page.evaluate((id) => { me.userId = id; }, wasMe);

  // ---- the user card and the note editor name the dialog ----
  await page.evaluate(() => document.querySelector('li[data-id="axcard"] .name').click());
  await page.waitForSelector("#sheet .card-actions");
  await settle(200);
  const cardName = await page.textContent("#sheet .card-name");
  check("a user card's dialog is named after the person", (await page.getAttribute("#sheet .sheet", "aria-label")) === cardName, await page.getAttribute("#sheet .sheet", "aria-label"));
  check("...in the size it always had", await page.$eval("#sheet .card-name", (n) => n.tagName === "H2" && getComputedStyle(n).fontSize === "18px" && getComputedStyle(n).marginBottom === "0px"));
  await page.focus('#sheet .card-actions button:has-text("note")');
  await key("Enter");
  await page.waitForSelector("#sheet [data-noteeditor]");
  await settle(100);
  check("...the note editor's after what it is", (await page.getAttribute("#sheet .sheet", "aria-label")) === "Note on " + cardName, await page.getAttribute("#sheet .sheet", "aria-label"));
  check("...and the focus stays in the dialog", (await focused()).inSheet, JSON.stringify(await focused()));
  const noteNames = (await axControls()).filter(([role]) => role === "textbox").map(([, n]) => n);
  check("its fields are named by more than their placeholders", noteNames.includes("Label") && noteNames.includes("Note"), JSON.stringify(noteNames));
  await key("Escape");

  // ---- single-key shortcuts ----
  await page.evaluate(() => { document.activeElement.blur(); });
  await openSettingsUI();
  await page.focus("#sheet-close");
  await key("/");
  await key("?");
  check("/ and ? do nothing behind an open dialog", (await focused()).id === "sheet-close" && !(await page.$("[data-shortcuts]")), JSON.stringify(await focused()));
  const bareSettings = await noName();
  check("every control in Settings has a name of the browser's making", bareSettings.length === 0, JSON.stringify(bareSettings));
  await page.click('#sheet label:has-text("Single-key shortcuts")');
  check("they can be switched off, on this device only", await page.evaluate(() => settings.singleKeys === false && !("singleKeys" in syncBlob().settings)));
  await key("Escape");
  await page.evaluate(() => document.activeElement.blur());
  await key("/");
  await key("?");
  check("...and then do nothing", await page.evaluate(() => document.activeElement.id !== "message" && document.getElementById("sheet").hidden));
  await page.evaluate(() => { settings.singleKeys = true; saveSettings(); });
  await key("?");
  await page.waitForSelector("[data-shortcuts]");
  check("switched on, ? lists the shortcuts and where to switch them off", /Settings → Appearance/.test(await page.textContent("[data-shortcuts]")));
  await key("Escape");
  check("an older settings copy without the choice has them on", await page.evaluate(() => { const s = { ...settings }; delete s.singleKeys; return cleanSettings(s).singleKeys === true; }));

  // ---- menus ----
  await page.focus("#tabs [role=tab]");
  await key("Shift+F10");
  await page.waitForSelector(".tab-menu");
  const inMenu = () => page.evaluate(() => { const a = document.activeElement, m = a.closest("[role=menu]"); return m ? a.textContent : null; });
  const tabItems = await page.$$eval(".tab-menu button", (b) => b.map((x) => x.textContent));
  const walk = [await inMenu()];
  for (const k of ["ArrowDown", "End", "ArrowDown", "ArrowUp", "Home"]) { await key(k); walk.push(await inMenu()); }
  check("Shift+F10 on a tab opens its menu with the focus in it, and the arrow keys, Home and End move", JSON.stringify(walk) === JSON.stringify([tabItems[0], tabItems[1], tabItems.at(-1), tabItems[0], tabItems.at(-1), tabItems[0]]), JSON.stringify(walk));
  const firstTab = () => page.evaluate(() => document.activeElement === [...tabs.values()][0].tabEl.btn);
  await key("Escape");
  check("Escape closes it and goes back to the tab", !(await page.$(".tab-menu")) && await firstTab());
  await key("Shift+F10");
  await key("Tab");
  check("Tab leaves it, going on from the tab", !(await page.$(".tab-menu")) && await page.evaluate(() => { const a = document.activeElement; return a !== document.body && !!(document.getElementById("tabs").compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING) && !!a.closest(".top, .video, .chat"); }), JSON.stringify(await focused()));
  const moved = await page.evaluate(() => [...tabs.keys()][0]);
  await page.focus("#tabs [role=tab]");
  await key("Shift+F10");
  await page.waitForSelector(".tab-menu");
  await page.focus('.tab-menu button:has-text("Move right")');
  await key("Enter");
  check("after moving a tab the focus is still on it", await page.evaluate((n) => [...tabs.keys()][1] === n && document.activeElement === tabs.get(n).tabEl.btn, moved), JSON.stringify(await focused()));
  await page.evaluate((n) => moveTab(tabs.get(n), 0), moved);
  await page.focus("#profile-btn");
  await key("Enter");
  check("the account menu opened with a key has the focus in it", (await inMenu()) === "Settings", String(await inMenu()));
  await key("ArrowDown");
  check("...and arrow keys", (await inMenu()) === "Your clips", String(await inMenu()));
  await key("Escape");
  check("...and Escape goes back to its button", (await focused()).id === "profile-btn" && await page.$eval("#account-menu", (m) => m.hidden));
  await page.evaluate(() => { settings.video = true; saveSettings(); return renderVideo(); });
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Tab options")');
  check("Tab options in the account menu opens the open tab's menu", (await page.getAttribute(".tab-menu", "aria-label")) === "Tab options for Yappa" && !!(await inMenu()));
  check("...without covering the player", await page.evaluate(() => { const v = document.getElementById("video"), m = document.querySelector(".tab-menu").getBoundingClientRect(), q = v.getBoundingClientRect(); return !v.hidden && (m.top >= q.bottom || m.bottom <= q.top); }));
  await key("Escape");
  check("...from where Escape goes to the tab", await page.evaluate(() => document.activeElement === active.tabEl.btn));

  // ---- a long press on a tab, on a phone that doesn't report it (iOS) and one that does (Android) ----
  const press = async (ms, dx = 0) => {
    const at = await page.evaluate(() => { const b = [...tabs.values()].find((t) => t !== active).tabEl.btn; b.scrollIntoView({ inline: "center" }); const q = b.getBoundingClientRect(); return { x: q.x + q.width / 2, y: q.y + q.height / 2 }; });
    await ax.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
    if (dx) await ax.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: at.x + dx, y: at.y }] });
    await sleep(ms);
    await ax.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await settle(100);
    return page.evaluate(() => ({ menus: document.querySelectorAll(".tab-menu").length, open: active.login }));
  };
  await page.evaluate(() => { window.__noMenu = (e) => e.stopImmediatePropagation(); window.addEventListener("contextmenu", window.__noMenu, true); });
  let p1 = await press(300);
  check("holding a tab opens its menu, without going to that tab", p1.menus === 1 && p1.open === "yappa", JSON.stringify(p1));
  await key("Escape");
  await sleep(450);
  p1 = await press(300, 40);
  check("a swipe along the tabs doesn't", p1.menus === 0 && p1.open === "yappa", JSON.stringify(p1));
  await page.evaluate(() => window.removeEventListener("contextmenu", window.__noMenu, true));
  await page.evaluate(() => { window.__opened = 0; new MutationObserver((l) => { for (const m of l) for (const n of m.addedNodes) if (n.className === "tab-menu") window.__opened++; }).observe(document.body, { childList: true }); });
  p1 = await press(900);
  check("where the phone reports the long press as well, the menu opens once", p1.menus === 1 && p1.open === "yappa" && (await page.evaluate(() => window.__opened)) === 1, JSON.stringify(p1));
  await key("Escape");
  await sleep(450);
  check("a tab isn't dragged by touch, which would cut the press short", await page.evaluate(() => ![...tabs.values()].find((t) => t !== active).tabEl.wrap.draggable));

  // ---- quick messages, the emote picker and chat search ----
  await page.evaluate(() => { composer.setText(""); settings.snippets = [{ label: "hi", text: "hello all" }, { label: "bye", text: "good night" }]; saveSettings(); });
  await page.focus("#snip-btn");
  await key("Enter");
  check("quick messages opened with a key have the focus in them", (await focused()).key === "use:hi", JSON.stringify(await focused()));
  const snips = (await axControls()).filter(([, n]) => /“(hi|bye)”/.test(n)).map(([, n]) => n);
  check("their buttons say which message they send or delete", JSON.stringify(snips) === '["Send “hi”","Delete quick message “hi”","Send “bye”","Delete quick message “bye”"]', JSON.stringify(snips));
  await page.focus('#snippets [data-key="del:hi"]');
  await key("Enter");
  check("deleting one moves on to the next", (await focused()).key === "del:bye", JSON.stringify(await focused()));
  await key("Escape");
  check("Escape closes them and goes back to the button", (await focused()).id === "snip-btn" && await page.$eval("#snippets", (n) => n.hidden));
  await page.evaluate(() => { settings.snippets = []; saveSettings(); });
  await page.click("#emote-btn");
  await page.waitForSelector("#picker-list .grid button");
  await page.focus("#picker-list .grid button");
  await key("Escape");
  check("Escape closes the emote picker from its grid too, without opening a phone's keyboard", (await focused()).id === "emote-btn" && await page.$eval("#picker", (n) => n.hidden), JSON.stringify(await focused()));
  await page.focus("#search-btn");
  await key("Enter");
  await page.keyboard.type("zzz-nothing");
  check("the number of matches is said once you pause", await said("0 matches"));
  await key("Escape");
  check("closing the search goes back to its button", (await focused()).id === "search-btn", JSON.stringify(await focused()));

  // ---- the quick switcher holds the keyboard ----
  await page.focus("#clips-btn");
  await key("Control+k");
  await page.waitForSelector(".switcher input");
  const stops = [];
  for (const k of ["Tab", "Tab", "Shift+Tab", "Shift+Tab"]) { await key(k); stops.push(await page.evaluate(() => (document.activeElement.closest(".switcher") ? document.activeElement.tagName : "outside"))); }
  check("Tab goes between the switcher's box and its close button only", stops.join() === "BUTTON,INPUT,BUTTON,INPUT" && (await page.getAttribute(".switcher", "aria-modal")) === "true", stops.join());
  await page.evaluate(() => document.activeElement.blur());
  await key("Escape");
  check("Escape closes it wherever the focus is, and gives it back", !(await page.$(".switcher")) && (await focused()).id === "clips-btn", JSON.stringify(await focused()));
  await page.evaluate(() => openSettings());
  await key("Control+k");
  await key("Escape");
  check("over a dialog, Escape closes the switcher and leaves the dialog", !(await page.$(".switcher")) && await page.$eval("#sheet", (s) => !s.hidden));
  await key("Escape");
  await key("Control+k");
  await page.tap('.switcher button[aria-label="Close quick switcher"]');
  check("its close button closes it", !(await page.$(".switcher")));

  // ---- the clips window ----
  await page.click("#clips-btn");
  await page.waitForSelector("#browse-body .browse-filter select");
  await settle(300);
  let clipNames = await axControls();
  check("every control in the Clips window has a name, also the filter", clipNames.every(([, n]) => n) && clipNames.some(([role, n]) => role === "combobox" && n === "Most viewed from"), JSON.stringify(clipNames.filter(([role, n]) => !n || role === "combobox")));
  check("a list's name never comes from the browser window's own name", await page.evaluate(() => { const was = window.name; window.name = "popup"; const n = dropdown([["a", "A"]], "a", () => {}); window.name = was; return !n.hasAttribute("aria-label"); }));
  check("how many were found is said inside the window", await happens(() => /listed/.test(document.querySelector("#browse-modal .said").textContent)));
  await page.click('#browse-body button[data-mode]:nth-child(2)');
  await settle(300);
  clipNames = await axControls();
  check("...the VODs' sorting too", clipNames.some(([role, n]) => role === "combobox" && n === "Sort"), JSON.stringify(clipNames.filter(([role]) => role === "combobox")));
  await key("Escape");

  // ---- slow mode: the ticking text is only for the eyes ----
  await page.evaluate(() => {
    window.__slow = [];
    new MutationObserver(() => window.__slow.push(document.getElementById("slow-status").textContent)).observe(document.getElementById("slow-status"), { childList: true });
    const t = tabs.get("otherchan");
    window.__old = { settings: t.settings, isMod: t.isMod, exemptDup: t.exemptDup };
    Object.assign(t, { settings: { ...(t.settings || {}), slow_mode: true, slow_mode_wait_time: 2 }, isMod: false, exemptDup: false, slowUntil: 0 });
    activate(t);
    window.__slow.length = 0;
    toolsSent(t);
  });
  check("the countdown is hidden from screen readers", await page.$eval("#slow-note", (n) => !n.hidden && n.getAttribute("aria-hidden") === "true" && !n.hasAttribute("role")));
  await page.waitForFunction(() => document.getElementById("slow-note").hidden, null, { timeout: 5000 });
  await sleep(50);
  const slow = await page.evaluate(() => window.__slow);
  check("they hear when the wait starts and when it's over, and nothing between", JSON.stringify(slow) === '["Slow mode: you can chat again in 2 seconds.","You can chat now."]', JSON.stringify(slow));
  const counts = (patch) => page.evaluate((x) => { Object.assign(active, { settings: { ...active.settings, slow_mode: true, slow_mode_wait_time: 60 }, exemptDup: false }); toolsSent(active); const on = !document.getElementById("slow-note").hidden; if (x === "off") active.settings = { ...active.settings, slow_mode: false }; else active.exemptDup = true; return on; }, patch);
  const gone = () => happens(() => document.getElementById("slow-note").hidden && !active.slowUntil, null, 1500);
  check("the countdown ends when a moderator turns slow mode off", (await counts("off")) && await gone());
  check("...and when your own badges show you're exempt", (await counts("vip")) && await gone());
  check("once that's known it doesn't start", await page.evaluate(() => { active.settings = { ...active.settings, slow_mode: true }; toolsSent(active); return document.getElementById("slow-note").hidden && !active.slowUntil; }));
  await page.evaluate(() => { active.exemptDup = false; toolsSent(active); activate(tabs.get("yappa")); Object.assign(tabs.get("otherchan"), window.__old, { slowUntil: 0 }); });
  check("leaving the channel empties the status", (await page.textContent("#slow-status")) === "" && await page.$eval("#slow-note", (n) => n.hidden));

  // ---- all chats: one Tab stop, arrow keys, Enter ----
  cur().send(chat("999", "ac1", "Painter", "9601", "first line of two", { color: "#FFFF00" }));
  cur().send(chat("888", "ac2", "Painter", "9601", "second line of two", { color: "#FFFF00" }));
  await page.waitForSelector('li[data-id="ac2"]', { state: "attached" });
  await page.evaluate(() => document.activeElement.blur());
  await key("Alt+a");
  await page.waitForSelector("#sheet .combined li[data-channel]");
  const oneStop = () => page.$$eval('#sheet .combined .shared-pill[tabindex="0"]', (p) => p.map((x) => x.getAttribute("aria-label")));
  check("All chats has one Tab stop, on the newest line, saying where it goes", JSON.stringify(await oneStop()) === '["OtherChan: go to this chat"]', JSON.stringify(await oneStop()));
  await page.focus('#sheet .combined .shared-pill[tabindex="0"]');
  await key("ArrowUp");
  const up = await page.evaluate(() => document.activeElement.closest("li").dataset.id);
  cur().send(chat("888", "ac3", "Painter", "9601", "a third line"));
  await page.waitForSelector('#sheet .combined li[data-id="ac3"]');
  check("the arrow keys go from line to line, and a new line doesn't move you", up === "ac1" && (await page.evaluate(() => document.activeElement.closest("li").dataset.id)) === "ac1" && (await oneStop()).length === 1, up);
  await page.evaluate(() => activate(tabs.get("otherchan")));
  await key("Enter");
  check("Enter goes to that chat", await page.evaluate(() => active.login === "yappa" && document.getElementById("sheet").hidden));

  // ---- names in Mentions and Bookmarks are readable on every theme ----
  const lumOf = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const contrast = async (sel) => { // of the text against the first solid background behind it
    const [fg, bg] = await page.$eval(sel, (n) => { const rgb = (c) => c.match(/[\d.]+/g).map(Number); let p = n; while (p && (rgb(getComputedStyle(p).backgroundColor)[3] ?? 1) < 1) p = p.parentElement; return [rgb(getComputedStyle(n).color), rgb(getComputedStyle(p).backgroundColor)]; });
    const [x, y] = [lumOf(fg), lumOf(bg)].sort((m, n) => n - m);
    return (x + 0.05) / (y + 0.05);
  };
  await page.evaluate(() => { toolsMention(active, { message_id: "yellow1", chatter_user_name: "Sunny", color: "#FFFF00", message: { text: "hey" }, ts: Date.now() }, "mention"); toolsBookmark(active, { message_id: "yellow1", chatter_user_name: "Sunny", color: "#FFFF00", message: { text: "hey" }, ts: Date.now() }); });
  for (const [name, alt] of [["Mentions", "Alt+m"], ["Bookmarks", null]]) {
    if (alt) await key(alt); else { await page.click("#profile-btn"); await page.click('#account-menu button:has-text("Bookmarks")'); }
    const at = '#sheet .mention-row:has-text("Sunny") .name';
    await page.waitForSelector(at);
    const dark = await page.$eval(at, (n) => getComputedStyle(n).color);
    await page.evaluate(() => { settings.theme = "light"; saveSettings(); });
    const light = await page.$eval(at, (n) => getComputedStyle(n).color), ratio = await contrast(at);
    check("a yellow name in " + name + " is darkened on the light theme, also when it changes with the list open", dark === "rgb(255, 255, 0)" && light !== dark && ratio >= 4.5, dark + " " + light + " " + ratio);
    await page.evaluate(() => { settings.theme = "dark"; saveSettings(); });
    if (name === "Bookmarks") {
      const rm = (await axControls()).filter(([, n]) => /^Remove/.test(n)).map(([, n]) => n);
      check("a bookmark's Remove says whose message it is", rm.includes("Remove Sunny: “hey”"), JSON.stringify(rm));
      await page.focus('#sheet [data-key^="bookmark:"]');
      await key("Enter");
      check("removing the last bookmark leaves the focus on the heading", (await focused()).tag === "H2" && await said("Bookmark removed."), JSON.stringify(await focused()));
    }
    await key("Escape");
  }
  // Very dark names are lightened as in chat on the dark theme, and keep their own color on the light one.
  await page.evaluate(() => {
    const m = { message_id: "navy1", chatter_user_name: "Navy", color: "#000080", message: { text: "deep" }, ts: Date.now() };
    toolsMention(active, m, "mention"); toolsBookmark(active, m);
  });
  const navyOpens = {
    Mentions: [() => key("Alt+m"), '#sheet .mention-row:has-text("Navy") .name'],
    Bookmarks: [async () => { await page.click("#profile-btn"); await page.click('#account-menu button:has-text("Bookmarks")'); }, '#sheet .mention-row:has-text("Navy") .name'],
    "the user card": [() => page.evaluate(() => { openUserCard(active, { id: "9602", login: "navy", name: "Navy", color: "#000080", badges: [] }); }), "#sheet .card-name"],
  };
  for (const [name, [open, at]] of Object.entries(navyOpens)) {
    await open();
    await page.waitForSelector(at);
    const look = async () => [await page.$eval(at, (n) => getComputedStyle(n).color), await contrast(at)];
    const onDark = await look();
    await page.evaluate(() => { settings.theme = "light"; saveSettings(); });
    const onLight = await look();
    await page.evaluate(() => { settings.theme = "dark"; saveSettings(); });
    check("a very dark name in " + name + " is lightened on the dark theme and its own color on the light one, readable on both", onDark[0] !== onLight[0] && onLight[0] === "rgb(0, 0, 128)" && onDark[1] >= 4.5 && onLight[1] >= 4.5, JSON.stringify([onDark, onLight]));
    await settle(200);
    await page.evaluate(() => closeSheet());
  }
  await page.evaluate(() => { settings.bookmarks = settings.bookmarks.filter((b) => b.id !== "navy1"); saveSettings(); });

  // ---- whispers and Discover ----
  cur().send(msg("notification", { subscription: { type: "user.whisper.message" }, event: { from_user_id: "7010", from_user_login: "whisperer", from_user_name: "Whisperer", to_user_id: "111", whisper_id: "ax1", whisper: { text: "hello again" } } }));
  await page.waitForSelector("#profile-btn.has-whisper");
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Whispers")');
  await page.waitForSelector(".tool-thread");
  await page.focus(".tool-thread");
  const thread = (await focused()).key;
  await key("Enter");
  await page.waitForSelector("#whisper-log");
  check("opening a whisper thread keeps the focus in the dialog", (await focused()).key === "back", JSON.stringify(await focused()));
  check("...and its messages are a labelled log", await page.$eval("#whisper-log", (l) => l.getAttribute("role") === "log" && /^Whispers with /.test(l.getAttribute("aria-label"))));
  await key("Enter");
  check("going back returns to the thread you came from", (await focused()).key === thread, JSON.stringify(await focused()));
  await key("Escape");
  await page.evaluate(() => document.activeElement.blur());
  await page.click("#profile-btn");
  await page.click('#account-menu button:has-text("Discover streams")');
  await page.waitForSelector("#discover-results .disc-row");
  const opens = (await axControls()).filter(([, n]) => /^Open ./.test(n)).map(([, n]) => n);
  check("each Open in Discover names its channel", opens.length >= 1 && new Set(opens).size === opens.length, JSON.stringify(opens));
  await key("Escape");

  // ---- text and controls stand out in all three themes (WCAG 2.2: text 4.5:1), and fit a 320px screen ----
  await page.evaluate(() => { settings.snippets = [{ label: "hi", text: "hello all" }]; saveSettings(); });
  const before = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 640 });
  const views = [
    ["mod tools", () => page.click("#modtools-btn"), ".modtools", [".modtools .browse-tabs button:not(.on)", ".modtools .browse-tabs button.on", ".modes-grid label"]],
    ["the switcher", () => key("Control+k"), ".switcher", [".sw-kind", ".sw-label", ".sw-head .icon-btn"]],
    ["the tab menu", async () => { await page.click("#profile-btn"); await page.click('#account-menu button:has-text("Tab options")'); }, ".tab-menu", [".tab-menu button", ".tab-menu button.danger"]],
    ["quick messages", () => page.click("#snip-btn"), "#snippets", [".snip-main b", ".snip-main .hint", ".snip-del"]],
    ["all chats", () => page.evaluate(() => { document.activeElement.blur(); }).then(() => key("Alt+a")), ".combined", ["button.shared-pill"]],
  ];
  for (const theme of ["dark", "light", "contrast"]) {
    await page.evaluate((t) => { settings.theme = t; saveSettings(); }, theme);
    const low = [], off = [];
    const ofLive = await contrast("#live .uptime");
    if (ofLive < 4.5) low.push("live " + ofLive.toFixed(2));
    for (const [name, open, box, parts] of views) {
      await open();
      await page.waitForSelector(box);
      await settle(200);
      for (const sel of parts) { const c = await contrast(sel); if (c < 4.5) low.push(sel + " " + c.toFixed(2)); }
      const over = await page.$eval(box, (n) => { const q = n.getBoundingClientRect(); return q.left < 0 || q.right > innerWidth + 0.5 || q.top < 0 || n.scrollWidth > n.clientWidth + 1; });
      if (over) off.push(name);
      if (process.env.A11Y_SHOTS) await page.screenshot({ path: dir + "/a11y-" + theme + "-" + name.replace(/\W+/g, "-") + ".png" });
      await key("Escape");
      await page.evaluate(() => { closeSheet(); });
    }
    check("the tools' text has 4.5:1 contrast on the " + theme + " theme", low.length === 0, low.join(", "));
    check("...and nothing runs off a 320px screen", off.length === 0, off.join(", "));
  }
  if (process.env.A11Y_SHOTS) for (const [w, h] of [[390, 760], [1280, 800]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.evaluate(() => { settings.theme = "dark"; saveSettings(); });
    await page.focus("#live");
    await key("Shift+Tab"); await key("Tab");
    await settle(200);
    await page.screenshot({ path: dir + "/a11y-" + w + "-live.png" });
    for (const [name, open, box] of views) { await open(); await page.waitForSelector(box); await settle(200); await page.screenshot({ path: dir + "/a11y-" + w + "-" + name.replace(/\W+/g, "-") + ".png" }); await key("Escape"); await page.evaluate(() => closeSheet()); }
    await page.evaluate(() => document.querySelector('li[data-id="axcard"] .name').click());
    await settle(200);
    await page.screenshot({ path: dir + "/a11y-" + w + "-card.png" });
    await key("Escape");
  }
  await page.evaluate(() => { settings.theme = "dark"; settings.snippets = []; saveSettings(); document.activeElement.blur(); });
  await page.setViewportSize(before);
  await ax.detach();
}

// =============== the message limit counts characters ===============
{
  const r = await page.evaluate(() => {
    const smile = "\u{1F600}", out = {};
    composer.setText(smile.repeat(300));
    out.emoji = [...composer.getText()].length;
    composer.setText("a" + smile.repeat(600));
    out.long = [...composer.getText()].length;
    out.whole = !/\ufffd/.test(new TextDecoder().decode(new TextEncoder().encode(composer.getText())));
    composer.setText("x".repeat(501));
    out.letters = composer.getText().length;
    composer.setText(smile.repeat(300));
    insertEmote("Kappa");
    out.inserted = composer.getText().includes("Kappa");
    composer.setText("");
    return out;
  });
  check("300 emoji fit in the message box; longer text is cut at 500 characters, never through an emoji", JSON.stringify(r) === JSON.stringify({ emoji: 300, long: 500, whole: true, letters: 500, inserted: true }), JSON.stringify(r));
}

// =============== moving to a new address ===============
{
  const oldSettings = JSON.stringify({ ...JSON.parse(await page.evaluate(() => localStorage.getItem("settings"))), rules: [{ phrase: "moved", user: "" }] });
  const p2 = await ctx.newPage();
  p2.on("pageerror", (e) => errors.push("p2: " + e.message));
  await p2.goto("https://old.test/seed");
  await p2.evaluate((st) => { localStorage.setItem("settings", st); localStorage.setItem("tabs", '["otherchan","yappa"]'); localStorage.setItem("lastChannel", "otherchan"); }, oldSettings);
  await page.evaluate(() => localStorage.clear()); // the new address starts empty
  const asked = [];
  let agree = true;
  p2.on("dialog", (d) => { asked.push(d.message()); return agree ? d.accept() : d.dismiss(); });
  await p2.goto("https://old.test/");
  await p2.waitForURL("https://yappa.test/**");
  await p2.waitForFunction(() => document.querySelectorAll(".tab").length === 2, null, { timeout: 5000 });
  const moved = await p2.evaluate(() => ({ hash: location.hash, rules: settings.rules, tabs: localStorage.getItem("tabs"), active: active && active.login }));
  check("old address carries tabs and settings to the new one", moved.hash === "#otherchan" && moved.rules[0].phrase === "moved" && moved.tabs === '["otherchan","yappa"]' && moved.active === "otherchan", JSON.stringify(moved));
  check("...after asking", asked.length === 1 && /old address/.test(asked[0]), JSON.stringify(asked));
  // A sign-in error that lands on the old address survives the hop to the new one.
  await p2.goto("https://old.test/?error=state");
  await p2.waitForURL("https://yappa.test/**");
  await p2.waitForSelector("#error:not([hidden])");
  check("sign-in error on the old address is shown at the new one", /didn't complete/.test(await p2.textContent("#error")));
  // An import link never overwrites a browser that already has data.
  await p2.goto("https://yappa.test/?reload#import=" + encodeURIComponent(JSON.stringify({ settings: JSON.stringify({ rules: [{ phrase: "evil", user: "" }] }) })));
  await p2.waitForFunction(() => typeof settings !== "undefined");
  check("import doesn't overwrite existing data", (await p2.evaluate(() => settings.rules[0].phrase)) === "moved" && !(await p2.evaluate(() => location.hash)).includes("import") && asked.length === 1);
  await p2.goto("https://yappa.test/?error=constructor");
  await p2.waitForFunction(() => typeof settings !== "undefined");
  check("an error code that is an object's built-in property shows nothing", await p2.$eval("#error", (e) => e.hidden));

  // The usual case: not signed in at the new address yet, so the sign-in page and Twitch come in between.
  // Storage is only touched from a page that isn't the app: one still starting up would write its own data back.
  const leaveApp = () => p2.goto("https://yappa.test/theme.js");
  await leaveApp();
  const kept = await p2.evaluate(() => JSON.stringify(localStorage));
  const fresh = async (first = {}) => { await leaveApp(); await p2.evaluate((d) => { localStorage.clear(); sessionStorage.clear(); for (const [k, v] of Object.entries(d)) localStorage.setItem(k, v); }, first); };
  const importLink = (data) => "https://yappa.test/?i=" + Math.random() + "#import=" + encodeURIComponent(JSON.stringify(Object.fromEntries(Object.entries(data).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]))));
  syncMockOff = true;
  asked.length = 0;
  await fresh();
  signedOutPage = true;
  await p2.goto("https://old.test/");
  await p2.waitForURL("https://yappa.test/**");
  await p2.waitForSelector("main.signin");
  check("the sign-in page takes the moved data out of the address", !(await p2.evaluate(() => location.href)).includes("import"));
  await p2.goto("https://elsewhere.test/"); // (Twitch)
  signedOutPage = false;
  await p2.goto("https://yappa.test/");
  await p2.waitForFunction(() => document.querySelectorAll(".tab").length === 2, null, { timeout: 5000 });
  check("moving while signed out: tabs and settings arrive after signing in", (await p2.evaluate(() => settings.rules[0].phrase)) === "moved" && asked.length === 1 && (await p2.evaluate(() => sessionStorage.length)) === 0);
  await p2.evaluate(() => activate(tabs.get("yappa"))); // (so it's not simply the last one used)
  signedOutPage = true;
  await p2.goto("https://yappa.test/?l=1#otherchan");
  await p2.waitForSelector("main.signin");
  await p2.goto("https://elsewhere.test/");
  signedOutPage = false;
  await p2.goto("https://yappa.test/");
  await p2.waitForFunction(() => active && active.login === "otherchan", null, { timeout: 5000 }).catch(() => {});
  check("a link to a channel survives signing in", (await p2.evaluate(() => active && active.login)) === "otherchan");
  await p2.evaluate(() => sessionStorage.setItem("arrivedChannel", "#otherchan"));
  await p2.goto("https://yappa.test/?l=2#yappa");
  await p2.waitForFunction(() => active, null, { timeout: 5000 });
  check("...but a channel in the address wins", (await p2.evaluate(() => active.login)) === "yappa");

  // Anyone can make an import link: it's asked about, checked, and can't give consent for you.
  const crafted = { settings: { history: true, rules: [null, { phrase: "ok", user: "" }], hidden: null, favEmotes: [{ name: "x", url: "https://evil.test/x.png" }], notes: { 1: { label: "a", color: "url(https://evil.test)" } }, mute: { words: [5, "spam"] }, previews: { images: true }, sync: false, junk: 1 }, tabs: ["yappa", "<b>", 7], lastChannel: "yappa", recentEmotes: [null] };
  const historyBefore = log.history.length;
  agree = false;
  asked.length = 0;
  await fresh();
  await p2.goto(importLink(crafted));
  await p2.waitForFunction(() => typeof settings !== "undefined" && me);
  check("declining an import changes nothing", asked.length === 1 && /Syncing/.test(asked[0]) && (await p2.evaluate(() => settings.rules.length === 0 && settings.sync !== false && !tabs.size && !location.hash.includes("import"))));
  agree = true;
  await fresh();
  await p2.goto(importLink(crafted));
  await p2.waitForFunction(() => tabs.size === 1, null, { timeout: 5000 });
  await p2.waitForFunction(() => document.querySelector(".tab.joined"), null, { timeout: 5000 });
  const got = await p2.evaluate(() => ({ history: settings.history, rules: settings.rules, hidden: settings.hidden, fav: settings.favEmotes, notes: settings.notes, words: settings.mute.words, images: settings.previews.images, sync: settings.sync, junk: "junk" in settings, tabs: [...tabs.keys()], recent: recentEmotes() }));
  check("an accepted import is checked entry by entry and never agrees to history or outside pictures", JSON.stringify(got) === JSON.stringify({ history: null, rules: [{ phrase: "ok", user: "" }], hidden: [], fav: [], notes: { 1: { label: "a", color: "", login: "", note: "" } }, words: ["spam"], images: false, sync: false, junk: false, tabs: ["yappa"], recent: [] }) && log.history.length === historyBefore, JSON.stringify(got));
  await fresh();
  await p2.goto(importLink({ settings: { highlights: "one, two" } }));
  await p2.waitForFunction(() => typeof settings !== "undefined");
  check("highlight words from very old versions still come along", JSON.stringify(await p2.evaluate(() => settings.rules.map((r) => r.phrase))) === '["one","two"]');
  syncMockOff = false;

  // The sign-in page on a tiny or zoomed screen, and as a window another site opened.
  signedOutPage = true;
  await p2.goto("https://yappa.test/?error=denied");
  await p2.setViewportSize({ width: 320, height: 180 });
  const reach = await p2.evaluate(() => { const box = document.querySelector("main"), b = document.querySelector(".btn"); const top = document.querySelector("h1").getBoundingClientRect().top; box.scrollTop = 9999; const link = [...document.querySelectorAll("a")].at(-1).getBoundingClientRect(); return { top, scrolled: box.scrollTop > 0, link: link.bottom <= innerHeight, wide: box.scrollWidth <= innerWidth, btn: !!b }; });
  check("the sign-in page scrolls when it doesn't fit", reach.top >= 0 && reach.scrolled && reach.link && reach.wide, JSON.stringify(reach));
  await p2.setViewportSize({ width: 390, height: 760 });
  await p2.goto("https://elsewhere.test/");
  const [popup] = await Promise.all([ctx.waitForEvent("page"), p2.evaluate(() => { window.w = window.open("https://yappa.test/"); })]);
  await popup.waitForSelector("main.signin");
  check("another site can't keep hold of a window it opened the app in", await p2.waitForFunction(() => window.w.closed, null, { timeout: 3000 }).then(() => true, () => false));
  await popup.close();
  signedOutPage = false;
  await p2.goto("https://old.test/seed"); // (away from the app, so nothing saves over what's put back)
  await page.evaluate((d) => { localStorage.clear(); for (const [k, v] of Object.entries(JSON.parse(d))) localStorage.setItem(k, v); }, kept);
  await p2.close();
}


// =============== opening the app (cold start) ===============
{
  syncMockOff = true;
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("tabs") || "[]"));
  await page.evaluate(() => localStorage.setItem("tabs", '["otherchan","yappa"]'));
  await page.evaluate(() => localStorage.setItem("lastChannel", "yappa"));
  await page.evaluate(() => localStorage.setItem("chanIds", '{"yappa":{"id":"999"},"otherchan":{"id":"888"}}')); // remembered from an earlier visit
  await page.evaluate(() => { settings.history = true; saveSettings(); });
  log.emotes = [];
  const histBefore = log.history.length, subsBefore = log.subs.length;
  const statusUrls = [], apiOrder = [];
  const onReq = (r) => { if (r.url().includes("/api/status")) statusUrls.push(r.url()); if (r.url().includes("/api/chat/")) apiOrder.push(new URL(r.url()).pathname + new URL(r.url()).search); };
  page.on("request", onReq);
  await page.goto("https://yappa.test/?cold=1#yappa");
  await page.waitForFunction(() => document.querySelectorAll(".tab.joined").length >= 2, null, { timeout: 8000 });
  await settle(500);
  page.off("request", onReq);
  const subs = log.subs.slice(subsBefore).map((x) => x.split("@")[0]);
  check("the tab you're looking at is joined first", subs[0] === "yappa", JSON.stringify(subs));
  check("the first status call also fetches the synced settings, and is made only once (started early by theme.js)", statusUrls.length === 1 && statusUrls[0].includes("sync=1") && (await page.evaluate(() => window.earlyStatus === null)), JSON.stringify(statusUrls));
  const iBadges = apiOrder.indexOf("/api/chat/badges?broadcaster_id=999"), iSub = apiOrder.indexOf("/api/chat/subscribe");
  check("the open channel's badges are requested from the remembered id, before the join, and only once", iBadges >= 0 && iSub >= 0 && iBadges < iSub && apiOrder.filter((x) => x === "/api/chat/badges?broadcaster_id=999").length === 1, JSON.stringify(apiOrder));
  check("Twitch emotes are fetched for the open tab only at first", JSON.stringify(log.emotes) === '["999"]', JSON.stringify(log.emotes));
  const h = log.history.slice(histBefore);
  check("...and so is the history: asked for early, then just the gap up to the join", h.length === 2 && h[0] === "yappa?limit=100" && /^yappa\?limit=100&after=\d+$/.test(h[1]), JSON.stringify(h));
  check("the early history shows once, without duplicates", await page.evaluate(() => { const ids = [...document.querySelectorAll(".messages:not([hidden]) li.msg")].map((l) => l.dataset.id).filter(Boolean); return ids.length > 0 && new Set(ids).size === ids.length; }));
  const marks = await page.evaluate(() => startup);
  check("startup timings are recorded in order", marks.status > 0 && marks.socket >= 0 && marks.firstJoin >= marks.socket && marks.allJoined >= marks.firstJoin, JSON.stringify(marks));
  await page.click('.tab:has(.tab-name:text-is("OtherChan"))');
  await page.waitForFunction(() => document.querySelector(".messages:not([hidden]) li.historical"), null, { timeout: 5000 });
  await settle(400);
  check("a background tab fetches its emotes and history when first opened", JSON.stringify(log.emotes) === '["999","888"]' && log.history.length === histBefore + 3 && /^otherchan\?/.test(log.history.at(-1)), JSON.stringify([log.emotes, log.history.slice(histBefore)]));
  await openSettingsUI();
  check("Settings shows where startup time went", /Startup timings/.test(await page.textContent("#sheet")) && /signed in \d/.test(await page.textContent("#sheet")));
  await page.keyboard.press("Escape");
  await page.evaluate((t) => localStorage.setItem("tabs", JSON.stringify(t)), saved);
}

// Notifications use the icon's versioned address: without its ?v= the browser downloads it again for each one.
{
  const icons = await page.evaluate(async () => {
    const real = Object.getOwnPropertyDescriptor(window, "Notification"), show = ServiceWorkerRegistration.prototype.showNotification, seen = [], was = settings.notify;
    class Fake { static permission = "granted"; constructor(title, o) { seen.push(o.icon); } }
    Object.defineProperty(window, "Notification", { value: Fake, configurable: true, writable: true });
    ServiceWorkerRegistration.prototype.showNotification = async (title, o) => { seen.push(o.icon); };
    settings.notify = true;
    alertFor({ login: "elsewhere" }, { chatter_user_name: "X", message: { text: "hi" }, message_id: "n1" });
    window.toolsHandleEvent("user.whisper.message", { from_user_id: "7010", from_user_login: "whisperer", from_user_name: "Whisperer", whisper_id: "w9", whisper: { text: "hi" } }, null, Date.now());
    for (let i = 0; i < 50 && seen.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    settings.notify = was;
    ServiceWorkerRegistration.prototype.showNotification = show;
    Object.defineProperty(window, "Notification", real);
    return seen;
  });
  const want = "https://yappa.test" + html.match(/\/icons\/icon-192\.png\?v=\w+/)[0];
  check("mention and whisper notifications use the cached, versioned icon", icons.length === 2 && icons.every((i) => i === want), JSON.stringify(icons));
}

// =============== pinch zoom magnifies the app instead of squeezing it ===============
{
  const cdp = await ctx.newCDPSession(page);
  const size = () => page.evaluate(() => ({ scale: Math.round(visualViewport.scale * 10) / 10, app: document.querySelector(".app").offsetHeight, list: active.list.offsetHeight, moved: document.querySelector(".app").style.transform }));
  const flat = await size();
  await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
  await happens(() => visualViewport.scale > 1.9);
  await settle(300);
  const zoomed = await size();
  check("zoomed in to 2x, the app and the chat keep their size", zoomed.scale === 2 && zoomed.app === flat.app && zoomed.list === flat.list && zoomed.moved === "", JSON.stringify([flat, zoomed]));
  await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
  await happens(() => visualViewport.scale < 1.1);
  // A keyboard still shrinks it (a smaller window stands in for one).
  await page.setViewportSize({ width: 390, height: 460 });
  check("with a keyboard open the app shrinks to what's left", await happens(() => document.querySelector(".app").offsetHeight === 460), JSON.stringify(await size()));
  await page.setViewportSize({ width: 390, height: 760 });
  await settle(200);
  check("text fields are 16px on a touch screen, so iOS doesn't zoom in on them", await page.evaluate(() => { openSettings(); const small = [...document.querySelectorAll("input:not([type=checkbox]):not([type=file]), select, textarea, .composer")].filter((n) => parseFloat(getComputedStyle(n).fontSize) < 16).map((n) => n.id || n.className || n.placeholder); closeSheet(); return small.length === 0; }));
}

// =============== log out (last: it closes every tab) ===============
{
  await page.evaluate(() => { window.__homed = 0; nav.home = (code) => { window.__homed++; window.__homeCode = code; }; });
  const before = log.logouts || 0;
  await page.evaluate(() => { openTab("alphachan", false); openTab("yappa"); saveTabs(); });
  const keptBefore = await page.evaluate(() => [localStorage.getItem("tabs"), localStorage.getItem("lastChannel")]);
  const openTabs = await page.evaluate(() => tabs.size);
  logoutAnswer = { status: 503, json: { ok: false, error: "The server is updating; try again in a minute.", retry: true } };
  await page.evaluate(() => logout());
  check("a failed log-out says so and leaves everything open", openTabs > 0 && (await page.evaluate(() => tabs.size)) === openTabs && (await page.evaluate(() => window.__homed)) === 0 && /still signed in/.test(await page.textContent("#error")));
  check("...and working: changes to the tabs are saved again", await page.evaluate(() => tabsFrozen === false));
  await page.evaluate(() => setError(""));
  logoutAnswer = null;
  log.logouts = before;
  await page.evaluate(() => { settings.rules = [...settings.rules, { phrase: "lastminute", user: "" }]; saveSettings(); return logout(); });
  check("a change made just before logging out is sent while still signed in", JSON.stringify(syncStore.settings.rules).includes("lastminute"));
  const keptAfter = await page.evaluate(() => [localStorage.getItem("tabs"), localStorage.getItem("lastChannel")]);
  check("logging out keeps the saved tabs and the last channel for when you're back", JSON.parse(keptBefore[0]).length > 1 && JSON.stringify(keptAfter) === JSON.stringify(keptBefore) && (await page.evaluate(() => tabs.size === 0 && active === null && document.getElementById("video").hidden)), JSON.stringify([keptBefore, keptAfter]));
  check("logging out signs out on the server, then returns to the front page", (log.logouts || 0) === before + 1 && (await page.evaluate(() => window.__homed)) === 1 && (await page.evaluate(() => window.__homeCode)) === undefined);
  logoutAnswer = { json: { ok: true, disconnected: false } };
  await page.evaluate(() => logout());
  check("if Twitch couldn't be disconnected, the front page is told to say so", (await page.evaluate(() => window.__homeCode)) === "connected");
  logoutAnswer = null;
}

// =============== sync, accounts and startup, each on a fresh page (the main page is done) ===============
{
  await page.goto("about:blank");
  syncMockOff = false;
  const user = (id, extra = {}) => ({ login: "user" + id, userId: id, displayName: "User" + id, avatar: null, missingScopes: [], missingOptionalScopes: [], ...extra });
  const answer = (u, id, extra) => ({ ...(u.searchParams.has("sync") ? { sync: syncStore && { ...syncStore, now: Date.now() } } : {}), twitch: id ? user(id, extra) : null, cycle });
  /** Opens the app in a browser holding `stored` (null: as the last page left it). */
  const start = async (stored, { wait = true, hash = "", arrived = "", timing = {}, deaf = false } = {}) => { // (deaf: hears nothing about other tabs' changes)
    const p = await ctx.newPage();
    p.on("pageerror", (e) => errors.push("fresh page: " + e.message));
    p.on("dialog", (d) => d.accept());
    await p.routeWebSocket(/irc-ws\.chat\.twitch\.tv/, () => {});
    await p.routeWebSocket(/eventsub\.wss\.twitch\.tv/, (ws) => { p.sock = ws; ws.send(msg("session_welcome", { session: { id: "fresh", keepalive_timeout_seconds: 30 } })); });
    await p.addInitScript((t) => { Object.assign(window.__timing, t); }, timing);
    if (deaf) await p.addInitScript(() => { window.addEventListener("storage", (e) => e.stopImmediatePropagation()); });
    await p.goto("https://yappa.test/app.css");
    if (stored) await p.evaluate((o) => { localStorage.clear(); for (const [k, v] of Object.entries(o)) localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v)); }, stored);
    if (arrived) await p.evaluate((c) => sessionStorage.setItem("arrivedChannel", c), arrived);
    await p.goto("https://yappa.test/" + hash);
    if (wait) await p.waitForFunction(() => restored);
    return p;
  };
  const read = (p) => p.evaluate(() => ({ open: [...tabs.keys()], active: active && active.login, saved: localStorage.getItem("tabs"), last: localStorage.getItem("lastChannel"), notes: settings.notes, snippets: settings.snippets.map((x) => x.text), sync: settings.sync, history: settings.history, fontSize: settings.fontSize, syncAt: Number(localStorage.getItem("syncAt")), unsent: localStorage.getItem("syncChangedAt"), all: JSON.stringify(localStorage) }));
  const posts = () => (log.sync || []).length;
  const until = async (fn, ms = 3000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (await fn()) return true; return false; };
  const snip = (text) => ({ label: text.slice(0, 20), text });
  const ago = (ms) => Date.now() - ms;
  const MIN = 60000;
  let p, s, n;

  // ---- two people, one browser ----
  statusMock = (u) => answer(u, "222");
  syncStore = { at: ago(60 * MIN), settings: { notes: { 7: { login: "x", label: "Bs own", color: "", note: "" } } }, tabs: ["alphachan"], pinned: null };
  n = posts();
  const dataOfA = { dataOwner: "111", syncAt: String(ago(MIN)), settings: { history: true, fontSize: 18, notes: { 9: { login: "y", label: "private to A", color: "", note: "" } } }, tabs: ["otherchan"], lastChannel: "otherchan", pinnedVideo: "otherchan", recentEmotes: "[]" };
  p = await start(dataOfA, { hash: "#otherchan" });
  await sleep(300);
  s = await read(p);
  check("another account in the same browser gets its own data, not the last person's", JSON.stringify(s.notes) === JSON.stringify(syncStore.settings.notes) && JSON.stringify(s.open) === '["alphachan"]' && !s.all.includes("private to A"), JSON.stringify(s));
  check("...nothing of theirs is sent to it", !JSON.stringify((log.sync || []).slice(n)).includes("private to A") && syncStore.tabs[0] === "alphachan" && syncStore.settings.notes[7]);
  check("...the device's text size stays, but agreeing to the history service was the other person's", s.fontSize === 18 && s.history === null);
  await p.evaluate(() => { window.__reloads = 0; nav.reload = () => { window.__reloads++; }; settings.snippets = [{ label: "b", text: "from B" }]; });
  statusMock = (u) => answer(u, "333");
  n = posts();
  await p.evaluate(() => refreshStatus());
  await p.evaluate(() => saveTabs());
  await sleep(200);
  check("someone else signing in from another browser tab reloads the page instead of mixing the two", (await p.evaluate(() => window.__reloads)) === 1 && posts() === n && (await p.evaluate(() => me.userId)) === "222");
  await p.close();

  // A page that never got a status answer still holds what it read when it loaded, while someone signs in from another tab.
  for (const told of [true, false]) { // (false: the browser never told the page, for example because it was suspended)
    const how = told ? "" : ", also when it only finds out on its next status answer";
    statusMock = () => ({ httpStatus: 401, ok: false, error: "Sign in again.", signedOut: true });
    const own = { notes: { 7: { login: "x", label: "Bs own", color: "", note: "" } } };
    syncStore = { at: ago(60 * MIN), settings: own, tabs: ["alphachan"], pinned: null };
    p = await start({ ...dataOfA, syncChangedAt: String(ago(MIN)) }, { wait: false, deaf: !told });
    await p.waitForFunction(() => !document.getElementById("expired").hidden);
    await p.evaluate(() => { window.oldPage = true; });
    n = posts();
    statusMock = (u) => answer(u, "222");
    const other = await start(null);
    if (!told) {
      check("(the page wasn't told)", await p.evaluate(() => window.oldPage === true && loadedFor === null));
      await p.evaluate(() => { window.dispatchEvent(new Event("focus")); });
    }
    // (typeof: the check also runs while the page is reloading, before app.js is there)
    const reloaded = await p.waitForFunction(() => !window.oldPage && typeof restored !== "undefined" && restored, null, { timeout: 4000 }).then(() => true, () => false);
    await sleep(300);
    s = await read(p);
    check("a page left at \"Sign in again\" starts over when someone else signs in from another tab" + how, reloaded && s.notes[7] && !s.notes[9] && s.history !== true && JSON.stringify(s.open) === '["alphachan"]', JSON.stringify([reloaded, s]));
    check("...and sends none of the last person's data to them", !JSON.stringify((log.sync || []).slice(n)).includes("private to A") && JSON.stringify(syncStore.settings.notes) === JSON.stringify(own.notes), JSON.stringify(syncStore));
    await p.close();
    await other.close();
  }

  // A channel link opened while signed out (theme.js put it aside) by someone other than the last person here.
  statusMock = (u) => answer(u, "222");
  for (const [link, stored, opens, what] of [
    ["#yappa", dataOfA, true, "a channel link opened before signing in still opens when the account is a different one"],
    ["#otherchan", { ...dataOfA, lastChannel: "yappa" }, false, "...but not a channel the last person had open"],
    ["#otherchan", { ...dataOfA, tabs: ["yappa"] }, false, "...or was last on"],
  ]) {
    syncStore = { at: ago(60 * MIN), settings: {}, tabs: ["alphachan"], pinned: null };
    p = await start(stored, { arrived: link });
    s = await read(p);
    const want = opens ? ["alphachan", link.slice(1)] : ["alphachan"];
    check(what, JSON.stringify(s.open) === JSON.stringify(want) && s.active === want.at(-1) && !s.all.includes("private to A"), JSON.stringify(s));
    await p.close();
  }

  statusMock = (u) => answer(u, "222");
  syncStore = null;
  p = await start({ ...dataOfA, settings: { ...dataOfA.settings, sync: false } });
  s = await read(p);
  check("...also with syncing off and no copy in the account: it starts clean, with syncing on", Object.keys(s.notes).length === 0 && s.open.length === 0 && s.sync === true, JSON.stringify(s));
  await p.close();
  statusMock = (u) => answer(u, "111");
  p = await start(null);
  s = await read(p);
  check("...and data that was never synced is there again when its owner comes back", s.notes[9] && s.notes[9].label === "private to A" && s.open[0] === "otherchan" && s.history === true, JSON.stringify(s));
  await p.close();

  // Syncing is each person's own choice: what one of them picks must not decide over the other's data.
  const setSync = (q, on) => q.evaluate((v) => { settings.sync = v; saveSettings(); }, on);
  for (const copy of [{ at: ago(60 * MIN), settings: { notes: { 5: { login: "z", label: "ancient", color: "", note: "" } } }, tabs: ["yappa"], pinned: null }, null]) {
    statusMock = (u) => answer(u, "222");
    syncStore = null;
    p = await start({ ...dataOfA, settings: { ...dataOfA.settings, sync: false } });
    await setSync(p, true);
    await sleep(150);
    await p.close();
    statusMock = (u) => answer(u, "111");
    syncStore = copy;
    n = posts();
    p = await start(null);
    await sleep(200);
    s = await read(p);
    check(`syncing off stays off for its owner after someone else turned it on (${copy ? "an old copy in the account" : "no copy"}): local data kept, nothing sent`, s.sync === false && s.notes[9] && !s.notes[5] && s.open[0] === "otherchan" && posts() === n && syncStore === copy, JSON.stringify(s));
    await p.close();
  }
  statusMock = (u) => answer(u, "222");
  syncStore = null;
  p = await start(dataOfA);
  await setSync(p, false);
  await p.close();
  statusMock = (u) => answer(u, "111");
  syncStore = { at: ago(MIN), settings: { notes: dataOfA.settings.notes }, tabs: ["otherchan"], pinned: null };
  p = await start(null);
  s = await read(p);
  check("...and someone else turning it off doesn't keep the owner from getting the account's copy", s.sync === true && s.notes[9] && s.open[0] === "otherchan", JSON.stringify(s));
  await p.close();

  const { dataOwner, ...noOwner } = dataOfA;
  syncStore = null;
  p = await start(noOwner);
  s = await read(p);
  check("a browser from before owners were recorded keeps its data", s.notes[9] && s.open[0] === "otherchan" && (await p.evaluate(() => localStorage.getItem("dataOwner"))) === "111", JSON.stringify(s));
  await p.close();

  // ---- unsent changes ----
  const mine = { dataOwner: "111", settings: { history: false }, tabs: ["yappa"], lastChannel: "yappa" };
  const v1 = ago(10 * MIN);
  syncStore = { at: v1, settings: {}, tabs: ["yappa"], pinned: null };
  syncDown = true;
  p = await start({ ...mine, syncAt: String(v1) }, { timing: { sync: 60000 } });
  n = posts();
  await sleep(150);
  check("opening the app sends nothing and marks nothing as changed", posts() === n && (await read(p)).unsent === null);
  await p.evaluate(() => { settings.snippets = [{ label: "q", text: "quick change" }]; saveSettings(); });
  await p.goto("https://yappa.test/app.css"); // gone before the change was sent (and the last try fails)
  syncDown = false;
  n = posts();
  await p.goto("https://yappa.test/");
  await p.evaluate(() => { syncDelayMs = 60; });
  await p.waitForFunction(() => restored);
  await p.evaluate(() => { if (changedAt) scheduleSync(); });
  check("a change made just before closing the app is sent at the next start", await until(() => syncStore.settings.snippets && syncStore.settings.snippets[0].text === "quick change") && posts() === n + 1 && await until(async () => (await read(p)).unsent === null), JSON.stringify(syncStore));
  check("...and the device remembers the time the server gave it", (await read(p)).syncAt === syncStore.at);

  // offline edit, an older change from elsewhere, then back
  syncDown = true;
  await p.evaluate(() => { settings.snippets = [{ label: "n", text: "newer, unsent" }]; saveSettings(); });
  await until(async () => (await read(p)).unsent);
  await sleep(150);
  syncDown = false;
  syncStore = { at: Date.now() - 30000, settings: { snippets: [snip("older, elsewhere")] }, tabs: ["yappa"], pinned: null };
  await p.evaluate(() => syncPull(false));
  check("a newer change that couldn't be sent survives a pull and is sent", await until(() => syncStore.settings.snippets[0].text === "newer, unsent") && (await read(p)).snippets[0] === "newer, unsent", JSON.stringify(syncStore));
  syncDown = true;
  await p.evaluate(() => { settings.snippets = [{ label: "n", text: "back online" }]; saveSettings(); });
  await sleep(250);
  syncDown = false;
  await p.evaluate(() => window.dispatchEvent(new Event("online")));
  check("...and one is tried again when the connection comes back", await until(() => syncStore.settings.snippets[0].text === "back online"));

  // an unsent change that is older than the account's copy gives way
  await p.close();
  syncStore = { at: ago(1000), settings: { snippets: [snip("newest")] }, tabs: ["yappa", "alphachan"], pinned: null };
  p = await start({ ...mine, syncAt: String(v1), syncChangedAt: String(ago(5 * MIN)), settings: { history: false, snippets: [snip("stale")] } });
  s = await read(p);
  check("an unsent change older than the account's copy gives way to it", s.snippets[0] === "newest" && s.open.length === 2 && s.unsent === null, JSON.stringify(s));

  // ---- clocks ----
  syncStore = { at: Date.now() + 5 * MIN, settings: { snippets: [snip("fast clock")] }, tabs: ["yappa"], pinned: null };
  await p.evaluate(() => syncPull(false));
  await p.evaluate(() => { settings.snippets = [{ label: "m", text: "my new one" }]; saveSettings(); });
  await until(() => syncStore.settings.snippets[0].text === "my new one");
  await sleep(100);
  check("an edit isn't undone because another device's clock runs ahead", (await read(p)).snippets[0] === "my new one" && syncStore.settings.snippets[0].text === "my new one", JSON.stringify(syncStore));
  await p.close();
  syncStore = { at: ago(MIN), settings: { snippets: [snip("current")] }, tabs: ["yappa"], pinned: null };
  n = posts();
  p = await start({ ...mine, syncAt: String(Date.now() + 1440 * MIN), settings: { history: false, snippets: [snip("old")] } });
  await sleep(200);
  check("a device that saved a future time adopts the account's copy instead of pushing its old one", (await read(p)).snippets[0] === "current" && posts() === n);

  // ---- tabs from another device ----
  syncStore = { at: Date.now(), settings: {}, tabs: ["yappa", "alphachan"], pinned: "alphachan" };
  await p.evaluate(() => syncPull(false));
  n = posts();
  await p.evaluate(() => { saveTabs(); });
  await sleep(150);
  check("another device's tabs wait while the app is open, and nothing is sent back for that", JSON.stringify((await read(p)).open) === '["yappa"]' && posts() === n);
  await p.evaluate(() => { settings.snippets = [{ label: "u", text: "unrelated" }]; saveSettings(); });
  await until(() => posts() > n);
  check("an unrelated change doesn't erase them from the account", JSON.stringify(syncStore.tabs) === '["yappa","alphachan"]' && syncStore.pinned === "alphachan", JSON.stringify(syncStore));
  await p.evaluate(() => { openTab("otherchan"); closeTab(tabs.get("yappa")); });
  await until(() => syncStore.tabs.length === 2 && syncStore.tabs[1] === "otherchan");
  check("tabs opened and closed here are added to and taken from that list", JSON.stringify(syncStore.tabs) === '["alphachan","otherchan"]', JSON.stringify(syncStore.tabs));
  await until(async () => (await read(p)).unsent === null);
  await p.close();
  p = await start(null);
  s = await read(p);
  check("...and it opens at the next start", JSON.stringify(s.open) === '["alphachan","otherchan"]' && (await p.evaluate(() => pinnedLogin)) === "alphachan", JSON.stringify(s));

  // ---- closing the only tab ----
  await p.evaluate(() => { for (const t of [...tabs.values()]) closeTab(t); });
  await until(() => syncStore.tabs.length === 0);
  await p.close();
  p = await start(null);
  s = await read(p);
  check("closing your last tab sticks", s.open.length === 0 && s.saved === "[]" && s.last === null && !(await p.$eval("#empty-chat", (e) => e.hidden)), JSON.stringify(s));
  await p.close();
  p = await start({ dataOwner: "111", settings: { history: false, sync: false }, lastChannel: "yappa" });
  check("...while data from before tabs existed still opens its channel", (await read(p)).open[0] === "yappa");
  await p.close();

  // ---- restoring a backup ----
  const fileOf = (settings, tabs = ["yappa"]) => ({ name: "b.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ app: "yappa-settings", version: 1, settings, tabs, pinned: null })) });
  const restore = async (q, file) => {
    await q.evaluate(() => { window.__reloads = 0; nav.reload = () => { window.__reloads++; }; openSettings("account"); });
    await q.setInputFiles("#sheet input[type=file]", file);
    await q.waitForFunction(() => window.__reloads === 1);
    await q.evaluate(() => closeSheet());
  };
  syncStore = { at: v1, settings: {}, tabs: ["yappa"], pinned: null };
  p = await start({ ...mine, syncAt: String(v1) }, { timing: { sync: 60000 } });
  syncStore = { at: Date.now() + 5000, settings: { snippets: [snip("meanwhile")] }, tabs: ["yappa"], pinned: null };
  await restore(p, fileOf({ snippets: [snip("restored")] }, ["otherchan"]));
  s = await read(p);
  check("a restored backup reaches the account before the page reloads", syncStore.settings.snippets[0].text === "restored" && syncStore.tabs[0] === "otherchan" && s.snippets[0] === "restored" && s.saved === '["otherchan"]' && s.unsent === null, JSON.stringify([syncStore, s]));
  await p.close();
  syncStore = { at: Date.now(), settings: { snippets: [snip("account")] }, tabs: ["yappa"], pinned: null };
  n = posts();
  p = await start({ ...mine, settings: { history: false, sync: false } });
  await restore(p, fileOf({ snippets: [snip("local only")] }));
  s = await read(p);
  check("restoring doesn't switch syncing back on, and sends nothing", s.sync === false && s.snippets[0] === "local only" && posts() === n, JSON.stringify(s));
  await restore(p, fileOf({ snippets: [], sync: true }));
  check("...unless the file says so", (await read(p)).sync === true);
  await p.close();

  // ---- damaged data ----
  const damaged = { rules: [null, 5, { phrase: 3 }, { phrase: "good", user: "" }], hidden: [null, { id: 4 }, { id: "88", name: "Hid" }], mute: {}, previews: null, modPresets: [], channels: { yappa: null, alphachan: { muteWords: [null, "w"], notify: 7 } }, notes: { 1: null, 501: { label: 5, note: "n", color: "url(https://evil.test/x)" } }, snippets: [null, { text: 4 }, snip("ok")], bookmarks: [null, { id: "b1", login: "yappa", user: null, text: "kept", color: "red" }], favEmotes: [null, { name: "Kappa", url: "https://evil.test/static-cdn.jtvnw.net/x" }], fontSize: -5, liveAlerts: "yes", fromTheFuture: { a: 1 } };
  const usable = async (q, id) => {
    await q.waitForFunction(() => active && active.joined);
    q.sock.send(chat("999", id, "OldTimer", "501", "a good message"));
    await q.waitForSelector(`li[data-id="${id}"]`, { state: "attached" });
    return q.evaluate(() => { openSettings("account"); closeSheet(); openPicker(); closePicker(); return { rules: settings.rules.length, hidden: settings.hidden.length, words: settings.mute.words.length, chan: settings.channels, note: settings.notes[501], snippets: settings.snippets.length, bm: settings.bookmarks, fav: settings.favEmotes, live: settings.liveAlerts, size: settings.fontSize, future: settings.fromTheFuture, recent: recentEmotes().length }; });
  };
  const okay = (x) => x.rules === 1 && x.hidden === 1 && x.words === 0 && JSON.stringify(x.chan) === '{"alphachan":{"muteWords":["w"]}}' && x.note.note === "n" && x.note.color === "" && x.note.label === "" && x.snippets === 1 && x.bm.length === 1 && x.bm[0].text === "kept" && x.bm[0].color === "" && x.fav.length === 1 && x.fav[0].url === "" && x.live === false && x.recent === 0;
  syncStore = null;
  p = await start({ ...mine, settings: { history: false, ...damaged }, recentEmotes: "{}" });
  s = await usable(p, "dm1");
  check("damaged saved settings: bad entries are dropped, the rest works", okay(s) && s.size === 8, JSON.stringify(s));
  check("...and settings from a newer version are kept", s.future && s.future.a === 1);
  await until(() => syncStore);
  syncStore = { at: Date.now() + 1000, settings: damaged, tabs: ["yappa"], pinned: null };
  await p.evaluate(() => { settings.rules = settings.hidden = []; });
  await p.evaluate(() => syncPull(false));
  s = await usable(p, "dm2");
  check("...the same for damaged settings from the account", okay(s) && s.future.a === 1, JSON.stringify(s));
  await restore(p, fileOf(damaged));
  s = await usable(p, "dm3");
  check("...and from a backup", okay(s), JSON.stringify(s));

  // ---- lists on screen while a sync replaces them ----
  await p.evaluate(() => { settings.rules = [{ phrase: "a", user: "" }, { phrase: "b", user: "" }]; settings.mute.words = ["a", "b"]; settings.channels = { yappa: { muteWords: ["a", "b"] } }; openSettings("account"); document.querySelectorAll("#sheet details").forEach((d) => { d.open = true; }); });
  const removed = await p.evaluate(() => {
    const removeIn = (box) => [...box.querySelectorAll(".row")].find((r) => /a/.test(r.querySelector(".row-text").textContent.replace(/from anyone/, ""))).querySelector("button").click();
    const boxes = [...document.querySelectorAll("#sheet .rules")].slice(0, 2);
    settings.rules = [{ phrase: "new", user: "" }, { phrase: "a", user: "" }, { phrase: "b", user: "" }];
    settings.mute = { ...settings.mute, words: ["new", "a", "b"] };
    boxes.forEach(removeIn);
    document.getElementById("profile-btn").click();
    [...document.querySelectorAll("#account-menu button")].find((b) => /^Settings for #/.test(b.textContent)).click();
    settings.channels = { yappa: { muteWords: ["new", "a", "b"] } };
    removeIn(document.querySelector("#sheet .rules"));
    closeSheet();
    return [settings.rules.map((r) => r.phrase).join(), settings.mute.words.join(), settings.channels.yappa.muteWords.join()];
  }).catch((e) => [e.message]);
  check("Remove takes out the entry it's next to, even after a sync changed the list", JSON.stringify(removed) === '["new,b","new,b","new,b"]', JSON.stringify(removed));

  const presets = await p.evaluate(() => {
    const named = (n) => [...document.querySelectorAll("#sheet .mod-presets button")].find((b) => b.getAttribute("aria-label") === n);
    const type = (start, v) => { document.querySelector(`#sheet .mod-presets input[placeholder^="${start}"]`).value = v; };
    /** Draws Settings, lets "another device" add a length and a reason, then presses one button. */
    const after = (press) => {
      settings.modPresets = { timeouts: [60, 600], messageTimeout: 600, reasons: ["spam", "rude"] };
      openSettings("account");
      settings.modPresets = { timeouts: [60, 600, 7200], messageTimeout: 7200, reasons: ["spam", "rude", "fromPhone"] };
      press();
      closeSheet();
      const m = settings.modPresets;
      return [m.timeouts.join(), m.messageTimeout, m.reasons.join()].join(" ");
    };
    return [
      after(() => named("Remove reason “spam”").click()),
      after(() => named("Remove 1m").click()),
      after(() => { type("Add a reason", "new"); named("Add reason").click(); }),
      after(() => { type("Add a length", "30s"); named("Add timeout length").click(); }),
    ];
  }).catch((e) => [e.message]);
  check("...the same for the moderator presets, also when adding", JSON.stringify(presets) === JSON.stringify(["60,600,7200 7200 rude,fromPhone", "600,7200 7200 spam,rude,fromPhone", "60,600,7200 7200 spam,rude,fromPhone,new", "30,60,600,7200 7200 spam,rude,fromPhone"]), JSON.stringify(presets));

  // ---- limits ----
  const limits = await p.evaluate(() => {
    const last = () => active.list.lastElementChild.textContent;
    settings.bookmarks = Array.from({ length: 100 }, (_, i) => ({ id: "x" + i, login: "yappa", channel: "yappa", user: "u", color: "", text: "t", ts: 1 }));
    const ev = (id) => ({ message_id: id, chatter_user_name: "Bob", message: { text: "hi" } });
    toolsBookmark(active, ev("x100"));
    const full = settings.bookmarks.length === 100 && settings.bookmarks[99].id === "x99" && /You have 100 bookmarks/.test(last());
    toolsBookmark(active, ev("x5"));
    const canRemove = settings.bookmarks.length === 99;
    settings.favEmotes = Array.from({ length: 60 }, (_, i) => ({ name: "e" + i, url: "" }));
    const fav = toggleFavorite("another", "") === false && settings.favEmotes[0].name === "e0" && /60 favorite emotes/.test(last());
    toggleFavorite("e3", "");
    return { full, canRemove, fav, favRemove: settings.favEmotes.length === 59 };
  });
  check("at the limit, a new bookmark or favorite is refused with a message instead of dropping the oldest", Object.values(limits).every(Boolean), JSON.stringify(limits));

  // ---- too much to sync ----
  await p.evaluate(() => { settings.bookmarks = []; settings.favEmotes = []; settings.snippets = [{ label: "big", text: "x".repeat(260000) }]; saveSettings(); });
  await p.waitForFunction(() => /Couldn't sync/.test(active.list.textContent));
  await p.evaluate(() => { settings.snippets[0].text += "y"; saveSettings(); });
  await sleep(250);
  const said = await p.evaluate(() => { openSettings("account"); const t = document.getElementById("sheet").textContent; closeSheet(); return { times: active.list.textContent.split("Couldn't sync").length - 1, inSettings: /Couldn't sync: Settings are too large/.test(t), diag: apiErrors.some((e) => e.path === "/api/sync" && e.status === 400), unsent: !!localStorage.getItem("syncChangedAt") }; });
  check("a refused sync is said once in chat, shown in Settings and Diagnostics, and stays marked as unsent", said.times === 1 && said.inSettings && said.diag && said.unsent, JSON.stringify(said));
  await p.evaluate(() => { settings.snippets = []; saveSettings(); });
  await until(async () => (await read(p)).unsent === null);
  check("...until it goes through", !(await p.evaluate(() => { openSettings("account"); const t = document.getElementById("sheet").textContent; closeSheet(); return /Couldn't sync/.test(t); })));

  // ---- color cycling toggled while a status answer is on its way ----
  cycle.enabled = false;
  let release; const hold = new Promise((r) => { release = r; });
  let asked = 0;
  statusMock = async (u) => { if (++asked === 1) { const old = structuredClone(answer(u, "111")); old.cycle.enabled = false; await hold; return old; } return answer(u, "111"); };
  await p.evaluate(() => { refreshStatus(); });
  await until(() => asked === 1);
  await p.evaluate(() => { cycleBtn.click(); });
  await p.waitForFunction(() => !cycleBtn.disabled);
  const atOnce = await p.evaluate(() => cycleBtn.textContent);
  release();
  await until(() => asked === 2);
  await sleep(150);
  check("the color button shows the new state at once, and an older status answer doesn't undo it", atOnce === "Stop cycling" && (await p.evaluate(() => cycleBtn.textContent)) === "Stop cycling" && asked === 2, atOnce + " " + asked);
  cycle.enabled = false;
  await p.close();

  // ---- the first status request fails ----
  let fails = 3;
  statusMock = (u) => (fails-- > 0 ? { httpStatus: 503, ok: false, error: "The server is updating; try again in a minute.", retry: true } : answer(u, "111"));
  p = await start({ ...mine, settings: { history: false, sync: false } }, { wait: false, timing: { statusRetry: 200 } });
  await p.waitForFunction(() => /Can't reach Yappa/.test(document.getElementById("error").textContent) && !document.getElementById("error").hidden);
  const came = await p.waitForFunction(() => active && active.joined && document.getElementById("error").hidden, null, { timeout: 5000 }).then(() => true, () => false);
  check("a failed first status request is retried by itself, saying so meanwhile", came);
  await p.close();
  let asks = 0;
  statusMock = () => { asks++; return { httpStatus: 401, ok: false, signedOut: true }; };
  p = await start(mine, { wait: false, timing: { statusRetry: 30 } });
  await p.waitForSelector("#expired:not([hidden])");
  await sleep(200);
  check("...but not when you're signed out", asks <= 2 && (await p.$eval("#error", (e) => e.hidden)), String(asks));
  await p.close();

  // ---- Twitch gets connected after the first answer ----
  let connected = false;
  statusMock = (u) => answer(u, connected ? "111" : null);
  syncStore = null;
  p = await start({ ...mine, tabs: ["yappa", "otherchan", "alphachan"] }, { wait: false });
  await p.waitForSelector("#connect:not([hidden])");
  await p.evaluate(() => openTab("targetchan"));
  check("a channel opened before the saved tabs doesn't replace them", (await read(p)).saved === '["yappa","otherchan","alphachan"]');
  connected = true;
  await p.evaluate(() => refreshStatus());
  await p.waitForFunction(() => restored);
  s = await read(p);
  check("tabs are restored when Twitch is connected later", JSON.stringify(s.open) === '["yappa","otherchan","alphachan","targetchan"]' && s.saved === JSON.stringify(s.open), JSON.stringify(s));
  await p.close();
  statusMock = null;
}

await browser.close();

if (errors.length) console.log("Browser errors:", errors);
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed || errors.length ? 1 : 0);
