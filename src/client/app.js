"use strict";

const $ = (id) => document.getElementById(id);
const dialogHooks = {};          // dialog id -> what manageDialog does when it opens or closes
const show = (id, on) => { $(id).hidden = !on; dialogHooks[id]?.(!!on); };
const EVENTSUB_URL = "wss://eventsub.wss.twitch.tv/ws";
const MAX_MESSAGES = 1000;      // per tab, trimmed only while you're at the bottom
const HISTORY_PAGE = 100;       // history messages per request (the service recommends 50–100)
const MAX_TABS = 20;
const DEFAULT_COLORS = ["#FF0000", "#0000FF", "#008000", "#B22222", "#FF7F50", "#9ACD32", "#FF4500", "#2E8B57", "#DAA520", "#D2691E", "#5F9EA0", "#1E90FF", "#FF69B4", "#8A2BE2", "#00FF7F"];
const coarse = matchMedia("(pointer: coarse)").matches;
const APP_TITLE = document.title; // set server-side from the app name

let status = null;
let pinnedLogin = null;         // channel whose stream stays in the video box when you switch tabs
let me = null;                 // { userId, login }
const tabs = new Map();        // login -> tab
let active = null;             // active tab
let sock = null;               // the one EventSub socket shared by all tabs
let sessionId = null;
const sessions = new Set();    // the current session's id, plus the ids it had before Twitch moved it to another socket
let sockGen = 0;               // bumps whenever we deliberately drop the socket
let retries = 0;
let replyTo = null;
let lastSent = "";
let extGlobal = new Map();     // 7TV/BTTV/FFZ global emotes: name -> { url, zeroWidth, source }
let lastSocketMsgAt = 0;       // any frame (incl. keepalives) proves the socket is alive
let keepaliveMs = 15000;
let resumedAt = Date.now();    // when the page last became visible / unfrozen
let reconnectTimer = null;
let hiddenUnread = 0;
let lastStatusAt = 0;
const sentIds = new Set();     // message ids sent from this app (for color cycling from elsewhere)
const inflightSends = new Set();
let sending = false;

// history: null until the user answers the opt-in prompt (the service's guidelines ask for consent).
const DEFAULT_SETTINGS = { notify: false, sound: false, rules: [], fontSize: 14, hidden: [], video: true, followRaids: true, history: null, theme: "dark", player: "embed", bitsButton: "twitch", gifs: true, nativeQuality: "auto", postClips: true, modLog: false, liveAlerts: false, streamChanges: true, syncBlocks: true, sync: true, mute: { words: [], bots: false, commands: false }, channels: {}, notes: {}, snippets: [], favEmotes: [], bookmarks: [],
  showTime: true, showBadges: true, compact: false, zebra: false, chatFont: "default",
  previews: { x: true, media: true, images: false }, announce: true, singleKeys: true, animateEmotes: null, // null: not chosen, so the device's reduced-motion setting decides
  modPresets: { timeouts: [60, 600, 3600, 86400], messageTimeout: 600, reasons: [] } };

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const CHANNEL_NAME = /^[a-z0-9_]{1,25}$/;
/** An emote image's address, or "" unless it's on one of the hosts emotes come from. */
function emoteUrl(u) {
  try {
    const x = new URL(u, "https://invalid.test");
    return x.protocol === "https:" && /(^|\.)(jtvnw\.net|7tv\.app|betterttv\.net|frankerfacez\.com)$/.test(x.hostname) ? x.href : "";
  } catch { return ""; }
}
const cleanEmotes = (v) => (Array.isArray(v) ? v : []).filter((e) => isObj(e) && typeof e.name === "string" && e.name).map((e) => ({ ...e, url: emoteUrl(e.url) }));

const cleanTabs = (list) => (Array.isArray(list) ? list.filter((t) => typeof t === "string" && CHANNEL_NAME.test(t)).slice(0, 100) : []);
const cleanPin = (p) => (typeof p === "string" && CHANNEL_NAME.test(p) ? p : null);

/**
 * Turns whatever was saved, synced or restored into settings the app can use: missing or
 * wrong-typed values become the defaults and unusable list entries are dropped, because one bad
 * entry would otherwise break every message. Keys this version doesn't know are kept: a newer
 * version on another device may have written them, and this device would sync them away.
 */
function cleanSettings(raw) {
  // structuredClone: the defaults' arrays must not be shared with (and mutated through) settings.
  const base = structuredClone(DEFAULT_SETTINGS);
  const s = { ...base, ...(isObj(raw) ? raw : {}) };
  for (const [k, def] of Object.entries(base)) {
    const ok = Array.isArray(def) ? Array.isArray(s[k]) : def === null ? typeof s[k] === "boolean" : isObj(def) ? isObj(s[k]) : typeof s[k] === typeof def;
    if (!ok) s[k] = def;
  }
  const str = (v) => (typeof v === "string" ? v : "");
  const color = (v) => (/^#[0-9a-f]{6}$/i.test(str(v)) ? v : "");
  const words = (v) => (Array.isArray(v) ? v.filter((w) => typeof w === "string" && w.trim()) : []);
  const entries = (o, fn) => Object.fromEntries(Object.entries(o).filter(([, v]) => isObj(v)).map(([k, v]) => [k, fn(v)]));
  // Older versions stored comma-separated highlight words; turn them into rules.
  if (typeof s.highlights === "string") {
    if (!s.rules.length) s.rules = s.highlights.split(",").map((w) => w.trim()).filter(Boolean).map((phrase) => ({ phrase, user: "" }));
    delete s.highlights;
  }
  s.fontSize = Math.min(40, Math.max(8, s.fontSize || base.fontSize));
  s.rules = s.rules.filter(isObj).map((r) => ({ ...r, phrase: str(r.phrase), user: str(r.user) })).filter((r) => r.phrase.trim() || r.user.trim());
  s.hidden = s.hidden.filter((h) => isObj(h) && str(h.id)).map((h) => ({ ...h, name: str(h.name) }));
  s.mute = { ...base.mute, ...s.mute, words: words(s.mute.words) };
  s.previews = { ...base.previews, ...s.previews };
  s.modPresets = { ...base.modPresets, ...s.modPresets };
  s.channels = entries(s.channels, (c) => {
    const out = { ...c };
    for (const k of ["notify", "sound", "live"]) if (k in out && out[k] !== "on" && out[k] !== "off") delete out[k];
    if ("muteWords" in out) out.muteWords = words(out.muteWords);
    return out;
  });
  s.notes = entries(s.notes, (n) => ({ ...n, login: str(n.login), label: str(n.label), color: color(n.color), note: str(n.note) }));
  s.snippets = s.snippets.filter((x) => isObj(x) && str(x.text).trim()).map((x) => ({ ...x, label: str(x.label) }));
  s.favEmotes = cleanEmotes(s.favEmotes);
  s.bookmarks = s.bookmarks.filter((b) => isObj(b) && str(b.id) && CHANNEL_NAME.test(str(b.login)))
    .map((b) => ({ ...b, channel: str(b.channel) || b.login, user: str(b.user), color: color(b.color), text: str(b.text), ts: Number.isFinite(b.ts) ? b.ts : 0 }));
  return s;
}

/**
 * What may be taken over from the old address, ready to store. The link could have been made by anyone, so
 * on top of the usual cleaning only known settings come along, and the opt-ins for contacting other sites
 * (history, pictures from links) are left out.
 */
function checkedImport(data) {
  const read = (k) => { try { return typeof data[k] === "string" && data[k].length < 100000 ? JSON.parse(data[k]) : null; } catch { return null; } };
  const emotes = (v) => cleanEmotes(v).filter((e) => e.url);
  const out = {};
  const old = read("settings");
  if (isObj(old)) {
    const known = [...Object.keys(DEFAULT_SETTINGS), "highlights"]; // (old highlight words are turned into rules)
    const next = cleanSettings(Object.fromEntries(known.filter((k) => Object.hasOwn(old, k)).map((k) => [k, old[k]])));
    next.history = null; // asked again here
    next.previews.images = false;
    next.favEmotes = emotes(next.favEmotes);
    out.settings = JSON.stringify(next);
  }
  const list = read("tabs"), recent = read("recentEmotes");
  if (Array.isArray(list)) out.tabs = JSON.stringify(cleanTabs(list).slice(0, MAX_TABS));
  if (cleanPin(data.lastChannel)) out.lastChannel = data.lastChannel;
  if (Array.isArray(recent)) out.recentEmotes = JSON.stringify(emotes(recent).slice(0, 24));
  return out;
}

// Arriving from the app's old address with that browser's data (see src/moved.ts), possibly by way of the
// sign-in page, which puts the #import or #channel aside in sessionStorage (see theme.js). The data only
// fills a fresh browser, and only if you agree, since anyone could make such a link.
(() => {
  const take = (k) => { try { const v = sessionStorage.getItem(k); sessionStorage.removeItem(k); return v; } catch { return null; } };
  const stashed = take("arrivedImport"), channel = take("arrivedChannel");
  const here = location.hash.startsWith("#import=");
  const link = here ? location.hash : stashed;
  if (here || (!location.hash && channel)) history.replaceState(null, "", "/" + location.search + (channel || ""));
  if (!link || safeGet("settings") != null || safeGet("tabs") != null) return;
  try {
    const data = checkedImport(JSON.parse(decodeURIComponent(link.slice("#import=".length))));
    if (!Object.keys(data).length) return;
    const noSync = data.settings && JSON.parse(data.settings).sync === false;
    if (!confirm("Bring over your tabs and settings from Yappa's old address? Choose Cancel if you didn't just come from there." +
      (noSync ? " Syncing between devices is switched off in them." : ""))) return;
    for (const [k, v] of Object.entries(data)) safeSet(k, v);
  } catch {}
})();

// Whose data what's read from here on is: see claimData. (Read first, so data that is newer than it can only cause a needless reload.)
const ownerAtLoad = safeGet("dataOwner");
let settings = loadSettings();
function loadSettings() {
  try { return cleanSettings(JSON.parse(safeGet("settings") || "{}")); } catch { return cleanSettings({}); }
}
function saveSettings() { safeSet("settings", JSON.stringify(settings)); applySettings(); syncChanged(); }
function applySettings() {
  const app = document.querySelector(".app");
  app.style.setProperty("--chat-font", settings.fontSize + "px");
  app.classList.toggle("compact", !!settings.compact);
  app.classList.toggle("zebra", !!settings.zebra);
  app.classList.toggle("no-time", settings.showTime === false);
  app.classList.toggle("no-badges", settings.showBadges === false);
  app.classList.toggle("font-mono", settings.chatFont === "mono");
  app.classList.toggle("font-serif", settings.chatFont === "serif");
  for (const t of tabs.values()) setLive(t);
  applyTheme();
}

/** Whether a screen reader reads out this chat's new lines: your setting, except while old messages are being filled in. */
function setLive(tab) { tab.list.setAttribute("aria-live", settings.announce === false || tab.quiet ? "off" : "polite"); }

// ---------- sync between devices ----------

// Settings, open tabs and the pinned stream follow the account (the Durable Object keeps one copy;
// the newest change wins). What belongs to the device stays here: how video plays, the theme,
// text size, notification permission, and whether the history service was agreed to.
//
// How it holds together:
// - `syncedAt` names the account's copy this page's data is based on and `syncedJson` is that copy's
//   content (null: not compared with the account yet). They are only ever set from the server's
//   answers. `at` is on the server's clock, so it is compared for being the same, never with ours.
// - `changedAt` is set while this device holds a change the account hasn't stored. It's saved, so a
//   change survives closing the app, being offline or a refused push. Only a stored push of that same
//   content, or adopting a newer copy, clears it. The server decides whose change is newer.
// - `pendingTabs` is another device's tab list and pin, waiting for the next start (tabs aren't
//   reshuffled while you chat). Until then it is what this device sends, with your changes applied.
// - `dataOwner` is the account the data in this browser belongs to: see claimData.
const DEVICE_SETTINGS = ["notify", "sound", "fontSize", "theme", "player", "nativeQuality", "bitsButton", "history", "sync", "showTime", "showBadges", "compact", "zebra", "chatFont", "announce", "animateEmotes", "singleKeys"];
let syncTimer = null, syncedJson = null, localJson = null, lastPullAt = 0;
let syncedAt = 0, changedAt = 0, pendingTabs = null;
let syncPushing = null;  // the push in progress
let syncGen = 0;         // bumps whenever we learn of a newer copy, to drop pull answers that are older
let syncProblem = "", syncProblemSaid = false;
const TEST_TIMING = window.__timing || {}; // set only by the tests, which can't sit through the real waits
let syncDelayMs = TEST_TIMING.sync || 2000;

const sharedSettings = (all) => Object.fromEntries(Object.entries(all).filter(([k]) => !DEVICE_SETTINGS.includes(k)));
function savedJson(key) { try { return JSON.parse(safeGet(key)); } catch { return null; } }

function readSyncState() {
  syncedAt = Number(safeGet("syncAt")) || 0;
  changedAt = Number(safeGet("syncChangedAt")) || 0;
  const p = savedJson("syncPending");
  pendingTabs = isObj(p) ? { tabs: cleanTabs(p.tabs), pinned: cleanPin(p.pinned) } : null;
}
readSyncState();

function setSyncedAt(at) { syncedAt = at; syncGen++; safeSet("syncAt", String(at)); }
function setChangedAt(at) { if (at === changedAt) return; changedAt = at; if (at) safeSet("syncChangedAt", String(at)); else safeRemove("syncChangedAt"); }
function setPendingTabs(p) { pendingTabs = p; if (p) safeSet("syncPending", JSON.stringify(p)); else safeRemove("syncPending"); }

function syncBlob() {
  const here = pendingTabs || { tabs: cleanTabs(savedJson("tabs")), pinned: cleanPin(safeGet("pinnedVideo")) };
  return { settings: sharedSettings(settings), tabs: here.tabs, pinned: here.pinned };
}

/** The account's copy as syncBlob() would give it once adopted, to compare the two. */
function remoteJson(remote) {
  return JSON.stringify({ settings: sharedSettings(cleanSettings(remote.settings)), tabs: cleanTabs(remote.tabs), pinned: cleanPin(remote.pinned) });
}

/** Something syncable may have changed: send it shortly, if it really differs from what was last synced. */
function syncChanged() {
  if (settings.sync === false || !me || syncedJson === null) return;
  const json = JSON.stringify(syncBlob());
  if (json === syncedJson) { setChangedAt(0); clearTimeout(syncTimer); }
  else {
    if (json !== localJson || !changedAt) setChangedAt(Date.now()); // (switching tabs also gets here, and changes nothing)
    scheduleSync();
  }
  localJson = json;
}

function scheduleSync(ms = syncDelayMs) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncPush, ms);
}

/**
 * Sends the unsent change, one push at a time. `win`: it must stay even if the account has something
 * newer (restoring a backup). `keepalive`: the page may be closing.
 */
async function syncPush({ win = false, keepalive = false } = {}) {
  if (syncPushing) { if (!win) return; await syncPushing; }
  syncPushing = pushNow(win, keepalive);
  try { await syncPushing; } finally { syncPushing = null; }
}

async function pushNow(win, keepalive) {
  if (settings.sync === false || !me || !changedAt) return;
  clearTimeout(syncTimer);
  syncGen++;
  const blob = syncBlob();
  const json = JSON.stringify(blob);
  // `at` is only for a server that predates `age` and `base`.
  const at = Math.max(changedAt, syncedAt + 1);
  const r = await api("/api/sync", { ...blob, at, age: Math.max(0, Date.now() - changedAt), base: syncedAt, user: me.userId }, { keepalive });
  if (r && r.otherAccount) { accountSwitched(); return; }
  if (!r || !r.ok) {
    // Offline or mid-deploy: it stays marked as unsent, and is tried again shortly, when you're back, or at the next change.
    if (r && r.refused) syncRefused(r.error);
    else if (r && r.retry && navigator.onLine) scheduleSync(30000);
    return;
  }
  syncProblem = "";
  const unchanged = JSON.stringify(syncBlob()) === json; // (nothing changed here while it was on its way)
  if (r.stored) {
    setSyncedAt(r.current ? r.current.at : at);
    syncedJson = json;
    if (unchanged) setChangedAt(0); else syncChanged();
  } else if (unchanged && !win) {
    applySync(r.current, false);
  } else {
    // What's here is newer than the account's copy after all: send it again, on top of that copy.
    setSyncedAt(r.current.at);
    syncedJson = remoteJson(r.current);
    if (win) await pushNow(false, keepalive); else syncChanged();
  }
}

/** The server won't take this data (too large): say so once, and keep saying it in Settings. */
function syncRefused(error) {
  syncProblem = "Couldn't sync: " + (error || "the server refused it.");
  if (syncProblemSaid) return;
  syncProblemSaid = true;
  const text = syncProblem + " Changes on this device aren't reaching your other devices.";
  if (active) sysLine(active, text, "err"); else setError(text);
}

/** Takes over another device's open tabs and pinned stream (only before any tab is opened). */
function adoptTabs(from) {
  safeSet("tabs", JSON.stringify(cleanTabs(from.tabs)));
  pinnedLogin = cleanPin(from.pinned);
  if (pinnedLogin) safeSet("pinnedVideo", pinnedLogin); else safeRemove("pinnedVideo");
  setPendingTabs(null);
}

function applySync(remote, initial) {
  const keep = {};
  for (const k of DEVICE_SETTINGS) if (k in settings) keep[k] = settings[k];
  settings = { ...cleanSettings(remote.settings), ...keep };
  safeSet("settings", JSON.stringify(settings));
  applySettings();
  // Tabs and the pinned stream are only adopted at startup; reshuffling tabs under you mid-chat would be worse.
  if (initial) adoptTabs(remote);
  else setPendingTabs({ tabs: cleanTabs(remote.tabs), pinned: cleanPin(remote.pinned) });
  setSyncedAt(remote.at);
  setChangedAt(0);
  clearTimeout(syncTimer);
  syncedJson = localJson = JSON.stringify(syncBlob());
}

/** Whether the account's copy was changed after this device's unsent change (by age, so clocks needn't agree). */
function remoteIsNewer(remote) {
  const age = (typeof remote.now === "number" ? remote.now : Date.now()) - remote.at;
  return age >= 0 && age < Date.now() - changedAt;
}

/** Compares the account's copy (null: none yet) with this device's and moves whichever is newer. */
function adoptSync(remote, initial) {
  if (initial && pendingTabs) { if (settings.sync === false) setPendingTabs(null); else adoptTabs(pendingTabs); }
  if (settings.sync === false || !me) return;
  lastPullAt = Date.now();
  localJson = JSON.stringify(syncBlob());
  if (!remote) { syncedJson = ""; syncChanged(); return; } // the first device to sync seeds the account's copy
  const theirs = remoteJson(remote);
  if (localJson === theirs) { setSyncedAt(remote.at); syncedJson = theirs; setChangedAt(0); return; }
  if (changedAt ? remote.at !== syncedAt && remoteIsNewer(remote) : remote.at !== syncedAt) { applySync(remote, initial); return; }
  // This device has changes that never got sent. (Without the marker they were made with syncing
  // off, or by an older version, which could also skip another device's tabs: those come back.)
  if (!changedAt && initial) adoptTabs(remote);
  syncedJson = theirs;
  syncChanged();
}

async function syncPull(initial) {
  if (settings.sync === false || !me || !restored) return;
  const gen = syncGen;
  const r = await api("/api/sync?user=" + encodeURIComponent(me.userId));
  if (r && r.otherAccount) { accountSwitched(); return; }
  if (r && r.ok && gen === syncGen) adoptSync(r.sync, initial); // (else a push has since moved things on)
}

function syncResume() {
  if (document.hidden) return;
  if (changedAt) syncPush();
  else if (Date.now() - lastPullAt > 30000) syncPull(false);
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden && changedAt) syncPush({ keepalive: true }); // the app may be about to close
  else syncResume();
});
window.addEventListener("online", syncResume);

// ---------- whose data this browser holds ----------

const ACCOUNT_KEYS = ["settings", "tabs", "pinnedVideo", "secondVideo", "lastChannel", "recentEmotes", "chanIds", "syncAt", "syncChangedAt", "syncPending"];
let loadedFor = null; // the account whose data this page is showing

/**
 * Two people may share a browser. Called with the signed-in account on every status answer, before
 * its data is used: someone else's settings, notes and tabs must neither show up nor be synced into
 * this account. False means the page is reloading. Browsers from before this was recorded hold the
 * current account's data.
 *
 * What this page holds in memory was read when it loaded. If another tab has changed the owner since,
 * that may be someone else's even though the stored data is this account's: read it all again.
 */
function claimData(userId) {
  if (loadedFor) {
    if (loadedFor === userId) return true;
    accountSwitched();
    return false;
  }
  const owner = safeGet("dataOwner");
  if (owner !== ownerAtLoad) { accountSwitched(); return false; }
  if (owner && owner !== userId) switchData(owner, userId);
  loadedFor = userId;
  safeSet("dataOwner", userId);
  return true;
}

function switchData(from, to) {
  // The address may name the previous person's channel (their sign-in ended while it was open), or one
  // from a link that was just opened: only a channel they had open counts as theirs.
  const saved = savedJson("tabs");
  const theirs = [...(Array.isArray(saved) ? saved : []), safeGet("lastChannel")].map(normalizeChannel);
  const leftover = theirs.includes(normalizeChannel(location.hash.slice(1)));
  // Whatever the previous account hasn't synced exists only here: set it aside until they're back.
  if (settings.sync === false || changedAt) safeSet("account:" + from, JSON.stringify(Object.fromEntries(ACCOUNT_KEYS.map((k) => [k, safeGet(k)]))));
  const kept = savedJson("account:" + to);
  for (const k of ACCOUNT_KEYS) {
    if (isObj(kept) && typeof kept[k] === "string") safeSet(k, kept[k]); else safeRemove(k);
  }
  safeRemove("account:" + to);
  // The device's own choices stay, except the two a person makes for their own data: agreeing to the
  // history service, and syncing (which decides whether their data here or in the account counts).
  const device = {};
  for (const k of DEVICE_SETTINGS) if (k !== "history" && k !== "sync") device[k] = settings[k];
  settings = { ...loadSettings(), ...device };
  safeSet("settings", JSON.stringify(settings));
  applySettings();
  readSyncState();
  syncedJson = localJson = null;
  clearTimeout(syncTimer);
  pinnedLogin = cleanPin(safeGet("pinnedVideo"));
  prefetched = prefetchedExtras = null;
  for (const k of Object.keys(chanIds)) delete chanIds[k];
  window.toolsAccountChanged?.();
  if (leftover) history.replaceState(null, "", "/" + location.search);
}

/** Someone else signed in from another tab of this browser: start over with their data. */
function accountSwitched() {
  clearTimeout(syncTimer);
  tabsFrozen = true;
  history.replaceState(null, "", "/");
  nav.reload();
}
window.addEventListener("storage", (e) => { if (e.key === "dataOwner" && e.newValue && e.newValue !== (loadedFor || ownerAtLoad)) accountSwitched(); });

// ---------- startup timings (shown at the bottom of Settings, to see where opening the app spends its time) ----------

const startup = {};
function startupMark(name) { if (!(name in startup)) startup[name] = Math.round(performance.now()); }

// ---------- theme ----------

const prefersLight = matchMedia("(prefers-color-scheme: light)");
const prefersContrast = matchMedia("(prefers-contrast: more)");
const isLightTheme = () => document.documentElement.dataset.theme === "light";

/** Sets <html data-theme> ("system" follows the device) and re-colors names for it. */
function applyTheme() {
  const want = settings.theme === "system" ? (prefersContrast.matches ? "contrast" : prefersLight.matches ? "light" : "dark") : settings.theme === "light" ? "light" : settings.theme === "contrast" ? "contrast" : "dark";
  const changed = document.documentElement.dataset.theme !== want; // theme.js set it at load
  document.documentElement.dataset.theme = want;
  document.querySelector('meta[name="theme-color"]').content = want === "light" ? "#ffffff" : want === "contrast" ? "#000000" : "#18181b";
  if (changed) for (const n of document.querySelectorAll("[data-color]")) paintName(n, n.dataset.color);
}
prefersLight.addEventListener("change", () => { if (settings.theme === "system") applyTheme(); });
prefersContrast.addEventListener("change", () => { if (settings.theme === "system") applyTheme(); });

// ---------- utilities ----------

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

/**
 * Says something once to screen readers, for results that only show up on screen. A newer call replaces one still
 * waiting. It goes to a status region inside the window on top, if there is one: a region behind it may be ignored.
 * Emptying the region first makes the same words count again.
 */
let announceTimer = null;
function announce(text, wait = 60) {
  clearTimeout(announceTimer);
  for (const n of document.querySelectorAll(".said")) if (n.textContent) n.textContent = "";
  if (text) announceTimer = setTimeout(() => {
    const open = topDialog();
    (open ? open.box.querySelector(".said") : $("said")).textContent = text;
  }, wait);
}

/** Marks a button of a set as the chosen one, for the eye and for a screen reader. */
function setPressed(b, on) {
  b.classList.toggle("on", on);
  b.setAttribute("aria-pressed", String(on));
}

/** A named set of buttons of which one is on: [label, value] each. */
function segmented(name, options, value, onPick) {
  const box = el("div", "seg");
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", name);
  for (const [label, v] of options) {
    const b = btn(label, () => { onPick(v); for (const x of box.children) setPressed(x, x === b); });
    setPressed(b, v === value);
    box.appendChild(b);
  }
  return box;
}

const menuItems = (menu) => [...menu.querySelectorAll("button")].filter((b) => !b.disabled && b.getClientRects().length);
/** Puts the focus on a menu's current choice, else its first item. (After a tap or click browsers draw no ring around it.) */
const focusMenu = (menu) => { const all = menuItems(menu); (all.find((b) => b.getAttribute("aria-checked") === "true") || all[0])?.focus({ preventScroll: true }); };

/**
 * Up, Down, Home and End move through the menu; Escape closes it and Tab leaves it, both from the control that
 * opened it. Choosing an item gives that control the focus first, so whatever the item opens returns it there.
 */
function menuKeys(menu, trigger, close) {
  menu.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const all = menuItems(menu), i = all.indexOf(document.activeElement), n = all.length;
    const to = { ArrowDown: all[(i + 1) % n], ArrowUp: all[(i <= 0 ? n : i) - 1], Home: all[0], End: all[n - 1] }[e.key];
    if (to) { to.focus(); e.preventDefault(); e.stopPropagation(); }
    else if (e.key === "Escape" || e.key === "Tab") {
      const back = trigger();
      close();
      if (back) back.focus({ preventScroll: true });
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); }
    }
  });
  menu.addEventListener("click", (e) => { if (e.target.closest("button") && menu.contains(document.activeElement)) trigger()?.focus({ preventScroll: true }); }, true);
}

function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k, v) { try { localStorage.setItem(k, v); } catch {} }
function safeRemove(k) { try { localStorage.removeItem(k); } catch {} }
pinnedLogin = safeGet("pinnedVideo") || null;

// The last few requests that failed in a way worth knowing about (shown in Settings → Diagnostics).
const apiErrors = [];
function noteApiError(path, status, message) {
  apiErrors.unshift({ at: Date.now(), path: String(path).split("?")[0], status, message: String(message || "").slice(0, 200) });
  if (apiErrors.length > 20) apiErrors.pop();
}

async function api(path, body, { keepalive = false } = {}) {
  let res;
  try {
    const text = body === undefined ? "" : JSON.stringify(body);
    res = await fetch(path, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: text,
      ...(keepalive && new Blob([text]).size < 60000 ? { keepalive: true } : {}), // (browsers refuse more than 64 KB)
    });
  } catch {
    // Offline, or the phone just woke up: callers treat this like any failed request.
    noteApiError(path, 0, "Network error");
    return { ok: false, error: "Network error; check your connection.", retry: true };
  }
  return readApi(res, path);
}

/** Turns a response into what api() returns (also used for the status request theme.js starts early). */
async function readApi(res, path = "/api/status") {
  let data;
  try { data = await res.json(); } catch { data = { ok: false, error: "Request failed (" + res.status + ")", retry: res.status >= 500 }; }
  if (res.status >= 500 || res.status === 401 || res.status === 403 || res.status === 429) noteApiError(path, res.status, data && (data.error || (data.signedOut && "Signed out")));
  // Our own data was refused (too large): asking again won't help, and it must not go unnoticed.
  if (path === "/api/sync" && (res.status === 400 || res.status === 413)) { noteApiError(path, res.status, data && data.error); return { ...data, ok: false, refused: true }; }
  // 401 + signedOut: the sign-in cookie expired, or this account was taken off the allowlist.
  if (res.status === 401 && data && data.signedOut) {
    show("expired", true);
    return { ok: false, error: "Your sign-in ended. Sign in again.", signedOut: true };
  }
  // Signed in again (e.g. in another tab). Only the status call proves it: public lookups also answer a sign-in that was ended by a log-out.
  if (res.ok && path.startsWith("/api/status")) show("expired", false);
  return data;
}

function setError(msg) { $("error").textContent = msg || ""; show("error", !!msg); }
// Sign-in failures come back as a short code (never free text from the URL).
const SIGN_IN_ERRORS = {
  denied: "That Twitch account isn't allowed to use this app.",
  state: "The sign-in didn't complete (it may have taken too long). Try again.",
  failed: "Twitch sign-in failed. Try again.",
  cancelled: "Sign-in was cancelled.",
};
const qsError = new URLSearchParams(location.search).get("error");
if (qsError) { setError(Object.hasOwn(SIGN_IN_ERRORS, qsError) ? SIGN_IN_ERRORS[qsError] : ""); history.replaceState(null, "", "/" + location.hash); }

function normalizeChannel(v) {
  return String(v || "").trim().replace(/^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\//i, "").replace(/^[#@]/, "").split(/[/?#]/)[0].toLowerCase();
}

// ---------- status / color cycling ----------

// The color controls live in the Settings sheet, which detaches them when it closes,
// so keep direct references rather than looking them up by id.
const cyclerEl = $("cycler"), swatchEl = $("swatch"), colorEl = $("color"), cycleBtn = $("cycle");

let statusRunning = false, statusAgain = false;
/** `changed`: something was just changed here, so an answer already on its way is out of date. */
async function refreshStatus({ changed = false } = {}) {
  // A focus or pageshow event while the first answer is still on its way must not ask again.
  if (statusRunning) { if (changed) statusAgain = true; return; }
  statusRunning = true;
  try { do { statusAgain = false; await refreshStatusNow(); } while (statusAgain); } finally { statusRunning = false; }
}

// Until the first status answer there is nothing to show, so keep asking, and say so.
const NO_STATUS = "Can't reach Yappa's server. Trying again…";
let statusRetryTimer = null, statusTries = 0;
function retryStatusSoon() {
  if ($("error").hidden) setError(NO_STATUS);
  clearTimeout(statusRetryTimer);
  statusRetryTimer = setTimeout(refreshStatus, Math.min(30000, (TEST_TIMING.statusRetry || 1000) * 2 ** statusTries++));
}

async function refreshStatusNow() {
  let s;
  if (status === null && window.earlyStatus) {
    // theme.js started this request before the rest of the page had loaded.
    const early = window.earlyStatus;
    window.earlyStatus = null;
    try { s = await readApi(await early); } catch { s = null; }
  }
  if (!s) s = await api("/api/status" + (restored ? "" : "?sync=1"));
  if (tabsFrozen) return; // logging out or reloading
  // A failed request (offline, mid-deploy) says nothing about the account; keep the UI as is.
  if (!s || !("twitch" in s)) {
    if (status === null && !(s && s.signedOut)) retryStatusSoon();
    return;
  }
  clearTimeout(statusRetryTimer);
  if ($("error").textContent === NO_STATUS) setError("");
  const first = status === null;
  const tw = s.twitch;
  if (tw && !claimData(tw.userId)) return;
  status = s;
  lastStatusAt = Date.now();
  me = tw ? { userId: tw.userId, login: tw.login } : null;
  show("connect", !tw);
  show("chat", !!tw);
  show("footer", !!tw);
  show("account", !!tw);
  show("tabs", !!tw && tabs.size > 0);
  show("reauth", !!tw && tw.missingScopes.length > 0);
  const missingOptional = tw && tw.missingScopes.length === 0 ? tw.missingOptionalScopes || [] : [];
  show("reauth-optional", missingOptional.length > 0);
  renderAccount();

  renderCycle(s.cycle);
  if (first) startupMark("status");
  // (Not always the first answer: Twitch may only get connected later, from another browser tab.)
  if (!restored && tw && tw.missingScopes.length === 0) {
    restored = true;
    // Until now the status answer carried the account's synced copy: adopt its tabs before opening any.
    if ("sync" in s) adoptSync(s.sync, true);
    restoreTabs();
  }
}

function renderCycle(cycle) {
  cycle = cycle || { enabled: false, changes: 0 };
  swatchEl.style.background = cycle.lastColor || "transparent";
  colorEl.textContent = cycle.lastColor ? cycle.lastColor + " - " + cycle.changes : "—";
  cycleBtn.textContent = cycle.enabled ? "Stop cycling" : "Cycle color";
  cycleBtn.className = cycle.enabled ? "stop" : "ghost";
  cyclerEl.title = cycle.enabled ? "Your color changes every time you send a message" : "Your current chat color";
  const note = cycle.lastError ? (cycle.enabled ? "Color cycling error: " : "Color cycling turned off: ") + cycle.lastError : "";
  $("cycle-status").textContent = note;
  show("cycle-status", !!note && !!me);
}

cycleBtn.addEventListener("click", async () => {
  setError("");
  const enabled = !(status && status.cycle && status.cycle.enabled);
  cycleBtn.disabled = true;
  const r = await api("/api/cycle", { enabled });
  cycleBtn.disabled = false;
  if (!r.ok) setError(r.error);
  else if (status && r.cycle) { status.cycle = r.cycle; renderCycle(r.cycle); }
  refreshStatus({ changed: true });
});

/** Navigation seam (the tests replace it). */
const nav = { home: (code) => location.replace("/" + (code ? "?error=" + code : "")), reload: () => location.reload() };

/** Sends an unsent change before the page goes away, but doesn't hold things up when offline. */
function syncBeforeLeaving(opts) {
  return Promise.race([syncPush(opts), new Promise((done) => setTimeout(done, 3000))]);
}

async function logout() {
  tabsFrozen = true; // the saved tabs, pin and last channel are for when you're back
  clearTimeout(syncTimer);
  await syncBeforeLeaving(); // (needs the sign-in that's about to end)
  // Before anything is closed: if this fails you're still signed in and everything should stay as it is.
  const r = await api("/auth/logout", {});
  if (!r.ok) {
    tabsFrozen = false;
    if (changedAt) scheduleSync();
    setError("Couldn't log you out, so you're still signed in. " + (r.error || "Try again."));
    return;
  }
  setReply(null);
  active = null; // so closing the open tab doesn't open its neighbor
  for (const t of [...tabs.values()]) closeTab(t, { keepSaved: true });
  history.replaceState(null, "", "/");
  updateComposer();
  renderInfo();
  renderVideo();
  hideChatEmbed(); // (closing each tab already dropped its loaded chat)
  dropSocket();
  // The sign-in cookie is gone: the front page now offers to sign in (and says so if Twitch is still connected).
  nav.home(r.disconnected === false ? "connected" : undefined);
}

// ---------- tabs ----------

let restored = false;    // the saved tabs have been opened: only from then on do the open ones replace them
let tabsFrozen = false;  // logging out or about to reload: what's saved must stay as it is

function saveTabs() {
  if (!restored || tabsFrozen) return;
  const names = [...tabs.keys()];
  if (pendingTabs) changePendingTabs(cleanTabs(savedJson("tabs")), names);
  safeSet("tabs", JSON.stringify(names));
  if (active) safeSet("lastChannel", active.login);
  else if (!names.length) safeRemove("lastChannel"); // you closed it: don't ask for its history at the next start
  syncChanged();
}

/** Repeats what you just did to the open tabs on the list waiting from another device. */
function changePendingTabs(before, now) {
  const added = now.filter((t) => !before.includes(t)), closed = before.filter((t) => !now.includes(t));
  let list = [...pendingTabs.tabs.filter((t) => !closed.includes(t)), ...added.filter((t) => !pendingTabs.tabs.includes(t))];
  if (!added.length && !closed.length && before.join() !== now.join()) {
    const order = now.filter((t) => list.includes(t)); // moved: the tabs both have take your order
    list = list.map((t) => (now.includes(t) ? order.shift() : t));
  }
  setPendingTabs({ tabs: list, pinned: closed.includes(pendingTabs.pinned) ? null : pendingTabs.pinned });
}

function restoreTabs() {
  let saved = savedJson("tabs");
  if (!Array.isArray(saved)) saved = [];
  const fromHash = normalizeChannel(location.hash.slice(1));
  const legacy = safeGet("lastChannel");
  // (Only versions from before tabs left just a last channel; an empty list means you closed them all.)
  const names = [...saved, fromHash, safeGet("tabs") == null ? legacy : null].map(normalizeChannel).filter(Boolean);
  const early = [...tabs.values()]; // opened before the saved ones could be
  tabsFrozen = true; // save the list once it's complete, not after each tab
  for (const n of names) openTab(n, false);
  tabsFrozen = false;
  for (const t of early) if (!saved.includes(t.login)) moveTab(t, tabs.size);
  const pick = (fromHash && tabs.get(fromHash)) || tabs.get(normalizeChannel(legacy)) || tabs.values().next().value;
  if (pick) activate(pick);
  saveTabs();
  renderEmptyState();
}

function openTab(name, focus = true) {
  name = normalizeChannel(name);
  if (!/^[a-z0-9_]{1,25}$/.test(name)) { setError("Enter a valid channel name."); return null; }
  let tab = tabs.get(name);
  if (!tab) {
    if (tabs.size >= MAX_TABS) { setError("You can have up to " + MAX_TABS + " tabs open."); return null; }
    tab = {
      login: name, broadcaster: null, isMod: null, subIds: [], badges: {}, ext: new Map(), cheermotes: null,
      twitchEmotes: null, unread: 0, mentioned: false, joined: false, chatters: new Map(), loadedExtras: false,
      seen: new Set(), lastTs: 0, gapFrom: null, historyFailed: {}, extLists: [[], [], []], follow: true, lastTop: 0, holding: false,
      list: el("ul", "messages"), tabEl: null, row: null, rowFocus: null, quiet: 0,
    };
    tab.list.hidden = true;
    tab.list.setAttribute("role", "log");
    tab.list.setAttribute("aria-label", "Chat in #" + name);
    tab.list.setAttribute("aria-relevant", "additions");
    setLive(tab);
    tab.list.id = "chat-" + name;
    tab.list.setAttribute("aria-describedby", "chat-keys");
    watchRows(tab);
    tab.list.addEventListener("scroll", () => {
      const top = tab.list.scrollTop;
      // Our own scrolls only ever go down, so a decrease means the user scrolled up.
      if (atBottom(tab)) tab.follow = true;
      else if (top < tab.lastTop - 1) tab.follow = false;
      tab.lastTop = top;
      if (tab === active && tab.follow) show("more", false);
      if (top < 400) loadOlder(tab); // near the top: fetch earlier history
    });
    // A finger on the chat (about to select or copy) pauses following until it lifts.
    tab.list.addEventListener("pointerdown", () => { tab.holding = true; });
    // Emotes and thumbnails load after insertion and grow the list; stay at the bottom.
    tab.list.addEventListener("load", () => { if (tab === active && sticking(tab)) scrollToBottom(tab); }, true);
    $("chat").insertBefore(tab.list, $("more"));
    tabs.set(name, tab);
    buildTabEl(tab);
    sysLine(tab, "Connecting to #" + name + "…");
    saveTabs();
    if (sessionId) subscribeTab(tab);
    else ensureSocket();
    ircJoin(name);
  }
  if (focus) activate(tab);
  renderEmptyState();
  return tab;
}

function buildTabEl(tab) {
  const wrap = el("div", "tab");
  wrap.setAttribute("role", "presentation");
  const btn = el("button");
  btn.type = "button";
  btn.setAttribute("role", "tab");
  btn.setAttribute("aria-controls", tab.list.id);
  btn.setAttribute("aria-keyshortcuts", "Delete"); // closes it (see the tab bar's keys)
  btn.title = "#" + tab.login;
  const dot = el("span", "dot");
  dot.title = "Connecting…";
  const name = el("span", "tab-name", tab.login);
  const mod = el("span", "mod-pill", "MOD");
  mod.hidden = true;
  const unread = el("span", "unread");
  unread.hidden = true;
  const live = el("span", "live-pill");
  live.hidden = true;
  const pin = el("span", "tab-pin");
  pin.hidden = true;
  pin.title = "This stream is pinned";
  btn.append(dot, name, live, pin, mod, unread);
  btn.addEventListener("click", () => activate(tab));
  const close = el("button", "tab-close", "×");
  close.type = "button";
  close.setAttribute("aria-label", "Close " + tab.login);
  close.tabIndex = -1; // (the Delete key does it; a tap or a screen reader's touch still works)
  close.addEventListener("click", (e) => { e.stopPropagation(); closeTab(tab); });
  wrap.append(btn, close);
  // Drag a tab to reorder (mouse only, see tools.js: on touch a long press opens the tab menu).
  wrap.draggable = !coarse;
  wrap.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/plain", tab.login); e.dataTransfer.effectAllowed = "move"; });
  wrap.addEventListener("dragover", (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; });
  wrap.addEventListener("drop", (e) => {
    e.preventDefault();
    const from = tabs.get(e.dataTransfer.getData("text/plain"));
    if (from && from !== tab) moveTab(from, [...tabs.keys()].indexOf(tab.login));
  });
  $("tabs").appendChild(wrap);
  tab.tabEl = { wrap, btn, name, mod, unread, live, pin };
  updateTabEl(tab);
}

/** Puts a tab at a position in the bar (and in the saved order). */
function moveTab(tab, index) {
  const order = [...tabs.keys()].filter((l) => l !== tab.login);
  order.splice(Math.max(0, Math.min(index, order.length)), 0, tab.login);
  const all = new Map(tabs);
  tabs.clear();
  for (const l of order) tabs.set(l, all.get(l));
  const at = document.activeElement;
  for (const t of tabs.values()) $("tabs").appendChild(t.tabEl.wrap);
  if (at && $("tabs").contains(at) && document.activeElement !== at) at.focus({ preventScroll: true }); // (moving it dropped the focus)
  saveTabs();
}

// The tab bar is one Tab stop: the open tab, or the one the arrow keys went to. Arrows, Home and End only
// move the focus; Enter opens the tab and Delete closes it.
let tabFocus = null;
const tabOf = (node) => [...tabs.values()].find((t) => t.tabEl.btn === node) || null;
$("tabs").addEventListener("focusin", (e) => { tabFocus = tabOf(e.target); tabStops(); });
$("tabs").addEventListener("focusout", (e) => { if (!$("tabs").contains(e.relatedTarget)) { tabFocus = null; tabStops(); } });
function tabStops() {
  const stop = (tabFocus && tabs.has(tabFocus.login) && tabFocus) || active || tabs.values().next().value;
  for (const t of tabs.values()) if (t.tabEl) t.tabEl.btn.tabIndex = t === stop ? 0 : -1;
}
$("tabs").addEventListener("keydown", (e) => {
  const tab = tabOf(e.target);
  if (!tab || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const list = [...tabs.values()], at = list.indexOf(tab), n = list.length;
  const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: n - 1 }[e.key];
  if (to !== undefined) list[(to + n) % n].tabEl.btn.focus();
  else if (e.key === "Delete") {
    const next = list[at + 1] || list[at - 1];
    closeTab(tab);
    (next ? next.tabEl.btn : $("profile-btn")).focus();
  } else return;
  e.preventDefault();
});

function updateTabEl(tab) {
  const t = tab.tabEl;
  if (!t) return;
  t.wrap.classList.toggle("active", tab === active);
  t.wrap.classList.toggle("joined", tab.joined);
  t.wrap.classList.toggle("mentioned", tab.mentioned);
  t.name.textContent = tab.broadcaster ? tab.broadcaster.name : tab.login;
  t.mod.hidden = !tab.isMod;
  t.live.hidden = !tab.stream;
  t.pin.hidden = pinnedLogin !== tab.login;
  t.live.textContent = tab.stream ? compactCount(tab.stream.viewer_count) : "";
  t.wrap.title = tab.stream ? tab.stream.title + " — " + (tab.stream.game_name || "No category") + " · " + tab.stream.viewer_count.toLocaleString() + " viewers" : "";
  t.unread.hidden = tab.unread === 0;
  t.unread.textContent = tab.unread > 99 ? "99+" : String(tab.unread);
  // A screen reader hears the whole state of the tab, not just its name.
  t.btn.setAttribute("aria-selected", String(tab === active));
  tabStops();
  t.btn.setAttribute("aria-label", [
    (tab.broadcaster ? tab.broadcaster.name : tab.login),
    tab.stream ? "live, " + tab.stream.viewer_count.toLocaleString() + " viewers" : null,
    tab.isMod ? "you moderate this channel" : null,
    pinnedLogin === tab.login ? "pinned" : null,
    tab.unread ? tab.unread + " unread" + (tab.mentioned ? ", you were mentioned" : "") : null,
    tab.joined ? null : "connecting",
  ].filter(Boolean).join(", "));
}

function activate(tab) {
  if (active === tab) return;
  const prev = active;
  if (prev) { prev.rowFocus = null; setRow(prev, null); } // coming back starts at the newest message, following
  active = tab;
  for (const t of tabs.values()) {
    t.list.hidden = t !== tab;
    updateTabEl(t);
  }
  tab.unread = 0;
  tab.mentioned = false;
  updateTabEl(tab);
  tab.tabEl.wrap.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  scrollToBottom(tab);
  show("more", false);
  if (prev) { setReply(null); closePicker(); closeSuggest(); }
  show("send-error", false); // it was about the other channel
  $("channel").value = "";
  history.replaceState(null, "", "#" + tab.login);
  saveTabs();
  updateComposer();
  ensureTwitchEmotes(tab);
  if (tab.pendingHistory) { const p = tab.pendingHistory; tab.pendingHistory = null; backfill(tab, p); }
  window.toolsActivated?.(tab);
  composer.refresh(); // the draft carries over, but only this channel's emotes may show as emotes
  renderInfo();
  renderVideo();
  applyFilter();
  if (!$("picker").hidden) renderPicker();
}

function closeTab(tab, opts = {}) {
  if (!tabs.has(tab.login)) return;
  tabs.delete(tab.login);
  if (pinnedLogin === tab.login && !opts.keepSaved) setPinned(null); // (logging out keeps the pin for when you're back)
  dropChatEmbed(tab.login);
  tab.list.remove();
  tab.tabEl.wrap.remove();
  if (tab.subIds.length) leaveChannel(tab.login, tab.subIds);
  if (active === tab) {
    setReply(null); closePicker(); closeSuggest(); // a reply belongs to this channel; it must not go out in the next one
    active = null;
    const next = tabs.values().next().value;
    if (next) activate(next);
    else { history.replaceState(null, "", "/"); updateComposer(); renderInfo(); renderVideo(); }
  }
  if (!opts.keepSaved) saveTabs();
  ircPart(tab.login);
  if (tabs.size === 0) dropSocket();
  show("tabs", tabs.size > 0);
  renderEmptyState();
}

function renderEmptyState() {
  show("tabs", !!me && tabs.size > 0);
  show("empty-chat", tabs.size === 0);
}

$("join-form").addEventListener("submit", (e) => {
  e.preventDefault();
  setError("");
  const v = $("channel").value.trim();
  if (v && openTab(v)) $("channel").value = "";
});

// ---------- followed channels (dropdown under the channel box) ----------

let following = null;          // last /api/following result
let followingAt = 0;
let followItems = [];          // rows currently listed: { login, ... }
let followIndex = -1;          // keyboard highlight

let followingLoad = null;      // the request in flight, shared

function loadFollowing() {
  if (following && following.ok && Date.now() - followingAt < 60000) return Promise.resolve();
  followingLoad = followingLoad || api("/api/following").then((r) => {
    // Keep a good list over a failed refresh.
    if (r.ok || !following || !following.ok) { following = r; followingAt = Date.now(); }
  }).finally(() => { followingLoad = null; });
  return followingLoad;
}

function openFollowList() {
  if (!me) return;
  renderFollowList();
  loadFollowing().then(() => { if (!$("follow-list").hidden) renderFollowList(); });
}

function closeFollowList() {
  show("follow-list", false);
  followIndex = -1;
  $("channel").setAttribute("aria-expanded", "false");
  $("channel").removeAttribute("aria-activedescendant");
}

/** Makes a button in the list one of its choices: the arrow keys in the channel box reach it, Tab doesn't. */
function followRow(b, c) {
  b.type = "button";
  b.tabIndex = -1;
  b.id = "fl-" + followItems.length;
  b.dataset.index = String(followItems.length);
  b.setAttribute("role", "option");
  b.setAttribute("aria-selected", "false");
  followItems.push(c);
  $("follow-list").setAttribute("role", "listbox");
  return b;
}

function renderFollowList() {
  const box = $("follow-list");
  const q = normalizeChannel($("channel").value);
  const match = (c) => !q || c.login.includes(q) || c.name.toLowerCase().includes(q);
  box.replaceChildren();
  box.hidden = false;
  box.setAttribute("role", "group"); // (a listbox once it has choices)
  $("channel").setAttribute("aria-expanded", "true");
  $("channel").removeAttribute("aria-activedescendant");
  followItems = [];
  if (!following) { box.appendChild(el("div", "fl-note", "Loading channels you follow…")); return; }
  if (!following.ok) {
    const note = el("div", "fl-note");
    if (following.needsScope) {
      const a = el("a", null, "Reconnect Twitch");
      a.href = "/auth/login";
      note.append(a, " to see channels you follow here.");
    } else note.textContent = "Couldn't load channels you follow: " + following.error;
    box.appendChild(note);
    return;
  }
  const liveIds = new Set(following.live.map((l) => l.id));
  const live = following.live.filter(match).sort((a, b) => b.viewers - a.viewers);
  const offline = following.channels.filter((c) => !liveIds.has(c.id) && match(c))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const section = (title, list, row) => {
    if (!list.length) return;
    box.appendChild(el("div", "fl-head", title));
    for (const c of list) {
      const b = followRow(row(c), c);
      if (tabs.has(c.login)) b.appendChild(el("span", "fl-open", "open"));
      box.appendChild(b);
    }
  };
  section("Live now", live, (c) => {
    const b = el("button", "fl-row live");
    const text = el("span", "fl-text");
    text.append(el("span", "fl-name", c.name), el("span", "fl-sub", (c.game || "No category") + " · " + c.title));
    b.append(el("span", "dot"), text, el("span", "fl-viewers", compactCount(c.viewers)));
    b.title = c.title;
    return b;
  });
  // Offline channels can number in the thousands; list enough to scroll through.
  const shown = offline.slice(0, q ? 50 : 200);
  section(live.length ? "Offline" : "Channels you follow", shown, (c) => {
    const b = el("button", "fl-row");
    b.append(el("span", "dot off"), el("span", "fl-name", c.name));
    return b;
  });
  if (!followItems.length) {
    box.appendChild(el("div", "fl-note", q ? "No followed channel matches. Press Enter to open #" + q + "." : "You don't follow any channels yet."));
  }
  if (followIndex >= followItems.length) followIndex = followItems.length - 1;
  highlightFollow();
  window.toolsFollowExtra?.(q, box); // plus a search of Twitch for channels you don't follow
}

function highlightFollow() {
  const rows = $("follow-list").querySelectorAll(".fl-row");
  rows.forEach((r, i) => { r.classList.toggle("hl", i === followIndex); r.setAttribute("aria-selected", String(i === followIndex)); });
  if (followIndex < 0) { $("channel").removeAttribute("aria-activedescendant"); return; }
  $("channel").setAttribute("aria-activedescendant", rows[followIndex].id);
  rows[followIndex].scrollIntoView?.({ block: "nearest" });
}

function pickFollow(i) {
  const c = followItems[i];
  if (!c) return;
  closeFollowList();
  $("channel").value = "";
  $("channel").blur();
  setError("");
  openTab(c.login);
}

$("channel").addEventListener("focus", openFollowList);
$("channel").addEventListener("click", () => { if ($("follow-list").hidden) openFollowList(); }); // (closed with Escape, the box still has the focus)
$("channel").addEventListener("input", () => { followIndex = -1; renderFollowList(); });
$("channel").addEventListener("keydown", (e) => {
  if ($("follow-list").hidden) {
    if (e.key === "ArrowDown") { openFollowList(); e.preventDefault(); }
    return;
  }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const n = followItems.length;
    if (!n) return;
    // Cycles through the rows and back to "nothing highlighted" (-1), where Enter opens what was typed.
    const next = followIndex + (e.key === "ArrowDown" ? 1 : -1);
    followIndex = next >= n ? -1 : next < -1 ? n - 1 : next;
    highlightFollow();
  } else if (e.key === "Enter" && followIndex >= 0) {
    e.preventDefault();
    pickFollow(followIndex);
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || $("follow-list").hidden) return;
  if ($("follow-list").contains(document.activeElement)) $("channel").focus(); // (opens the list, so before closing it)
  closeFollowList();
});
// Tabbing on closes the list, so it doesn't cover what has the focus. (Without a relatedTarget the focus went nowhere:
// Safari doesn't focus a button you click, and the click on a row is still to come.)
for (const id of ["join-form", "follow-list"]) $(id).addEventListener("focusout", (e) => {
  if (e.relatedTarget && !e.relatedTarget.closest("#join-form, #follow-list")) closeFollowList();
});
// click, not pointerdown: on a phone, pointerdown is also how scrolling the list starts.
$("follow-list").addEventListener("click", (e) => {
  const row = e.target.closest(".fl-row");
  if (row) pickFollow(Number(row.dataset.index));
});
document.addEventListener("pointerdown", (e) => {
  if (!$("follow-list").hidden && !e.target.closest("#follow-list, #channel")) closeFollowList();
});
$("join-form").addEventListener("submit", () => closeFollowList());

// Keyboard: Alt+1..9 switches tabs, Ctrl+W-like close isn't available in browsers, so Alt+W closes.
// On a Mac, Option+1 is "¡" and Option+W is "∑", so the physical key counts too, unless that would eat something
// being typed: several layouts have [ ] | { } or a currency sign (€ on a British Mac) on Option+digit. (Ctrl+Alt is AltGr, which types characters as well.)
const onMac = () => /^(Mac|iP)/.test(navigator.platform || "");
document.addEventListener("keydown", (e) => {
  if (!e.altKey || e.ctrlKey) return;
  const typing = !!(e.target.closest && e.target.closest("input, textarea, [contenteditable='true']"));
  const byCode = (/^Digit([1-9])$/.exec(e.code) || [])[1];
  const digit = /^[1-9]$/.test(e.key) ? e.key : byCode && !(typing && /^[!-~€£¥¢]$/.test(e.key)) ? byCode : null;
  if (digit) {
    const t = [...tabs.values()][Number(digit) - 1];
    if (t) { activate(t); e.preventDefault(); }
  } else if ((e.key === "w" || (e.code === "KeyW" && !/^[a-z]$/i.test(e.key) && !(typing && onMac()))) && active) {
    closeTab(active);
    e.preventDefault();
  }
});

window.addEventListener("hashchange", () => {
  if (location.hash.startsWith("#import=")) { history.replaceState(null, "", "#" + (active ? active.login : "")); return; }
  const h = normalizeChannel(location.hash.slice(1));
  if (h && me && (!active || h !== active.login)) openTab(h);
});

// ---------- EventSub WebSocket (shared by all tabs) ----------

function ensureSocket() {
  if (!sock && tabs.size > 0) openSocket(EVENTSUB_URL, sockGen, false);
}

function dropSocket() {
  sockGen++;
  if (sock) { sock.retired = true; sock.close(); }
  sock = null;
  sessionId = null;
  sessions.clear();
  for (const t of tabs.values()) { t.joined = false; t.subIds = []; updateTabEl(t); }
  updateComposer();
}

// How far this device's clock is behind Twitch's (0 if it isn't): the first frame says roughly, and any frame that
// got here faster says it better. Times compared with message times must come from serverNow(), not Date.now().
let clockBehind = 0;
const serverNow = () => Date.now() + clockBehind;
function noteServerTime(metadata) {
  const d = Date.parse(metadata.message_timestamp) - Date.now() || 0;
  if (metadata.message_type === "session_welcome") clockBehind = Math.max(0, d);
  else if (d > clockBehind) clockBehind = d;
}

let migratingSock = null; // the socket Twitch asked us to move to, until its welcome arrives

function openSocket(url, gen, migrating) {
  const ws = new WebSocket(url);
  ws.openedAt = Date.now();
  const replaces = sock;
  if (migrating) migratingSock = ws; else sock = ws;
  lastSocketMsgAt = Date.now();

  ws.onmessage = (e) => {
    if (gen !== sockGen || ws.retired) { ws.retired = true; ws.close(); return; }
    if (ws === sock) lastSocketMsgAt = Date.now();
    const msg = JSON.parse(e.data);
    const type = msg.metadata.message_type;
    noteServerTime(msg.metadata);
    if (type === "session_welcome") {
      if (migratingSock === ws) migratingSock = null;
      // The socket this one was to take over from is gone, and its subscriptions with it: the ordinary reconnect rejoins.
      if (migrating && sock !== replaces) { ws.retired = true; ws.close(); return; }
      keepaliveMs = (msg.payload.session.keepalive_timeout_seconds || 10) * 1000;
      const old = sock;
      sock = ws;
      lastSocketMsgAt = Date.now();
      sessionId = msg.payload.session.id;
      if (!migrating) sessions.clear();
      sessions.add(sessionId);
      startupMark("socket");
      if (extGlobalFailed) loadExtGlobal();
      if (migrating) {
        if (old && old !== ws) { old.retired = true; old.close(); }
      } else {
        subscribeAll();
        window.toolsOnSession?.(sessionId);
      }
    } else if (type === "session_reconnect") {
      openSocket(msg.payload.session.reconnect_url, gen, true);
    } else if (type === "notification") {
      handleEvent(msg.payload.subscription.type, msg.payload.event, Date.parse(msg.metadata.message_timestamp));
    } else if (type === "revocation") {
      const tab = tabForBroadcaster(msg.payload.subscription.condition && msg.payload.subscription.condition.broadcaster_user_id);
      if (tab) sysLine(tab, "Twitch revoked " + msg.payload.subscription.type + " (" + msg.payload.subscription.status + ").", "err");
    }
  };

  ws.onclose = () => socketLost(ws, gen, migrating);
}

function socketLost(ws, gen, migrating) {
  if (ws.retired || gen !== sockGen) return;
  if (migrating && sock !== ws) return; // failed migration; the old socket is still serving
  sock = null;
  sessionId = null;
  sessions.clear();
  for (const t of tabs.values()) {
    t.gapFrom ||= t.lastTs; // where the missed part starts; kept until it has really been fetched (0: nothing had been seen yet, so not a start to keep)
    t.drops = (t.drops || 0) + 1;
    t.joined = false;
    t.subIds = []; // subscriptions die with the session
    updateTabEl(t);
  }
  updateComposer();
  if (tabs.size === 0) return;
  // Reconnect right away if the user is looking; otherwise back off.
  const delay = document.hidden ? Math.min(30000, 1000 * 2 ** retries) : (retries ? Math.min(30000, 1000 * 2 ** (retries - 1)) : 0);
  retries++;
  if (active) sysLine(active, delay ? "Disconnected. Reconnecting in " + Math.round(delay / 1000) + "s…" : "Disconnected. Reconnecting…");
  scheduleReconnect(gen, delay);
}

function scheduleReconnect(gen, delay) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (gen === sockGen && !sock) openSocket(EVENTSUB_URL, gen, false);
  }, delay);
}

// Twitch sends a keepalive at least every keepaliveMs, so silence means the socket is dead
// (common after a phone sleeps or a background tab is frozen). Wait a moment after the page
// wakes up, because frames queued while frozen are delivered right after resuming.
let silenceGraceMs = 5000;
let welcomeMs = 15000; // a socket that hasn't said welcome by then never will (the network changed while it was connecting)
setInterval(() => {
  if (Date.now() - resumedAt < 3000) return;
  ircWatch();
  if (migratingSock && Date.now() - migratingSock.openedAt > welcomeMs) { // (the old socket is still serving)
    const ws = migratingSock;
    migratingSock = null;
    ws.retired = true;
    ws.close();
  }
  if (!sock) return;
  if (sessionId ? Date.now() - lastSocketMsgAt > keepaliveMs + silenceGraceMs : Date.now() - sock.openedAt > welcomeMs) {
    // On a dead connection close() waits for a closing handshake that never comes, so
    // don't wait for onclose: retire the socket and reconnect now.
    const ws = sock;
    socketLost(ws, sockGen, false);
    ws.retired = true;
    ws.close();
    ircMsgAt = 0; // the other connection probably died the same way: check it now
  }
}, TEST_TIMING.watchdog || 2000);

function onResume() {
  resumedAt = Date.now();
  if (document.hidden) return;
  hiddenUnread = 0;
  updateTitle();
  if (Date.now() - lastStatusAt > 10000) refreshStatus();
  // The live status isn't looked up while hidden. (Several of these events fire at once; this waits a moment and asks once.)
  if (Date.now() - streamsAt > 15000 && [...tabs.values()].some((t) => t.broadcaster)) refreshStreamsSoon();
  // Skip any pending back-off: the user is here now.
  if (!sock && tabs.size > 0 && me) {
    retries = 0;
    clearTimeout(reconnectTimer);
    openSocket(EVENTSUB_URL, sockGen, false);
  }
  retryFailed();
}

let retriedAt = 0;
/** You're back: try again what gave up while Twitch or an emote service was down. (Several events fire per return, hence the pause.) */
function retryFailed() {
  if (Date.now() - retriedAt < 5000) return;
  retriedAt = Date.now();
  if (extGlobalFailed) loadExtGlobal();
  if (!sessionId) return; // the next welcome joins everything
  for (const t of tabs.values()) {
    if (!t.joined) { if (t.joinRetryable) { t.joinTries = 0; subscribeTab(t); } }
    else if (!t.loadedExtras) { t.loadedExtras = true; loadTabExtras(t); }
  }
}
document.addEventListener("visibilitychange", onResume);
document.addEventListener("resume", onResume);
window.addEventListener("pageshow", onResume);
window.addEventListener("online", onResume);
window.addEventListener("focus", onResume);

function updateTitle() {
  document.title = (hiddenUnread ? "(" + (hiddenUnread > 99 ? "99+" : hiddenUnread) + ") " : "") + APP_TITLE;
  if (navigator.setAppBadge) {
    (hiddenUnread ? navigator.setAppBadge(hiddenUnread) : navigator.clearAppBadge()).catch(() => {});
  }
}

const leaving = new Map(); // login -> its unsubscribe request in flight
/** Ends a channel's subscriptions. Joining it again waits for this, or Twitch would answer with the ones about to go. */
function leaveChannel(login, ids) {
  const p = Promise.all([leaving.get(login), api("/api/chat/unsubscribe", { ids })])
    .finally(() => { if (leaving.get(login) === p) leaving.delete(login); });
  leaving.set(login, p);
  return p;
}

let joinRetryMs = 5000;
/** Joins every tab on a new socket: the open one first, then the rest a few at a time (each join is ~10 Twitch calls). */
async function subscribeAll() {
  const sid = sessionId;
  for (const t of tabs.values()) t.joinTries = 0;
  const queue = [...tabs.values()].sort((a, b) => (b === active) - (a === active));
  const worker = async () => {
    while (queue.length && sessions.has(sid)) await subscribeTab(queue.shift());
  };
  await Promise.all([worker(), worker(), worker()]);
}

const joinsInFlight = new Map(); // "session channel" -> the join under way

/** Asks for a channel's chat. If the tab was closed meanwhile, this also gives the subscriptions back before it settles. */
function requestJoin(tab, sid) {
  const key = sid + " " + tab.login;
  const join = (async () => {
    try {
      const r = await api("/api/chat/subscribe", { channel: tab.login, session_id: sid, mod_log: !!settings.modLog });
      if (tabs.get(tab.login) !== tab && r.ok) await leaveChannel(tab.login, r.subscriptionIds);
      return r;
    } finally { joinsInFlight.delete(key); }
  })();
  joinsInFlight.set(key, join);
  return join;
}

async function subscribeTab(tab) {
  const sid = sessionId;
  if (!sid || sessions.has(tab.joining)) return;
  tab.joining = sid;
  clearTimeout(tab.joinTimer);
  // Closed and reopened while it was joining or leaving: Twitch refuses a second identical subscription, so let that finish first.
  const before = () => joinsInFlight.get(sid + " " + tab.login) || leaving.get(tab.login);
  while (before()) await before();
  const r = tabs.get(tab.login) === tab && sessions.has(sid) ? await requestJoin(tab, sid) : null;
  if (tab.joining === sid) tab.joining = null;
  if (!r || tabs.get(tab.login) !== tab) return;
  if (!sessions.has(sid)) return; // the socket changed; the new welcome resubscribes
  if (!r.ok && sid !== sessionId) return subscribeTab(tab); // Twitch moved the session while we asked: ask again under its new id
  if (tab.joinError) tab.joinError.remove(); // only the latest failure shows
  tab.joinError = null;
  if (!r.ok) {
    tab.joinError = sysLine(tab, "Couldn't join #" + tab.login + ": " + r.error, "err");
    // Network blips, Twitch 5xx/429 and "the server is updating" pass; a wrong channel name or
    // a missing permission won't, so those aren't retried.
    const transient = r.retry || /\((429|5\d\d)\)/.test(r.error || "");
    tab.joinRetryable = !!transient; // (retryFailed tries these again when you come back)
    tab.joinTries = (tab.joinTries || 0) + 1;
    if (transient && tab.joinTries <= 4) {
      tab.joinTimer = setTimeout(() => { if (tabs.get(tab.login) === tab && !tab.joined) subscribeTab(tab); }, Math.min(60000, joinRetryMs * 2 ** (tab.joinTries - 1)));
    } else {
      tab.joinError.append(" ", btn("Retry", () => { tab.joinTries = 0; subscribeTab(tab); }, "small"));
    }
    return;
  }
  tab.joinTries = 0;
  tab.joinRetryable = false;
  retries = 0;
  rememberChannel(r.broadcaster);
  startupMark("firstJoin");
  if ([...tabs.values()].every((t) => t === tab || t.joined)) startupMark("allJoined");
  const rejoin = !!tab.broadcaster;
  // Pin the backfill window: live messages arriving meanwhile must not narrow it. Twitch already delivers
  // some before the join is answered, so a rejoin starts from where the connection was lost, not from lastTs.
  if (settings.history !== true) tab.gapFrom = null; // not being fetched, now or later
  const range = { since: rejoin ? tab.gapFrom ?? tab.lastTs : 0, until: serverNow(), drops: tab.drops };
  tab.broadcaster = r.broadcaster;
  if (!r.modUnknown) tab.isMod = r.isMod; // (when Twitch couldn't say, go by what we knew and ask again)
  else recheckMod(tab);
  tab.subIds = r.subscriptionIds || [];
  tab.joined = true;
  tab.settings = r.settings || tab.settings || null;
  tab.automod = !!r.automod;
  tab.feeds = r.feeds || {};
  updateTabEl(tab);
  // Messages we missed (or, on first join, recent history) get inserted above this line.
  const marker = sysLine(tab, (rejoin ? "Reconnected to #" : "Joined #") + r.broadcaster.name + "." +
    (r.isMod && !rejoin ? " You're a moderator here" + (r.automod ? "; AutoMod queue is on." : ".") : ""));
  noteModLog(tab, r);
  if (tab === active) { updateComposer(); renderInfo(); }
  refreshStreamsSoon();
  startHistory(tab, rejoin, range, marker); // not awaited: the next channel in line shouldn't wait for this one's emotes
}

/** Badges and emotes first (history lines are drawn once, with what is known then), then the history itself. */
async function startHistory(tab, rejoin, range, marker) {
  if (!tab.loadedExtras) {
    tab.loadedExtras = true;
    try { await loadTabExtras(tab); } catch (err) { tab.loadedExtras = false; console.warn(err); }
  }
  if (settings.history === true) {
    // A tab you aren't looking at fetches its first page of history when you first open it
    // (a reconnect gap is still filled at once).
    if (!rejoin && tab !== active) tab.pendingHistory = { ...range, marker };
    else backfill(tab, { ...range, marker });
  } else if (settings.history == null) askHistory(tab);
}

/** Says once per tab when the moderator log you asked for isn't running in a channel you moderate. */
function noteModLog(tab, r) {
  if (!settings.modLog || !r.isMod || !r.feeds || r.feeds.modLog || tab.modLogNoted) return;
  tab.modLogNoted = true;
  window.toolsModLogOff?.(tab);
}

/** Twitch couldn't say whether you moderate this channel when it was joined: ask again, for the moderator part only. */
function recheckMod(tab, tries = 0) {
  const sid = sessionId;
  setTimeout(async () => {
    const gone = () => tabs.get(tab.login) !== tab || !sessions.has(sid);
    if (gone()) return;
    const r = await api("/api/chat/subscribe", { channel: tab.login, session_id: sessionId, mod_log: !!settings.modLog, mod_only: true });
    if (gone()) {
      if (r.ok && !tabs.has(tab.login) && r.subscriptionIds.length) leaveChannel(tab.login, r.subscriptionIds);
      return;
    }
    if (!r.ok || r.modUnknown) {
      if (tries < 3) recheckMod(tab, tries + 1);
      else sysLine(tab, "Couldn't check whether you moderate #" + tab.login + ", so moderator tools may be missing. Close the tab and open it again to retry.", "err");
      return;
    }
    const was = tab.isMod;
    tab.isMod = r.isMod;
    tab.subIds.push(...r.subscriptionIds);
    tab.automod = !!r.automod;
    tab.feeds = r.feeds || {};
    if (r.isMod && !was) sysLine(tab, "You're a moderator here" + (r.automod ? "; AutoMod queue is on." : "."));
    noteModLog(tab, r);
    updateTabEl(tab);
    if (tab === active) { updateComposer(); renderInfo(); }
  }, Math.min(60000, joinRetryMs * 2 ** tries));
}

/**
 * Twitch has no chat history API, so (if the user opted in) fetch recent messages from the
 * public recent-messages service, as Chatterino and other clients do. Requests are small
 * pages of HISTORY_PAGE: the newest page on first load, more as you scroll up (loadOlder),
 * and after a reconnect just the gap. Each message is merged in by timestamp, so history
 * slots in around whatever is already on screen; already-shown ids are skipped.
 */
async function fetchHistory(tab, { after, before }) {
  const params = new URLSearchParams({ limit: String(HISTORY_PAGE) });
  // Both compare against the service's receive time, not the send time.
  if (after) params.set("after", String(after));
  if (before) params.set("before", String(before));
  try {
    const r = await fetch("https://recent-messages.robotty.de/api/v2/recent-messages/" + encodeURIComponent(tab.login) + "?" + params, { signal: AbortSignal.timeout(20000) });
    if (r.ok) return (await r.json()).messages || [];
  } catch {}
  return null;
}

/** The service's receive time for a raw line (what before/after compare against). */
function receivedAt(line) {
  const m = /(?:^@|;)rm-received-ts=(\d+)/.exec(line);
  return m ? Number(m[1]) : 0;
}

/** When Twitch sent it (what message times on screen are). */
function sentAt(line) {
  const m = /(?:^@|;)tmi-sent-ts=(\d+)/.exec(line);
  return m ? Number(m[1]) : receivedAt(line);
}

/** Merges raw history lines into a tab; returns how many were new. */
function mergeHistory(tab, lines, { since = 0, until = Infinity, historical }) {
  let added = 0;
  for (const line of lines) {
    const ev = ircToEvent(line);
    // Deleted while we were disconnected: mark the line that's already on screen. (A gap is fetched from 30 s before
    // the last message seen, so that's how far back this notices; looking further would cost extra pages every time.)
    if (ev && ev.deleted && tab.seen.has(ev.message_id)) {
      const shown = tab.list.querySelector('.msg[data-id="' + CSS.escape(ev.message_id) + '"]');
      if (shown) addFlag(shown, "deleted", "Deleted by a moderator");
      continue;
    }
    // Newer than `until` arrives live over EventSub.
    if (!ev || !ev.ts || ev.ts <= since || ev.ts > until) continue;
    const li = renderMessage(tab, ev, { merge: true, historical });
    if (!li) continue; // already shown
    li.dataset.recv = String(receivedAt(line) || ev.ts);
    if (ev.deleted) addFlag(li, "deleted", "Deleted by a moderator");
    added++;
  }
  return added;
}

const QUIET_MS = TEST_TIMING.quiet || 1000;

/** Runs `fill`, which puts old messages in the chat, without a screen reader reading them all out: browsers report insertions a little later, so it stays quiet for a moment. */
function quietly(tab, fill) {
  tab.quiet++;
  setLive(tab);
  try { return fill(); } finally { setTimeout(() => { tab.quiet--; setLive(tab); }, QUIET_MS); }
}
function sayLoaded(tab, text) { if (tab === active && settings.announce !== false) announce(text); }
const countOf = (n, what) => n + " " + what + " message" + (n === 1 ? "" : "s");

/** Keeps what you're reading still while messages are inserted above it. */
function keepScroll(tab, fn) {
  const list = tab.list;
  const top = list.getBoundingClientRect().top;
  let anchor = null;
  for (const n of list.children) if (n.getBoundingClientRect().bottom > top) { anchor = n; break; }
  const was = anchor ? anchor.getBoundingClientRect().top : 0;
  fn();
  // Works whether or not the browser already did its own scroll anchoring.
  if (anchor && anchor.isConnected) list.scrollTop += anchor.getBoundingClientRect().top - was;
}

/** One divider above the oldest loaded history, saying whether more can be loaded. */
function placeHistoryDivider(tab) {
  let d = tab.list.querySelector(".history-divider");
  let first = tab.list.firstElementChild;
  while (first && !first.dataset.recv) first = first.nextElementSibling;
  if (!first) { if (d) d.remove(); return; }
  if (!d) d = el("li", "sys history-divider");
  const text = tab.historyDone ? "— start of chat history —"
    : tab.list.childElementCount >= keepRows() ? "— that's as many messages as fit; go back to the newest to load older ones again —"
    : "↑ scroll up for older messages";
  if (d.textContent !== text) d.textContent = text;
  d.dataset.ts = first.dataset.ts;
  if (d.nextElementSibling !== first) tab.list.insertBefore(d, first);
}

// The open channel's newest history is requested as soon as the script runs, in parallel with
// signing in and joining (the history service is the slowest step of opening the app). It only
// needs the channel name. Joining then fills the short gap between that request and the join.
let prefetched = null; // { login, at, promise }
function prefetchHistory() {
  if (settings.history !== true) return;
  const login = normalizeChannel(location.hash.slice(1)) || normalizeChannel(safeGet("lastChannel"));
  if (!/^[a-z0-9_]{1,25}$/.test(login)) return;
  prefetched = { login, at: Date.now(), promise: fetchHistory({ login }, {}) };
}

/**
 * Failures must not look like an empty chat: one line says history couldn't be loaded, with a Retry for everything
 * still missing (`historyFailed`: at most the first page and one gap, by kind). Without a range, that kind loaded after all.
 */
function noteHistoryFailure(tab, kind, range) {
  if (range) tab.historyFailed[kind] = range; else delete tab.historyFailed[kind];
  if (tab.historyError) tab.historyError.remove();
  tab.historyError = null;
  const { first, gap } = tab.historyFailed;
  if (!first && !gap) return;
  const li = tab.historyError = el("li", "sys err", first ? "Couldn't load the chat history. " : "Couldn't load all the messages you missed. ");
  li.appendChild(btn("Retry", () => {
    tab.historyFailed = {};
    li.remove();
    for (const r of [first, gap]) if (r) backfill(tab, r);
  }, "small"));
  append(tab, li, false);
}

/** Marks a hole in a filled gap, just above the oldest message loaded; `more` loads the rest where there is more to ask for. */
function markHole(tab, ts, more) {
  const li = el("li", "sys history-hole", "Some messages from while you were away are missing here. ");
  if (more) li.appendChild(btn("Load more", () => { li.remove(); more(); }, "small"));
  keepScroll(tab, () => insertByTime(tab, li, ts));
}

/**
 * `since`: fill the gap from there (0: load the newest page). `soFar`, `before` and `note` carry on an unfinished gap;
 * `drops` tells
 * whether the connection was lost again since; `early` is the short stretch between the page asked for at startup and joining.
 */
async function backfill(tab, range) {
  const { since, until, marker, early } = range;
  if (settings.history !== true) return;
  if (since) {
    // After a reconnect: page backwards through the gap until it's covered.
    const note = range.note ?? (marker ? marker.textContent : "");
    let before = range.before || 0, added = range.soFar || 0, oldest = Infinity, more = true;
    for (let page = 0; page < 8 && more; page++) {
      const lines = await fetchHistory(tab, { after: since - 30000, before });
      if (tabs.get(tab.login) !== tab || settings.history !== true) return;
      if (!lines) return noteHistoryFailure(tab, "gap", { ...range, soFar: added, note });
      const stick = sticking(tab);
      keepScroll(tab, () => { added += quietly(tab, () => mergeHistory(tab, lines, { since, until, historical: false })); });
      if (stick) scrollToBottom(tab);
      for (const l of lines) oldest = Math.min(oldest, sentAt(l) || Infinity);
      before = Math.min(...lines.map(receivedAt).filter(Boolean));
      more = lines.length >= HISTORY_PAGE && Number.isFinite(before);
    }
    if (!early) {
      if (tab.drops === range.drops) tab.gapFrom = null; // (else it was lost again meanwhile: the next fill starts from the same place)
      noteHistoryFailure(tab, "gap", null);
    }
    // Only a line from before the gap proves nothing is missing in between; the service may also have dropped the oldest ones.
    // (A second of slack: `since` can be the time EventSub gave, which needn't match the history service's to the millisecond.)
    const hole = !early && oldest > since + 1000 && Number.isFinite(oldest);
    if (hole) markHole(tab, oldest - 1, more && (() => backfill(tab, { ...range, before, soFar: added, note })));
    if (added && !early) sayLoaded(tab, countOf(added, "missed") + " loaded" + (hole ? "; some before that are missing." : "."));
    if (added && marker && marker.isConnected) {
      marker.textContent = note + (hole ? " Caught up on the last " + added + " missed message" + (added === 1 ? "" : "s") + "; some before that are missing."
        : " Caught up on " + added + " missed message" + (added === 1 ? "" : "s") + ".");
    }
    return;
  }
  // First load: the newest page; scrolling up loads more.
  const asked = prefetched && prefetched.login === tab.login && Date.now() - prefetched.at < 120000 ? prefetched : null;
  if (asked) prefetched = null;
  const ready = asked && (await asked.promise);
  const lines = ready || (await fetchHistory(tab, {}));
  if (tabs.get(tab.login) !== tab || settings.history !== true) return;
  noteHistoryFailure(tab, "first", lines ? null : range);
  if (!lines) return;
  const stick = sticking(tab);
  if (tab === active) startupMark("history");
  const first = quietly(tab, () => mergeHistory(tab, lines, { until, historical: true }));
  if (first) sayLoaded(tab, countOf(first, "earlier") + " loaded.");
  // What was said between that early request and joining.
  if (ready) {
    const newest = Math.max(0, ...lines.map((l) => (ircToEvent(l) || {}).ts || 0));
    if (newest) backfill(tab, { since: newest, until, early: true });
  }
  tab.historyBefore = Math.min(...lines.map(receivedAt).filter(Boolean)) || 0;
  tab.historyDone = lines.length < HISTORY_PAGE || !tab.historyBefore;
  placeHistoryDivider(tab);
  if (stick) scrollToBottom(tab);
  fillScreen(tab);
}

/** Keeps loading pages until the visible list can scroll (else you can't scroll up for more). */
function fillScreen(tab) {
  // Only continue after a page actually loaded: a call that returns early (history switched
  // off, another load already running) must not re-enter, or this spins without yielding.
  if (tab === active && !tab.list.hidden && tab.list.scrollHeight <= tab.list.clientHeight + 400) loadOlder(tab).then((loaded) => {
    if (loaded && !tab.historyDone) fillScreen(tab);
  });
}

/** Scrolled near the top: fetch the next page of older history. Resolves true if a page was added. */
async function loadOlder(tab) {
  if (settings.history !== true || tab.loadingOlder || tab.historyDone || !tab.historyBefore) return false;
  if (Date.now() < (tab.olderRetryAt || 0)) return false;
  if (tab.list.childElementCount >= keepRows()) { placeHistoryDivider(tab); return false; } // (else capList and this would take turns)
  tab.loadingOlder = true;
  const spinner = el("li", "sys history-loading", "Loading earlier messages…");
  spinner.dataset.ts = "0";
  keepScroll(tab, () => tab.list.insertBefore(spinner, tab.list.firstChild));
  const lines = await fetchHistory(tab, { before: tab.historyBefore });
  keepScroll(tab, () => {
    spinner.remove();
    if (!lines) { tab.olderRetryAt = Date.now() + 10000; return; }
    const older = quietly(tab, () => mergeHistory(tab, lines, { historical: true }));
    if (older) sayLoaded(tab, countOf(older, "earlier") + " loaded.");
    tab.historyBefore = Math.min(tab.historyBefore, ...lines.map(receivedAt).filter(Boolean));
    tab.historyDone = lines.length < HISTORY_PAGE;
    placeHistoryDivider(tab);
  });
  tab.loadingOlder = false;
  return !!lines;
}

/** The service's guidelines: ask before using it, say what it does, and link to it. */
function historyInfo() {
  const p = el("span");
  const a = el("a", "link", "recent-messages.robotty.de");
  a.href = "https://recent-messages.robotty.de/";
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  p.append("Twitch doesn't keep chat history, so Yappa can load the last " + HISTORY_PAGE +
    " messages when you open a channel (scroll up for more, back about 24 hours), and fill in messages you missed while disconnected. " +
    "They come from ", a, ", a free service run by a community developer, which sees which channels you open.");
  return p;
}

function askHistory(tab) {
  if (settings.history != null || document.querySelector(".history-ask")) return;
  const target = active || tab;
  const li = el("li", "notice history-ask");
  li.appendChild(el("div", "sysmsg", "Load chat history?"));
  const text = el("div", "ask-text");
  text.append(historyInfo(), " You can change this in Settings.");
  const row = el("div", "raid-actions");
  row.append(btn("Load history", () => setHistory(true), "small"), btn("No thanks", () => setHistory(false), "small ghost"));
  li.append(text, row);
  append(target, li, false);
}

function setHistory(on) {
  settings.history = on;
  saveSettings();
  document.querySelectorAll(".history-ask").forEach((n) => n.remove());
  // Opting in mid-session: merge each open channel's history into what's already shown.
  if (on) for (const t of tabs.values()) if (t.joined) { t.pendingHistory = null; backfill(t, { since: 0, until: serverNow() }); }
}

const IRC_MESSAGE_TYPES = {
  "highlighted-message": "channel_points_highlighted",
  "skip-subs-mode-message": "channel_points_sub_only",
  "gigantified-emote-message": "power_ups_gigantified_emote", // seen in real chat; not in Twitch's IRC docs
};

// "@a=b;c=d :nick!nick@host PRIVMSG #chan :text" -> an object shaped like an EventSub chat event.
function ircToEvent(line) {
  const m = /^@(\S+) :([^!\s]+)!\S+ PRIVMSG #(\S+) :([\s\S]*)$/.exec(line);
  if (!m) return null;
  const tags = {};
  for (const kv of m[1].split(";")) {
    const i = kv.indexOf("=");
    const k = i < 0 ? kv : kv.slice(0, i);
    const v = i < 0 ? "" : kv.slice(i + 1);
    tags[k] = v.replace(/\\(s|:|\\|r|n)/g, (_, c) => ({ s: " ", ":": ";", "\\": "\\", r: "\r", n: "\n" })[c]);
  }
  let text = m[4];
  const action = /^\u0001ACTION (.*)\u0001$/.exec(text);
  if (action) text = action[1];

  // Emote ranges are code-point indices: "25:0-4,12-16/1902:6-10".
  const ranges = [];
  for (const part of (tags.emotes || "").split("/")) {
    const [id, spans] = part.split(":");
    if (!id || !spans) continue;
    for (const span of spans.split(",")) {
      const [a, b] = span.split("-").map(Number);
      ranges.push([a, b, id, null]);
    }
  }
  // GIFs (Tier 2+ subscribers) are listed the same way: "start-end|id|url,start-end|id|url".
  // URLs aren't escaped, so only split at a comma that starts another "start-end|" entry.
  for (const entry of (tags.gifs || "").split(/,(?=\d+-\d+\|)/)) {
    const g = /^(\d+)-(\d+)\|([^|]*)\|([\s\S]+)$/.exec(entry);
    if (g) ranges.push([Number(g[1]), Number(g[2]), g[3], { id: g[3], url: g[4] }]);
  }
  ranges.sort((x, y) => x[0] - y[0]);
  const chars = Array.from(text);
  const fragments = [];
  let pos = 0;
  for (const [a, b, id, gif] of ranges) {
    if (a > pos) fragments.push({ type: "text", text: chars.slice(pos, a).join("") });
    const covered = chars.slice(a, b + 1).join("");
    fragments.push(gif ? { type: "gif", text: covered, gif } : { type: "emote", text: covered, emote: { id } });
    pos = b + 1;
  }
  if (pos < chars.length) fragments.push({ type: "text", text: chars.slice(pos).join("") });

  // Mark @mentions of me so highlighting works like it does for live messages.
  if (me) {
    const re = new RegExp("(^|\\s)@" + me.login + "\\b", "i");
    for (const f of fragments) if (f.type === "text" && re.test(f.text)) f.mentionsMe = true;
  }

  const reply = tags["reply-parent-msg-id"]
    ? { parent_message_id: tags["reply-parent-msg-id"], parent_user_id: tags["reply-parent-user-id"], parent_user_login: tags["reply-parent-user-login"], parent_user_name: tags["reply-parent-display-name"], parent_message_body: tags["reply-parent-msg-body"] }
    : null;
  if (reply && fragments[0] && fragments[0].type === "text") {
    fragments[0].text = fragments[0].text.replace(/^@\S+\s/, ""); // Twitch prefixes replies with "@parent "
  }
  return {
    message_id: tags.id,
    source_message_id: tags["source-id"] || null, // shared chat: the original's id, the same in every channel's copy
    ts: Number(tags["tmi-sent-ts"]) || 0,
    chatter_user_id: tags["user-id"],
    chatter_user_login: m[2],
    chatter_user_name: tags["display-name"] || m[2],
    color: tags.color || "",
    badges: (tags.badges || "").split(",").filter(Boolean).map((b) => { const [set_id, id] = b.split("/"); return { set_id, id }; }),
    message: { text, fragments },
    reply,
    first: tags["first-msg"] === "1",
    bits: Number(tags.bits) || 0,
    deleted: tags["rm-deleted"] === "1", // removed by a moderator before we loaded it
    // The IRC names for what EventSub calls message_type / channel_points_custom_reward_id.
    message_type: IRC_MESSAGE_TYPES[tags["msg-id"]] || "text",
    channel_points_custom_reward_id: tags["custom-reward-id"] || null,
    historical: true,
  };
}

// Channel ids by login, remembered from earlier joins. They let the open channel's badges and
// third-party emotes load while signing in and joining are still in progress.
const chanIds = (() => { try { const v = JSON.parse(safeGet("chanIds") || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; } })();
function rememberChannel(b) {
  if (chanIds[b.login] && chanIds[b.login].id === b.id) return;
  chanIds[b.login] = { id: b.id };
  const keys = Object.keys(chanIds);
  if (keys.length > 60) delete chanIds[keys[0]];
  safeSet("chanIds", JSON.stringify(chanIds));
}

// Separate promises (none of them rejects), so a slow or broken source can't hold back the others.
const fetchExtras = (id) => ({
  badges: api("/api/chat/badges?broadcaster_id=" + encodeURIComponent(id)),
  ext: loadExtChannel(id),
  cheermotes: api("/api/chat/cheermotes?broadcaster_id=" + encodeURIComponent(id)),
});

let prefetchedExtras = null; // { id, sources }
function prefetchExtras() {
  const login = normalizeChannel(location.hash.slice(1)) || normalizeChannel(safeGet("lastChannel"));
  const known = chanIds[login];
  if (known && typeof known.id === "string" && /^\d{1,20}$/.test(known.id)) prefetchedExtras = { id: known.id, sources: fetchExtras(known.id) };
}

const EXT_WAIT_MS = TEST_TIMING.extWait || 2000; // how long history waits for 7TV/BTTV/FFZ (lines drawn before they answer show emote names as text)

async function loadTabExtras(tab) {
  const id = tab.broadcaster.id;
  // The account's Twitch emotes are a long paged list (seconds, not milliseconds), so they load
  // separately (ensureTwitchEmotes): chat and history must not wait for them.
  const early = prefetchedExtras && prefetchedExtras.id === id ? prefetchedExtras : null;
  if (early) prefetchedExtras = null;
  const sources = early ? early.sources : fetchExtras(id);
  // Each part is used as soon as it's there. One that failed (the server answers {ok: false}, not an empty
  // list, when Twitch couldn't be reached) keeps what we had, and is asked for again at the next (re)join.
  const failed = () => { tab.loadedExtras = false; };
  const badges = sources.badges.then((b) => { if (b && b.ok !== false) tab.badges = b; else failed(); });
  const cheermotes = sources.cheermotes.then((list) => {
    if (Array.isArray(list)) tab.cheermotes = new Map(list.map((c) => [c.prefix.toLowerCase(), c])); else failed();
  });
  const missing = [];
  const ext = Promise.all(sources.ext.map(async (p, i) => {
    const list = await p;
    if (!list) { missing.push(EXT_SOURCES[i]); failed(); return; }
    tab.extLists[i] = list;
    tab.ext = mergeExt(...tab.extLists);
  })).then(() => {
    const parts = EXT_SOURCES.map((src) => [src, [...tab.ext.values()].filter((e) => e.source === src).length]).filter(([, n]) => n).map(([src, n]) => n + " " + src);
    const text = (parts.length ? "Channel emotes: " + parts.join(" · ") + "." : "") +
      (missing.length ? " Couldn't load " + missing.join(" or ") + " emotes; Yappa will try again later." : "");
    if (text && text !== tab.emotesLogged) { tab.emotesLogged = text; sysLine(tab, text.trim()); }
    if (tab !== active) return;
    if (!$("picker").hidden) renderPicker();
    composer.refresh(); // emotes typed before this channel's list arrived
  });
  await Promise.all([badges, cheermotes, Promise.race([ext, new Promise((r) => setTimeout(r, EXT_WAIT_MS))])]);
  if (tab === active) ensureTwitchEmotes(tab);
}

/** Loads the account's Twitch emotes for a tab once, when the tab is in view or the picker needs them. */
function ensureTwitchEmotes(tab) {
  if (!tab || !tab.broadcaster || tab.twitchEmotes || tab.twitchEmotesLoading) return;
  tab.twitchEmotesLoading = true;
  api("/api/chat/emotes?broadcaster_id=" + encodeURIComponent(tab.broadcaster.id)).then((r) => {
    tab.twitchEmotesLoading = false;
    if (!tabs.has(tab.login)) return;
    tab.twitchEmotes = r;
    if (tab === active && !$("picker").hidden) renderPicker();
    if (tab === active) composer.refresh();
  });
}

function tabForBroadcaster(id) {
  for (const t of tabs.values()) if (t.broadcaster && t.broadcaster.id === id) return t;
  return null;
}

function updateComposer() {
  const on = !!(active && active.joined && sock);

  $("send").disabled = !on;
  $("emote-btn").disabled = !on;
  $("twitch-btn").disabled = !active;
  $("snip-btn").disabled = !on;   // only needs a channel, not a live connection
  composer.setEnabled(on, on
    ? "Send a message" + (active.isMod ? " (mod: /ban /timeout /unban /clear)" : "")
    : (active ? "Connecting…" : "Open a channel to chat"));
  if (!on) { closePicker(); closeSuggest(); }
}

// ---------- anonymous read-only IRC, only for first-time-chatter flags ----------

// EventSub chat events don't say whether a message is someone's first in the channel, but
// Twitch IRC tags do (first-msg=1). An anonymous "justinfan" login can read but never send.
let irc = null;
let ircRetries = 0;
let ircMsgAt = 0, ircPingAt = 0; // the last frame, and our own PING while it's unanswered
let ircPongMs = 10000;
const firstMsgIds = new Set();

function ircConnect() {
  if (irc || tabs.size === 0) return;
  const ws = new WebSocket("wss://irc-ws.chat.twitch.tv:443");
  irc = ws;
  ircMsgAt = Date.now();
  ircPingAt = 0;
  ws.onopen = () => {
    ircRetries = 0;
    ws.send("CAP REQ :twitch.tv/tags twitch.tv/commands\r\n");
    ws.send("PASS SCHMOOPIIE\r\n");
    ws.send("NICK justinfan" + Math.floor(10000 + Math.random() * 89999) + "\r\n");
    for (const login of tabs.keys()) ws.send("JOIN #" + login + "\r\n");
  };
  ws.onmessage = (e) => {
    if (ws === irc) { ircMsgAt = Date.now(); ircPingAt = 0; }
    for (const line of String(e.data).split("\r\n")) {
      if (!line) continue;
      if (line.startsWith("PING")) { ws.send("PONG" + line.slice(4) + "\r\n"); continue; }
      if (!line.startsWith("@") || !line.includes(" PRIVMSG #")) continue;
      const tags = line.slice(1, line.indexOf(" "));
      if (!/(^|;)first-msg=1(;|$)/.test(tags)) continue;
      const id = /(?:^|;)id=([^;]+)/.exec(tags);
      if (id) markFirst(id[1]);
    }
  };
  ws.onclose = () => {
    if (irc !== ws) return;
    irc = null;
    if (tabs.size) setTimeout(ircConnect, Math.min(30000, 1000 * 2 ** ircRetries++));
  };
}

/** Twitch pings about every 5 minutes, so longer silence may be a dead connection: ask, and replace it if nothing comes back. */
function ircWatch() {
  if (!irc) return;
  if (ircPingAt) {
    if (Date.now() - ircPingAt < ircPongMs) return;
    const ws = irc;
    irc = null; // (first, so its onclose doesn't start another one)
    ws.close();
    ircConnect();
  } else if (Date.now() - ircMsgAt > 6 * 60000) {
    ircPingAt = Date.now();
    ircSend("PING :yappa");
  }
}

function ircSend(line) {
  if (irc && irc.readyState === WebSocket.OPEN) irc.send(line + "\r\n");
}

function ircJoin(login) {
  if (irc) ircSend("JOIN #" + login); // if still connecting, onopen joins every tab
  else ircConnect();
}

function ircPart(login) {
  ircSend("PART #" + login);
  if (tabs.size === 0 && irc) { const ws = irc; irc = null; ws.close(); }
}

function markFirst(id) {
  firstMsgIds.add(id);
  if (firstMsgIds.size > 2000) firstMsgIds.delete(firstMsgIds.values().next().value);
  // IRC and EventSub race; whichever arrives second applies the highlight.
  const li = document.querySelector('.msg[data-id="' + CSS.escape(id) + '"]');
  if (li) addFlag(li, "first", "First-time chatter");
}

/** Highlights a message with a labelled flag (first-time chatter, deleted, …). */
function addFlag(li, kind, label) {
  li.classList.add(kind);
  if (li.querySelector(".flag." + kind)) return;
  const flag = el("div", "flags");
  flag.appendChild(el("span", "flag " + kind, label));
  li.insertBefore(flag, li.firstChild);
}

// ---------- moving or still emotes ----------

const calmMotion = matchMedia("(prefers-reduced-motion: reduce)");
const animateEmotes = () => settings.animateEmotes ?? !calmMotion.matches;
const movingOf = new Map(); // still picture -> the moving one it stands for
const noStill = new Set();  // still pictures that turned out not to exist

/** Which picture of an emote to show: `still` (if it has one) when emotes shouldn't move. */
function emotePicture(url, still) {
  if (!still || animateEmotes() || noStill.has(still)) return url;
  movingOf.set(still, url);
  return still;
}
// No still picture after all: the moving one is better than none.
document.addEventListener("error", (e) => {
  const url = e.target.tagName === "IMG" && movingOf.get(e.target.src);
  if (!url) return;
  noStill.add(e.target.src);
  e.target.src = url;
}, true);

// ---------- third-party emotes: 7TV, BTTV, FFZ ----------

const EXT_SOURCES = ["7TV", "BTTV", "FFZ"]; // priority when names collide

/** The answer; null if there is nothing there (the channel has no account with that service); undefined if the service failed or took too long. */
async function getJson(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(TEST_TIMING.extTimeout || 5000) });
    if (r.ok) return await r.json();
    return r.status === 429 || r.status >= 500 ? undefined : null;
  } catch { return undefined; }
}

// These lists come from other people's servers: skip whatever isn't a usable emote instead of failing on it.
const items = (list) => (Array.isArray(list) ? list.filter((e) => e && typeof e === "object") : []);
const usable = (e) => typeof e.name === "string" && !!e.name && typeof e.url === "string" && e.url.startsWith("https://");

function stvEmotes(list) {
  return items(list).filter((e) => e.data && e.data.host && e.data.host.url).map((e) => ({
    name: e.name, url: "https:" + e.data.host.url + "/2x.webp", still: e.data.animated === true ? "https:" + e.data.host.url + "/2x_static.webp" : "", zeroWidth: (e.flags & 1) === 1, source: "7TV",
  })).filter(usable);
}
function bttvEmotes(list) {
  return items(list).filter((e) => e.id).map((e) => ({ name: e.code, url: "https://cdn.betterttv.net/emote/" + e.id + "/2x.webp", still: e.animated === true ? "https://cdn.betterttv.net/emote/" + e.id + "/static/2x.webp" : "", zeroWidth: false, source: "BTTV" })).filter(usable);
}
function ffzEmotes(list) {
  return items(list).map((e) => ({ name: e.code, url: e.images && (e.images["2x"] || e.images["1x"]), zeroWidth: false, source: "FFZ" })).filter(usable);
}

/** Merges provider lists into one map, earlier providers winning name collisions. */
function mergeExt(...lists) {
  const m = new Map();
  for (const list of lists) for (const e of list) if (!m.has(e.name)) m.set(e.name, e);
  return m;
}

/** One provider's list (in EXT_SOURCES order below), or undefined if it failed. */
const extList = (url, parse) => getJson(url).then((data) => (data === undefined ? undefined : parse(data || {})));

const extGlobalLists = [[], [], []];
let extGlobalFailed = false; // tried again on the next connection, and when you come back to the app
async function loadExtGlobal() {
  extGlobalFailed = false;
  await Promise.all([
    extList("https://7tv.io/v3/emote-sets/global", (d) => stvEmotes(d.emotes)),
    extList("https://api.betterttv.net/3/cached/emotes/global", bttvEmotes),
    extList("https://api.betterttv.net/3/cached/frankerfacez/emotes/global", ffzEmotes),
  ].map(async (p, i) => {
    const list = await p;
    if (!list) { extGlobalFailed = true; return; }
    extGlobalLists[i] = list;
    extGlobal = mergeExt(...extGlobalLists);
  }));
}

function loadExtChannel(twitchId) {
  const id = encodeURIComponent(twitchId);
  return [
    extList("https://7tv.io/v3/users/twitch/" + id, (d) => stvEmotes(d.emote_set && d.emote_set.emotes)),
    extList("https://api.betterttv.net/3/cached/users/twitch/" + id, (d) => bttvEmotes([...items(d.channelEmotes), ...items(d.sharedEmotes)])),
    extList("https://api.betterttv.net/3/cached/frankerfacez/users/twitch/" + id, ffzEmotes),
  ];
}

function findExt(tab, word) { return tab.ext.get(word) || extGlobal.get(word); }

// ---------- cheermotes ----------

/** Picks the image and color for e.g. Cheer100 from the channel's cheermote tiers. */
function cheerFor(tab, prefix, bits) {
  const cm = tab.cheermotes && tab.cheermotes.get(prefix.toLowerCase());
  if (!cm) return null;
  let tier = null;
  for (const t of cm.tiers) if (bits >= t.min_bits && (!tier || t.min_bits > tier.min_bits)) tier = t;
  if (!tier) return null;
  const pick = (imgs) => (imgs ? imgs["2"] || imgs["1.5"] || imgs["1"] : "");
  return { url: emotePicture(pick(tier.images.dark.animated), pick(tier.images.dark.static)), color: tier.color };
}

function appendCheer(tab, parent, prefix, bits, text) {
  const c = cheerFor(tab, prefix, bits);
  if (!c) { parent.appendChild(document.createTextNode(text)); return; }
  appendEmote(parent, emoteImg(c.url, text, "Cheer", "Bits cheer emote"), false);
  const amount = el("b", "cheer-bits", String(bits));
  paintName(amount, c.color);
  parent.appendChild(amount);
}

// ---------- rendering ----------

// Chat follows new messages only while you're at the very bottom. Any scroll up stops that,
// so what you're reading (or copying) doesn't move; so does a finger on the chat or text
// selected in it, or the keyboard on one of its messages. Scrolling back to the bottom, or "More messages below", resumes.
const atBottom = (tab) => tab.list.scrollHeight - tab.list.scrollTop - tab.list.clientHeight <= 4;

function sticking(tab) {
  if (tab !== active) return true;
  if (!tab.follow || tab.holding || inRow(tab) || (emoteTip && emoteTip.back)) return false;
  const sel = getSelection();
  return !(sel && !sel.isCollapsed && tab.list.contains(sel.anchorNode));
}

function scrollToBottom(tab) {
  tab.list.scrollTop = tab.list.scrollHeight;
  tab.follow = true;
  tab.lastTop = tab.list.scrollTop;
}

function releaseHold() {
  for (const t of tabs.values()) t.holding = false;
}
window.addEventListener("pointerup", releaseHold);
window.addEventListener("pointercancel", releaseHold);

$("more").addEventListener("click", () => {
  if (active) scrollToBottom(active);
  show("more", false);
});

/**
 * Inserts a message where its timestamp belongs. Every list item carries data-ts and
 * lists stay in time order, which is what lets history merge in around live chat.
 * The caller handles scrolling (history inserts many at once).
 */
/**
 * Alternate-row shading. The shade is fixed when a row is added (the opposite of its neighbour's) rather
 * than worked out from its position, so trimming old messages off the top doesn't flip every row.
 */
function stripe(node) {
  if (!node.classList.contains("msg") || node.classList.contains("ignored")) return;
  const near = (dir) => {
    for (let x = node[dir]; x; x = x[dir]) if (x.dataset.alt && x.classList.contains("msg") && !x.classList.contains("ignored")) return x;
    return null;
  };
  const prev = near("previousElementSibling"), next = prev ? null : near("nextElementSibling");
  node.dataset.alt = String(prev ? Number(prev.dataset.alt) ^ 1 : next ? Number(next.dataset.alt) ^ 1 : 0);
}

function insertByTime(tab, node, ts) {
  node.dataset.ts = String(ts);
  let ref = null;
  for (let n = tab.list.lastElementChild; n && Number(n.dataset.ts || 0) > ts; n = n.previousElementSibling) ref = n;
  tab.list.insertBefore(node, ref);
  stripe(node);
  if (tab === active && filterText) { filterNode(node); updateSearchCount(); }
}

/** Drops the oldest items past MAX_MESSAGES; scrolling up can load them again from history. */
function trimList(tab) {
  if (filterText && tab === active) return capList(tab, true); // a search keeps what it can find
  if (tab.list.childElementCount > MAX_MESSAGES) dropOldest(tab, tab.list.childElementCount - MAX_MESSAGES);
}

// While you're scrolled up (or searching) nothing is dropped, but only up to here: a forgotten tab in a busy
// channel would otherwise grow until the browser kills the page.
let maxRows = 5000;
const keepRows = () => Math.floor(maxRows * 0.9); // what's left after dropping some, so it doesn't happen for every message

function capList(tab, searching) {
  const list = tab.list, over = list.childElementCount;
  if (over <= maxRows) return;
  if (searching) { dropOldest(tab, over - keepRows()); return; }
  // Never what you're reading, or anything below it.
  const top = list.getBoundingClientRect().top;
  let above = 0;
  for (const n of list.children) { if (n.getBoundingClientRect().bottom > top) break; above++; }
  if (above) keepScroll(tab, () => dropOldest(tab, Math.min(above, over - keepRows())));
  // Thousands of messages behind and nothing left to drop above: you've gone. Back to the newest.
  if (list.childElementCount > maxRows * 2) {
    scrollToBottom(tab);
    show("more", false);
    trimList(tab);
    sysLine(tab, "Chat went back to the newest messages: it was too far behind to keep holding still.");
  }
}

function dropOldest(tab, count) {
  const list = tab.list;
  while (count-- > 0) {
    const n = list.firstElementChild;
    if (n.dataset.id) tab.seen.delete(n.dataset.id); // so a reload from history isn't skipped
    n.remove();
  }
  if (settings.history !== true) return;
  for (let n = list.firstElementChild; n; n = n.nextElementSibling) {
    if (n.dataset.ts && n.dataset.ts !== "0") {
      tab.historyBefore = Number(n.dataset.recv || n.dataset.ts);
      tab.historyDone = false;
      placeHistoryDivider(tab);
      return;
    }
  }
}

function append(tab, node, countsAsUnread) {
  const list = tab.list;
  const stick = sticking(tab);
  if (!node.dataset.ts) node.dataset.ts = String(serverNow());
  list.appendChild(node);
  stripe(node);
  if (tab === active && filterText) { filterNode(node); updateSearchCount(); }
  // Only trim at the bottom, so history you've scrolled up to load stays put while you read it.
  if (stick) trimList(tab); else capList(tab);
  if (countsAsUnread && document.hidden) { hiddenUnread++; updateTitle(); }
  if (tab === active) {
    if (stick) scrollToBottom(tab);
    else show("more", true);
  } else {
    list.scrollTop = list.scrollHeight;
    if (countsAsUnread) { tab.unread++; updateTabEl(tab); }
  }
}

function sysLine(tab, text, kind) {
  const li = el("li", "sys" + (kind ? " " + kind : ""), text);
  append(tab, li, false);
  return li;
}

function userColor(ev) {
  if (ev.color) return ev.color;
  let h = 0;
  for (const c of ev.chatter_user_id || "") h = (h * 31 + c.charCodeAt(0)) | 0;
  return DEFAULT_COLORS[Math.abs(h) % DEFAULT_COLORS.length];
}

/** `detail` is where it belongs ("this channel's emote", "global"), shown when you tap the emote. */
function emoteImg(src, name, source, detail) {
  const img = document.createElement("img");
  img.src = src;
  img.alt = name;
  img.title = name + " (" + source + (detail ? ", " + detail : "") + ")";
  img.loading = "lazy";
  img.dataset.emote = name;
  img.dataset.source = source;
  if (detail) img.dataset.detail = detail;
  return img;
}

/** Where a Twitch emote comes from. EventSub names the owner; history lines don't, so fall back to the account's emote list. */
function twitchEmoteDetail(tab, f) {
  const owner = f.emote && f.emote.owner_id;
  if (owner && tab.broadcaster && owner === tab.broadcaster.id) return "this channel's emote";
  if (owner === "0") return "Twitch global emote";
  const te = tab.twitchEmotes && tab.twitchEmotes.ok ? tab.twitchEmotes.emotes.find((x) => x.name === f.text) : null;
  if (owner) return te && te.owner ? te.owner + "'s emote" : "another channel's emote";
  if (te && te.owner) return te.owner + "'s emote";
  if (te && te.group) return /global/i.test(te.group) ? "Twitch global emote" : /this channel/i.test(te.group) ? "this channel's emote" : te.group;
  return "";
}

function appendEmote(parent, img, zeroWidth) {
  // Zero-width emotes overlay the previous emote if it's directly before them (ignoring spaces).
  let prev = parent.lastChild;
  if (zeroWidth && prev && prev.nodeType === 3 && !prev.textContent.trim()) prev = prev.previousSibling;
  if (zeroWidth && prev && prev.classList && prev.classList.contains("emote-wrap")) {
    if (parent.lastChild !== prev) parent.lastChild.remove();
    prev.appendChild(img);
    return;
  }
  const wrap = el("span", "emote-wrap");
  wrap.appendChild(img);
  parent.appendChild(wrap);
}

function appendText(tab, parent, text, hasBits) {
  // Swap whitespace-separated words that match 7TV/BTTV/FFZ emote names (and, for
  // messages with Bits, cheer words like Cheer100).
  // Someone's pasted HTML ("<div>https://…</div>"): the tags are split off as plain text so the link between them still links.
  const words = text.split(/(\s+)/).flatMap((w) => /<\/?[a-z][a-z0-9]*>/i.test(w) && !findExt(tab, w) ? w.split(/(<\/?[a-z][a-z0-9]*>)/i) : [w]);
  for (const part of words) {
    if (!part) continue;
    if (hasBits && !/\s/.test(part)) {
      const m = /^([a-z0-9]*[a-z])(\d+)$/i.exec(part); // (4Head100: a prefix can hold digits too)
      if (m && cheerFor(tab, m[1], Number(m[2]))) { appendCheer(tab, parent, m[1], Number(m[2]), part); continue; }
    }
    const e = /\s/.test(part) ? null : findExt(tab, part);
    const link = !e && !/\s/.test(part) ? parseLink(part) : null;
    if (link) {
      appendLink(parent, link);
      continue;
    }
    if (e) appendEmote(parent, emoteImg(emotePicture(e.url, e.still), part, e.source, tab.ext.has(part) ? "this channel's emote" : "global emote"), e.zeroWidth);
    else if (parent.lastChild && parent.lastChild.nodeType === 3) parent.lastChild.textContent += part;
    else parent.appendChild(document.createTextNode(part));
  }
}

// ---------- links + Twitch clip cards ----------

// A full http(s) URL, or a bare domain like twitch.tv/foo (as Twitch's own chat links them).
const LINK_RE = /^(?:https?:\/\/\S+|(?:www\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}(?::\d+)?(?:[/?#]\S*)?)$/i;

// Bare domains only link with a real, common TLD, so chat like "hi.there" stays text.
const BARE_TLDS = new Set(("com net org io gg tv me co uk us ca de fr nl eu au nz jp kr ru br it es se no fi pl ch at be dk ie in " +
  "app dev xyz info ly gl to fm sh ai live link gov edu club online site store shop news wiki art page blog games stream").split(" "));

function parseLink(word) {
  // Leave quotes and brackets around the link, and trailing punctuation, out of it (a ")" stays only if the URL opened one).
  let core = word, trail = "", lead = "";
  for (let m; (m = /^(?:["'“‘(\[<]|[a-z-]+=["']?)/i.exec(core)) && m[0].length < core.length;) { lead += m[0]; core = core.slice(m[0].length); } // (also an attribute: src="…")
  const cut = /^https?:\/\//i.test(core) ? core.search(/[<>"“”]/) : -1; // (a URL ends where a tag or attribute quote does)
  if (cut > 0) { trail = core.slice(cut); core = core.slice(0, cut); }
  while (/[.,!?:;'"”’>\])]$/.test(core)) {
    const ch = core.slice(-1);
    if (ch === ")" && (core.match(/\(/g) || []).length >= (core.match(/\)/g) || []).length) break;
    trail = ch + trail;
    core = core.slice(0, -1);
  }
  if (!core || !LINK_RE.test(core)) return null;
  try {
    const bare = !/^https?:\/\//i.test(core);
    const u = new URL(bare ? "https://" + core : core);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (bare && !BARE_TLDS.has(u.hostname.split(".").pop().toLowerCase())) return null;
    return { href: u.href, text: core, trail, lead };
  } catch { return null; }
}

function appendLink(parent, link) {
  const a = el("a", "link", link.text);
  a.href = link.href;
  a.target = "_blank";
  a.rel = "noopener noreferrer nofollow";
  if (link.lead) parent.appendChild(document.createTextNode(link.lead));
  parent.appendChild(a);
  if (link.trail) parent.appendChild(document.createTextNode(link.trail));
}

/** Clip slug from clips.twitch.tv/<slug> or twitch.tv/<channel>/clip/<slug>, else null. */
function clipIdFrom(href) {
  let u;
  try { u = new URL(href); } catch { return null; }
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split("/").filter(Boolean);
  let id = null;
  if (host === "clips.twitch.tv") id = parts[0] === "embed" ? u.searchParams.get("clip") : parts[0];
  else if (/^(www\.|m\.)?twitch\.tv$/.test(host) && parts[1] === "clip") id = parts[2];
  return id && /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : null;
}

const clipCache = new Map(); // id -> { promise: Promise<clip | null>, expires }
const CLIP_RETRY_MS = TEST_TIMING.clipRetry ? [TEST_TIMING.clipRetry, TEST_TIMING.clipRetry * 3] : [2000, 6000, 15000]; // after a failed lookup (Twitch busy, server updating, offline)
const CLIP_MISSING_MS = 60000; // a clip Twitch doesn't know yet (brand new) or any more is looked up again after this
let clipLookups = 0;
const clipQueue = [];

/** At most a few clip lookups at once: a page of history can link dozens of clips. */
function queuedClipLookup(id) {
  return new Promise((resolve) => {
    const run = () => {
      clipLookups++;
      api("/api/chat/clip?id=" + encodeURIComponent(id)).then(resolve).finally(() => {
        clipLookups--;
        clipQueue.shift()?.run();
      });
    };
    if (clipLookups < 4) { run(); return; }
    clipQueue.push({ run, drop: () => resolve({ dropped: true }) });
    if (clipQueue.length > 40) clipQueue.shift().drop(); // link spam: the oldest gives up its place
  });
}

/** The clip, null if Twitch has none by that id, undefined if the lookup kept failing. */
async function lookupClip(id) {
  for (let attempt = 0; ; attempt++) {
    const r = await queuedClipLookup(id);
    if (r.ok) return r.clip;
    if (r.dropped) return undefined;
    if (attempt >= CLIP_RETRY_MS.length) return undefined;
    await new Promise((res) => setTimeout(res, CLIP_RETRY_MS[attempt]));
  }
}

function fetchClip(id) {
  const hit = clipCache.get(id);
  if (hit && hit.expires > Date.now()) return hit.promise;
  const entry = { expires: Infinity };
  entry.promise = lookupClip(id).then((clip) => {
    if (clip === undefined) { clipCache.delete(id); return null; } // gave up: try again on the next message
    if (clip === null) entry.expires = Date.now() + CLIP_MISSING_MS;
    return clip;
  });
  clipCache.set(id, entry);
  return entry.promise;
}

function fmtDuration(secs) {
  const s = Math.round(secs);
  const sec = String(s % 60).padStart(2, "0");
  if (s >= 3600) return Math.floor(s / 3600) + ":" + String(Math.floor(s / 60) % 60).padStart(2, "0") + ":" + sec;
  return Math.floor(s / 60) + ":" + sec;
}

/** A thumbnail + details card for a clip, linking to it on Twitch. */
function clipCardEl(clip) {
  const card = el("a", "clip-card");
  card.href = clip.url;
  card.target = "_blank";
  card.rel = "noopener noreferrer";
  const thumb = el("span", "thumb");
  const img = document.createElement("img");
  img.src = clip.thumbnail;
  img.alt = "";
  img.loading = "lazy";
  thumb.append(img, el("span", "dur", fmtDuration(clip.duration)));
  const meta = el("span", "clip-meta");
  meta.append(
    el("span", "clip-title", clip.title),
    el("span", null, clip.broadcaster + (clip.game ? " · " + clip.game : "")),
    el("span", null, "Clipped by " + clip.creator + " · " + compactCount(clip.views) + " views · " + since(clip.createdAt) + " ago"),
  );
  card.append(thumb, meta);
  return card;
}

/** Adds a thumbnail + metadata card under a message for each Twitch clip it links (max 2). */
function attachClipCards(tab, li, body) {
  const ids = [...new Set([...body.querySelectorAll("a.link")].map((a) => clipIdFrom(a.href)).filter(Boolean))].slice(0, 2);
  for (const id of ids) {
    fetchClip(id).then((clip) => {
      if (!clip || !li.isConnected || !/^https:\/\//.test(clip.url)) return;
      const stick = tab === active && sticking(tab);
      const card = clipCardEl(clip);
      if (stick) {
        li.insertBefore(card, li.querySelector(".actions"));
        scrollToBottom(tab);
      } else {
        keepScroll(tab, () => li.insertBefore(card, li.querySelector(".actions")));
      }
    });
  }
}

/**
 * A GIF that a Tier 2+ subscriber sent. `f.text` is Twitch's placeholder ("[Description GIF by
 * Someone]"). Twitch requires the URL to be used exactly as sent, so it's never altered; only
 * https is ever loaded, and the request doesn't tell the GIF host which page asked.
 */
function appendGif(parent, f) {
  const url = f.gif.url;
  const label = f.text || "GIF";
  if (typeof url !== "string" || !/^https:\/\//i.test(url)) { parent.appendChild(document.createTextNode(label)); return; }
  if (settings.gifs === false) {
    const a = el("a", "link", label);
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer nofollow";
    parent.appendChild(a);
    return;
  }
  const img = document.createElement("img");
  img.className = "chat-gif";
  img.src = url;
  img.alt = img.title = label;
  img.loading = "lazy";
  img.referrerPolicy = "no-referrer";
  img.addEventListener("load", () => img.classList.add("loaded"));
  parent.appendChild(img);
}

function renderFragments(tab, parent, fragments, skipPrefix, hasBits, gigantify) {
  let skip = skipPrefix;
  // "Gigantify an Emote" (a Bits Power-up): Twitch marks the message and enlarges its last emote.
  // That rule isn't in Twitch's docs; it matches how the messages look in practice.
  let giantAt = -1;
  if (gigantify) (fragments || []).forEach((f, k) => { if (f.type === "emote" && f.emote) giantAt = k; });
  for (const [k, f] of (fragments || []).entries()) {
    if (f.type === "cheermote" && f.cheermote) {
      appendCheer(tab, parent, f.cheermote.prefix, f.cheermote.bits, f.text);
    } else if (f.type === "emote" && f.emote) {
      const giant = k === giantAt;
      const img = emoteImg("https://static-cdn.jtvnw.net/emoticons/v2/" + f.emote.id + (animateEmotes() ? "/default" : "/static") + "/dark/" + (giant ? "4.0" : "2.0"), f.text, giant ? "Twitch, gigantified" : "Twitch", twitchEmoteDetail(tab, f));
      if (giant) img.classList.add("giant");
      appendEmote(parent, img, false);
    } else if (f.type === "gif" && f.gif) {
      appendGif(parent, f);
    } else if (f.type === "mention") {
      if (skip && f.mention) { skip = false; continue; } // reply prefix "@user "
      parent.appendChild(el("span", "mention", f.text));
    } else {
      let t = f.text;
      if (skip && /^\s/.test(t)) { t = t.replace(/^\s+/, ""); skip = false; }
      appendText(tab, parent, t, hasBits);
    }
  }
}

const timeFormat = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });
function timeLabel(ts) {
  return timeFormat.format(ts || Date.now());
}

function nameNode(ev) {
  const color = userColor(ev);
  const name = el("span", "name", ev.chatter_user_name);
  paintName(name, color);
  name.title = color + (ev.color ? "" : " (no color set; default)");
  return name;
}

/** Colors a name for the current theme, remembering the chatter's real color for re-themes. */
function paintName(node, color) {
  node.dataset.color = color;
  node.style.color = readableColor(color);
  node.style.setProperty("--on-tint", readableColor(color, true)); // used on tinted rows (see "Name colors" in app.css)
}

/** "#rgb", "#rrggbb" or "#rrggbbaa" as [r, g, b, a], each 0-255. */
function rgba(hex) {
  let h = hex.trim().slice(1);
  if (h.length < 6) h = [...h].map((c) => c + c).join("");
  return [0, 2, 4, 6].map((i) => (i < h.length ? parseInt(h.slice(i, i + 2), 16) : 255));
}
const mix = (from, to, part) => from.slice(0, 3).map((v, i) => Math.round(v + (to[i] - v) * part));
const over = (top, under) => mix(under, top, top[3] / 255); // what a see-through color looks like on another

function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); // of two luminances

// Tinted rows: a mention, a highlight, a notice, a deleted message...
const ROW_TINTS = ["--mention", "--hl-bg", "--points-bg", "--notice", "--raid-bg", "--am-bg", "--first-bg", "--deleted-bg"];
let nameRules = null; // for one theme: { theme, plain, tinted (the luminance of the hardest background), target, colors }

function rulesForNames() {
  const theme = document.documentElement.dataset.theme;
  if (nameRules && nameRules.theme === theme) return nameRules;
  const css = getComputedStyle(document.documentElement);
  const panel = rgba(css.getPropertyValue("--panel"));
  const hardest = (backs) => (theme === "light" ? Math.min : Math.max)(...backs.map(luminance));
  return (nameRules = {
    theme, target: theme === "contrast" ? 7.1 : 4.6, colors: new Map(),
    plain: hardest([panel, over(rgba(css.getPropertyValue("--hover")), panel)].map((c) => c.slice(0, 3))),
    tinted: hardest(ROW_TINTS.map((v) => over(rgba(css.getPropertyValue(v)), panel))),
  });
}

/**
 * The color itself if it reads well enough on this theme's rows (4.5:1, High contrast 7:1), else mixed with
 * just enough white (black on the light theme). `tinted`: for rows with a colored background, which need more.
 */
function readableColor(hex, tinted = false) {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return hex;
  const rules = rulesForNames(), key = hex + tinted;
  let out = rules.colors.get(key);
  if (out) return out;
  const back = tinted ? rules.tinted : rules.plain, end = rules.theme === "light" ? [0, 0, 0] : [255, 255, 255], from = rgba(hex);
  let part = 0;
  while (part < 1 && contrast(luminance(mix(from, end, part)), back) < rules.target) part += 0.02;
  out = part ? "#" + mix(from, end, Math.min(1, part)).map((v) => v.toString(16).padStart(2, "0")).join("") : hex;
  if (rules.colors.size > 5000) rules.colors.clear();
  rules.colors.set(key, out);
  return out;
}

function actionButton(label, onClick, danger) {
  const b = el("button", danger ? "danger" : null, label);
  b.type = "button";
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    const li = b.closest(".msg");
    li?.classList.remove("selected");
    if (li && active && active.row === li && li.contains(document.activeElement)) li.focus({ preventScroll: true }); // (the button is about to disappear)
    onClick();
  });
  return b;
}

/** Remembers who has been talking and when, for @-name suggestions (most recent first). */
function noteChatter(tab, ev) {
  const login = ev.chatter_user_login, ts = ev.ts || Date.now();
  if (!login) return;
  const known = tab.chatters.get(login);
  if (known && known.ts > ts) return; // history arrives out of order
  tab.chatters.delete(login);
  tab.chatters.set(login, { name: ev.chatter_user_name, ts });
  if (tab.chatters.size > 1100) tab.chatters = new Map([...tab.chatters].sort((a, b) => b[1].ts - a[1].ts).slice(0, 1000).reverse());
}

/** Hides someone's words quoted outside their own message (a reply's quote, a resub message) if they'd be hidden there. Never yours. */
function markHidden(node, ev, channel) {
  node.dataset.user = ev.chatter_user_id || "";
  if (me && ev.chatter_user_id === me.userId) return false;
  if (isMuted(ev, channel)) node.dataset.muted = "1"; // (noted for ignored people too, so unignoring them doesn't reveal it)
  if (node.dataset.muted || isHidden(ev.chatter_user_id)) node.classList.add("ignored");
  return node.classList.contains("ignored");
}

// Messages that already alerted you, or that you were looking at: in a shared chat the same one arrives in every
// channel taking part, under different ids but with the original's id as source_message_id.
const alertedIds = new Set();
function alertOnce(tab, ev, id) {
  if (alertedIds.has(id)) return;
  const readingSource = !document.hidden && active && active.broadcaster && active.broadcaster.id === ev.source_broadcaster_user_id;
  // (Not remembered if this channel's alerts are off, so its copy in another channel can still alert you.)
  if (!readingSource && !alertFor(tab, ev)) return;
  alertedIds.add(id);
  if (alertedIds.size > 500) alertedIds.delete(alertedIds.values().next().value);
}

function renderMessage(tab, ev, opts = {}) {
  // Your own badges say whether Twitch's duplicate-message rule applies to you here (VIPs, moderators and the broadcaster can repeat themselves).
  if (me && ev.chatter_user_id === me.userId && !opts.historical) tab.exemptDup = (ev.badges || []).some((b) => ["broadcaster", "moderator", "vip"].includes(b.set_id));
  if (ev.message_id) {
    if (tab.seen.has(ev.message_id)) return;
    tab.seen.add(ev.message_id);
    if (tab.seen.size > 2000) tab.seen.delete(tab.seen.values().next().value);
  }
  if (ev.ts && ev.ts > tab.lastTs) tab.lastTs = ev.ts;
  const li = el("li", "msg" + (opts.historical ? " historical" : ""));
  li.dataset.id = ev.message_id;
  li.dataset.user = ev.chatter_user_id;
  li.dataset.login = ev.chatter_user_login || "";
  if (isMuted(ev, tab.login)) li.dataset.muted = "1"; // (noted for ignored people too, so unignoring them doesn't reveal it)
  if (li.dataset.muted || isHidden(ev.chatter_user_id)) li.classList.add("ignored");
  noteChatter(tab, ev);

  if (ev.reply) {
    const r = ev.reply, ctx = el("div", "reply-ctx", "↪ Replying to @" + r.parent_user_name);
    const quote = el("span", "quote", ": " + r.parent_message_body);
    markHidden(quote, { chatter_user_id: r.parent_user_id, chatter_user_login: r.parent_user_login, message: { text: r.parent_message_body } }, tab.login);
    ctx.appendChild(quote);
    li.appendChild(ctx);
  }
  li.appendChild(el("span", "time", timeLabel(ev.ts)));
  for (const b of ev.badges || []) {
    const info = tab.badges[b.set_id + "/" + b.id];
    if (!info) continue;
    const img = el("img", "badge");
    img.src = info.url;
    img.alt = img.title = info.title;
    li.appendChild(img);
  }
  // Shared chat: a message from another channel taking part says where it came from.
  if (ev.source_broadcaster_user_id && ev.source_broadcaster_user_id !== ev.broadcaster_user_id) {
    const from = el("span", "shared-pill", ev.source_broadcaster_user_name || "shared chat");
    from.title = "Sent in " + (ev.source_broadcaster_user_name || "another channel") + "'s chat (shared chat)";
    li.appendChild(from);
  }
  const nm = nameNode(ev);
  const card = () => openUserCard(tab, { id: ev.chatter_user_id, login: ev.chatter_user_login, name: ev.chatter_user_name, color: nm.dataset.color, badges: ev.badges || [] });
  nm.addEventListener("click", (e) => { e.stopPropagation(); card(); });
  li.appendChild(nm);
  const tag = userTag(ev.chatter_user_id);
  if (tag) li.appendChild(tag);
  const mine = me && ev.chatter_user_id === me.userId;
  li.appendChild(document.createTextNode(": "));
  const body = el("span", "body");
  renderFragments(tab, body, ev.message.fragments, !!ev.reply, !!ev.bits, ev.message_type === "power_ups_gigantified_emote");
  li.appendChild(body);

  const mentioned = me && (ev.message.fragments || []).some((f) => (f.type === "mention" && f.mention && f.mention.user_id === me.userId) || f.mentionsMe);
  if (mentioned) li.classList.add("mentioned");
  const highlighted = !mentioned && !mine && matchesHighlight(ev);
  if (highlighted) li.classList.add("highlighted");
  const originalId = ev.source_message_id || ev.message_id; // the same for every copy in a shared chat
  if ((mentioned || highlighted) && !mine && !opts.historical && !li.classList.contains("ignored")) {
    if (!opts.merge) alertOnce(tab, ev, originalId);
    window.toolsMention?.(tab, ev, mentioned ? "mention" : "highlight"); // (also those missed while disconnected)
  }
  if (mine && !opts.historical && !opts.merge) maybeBumpColor(originalId);

  const actions = el("div", "actions");
  actions.appendChild(actionButton("Reply", () => setReply({ id: ev.message_id, user: ev.chatter_user_name, text: ev.message.text })));
  actions.appendChild(actionButton("User", card));
  actions.appendChild(actionButton("Save", () => window.toolsBookmark?.(tab, ev)));
  actions.appendChild(actionButton("Translate", () => window.toolsTranslate?.(tab, ev, li)));
  const target = !mine && tab.broadcaster && ev.chatter_user_id !== tab.broadcaster.id;
  if (tab.isMod && target) {
    actions.appendChild(actionButton("Delete", () => modAction(tab, { action: "delete", message_id: ev.message_id })));
    const quickTimeout = actionButton("Timeout", () => modAction(tab, { action: "timeout", user_id: ev.chatter_user_id, login: ev.chatter_user_login, duration: modPresets().messageTimeout }));
    const sayLength = () => { quickTimeout.title = "Time out for " + fmtTimeoutLength(modPresets().messageTimeout); }; // (the setting can change after the message is drawn)
    sayLength();
    quickTimeout.addEventListener("pointerenter", sayLength);
    actions.appendChild(quickTimeout);
    actions.appendChild(actionButton("Ban", () => {
      if (confirm("Ban " + ev.chatter_user_name + " from #" + tab.broadcaster.name + "?")) {
        modAction(tab, { action: "ban", user_id: ev.chatter_user_id, login: ev.chatter_user_login });
      }
    }, true));
  }
  li.appendChild(actions);
  if (!li.classList.contains("ignored")) { attachClipCards(tab, li, body); window.toolsLinkPreviews?.(tab, li, body); }
  if (ev.first || ev.message_type === "user_intro" || firstMsgIds.has(ev.message_id)) addFlag(li, "first", "First-time chatter");
  const points = pointsLabel(ev);
  if (points) addFlag(li, "points", points);
  const sus = tab.suspicious && tab.suspicious.get(ev.message_id);
  if (sus) {
    addFlag(li, "suspicious", sus);
    tab.list.querySelector('.withheld[data-id="' + CSS.escape(ev.message_id) + '"]')?.remove(); // (shown to moderators only until now)
  }

  if (opts.merge) {
    insertByTime(tab, li, ev.ts);
    if (!opts.historical && !mine && tab !== active && !li.classList.contains("ignored")) { tab.unread++; updateTabEl(tab); }
  } else {
    if (ev.ts) li.dataset.ts = String(ev.ts);
    append(tab, li, !li.classList.contains("ignored") && !mine);
  }
  if (mentioned && tab !== active && !opts.historical && !li.classList.contains("ignored")) { tab.mentioned = true; updateTabEl(tab); }
  if (!opts.historical && !opts.merge && !li.classList.contains("ignored")) window.toolsMirror?.(tab, li, ev);
  return li;
}

/**
 * Channel points redemptions that show up in chat. They're the only ones a viewer can see:
 * the redemption events themselves need the broadcaster's own permission. So this covers
 * "Highlight My Message", "Send a Message in Sub-Only Mode" and rewards that ask for text,
 * without the reward's name or cost.
 */
function pointsLabel(ev) {
  if (ev.message_type === "channel_points_highlighted") return "Highlighted message · channel points";
  if (ev.message_type === "channel_points_sub_only") return "Sub-only mode message · channel points";
  if (ev.channel_points_custom_reward_id) return "Redeemed a channel points reward";
  return null;
}

function renderNotification(tab, ev) {
  const li = el("li", "notice");
  li.dataset.user = ev.chatter_user_id || "";
  li.dataset.login = ev.chatter_user_login || "";
  if (!ev.system_message) li.classList.add("bare"); // (an announcement: with its text hidden there is nothing left to show)
  li.appendChild(el("div", "sysmsg", ev.system_message || ev.notice_type));
  let hidden = false;
  if (ev.message && ev.message.text) {
    // The person's own words, hidden and moderated like a message; the rest of the notice is Twitch's.
    const body = el("div", "user-text");
    body.dataset.id = ev.message_id || "";
    hidden = markHidden(body, ev, tab.login);
    body.appendChild(nameNode(ev));
    body.appendChild(document.createTextNode(": "));
    renderFragments(tab, body, ev.message.fragments, false);
    li.appendChild(body);
  }
  append(tab, li, !hidden);
}

/** Messages, and the messages inside notices, narrowed by a [data-…] value. */
const userTexts = (list, attr, value) => list.querySelectorAll([".msg", ".user-text"].map((c) => c + (attr ? "[" + attr + '="' + CSS.escape(value) + '"]' : "")).join());

function handleEvent(type, ev, ts) {
  if (type === "user.whisper.message") return window.toolsHandleEvent?.(type, ev, null, ts);
  if (type === "channel.raid") return handleRaid(tabForBroadcaster(ev.from_broadcaster_user_id), ev);
  const tab = tabForBroadcaster(ev.broadcaster_user_id);
  if (!tab) return;
  if (ts) ev.ts = ts;
  const list = tab.list;
  switch (type) {
    case "channel.chat.message": return renderMessage(tab, ev);
    case "channel.chat_settings.update":
      tab.settings = {
        slow_mode: ev.slow_mode, slow_mode_wait_time: ev.slow_mode_wait_time_seconds,
        follower_mode: ev.follower_mode, follower_mode_duration: ev.follower_mode_duration_minutes,
        subscriber_mode: ev.subscriber_mode, emote_mode: ev.emote_mode, unique_chat_mode: ev.unique_chat_mode,
      };
      if (tab === active) { renderInfo(); window.toolsModesChanged?.(tab); }
      return;
    case "automod.message.hold": return renderHeld(tab, ev);
    case "automod.message.update": return resolveHeld(tab, ev);
    case "channel.chat.notification": return renderNotification(tab, ev);
    case "channel.suspicious_user.message":
    case "channel.moderate":
    case "channel.unban_request.create":
    case "channel.unban_request.resolve": return window.toolsHandleEvent?.(type, ev, tab, ts);
    case "channel.chat.message_delete": {
      userTexts(list, "data-id", ev.message_id).forEach((n) => addFlag(n, "deleted", "Deleted by a moderator"));
      window.toolsFlag?.(tab, '.msg[data-id="' + CSS.escape(ev.message_id) + '"]', "Deleted by a moderator");
      return;
    }
    case "channel.chat.clear_user_messages":
      userTexts(list, "data-user", ev.target_user_id).forEach((n) => addFlag(n, "deleted", "Removed: user timed out or banned"));
      window.toolsFlag?.(tab, '.msg[data-user="' + CSS.escape(ev.target_user_id) + '"]', "Removed: user timed out or banned");
      return sysLine(tab, ev.target_user_name + " was timed out or banned.");
    case "channel.chat.clear":
      userTexts(list).forEach((n) => addFlag(n, "deleted", "Removed: chat cleared"));
      window.toolsFlag?.(tab, ".msg", "Removed: chat cleared");
      return sysLine(tab, "Chat was cleared by a moderator.");
  }
}

// ---------- emote tooltip: tap an emote for its name and where it comes from ----------

let emoteTip = null; // { node, img, back: the message to return to, if the keyboard opened it }

function hideEmoteTip() {
  if (!emoteTip) return;
  const { node, back } = emoteTip, had = node.contains(document.activeElement);
  emoteTip = null;
  node.remove();
  if (had && back && back.isConnected) back.focus({ preventScroll: true });
}

/** `row`: opened from that message's Emotes button, so the tip takes the focus and can go on to its next emote. */
function showEmoteTip(img, row) {
  if (emoteTip && emoteTip.img === img) { hideEmoteTip(); return; } // tap again to close
  hideEmoteTip();
  const name = img.dataset.emote, source = img.dataset.source, detail = img.dataset.detail;
  const tip = el("div", "emote-tip");
  tip.setAttribute("role", "dialog");
  tip.setAttribute("aria-label", "Emote " + name + ", " + source + (detail ? ", " + detail : ""));
  tip.tabIndex = -1;
  const pic = document.createElement("img");
  pic.src = img.src;
  pic.alt = "";
  const text = el("div", "et-text");
  text.append(el("div", "et-name", name), el("div", "et-src", source + (detail ? " · " + detail : "")));
  tip.append(pic, text);
  const usable = active && source !== "Cheer" && emoteInChannel(active, name);
  if (usable) {
    const add = btn("Add to message", () => { hideEmoteTip(); insertEmote(name); }, "small");
    tip.appendChild(add);
    tip.appendChild(btn(isFavorite(name) ? "★ Unfavorite" : "☆ Favorite", () => { toggleFavorite(name, img.src); hideEmoteTip(); }, "small"));
  }
  const others = row ? rowEmotes(row) : [];
  if (others.length > 1) tip.appendChild(btn("Next emote", () => showEmoteTip(others[(others.findIndex((x) => x.dataset.emote === name) + 1) % others.length], row), "small"));
  document.body.appendChild(tip);
  emoteTip = { node: tip, img, back: row || null };
  placeEmoteTip();
  if (!row || !emoteTip) return;
  tip.focus({ preventScroll: true });
  tip.addEventListener("focusout", (e) => { if (e.relatedTarget && !tip.contains(e.relatedTarget) && emoteTip && emoteTip.node === tip) hideEmoteTip(); });
}

/** A message's emotes, each once. */
function rowEmotes(li) {
  const seen = new Set();
  return [...li.querySelectorAll(".body .emote-wrap img[data-emote]")].filter((n) => !seen.has(n.dataset.emote) && seen.add(n.dataset.emote));
}

/** Below the emote if it fits, else above; kept inside the screen. Goes away if the emote scrolled out of view. */
function placeEmoteTip() {
  if (!emoteTip) return;
  const { node, img } = emoteTip;
  const r = img.getBoundingClientRect(), list = img.closest(".messages");
  const box = list ? list.getBoundingClientRect() : { top: 0, bottom: innerHeight };
  if (!img.isConnected || r.bottom < box.top || r.top > box.bottom) { hideEmoteTip(); return; }
  const t = node.getBoundingClientRect();
  const top = r.bottom + 8 + t.height <= innerHeight - 8 ? r.bottom + 8 : Math.max(8, r.top - 8 - t.height);
  const left = Math.min(Math.max(8, r.left + r.width / 2 - t.width / 2), innerWidth - t.width - 8);
  node.style.top = top + "px";
  node.style.left = left + "px";
}

document.addEventListener("pointerdown", (e) => { if (emoteTip && !emoteTip.node.contains(e.target) && e.target !== emoteTip.img) hideEmoteTip(); }, true);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideEmoteTip(); });
// Chat scrolls by itself as messages arrive: follow the emote rather than closing.
document.addEventListener("scroll", () => placeEmoteTip(), true);
window.addEventListener("resize", placeEmoteTip);

// Touch devices have no hover, so tapping a message toggles its action bar.
$("chat").addEventListener("click", (e) => {
  if (e.target.closest("a")) return; // links open in a new tab; don't also select the message
  const emote = e.target.closest(".msg .body .emote-wrap img[data-emote]");
  if (emote) { showEmoteTip(emote); return; } // an emote tap explains the emote instead of selecting the message
  const li = e.target.closest(".msg");
  const wasSelected = li && li.classList.contains("selected");
  document.querySelectorAll(".msg.selected").forEach((n) => n.classList.remove("selected"));
  if (li && !wasSelected && !e.target.closest(".actions")) li.classList.add("selected");
});

// ---------- chat by keyboard ----------

// The chat is one Tab stop. Tabbing into it lands on the newest message (or the one you were on); the arrow keys,
// Home and End move between messages, Enter opens the message's buttons and Escape goes back a step. `tab.row` is
// the line that has the stop; Tab goes on through its own links and buttons, while those in other lines are skipped.
// Notices and lines with something to press count as messages here; plain status lines are passed over.
const rowUsable = (n) => !n.matches(".ignored, .filtered, .bare:has(> .user-text.ignored)") && (n.matches(".msg, .notice, .automod") || !!n.querySelector("a[href], button"));
const inRow = (tab) => !!tab.row && tab.row.contains(document.activeElement);

function nextRow(n, dir) {
  do n = dir < 0 ? n.previousElementSibling : n.nextElementSibling; while (n && !rowUsable(n));
  return n;
}
/** The first (1) or last (-1) one. */
function edgeRow(tab, dir) {
  const n = dir > 0 ? tab.list.firstElementChild : tab.list.lastElementChild;
  return n && !rowUsable(n) ? nextRow(n, dir) : n;
}

/** What can be pressed in a line, apart from the buttons that show once a message is opened. */
const rowControls = (li) => [...li.querySelectorAll("a[href], button")].filter((n) => !n.closest(".actions"));

/** Whether Tab stops at them. */
function linkStops(li, on) {
  for (const a of rowControls(li)) if (on) a.removeAttribute("tabindex"); else a.tabIndex = -1;
}

/** For copies of messages shown elsewhere: ordinary content again. */
function withoutStops(node) {
  for (const n of [node, ...node.querySelectorAll("[tabindex]")]) n.removeAttribute("tabindex");
  node.removeAttribute("aria-describedby");
  return node;
}

/** Gives a message the chat's Tab stop (none: back to the list itself), and the focus if asked. */
function setRow(tab, li, focus) {
  const old = tab.row;
  tab.row = li || null;
  tab.list.tabIndex = li ? -1 : 0;
  if (li) { li.tabIndex = 0; linkStops(li, true); }
  if (focus) (li || tab.list).focus({ preventScroll: true });
  if (old && old !== li) { linkStops(old, false); old.removeAttribute("tabindex"); old.removeAttribute("aria-describedby"); }
}

function goToRow(tab, li) {
  setRow(tab, li, true);
  li.scrollIntoView({ block: "nearest" });
}

/** Messages were hidden: if the one with the stop is among them, a neighbour takes over. */
function settleRow(tab) {
  const li = tab.row;
  if (li && !rowUsable(li)) setRow(tab, nextRow(li, 1) || nextRow(li, -1), inRow(tab));
}

// True only while a press of Tab is moving the focus. A window that closes also hands the focus back to the chat if
// you had clicked in it, and that must not put you on a message: the chat would stop following.
let tabbing = false;
window.addEventListener("keydown", (e) => {
  if (e.key !== "Tab") return;
  tabbing = true;
  setTimeout(() => { tabbing = false; });
}, true);

/** `tab.rowFocus` is what has the focus in the chat, or had it when it went away (null: the focus left by itself). */
function watchRows(tab) {
  const list = tab.list;
  list.tabIndex = 0;
  list.addEventListener("focusin", (e) => { tab.rowFocus = e.target; });
  new MutationObserver((changes) => {
    for (const c of changes) for (const n of c.addedNodes) { // (cards and pictures arrive after their message)
      const li = n.nodeType === 1 && n.isConnected && n.closest(".messages > li");
      if (li && li !== tab.row) linkStops(li, false);
    }
    if (!tab.row) return;
    const lost = !!tab.rowFocus && !focusable(tab.rowFocus) && tab === active && !openDialogs.length && document.activeElement === document.body;
    if (tab.row.isConnected) { if (lost) tab.row.focus({ preventScroll: true }); return; }
    // Trimmed, or a button that takes its line away: the line that's now in its place takes over.
    const c = changes.find((x) => [...x.removedNodes].includes(tab.row));
    let next = c && c.nextSibling && c.nextSibling.isConnected ? c.nextSibling : c && !c.nextSibling ? null : list.firstElementChild;
    if (next && !rowUsable(next)) next = nextRow(next, 1);
    setRow(tab, next || edgeRow(tab, -1), lost);
  }).observe(list, { childList: true, subtree: true });
  list.addEventListener("focus", () => {
    if (tab.row || !tabbing) return; // (a click on the chat focuses it too)
    let li = edgeRow(tab, -1);
    if (!tab.follow) { // scrolled up: the last one in view, so what you're reading stays
      const bottom = list.getBoundingClientRect().bottom + 1;
      for (let n = li; n; n = nextRow(n, -1)) if (n.getBoundingClientRect().bottom <= bottom) { li = n; break; }
    }
    if (!li) return;
    li.setAttribute("aria-describedby", "chat-keys");
    goToRow(tab, li);
  });
  list.addEventListener("focusout", (e) => {
    const to = e.relatedTarget;
    if (!to) setTimeout(() => { // (what had it may be on its way out, which the observer above deals with first)
      const on = document.activeElement, left = on === document.body;
      if (list.contains(on) || (left && !focusable(tab.rowFocus))) return;
      tab.rowFocus = null;
      if (left && tab.follow && tab.row) setRow(tab, null); // a click on an empty part of the page
    });
    else if (!list.contains(to)) tab.rowFocus = null;
    if (!to || !tab.row) return;
    if (!tab.row.contains(to)) tab.row.classList.remove("selected");
    // Moved on while the chat was at its newest: start from the newest again next time.
    if (tab.follow && !list.contains(to) && !to.closest(".sheet-backdrop, .switcher-backdrop, .emote-tip, .tab-menu")) setRow(tab, null);
  });
  // Pointing takes over from the keyboard, or the row left behind would keep the chat from following.
  list.addEventListener("pointerdown", () => { if (tab.row) setRow(tab, null); });
}

function openRow(li) {
  const actions = li.querySelector(".actions");
  if (!actions) { // a notice: its own buttons; a restricted person's line only leads to their card
    const first = rowControls(li).find((n) => !n.disabled);
    if (first && !li.matches(".msg")) first.focus({ preventScroll: true }); else li.querySelector(".name")?.click();
    return;
  }
  document.querySelectorAll(".msg.selected").forEach((n) => n.classList.remove("selected"));
  if (rowEmotes(li).length && !actions.querySelector(".emotes")) {
    const b = actionButton("Emotes", () => { const list = rowEmotes(li); if (list.length) showEmoteTip(list[0], li); });
    b.classList.add("emotes");
    actions.insertBefore(b, actions.children[2]);
  }
  li.classList.add("selected");
  actions.querySelector("button").focus({ preventScroll: true });
  li.scrollIntoView({ block: "nearest" });
}

$("chat").addEventListener("keydown", (e) => {
  const tab = active, li = tab && tab.row;
  if (!li || !li.contains(e.target) || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || (e.shiftKey && e.key !== "Tab")) return;
  const onRow = e.target === li, bar = e.target.closest(".actions");
  if (e.key === "Escape") {
    if (emoteTip) return; // (closes first)
    if (!onRow) { li.focus({ preventScroll: true }); li.classList.remove("selected"); }
    else if ($("message").isContentEditable && $("message").getClientRects().length) composer.focus();
    else return;
  } else if ((e.key === "Enter" || e.key === " ") && onRow) openRow(li);
  else if (!onRow && ["ArrowLeft", "ArrowRight"].includes(e.key)) {
    const all = bar ? [...bar.children] : rowControls(li), n = all.length;
    all[(all.indexOf(e.target) + (e.key === "ArrowRight" ? 1 : -1) + n) % n].focus();
  } else if (["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
    const to = e.key === "Home" ? edgeRow(tab, 1) : e.key === "End" ? edgeRow(tab, -1) : nextRow(li, e.key === "ArrowUp" ? -1 : 1);
    if (to) goToRow(tab, to);
    if (to ? to === edgeRow(tab, -1) : e.key === "ArrowDown") { scrollToBottom(tab); show("more", false); }
    if (!to && e.key === "ArrowUp") return; // (nothing above yet: scroll on, which loads more history)
  } else return;
  e.preventDefault();
  e.stopPropagation(); // one key press, one step: Escape would also leave focus mode
});

// ---------- raids ----------

const RAID_FOLLOW_SECONDS = 5;
let raidTickMs = TEST_TIMING.raidTick || 1000;
let raidTimer = null;
let raidCleanup = null; // clears the running countdown's note and Stay button

/** The channel in a tab raided out. Follow it (like Twitch does) if it's the one being watched. */
function handleRaid(tab, ev) {
  if (!tab) return;
  const target = ev.to_broadcaster_user_login;
  const li = el("li", "notice raid");
  li.appendChild(el("div", "sysmsg", ev.from_broadcaster_user_name + " raided " + ev.to_broadcaster_user_name +
    " with " + Number(ev.viewers || 0).toLocaleString() + " viewer" + (ev.viewers === 1 ? "" : "s") + "."));
  const row = el("div", "raid-actions");
  row.appendChild(btn("Go to #" + target, () => { cancelRaidFollow(); openTab(target); }, "small"));
  li.appendChild(row);

  const follow = tab === active && settings.followRaids;
  // Build the countdown before inserting the notice so chat scrolls to show all of it.
  const note = el("span", "raid-note");
  const stay = btn("Stay here", () => { cancelRaidFollow(); note.textContent = "Staying."; stay.remove(); }, "small ghost");
  if (follow) row.append(note, stay);
  append(tab, li, true);

  if (tab !== active) { tab.mentioned = true; updateTabEl(tab); return; }
  if (!follow) return;

  // Countdown, cancellable; switching tabs yourself also cancels.
  cancelRaidFollow();
  raidCleanup = () => { note.textContent = ""; stay.remove(); };
  let left = RAID_FOLLOW_SECONDS;
  const tick = () => {
    if (active !== tab) { cancelRaidFollow(); return; }
    if (left <= 0) {
      cancelRaidFollow();
      // You didn't ask to switch, so what you're in the middle of must not move to (or be sent in) the other channel.
      const busy = composer.getText().trim() ? "you have an unsent message." : replyTo ? "you're writing a reply." : repeater ? "your message is still being repeated." : "";
      if (busy) { note.textContent = "Not following: " + busy; return; }
      note.textContent = openTab(target) ? "Followed the raid."
        : tabs.size >= MAX_TABS ? "Couldn't follow: " + MAX_TABS + " tabs are open. Close one, then use the button." : "Couldn't follow the raid.";
      return;
    }
    note.textContent = "Following in " + left + "s…";
    left--;
    raidTimer = setTimeout(tick, raidTickMs);
  };
  tick();
}

function cancelRaidFollow() {
  clearTimeout(raidTimer);
  raidTimer = null;
  const done = raidCleanup;
  raidCleanup = null;
  if (done) done();
}

// ---------- moderation ----------

async function modAction(tab, req) {
  if (!tab.broadcaster) return;
  const r = await api("/api/chat/mod", { ...req, broadcaster_id: tab.broadcaster.id });
  sysLine(tab, r.ok ? r.message : "Mod action failed: " + r.error, r.ok ? "ok" : "err");
}

/** Seconds in "600", "10m", "90min", "2weeks", or a mix like "1h30m"; null if it isn't a length. */
function parseDuration(s) {
  s = (s || "").toLowerCase();
  if (/^\d+$/.test(s)) return Number(s);
  if (!/^(\d+(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?))+$/.test(s)) return null;
  let total = 0;
  for (const [, n, unit] of s.matchAll(/(\d+)([a-z])/g)) total += Number(n) * { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }[unit];
  return total;
}

/** Returns true if the text was a command we handled (and should not be sent as chat). */
function runCommand(tab, text) {
  if (!text.startsWith("/")) return false;
  const [cmd, ...args] = text.slice(1).split(/\s+/);
  const user = args[0] ? args[0].replace(/^@/, "") : "";
  const needUser = (usage) => { if (!user) { sysLine(tab, "Usage: " + usage, "err"); return false; } return true; };
  switch (cmd.toLowerCase()) {
    case "ban":
      if (needUser("/ban <user> [reason]")) modAction(tab, { action: "ban", login: user, reason: args.slice(1).join(" ") });
      return true;
    case "unban":
    case "untimeout":
      if (needUser("/" + cmd + " <user>")) modAction(tab, { action: "unban", login: user });
      return true;
    case "timeout": {
      if (!needUser("/timeout <user> [duration e.g. 600, 10m, 1h] [reason]")) return true;
      let duration = 600, rest = args.slice(1);
      if (/^\d/.test(rest[0] || "")) {
        // Something that looks like a length but isn't one must not quietly become 10 minutes.
        const d = parseDuration(rest[0]);
        if (!d || d > MAX_TIMEOUT) {
          sysLine(tab, "Nobody was timed out: “" + rest[0] + "” isn't a length between 1 second and 2 weeks. Use one like 600, 10m or 1h30m, " +
            "and put it before a reason that starts with a number: /timeout <user> [length] [reason]", "err");
          return true;
        }
        duration = d;
        rest = rest.slice(1);
      }
      modAction(tab, { action: "timeout", login: user, duration, reason: rest.join(" ") });
      return true;
    }
    case "clear":
      if (confirm("Clear all of #" + tab.broadcaster.name + "'s chat?")) modAction(tab, { action: "clear" });
      return true;
    case "user":
    case "whois":
      if (needUser("/user <name>")) window.toolsLookupUser?.(tab, user);
      return true;
    case "help":
      sysLine(tab, "Commands: /user <name> · /ban <user> [reason] · /unban <user> · /timeout <user> [10m] [reason] · /untimeout <user> · /clear");
      return true;
    default:
      sysLine(tab, "Unknown command /" + cmd + ". Try /help.", "err");
      return true;
  }
}

// ---------- emote sources (shared by picker + autocomplete) ----------

const TWITCH_GROUPS = ["This channel", "Other channels", "Twitch global", "Other"];

function twitchEmoteUrl(e) {
  return "https://static-cdn.jtvnw.net/emoticons/v2/" + e.id + "/" + (e.animated && animateEmotes() ? "animated" : "static") + "/dark/2.0";
}

function allEmotes(tab) {
  const out = [];
  const seen = new Set();
  const push = (name, url, source) => { if (!seen.has(name)) { seen.add(name); out.push({ name, url, source }); } };
  if (tab && tab.twitchEmotes && tab.twitchEmotes.ok) {
    for (const g of TWITCH_GROUPS) for (const e of tab.twitchEmotes.emotes) if (e.group === g) push(e.name, twitchEmoteUrl(e), "Twitch");
  }
  if (tab) for (const [name, e] of tab.ext) push(name, emotePicture(e.url, e.still), e.source);
  for (const [name, e] of extGlobal) push(name, emotePicture(e.url, e.still), e.source);
  return out;
}

// ---------- emote picker ----------

/** An emote usable in this tab by that name ({ name, url }), Twitch first, else null. */
function emoteInChannel(tab, name) {
  if (!tab) return null;
  const te = tab.twitchEmotes;
  if (te && te.ok) {
    // Looked up for every word you type, so index the list by name once.
    te.byName = te.byName || new Map(te.emotes.map((x) => [x.name, x]));
    const e = te.byName.get(name);
    if (e) return { name, url: twitchEmoteUrl(e) };
  }
  const ext = findExt(tab, name);
  return ext ? { name, url: emotePicture(ext.url, ext.still) } : null;
}

/**
 * Recent emotes that work here, drawn with this channel's image. Third-party emotes
 * (7TV/BTTV/FFZ) belong to channels, and some Twitch ones (follower emotes) do too. If
 * your Twitch emote list didn't load, Twitch recents stay, since there's no way to check.
 */
function recentHere(tab) {
  const twitchKnown = !!(tab && tab.twitchEmotes && tab.twitchEmotes.ok);
  return recentEmotes()
    .map((e) => emoteInChannel(tab, e.name) || (!twitchKnown && /static-cdn\.jtvnw\.net/.test(e.url) ? e : null))
    .filter(Boolean);
}

/** Favorite emotes that this channel can use. */
function favHere(tab) {
  const twitchKnown = !!(tab && tab.twitchEmotes && tab.twitchEmotes.ok);
  return (settings.favEmotes || [])
    .map((e) => emoteInChannel(tab, e.name) || (!twitchKnown && /static-cdn\.jtvnw\.net/.test(e.url) ? e : null))
    .filter(Boolean);
}

const isFavorite = (name) => (settings.favEmotes || []).some((e) => e.name === name);

const MAX_FAVORITES = 60;

/** Adds or removes a favorite; returns whether it is one now. */
function toggleFavorite(name, url) {
  const list = settings.favEmotes || [];
  if (isFavorite(name)) settings.favEmotes = list.filter((e) => e.name !== name);
  else if (list.length >= MAX_FAVORITES) {
    if (active) sysLine(active, "You have " + MAX_FAVORITES + " favorite emotes, the most Yappa keeps. Remove one first.", "err");
    return false;
  } else settings.favEmotes = [...list, { name, url }];
  saveSettings();
  if (!$("picker").hidden) renderPicker();
  return isFavorite(name);
}

function recentEmotes() {
  return cleanEmotes(savedJson("recentEmotes"));
}

function rememberEmote(name, url) {
  const list = [{ name, url }, ...recentEmotes().filter((e) => e.name !== name)].slice(0, 24);
  safeSet("recentEmotes", JSON.stringify(list));
}

function openPicker() {
  closeSuggest();
  show("picker", true);
  if (!coarse) $("emote-search").focus();
  renderPicker();
  // Retry a failed Twitch emote load when the picker is reopened.
  if (active && active.broadcaster && active.twitchEmotes && !active.twitchEmotes.ok && !active.twitchEmotes.needsScope) {
    active.twitchEmotes = null;
    renderPicker();
  }
  ensureTwitchEmotes(active);
}

function closePicker() {
  show("picker", false);
  $("emote-search").value = "";
}

function renderPicker() {
  const tab = active;
  const q = $("emote-search").value.trim().toLowerCase();
  const match = (name) => !q || name.toLowerCase().includes(q);
  const sections = [];
  const add = (title, items) => {
    items = items.filter((e) => match(e.name));
    if (items.length) sections.push([title, items]);
  };
  const ext = (m, src) => [...m].filter(([, e]) => e.source === src).map(([name, e]) => ({ name, url: emotePicture(e.url, e.still) }));
  const tw = (group) => tab && tab.twitchEmotes && tab.twitchEmotes.ok
    ? tab.twitchEmotes.emotes.filter((e) => e.group === group).map((e) => ({ name: e.name, url: twitchEmoteUrl(e) }))
    : [];

  add("★ Favorites", favHere(tab));
  if (!q) add("Recent", recentHere(tab));
  add("Twitch · this channel", tw("This channel"));
  if (tab) for (const src of EXT_SOURCES) add(src + " · this channel", ext(tab.ext, src));
  // One section per channel the emotes come from (alphabetical); any whose owner couldn't be named share one.
  const others = tab && tab.twitchEmotes && tab.twitchEmotes.ok ? tab.twitchEmotes.emotes.filter((e) => e.group === "Other channels") : [];
  const byOwner = new Map();
  for (const e of others) {
    const k = e.owner || "";
    if (!byOwner.has(k)) byOwner.set(k, []);
    byOwner.get(k).push({ name: e.name, url: twitchEmoteUrl(e) });
  }
  for (const k of [...byOwner.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b, undefined, { sensitivity: "base" })))) {
    add(k ? "Twitch · " + k : "Twitch · other channels", byOwner.get(k));
  }
  add("Twitch · global", tw("Twitch global"));
  for (const src of EXT_SOURCES) add(src + " · global", ext(extGlobal, src));
  add("Twitch · other", tw("Other"));

  let note = null;
  const te = tab && tab.twitchEmotes;
  if (tab && tab.broadcaster && !te) note = "Loading your Twitch emotes…";
  else if (te && te.needsScope) {
    const a = el("a", null, "Reconnect Twitch");
    a.href = "/auth/login";
    note = [a, " to include your Twitch emotes."];
  } else if (te && !te.ok) note = "Couldn't load Twitch emotes: " + (te.error || "unknown error");
  $("picker-note").replaceChildren(...[].concat(note || []));
  show("picker-note", !!note);

  const list = $("picker-list");
  list.replaceChildren();
  if (!sections.length) {
    list.appendChild(el("div", "empty", q ? "No emotes match “" + q + "”." : "No emotes yet."));
    return;
  }
  for (const [title, items] of sections) {
    list.appendChild(el("h3", null, title + " (" + items.length + ")"));
    const grid = el("div", "grid");
    for (const e of items) {
      const b = el("button");
      b.type = "button";
      b.title = e.name;
      b.dataset.name = e.name;
      b.dataset.url = e.url;
      const img = document.createElement("img");
      img.src = e.url;
      img.alt = e.name;
      img.loading = "lazy";
      b.appendChild(img);
      grid.appendChild(b);
    }
    list.appendChild(grid);
  }
  if (!q && !(settings.favEmotes || []).length) list.appendChild(el("div", "hint fav-hint", "Tip: long-press (or right-click) an emote to favorite it."));
}

function insertEmote(name) {
  const v = composer.getText();
  const sel = composer.selection(); // (selected text is replaced)
  const before = v.slice(0, sel.start), after = v.slice(sel.end);
  const text = (before && !/\s$/.test(before) ? " " : "") + name + (/^\s/.test(after) ? "" : " ");
  if (!composer.fits(before + text + after)) return;
  const pos = before.length + text.length;
  composer.setText(before + text + after, pos);
  if (!coarse) composer.focus();
}

$("emote-btn").addEventListener("click", () => ($("picker").hidden ? openPicker() : closePicker()));

// Rebuilding the grid (thousands of buttons) on every keystroke is slow on phones.
let pickerTimer = null;
$("emote-search").addEventListener("input", () => {
  clearTimeout(pickerTimer);
  pickerTimer = setTimeout(() => { renderPicker(); if ($("picker-list").querySelector(".empty")) announce($("picker-list").textContent); }, 120);
});
$("picker").addEventListener("keydown", (e) => { if (e.key === "Escape") { closePicker(); (coarse ? $("emote-btn") : composer).focus(); } }); // (on a phone the message box would open the keyboard)
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("picker").hidden) closePicker(); }); // with the focus elsewhere, such as on its button
$("emote-search").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    clearTimeout(pickerTimer);
    renderPicker(); // so Enter picks from what was just typed
    const first = $("picker-list").querySelector(".grid button");
    if (first) first.click();
  }
});
// Long-press (touch) or right-click an emote to favorite it. Android turns a long press into
// "contextmenu", iOS doesn't, so touches are timed here too; whichever comes first counts.
const FAV_HOLD_MS = TEST_TIMING.favHoldMs || 500;
let favTimer = null, favFrom = null;
let favDone = false; // this press already changed a favorite: ignore the click (or contextmenu) that ends it
$("picker-list").addEventListener("pointerdown", (e) => {
  clearTimeout(favTimer);
  favDone = false;
  const b = e.target.closest(".grid button");
  if (!b || e.pointerType === "mouse") return;
  favFrom = { x: e.clientX, y: e.clientY };
  favTimer = setTimeout(() => { favDone = true; toggleFavorite(b.dataset.name, b.dataset.url); }, FAV_HOLD_MS);
});
$("picker-list").addEventListener("pointermove", (e) => {
  if (favFrom && Math.hypot(e.clientX - favFrom.x, e.clientY - favFrom.y) > 10) clearTimeout(favTimer);
});
$("picker-list").addEventListener("scroll", () => clearTimeout(favTimer));
for (const ev of ["pointerup", "pointercancel"]) document.addEventListener(ev, () => {
  clearTimeout(favTimer);
  if (favDone) favTimer = setTimeout(() => { favDone = false; }, 400); // (no click may come: the grid was redrawn)
}, true);
$("picker-list").addEventListener("contextmenu", (e) => {
  const b = e.target.closest(".grid button");
  if (!b) return;
  e.preventDefault();
  clearTimeout(favTimer);
  if (favDone) return;
  favDone = e.pointerType === "touch" || e.pointerType === "pen";
  toggleFavorite(b.dataset.name, b.dataset.url);
});

$("picker-list").addEventListener("click", (e) => {
  if (favDone) { favDone = false; return; }
  const b = e.target.closest(".grid button");
  if (!b) return;
  insertEmote(b.dataset.name);
  rememberEmote(b.dataset.name, b.dataset.url);
});

// ---------- Bits and channel points: hand off to Twitch ----------

// Twitch's API can't cheer or redeem channel points, and its chat embed doesn't offer them
// either, so this opens Twitch itself (signed in as you): the pop-out chat in a small window
// on desktop, the Twitch app on phones (falling back to the website if the app doesn't open).
const launchers = {
  // Opens blank first so the new page can't reach back to us through window.opener.
  window(url, name, features) {
    const w = window.open("", name, features);
    if (!w) return null;
    try { w.opener = null; } catch {}
    w.location.href = url;
    return w;
  },
  app(url) { location.href = url; },
};
let appFallbackMs = 2000;

function twitchLinks(login) {
  return {
    web: "https://www.twitch.tv/" + login,
    popout: "https://www.twitch.tv/popout/" + login + "/chat?popout=",
    app: "twitch://stream/" + login,
  };
}

function openOnTwitch(tab, touch = coarse) {
  const links = twitchLinks(tab.login);
  if (!touch) {
    // A small pop-out window; if the browser blocks it, a normal tab.
    if (!launchers.window(links.popout, "twitch-popout", "popup,width=420,height=720")) launchers.window(links.web, "_blank");
    return;
  }
  // Try the app. If this page is still in front shortly after (the app isn't installed, or
  // the browser didn't hand over), open the website instead.
  let left = false;
  const gone = () => { left = true; };
  const events = ["pagehide", "blur", "visibilitychange"];
  for (const ev of events) window.addEventListener(ev, gone, { once: true });
  launchers.app(links.app);
  setTimeout(() => {
    for (const ev of events) window.removeEventListener(ev, gone);
    if (left || document.hidden) return;
    if (!launchers.window(links.web, "_blank") && active) {
      // Blocked (not a direct tap any more): leave a link to tap.
      const li = el("li", "sys");
      const a = el("a", "link", links.web.replace("https://", ""));
      a.href = links.web;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      li.append("Couldn't open the Twitch app: ", a);
      append(active, li, false);
    }
  }, appFallbackMs);
}

$("twitch-btn").addEventListener("click", () => {
  if (!active) return;
  if (settings.bitsButton === "embed") openChatEmbed(active); else openOnTwitch(active);
});

// Experimental: Twitch's official chat embed in a window here. Twitch has said the embed
// doesn't offer Bits or channel points (old forum posts), and it only shows you signed in if
// the browser shares your twitch.tv login with it, so the window offers the real thing too.
// (The pop-out page itself can't be framed: it sends X-Frame-Options: SAMEORIGIN.)
function chatEmbedUrl(login) {
  const params = new URLSearchParams({ parent: location.hostname });
  if (!isLightTheme()) params.set("darkpopout", "");
  return "https://www.twitch.tv/embed/" + encodeURIComponent(login) + "/chat?" + params.toString().replace(/darkpopout=($|&)/, "darkpopout$1");
}

const embedFrames = new Map(); // channel login -> iframe, oldest first; kept loaded while minimized
const EMBED_KEEP = 3;           // each loaded chat uses memory and a connection, so keep only a few

/** Firefox walls off Twitch's login inside embedded frames; the fix is a per-site setting. */
const chatEmbedTip = (userAgent) => /Firefox\//.test(userAgent)
  ? " Firefox: if Twitch keeps asking you to sign in or allow storage, turn off Enhanced Tracking Protection for this site (shield icon in the address bar)."
  : "";

function openChatEmbed(tab) {
  const login = tab.login;
  let frame = embedFrames.get(login);
  if (frame) {
    embedFrames.delete(login); // move to the newest position
  } else {
    frame = document.createElement("iframe");
    frame.className = "chat-embed";
    frame.title = "Twitch chat for " + login;
    frame.src = chatEmbedUrl(login);
    $("embed-frames").appendChild(frame);
  }
  embedFrames.set(login, frame);
  while (embedFrames.size > EMBED_KEEP) dropChatEmbed(embedFrames.keys().next().value);
  for (const [l, f] of embedFrames) f.hidden = l !== login;
  $("embed-title").textContent = "Twitch chat: " + (tab.broadcaster ? tab.broadcaster.name : login);
  $("embed-go").textContent = coarse ? "Open the app" : "Open pop-out";
  $("embed-go").onclick = () => { hideChatEmbed(); openOnTwitch(tab); };
  $("embed-reload").onclick = () => { dropChatEmbed(login); openChatEmbed(tab); };
  show("embed-modal", true);
}

function hideChatEmbed() { show("embed-modal", false); }

/** Throws a loaded chat away (the channel's tab was closed, or it's the least recently used). */
function dropChatEmbed(login) {
  const frame = embedFrames.get(login);
  if (frame) frame.remove();
  embedFrames.delete(login);
}

$("embed-close").addEventListener("click", hideChatEmbed);
$("embed-modal").addEventListener("click", (e) => { if (e.target === $("embed-modal")) hideChatEmbed(); });
// ---------- autocomplete ----------

let suggestions = [];
let suggestIndex = 0;
let suggestWord = null;        // { start, end } of the word being completed
let suggestStrong = false;     // Enter accepts (":"/"@" prefix or arrow-key choice); otherwise Enter sends

function currentWord() {
  const value = composer.getText();
  const pos = composer.caret();
  const before = value.slice(0, pos);
  const m = /(\S+)$/.exec(before);
  if (!m) return null;
  // Only complete when the cursor is at the end of the word.
  if (/^\S/.test(value.slice(pos))) return null;
  return { text: m[1], start: pos - m[1].length, end: pos };
}

function computeSuggestions(word) {
  if (!active) return [];
  if (word.startsWith("@")) {
    const q = word.slice(1).toLowerCase();
    const out = [];
    let exact = null; // a fully typed name comes first, or Enter would swap it for a longer one
    for (const [login, { name }] of [...active.chatters].reverse().sort((a, b) => b[1].ts - a[1].ts)) {
      if (!login.startsWith(q) && !name.toLowerCase().startsWith(q)) continue;
      const n = mentionName(login, name);
      if (!exact && (login === q || name.toLowerCase() === q)) exact = n;
      else if (out.length < 8 && !out.includes(n)) out.push(n);
    }
    return (exact ? [exact, ...out.filter((n) => n !== exact)] : out).slice(0, 8).map((n) => ({ name: "@" + n, user: n }));
  }
  // ":kek" searches anywhere in the name; a bare word only completes prefixes, so normal
  // typing doesn't trigger the list on every word.
  const colon = word.startsWith(":");
  const q = word.replace(/^:/, "").toLowerCase();
  if (q.length < (colon ? 2 : 3)) return [];
  const prefix = [], contains = [];
  for (const e of allEmotes(active)) {
    const n = e.name.toLowerCase();
    if (n.startsWith(q)) { if (n !== q || colon) prefix.push(e); }
    else if (colon && n.includes(q)) contains.push(e);
  }
  const byLen = (a, b) => a.name.length - b.name.length;
  return [...prefix.sort(byLen), ...contains.sort(byLen)].slice(0, 8);
}

function updateSuggest() {
  const w = currentWord();
  suggestions = w ? computeSuggestions(w.text) : [];
  suggestWord = w;
  suggestStrong = !!w && /^[:@]/.test(w.text);
  suggestIndex = 0;
  renderSuggest();
  const n = suggestions.length;
  if (n && !$("suggest").hidden && n !== suggestSaid) announce(n + (n === 1 ? " suggestion. " : " suggestions. ") + (suggestStrong ? "Enter or Tab" : "Tab") + " inserts the chosen one.", QUIET_MS / 2);
  suggestSaid = n;
}
let suggestSaid = 0; // how many a screen reader was told about

/** Tells a screen reader which suggestion is highlighted (none: the list is closed). */
function markSuggestion(row) {
  if (row) $("message").setAttribute("aria-activedescendant", row.id);
  else $("message").removeAttribute("aria-activedescendant");
}

function renderSuggest() {
  const box = $("suggest");
  if (!suggestions.length) { box.hidden = true; markSuggestion(null); return; }
  closePicker();
  box.replaceChildren();
  suggestions.forEach((s, i) => {
    const row = el("div", "row" + (i === suggestIndex ? " hl" : ""));
    row.dataset.index = String(i);
    row.id = "sg-" + i;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(i === suggestIndex));
    row.setAttribute("aria-label", (s.user || s.name) + ", " + (s.user ? "chatter" : s.source));
    if (s.user) row.appendChild(el("span", "avatar", "@"));
    else row.appendChild(emoteImg(s.url, s.name, s.source));
    row.appendChild(el("span", null, s.user || s.name));
    row.appendChild(el("span", "src", s.user ? "chatter" : s.source));
    box.appendChild(row);
  });
  const hint = el("div", "hint", coarse ? "Tap to insert" : (suggestStrong ? "Tab or Enter" : "Tab") + " to insert · ↑↓ to choose · Esc to close");
  hint.setAttribute("aria-hidden", "true"); // (not a choice; it's said when the list opens)
  box.appendChild(hint);
  box.hidden = false;
  const hl = box.querySelector(".row.hl");
  markSuggestion(hl);
  if (hl) hl.scrollIntoView?.({ block: "nearest" });
}

function closeSuggest() {
  suggestions = [];
  if (suggestSaid) announce("");
  suggestSaid = 0;
  markSuggestion(null);
  show("suggest", false);
}

function acceptSuggestion(i) {
  const s = suggestions[i];
  const w = suggestWord;
  if (!s || !w) return;
  const v = composer.getText();
  const after = v.slice(w.end);
  const insert = s.name + (/^\s/.test(after) ? "" : " ");
  composer.setText(v.slice(0, w.start) + insert + after, w.start + insert.length);
  if (s.url) rememberEmote(s.name, s.url);
  closeSuggest();
  composer.focus();
}

/**
 * Typing a whole emote name finishes it: add the space that turns the text into the emote.
 * Not when a longer emote starts with the same letters (you may be typing KappaPride), not for
 * all-lowercase names (they're ordinary words: "pog" would split "poggers"), and only when
 * typing: deleting back to a name, or pasting one, leaves the text alone.
 */
function autoFinishEmote(e) {
  if (e.inputType !== "insertText" && e.inputType !== "insertCompositionText") return;
  const w = currentWord();
  if (!w || w.text.length < 3 || /^[:@]/.test(w.text) || /^[a-z]+$/.test(w.text)) return;
  const all = allEmotes(active);
  const match = all.find((x) => x.name === w.text);
  if (!match) return;
  const lower = w.text.toLowerCase();
  if (all.some((x) => x.name.length > w.text.length && x.name.toLowerCase().startsWith(lower))) return;
  const v = composer.getText();
  const after = v.slice(w.end);
  const text = v.slice(0, w.end) + (/^\s/.test(after) ? "" : " ") + after; // (a space that's already there will do)
  if (!composer.fits(text, true)) return;
  composer.setText(text, w.end + 1, "type");
  autoSpaceAt = w.end + 1;
  rememberEmote(match.name, match.url);
  closeSuggest();
}

// Someone who types a space after the name anyway (out of habit) must not end up with two.
let autoSpaceAt = -1; // caret position right after the space we added, while nothing else was typed
$("message").addEventListener("beforeinput", (e) => {
  if (e.inputType === "insertText" && e.data === " " && autoSpaceAt >= 0 && composer.caret() === autoSpaceAt) {
    e.preventDefault();
    autoSpaceAt = -1;
  }
});
$("message").addEventListener("input", (e) => {
  autoSpaceAt = -1;
  updateSuggest();
  if (active) autoFinishEmote(e);
});
$("message").addEventListener("click", updateSuggest);
$("message").addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== $("message")) closeSuggest(); }, 150));
$("suggest").addEventListener("mousedown", (e) => e.preventDefault()); // keep focus (and the mobile keyboard) on the input
$("suggest").addEventListener("click", (e) => { // (not pointerdown: that's also how scrolling the list starts)
  const row = e.target.closest(".row");
  if (row) acceptSuggestion(Number(row.dataset.index));
});

$("message").addEventListener("keydown", (e) => {
  // Keys an input method (Japanese, Chinese, ...) is using are its own. Safari sends the Enter that
  // confirms a word after the composition has ended, recognizable only by its key code.
  if (e.isComposing || e.keyCode === 229) return;
  const open = !$("suggest").hidden && suggestions.length;
  if (open) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      suggestIndex = (suggestIndex + (e.key === "ArrowDown" ? 1 : -1) + suggestions.length) % suggestions.length;
      suggestStrong = true;
      renderSuggest();
      e.preventDefault();
      return;
    }
    if (e.key === "Tab" || (e.key === "Enter" && suggestStrong)) { acceptSuggestion(suggestIndex); e.preventDefault(); return; }
    if (e.key === "Enter") closeSuggest(); // fall through to sending
    if (e.key === "Escape") { closeSuggest(); e.preventDefault(); return; }
  } else if (e.key === "Tab" && !e.shiftKey) {
    // Tab-complete even below the 2-character popup threshold.
    const w = currentWord();
    if (w) {
      const q = w.text.replace(/^:/, "").toLowerCase();
      const hit = w.text.startsWith("@") ? computeSuggestions(w.text)[0] : allEmotes(active).find((x) => x.name.toLowerCase().startsWith(q));
      if (hit) { suggestions = [hit]; suggestWord = w; acceptSuggestion(0); e.preventDefault(); return; }
    }
  }
  if (e.key === "ArrowUp" && !composer.getText() && lastSent) { composer.setText(lastSent); e.preventDefault(); }
  // Enter sends (there are no multi-line chat messages).
  if (e.key === "Enter" && !e.defaultPrevented) { e.preventDefault(); $("send-form").requestSubmit(); }
  if (e.key === "Escape") { if (!$("picker").hidden) closePicker(); else setReply(null); }
});
// An Enter the handler above left alone never breaks the line. Some phone keyboards report every key
// as an input-method key, so if nothing is being composed it was the Send key after all.
$("message").addEventListener("beforeinput", (e) => {
  if (e.inputType !== "insertParagraph" && e.inputType !== "insertLineBreak") return;
  e.preventDefault();
  if (e.isComposing) return;
  if (!$("suggest").hidden && suggestions.length && suggestStrong) acceptSuggestion(suggestIndex);
  else $("send-form").requestSubmit();
});

document.addEventListener("pointerdown", (e) => {
  if (!$("picker").hidden && !e.target.closest("#picker, #emote-btn")) closePicker();
  if (!$("suggest").hidden && !e.target.closest("#suggest, #message")) closeSuggest();
});

// ---------- composer (message box) ----------

// A contenteditable box: plain text, except finished emote names (followed by a space)
// are shown as images. The text model is always the plain string, so what's sent is
// exactly what was typed. An emote stays real text in a <span> whose letters are hidden
// and whose background is the image. Phone keyboards predict the next word from the text
// before the caret, and an <img> would hide the emote name from them.
const composer = (() => {
  const box = $("message");
  const MAX = 500; // characters as people count them (code points), as in src/index.ts
  let composing = false;
  let pendingCaret = null; // where the caret goes when the box next gets focus

  const plainOf = (node) => {
    let out = "";
    for (const n of node.childNodes) {
      if (n.nodeType === 3) out += n.data;
      else if (n.nodeName === "IMG") out += n.dataset.name || "";
      else if (n.nodeName !== "BR") out += plainOf(n);
    }
    return out;
  };
  const getText = () => plainOf(box).replace(/ /g, " ");

  /** The text, cut to what fits in a message, never through the middle of an emoji. */
  function cut(text) {
    let end = 0;
    for (let n = 0; n < MAX && end < text.length; n++) end += text.codePointAt(end) > 0xffff ? 2 : 1;
    if (end >= text.length) return text;
    // One emoji can be several code points (skin tones, flags, families).
    const whole = Intl.Segmenter && new Intl.Segmenter().segment(text.slice(0, end + 100)).containing(end);
    return text.slice(0, (whole && whole.index) || end);
  }

  function note(text) {
    if ($("compose-note").textContent !== text) $("compose-note").textContent = text; // (announced only when it changes)
    show("compose-note", !!text);
  }
  const CUT_NOTE = "Messages can have up to " + MAX + " characters, so the end was cut off.";

  /** Whether the text fits in a message; says so under the box if not (unless quiet). */
  function fits(text, quiet) {
    if (cut(text) === text) return true;
    if (!quiet) note("That doesn't fit: messages can have up to " + MAX + " characters.");
    return false;
  }

  /** The selected part of the text ({ start, end }; the same number twice when it's just the caret). */
  function selection() {
    const sel = getSelection();
    const r = sel.rangeCount ? sel.getRangeAt(0) : null;
    // Without focus, a spot we remembered beats the page's selection, which rebuilding the box resets.
    if (!r || !box.contains(r.commonAncestorContainer) || (pendingCaret != null && document.activeElement !== box)) {
      const len = getText().length, at = Math.min(pendingCaret ?? len, len);
      return { start: at, end: at };
    }
    const offset = (node, at) => {
      const pre = document.createRange();
      pre.selectNodeContents(box);
      pre.setEnd(node, at);
      return plainOf(pre.cloneContents()).length;
    };
    return { start: offset(r.startContainer, r.startOffset), end: offset(r.endContainer, r.endOffset) };
  }
  const caret = () => selection().end;

  function placeCaret(index) {
    const sel = getSelection();
    const r = document.createRange();
    for (const n of box.childNodes) {
      const len = n.nodeType === 3 ? n.data.length : (n.dataset && n.dataset.name ? n.dataset.name.length : 0);
      if (index <= len) {
        if (n.nodeType === 3) r.setStart(n, index);
        else if (index === 0) r.setStartBefore(n);
        else r.setStartAfter(n);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
        return;
      }
      index -= len;
    }
    r.selectNodeContents(box);
    r.collapse(false);
    sel.removeAllRanges();
    sel.addRange(r);
  }

  function lookup(word) {
    const e = emoteInChannel(active, word);
    return e ? e.url : null;
  }

  // Desired tokens: emote names followed by whitespace become images.
  function tokens(text) {
    const out = [];
    const re = /(\S+)(?=\s)/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      const url = lookup(m[1]);
      if (!url) continue;
      if (m.index > last) out.push(["t", text.slice(last, m.index)]);
      out.push(["e", m[1], url]);
      last = m.index + m[1].length;
    }
    if (last < text.length) out.push(["t", text.slice(last)]);
    return out;
  }

  const norm = (t) => t.replace(/\u00a0/g, " ");
  /** Whether an existing node already shows the given token. */
  function same(node, [type, value]) {
    if (type === "t") return node.nodeType === 3 && norm(node.data) === value;
    return node.nodeType === 1 && node.classList.contains("ce-emote") && node.dataset.name === value && node.textContent === value;
  }

  const emoteWidths = new Map(); // url -> px width at the box's emote height
  function emoteNode(name, url) {
    const span = document.createElement("span");
    span.className = "ce-emote";
    span.dataset.name = name;
    span.title = name;
    span.textContent = name;
    span.style.backgroundImage = 'url("' + url.replace(/["\\]/g, encodeURIComponent) + '")';
    // Wide emotes (many 7TV ones) keep their shape once the image's size is known.
    const known = emoteWidths.get(url);
    if (known) span.style.width = known + "px";
    else {
      const probe = new Image();
      probe.onload = () => {
        if (!probe.naturalHeight) return;
        const w = Math.min(96, Math.round(24 * probe.naturalWidth / probe.naturalHeight));
        emoteWidths.set(url, w);
        span.style.width = w + "px";
      };
      probe.src = url;
    }
    return span;
  }

  /**
   * Brings the box in line with the text's tokens. Nodes that already match are left alone
   * and only the rest is rebuilt, so ordinary typing is never disturbed. Since emotes stay
   * text, the characters a phone keyboard sees don't change either.
   */
  function render(force) {
    let text = getText();
    let pos = caret();
    const whole = text;
    text = cut(text);
    note(text === whole ? "" : CUT_NOTE);
    if (text !== whole) { pos = Math.min(pos, text.length); force = true; }
    const want = tokens(text);
    const have = [...box.childNodes];
    let i = 0;
    if (!force) while (i < want.length && i < have.length && same(have[i], want[i])) i++;
    if (i === want.length && i === have.length) return;
    if (!text) { box.replaceChildren(); return; } // drop stray <br> so the placeholder shows
    for (const n of have.slice(i)) n.remove();
    box.append(...want.slice(i).map(([type, value, url]) => (type === "t" ? document.createTextNode(value) : emoteNode(value, url))));
    if (document.activeElement === box) placeCaret(pos);
    else pendingCaret = pos;
  }

  /** (kind: "type" joins the change to the typing before it, for undo) */
  function setText(text, pos, kind) {
    const whole = text;
    text = cut(text);
    box.replaceChildren(document.createTextNode(text));
    render(true);
    if (text !== whole) note(CUT_NOTE);
    const at = Math.min(pos == null ? text.length : pos, text.length);
    // Don't grab focus (on phones that would pop the keyboard); remember the spot instead.
    if (document.activeElement === box) placeCaret(at);
    else pendingCaret = at;
    record(kind);
  }

  // Undo and redo. The browser's own history doesn't know about the changes made above, so keep one:
  // each step is the text and caret before a change, with a word's worth of typing in one step.
  let undos = [], redos = [], group = null;
  let last = { text: "", at: 0 };
  let replacing = false; // the change under way replaces or deletes selected text: always a step of its own
  function record(kind) {
    const now = { text: getText(), at: caret() };
    if (now.text !== last.text) {
      const goesOn = kind && kind === group && !replacing && now.at - last.at === now.text.length - last.text.length;
      if (!goesOn) undos = [...undos.slice(-99), last];
      redos = [];
      group = /\s/.test(now.text[now.at - 1] || "") ? null : kind;
    }
    last = now;
    replacing = false;
  }
  function undo(again) {
    const step = (again ? redos : undos).pop();
    if (!step) return;
    (again ? undos : redos).push(last);
    last = step;
    group = null;
    setText(step.text, step.at);
    closeSuggest();
  }
  box.addEventListener("keydown", (e) => {
    if (e.isComposing || e.altKey || !(e.ctrlKey || e.metaKey)) return;
    const key = e.key.toLowerCase();
    if (key !== "z" && key !== "y") return;
    e.preventDefault(); // (so no historyUndo follows)
    undo(key === "y" || e.shiftKey);
  });
  box.addEventListener("beforeinput", (e) => {
    replacing = !getSelection().isCollapsed;
    if (e.inputType !== "historyUndo" && e.inputType !== "historyRedo") return;
    e.preventDefault();
    if (!composing) undo(e.inputType === "historyRedo");
  });

  box.addEventListener("focus", () => { pendingCaret = null; }); // from here on the real caret counts
  box.addEventListener("compositionstart", () => { composing = true; });
  box.addEventListener("compositionend", () => { composing = false; render(); record(); });
  box.addEventListener("input", (e) => {
    pendingCaret = null;
    if (composing || e.isComposing) return;
    render();
    record(e.inputType === "insertText" ? "type" : /^delete/.test(e.inputType || "") ? "delete" : null);
  });
  // Plain text only, on one line.
  box.addEventListener("paste", (e) => {
    e.preventDefault();
    const t = (e.clipboardData.getData("text/plain") || "").replace(/\s+/g, (gap) => (gap.includes("\n") ? " " : gap));
    const text = getText(), { start, end } = selection();
    setText(text.slice(0, start) + t + text.slice(end), start + t.length);
    updateSuggest();
  });
  box.addEventListener("drop", (e) => e.preventDefault());

  return {
    el: box,
    getText,
    setText,
    caret,
    selection,
    fits,
    forgetUndo: () => { undos = []; redos = []; group = null; },
    refresh: () => render(true),
    focus: () => {
      const at = pendingCaret ?? caret();
      box.focus();
      placeCaret(at);
      pendingCaret = null;
    },
    setEnabled(on, placeholder) {
      box.contentEditable = on ? "true" : "false";
      box.setAttribute("aria-disabled", String(!on));
      box.dataset.placeholder = placeholder;
    },
  };
})();

// ---------- sending ----------

function setReply(r) {
  replyTo = r;
  show("replying", !!r);
  if (r) {
    $("replying-text").textContent = "Replying to @" + r.user + ": " + r.text;
    composer.focus();
  }
}
$("reply-cancel").addEventListener("click", () => setReply(null));

/**
 * Sends a chat message as you, through the Worker. Remembers the message id (and that a send
 * is in flight) so a message sent from here isn't mistaken for one sent from another app,
 * which would advance the color cycle a second time.
 */
async function sendChat(tab, message, replyId) {
  const pending = api("/api/chat/send", {
    broadcaster_id: tab.broadcaster.id,
    message,
    reply_parent_message_id: replyId,
  });
  inflightSends.add(pending);
  const r = await pending;
  inflightSends.delete(pending);
  if (r.ok && r.messageId) {
    sentIds.add(r.messageId);
    if (sentIds.size > 200) sentIds.delete(sentIds.values().next().value);
  }
  return r;
}

// Tapping Chat must not take focus from the message box, or a phone's keyboard closes on every send.
$("send").addEventListener("mousedown", (e) => e.preventDefault());

// Hold Chat (0.7 s) to send the message again a few times: the first goes now, then one every 31 seconds
// (Twitch drops an identical message sent within 30 s, so anything faster is just refused; a slow-mode
// wait longer than that is respected), at most REPEAT_MAX more. It keeps going after you let go, and ends
// when you tap the button (it reads "Stop"), switch channel, hide the page, or Twitch refuses a send.
const HOLD_MS = TEST_TIMING.holdMs || 700;
const REPEAT_MS = TEST_TIMING.repeatMs || 31000;
const REPEAT_FAST_MS = TEST_TIMING.repeatFastMs || 5000; // for VIPs, moderators and the broadcaster, who Twitch lets repeat themselves
const REPEAT_MAX = 5;
let holdTimer = null, repeater = null, firstSendFailed = false; // (firstSendFailed: the last normal send was refused)
let press = null, pressTimer = null; // what the press on the button that is under way did: "tap" (nothing yet), "hold" (started a repeat) or "stop"

function stopRepeat(why) {
  clearTimeout(holdTimer);
  holdTimer = null;
  if (!repeater) return;
  repeater.stop = true;
  clearTimeout(repeater.timer);
  const sent = repeater.n + 1, tab = repeater.tab;
  repeater = null;
  $("send").textContent = "Chat";
  $("send").removeAttribute("aria-label");
  if (why && tab) sysLine(tab, "Stopped repeating after " + sent + " message" + (sent === 1 ? "" : "s") + ": " + why, "err");
}

function startRepeat() {
  const tab = active, text = composer.getText().trim();
  if (!text || !tab || !tab.broadcaster || sending || text.startsWith("/") || $("send").disabled) return;
  // How long to leave between sends: 5 s for those exempt from the duplicate rule (and slow mode), else 31 s or the slow-mode wait.
  const gapFor = () => {
    const exempt = tab.exemptDup ?? tab.isMod === true;
    const slow = !exempt && tab.settings && tab.settings.slow_mode ? (tab.settings.slow_mode_wait_time || 30) * 1000 + 500 : 0;
    return Math.max(exempt ? REPEAT_FAST_MS : REPEAT_MS, slow);
  };
  const rep = (repeater = { stop: false, timer: null, n: 0, tab, last: Date.now() });
  firstSendFailed = false;
  press = "hold";
  $("send-form").requestSubmit(); // the first send goes the normal way
  const label = () => {
    $("send").textContent = "Stop " + (rep.n + 1) + "/" + (REPEAT_MAX + 1);
    $("send").setAttribute("aria-label", "Sent " + (rep.n + 1) + " of " + (REPEAT_MAX + 1) + ". Tap to stop sending it again.");
  };
  label();
  const next = () => {
    // (check at the shortest gap, then wait out the rest: your role may only be known once your first message comes back)
    rep.timer = setTimeout(async () => {
      if (rep.stop) return;
      if (active !== tab) return stopRepeat("you switched channel.");
      if (Date.now() - rep.last < gapFor() - 20) return next();
      if (sending) return next(); // the previous send hasn't come back yet
      if (firstSendFailed) return stopRepeat("Twitch refused the first one" + ($("send-error").textContent ? " (" + $("send-error").textContent + ")" : "") + ".");
      const r = await sendChat(tab, text);
      if (rep.stop) return;
      if (!r.ok) {
        if (active === tab) { $("send-error").textContent = r.error; show("send-error", true); }
        return stopRepeat(r.error);
      }
      window.toolsSent?.(tab);
      rep.n++;
      rep.last = Date.now();
      label();
      if (rep.n >= REPEAT_MAX) return stopRepeat();
      next();
    }, Math.min(REPEAT_FAST_MS, 1000));
  };
  next();
}

$("send").addEventListener("pointerdown", (e) => {
  if (e.button > 0) return;
  clearTimeout(pressTimer);
  press = repeater ? "stop" : "tap";
  if (repeater) { stopRepeat(); return; } // a tap while repeating stops it (and sends nothing)
  if ($("send").disabled) return;
  clearTimeout(holdTimer);
  holdTimer = setTimeout(startRepeat, HOLD_MS);
});
// Letting go (anywhere: a disabled button can miss its own release) before the hold time is up is just a tap.
for (const ev of ["pointerup", "pointercancel", "touchend", "touchcancel", "mouseup"]) document.addEventListener(ev, () => {
  clearTimeout(holdTimer);
  holdTimer = null;
  clearTimeout(pressTimer);
  pressTimer = setTimeout(() => { press = null; }, 400); // (its click, if there is one, comes right after this)
}, true);
$("send").addEventListener("click", (e) => {
  const did = press;
  press = null;
  if (did === "stop" || did === "hold") e.preventDefault(); // that press has done its work: don't send as well
  else if (repeater) { e.preventDefault(); stopRepeat(); }  // the keyboard and screen readers only click
});
// A held Enter clicks again and again: after the click that stops a repeat, the next would send the draft.
$("send").addEventListener("keydown", (e) => { if (e.key === "Enter" && e.repeat) e.preventDefault(); });
// Escape closes what's open first, and only stops a repeat or leaves focus mode when nothing was. Whatever is open
// closes itself before those listeners run, so this one looks beforehand.
let escapeTaken = false;
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") escapeTaken = !!emoteTip || e.target === $("search") || (!!replyTo && $("message").contains(e.target)) || !!window.toolsEscapeCloses?.() ||
    ["sheet", "account-menu", "browse-modal", "embed-modal", "quality-menu", "picker", "snippets", "follow-list"].some((id) => !$(id).hidden);
}, true);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && repeater && !e.defaultPrevented && !escapeTaken && !document.querySelector(".app").classList.contains("focus")) stopRepeat();
});
$("send").addEventListener("contextmenu", (e) => e.preventDefault()); // a long press must not open the phone's menu
document.addEventListener("visibilitychange", () => { if (document.hidden) stopRepeat("the page was hidden."); });

$("send-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = composer.getText().trim();
  const tab = active;
  // Enter calls requestSubmit(), which works even while the button is disabled.
  if (!text || !tab || !tab.broadcaster || sending) return;
  closeSuggest();
  if (runCommand(tab, text)) {
    lastSent = text;
    composer.setText("");
    composer.forgetUndo();
    return;
  }
  $("send").disabled = true;
  sending = true;
  show("send-error", false);
  // By the time the answer is here you may be in another channel, replying to someone else or typing elsewhere.
  const reply = replyTo, focused = document.activeElement;
  const r = await sendChat(tab, text, reply ? reply.id : undefined);
  sending = false;
  firstSendFailed = !r.ok;
  updateComposer();
  if (r.ok) {
    lastSent = text;
    window.toolsSent?.(tab);
    if (composer.getText().trim() === text) composer.setText(""); // keep anything typed meanwhile
    composer.forgetUndo(); // undo shouldn't bring back what was sent
    if (replyTo === reply) setReply(null);
    if (active === tab) closePicker();
    if (status && status.cycle && status.cycle.enabled) refreshStatus({ changed: true }); // show the new color now
  } else if (active === tab) {
    $("send-error").textContent = r.error;
    show("send-error", true);
  } else sysLine(tab, "Your message wasn't sent: " + r.error, "err");
  if ([null, document.body, composer.el, $("send"), focused].includes(document.activeElement)) composer.focus();
});

// ---------- live status ----------

function compactCount(n) {
  return n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, "") + "k" : String(n);
}

function since(iso) {
  const ms = Date.now() - Date.parse(iso);
  const d = Math.floor(ms / 86400000), h = Math.floor(ms / 3600000) % 24, m = Math.floor(ms / 60000) % 60;
  if (d >= 365) { const y = Math.floor(d / 365), mo = Math.floor((d % 365) / 30); return y + "y" + (mo ? " " + mo + "mo" : ""); }
  if (d >= 30) return Math.floor(d / 30) + "mo";
  if (d) return d + "d" + (h ? " " + h + "h" : "");
  return h ? h + "h " + m + "m" : m + "m";
}

let streamsTimer = null;
let streamsAt = 0; // when the last lookup that worked came back
/** Many tabs join at once after a reconnect; look up their live status in one request. */
function refreshStreamsSoon() {
  clearTimeout(streamsTimer);
  streamsTimer = setTimeout(refreshStreams, 300);
}
async function refreshStreams() {
  clearTimeout(streamsTimer);
  streamsTimer = setTimeout(refreshStreams, 60000);
  const ids = [...tabs.values()].filter((t) => t.broadcaster).map((t) => t.broadcaster.id);
  if (!ids.length || document.hidden) return;
  const list = await api("/api/streams?ids=" + ids.join(","));
  if (!Array.isArray(list)) return; // a failed lookup says nothing about who's live: keep what we had
  streamsAt = Date.now();
  const byId = new Map(list.map((st) => [st.user_id, st]));
  for (const t of tabs.values()) {
    if (!t.broadcaster) continue;
    const before = t.stream;
    t.stream = byId.get(t.broadcaster.id) || null;
    if (t.stream) { // a point per poll, for the viewer graph
      const samples = t.viewerSamples = t.viewerSamples && t.viewerSamples.startedAt === t.stream.started_at ? t.viewerSamples : Object.assign([], { startedAt: t.stream.started_at });
      samples.push([Date.now(), t.stream.viewer_count]);
      if (samples.length > 240) samples.shift();
    } else t.viewerSamples = null;
    if (settings.streamChanges !== false && before && t.stream) {
      if (before.title !== t.stream.title) sysLine(t, "Stream title changed: " + t.stream.title);
      if ((before.game_name || "") !== (t.stream.game_name || "")) sysLine(t, "Category changed: " + (before.game_name || "none") + " → " + (t.stream.game_name || "none"));
    }
    updateTabEl(t);
  }
  renderInfo();
  renderVideo();
}

// ---------- stream player ----------

// One Twitch player (official embed API) for the tab in view, shown while that channel is
// live. Switching tabs calls setChannel() instead of reloading, so once you unmute, sound
// stays on. Browsers block autoplay with sound until the page has had a tap/click; if the
// player reports that, fall back to muted autoplay so the stream still starts.
let player = null;
let playerChannel = null;
const videoBox = $("video"); // lives in the PiP window's document while that's open
let embedScript = null;

function loadEmbedScript() {
  embedScript = embedScript || new Promise((resolve, reject) => {
    const sc = document.createElement("script");
    sc.src = "https://player.twitch.tv/js/embed/v1.js";
    sc.onload = resolve;
    sc.onerror = () => { embedScript = null; reject(new Error("Couldn't load the Twitch player")); };
    document.head.appendChild(sc);
  });
  return embedScript;
}

function canPlaySound() {
  return !!(navigator.userActivation && navigator.userActivation.hasBeenActive);
}

async function renderVideo() {
  try { await renderVideoNow(); } finally { renderQuality(); window.toolsVideoChanged?.(); }
}

// ---------- pinned stream ----------

// The video normally follows the open tab. Pinning keeps one channel's stream playing while you
// switch tabs to chat elsewhere (the pinned channel needs to be live; if it isn't, the open tab's
// stream shows as usual). `pinnedLogin` is declared with the other state at the top.

function pinnedTab() {
  const t = pinnedLogin && tabs.get(pinnedLogin);
  return t || null;
}

/** The tab whose stream the video box shows. */
function videoTab() {
  const p = pinnedTab();
  return p && p.stream ? p : active;
}

function setPinned(login) {
  pinnedLogin = login;
  if (login) safeSet("pinnedVideo", login); else safeRemove("pinnedVideo");
  if (pendingTabs) setPendingTabs({ ...pendingTabs, pinned: login });
  for (const t of tabs.values()) updateTabEl(t);
  renderVideo();
  syncChanged();
}

function renderPinBtn() {
  const btn = $("pin-btn");
  const p = pinnedTab();
  // Offered while a stream shows (so you can pin it), and always while something is pinned (so you can unpin).
  const show_ = !!(p || (settings.video && me && active && active.stream));
  btn.hidden = !show_;
  btn.setAttribute("aria-pressed", String(!!p));
  const name = p && p.broadcaster ? p.broadcaster.name : p ? p.login : "";
  btn.title = btn.ariaLabel = p
    ? "Pinned: " + name + "'s stream stays when you switch tabs" + (p.stream ? "" : " (offline right now, showing this tab's stream)") + ". Tap to unpin."
    : "Pin this stream: keep it playing when you switch tabs";
}

$("pin-btn").addEventListener("click", () => {
  if (pinnedTab()) setPinned(null);
  else if (active && active.stream) setPinned(active.login);
});

async function renderVideoNow() {
  const box = videoBox;
  const tab = videoTab();
  const want = !!(settings.video && me && tab && tab.stream);
  if (!want && pipWindow) pipWindow.close(); // returns the player here (see openPip)
  document.querySelector(".app").classList.toggle("with-video", want && !pipWindow);
  $("pip-btn").hidden = !(want && "documentPictureInPicture" in window);
  $("video-btn").setAttribute("aria-pressed", String(!!settings.video));
  $("video-btn").title = settings.video ? "Hide the stream" + (tab && !tab.stream ? " (offline right now)" : "") : "Show the stream";
  renderPinBtn();
  if (!want) {
    box.hidden = true;
    if (player) try { player.pause(); } catch {}
    if (native) {
      if (native.loading || native.restarting) dropNativeLoad();
      native.video.pause();
    }
    return;
  }
  const wasHidden = box.hidden;
  if (!pipWindow) box.hidden = false;
  const channel = tab.login;
  if (useNative()) {
    if (player) teardownEmbed();
    return renderNative(box, channel, wasHidden);
  }
  if (native) teardownNative();
  if (player) {
    // Only (re)start playback on a change, so a stream you paused stays paused.
    const changed = playerChannel !== channel;
    if (changed) { player.setChannel(channel); playerChannel = channel; }
    if (changed || wasHidden) try { player.play(); } catch {}
    return;
  }
  // The embed finds its place by id in this page, so it can't be created inside the PiP window.
  // Closing that brings the box back here and renders again (see openPip).
  if (pipWindow) { pipWindow.close(); return; }
  // Don't retry on every refresh (live status polls every minute); the panel has a Try again button.
  if (embedBlocked) { showEmbedBlocked(box); return; }
  try { await loadEmbedScript(); } catch { embedBlocked = true; if (!useNative() && videoTab() === tab && !box.hidden) showEmbedBlocked(box); return; }
  if (useNative() || player || videoTab() !== tab || box.hidden) return; // things changed while it loaded
  if (pipWindow) { pipWindow.close(); return; }
  const host = el("div", "player-host");
  host.id = "player-host";
  box.replaceChildren(host);
  // Twitch's iframe only allows "autoplay; fullscreen". Add picture-in-picture so the
  // browser's own PiP (media controls, Android leaving a fullscreen video) is permitted.
  const setAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    if (this.tagName === "IFRAME" && name === "allow" && !/picture-in-picture/.test(value)) value += "; picture-in-picture";
    return setAttr.call(this, name, value);
  };
  try {
    player = new Twitch.Player("player-host", {
      width: "100%",
      height: "100%",
      channel,
      parent: [location.hostname], // Twitch requires the embedding site's hostname
      autoplay: true,
      muted: !canPlaySound(),
    });
  } finally {
    Element.prototype.setAttribute = setAttr;
  }
  playerChannel = channel;
  const frame = host.querySelector("iframe");
  if (frame && !frame.title) frame.title = "Twitch video player"; // (its name for a screen reader)
  player.addEventListener(Twitch.Player.PLAYBACK_BLOCKED, () => {
    player.setMuted(true);
    player.play();
  });
}

let embedBlocked = false; // the embed script failed to load (see showEmbedBlocked)

/**
 * The embed script didn't load: usually Firefox's Enhanced Tracking Protection (Strict) or an
 * ad blocker blocking player.twitch.tv. Say so in the video box instead of leaving it black.
 */
function showEmbedBlocked(box) {
  if (box.querySelector(".video-error")) return;
  const panel = el("div", "video-error");
  panel.append(
    el("div", "ve-title", "Twitch's player couldn't load"),
    el("div", "ve-text", "Something is blocking player.twitch.tv on this site, often Firefox's tracking protection or an ad blocker. " +
      "Allow it for this site and try again" + (canPlayBuiltInHls() ? ", or try the native player (unofficial)." : ".")),
  );
  const actions = el("div", "ve-actions");
  actions.append(btn("Try again", () => { embedBlocked = false; embedScript = null; box.replaceChildren(); renderVideo(); }, "small"));
  if (canPlayBuiltInHls()) actions.append(btn("Use native player", () => setPlayer("native"), "small ghost"));
  panel.appendChild(actions);
  box.replaceChildren(panel);
}

const canPlayBuiltInHls = () => !!document.createElement("video").canPlayType("application/vnd.apple.mpegurl");

function teardownEmbed() {
  player = null;
  playerChannel = null;
  videoBox.replaceChildren();
}

// ---------- native player (HLS), opt-in ----------

// Plays the stream's HLS playlist in a plain <video>, which (unlike the embed) may autoplay
// muted on phones. Twitch has no public API for playlists: this asks Twitch's internal
// GraphQL API for a playback token under the ID of Twitch's own website, as tools like
// Streamlink do. That is unofficial and can break at any time, so it's opt-in, and any
// failure falls back to the embed for the rest of the session. Everything happens in the
// browser: the token is tied to the IP that requested it, and the Worker never sees video.
const TWITCH_WEB_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
let native = null;          // { video, hls, channel }
let nativeGen = 0;          // bumps on every load/teardown, to drop stale async results
let nativeFailed = false;   // this session: fell back to the embed
let hlsScript = null;

const useNative = () => settings.player === "native" && !nativeFailed;

/** Twitch's playback token for a live channel (what usher needs to hand out a playlist). */
async function playbackToken(login) {
  const res = await fetch("https://gql.twitch.tv/gql", {
    method: "POST",
    headers: { "Client-Id": TWITCH_WEB_CLIENT_ID, "Content-Type": "application/json" },
    body: JSON.stringify({
      query: 'query($login: String!) { streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: "embed"}) { value signature } }',
      variables: { login },
    }),
  });
  if (!res.ok) throw new Error("playback token request failed (" + res.status + ")");
  const body = await res.json();
  const t = body.data && body.data.streamPlaybackAccessToken;
  if (!t || !t.value) throw new Error((body.errors && body.errors[0] && body.errors[0].message) || "no playback token");
  let info = {};
  try { info = JSON.parse(t.value); } catch {}
  if (info.authorization && info.authorization.forbidden) throw new Error("Twitch won't play this stream here (" + (info.authorization.reason || "forbidden") + ")");
  return { sig: t.signature, token: t.value };
}

/**
 * The master playlist address: the player picks a quality itself (adaptive). Audio-only is
 * deliberately not offered here, since an adaptive player might choose it on a slow connection.
 */
function usherUrl(login, tok) {
  const params = new URLSearchParams({
    sig: tok.sig, token: tok.token, allow_source: "true", fast_bwe: "true",
    p: String(Math.floor(Math.random() * 1e7)), player: "twitchweb", playlist_include_framerate: "true", supported_codecs: "avc1",
  });
  return "https://usher.ttvnw.net/api/channel/hls/" + encodeURIComponent(login) + ".m3u8?" + params;
}

async function hlsUrl(login) { return usherUrl(login, await playbackToken(login)); }

// ---------- native player: choosing the quality ----------

// A <video> using the browser's built-in HLS picks its own quality and web pages can't tell it
// otherwise. To choose one, we play that quality's own playlist address, which means reading the
// master playlist, and Twitch doesn't let pages read it (CORS), so the Worker relays that one
// small text file (src/usher.ts). The video itself never goes through the Worker.

/** The renditions a master playlist offers, best first ({ group, name, height, fps, bandwidth, url }). */
function parseMaster(text) {
  const attrs = (line) => {
    const out = {};
    for (const m of line.slice(line.indexOf(":") + 1).matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) out[m[1]] = m[2].replace(/^"|"$/g, "");
    return out;
  };
  const lines = text.split(/\r?\n/);
  const names = new Map(); // GROUP-ID -> display name, from the #EXT-X-MEDIA lines
  const list = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("#EXT-X-MEDIA:")) {
      const a = attrs(lines[i]);
      if (a.TYPE === "VIDEO" && a["GROUP-ID"]) names.set(a["GROUP-ID"], a.NAME || a["GROUP-ID"]);
    } else if (lines[i].startsWith("#EXT-X-STREAM-INF:")) {
      const a = attrs(lines[i]);
      let url = "";
      for (let j = i + 1; j < lines.length; j++) if (lines[j] && !lines[j].startsWith("#")) { url = lines[j].trim(); i = j; break; }
      if (!/^https:\/\//.test(url)) continue;
      const group = a.VIDEO || "";
      list.push({
        group, name: names.get(group) || group || "Stream", url,
        height: Number((/x(\d+)$/.exec(a.RESOLUTION || "") || [])[1]) || 0,
        fps: Number(a["FRAME-RATE"]) || 0, bandwidth: Number(a.BANDWIDTH) || 0,
      });
    }
  }
  return list.sort((x, y) => y.bandwidth - x.bandwidth); // audio-only comes out last
}

/**
 * Which rendition to play for a saved choice: the exact one if this channel offers it, else the
 * best that's no taller (so "720p60" on a channel with only 480p gets 480p), else Auto (null).
 */
function pickVariant(list, pref) {
  if (!list.length || !pref || pref === "auto") return null;
  const exact = list.find((v) => v.group === pref);
  if (exact || pref === "audio_only") return exact || null;
  const want = pref === "chunked" ? Infinity : Number((/^(\d+)p/.exec(pref) || [])[1]) || 0;
  if (!want) return null;
  const video = list.filter((v) => v.group !== "audio_only");
  return video.find((v) => v.height <= want) || video[video.length - 1] || null;
}

const qualityText = (v) => (v.group === "audio_only" ? "Audio only" : v.name);
const qualityShort = (v) => (v.group === "audio_only" ? "Audio" : v.group === "chunked" ? "Source" : v.name);

/** Asks the Worker for the master playlist and parses it. Never throws: { list, error }. */
async function fetchVariants(login, tok) {
  const r = await api("/api/hls/master", { login, sig: tok.sig, token: tok.token });
  if (!r.ok || typeof r.playlist !== "string") return { list: [], error: r.error || "unknown error" };
  return { list: parseMaster(r.playlist), error: null };
}

/**
 * Everything needed to start the stream: a token, the master URL and the quality list. With Auto
 * the stream starts at once and the list arrives later (`variantsP`); a chosen quality needs the
 * list to know its address, so wait for it, but not for long.
 */
async function prepareStream(login) {
  const tok = await playbackToken(login);
  const master = usherUrl(login, tok);
  const variantsP = fetchVariants(login, tok);
  let first = null;
  if ((settings.nativeQuality || "auto") !== "auto") first = await Promise.race([variantsP, new Promise((r) => setTimeout(() => r(null), 4000))]);
  return { master, variants: first ? first.list : [], variantsP };
}

/** Records a prepared stream on the player and returns the address to play. */
function adoptStream(n, prep) {
  n.master = prep.master;
  n.variants = prep.variants;
  const v = pickVariant(prep.variants, settings.nativeQuality);
  n.activeGroup = v ? v.group : "auto";
  prep.variantsP.then(({ list, error }) => {
    if (native !== n || n.master !== prep.master) return; // the stream changed meanwhile
    n.variants = list;
    const pref = settings.nativeQuality || "auto";
    if (error && pref !== "auto" && active) sysLine(active, "Couldn't load the quality list (" + error + "); playing Auto.");
    // We started on Auto because the list was slow; now that it's here, honor the saved choice.
    const want = pickVariant(list, pref);
    if (want && n.activeGroup === "auto") {
      if (videoBox.hidden) dropNativeLoad(); // not now: a new address would start playing
      else { n.activeGroup = want.group; playUrl(n, want.url); }
    }
    renderQuality();
  });
  renderQuality();
  return v ? v.url : prep.master;
}

/** Switches the rendition being played (the built-in player only). */
function playUrl(n, url) {
  if (n.way !== "built-in") return;
  n.video.src = url;
  n.progressAt = Date.now(); // loading a new playlist isn't a stall
  n.lastTime = 0;
  startNative(n.video);
}

/** The user's pick from the menu: remembered, and applied to this and later streams. */
function chooseQuality(group) {
  const n = native;
  if (!n) return;
  settings.nativeQuality = group;
  saveSettings();
  const v = pickVariant(n.variants, group);
  n.activeGroup = v ? v.group : "auto";
  playUrl(n, v ? v.url : n.master);
  hideQualityMenu();
  renderQuality();
}

function renderQuality() {
  const n = native, btn = $("quality-btn");
  const on = !!(n && n.variants && n.variants.length && !videoBox.hidden);
  btn.hidden = !on;
  if (!on) { hideQualityMenu(); return; }
  const cur = n.variants.find((v) => v.group === n.activeGroup);
  btn.textContent = cur ? qualityShort(cur) : "Auto";
}

function hideQualityMenu() {
  show("quality-menu", false);
  $("quality-btn").setAttribute("aria-expanded", "false");
}

function toggleQualityMenu() {
  const menu = $("quality-menu");
  if (!menu.hidden) { hideQualityMenu(); return; }
  const n = native;
  if (!n || !n.variants.length) return;
  menu.replaceChildren(el("div", "qm-title", "Quality"));
  const option = (group, label) => {
    const b = el("button", n.activeGroup === group ? "on" : null, label);
    b.type = "button";
    b.setAttribute("role", "menuitemradio");
    b.setAttribute("aria-checked", String(n.activeGroup === group));
    b.addEventListener("click", () => chooseQuality(group));
    menu.appendChild(b);
  };
  option("auto", "Auto");
  for (const v of n.variants) option(v.group, qualityText(v));
  menu.style.top = $("infobar").offsetHeight + "px";
  show("quality-menu", true);
  $("quality-btn").setAttribute("aria-expanded", "true");
}

$("quality-btn").addEventListener("click", toggleQualityMenu);
document.addEventListener("pointerdown", (e) => { if (!$("quality-menu").hidden && !e.target.closest("#quality-menu, #quality-btn")) hideQualityMenu(); });

function loadHlsJs() {
  hlsScript = hlsScript || new Promise((resolve, reject) => {
    const sc = document.createElement("script");
    sc.src = videoBox.dataset.hlsSrc;
    sc.onload = resolve;
    sc.onerror = () => { hlsScript = null; reject(new Error("couldn't load hls.js")); };
    document.head.appendChild(sc);
  });
  return hlsScript;
}

/** Drops the load that's under way (or was going to be needed); showing the video again starts afresh. */
function dropNativeLoad() {
  nativeGen++;
  Object.assign(native, { channel: null, loading: false, restarting: false });
}

async function renderNative(box, channel, wasHidden) {
  if (native && native.channel === channel) {
    if (wasHidden) startNative(native.video); // a stream you paused stays paused otherwise
    return;
  }
  const gen = ++nativeGen;
  if (!native) {
    const video = document.createElement("video");
    video.className = "native-video";
    video.controls = true;     // the browser's own: fullscreen, PiP, volume
    video.playsInline = true;  // iPhone: don't force fullscreen
    video.autoplay = true;
    video.muted = !canPlaySound(); // muted autoplay is allowed everywhere, phones included
    // Remember what the video element did lately, to say in chat if playback stops.
    const note = (what) => {
      if (!native || native.video !== video) return;
      native.events.push(Math.round((Date.now() - native.startedAt) / 1000) + "s " + what);
      if (native.events.length > 8) native.events.shift();
    };
    for (const ev of ["waiting", "stalled", "pause", "emptied", "suspend", "abort"]) video.addEventListener(ev, () => note(ev));
    video.addEventListener("playing", () => { if (native && native.video === video) { native.hasPlayed = true; note("playing"); } });
    // A live stream shouldn't end; if it does, the playlist or token went stale.
    video.addEventListener("ended", () => { note("ended"); if (native && native.video === video) nativeRestart("the stream ended"); });
    video.addEventListener("error", () => {
      if (!native || native.video !== video || native.way !== "built-in") return;
      // An error after it was playing is usually a stale token: reconnect rather than give up.
      if (native.hasPlayed) nativeRestart(mediaErrorText(video.error)); else native.fail(mediaErrorText(video.error));
    });
    box.replaceChildren(video);
    native = {
      video, hls: null, channel: null, way: null, fail: () => {},
      events: [], hasPlayed: false, startedAt: Date.now(), progressAt: Date.now(), lastTime: 0,
      restarting: false, restartTimes: [], timer: setInterval(nativeWatchdog, 2000),
    };
  }
  native.channel = channel;
  Object.assign(native, { loading: true, hasPlayed: false, events: [], restartTimes: [], progressAt: Date.now(), lastTime: 0, variants: [], master: null, activeGroup: "auto" });
  renderQuality();
  let prep;
  try { prep = await prepareStream(channel); } catch (err) { if (gen === nativeGen) nativeFail("token: " + err.message); return; }
  if (gen !== nativeGen || !native) return;
  playNext(gen, adoptStream(native, prep), playWays(), []);
}

/**
 * The browser's built-in HLS first: Twitch only lets twitch.tv read its playlists (CORS),
 * which blocks hls.js everywhere, but a plain <video src> works in some browsers (tested:
 * Firefox for Android yes, Chrome for Android no). hls.js is the last resort.
 */
function playWays() {
  const ways = [];
  if (native.video.canPlayType("application/vnd.apple.mpegurl")) ways.push("built-in");
  if (window.MediaSource || window.ManagedMediaSource) ways.push("hls.js");
  return ways;
}

const NATIVE_STALL_MS = 10000;  // playing but not advancing for this long = stopped
const NATIVE_MAX_RESTARTS = 3;  // within two minutes, then give up and use the embed

/** Every couple of seconds: has the picture stopped moving while it should be playing? */
function nativeWatchdog() {
  const n = native;
  if (!n || n.restarting || !n.way) return;
  const v = n.video, now = Date.now();
  // Not expected to move: backgrounded (browsers throttle), paused (by you or us), or not started.
  if (document.hidden || v.paused || v.ended || !n.hasPlayed) { n.progressAt = now; n.lastTime = v.currentTime; return; }
  if (v.currentTime !== n.lastTime) { n.lastTime = v.currentTime; n.progressAt = now; return; }
  if (now - n.progressAt >= NATIVE_STALL_MS) nativeRestart("no video for " + Math.round((now - n.progressAt) / 1000) + "s");
}

/** Gets a fresh playback token and playlist and starts over, saying so in chat. */
async function nativeRestart(reason) {
  const n = native;
  if (!n || n.restarting) return;
  if (videoBox.hidden) { dropNativeLoad(); return; } // nobody is watching: reconnect when it's shown again
  const now = Date.now();
  n.restartTimes = n.restartTimes.filter((t) => now - t < 120000);
  if (n.restartTimes.length >= NATIVE_MAX_RESTARTS) { nativeFail("it kept stopping (" + reason + ")"); return; }
  n.restartTimes.push(now);
  n.restarting = true;
  const gen = ++nativeGen; // drops anything still pending from the old attempt
  if (active) {
    sysLine(active, "The native stream stopped (" + reason + "; " + Math.round((now - n.startedAt) / 60000) + " min after it loaded; " +
      (n.events.slice(-4).join(", ") || "no events") + "). Reconnecting…");
  }
  try {
    const prep = await prepareStream(n.channel);
    if (gen !== nativeGen || native !== n) return;
    n.progressAt = now;
    n.lastTime = n.video.currentTime;
    await playNext(gen, adoptStream(n, prep), playWays(), []);
  } catch (err) {
    if (gen === nativeGen && native === n) nativeFail("token: " + err.message);
  } finally {
    n.restarting = false;
  }
}

/** Tries each way to play in turn; when all fail, falls back to the embed with every reason. */
async function playNext(gen, url, ways, reasons) {
  if (gen !== nativeGen || !native) return;
  if (videoBox.hidden) { dropNativeLoad(); return; }
  native.loading = true;
  const way = ways[0];
  if (!way) { nativeFail(reasons.join("; ") || "this browser can't play HLS"); return; }
  stopMedia();
  let failed = false;
  native.way = way;
  native.startedAt = Date.now(); // for "N min after it loaded"
  native.fail = (reason) => {
    if (failed || gen !== nativeGen || !native) return;
    failed = true;
    playNext(gen, url, ways.slice(1), [...reasons, way + ": " + reason]);
  };
  const { video } = native;
  if (way === "built-in") {
    native.loading = false;
    video.src = url;
    startNative(video);
    return;
  }
  try { await loadHlsJs(); } catch (err) { native && native.fail(err.message); return; }
  if (gen !== nativeGen || !native) return;
  if (!window.Hls || !Hls.isSupported()) { native.fail("not supported here"); return; }
  // No web worker: the page's CSP doesn't allow blob: scripts.
  native.loading = false;
  const hls = new Hls({ enableWorker: false });
  native.hls = hls;
  hls.on(Hls.Events.ERROR, (_, data) => {
    if (!data.fatal || !native || native.hls !== hls) return;
    if (native.hasPlayed) nativeRestart(hlsErrorText(data)); else native.fail(hlsErrorText(data));
  });
  hls.loadSource(url);
  hls.attachMedia(video);
  startNative(video);
}

function stopMedia() {
  if (native.hls) { native.hls.destroy(); native.hls = null; }
  native.way = null;
  if (native.video.getAttribute("src")) {
    native.video.removeAttribute("src");
    native.video.load();
  }
}

function hlsErrorText(data) {
  const code = data.response && data.response.code;
  // Status 0 means the browser refused the response, usually missing CORS headers.
  const http = code === 0 ? " (blocked by the browser, likely CORS)" : code ? " (HTTP " + code + ")" : "";
  let host = "";
  try { host = data.url ? " loading " + new URL(data.url).host : ""; } catch {}
  return (data.details || data.type || "playback error") + http + host;
}

function mediaErrorText(err) {
  if (!err) return "unknown error";
  const kind = { 1: "aborted", 2: "network error", 3: "decode error", 4: "source not supported" }[err.code] || "error " + err.code;
  return kind + (err.message ? ": " + err.message : "");
}

function startNative(video) {
  // If sound isn't allowed yet, mute and try again so the stream still starts. Any other refusal is
  // only this attempt being cut short, by hiding the video or by another quality or channel.
  video.play().catch((err) => {
    if (err.name !== "NotAllowedError" || videoBox.hidden) return;
    video.muted = true;
    video.play().catch(() => {});
  });
}

function teardownNative() {
  nativeGen++;
  if (!native) return;
  clearInterval(native.timer);
  stopMedia();
  native.video.remove();
  native = null;
  renderQuality();
}

function nativeFail(reason) {
  if (nativeFailed) return;
  nativeFailed = true;
  teardownNative();
  if (active) sysLine(active, "The native player couldn't play this stream (" + reason + "). Using Twitch's player until you reload.", "err");
  renderVideo();
}

/** Settings: switch players now. */
function setPlayer(kind) {
  settings.player = kind;
  saveSettings();
  nativeFailed = false;
  embedBlocked = false; // choosing a player is also a retry
  teardownNative();
  teardownEmbed();
  if (pipWindow) pipWindow.close(); // brings the box back here and renders (see openPip)
  else renderVideo();
}

// ---------- picture-in-picture (Document PiP: desktop Chrome/Edge) ----------

// Moves the whole player into an always-on-top window; closing it brings the player back.
// The iframe reloads when it changes documents, which for a live stream is a brief rebuffer.
let pipWindow = null;

async function openPip() {
  const box = videoBox;
  if (pipWindow || box.hidden) return;
  let w;
  try {
    w = await documentPictureInPicture.requestWindow({ width: 480, height: 270 });
  } catch (err) {
    if (active) sysLine(active, "Couldn't open picture-in-picture: " + err.message, "err");
    return;
  }
  pipWindow = w;
  // The PiP document is about:blank: use absolute stylesheet URLs, and size the player
  // inline so it fills the window even before (or without) the stylesheet.
  for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
    const l = w.document.createElement("link");
    l.rel = "stylesheet";
    l.href = link.href;
    w.document.head.appendChild(l);
  }
  const vp = w.document.createElement("meta");
  vp.name = "viewport";
  vp.content = "width=device-width, initial-scale=1";
  w.document.head.appendChild(vp);
  w.document.title = APP_TITLE;
  w.document.body.style.cssText = "margin:0;background:#000;overflow:hidden";
  box.classList.add("in-pip");
  box.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;min-height:0;max-height:none;aspect-ratio:auto";
  for (const n of box.querySelectorAll(".player-host, iframe, video")) n.style.cssText = "display:block;width:100%;height:100%;border:0;aspect-ratio:auto";
  w.document.body.appendChild(box);
  box.hidden = false;
  $("pip-btn").setAttribute("aria-pressed", "true");
  document.querySelector(".app").classList.remove("with-video");
  w.addEventListener("pagehide", () => {
    pipWindow = null;
    box.classList.remove("in-pip");
    box.style.cssText = "";
    for (const n of box.querySelectorAll(".player-host, iframe, video")) n.style.cssText = "";
    document.querySelector(".app").insertBefore(box, $("chat"));
    $("pip-btn").setAttribute("aria-pressed", "false");
    renderVideo();
  }, { once: true });
}

$("pip-btn").addEventListener("click", () => (pipWindow ? pipWindow.close() : openPip()));

$("video-btn").addEventListener("click", () => {
  settings.video = !settings.video;
  saveSettings();
  renderVideo();
});

// ---------- info bar: live status + chat modes ----------

function modeLabels(st) {
  if (!st) return [];
  const out = [];
  if (st.slow_mode) out.push("Slow " + (st.slow_mode_wait_time || 30) + "s");
  if (st.follower_mode) out.push(st.follower_mode_duration ? "Followers " + fmtMinutes(st.follower_mode_duration) : "Followers-only");
  if (st.subscriber_mode) out.push("Sub-only");
  if (st.emote_mode) out.push("Emote-only");
  if (st.unique_chat_mode) out.push("Unique");
  return out;
}

function fmtMinutes(m) {
  if (m % 43200 === 0) return m / 43200 + "mo";
  if (m % 10080 === 0) return m / 10080 + "w";
  if (m % 1440 === 0) return m / 1440 + "d";
  if (m % 60 === 0) return m / 60 + "h";
  return m + "m";
}

/**
 * A stream title too long for its space slides to its end and back once (slowly), then rests with its end cut
 * off; pointing at it or focusing it slides it again. The info bar is redrawn often, so the slide picks up
 * where it was instead of starting over.
 */
let titleSlide = { text: "", since: 0 };
function fitTitle() {
  const t = document.querySelector("#live .title");
  if (!t) return;
  const inner = t.firstElementChild;
  t.classList.remove("scrolls", "rested");
  const over = inner.scrollWidth - t.clientWidth;
  if (over <= 2) return;
  if (titleSlide.text !== inner.textContent) titleSlide = { text: inner.textContent, since: performance.now() };
  const secs = Math.max(4, Math.round(over / 25)), gone = (performance.now() - titleSlide.since) / 1000;
  t.style.setProperty("--shift", -over + "px");
  t.style.setProperty("--dur", secs + "s");
  t.style.setProperty("--wait", 1.5 - gone + "s");
  t.classList.add("scrolls");
  t.classList.toggle("rested", gone > 1.5 + 2 * secs);
}
$("live").addEventListener("animationend", (e) => { if (e.animationName === "title-scroll") e.target.parentElement.classList.add("rested"); });
new ResizeObserver(() => fitTitle()).observe($("live"));

/** "2h14" / "37m": how long the stream has been live, for the info bar. */
function uptimeLabel(iso) {
  const mins = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  return mins >= 60 ? Math.floor(mins / 60) + "h" + String(mins % 60).padStart(2, "0") : mins + "m";
}

function renderInfo() {
  const tab = active;
  $("chat-heading").textContent = tab ? "Chat: " + (tab.broadcaster ? tab.broadcaster.name : tab.login) : "Chat";
  if (!tab || !tab.broadcaster) { show("infobar", false); return; }
  show("infobar", true);
  const live = $("live");
  live.replaceChildren();
  const st = tab.stream;
  if (st) {
    live.className = "live on";
    live.setAttribute("aria-label", "Channel info: live, " + st.viewer_count.toLocaleString() + " viewer" + (st.viewer_count === 1 ? "" : "s") + ", for " + since(st.started_at) + ", " + (st.game_name ? st.game_name + ", " : "") + st.title);
    const title = el("span", "title");
    title.appendChild(el("span", "title-text", (st.game_name ? st.game_name + " · " : "") + st.title));
    live.append(el("span", "dot"), el("b", null, compactCount(st.viewer_count)), el("span", "uptime", uptimeLabel(st.started_at)), title);
    live.title = st.title + "\n" + (st.game_name || "No category") + " · " + st.viewer_count.toLocaleString() + " viewers · live for " + since(st.started_at);
  } else {
    live.className = "live";
    live.textContent = "Offline";
    live.setAttribute("aria-label", "Channel info: offline");
    live.title = "";
  }
  $("modes").replaceChildren(...modeLabels(tab.settings).map((l) => el("span", "chip", l)));
  fitTitle();
  renderFollowBtn();
  window.toolsRenderInfo?.(tab);
}

// Twitch has no API to follow or unfollow (it was removed in 2023), so the button shows
// whether you follow the channel (from the followed list) and opens Twitch's page to change it.
let followHandoff = false;

function renderFollowBtn() {
  const tab = active;
  const btn = $("follow-btn");
  const known = tab && tab.broadcaster && me && tab.broadcaster.id !== me.userId && following && following.ok;
  btn.hidden = !known;
  if (!known) {
    // Try again after a failure, but not at once: this runs again when the answer is in. (The info bar redraws every minute.)
    const retry = following && !following.ok && !following.needsScope && Date.now() - followingAt > 50000;
    if (tab && tab.broadcaster && me && (!following || retry)) loadFollowing().then(renderFollowBtn);
    return;
  }
  const on = following.channels.some((c) => c.id === tab.broadcaster.id);
  const unsure = !on && !!following.more; // not in the part of a very long list that was fetched
  btn.classList.toggle("on", on);
  btn.setAttribute("aria-pressed", unsure ? "mixed" : String(on));
  const name = tab.broadcaster.name;
  btn.title = btn.ariaLabel = on ? "You follow " + name + ". Open Twitch to unfollow." : unsure ? "Open " + name + " on Twitch to follow or unfollow" : "Follow " + name + " on Twitch";
}

$("follow-btn").addEventListener("click", () => {
  if (!active) return;
  followHandoff = true;
  launchers.window(twitchLinks(active.login).web, "_blank");
});

// Coming back from Twitch after following or unfollowing: refresh the status.
document.addEventListener("visibilitychange", () => {
  if (document.hidden || !followHandoff) return;
  followHandoff = false;
  api("/api/following?fresh=1").then((r) => { if (r.ok) { following = r; followingAt = Date.now(); renderFollowBtn(); } });
});

// ---------- AutoMod queue (moderators) ----------

function renderHeld(tab, ev) {
  const li = el("li", "automod");
  li.dataset.automodId = ev.message_id;
  li.dataset.user = ev.user_id;
  li.dataset.login = ev.user_login || "";
  let why = "Held by AutoMod";
  if (ev.automod && ev.automod.category) why += " · " + ev.automod.category + " (level " + ev.automod.level + ")";
  else if (ev.blocked_term) why += " · blocked term";
  li.appendChild(el("div", "am-head", why));
  const body = el("div", "am-body");
  const name = nameNode({ chatter_user_id: ev.user_id, chatter_user_name: ev.user_name, color: "" });
  body.append(name, document.createTextNode(": "));
  renderFragments(tab, body, ev.message && ev.message.fragments, false);
  li.appendChild(body);
  const actions = el("div", "am-actions");
  const decide = async (allow) => {
    if (actions.contains(document.activeElement)) li.focus({ preventScroll: true }); // (from the keyboard: the buttons stop working now)
    actions.querySelectorAll("button").forEach((b) => (b.disabled = true));
    const r = await api("/api/chat/automod", { msg_id: ev.message_id, allow });
    if (!r.ok) {
      actions.querySelectorAll("button").forEach((b) => (b.disabled = false));
      sysLine(tab, "AutoMod action failed: " + r.error, "err");
    }
  };
  const allow = el("button", "allow small", "Allow");
  allow.type = "button";
  allow.addEventListener("click", () => decide(true));
  const deny = el("button", "deny small", "Deny");
  deny.type = "button";
  deny.addEventListener("click", () => decide(false));
  actions.append(allow, deny);
  li.appendChild(actions);
  append(tab, li, true);
  if (tab !== active) { tab.mentioned = true; updateTabEl(tab); }
  // It expires if nobody decides, so say so when you're looking elsewhere.
  alertFor(tab, { chatter_user_name: ev.user_name, message_id: ev.message_id, message: { text: "Held by AutoMod: " + ((ev.message && ev.message.text) || "") } });
}

function resolveHeld(tab, ev) {
  const li = tab.list.querySelector('.automod[data-automod-id="' + CSS.escape(ev.message_id) + '"]');
  if (!li) return;
  const by = ev.moderator_user_name ? " by " + ev.moderator_user_name : "";
  const label = { approved: "Allowed" + by, denied: "Denied" + by, expired: "Expired (no decision)" }[ev.status] || ev.status;
  li.classList.add("resolved");
  li.querySelector(".am-actions").replaceChildren(el("span", null, label));
}

// ---------- clips and VODs ----------

// A channel's clips and past broadcasts (public data, via the Worker), played in Twitch's own
// embeds or opened on Twitch, plus creating a clip of the live stream (needs the clips:edit
// permission). Clip creation is asynchronous on Twitch's side, so we poll for the new clip.

const BROWSE_MODES = [["clips", "Clips"], ["archive", "Past broadcasts"], ["highlight", "Highlights"], ["upload", "Uploads"], ["schedule", "Schedule"]];
const CLIP_PERIODS = [["all", "All time"], ["month", "This month"], ["week", "This week"], ["day", "Today"]];
const CLIP_SECONDS = [15, 30, 60];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let clipPollMs = 3000;
let clipping = false;
let clipProgress = null; // { tab, state, text }: the clip being created, or how the last one went (outlives the window)
let browse = null; // the open window: { tab, mode, period, sort, items, cursor, done, loading, error, req, player, scroll, view }

const hasScope = (scope) => !!(status && status.twitch && !(status.twitch.missingOptionalScopes || []).includes(scope));

/** Opens the window for the active channel, or (mine) for the clips you made through Yappa. */
function openBrowse(opts = {}) {
  const tab = opts.mine ? null : active;
  if (!opts.mine && (!tab || !tab.broadcaster)) return;
  browse = { tab, mine: !!opts.mine, mode: "clips", period: "all", sort: "time", items: [], cursor: null, done: false, loading: false, error: null, req: 0, player: null, scroll: 0, view: null };
  if (!clipping) clipProgress = null; // an old "Clip created!" or error is no news any more
  show("browse-modal", true);
  renderBrowse();
  loadBrowse(true);
}

function closeBrowse() {
  show("browse-modal", false);
  $("browse-body").replaceChildren(); // also stops a playing embed
  browse = null;
}

/** Loads the first page (reset) or the next one for the current tab and filters. */
async function loadBrowse(reset) {
  const b = browse;
  if (!b) return;
  if (!reset && (b.loading || b.done)) return;
  if (reset) { b.items = []; b.cursor = null; b.done = false; }
  b.error = null;
  b.loading = true;
  const req = ++b.req;
  const had = b.items.length;
  const fromButton = !!document.activeElement && !!document.activeElement.closest("#browse-body .browse-list > .browse-more, #browse-body .browse-list > .browse-note"); // Load more, Try again
  renderBrowse();
  const q = new URLSearchParams();
  let path;
  if (b.mine) {
    path = "/api/my/clips";
  } else if (b.mode === "schedule") {
    path = "/api/schedule";
    q.set("broadcaster_id", b.tab.broadcaster.id);
  } else if (b.mode === "clips") {
    path = "/api/channel/clips";
    q.set("broadcaster_id", b.tab.broadcaster.id);
    q.set("period", b.period);
  } else {
    path = "/api/channel/videos";
    q.set("user_id", b.tab.broadcaster.id);
    q.set("type", b.mode);
    q.set("sort", b.sort);
  }
  const kind = b.mine || b.mode === "clips" ? "clip" : b.mode === "schedule" ? "segment" : "video";
  // A page can be empty with more behind it (clips deleted on Twitch drop out), so look a few pages further.
  for (let page = 0; page < 5; page++) {
    if (b.cursor) q.set("after", b.cursor);
    const r = await api(path + "?" + q);
    if (browse !== b || b.req !== req) return; // closed, or a newer filter owns the list now
    const list = kind === "clip" ? r.clips : kind === "segment" ? r.segments : r.videos;
    b.restart = !!r.restart;
    if (!r.ok || !Array.isArray(list)) { b.error = r.error || "Couldn't load them."; break; }
    b.items.push(...list.map((x) => ({ ...x, kind })));
    b.cursor = r.cursor || null;
    b.done = !r.cursor;
    if (list.length || b.done) break;
  }
  b.loading = false;
  renderBrowse();
  if (!b.player) announce(b.error || (b.items.length ? b.items.length + " listed" : $("browse-body").querySelector(".browse-list").textContent));
  // The button that was pressed is gone: carry on from the first new item.
  if (fromButton && !b.player && b.items[had] && (document.activeElement === document.body || document.activeElement === $("browse-close"))) b.view.cards.get(b.items[had]).querySelector("button")?.focus({ preventScroll: true });
}

const embedParams = (extra) => new URLSearchParams({ ...extra, parent: location.hostname, autoplay: "true" });
const clipEmbedUrl = (id) => "https://clips.twitch.tv/embed?" + embedParams({ clip: id });
const videoEmbedUrl = (id) => "https://player.twitch.tv/?" + embedParams({ video: "v" + id });

function browseSubline(item) {
  const bits = [compactCount(item.views) + " views", since(item.createdAt) + " ago"];
  if (item.kind === "clip") {
    if (item.game) bits.push(item.game);
    bits.push("by " + item.creator);
  }
  return bits.join(" · ");
}

/** Shares a clip or VOD link: the phone's share sheet if there is one, else copies it. */
async function shareItem(item, button) {
  const data = { title: item.title || "Twitch", text: item.title || "", url: item.url };
  if (navigator.share) {
    try { await navigator.share(data); return; } catch (err) {
      if (err && err.name === "AbortError") return; // closed the share sheet: nothing to report
      // Anything else (some Android browsers never finish a share that went to another app and
      // then refuse every later one with InvalidStateError) falls back to copying the link.
    }
  }
  const label = button.dataset.label || (button.dataset.label = button.textContent);
  let said;
  try { await navigator.clipboard.writeText(item.url); said = "Copied!"; } catch { said = "Couldn't copy"; }
  button.textContent = said;
  announce(said);
  clearTimeout(button.labelTimer);
  button.labelTimer = setTimeout(() => { button.textContent = label; }, TEST_TIMING.sayMs || 1500);
}

/** One upcoming (or canceled) stream from a channel's schedule. */
function scheduleRow(item) {
  const row = el("div", "brow sched" + (item.canceled ? " canceled" : ""));
  const when = new Date(item.start);
  const meta = el("div", "bmeta");
  meta.append(
    el("span", "bt", item.title || "Stream"),
    el("span", "bs", when.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + (item.category ? " · " + item.category : "") + (item.recurring ? " · weekly" : "") + (item.canceled ? " · canceled" : "")),
  );
  row.appendChild(meta);
  return row;
}

function browseCard(b, item) {
  if (item.kind === "segment") return scheduleRow(item);
  const row = el("div", "brow" + (item.fresh ? " fresh" : ""));
  const card = el("button", "bcard");
  card.type = "button";
  const thumb = el("span", "bthumb");
  if (item.thumbnail) {
    const img = document.createElement("img");
    img.src = item.thumbnail;
    img.alt = "";
    img.loading = "lazy";
    thumb.appendChild(img);
  }
  const secs = item.kind === "clip" ? item.duration : item.seconds;
  if (secs) thumb.appendChild(el("span", "dur", fmtDuration(secs)));
  const meta = el("span", "bmeta");
  meta.append(el("span", "bt", item.title || "(untitled)"), el("span", "bs", browseSubline(item)));
  card.append(thumb, meta);
  card.addEventListener("click", () => { b.scroll = $("browse-modal").querySelector(".sheet").scrollTop; b.player = item; renderBrowse(); });
  const share = btn("Share", () => shareItem(item, share), "ghost small");
  share.classList.add("bshare");
  share.setAttribute("aria-label", "Share " + (item.title || "this"));
  row.append(card, share);
  return row;
}

/** A control with its label before it. */
function labelled(text, control, id) {
  const l = el("label", null, text);
  l.htmlFor = control.id = id;
  return [l, control];
}

function dropdown(options, value, onChange) {
  const sel = document.createElement("select");
  for (const [v, label] of options) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = label;
    o.selected = v === value;
    sel.appendChild(o);
  }
  sel.addEventListener("change", () => onChange(sel.value));
  return sel;
}

function renderPlayer(b) {
  const item = b.player;
  const frame = document.createElement("iframe");
  frame.className = "browse-player";
  frame.title = item.title || "Twitch video";
  frame.allow = "autoplay; fullscreen";
  frame.allowFullscreen = true;
  frame.src = item.kind === "clip" ? clipEmbedUrl(item.id) : videoEmbedUrl(item.id);
  const open = el("a", "btn small", "Open on Twitch");
  open.href = item.url;
  open.target = "_blank";
  open.rel = "noopener noreferrer";
  const actions = el("div", "browse-actions");
  const share = btn("Share", () => shareItem(item, share), "small");
  actions.append(
    btn("← Back", () => { b.player = null; renderBrowse(); $("browse-modal").querySelector(".sheet").scrollTop = b.scroll; }, "small"),
    share,
    open,
    btn("Put link in chat box", () => { closeBrowse(); insertEmote(item.url); }, "small"),
  );
  return [frame, el("div", "ptitle", item.title || "(untitled)"), el("div", "psub", browseSubline(item)), actions];
}

/** The "clip the live stream" controls: shown above the list when the channel is live. */
function clipControls(b) {
  const box = el("div", "clipper");
  box.appendChild(el("div", "ch", "Create a clip"));
  if (!b.tab.stream) {
    box.appendChild(el("div", "state", "Clips come from the live stream, so this works while #" + b.tab.broadcaster.name + " is live."));
    return box;
  }
  if (!hasScope("clips:edit")) {
    const a = el("a", null, "Reconnect Twitch");
    a.href = "/auth/login";
    const note = el("div", "state");
    note.append(a, " to let Yappa create clips for you (one-time permission).");
    box.appendChild(note);
    return box;
  }
  const title = document.createElement("input");
  title.type = "text";
  title.placeholder = defaultClipTitle(b.tab) ? "Title (blank: the stream's title)" : "Title (optional)";
  title.maxLength = 100;
  title.id = "clip-title";
  title.setAttribute("aria-label", "Clip title");
  title.value = b.clipTitle || "";
  title.addEventListener("input", () => { b.clipTitle = title.value; });
  const lens = el("div", "lens");
  for (const s of CLIP_SECONDS) {
    const bt = btn("Clip last " + s + "s", () => createClip(b.tab, s, title.value.trim()), "small");
    bt.dataset.seconds = String(s);
    lens.appendChild(bt);
  }
  const post = document.createElement("input");
  post.type = "checkbox";
  post.checked = !!settings.postClips;
  post.id = "clip-post";
  post.addEventListener("change", () => { settings.postClips = post.checked; saveSettings(); });
  const postLabel = el("label", "clip-post");
  postLabel.append(post, " Post the link in chat when it's ready");
  const state = el("div", "state");
  box.append(title, lens, postLabel, state);
  // One clip at a time, whichever channel it's of.
  box.update = () => {
    const p = clipProgress, here = p && p.tab === b.tab;
    for (const bt of lens.children) bt.disabled = clipping;
    state.className = "state " + (here && p.state === "error" ? "err" : here && p.state === "done" ? "ok" : "");
    state.textContent = here ? p.text : p && clipping ? "A clip of #" + p.tab.broadcaster.name + " is being created. You can make another when it's done." : "";
    state.hidden = !state.textContent;
  };
  return box;
}

/** Makes `parent` hold exactly these nodes, leaving the ones already there in place: a node that is moved loses focus. */
function setChildren(parent, nodes) {
  const keep = new Set(nodes);
  for (const n of [...parent.childNodes]) if (!keep.has(n)) n.remove();
  nodes.forEach((n, i) => { if (parent.childNodes[i] !== n) parent.insertBefore(n, parent.childNodes[i] || null); });
}

/** Draws the window. It runs on every clip status change and loaded page, so whatever hasn't changed stays the same node. */
function renderBrowse() {
  const b = browse;
  if (!b) return;
  const sheet = $("browse-modal").querySelector(".sheet");
  const scroll = sheet.scrollTop;
  $("browse-title").textContent = b.mine ? "Your clips" : "Clips & VODs: " + b.tab.broadcaster.name;
  const body = $("browse-body");
  const v = b.view = b.view || { playing: null, clipper: null, clipperFor: "", tabs: null, filter: null, filterFor: "", note: null, list: el("div", "browse-list"), cards: new Map() };
  if (b.player) {
    if (v.playing === b.player) return; // already on: a new player would start over
    v.playing = b.player;
    const had = body.contains(document.activeElement);
    body.replaceChildren(...renderPlayer(b));
    if (had) body.querySelector(".browse-actions button").focus({ preventScroll: true }); // Back
    sheet.scrollTop = 0;
    return;
  }
  const watched = body.contains(document.activeElement) ? v.playing : null;
  v.playing = null;

  if (b.mine) {
    v.note = v.note || el("div", "browse-note", "Clips you made with Yappa, newest first. Twitch doesn't let apps list clips made elsewhere, so clips you made on Twitch itself aren't here.");
  } else {
    const clipperFor = (b.tab.stream ? "live" : "offline") + hasScope("clips:edit");
    if (v.clipperFor !== clipperFor) { v.clipperFor = clipperFor; v.clipper = clipControls(b); }
    v.clipper.update?.();
    if (!v.tabs) {
      v.tabs = el("div", "browse-tabs seg");
      v.tabs.setAttribute("role", "group");
      v.tabs.setAttribute("aria-label", "What to show");
      for (const [mode, label] of BROWSE_MODES) {
        const t = btn(label, () => { if (b.mode !== mode) { b.mode = mode; loadBrowse(true); } }, "ghost small");
        t.dataset.mode = mode;
        v.tabs.appendChild(t);
      }
    }
    for (const t of v.tabs.children) setPressed(t, t.dataset.mode === b.mode);
    if (v.filterFor !== b.mode) {
      v.filterFor = b.mode;
      const filter = v.filter = el("div", "browse-filter");
      if (b.mode === "schedule") {
        filter.append("Upcoming streams, in your time zone");
      } else if (b.mode === "clips") {
        filter.append(...labelled("Most viewed from", dropdown(CLIP_PERIODS, b.period, (p) => { b.period = p; loadBrowse(true); }), "browse-period"));
      } else {
        filter.append(...labelled("Sort", dropdown([["time", "Newest"], ["views", "Most viewed"]], b.sort, (o) => { b.sort = o; loadBrowse(true); }), "browse-sort"));
      }
    }
  }

  const old = v.cards;
  v.cards = new Map(b.items.map((item) => [item, old.get(item) || browseCard(b, item)]));
  const parts = [...v.cards.values()];
  if (b.loading) parts.push(el("div", "browse-note", "Loading…"));
  else if (b.error) {
    const note = el("div", "browse-note", b.error + " ");
    note.appendChild(btn("Try again", () => loadBrowse(b.restart || !b.items.length), "small"));
    parts.push(note);
  } else if (!b.done) {
    if (!b.items.length) parts.push(el("div", "browse-note", "Nothing on these pages, but there are more."));
    const more = btn("Load more", () => loadBrowse(false), "ghost small");
    more.classList.add("browse-more");
    parts.push(more);
  } else if (!b.items.length) parts.push(el("div", "browse-note", b.mine ? "You haven't made any clips with Yappa yet." : b.mode === "schedule" ? "No streams scheduled." : "Nothing here yet."));
  setChildren(v.list, parts);
  setChildren(body, b.mine ? [v.note, v.list] : [v.clipper, v.tabs, v.filter, v.list]);
  if (watched) v.cards.get(watched)?.querySelector("button")?.focus({ preventScroll: true }); // back from the player
  sheet.scrollTop = scroll;
}

/** Asks Twitch for a clip of the last stretch of the live stream, then waits for it to appear. */
/** What a clip gets named when you give no title: the stream's current title (Twitch allows 100 characters). */
function defaultClipTitle(tab) {
  const t = tab && tab.stream && tab.stream.title;
  // Counted the way the Worker counts it (an emoji is two), without cutting an emoji in half.
  let out = "";
  for (const c of (t || "").replace(/\s+/g, " ").trim()) { if (out.length + c.length > 100) break; out += c; }
  return out.trimEnd();
}

async function createClip(tab, seconds, title) {
  if (clipping) return;
  title = title || defaultClipTitle(tab);
  clipping = true;
  const state = (s, text) => { clipProgress = { tab, state: s, text }; renderBrowse(); if (browse && browse.tab === tab) announce(text); };
  state("creating", "Creating a " + seconds + "-second clip…");
  const r = await api("/api/clips/create", { broadcaster_id: tab.broadcaster.id, duration: seconds, title: title || undefined });
  if (!r.ok) {
    clipping = false;
    const why = r.needsScope ? "Reconnect Twitch to allow clipping." : r.error;
    state("error", why);
    if (!browse || browse.tab !== tab) sysLine(tab, "Couldn't create the clip: " + why, "err");
    return;
  }
  state("waiting", "Twitch is publishing your clip…");
  // Twitch says to treat a clip that hasn't shown up after about a minute as failed.
  let clip = null;
  for (let i = 0; i < 20 && !clip; i++) {
    await sleep(i === 0 ? Math.min(2000, clipPollMs) : clipPollMs);
    const g = await api("/api/chat/clip?id=" + encodeURIComponent(r.id));
    if (g.ok && g.clip) clip = g.clip;
  }
  if (!clip) {
    clipping = false;
    state("error", "Your clip didn't show up. Twitch may still be processing it, or it failed.");
    sysLine(tab, "The clip didn't show up on Twitch. It may still be processing, or it failed.", "err");
    return;
  }
  clipCache.set(clip.id, { promise: Promise.resolve(clip), expires: Infinity });
  // Post the link to the channel's chat, if that's switched on. Only now, so the link works when it appears.
  let posted = null; // null = not asked to, true = sent, string = why it wasn't
  if (settings.postClips) {
    const sent = await sendChat(tab, clip.url);
    posted = sent.ok ? true : sent.error || "unknown error";
    if (sent.ok && status && status.cycle && status.cycle.enabled) refreshStatus({ changed: true });
  }
  clipping = false;
  state(posted === null || posted === true ? "done" : "error",
    posted === true ? "Clip created, and its link is posted in chat." : posted === null ? "Clip created!" : "Clip created, but its link wasn't posted: " + posted);
  announceClip(tab, clip, r.editUrl, posted);
  if (browse && browse.tab === tab) {
    if (browse.mode === "clips") browse.items.unshift({ ...clip, kind: "clip", fresh: true });
    renderBrowse();
  }
}

/** Puts the new clip in the chat (so it isn't lost if the window was closed), with what you'd do next. */
function announceClip(tab, clip, editUrl, posted) {
  const li = el("li", "notice clip-made");
  li.appendChild(el("div", "sysmsg", "Clip created" + (posted === true ? " and posted in chat" : "")));
  // The posted message gets its own clip card in chat, so skip a second copy of it here.
  if (posted !== true) li.appendChild(clipCardEl(clip));
  if (typeof posted === "string") li.appendChild(el("div", "sys err", "Couldn't post the link in chat: " + posted));
  const row = el("div", "raid-actions");
  if (editUrl) {
    const edit = el("a", "btn small", "Edit on Twitch");
    edit.href = editUrl;
    edit.target = "_blank";
    edit.rel = "noopener noreferrer";
    row.appendChild(edit);
  }
  row.appendChild(btn("Put link in chat box", () => insertEmote(clip.url), "small"));
  const share = btn("Share", () => shareItem(clip, share), "small ghost");
  row.appendChild(share);
  li.appendChild(row);
  append(tab, li, false);
}

$("clips-btn").addEventListener("click", openBrowse);
$("browse-close").addEventListener("click", closeBrowse);
$("browse-modal").addEventListener("click", (e) => { if (e.target === $("browse-modal")) closeBrowse(); });

// ---------- search / filter ----------

let filterText = "";

/** What a search looks through: the line's text and its emotes' names, not the buttons every line carries. */
function searchText(node) {
  if (node.nodeType === Node.TEXT_NODE) return node.data;
  if (node.nodeType !== Node.ELEMENT_NODE || node.matches(".actions, .raid-actions, .am-actions")) return "";
  if (node.matches(".emote-wrap img")) return node.alt;
  let text = "";
  for (const n of node.childNodes) if (!(n.classList && n.classList.contains("ignored"))) text += searchText(n); // (a hidden person's quoted words)
  return text;
}

function filterNode(node) {
  if (!filterText) { node.classList.remove("filtered"); return; }
  const from = /^from:@?(\S+)\s*(.*)$/i.exec(filterText);
  const login = (node.dataset && node.dataset.login) || "";
  const text = searchText(node).toLowerCase();
  let ok;
  if (from) ok = login.startsWith(from[1].toLowerCase()) && (!from[2] || text.includes(from[2].toLowerCase()));
  else ok = text.includes(filterText.toLowerCase());
  node.classList.toggle("filtered", !ok);
}

/** "Search earlier" offers one more page of history while a search is open and there is more. */
function updateSearchOlder() {
  const t = active;
  show("search-older", !!(filterText && t && settings.history === true && !t.historyDone && t.historyBefore && t.list.childElementCount < keepRows()));
}

/** Says how many lines you can see. */
function countMatches() {
  clearTimeout(searchCountTimer);
  searchCountTimer = 0;
  if (!active || !filterText) { $("search-count").textContent = ""; return; }
  let shown = 0;
  for (const n of active.list.children) if (!n.matches(".filtered, .ignored, .history-divider, .history-loading")) shown++;
  $("search-count").textContent = shown + " match" + (shown === 1 ? "" : "es");
}

let searchCountTimer = 0;
/** Lines came, went or were hidden while a search is open: count again shortly (at most a few times a second). */
function updateSearchCount() {
  if (filterText && !searchCountTimer) searchCountTimer = setTimeout(countMatches, 250);
}

function applyFilter() {
  // Only the visible list: another tab re-filters itself when it's activated.
  if (!active || !filterText) {
    if (active) for (const n of active.list.children) n.classList.remove("filtered");
    countMatches();
    updateSearchOlder();
    return;
  }
  updateSearchOlder();
  for (const n of active.list.children) filterNode(n);
  settleRow(active);
  countMatches();
  scrollToBottom(active);
}

$("search-btn").addEventListener("click", () => {
  const bar = $("searchbar");
  bar.hidden = !bar.hidden;
  if (!bar.hidden) $("search").focus();
  else { $("search").value = ""; filterText = ""; applyFilter(); }
});
$("search-older").addEventListener("click", async () => {
  const t = active;
  if (!t) return;
  $("search-older").disabled = true;
  await loadOlder(t);
  $("search-older").disabled = false;
  // The older lines were filtered as they were added; don't scroll away from them.
  updateSearchOlder();
  countMatches();
});
let searchSaidTimer = null;
$("search").addEventListener("input", () => {
  filterText = $("search").value.trim();
  applyFilter();
  clearTimeout(searchSaidTimer); // (said once you pause)
  searchSaidTimer = setTimeout(() => { if (filterText) announce($("search-count").textContent); }, 700);
});
$("search").addEventListener("keydown", (e) => { if (e.key === "Escape") $("search-close").click(); });
$("search-close").addEventListener("click", () => {
  const inside = $("searchbar").contains(document.activeElement);
  $("search").value = ""; filterText = ""; applyFilter(); show("searchbar", false);
  if (inside) $("search-btn").focus();
});

// ---------- sheet (user cards, settings) ----------

function openSheet(...children) {
  $("sheet-body").replaceChildren(...children);
  show("sheet", true);
}
function closeSheet() { show("sheet", false); $("sheet-body").replaceChildren(); }

// Keyboard and screen-reader behaviour of the windows (this sheet, Clips & VODs, Twitch's chat): focus moves in
// when one opens, Tab stays inside, Escape closes the top one, and closing it returns focus to where you were.
// Everything behind is inert: a Tab trap can't see keys pressed inside a Twitch iframe. show() calls the hook, so
// by the time show(id, false) returns the page takes focus again.
const openDialogs = []; // oldest first; the last is on top
const topDialog = () => openDialogs[openDialogs.length - 1];
const focusable = (n) => !!n && n !== document.body && n.isConnected && !n.disabled && n.getClientRects().length > 0;

function manageDialog(id, closeId, close) {
  const backdrop = $(id), box = backdrop.querySelector(".sheet"), closeBtn = $(closeId);
  let opener = null;
  const relabel = () => { // (the others are named by aria-labelledby)
    if (box.hasAttribute("aria-labelledby")) return;
    const h = box.querySelector("h2"), name = h ? h.textContent : "Panel";
    if (box.getAttribute("aria-label") !== name) box.setAttribute("aria-label", name);
  };
  const enter = () => closeBtn.focus({ preventScroll: true });
  // (the contents of a closed <details> still report layout boxes, but can't be tabbed to)
  const inClosedDetails = (n) => { for (let p = n.parentElement; p && p !== box; p = p.parentElement) if (p.tagName === "DETAILS" && !p.open && !(n.tagName === "SUMMARY" && n.parentElement === p)) return true; return false; };
  const dialog = {
    backdrop, box, close, enter,
    stops: () => [...box.querySelectorAll("button, a[href], input, select, textarea, summary, iframe, [tabindex]")]
      .filter((n) => (n.tabIndex >= 0 || n.tagName === "SUMMARY") && focusable(n) && !inClosedDetails(n)),
  };
  dialogHooks[id] = (on) => {
    const at = openDialogs.indexOf(dialog);
    if (on) {
      relabel();
      if (at >= 0 && topDialog() === dialog) return;
      if (at >= 0) openDialogs.splice(at, 1); else opener = document.activeElement;
      openDialogs.push(dialog);
      stackDialogs();
      enter();
    } else if (at >= 0) {
      const mine = !focusable(document.activeElement) || box.contains(document.activeElement); // (else something on top of it has the focus)
      openDialogs.splice(at, 1);
      stackDialogs();
      if (mine) giveBack(opener);
      opener = null;
    }
  };
  // New content in an open window: its name may have changed, and what had the focus may be gone.
  new MutationObserver(() => {
    if (backdrop.hidden) return;
    relabel();
    if (topDialog() === dialog && (!document.activeElement || document.activeElement === document.body)) enter();
  }).observe(box, { childList: true, subtree: true });
}

function stackDialogs() {
  openDialogs.forEach((d, i) => { d.backdrop.style.zIndex = String(50 + i); d.backdrop.inert = i < openDialogs.length - 1; });
  for (const n of [document.querySelector(".app"), $("focus-exit")]) n.inert = openDialogs.length > 0;
}

function giveBack(opener) {
  const under = topDialog();
  let to = opener;
  // A menu item that closed itself, or a message that went away, can't take it.
  if (!focusable(to)) to = to && to.closest(".msg") && active && focusable(active.row) ? active.row : $("profile-btn");
  if (under && !under.box.contains(to)) { under.enter(); return; }
  // (not into the message box on a phone: that would pop the keyboard up)
  if (!(coarse && to.isContentEditable)) to.focus({ preventScroll: true });
}

manageDialog("sheet", "sheet-close", closeSheet);
manageDialog("browse-modal", "browse-close", closeBrowse);
manageDialog("embed-modal", "embed-close", hideChatEmbed);
document.addEventListener("keydown", (e) => {
  const d = topDialog();
  if (!d) return;
  if (e.key === "Escape") { d.close(); return; }
  if (e.key !== "Tab") return;
  const at = document.activeElement, inside = d.box.contains(at);
  if (!inside && focusable(at)) return; // something on top of it (the quick switcher)
  const list = d.stops(), first = list[0], last = list[list.length - 1];
  if (e.shiftKey ? !inside || at === first : !inside || at === last) { (e.shiftKey ? last : first).focus(); e.preventDefault(); }
});
$("sheet-close").addEventListener("click", closeSheet);
$("sheet").addEventListener("click", (e) => { if (e.target === $("sheet")) closeSheet(); });

/** `name` is what a screen reader says where the label alone doesn't tell (which "Remove"?). Start it with the label: people who speak to their device say what they see. */
function btn(label, onClick, cls, name) {
  const b = el("button", cls || "ghost", label);
  b.type = "button";
  if (name) b.setAttribute("aria-label", name);
  b.addEventListener("click", onClick);
  return b;
}

// ---------- user cards ----------

const MAX_TIMEOUT = 1209600; // Twitch's limit: 14 days
const DEFAULT_TIMEOUTS = [60, 600, 3600, 86400];

/** The moderator's quick timeout lengths, the length the message menu uses, and their ban/timeout reasons (checked, so a bad saved value can't break the card). */
function modPresets() {
  const p = settings.modPresets || {};
  const ok = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_TIMEOUT;
  const timeouts = (Array.isArray(p.timeouts) ? p.timeouts : []).filter(ok).slice(0, 8);
  const list = timeouts.length ? timeouts : DEFAULT_TIMEOUTS;
  return {
    timeouts: list,
    messageTimeout: ok(p.messageTimeout) ? p.messageTimeout : 600,
    reasons: (Array.isArray(p.reasons) ? p.reasons : []).filter((r) => typeof r === "string" && r.trim()).slice(0, 12).map((r) => r.trim().slice(0, 100)),
  };
}

/** 90 → "90s", 600 → "10m", 86400 → "1d". */
function fmtTimeoutLength(secs) {
  for (const [unit, n] of [["w", 604800], ["d", 86400], ["h", 3600], ["m", 60]]) if (secs % n === 0) return secs / n + unit;
  return secs + "s";
}

/** What a badge means, in words. Twitch's own description is usually just its title, so the common ones are spelled out. */
function badgeMeaning(tab, setId, id, info) {
  const chan = tab.broadcaster ? tab.broadcaster.name : tab.login;
  const n = Number(id);
  const count = (x) => Number.isFinite(x) ? x.toLocaleString() : id;
  switch (setId) {
    case "broadcaster": return "The owner of this channel.";
    case "moderator": return "Moderates this chat: can delete messages and time out or ban people.";
    case "lead_moderator": return "A lead moderator: moderates this chat and can manage its other moderators.";
    case "vip": return "A VIP: someone the streamer picked to recognise.";
    case "staff": return "Works at Twitch.";
    case "admin": return "A Twitch administrator.";
    case "global_mod": return "A Twitch global moderator: moderates across Twitch.";
    case "partner": return "A verified Twitch Partner.";
    case "turbo": return "Has Twitch Turbo (an ad-free subscription).";
    case "premium": return "Has Prime Gaming, Twitch's perk with Amazon Prime.";
    case "founder": return "One of the first people to subscribe to " + chan + " (a Founder).";
    case "subscriber": {
      const tier = n >= 1000 ? Math.floor(n / 1000) : 1, months = n >= 1000 ? n % 1000 : n;
      return "Subscribed to " + chan + " (Tier " + tier + "). The badge shows " + (months ? months + " month" + (months === 1 ? "" : "s") : "a new subscriber") + " of subscription.";
    }
    case "bits": return "Has cheered " + count(n) + " Bits in " + chan + "'s chat in total.";
    case "bits-leader": return "On the Bits leaderboard for " + chan + ": rank " + id + ".";
    case "sub-gifter": return "Has gifted " + count(n) + " subscription" + (n === 1 ? "" : "s") + " in " + chan + "'s channel.";
    case "sub-gift-leader": return "On the gifted-subs leaderboard for " + chan + ": rank " + id + ".";
    case "hype-train": return "Took part in a Hype Train in this channel.";
    case "predictions": return "Took part in a Channel Points Prediction in this channel.";
    default: {
      const d = info && info.description && info.description !== info.title ? info.description : "";
      return d || "";
    }
  }
}

function badgeRows(tab, badges) {
  const rows = [];
  for (const b of badges) {
    const info = tab.badges[b.set_id + "/" + b.id];
    const row = el("div", "card-badge");
    if (info) {
      const img = el("img", "badge");
      img.src = info.url;
      img.alt = "";
      row.appendChild(img);
    }
    const text = el("div");
    text.appendChild(el("div", "cb-title", info ? info.title : b.set_id.replace(/[-_]+/g, " ")));
    const meaning = badgeMeaning(tab, b.set_id, b.id, info);
    if (meaning) text.appendChild(el("div", "hint", meaning));
    row.appendChild(text);
    rows.push(row);
  }
  return rows;
}

async function openUserCard(tab, u) {
  const head = el("div", "card-head");
  const avatar = document.createElement("img");
  avatar.alt = "";
  const names = el("div");
  const nm = el("h2", "card-name name", u.name); // (the heading names the dialog)
  if (u.color) paintName(nm, u.color);
  names.append(nm, el("div", "hint", "@" + (u.login || u.name.toLowerCase())));
  head.append(avatar, names);

  const meta = el("div", "card-meta", "Loading…");
  const desc = el("div", "card-desc");

  const actions = el("div", "card-actions");
  actions.appendChild(btn("@ Mention", () => { closeSheet(); insertEmote("@" + mentionName(u.login, u.name)); }));
  // Someone hidden only by your Twitch block list has the Unblock button instead: ignoring changes nothing for them.
  const ignored = settings.hidden.some((h) => h.id === u.id);
  if (ignored || !isHidden(u.id)) actions.appendChild(btn(ignored ? "Unignore" : "Ignore", () => { setHidden(u, !ignored); closeSheet(); }));
  const login = u.login || u.name;
  const hl = userRule(login);
  actions.appendChild(btn(hl ? "Stop highlighting" : "Highlight", () => {
    if (hl) settings.rules = settings.rules.filter((r) => r !== hl);
    else settings.rules.push({ phrase: "", user: normLogin(login) });
    saveSettings();
    closeSheet();
    if (active) sysLine(active, (hl ? "No longer highlighting " : "Highlighting ") + u.name + ".");
  }));
  const isMe = me && u.id === me.userId;
  const isBroadcaster = tab.broadcaster && u.id === tab.broadcaster.id;
  if (tab.isMod && !isMe && !isBroadcaster) {
    const presets = modPresets();
    let reason = "";
    if (presets.reasons.length) {
      const pick = dropdown([["", "Reason: none"], ...presets.reasons.map((r) => [r, r])], "", (v) => { reason = v; });
      pick.className = "reason-select";
      pick.setAttribute("aria-label", "Reason for a timeout or ban");
      actions.appendChild(pick);
    }
    for (const secs of presets.timeouts) {
      actions.appendChild(btn("Timeout " + fmtTimeoutLength(secs), () => { modAction(tab, { action: "timeout", user_id: u.id, login: u.login, duration: secs, ...(reason ? { reason } : {}) }); closeSheet(); }));
    }
    actions.appendChild(btn("Unban", () => { modAction(tab, { action: "unban", user_id: u.id, login: u.login }); closeSheet(); }));
    actions.appendChild(btn("Ban", () => {
      if (confirm("Ban " + u.name + " from #" + tab.broadcaster.name + "?")) { modAction(tab, { action: "ban", user_id: u.id, login: u.login, ...(reason ? { reason } : {}) }); closeSheet(); }
    }, "stop"));
  }

  for (const b of window.toolsUserCardActions?.(tab, u) || []) actions.appendChild(b);

  // Their recent messages in this tab.
  const msgs = el("ul", "card-msgs");
  const theirs = [...tab.list.querySelectorAll('.msg[data-user="' + CSS.escape(u.id) + '"]')].slice(-20).reverse();
  for (const li of theirs) {
    const row = el("li");
    const time = li.querySelector(".time");
    row.appendChild(el("span", "time", time ? time.textContent : ""));
    const body = li.querySelector(".body");
    if (body) row.appendChild(withoutStops(body.cloneNode(true)));
    if (li.classList.contains("deleted")) row.appendChild(el("span", "hint", " (deleted)"));
    msgs.appendChild(row);
  }
  const badgeBox = (u.badges || []).length ? el("div", "card-badges") : null;
  if (badgeBox) badgeBox.append(el("h3", null, "Badges"), ...badgeRows(tab, u.badges));
  openSheet(head, meta, ...(badgeBox ? [badgeBox] : []), desc, actions, el("h3", null, "Recent messages here (" + theirs.length + ")"), theirs.length ? msgs : el("div", "hint", "None in this session."));

  let r;
  if (tab.broadcaster) r = await api("/api/chat/user?broadcaster_id=" + encodeURIComponent(tab.broadcaster.id) + "&user_id=" + encodeURIComponent(u.id));
  else { // the channel hasn't joined (yet), so only what's public about them
    r = u.profile ? { ok: true, user: u.profile } : await api("/api/lookup/user?login=" + encodeURIComponent(login));
    if (r.ok) r.user = { profile_image_url: r.user.avatar, created_at: r.user.createdAt, broadcaster_type: r.user.type, description: r.user.about };
  }
  if (!r.ok) { meta.textContent = r.error; return; }
  if (r.user.profile_image_url) avatar.src = r.user.profile_image_url;
  meta.replaceChildren(el("div", null, "Account created " + new Date(r.user.created_at).toLocaleDateString() + " (" + since(r.user.created_at) + " ago)"));
  if (r.followedAt) meta.appendChild(el("div", null, "Following since " + new Date(r.followedAt).toLocaleDateString() + " (" + since(r.followedAt) + ")"));
  else if (r.followedAt === null) meta.appendChild(el("div", null, "Not following"));
  if (r.user.broadcaster_type) meta.appendChild(el("div", null, r.user.broadcaster_type[0].toUpperCase() + r.user.broadcaster_type.slice(1)));
  desc.textContent = r.user.description || "";
}

// ---------- hidden users ----------

const blockedIds = new Set();   // your Twitch block list (filled by tools.js)
function isHidden(id) { return settings.hidden.some((h) => h.id === id) || (settings.syncBlocks !== false && blockedIds.has(id)); }

/** Re-applies the ignore and block lists to what's on screen (what a mute filter hid stays hidden). */
function refreshHidden() {
  document.querySelectorAll(".msg[data-user], .user-text[data-user], .quote[data-user]").forEach((n) => n.classList.toggle("ignored", isHidden(n.dataset.user) || !!n.dataset.muted));
  if (active && filterText) for (const n of active.list.children) filterNode(n); // (a search only finds what you can see)
  for (const t of tabs.values()) settleRow(t);
  updateSearchCount();
}

function setHidden(u, hide) {
  settings.hidden = settings.hidden.filter((h) => h.id !== u.id);
  if (hide) settings.hidden.push({ id: u.id, name: u.name });
  saveSettings();
  refreshHidden();
  if (active) sysLine(active, (hide ? "Ignoring " : "No longer ignoring ") + u.name + (!hide && isHidden(u.id) ? ", but they stay hidden because they're on your Twitch block list." : "."));
}

// ---------- highlights, notifications, sound ----------

const phraseRegexes = new Map(); // phrase -> RegExp (checked for every message, so compile once)

/** Whole-word/phrase, case-insensitive. */
function containsPhrase(text, phrase) {
  let re = phraseRegexes.get(phrase);
  if (!re) {
    const esc = phrase.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    re = new RegExp("(^|[^\\p{L}\\p{N}_])" + esc + "($|[^\\p{L}\\p{N}_])", "iu");
    if (phraseRegexes.size > 200) phraseRegexes.clear();
    phraseRegexes.set(phrase, re);
  }
  return re.test(text || "");
}

/** What to type to @mention someone: their display name, unless it isn't their login (localized names). */
function mentionName(login, name) {
  return login && (!name || name.toLowerCase() !== login) ? login : name;
}

function normLogin(u) { return String(u || "").trim().replace(/^@/, "").toLowerCase(); }

/** Highlight rules: a phrase, a user, or a phrase only when that user says it. */
/** This channel's own overrides of the global alert and mute settings (see "Settings for this channel"). */
function chanSetting(login) { return (settings.channels && settings.channels[login]) || {}; }

const NOTE_COLORS = ["#ff4d4d", "#ff9f1a", "#f2d600", "#2ecc71", "#3aa0ff", "#b36bff"];
const NOTE_COLOR_NAMES = ["Red", "Orange", "Yellow", "Green", "Blue", "Purple"];

/** Your private label for someone, shown after their name wherever they chat. */
function userTag(id) {
  const n = settings.notes && settings.notes[id];
  if (!n || !(n.label || n.note)) return null;
  const t = el("span", "user-tag", n.label || "note");
  if (n.color) {
    t.style.setProperty("--tag", n.color);
    const back = luminance(rgba(n.color).slice(0, 3));
    if (contrast(back, 0) > contrast(back, 1)) t.classList.add("dark-text");
  }
  t.title = n.note || n.label;
  return t;
}

function refreshUserTags(id) {
  document.querySelectorAll('.msg[data-user="' + CSS.escape(id) + '"]').forEach((li) => {
    li.querySelectorAll(".user-tag").forEach((n) => n.remove());
    const t = userTag(id), nm = li.querySelector(".name");
    if (t && nm) nm.after(t);
  });
}

/** Well-known chat bots, hidden by "Hide bots". Names you want gone beyond these go on the ignore list. */
const KNOWN_BOTS = new Set(["nightbot", "streamelements", "streamlabs", "moobot", "fossabot", "wizebot", "soundalerts", "sery_bot", "pokemoncommunitygame"]);
const muteRegexes = new Map();

/** A mute entry is a plain word or phrase (whole words, any case) or /pattern/flags. Null if it isn't valid. */
function muteMatcher(entry) {
  if (muteRegexes.has(entry)) return muteRegexes.get(entry);
  let re = null;
  const m = /^\/(.+)\/([a-z]*)$/.exec(entry);
  try {
    if (m) re = new RegExp(m[1], m[2].replace(/[^imsu]/g, "") || "i");
    else if (entry.trim()) re = new RegExp("(^|[^\\p{L}\\p{N}_])" + entry.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+") + "($|[^\\p{L}\\p{N}_])", "iu");
  } catch { re = null; }
  if (muteRegexes.size > 200) muteRegexes.clear();
  muteRegexes.set(entry, re);
  return re;
}

/** Messages the mute filters hide (never your own). */
function isMuted(ev, channel) {
  const mute = settings.mute;
  if (!mute || (me && ev.chatter_user_id === me.userId)) return false;
  const text = (ev.message && ev.message.text) || "";
  if (mute.bots && KNOWN_BOTS.has(normLogin(ev.chatter_user_login))) return true;
  if (mute.commands && /^\s*!\w/.test(text)) return true;
  return [...(mute.words || []), ...(chanSetting(channel).muteWords || [])].some((w) => { const re = muteMatcher(w); return re && re.test(text); });
}

function matchesHighlight(ev) {
  const login = normLogin(ev.chatter_user_login || ev.chatter_user_name);
  return settings.rules.some((r) =>
    (r.phrase || r.user) &&
    (!r.user || normLogin(r.user) === login) &&
    (!r.phrase || containsPhrase(ev.message.text, r.phrase)));
}

function userRule(login) { return settings.rules.find((r) => !r.phrase && normLogin(r.user) === normLogin(login)); }

let audioCtx = null;
let pingedAt = 0, chimeAt = -1;
function ping() {
  if (Date.now() - pingedAt < 1000) return; // a burst (many AutoMod holds at once) is one chime
  pingedAt = Date.now();
  try {
    audioCtx = audioCtx || new AudioContext();
    wakeAudio();
    const t = audioCtx.currentTime;
    if (t === chimeAt) return; // the clock stands still while sound is blocked: one chime is already waiting
    chimeAt = t;
    for (const [f, at] of [[880, 0], [1320, 0.09]]) {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + at);
      g.gain.exponentialRampToValueAtTime(0.15, t + at + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.18);
      o.connect(g).connect(audioCtx.destination);
      o.start(t + at);
      o.stop(t + at + 0.2);
    }
  } catch {}
}
/** Audio starts suspended before the first tap, and a phone call can interrupt it later. (Not awaited: it may never settle.) */
function wakeAudio() {
  if (audioCtx && audioCtx.state !== "running") audioCtx.resume().catch(() => {});
}
// Browsers only allow audio after a user gesture, so every one is a chance to unlock it.
function unlockAudio() {
  if (!settings.sound && !Object.values(settings.channels || {}).some((c) => c && c.sound === "on")) return;
  try { audioCtx = audioCtx || new AudioContext(); wakeAudio(); } catch {}
}
for (const type of ["pointerup", "click", "keydown"]) document.addEventListener(type, unlockAudio);

// The page has the versioned address, which the browser keeps; without its ?v= the icon is downloaded for every notification.
const NOTIFY_ICON = document.querySelector("header h1 img").src;

/** Returns whether you know now: you were looking at the channel, or were alerted. */
function alertFor(tab, ev) {
  const away = document.hidden || tab !== active;
  if (!away) return true;
  const cs = chanSetting(tab.login);
  const sound = cs.sound === "on" || (cs.sound !== "off" && settings.sound);
  if (sound) ping();
  if (!(cs.notify === "on" || (cs.notify !== "off" && settings.notify)) || typeof Notification === "undefined" || Notification.permission !== "granted") return sound;
  const title = ev.chatter_user_name + " in #" + (tab.broadcaster ? tab.broadcaster.name : tab.login);
  const opts = { body: ev.message.text, tag: ev.message_id, icon: NOTIFY_ICON, data: { tab: tab.login } };
  // Android requires notifications to come from the service worker.
  if (navigator.serviceWorker && navigator.serviceWorker.controller) {
    navigator.serviceWorker.ready.then((reg) => reg.showNotification(title, opts)).catch(() => {});
  } else {
    try { new Notification(title, opts).onclick = () => { window.focus(); openTab(tab.login); }; } catch {}
  }
  return true;
}

if (navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data && e.data.type === "open-tab" && e.data.tab) openTab(e.data.tab);
  });
}

// ---------- color cycling for messages sent from other apps ----------

// Messages sent from here already advance the color server-side. For our own messages
// that arrive without having been sent from this app (e.g. the official Twitch app),
// ask the server for the next color. Wait for in-flight sends so we can tell them apart.
let bumpDelayMs = TEST_TIMING.bump || 1500;
function maybeBumpColor(messageId) {
  if (!status || !status.cycle || !status.cycle.enabled) return;
  setTimeout(async () => {
    await Promise.all([...inflightSends]);
    if (sentIds.has(messageId)) return;
    const r = await api("/api/cycle/bump", { message_id: messageId });
    if (r.ok && status) { status.cycle = r.cycle; renderCycle(r.cycle); }
  }, bumpDelayMs);
}

// ---------- settings ----------

// ---------- account menu (your picture in the corner) ----------

/** Shows your Twitch picture (or your initial until it loads, or if it can't) on the account button. */
function renderAccount() {
  const tw = status && status.twitch;
  if (!tw) return;
  const name = tw.displayName || tw.login;
  $("profile-btn").title = "Account: " + name;
  $("avatar-letter").textContent = (name[0] || "?").toUpperCase();
  const img = $("avatar-img");
  img.hidden = true;
  if (tw.avatar) {
    img.onload = () => { img.hidden = false; };
    img.onerror = () => { img.hidden = true; };
    if (img.getAttribute("src") !== tw.avatar) img.src = tw.avatar;
    else img.hidden = !img.complete || !img.naturalWidth;
  }
}

function closeAccountMenu() {
  show("account-menu", false);
  $("profile-btn").setAttribute("aria-expanded", "false");
}

function toggleAccountMenu() {
  const menu = $("account-menu");
  if (!menu.hidden) { closeAccountMenu(); return; }
  const tw = status && status.twitch;
  if (!tw) return;
  const who = el("div", "who");
  const pic = el("span", "pic", ((tw.displayName || tw.login)[0] || "?").toUpperCase());
  if (tw.avatar) {
    const img = document.createElement("img");
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.addEventListener("error", () => img.remove());
    img.src = tw.avatar;
    pic.appendChild(img);
  }
  const names = el("div", "names");
  names.append(el("span", "dn", tw.displayName || tw.login), el("span", "ln", "@" + tw.login));
  who.append(pic, names);
  const item = (label, onClick, cls) => {
    const b = el("button", cls || null, label);
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.addEventListener("click", () => {
      closeAccountMenu();
      onClick();
    });
    return b;
  };
  menu.replaceChildren(
    who,
    item("Settings", openSettings),
    item("Your clips", () => openBrowse({ mine: true })),
    ...(window.toolsAccountItems?.(item) || []),
    item("Log out", () => { if (confirm("Log out? This disconnects your Twitch account from Yappa and signs you out on all your devices.")) logout(); }, "danger"),
  );
  show("account-menu", true);
  $("profile-btn").setAttribute("aria-expanded", "true");
}

$("profile-btn").addEventListener("click", toggleAccountMenu);
document.addEventListener("pointerdown", (e) => { if (!$("account-menu").hidden && !e.target.closest("#account-menu, #profile-btn")) closeAccountMenu(); });
for (const [menuId, btnId, close] of [["account-menu", "profile-btn", closeAccountMenu], ["quality-menu", "quality-btn", hideQualityMenu]]) {
  const menu = $(menuId), opener = $(btnId);
  menuKeys(menu, () => opener, close);
  // Escape with the focus elsewhere (a tap opened it): given back only if nothing has it.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || menu.hidden) return;
    close();
    if (!document.activeElement || document.activeElement === document.body) opener.focus({ preventScroll: true });
  });
  opener.addEventListener("click", (e) => { if (e.detail === 0 && !menu.hidden && !menu.contains(document.activeElement)) focusMenu(menu); }); // (a key, not a tap)
  opener.addEventListener("keydown", (e) => { if (e.key === "ArrowDown" && !e.defaultPrevented && !menu.hidden) { focusMenu(menu); e.preventDefault(); } });
}

// ---------- settings backup ----------

const BACKUP_APP = "yappa-settings";

function startupSummary() {
  const labels = [["status", "signed in"], ["socket", "live connection"], ["firstJoin", "first channel joined"], ["history", "history shown"], ["allJoined", "all channels joined"]];
  const parts = labels.filter(([k]) => k in startup).map(([k, l]) => l + " " + (startup[k] / 1000).toFixed(1) + "s");
  return parts.length ? "Since the page started loading: " + parts.join(" · ") + "." : "Not recorded yet.";
}

function backupFile() {
  let tabList = [];
  try { tabList = JSON.parse(safeGet("tabs") || "[]"); } catch {}
  return JSON.stringify({ app: BACKUP_APP, version: 1, exported: new Date().toISOString(), settings, tabs: tabList, pinned: safeGet("pinnedVideo") || null }, null, 2);
}

/** Checks a backup file and returns what to apply, or a reason it can't be used. */
function parseBackup(text) {
  if (typeof text !== "string" || text.length > 1000000) return "That file is too large to be a Yappa backup.";
  let b;
  try { b = JSON.parse(text); } catch { return "That isn't a Yappa backup (it isn't valid JSON)."; }
  if (!b || b.app !== BACKUP_APP || !b.settings || typeof b.settings !== "object" || Array.isArray(b.settings)) return "That isn't a Yappa backup.";
  const clean = cleanSettings(b.settings), next = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) next[k] = clean[k];
  // A file from before this was saved in it says nothing about syncing: leave that as it is here.
  if (typeof b.settings.sync !== "boolean") next.sync = settings.sync !== false;
  return { settings: next, tabs: cleanTabs(b.tabs).slice(0, MAX_TABS), pinned: cleanPin(b.pinned) };
}

function backupControls() {
  const box = el("div", "seg");
  const file = document.createElement("input");
  file.type = "file";
  file.accept = "application/json,.json";
  file.hidden = true;
  file.addEventListener("change", async () => {
    const f = file.files && file.files[0];
    file.value = "";
    if (!f) return;
    const parsed = parseBackup(await f.text());
    if (typeof parsed === "string") { alert(parsed); return; }
    if (!confirm("Replace your settings, notes, bookmarks and tabs with this backup?")) return;
    settings = parsed.settings;
    safeSet("settings", JSON.stringify(settings));
    adoptTabs(parsed);
    tabsFrozen = true; // the tabs still open here must not replace the restored ones
    if (syncedJson === null) syncedJson = ""; // (restored before comparing with the account: it's still a change to send)
    syncChanged();
    await syncBeforeLeaving({ win: true });
    nav.reload();
    tabsFrozen = false;
  });
  box.append(btn("Save file", () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([backupFile()], { type: "application/json" }));
    a.download = "yappa-settings-" + new Date().toISOString().slice(0, 10) + ".json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }), btn("Restore…", () => file.click()), file);
  return box;
}

/** Removes the first match from a list. (By value: a sync may have replaced the list since it was drawn.) */
function dropFirst(list, match) {
  const i = list.findIndex(match);
  if (i >= 0) list.splice(i, 1);
}

let settingsRowIds = 0;
let settingsGroup = null; // the section that was open last time, so Settings reopens where you were

/**
 * One setting: its name and hint (text or a node) beside its control. For a checkbox or a list the text is a
 * real label, so tapping it works too; its name is the title, with the hint as the description.
 */
function settingRow(title, control, hint) {
  const r = el("div", "row");
  const field = control.matches("input, select");
  const text = el(field ? "label" : "div", "row-text");
  const name = el("div", null, title);
  text.append(name);
  const about = hint ? el("div", "hint") : null;
  if (about) { about.append(hint); text.append(about); }
  if (field) {
    const id = "set-" + (++settingsRowIds);
    control.id = text.htmlFor = id;
    name.id = id + "-name";
    control.setAttribute("aria-labelledby", name.id);
    if (about) { about.id = id + "-hint"; control.setAttribute("aria-describedby", about.id); }
  }
  r.append(text, control);
  return r;
}

function openSettings(wantGroup) {
  const row = settingRow;
  const checkbox = (checked, onChange) => {
    const c = document.createElement("input");
    c.type = "checkbox";
    c.checked = checked;
    c.addEventListener("change", () => onChange(c));
    return c;
  };

  const notifyHint = typeof Notification === "undefined" ? "Not supported in this browser." :
    Notification.permission === "denied" ? "Blocked in your browser settings for this site." :
    "For @mentions, highlight words, AutoMod, whispers and unban requests while you're in another tab or app.";
  const notify = checkbox(settings.notify && typeof Notification !== "undefined" && Notification.permission === "granted", async (c) => {
    if (c.checked && typeof Notification !== "undefined" && Notification.permission !== "granted") {
      const p = await Notification.requestPermission();
      if (p !== "granted") { c.checked = false; return; }
    }
    settings.notify = c.checked;
    saveSettings();
  });
  const sound = checkbox(settings.sound, (c) => {
    settings.sound = c.checked;
    saveSettings();
    if (c.checked) ping();
  });

  // Highlight rules editor
  const rulesList = el("div", "rules");
  const renderRules = () => {
    rulesList.replaceChildren();
    if (!settings.rules.length) { rulesList.appendChild(el("div", "hint", "No rules yet.")); return; }
    settings.rules.forEach((r, i) => {
      const desc = el("div", "row-text");
      desc.appendChild(el("div", null, r.phrase ? "“" + r.phrase + "”" : "Every message"));
      desc.appendChild(el("div", "hint", r.user ? "only from @" + normLogin(r.user) : "from anyone"));
      const line = el("div", "row");
      line.append(desc, btn("Remove", () => { dropFirst(settings.rules, (x) => x.phrase === r.phrase && x.user === r.user); saveSettings(); renderRules(); }, "ghost small", "Remove rule: " + [r.phrase ? "“" + r.phrase + "”" : "every message", r.user ? "from " + normLogin(r.user) : ""].filter(Boolean).join(" ")));
      rulesList.appendChild(line);
    });
  };
  renderRules();
  const phraseIn = document.createElement("input");
  phraseIn.type = "text";
  phraseIn.placeholder = "Word or phrase (optional if you pick a user)";
  phraseIn.setAttribute("aria-label", "Word or phrase to highlight");
  const userIn = document.createElement("input");
  userIn.type = "text";
  userIn.placeholder = "From user (optional), e.g. somestreamer";
  userIn.setAttribute("aria-label", "Only from this user (optional)");
  userIn.autocapitalize = "off";
  const addRule = el("div", "rule-form");
  const addBtn = btn("Add rule", () => {
    const phrase = phraseIn.value.trim(), user = normLogin(userIn.value);
    if (!phrase && !user) { phraseIn.focus(); return; }
    settings.rules.push({ phrase, user });
    saveSettings();
    phraseIn.value = userIn.value = "";
    renderRules();
  }, "small");
  addRule.append(phraseIn, userIn, addBtn);

  // Mute filters
  const muteList = el("div", "rules");
  const renderMute = () => {
    muteList.replaceChildren();
    const words = settings.mute.words;
    if (!words.length) { muteList.appendChild(el("div", "hint", "No muted words yet.")); return; }
    words.forEach((w) => {
      const line = el("div", "row");
      const desc = el("div", "row-text");
      desc.appendChild(el("div", null, w));
      line.append(desc, btn("Remove", () => { dropFirst(settings.mute.words, (x) => x === w); saveSettings(); renderMute(); }, "ghost small", "Remove “" + w + "”"));
      muteList.appendChild(line);
    });
  };
  renderMute();
  const muteIn = document.createElement("input");
  muteIn.type = "text";
  muteIn.placeholder = "Word, phrase or /pattern/";
  muteIn.setAttribute("aria-label", "Word, phrase or /pattern/ to mute");
  muteIn.autocapitalize = "off";
  const muteErr = el("div", "hint");
  const addMute = el("div", "rule-form");
  const addMuteBtn = btn("Mute", () => {
    const w = muteIn.value.trim();
    if (!w) { muteIn.focus(); return; }
    if (!muteMatcher(w)) { announce(muteErr.textContent = "That isn't a valid pattern."); return; }
    muteErr.textContent = "";
    if (!settings.mute.words.includes(w)) settings.mute.words.push(w);
    saveSettings();
    muteIn.value = "";
    renderMute();
  }, "small");
  muteIn.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addMuteBtn.click(); } });
  addMute.append(muteIn, addMuteBtn);

  const seg = segmented("Chat text size", [["S", 13], ["M", 14], ["L", 16], ["XL", 18]], settings.fontSize, (px) => { settings.fontSize = px; saveSettings(); });
  ["Small", "Medium", "Large", "Extra large"].forEach((name, i) => { seg.children[i].title = name; });
  const playerSeg = segmented("Video player", [["Twitch player", "embed"], ["Native (HLS)", "native"]], settings.player || "embed", setPlayer);
  const bitsSeg = segmented("Bits and channel points", [["Twitch", "twitch"], ["Chat embed (experimental)", "embed"]], settings.bitsButton || "twitch", (v) => { settings.bitsButton = v; saveSettings(); });
  const themeSeg = segmented("Theme", [["Dark", "dark"], ["Light", "light"], ["High contrast", "contrast"], ["Match device", "system"]], settings.theme || "dark", (v) => { settings.theme = v; saveSettings(); });

  // Moderator presets: quick timeout lengths, the message menu's timeout, and reasons.
  const presetsBox = el("div", "mod-presets");
  const savePresets = (next) => { settings.modPresets = { ...modPresets(), ...next }; saveSettings(); renderPresets(); };
  const renderPresets = () => {
    presetsBox.replaceChildren();
    const p = modPresets(); // (only for drawing: a sync may change the lists before a button is pressed)
    const chips = el("div", "preset-chips");
    for (const secs of p.timeouts) {
      const chip = el("span", "chip removable", fmtTimeoutLength(secs));
      const x = el("button", "chip-x", "×");
      x.type = "button";
      x.setAttribute("aria-label", "Remove " + fmtTimeoutLength(secs));
      x.addEventListener("click", () => {
        const now = modPresets(), timeouts = now.timeouts.filter((n) => n !== secs);
        if (!timeouts.length) return;
        savePresets({ timeouts, messageTimeout: timeouts.includes(now.messageTimeout) ? now.messageTimeout : timeouts[Math.min(1, timeouts.length - 1)] });
      });
      chip.appendChild(x);
      chips.appendChild(chip);
    }
    const lenIn = document.createElement("input");
    lenIn.type = "text";
    lenIn.placeholder = "Add a length: 30s, 5m, 2h, 1d, 2w";
    lenIn.setAttribute("aria-label", "Timeout length to add, like 30s, 5m, 2h, 1d or 2w");
    lenIn.autocapitalize = "off";
    const lenErr = el("div", "hint");
    const addLen = btn("Add", () => {
      const secs = parseDuration(lenIn.value.trim());
      if (!secs || secs < 1 || secs > MAX_TIMEOUT) { announce(lenErr.textContent = "Use a length between 1 second and 2 weeks, like 30s, 5m, 2h, 1d or 2w."); return; }
      const { timeouts } = modPresets();
      if (timeouts.length >= 8) { announce(lenErr.textContent = "Eight is the most."); return; }
      if (!timeouts.includes(secs)) savePresets({ timeouts: [...timeouts, secs].sort((a, b) => a - b) });
      else announce(lenErr.textContent = fmtTimeoutLength(secs) + " is already there.");
    }, "small", "Add timeout length");
    lenIn.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addLen.click(); } });
    const lenForm = el("div", "rule-form");
    lenForm.append(lenIn, addLen);
    const reasons = el("div", "rules");
    for (const r of p.reasons) {
      const line = el("div", "row");
      line.append(el("div", "row-text", r), btn("Remove", () => savePresets({ reasons: modPresets().reasons.filter((x) => x !== r) }), "ghost small", "Remove reason “" + r + "”"));
      reasons.appendChild(line);
    }
    const reasonIn = document.createElement("input");
    reasonIn.type = "text";
    reasonIn.maxLength = 100;
    reasonIn.placeholder = "Add a reason, e.g. Spam";
    reasonIn.setAttribute("aria-label", "Reason to add");
    const addReason = btn("Add", () => {
      const r = reasonIn.value.trim(), { reasons } = modPresets();
      if (r && reasons.length < 12 && !reasons.includes(r)) savePresets({ reasons: [...reasons, r] });
    }, "small", "Add reason");
    reasonIn.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addReason.click(); } });
    presetsBox.append(
      el("div", "hint", "The timeout buttons on a user card (up to eight lengths; tap × to remove one)."), chips,
      lenForm, lenErr,
      row("Message menu timeout", dropdown(p.timeouts.map((n) => [String(n), fmtTimeoutLength(n)]), String(p.messageTimeout), (v) => savePresets({ messageTimeout: Number(v) })), "How long the Timeout button in a message's menu times someone out for."),
      el("div", "hint", "Reasons you can pick on a user card; they're sent to Twitch with the timeout or ban."), reasons,
    );
    const reasonForm = el("div", "rule-form");
    reasonForm.append(reasonIn, addReason);
    presetsBox.appendChild(reasonForm);
  };
  renderPresets();

  const hiddenList = el("div");
  const renderHidden = () => {
    hiddenList.replaceChildren();
    if (!settings.hidden.length) { hiddenList.appendChild(el("div", "hint", "Nobody. Tap a name in chat to ignore someone.")); return; }
    for (const h of settings.hidden) {
      hiddenList.appendChild(row(h.name, btn("Unignore", () => { setHidden(h, false); renderHidden(); }, null, "Unignore " + h.name)));
    }
  };
  renderHidden();

  const account = el("div", "row");
  const who = el("div", "row-text");
  who.append(el("div", null, "Signed in to Twitch as " + (me ? me.login : "—")));
  who.appendChild(el("div", "hint", "Reconnect to grant new permissions after an update."));
  const acctBtns = el("div", "seg");
  const reconnect = el("a", "btn", "Reconnect");
  reconnect.href = "/auth/login";
  acctBtns.append(reconnect, btn("Disconnect", () => { if (confirm("Disconnect your Twitch account? This also signs you out on all your devices.")) { closeSheet(); logout(); } }, "stop"));
  account.append(who, acctBtns);

  const historyRow = row("Load chat history", checkbox(settings.history === true, (c) => setHistory(c.checked)), historyInfo());

  const color = el("div", "row");
  const colorLabel = el("div", "row-text");
  colorLabel.append(el("div", null, "Change my color every message"), el("div", "hint", "A new random color for each message you send. Shows your current color and how many times it has changed."));
  color.append(colorLabel);

  // ---- grouped into collapsible sections, with a search box, so the page isn't one long scroll ----
  const item = (title, ...nodes) => {
    const d = el("div", "set-item");
    if (title) d.appendChild(el("h3", null, title));
    d.append(...nodes);
    return d;
  };
  const groups = [];
  const group = (id, title, summary, items) => {
    const d = el("details", "set-group");
    d.dataset.group = id;
    const sum = el("summary");
    sum.append(el("span", "sg-title", title), el("span", "sg-sum", summary));
    d.append(sum, ...items);
    // Our own handling of the tap (not the toggle event, which also fires for the search opening sections).
    sum.addEventListener("click", (e) => {
      e.preventDefault();
      d.open = !d.open;
      if (d.open) {
        settingsGroup = id;
        for (const g of groups) if (g !== d) g.open = false; // one at a time keeps it short
        d.scrollIntoView?.({ block: "nearest" });
      }
    });
    groups.push(d);
    return d;
  };

  group("color", "Chat color", "Change it every message", [item(null, color, cyclerEl)]);
  group("chat", "Chat", "History, GIFs, emotes, clips, raids", [
    item("Chat history", historyRow),
    item("GIFs", row("Show GIFs", checkbox(settings.gifs !== false, (c) => { settings.gifs = c.checked; saveSettings(); }),
      "Tier 2 and 3 subscribers can send GIFs. They're big and animated, so turn this off to get a link instead (applies to new messages).")),
    item("Emotes", row("Animate emotes", checkbox(animateEmotes(), (c) => { settings.animateEmotes = c.checked; saveSettings(); composer.refresh(); }),
      "Turn this off for still pictures, where the emote has one (applies to new messages). Until you choose, it follows this device's reduced-motion setting. Saved per device.")),
    item("Clips", row("Post new clips in chat", checkbox(settings.postClips !== false, (c) => { settings.postClips = c.checked; saveSettings(); }),
      "When you create a clip with Yappa (the clapper button in the info bar), send its link to the channel's chat as you.")),
    item("Link previews",
      row("Show X / Twitter posts", checkbox(settings.previews.x !== false, (c) => { settings.previews.x = c.checked; saveSettings(); }),
        "A card with the post's text, author and picture under a message that links to one. Yappa's server fetches it from mbedfx.app (an unofficial public service), so your address isn't shared with it."),
      row("Load pictures in post cards", checkbox(settings.previews.media !== false, (c) => { settings.previews.media = c.checked; saveSettings(); }),
        "Avatars and photos load straight from X's servers (Yappa's server finds their addresses), which can see your address. Turn off for text-only cards. Posts X marks sensitive never load their media."),
      row("Show images from image links", checkbox(settings.previews.images === true, (c) => { settings.previews.images = c.checked; saveSettings(); }),
        "Show a picture under messages that link to a .png, .jpg, .gif or .webp, and a small card with the first pictures for Imgur albums. Off by default: pictures load from whatever site the link points to, which can see your address.")),
    item("Raids", row("Follow raids", checkbox(settings.followRaids, (c) => { settings.followRaids = c.checked; saveSettings(); }),
      "When the channel you're watching raids, switch to the raided channel after " + RAID_FOLLOW_SECONDS + " seconds (you can stay).")),
  ]);
  group("alerts", "Alerts and highlights", "Notifications, sound, go-live, highlight rules", [
    item("Alerts",
      row("Notifications", notify, notifyHint),
      row("Sound", sound, "A short chime for mentions, highlights and AutoMod holds when you're looking elsewhere."),
      row("Tell me when followed channels go live", checkbox(!!settings.liveAlerts, (c) => { settings.liveAlerts = c.checked; saveSettings(); window.toolsLiveSettingChanged?.(); }),
        "A notification and a line in chat while Yappa is open (it can't notify when the app is closed). Allow notifications when asked. Whispers and mentions only notify with Notifications above on."),
      row("Note stream title and category changes", checkbox(settings.streamChanges !== false, (c) => { settings.streamChanges = c.checked; saveSettings(); }),
        "Add a line to a channel's chat when its title or category changes.")),
    item("Highlight rules",
      el("div", "hint", "Matching messages are highlighted in orange (and alert you, if on). Phrases match whole words, ignoring case."),
      rulesList, addRule),
  ]);
  group("filters", "Filters and moderation", "Mute filters, ignored users, block list", [
    item("Mute filters",
      el("div", "hint", "Hide messages instead of highlighting them. Your own are never hidden, and changes apply to new messages."),
      row("Hide known bots", checkbox(!!settings.mute.bots, (c) => { settings.mute.bots = c.checked; saveSettings(); }),
        "Nightbot, StreamElements, Streamlabs, Moobot, Fossabot, WizeBot, SoundAlerts, Sery_Bot and the Pokémon community game bot."),
      row("Hide !commands", checkbox(!!settings.mute.commands, (c) => { settings.mute.commands = c.checked; saveSettings(); }),
        "Messages that start with ! (people triggering bot commands)."),
      el("div", "hint", "Muted words and phrases match whole words, ignoring case. Wrap a regular expression in slashes, like /^gg+$/, to match a pattern."),
      muteList, addMute, muteErr),
    item("Ignored users", hiddenList),
    item("Moderator presets", presetsBox),
    item("Twitch block list", row("Use my Twitch block list", checkbox(settings.syncBlocks !== false, (c) => { settings.syncBlocks = c.checked; saveSettings(); window.toolsReloadBlocks?.(); }),
      "Hide messages from people you've blocked on Twitch, as Twitch's own chat does.")),
    item("Moderation", row("Show moderator actions in chat", checkbox(!!settings.modLog, (c) => { settings.modLog = c.checked; saveSettings(); }),
      "In channels you moderate, add a line when another moderator bans, times out, deletes, or changes a chat mode. Takes effect for channels you open next.")),
  ]);
  group("video", "Video", "Player, Bits and channel points", [
    item("Video player", playerSeg,
      el("div", "hint", "Native plays the stream directly in a plain video player, which can autoplay (muted) on phones. " +
        "Tested: Native works in Firefox for Android but not in Chrome (Twitch only lets its own site load its video in browsers that enforce cross-site rules), and Twitch's player is the other way round. " +
        "This choice is saved per browser. Native also relies on an unofficial Twitch API that can stop working at any time; if it fails, Yappa switches back to Twitch's player for that visit.")),
    item("Bits and channel points", bitsSeg,
      el("div", "hint", "What the gem button next to the emote button does. Twitch: opens twitch.tv, as the pop-out chat on computers or the Twitch app on phones. " +
        "Chat embed (experimental): Twitch's chat in a window here, with Bits and channel points. It needs your twitch.tv login to be shared with this site; closing the window keeps it loaded in the background (up to 3 channels) so you stay signed in." + chatEmbedTip(navigator.userAgent))),
  ]);
  group("look", "Appearance", "Theme, text size, layout", [
    item("Theme", themeSeg),
    item("Chat text size", seg),
    item("Screen readers", row("Announce new chat messages", checkbox(settings.announce !== false, (c) => { settings.announce = c.checked; saveSettings(); }),
      "Chat is a live region, so a screen reader reads new messages as they arrive. Turn this off to read the chat yourself (this choice is saved per device).")),
    item("Keyboard", row("Single-key shortcuts", checkbox(settings.singleKeys !== false, (c) => { settings.singleKeys = c.checked; saveSettings(); }),
      "/ jumps to the message box and ? lists the shortcuts while you're not typing. Turn this off if speech input or stray key presses set them off (this choice is saved per device).")),
    item("Chat layout",
      row("Compact", checkbox(!!settings.compact, (c) => { settings.compact = c.checked; saveSettings(); }), "Tighter spacing between messages."),
      row("Alternate row shading", checkbox(!!settings.zebra, (c) => { settings.zebra = c.checked; saveSettings(); }), "Every other line gets a faint background, which helps on fast chats."),
      row("Show times", checkbox(settings.showTime !== false, (c) => { settings.showTime = c.checked; saveSettings(); })),
      row("Show badges", checkbox(settings.showBadges !== false, (c) => { settings.showBadges = c.checked; saveSettings(); })),
      row("Font", dropdown([["default", "Default"], ["mono", "Monospace"], ["serif", "Serif"]], settings.chatFont || "default", (v) => { settings.chatFont = v; saveSettings(); }), "These layout choices are saved per device.")),
  ]);
  group("account", "Account and devices", "Sign-in, sync, backup", [
    item("Account", account),
    item("Devices", row("Sync across my devices", checkbox(settings.sync !== false, (c) => {
      settings.sync = c.checked;
      if (c.checked) syncedJson = null; // compare with the account first (below), then send what differs
      saveSettings();
      if (c.checked) syncPull(false);
    }), "Keep settings, open tabs and the pinned stream the same on every device you sign in on (the newest change wins). Video player, theme, text size and notifications stay per device."),
      ...(syncProblem && settings.sync !== false ? [el("div", "hint sync-problem", syncProblem)] : [])),
    item("Backup", row("Settings file", backupControls(), "Save everything (settings, tabs, notes, bookmarks, quick messages) to a file, or restore from one. Restoring replaces what's here.")),
  ]);
  group("diag", "Diagnostics", "Version, permissions, recent problems", [
    item("Diagnostics", window.toolsDiagnostics ? window.toolsDiagnostics() : el("div", "hint", "Not available.")),
    item("Startup timings", el("div", "hint", startupSummary())),
  ]);

  // Search: show only the matching settings (opening their sections); empty shows the sections again.
  const find = document.createElement("input");
  find.type = "search";
  find.className = "set-find";
  find.placeholder = "Find a setting";
  find.setAttribute("aria-label", "Find a setting");
  find.autocomplete = "off";
  const none = el("div", "hint set-none", "No setting matches that.");
  none.hidden = true;
  find.addEventListener("input", () => {
    const q = find.value.trim().toLowerCase();
    let any = false;
    for (const g of groups) {
      const items = [...g.querySelectorAll(":scope > .set-item")];
      let hit = 0;
      for (const it of items) {
        const match = !q || it.textContent.toLowerCase().includes(q);
        it.hidden = !match;
        if (match) hit++;
      }
      g.hidden = !hit;
      if (q) g.open = hit > 0; else g.open = g.dataset.group === settingsGroup;
      if (hit) any = true;
    }
    none.hidden = any;
  });

  openSheet(el("h2", null, "Settings"), find, ...groups, none);
  const first = groups.find((g) => g.dataset.group === (wantGroup || settingsGroup));
  if (first) first.open = true;
}

// ---------- mobile viewport ----------

// Mobile keyboards shrink only the visual viewport (and iOS scrolls it), so size and
// position the app to whatever is actually visible.
const vv = window.visualViewport;
if (vv) {
  const app = document.querySelector(".app");
  let height = "", shift = "";
  const fit = () => {
    // Pinch zoom shrinks the visual viewport too, but must magnify the app, not squeeze it into what's left:
    // undo it in the height, and leave the offset alone (that's you panning around).
    const h = Math.round(vv.height * vv.scale) + "px";
    const t = vv.offsetTop && vv.scale < 1.01 ? "translateY(" + vv.offsetTop + "px)" : "";
    if (h === height && t === shift) return;
    // (a class, not a media query: on an iPhone the keyboard only shrinks the visual viewport)
    app.classList.toggle("short", parseInt(h) < 480);
    app.classList.toggle("tiny", parseInt(h) < 300);
    const stick = active && sticking(active);
    app.style.setProperty("--app-height", (height = h));
    app.style.transform = shift = t;
    if (stick) scrollToBottom(active);
  };
  vv.addEventListener("resize", fit);
  vv.addEventListener("scroll", fit);
  fit();
}

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

applySettings();
prefetchHistory();
prefetchExtras();
loadExtGlobal();
refreshStatus();
// Everything that changes the status from here refreshes it (sending, the cycle toggle,
// reconnecting, coming back to the app), so this only catches changes made on another
// device or Twitch revoking access. Poll rarely, and only while visible.
setInterval(() => { if (!document.hidden) refreshStatus(); }, 5 * 60000);
