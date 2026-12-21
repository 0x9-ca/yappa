// Tests that need no browser: request checking, the usher relay, and the Worker itself
// (sign-in, sessions, allowlist, sync) run directly in Node with the Durable Object faked.
// Run with `npm run test:unit`; `npm test` runs these and then the browser tests.
import { readFileSync, readdirSync } from "node:fs";
import { loadBundles } from "./support.mjs";

const { worker, lib } = await loadBundles();
const { slimPost, parseXId, twimgUrl, mbedfxMediaUrl, toolsLib, relayMaster, parseClipsQuery, parseVideosQuery, parseCreateClip, parseDuration, videoThumb, slimVideo, clipFailure } = lib;
let passed = 0, failed = 0;
const check = (label, cond, extra = "") => {
  cond ? passed++ : failed++;
  console.log((cond ? "PASS " : "FAIL ") + label + (extra && !cond ? "  → " + extra : ""));
};
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6890302,RESOLUTION=1920x1080,VIDEO="chunked"\nhttps://video.test/chunked.m3u8\n';

// =============== moderator and personal tools: request checking ===============
{
  const T = toolsLib;
  check("announcement: 1-500 characters, known colors only", T.parseAnnounce({ broadcaster_id: "9", message: " hi  there ", color: "blue" }).message === "hi there" && T.parseAnnounce({ broadcaster_id: "9", message: "x" }).color === "primary" && typeof T.parseAnnounce({ broadcaster_id: "9", message: "" }) === "string" && typeof T.parseAnnounce({ broadcaster_id: "9", message: "x".repeat(501) }) === "string" && typeof T.parseAnnounce({ broadcaster_id: "9", message: "x", color: "red" }) === "string" && typeof T.parseAnnounce({ broadcaster_id: "abc", message: "x" }) === "string");
  check("shoutout target is cleaned up (name, @name, URL) or refused", T.parseShoutout({ broadcaster_id: "9", to_login: "@SomeChan" }).toLogin === "somechan" && T.parseShoutout({ broadcaster_id: "9", to_login: "https://www.twitch.tv/SomeChan/about" }).toLogin === "somechan" && typeof T.parseShoutout({ broadcaster_id: "9", to_login: "bad name" }) === "string");
  check("warning needs a reason (≤500) and numeric ids", T.parseWarn({ broadcaster_id: "9", user_id: "5", reason: "be nice" }).reason === "be nice" && typeof T.parseWarn({ broadcaster_id: "9", user_id: "5", reason: "  " }) === "string" && typeof T.parseWarn({ broadcaster_id: "9", user_id: "x", reason: "r" }) === "string");
  check("blocked term: 2-500 characters; removal needs a plain id", T.parseTerm({ broadcaster_id: "9", text: "spoiler" }).text === "spoiler" && typeof T.parseTerm({ broadcaster_id: "9", text: "a" }) === "string" && T.parseTermRemove({ broadcaster_id: "9", id: "abc-123" }).id === "abc-123" && typeof T.parseTermRemove({ broadcaster_id: "9", id: "a b" }) === "string");
  check("shield mode needs a real boolean; suspicious status is one of three", T.parseShield({ broadcaster_id: "9", active: true }).active === true && typeof T.parseShield({ broadcaster_id: "9", active: "yes" }) === "string" && T.parseSuspicious({ broadcaster_id: "9", user_id: "5", status: "RESTRICTED" }).status === "RESTRICTED" && T.parseSuspicious({ broadcaster_id: "9", user_id: "5", status: "NONE" }).status === "NONE" && typeof T.parseSuspicious({ broadcaster_id: "9", user_id: "5", status: "BANNED" }) === "string");
  check("unban answer: approved or denied, optional note ≤500", T.parseUnbanResolve({ broadcaster_id: "9", id: "r-1", status: "approved" }).status === "approved" && T.parseUnbanResolve({ broadcaster_id: "9", id: "r-1", status: "denied", text: "no" }).text === "no" && typeof T.parseUnbanResolve({ broadcaster_id: "9", id: "r-1", status: "maybe" }) === "string" && typeof T.parseUnbanResolve({ broadcaster_id: "9", id: "r-1", status: "denied", text: "x".repeat(501) }) === "string");
  check("whisper: 1-500 characters to a numeric id; block needs a boolean", T.parseWhisper({ user_id: "5", message: "hey" }).message === "hey" && typeof T.parseWhisper({ user_id: "5", message: "" }) === "string" && T.parseBlock({ user_id: "5", block: false }).block === false && typeof T.parseBlock({ user_id: "5" }) === "string");
  check("search and top-streams parameters are checked", T.parseSearch(new URLSearchParams("q=cats&live=1")).liveOnly === true && typeof T.parseSearch(new URLSearchParams("q=")) === "string" && typeof T.parseTop(new URLSearchParams("game_id=x")) === "string" && T.parseTop(new URLSearchParams("game_id=33214")).gameId === "33214");
  check("a login query is cleaned up (case, @) or refused", T.parseLoginQuery(new URLSearchParams("login=@SomeBody")) === "somebody" && ["", "login=a b", "login=../x", "login=" + "a".repeat(26)].every((q) => T.parseLoginQuery(new URLSearchParams(q)) === null));
  const cd = T.slimChannelDetails({ broadcaster_id: "9", broadcaster_login: "yap", broadcaster_name: "Yap", broadcaster_language: "en", game_name: "Chess", title: "t", tags: ["a"], content_classification_labels: ["Gambling"], is_branded_content: true }, { id: "9", login: "yap", display_name: "Yap", description: "d", profile_image_url: "https://x/a.png", broadcaster_type: "partner", created_at: "2020-01-01T00:00:00Z" });
  check("channel details combine the channel and its profile, and survive either being missing", cd.game === "Chess" && cd.labels[0] === "Gambling" && cd.branded === true && cd.avatar === "https://x/a.png" && cd.type === "partner" && T.slimChannelDetails(null, { id: "5", login: "u", display_name: "U", description: "", profile_image_url: "", broadcaster_type: "", created_at: "c" }).name === "U" && T.slimChannelDetails(null, null) === null);
  check("banned users: a channel and an optional page cursor, nothing else", T.parseBanned(new URLSearchParams("broadcaster_id=9")).broadcasterId === "9" && T.parseBanned(new URLSearchParams("broadcaster_id=9&after=eyJiIjpudWxsfQ")).after === "eyJiIjpudWxsfQ" && ["", "broadcaster_id=x", "broadcaster_id=9&after=a b", "broadcaster_id=9&after=<x>"].every((q) => typeof T.parseBanned(new URLSearchParams(q)) === "string"));
  check("a ban is trimmed to who, when, until when, why and by whom", JSON.stringify(T.slimBan({ user_id: "5", user_login: "troll", user_name: "Troll", created_at: "2026-01-01T00:00:00Z", expires_at: "", reason: "spam", moderator_login: "mod", moderator_name: "Mod" })) === '{"userId":"5","login":"troll","name":"Troll","bannedAt":"2026-01-01T00:00:00Z","expiresAt":null,"reason":"spam","by":"Mod"}' && T.slimBan({ user_id: "6", user_login: "x", user_name: "X", created_at: "c", expires_at: "2026-02-01T00:00:00Z", reason: "", moderator_login: "m", moderator_name: "" }).expiresAt === "2026-02-01T00:00:00Z");
  check("tool failures are explained in words", /Reconnect Twitch/.test(T.toolFailure("x", 401, "")) && /may not be a moderator/.test(T.toolFailure("send the announcement", 403, "")) && /rate limiting/.test(T.toolFailure("x", 429, "")) && T.slimUnban({ id: "1", user_id: "2", user_login: "l", user_name: "L", text: "t", created_at: "c", status: "pending" }).login === "l" && T.slimStreamRow({ user_id: "1", user_login: "a", user_name: "A", title: "t", game_name: "g", viewer_count: 5, started_at: "s", thumbnail_url: "https://x/{width}x{height}.jpg", language: "en" }).thumbnail === "https://x/320x180.jpg");
}



// =============== X/Twitter post previews: trimming what the preview service sends ===============
{
  const M = "https://mbedfx.app/_media/x%3A1234/";
  const post = (over = {}, media = []) => ({ ok: true, muxing: false, pending: false, post: { platform: "x", canonical: "https://x.com/someone/status/1234", createdAt: "2006-03-21T20:50:14.000Z", title: null, text: "hello world", sensitive: false,
    author: { name: "Some One", handle: "someone", url: "https://x.com/someone", avatar: M + "avatar" }, counts: { likes: 4, reposts: 3, replies: 2 }, media, quote: null, ...over } });
  const card = slimPost(post());
  check("a post becomes a small card: author, text, date, counts, canonical link", card && card.author.handle === "someone" && card.author.name === "Some One" && card.author.avatarSource === M + "avatar" && card.text === "hello world" && card.createdAt === "2006-03-21T20:50:14.000Z" && card.likes === 4 && card.retweets === 3 && card.replies === 2 && card.views === null && card.url === "https://x.com/someone/status/1234" && card.mediaSource === null && card.sensitive === false, JSON.stringify(card));
  const photo = slimPost(post({}, [{ kind: "image", url: M + "0", poster: null, width: 1200, height: 800, still: false }, { kind: "image", url: M + "1", poster: null, width: 5, height: 5, still: false }]));
  check("the first picture is kept and the rest are counted", photo.mediaSource.kind === "photo" && photo.mediaSource.source === M + "0" && photo.mediaSource.width === 1200 && photo.moreMedia === 1);
  const vid = slimPost(post({}, [{ kind: "video", url: M + "0", poster: M + "poster0", width: 1280, height: 720, still: false }]));
  const still = slimPost(post({}, [{ kind: "image", url: M + "poster0", poster: M + "poster0", width: 1280, height: 720, still: true }]));
  check("a video shows its poster frame (never the video file), and so does one still being prepared", vid.mediaSource.kind === "video" && vid.mediaSource.source === M + "poster0" && still.mediaSource.kind === "video");
  const noPoster = slimPost(post({}, [{ kind: "video", url: M + "0", poster: null, width: 1, height: 1, still: false }]));
  check("a video without a poster shows nothing", noPoster.mediaSource === null && noPoster.moreMedia === 0);
  const sneaky = slimPost(post({ author: { name: "A", handle: "a", avatar: "https://evil.example/_media/x" } }, [{ kind: "image", url: "https://evil.example/_media/0" }, { kind: "image", url: "http://mbedfx.app/_media/0" }, { kind: "image", url: "https://mbedfx.app.evil.example/_media/0" }, { kind: "image", url: "https://mbedfx.app/other/0" }, { kind: "image", url: "javascript:alert(1)" }]));
  check("only mbedfx's own https /_media/ addresses are ever picked up", sneaky.mediaSource === null && sneaky.author.avatarSource === null && mbedfxMediaUrl(M + "0") && !mbedfxMediaUrl("https://mbedfx.app/_api/v1") && !mbedfxMediaUrl("https://evil.example/_media/0") && !mbedfxMediaUrl(null));
  check("X's CDN check stays strict", twimgUrl("https://pbs.twimg.com/media/a.jpg") && twimgUrl("https://abs.twimg.com/x.png") && !twimgUrl("https://eviltwimg.com/x.png") && !twimgUrl("https://twimg.com.evil.example/x.png") && !twimgUrl("http://pbs.twimg.com/a.jpg") && !twimgUrl("data:image/png;base64,AAAA"));
  check("a sensitive post is flagged", slimPost(post({ sensitive: true })).sensitive === true);
  check("long text is cut; a missing name falls back to the handle; missing counts are unknown", slimPost(post({ text: "x".repeat(2000) })).text.length === 700 && slimPost(post({ author: { handle: "h" } })).author.name === "h" && slimPost(post({ counts: {} })).likes === null);
  check("the card's link is rebuilt from the canonical address (twitter.com or x.com only)", slimPost(post({ canonical: "https://twitter.com/Some_One/status/99/" })).url === "https://x.com/Some_One/status/99" && ["https://evil.example/someone/status/1", "https://x.com/someone", "http://x.com/someone/status/1", "https://x.com.evil.example/someone/status/1"].every((c) => slimPost(post({ canonical: c })) === null));
  check("answers that aren't an X post give null", [null, {}, { ok: false }, { ok: true }, { ok: true, post: null }, post({ platform: "tiktok" }), { ok: false, post: post().post }, "x", 5].every((v) => slimPost(v) === null));
  check("post ids must be digits", parseXId("1234567890123456789") === "1234567890123456789" && [null, "", "12a", "../x", "1".repeat(26), "-5"].every((v) => parseXId(v) === null));
}

// =============== the usher relay ===============
{
  // Strict about its inputs, only ever talks to usher.
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push(String(url)); return new Response(globalThis.__usherBody ?? MASTER, { status: globalThis.__usherStatus ?? 200 }); };
  const sig = "f9db5ddefa11ef4ea9e92a6cafaa1b6c3d52d387", tokenFor = (c) => JSON.stringify({ channel: c, authorization: { forbidden: false } });
  const bads = [
    relayMaster({ login: "../etc", sig, token: tokenFor("x") }), relayMaster({ login: "yappa", sig: "zz", token: tokenFor("yappa") }),
    relayMaster({ login: "yappa", sig, token: tokenFor("someoneelse") }), relayMaster({ login: "yappa", sig, token: "not json" }),
    relayMaster({ login: "yappa", sig, token: "x".repeat(9000) }), relayMaster({}),
  ];
  check("relay refuses bad channel names, signatures, tokens for another channel, and junk (without calling Twitch)", (await Promise.all(bads)).every((r) => r.ok === false && r.status === 400) && calls.length === 0, JSON.stringify(await Promise.all(bads)));
  const good = await relayMaster({ login: "Yappa", sig, token: tokenFor("yappa") });
  check("relay fetches only usher, for that channel, asking for audio-only too", good.ok && good.playlist.startsWith("#EXTM3U") && calls.length === 1 &&
    calls[0].startsWith("https://usher.ttvnw.net/api/channel/hls/yappa.m3u8?") && new URL(calls[0]).searchParams.get("allow_audio_only") === "true" && new URL(calls[0]).searchParams.get("sig") === sig, calls[0]);
  globalThis.__usherStatus = 403;
  const realErr = console.error; console.error = () => {}; // the relay logs refusals for the Worker's logs
  const denied = await relayMaster({ login: "yappa", sig, token: tokenFor("yappa") });
  console.error = realErr;
  check("relay reports Twitch refusing", denied.ok === false && denied.status === 502 && /403/.test(denied.error), JSON.stringify(denied));
  globalThis.__usherStatus = 200; globalThis.__usherBody = "<html>not a playlist</html>";
  check("relay rejects something that isn't a playlist", (await relayMaster({ login: "yappa", sig, token: tokenFor("yappa") })).ok === false);
  globalThis.fetch = realFetch; delete globalThis.__usherBody; delete globalThis.__usherStatus;

}

// =============== clips and VODs: request checking (pure functions) ===============
{
  const T = Date.UTC(2026, 9, 11, 12, 0, 0);
  const sp = (o) => new URLSearchParams(o);
  const cq = parseClipsQuery(sp({ broadcaster_id: "999", period: "week" }), T);
  check("clips query: a week = the last 7 days up to now; all-time sends no dates",
    cq.broadcasterId === "999" && cq.endedAt === new Date(T).toISOString() && cq.startedAt === new Date(T - 7 * 86400e3).toISOString() && parseClipsQuery(sp({ broadcaster_id: "999" }), T).startedAt === undefined, JSON.stringify(cq));
  check("clips query rejects bad ids, periods and cursors",
    ["../x", "", "12a"].every((id) => typeof parseClipsQuery(sp({ broadcaster_id: id })) === "string") && typeof parseClipsQuery(sp({ broadcaster_id: "1", period: "year" })) === "string" && typeof parseClipsQuery(sp({ broadcaster_id: "1", after: "a b;c" })) === "string" && typeof parseClipsQuery(sp({ broadcaster_id: "1", after: "eyJiIjp7fQ" })) === "object");
  check("videos query: defaults to past broadcasts newest first; validates the rest",
    JSON.stringify(parseVideosQuery(sp({ user_id: "5" }))) === '{"userId":"5","type":"archive","sort":"time"}' && typeof parseVideosQuery(sp({ user_id: "5", type: "clip" })) === "string" && typeof parseVideosQuery(sp({ user_id: "5", sort: "random" })) === "string" && typeof parseVideosQuery(sp({})) === "string");
  const cc = (o) => parseCreateClip(o);
  check("create-clip request: 5–60s to a tenth, title trimmed, everything else refused",
    cc({ broadcaster_id: "9", duration: 30.04, title: "  nice \n play  " }).duration === 30 && cc({ broadcaster_id: "9", duration: 30, title: "  nice \n play  " }).title === "nice play" && cc({ broadcaster_id: "9" }).duration === undefined &&
    [4.9, 61, NaN, "30", Infinity].every((d) => typeof cc({ broadcaster_id: "9", duration: d }) === "string") && typeof cc({ broadcaster_id: "9", title: "x".repeat(101) }) === "string" && typeof cc({ broadcaster_id: "x" }) === "string" && typeof cc({ broadcaster_id: "9", title: 5 }) === "string");
  check("video helpers: duration text → seconds, thumbnail template filled, in-progress has none",
    parseDuration("3h25m10s") === 12310 && parseDuration("45s") === 45 && parseDuration("2m") === 120 && parseDuration("") === 0 &&
    videoThumb("https://x/thumb-%{width}x%{height}.jpg") === "https://x/thumb-320x180.jpg" && videoThumb("") === null &&
    slimVideo({ id: "1", url: "u", title: "t", type: "archive", view_count: 3, created_at: "c", thumbnail_url: "https://x/%{width}x%{height}.jpg", duration: "1h1m1s" }).seconds === 3661);
  check("clip failures are explained in plain words", /isn't live/.test(clipFailure(404, "")) && /followers or subscribers/.test(clipFailure(403, "")) && /AutoMod/.test(clipFailure(400, "title failed AutoMod")));

}

// =============== sign-in and the allowlist (the Worker, run directly) ===============
{
  let syncSaved = null;
  const calls = { stored: [], disconnected: [], revoked: 0, names: [], sent: [] };
  let gen = 0, storeFails = false, disconnectFails = false; // the account's sign-in generation, as the Durable Object keeps it
  let twitchLogin = { user_id: "4242", login: "AllowedUser" };
  const env = {
    SESSION_SECRET: "s".repeat(48), ALLOWED_LOGINS: "alloweduser, 777", APP_HOST: "app.test", TWITCH_CLIENT_ID: "cid", TWITCH_CLIENT_SECRET: "sec",
    CF_VERSION_METADATA: { id: "0123456789abcdef", timestamp: "2026-10-14T00:00:00Z" },
    COLOR_LOOP: { getByName: (name) => { calls.names.push(name); return {
      syncVersion: async () => {}, storeTokens: async (tok, info) => { if (storeFails) throw new Error("internal detail"); calls.stored.push([name, info.login, tok.access_token]); return gen; },
      disconnectTwitch: async () => { if (disconnectFails) throw new Error("internal detail"); calls.disconnected.push(name); gen++; },
      async asSession(g, method, args) {
        if (g !== gen) return { ended: true };
        if (typeof this[method] !== "function") throw new Error(`does not implement the method "${method}"`);
        return { value: await this[method](...args) };
      },
      setCycle: async () => ({ enabled: false }), cycleBump: async () => ({ enabled: false }), chatUnsubscribe: async () => {}, chatSend: async (id, message) => { calls.sent.push(message); return { ok: true }; },
      status: async () => ({ ok: true, twitch: null }),
      diag: async () => ({ login: "alloweduser", userId: name, scopes: ["user:read:chat"], expiresAt: 1, validatedAt: 2 }),
      getSync: async () => syncSaved, putSync: async (b) => { syncSaved = b; return { ok: true, stored: true, current: b }; },
    }; } },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    const url = String(u);
    if (url.endsWith("/oauth2/token")) return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600, scope: [], token_type: "bearer" });
    if (url.endsWith("/oauth2/validate")) return Response.json({ client_id: "cid", login: twitchLogin.login, user_id: twitchLogin.user_id, scopes: ["user:read:chat"], expires_in: 3600 });
    if (url.endsWith("/oauth2/revoke")) { calls.revoked++; return new Response(null, { status: 200 }); }
    return realFetch(u, init);
  };
  const req = (path, init = {}) => new Request("https://app.test" + path, init);
  const get = (path, cookie) => worker.default.fetch(req(path, { headers: cookie ? { Cookie: cookie } : {} }), env);
  const post = (path, cookie, origin = "https://app.test") => worker.default.fetch(req(path, { method: "POST", headers: { ...(origin ? { Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}), "Content-Type": "application/json" }, body: "{}" }), env);
  const cookieOf = (res) => (res.headers.getSetCookie().find((c) => c.startsWith("__Host-yappa_session=")) || "").split(";")[0];
  const cb = (query, state = "st8") => get("/auth/callback?" + query, "__Host-yappa_oauth_state=" + state);

  // Signed out: only the sign-in page; no app, no data.
  let r = await get("/");
  let body = await r.text();
  check("signed out: the front page is just a sign-in page", r.status === 200 && body.includes("Sign in with Twitch") && !body.includes("/app.js") && !body.includes('id="chat"'));
  check("the sign-in page links to the self-hosting guide", /href="https:\/\/github\.com\/0x9-ca\/yappa\/blob\/main\/docs\/SELF-HOSTING\.md"/.test(body));
  r = await get("/api/status");
  check("signed out: the API answers 401 signedOut", r.status === 401 && (await r.json()).signedOut === true);
  r = await get("/api/streams?ids=1");
  check("signed out: even the public Twitch lookups need a sign-in", r.status === 401);
  r = await post("/api/chat/send");
  check("signed out: POSTs are refused too", r.status === 401);
  r = await post("/api/chat/send", "", null);
  check("a POST from another origin is refused outright", r.status === 403);
  r = await get("/app.js");
  check("the app's own files stay public (no secrets in them)", r.status === 200 && (await r.text()).length > 10000);
  r = await worker.default.fetch(new Request("https://old.test/"), env);
  check("the old address still forwards to the new one without a sign-in", r.status === 200 && (await r.text()).includes("app.test"));
  r = await get("/?error=" + encodeURIComponent("<script>alert(1)</script>"));
  body = await r.text();
  check("the front page never reflects free text from the URL", !body.includes("alert(1)") && !body.includes("&#60;script"));
  r = await get("/?error=denied");
  check("known error codes show a fixed message", (await r.text()).includes("isn&#39;t allowed"));

  r = await get("/auth/login");
  const loc = new URL(r.headers.get("Location"));
  check("sign-in sends you to Twitch with a state that is also in a cookie",
    r.status === 302 && loc.host === "id.twitch.tv" && loc.searchParams.get("redirect_uri") === "https://app.test/auth/callback" && (r.headers.get("Set-Cookie") || "").includes("__Host-yappa_oauth_state=" + loc.searchParams.get("state") + "; Path=/; HttpOnly; Secure"));
  r = await get("/auth/callback?code=abc&state=st8", "twitch_oauth_state=st8");
  check("a state cookie without the __Host- prefix (which another subdomain could plant) isn't accepted", r.headers.get("Location") === "/?error=state");

  // An allowed account (login matching ignores case).
  r = await cb("code=abc&state=st8");
  const sess = cookieOf(r);
  check("allowed account: signed in, Twitch tokens kept in that account's Durable Object (named by Twitch id)",
    r.status === 302 && r.headers.get("Location") === "/" && !!sess && JSON.stringify(calls.stored) === '[["4242","AllowedUser","at"]]', JSON.stringify(calls.stored));
  check("the session cookie is host-locked, HttpOnly, Secure and SameSite", /^__Host-yappa_session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax/.test(r.headers.getSetCookie().find((c) => c.startsWith("__Host-yappa_session=")) || ""));
  r = await get("/api/status", sess);
  check("with the session the API answers, from the Durable Object of that Twitch id", r.status === 200 && calls.names.at(-1) === "4242");
  r = await get("/", sess);
  body = await r.text();
  check("with the session the front page is the app (and the cookie is renewed)", body.includes("/app.js") && !!cookieOf(r));

  // The cookie can't be forged, edited or reused after it expires.
  const [payload, sig] = sess.split("=")[1].split(".");
  const evil = btoa(JSON.stringify({ u: "999", l: "alloweduser", e: Date.now() + 1e9 })).replace(/=+$/, "");
  r = await get("/api/status", "__Host-yappa_session=" + evil + "." + sig);
  check("an edited cookie is refused", r.status === 401);
  r = await get("/api/status", "__Host-yappa_session=" + payload + ".AAAA");
  check("a cookie with a bad signature is refused", r.status === 401);
  r = await get("/api/status", "__Host-yappa_session=garbage");
  check("a malformed cookie is refused", r.status === 401);
  const old = "__Host-yappa_session=" + (await worker.signSession(env, "4242", "alloweduser", Date.now() - 31 * 86400e3));
  r = await get("/api/status", old);
  check("an expired cookie is refused", r.status === 401);
  const other = { ...env, SESSION_SECRET: "t".repeat(48) };
  r = await worker.default.fetch(req("/api/status", { headers: { Cookie: sess } }), other);
  check("a cookie signed with a different secret is refused", r.status === 401);
  const weak = await worker.signSession({ ...env, SESSION_SECRET: "short" }, "1", "a").then(() => "signed", () => "refused");
  check("a weak SESSION_SECRET is refused rather than used", weak === "refused");

  // Allowlist rules.
  check("allowlist: logins match any case, numeric ids match, others and an empty list don't",
    worker.isAllowed(env, "1", "ALLOWEDUSER") && worker.isAllowed(env, "777", "renamed") && !worker.isAllowed(env, "5", "stranger") && !worker.isAllowed({ ...env, ALLOWED_LOGINS: "" }, "4242", "alloweduser") && !worker.isAllowed({ ...env, ALLOWED_LOGINS: undefined }, "4242", "alloweduser"));
  check("allowlist: an all-digit entry is an id only, so a login made of those digits isn't let in", !worker.isAllowed(env, "5", "777") && worker.isAllowed(env, "777", "777"));
  r = await worker.default.fetch(req("/api/status", { headers: { Cookie: sess } }), { ...env, ALLOWED_LOGINS: "somebodyelse" });
  check("taking a login off the list ends its existing sessions at once", r.status === 401);

  // Someone not on the list.
  const storedBefore = calls.stored.length, revokedBefore = calls.revoked;
  twitchLogin = { user_id: "5", login: "stranger" };
  r = await cb("code=abc&state=st8");
  check("a stranger is refused: no session, no tokens kept, the Twitch grant revoked",
    r.status === 302 && r.headers.get("Location") === "/?error=denied" && !cookieOf(r) && calls.stored.length === storedBefore && calls.revoked === revokedBefore + 1);
  twitchLogin = { user_id: "777", login: "renamed_later" };
  r = await cb("code=abc&state=st8");
  check("an account on the list by numeric id signs in whatever its login is", r.status === 302 && r.headers.get("Location") === "/" && !!cookieOf(r));

  // Broken callbacks.
  r = await cb("code=abc&state=other");
  check("a callback whose state doesn't match the cookie is refused", r.headers.get("Location") === "/?error=state" && !cookieOf(r));
  r = await get("/auth/callback?code=abc&state=st8");
  check("a callback without the state cookie is refused", r.headers.get("Location") === "/?error=state");
  r = await cb("error=access_denied&error_description=" + encodeURIComponent("<b>hi</b>"));
  check("cancelling at Twitch comes back with a fixed code, not Twitch's text", r.headers.get("Location") === "/?error=cancelled");

  // Diagnostics.
  let j;
  r = await get("/api/diag");
  check("diagnostics need a session", r.status === 401);
  r = await get("/api/diag", sess);
  j = await r.json();
  check("diagnostics give the deployed version and the connection's permissions, never tokens", r.status === 200 && j.version.id === "0123456789abcdef" && j.twitch.scopes[0] === "user:read:chat" && !/token/i.test(JSON.stringify(j)), JSON.stringify(j));
  // X/Twitter preview route.
  const calls2 = { api: [], media: [] };
  const realFetch2 = globalThis.fetch;
  const M = (id) => `https://mbedfx.app/_media/x%3A${id}/`;
  const mbedBody = (id) => ({ ok: true, muxing: false, pending: false, post: { platform: "x", canonical: `https://x.com/someone/status/${id}`, createdAt: "2006-03-21T20:50:14.000Z", title: null, text: "hello", sensitive: false,
    author: { name: "Some One", handle: "someone", url: "https://x.com/someone", avatar: M(id) + "avatar" }, counts: { likes: 1 }, media: id === "7005" ? [{ kind: "image", url: M(id) + "0", poster: null, width: 10, height: 10, still: false }] : [], quote: null } });
  globalThis.fetch = async (u, init) => {
    const url = String(u);
    if (url.startsWith("https://mbedfx.app/_api/v1")) {
      const id = decodeURIComponent(url.split("url=")[1]).split("/").pop();
      calls2.api.push(url);
      if (id === "7002") return Response.json({ ok: false, error: { code: "private", message: "x" } });
      if (id === "7003") return new Response("not json", { status: 200 });
      if (id === "7004") throw new Error("down");
      if (id === "7006") return new Response("busy", { status: 503 });
      return Response.json(mbedBody(id));
    }
    if (url.startsWith("https://mbedfx.app/_media/")) {
      calls2.media.push([url, init && init.redirect]);
      if (url.endsWith("/avatar")) return new Response(null, { status: 302, headers: { location: "https://pbs.twimg.com/profile_images/1/a_normal.jpg" } });
      if (url.includes("x%3A7005")) return new Response(null, { status: 302, headers: { location: "https://pbs.twimg.com/media/photo.jpg" } });
      return new Response("bytes", { status: 200 });
    }
    return realFetch2(u, init);
  };
  r = await get("/api/preview/x?id=7001");
  check("post previews need a session", r.status === 401 && calls2.api.length === 0);
  r = await get("/api/preview/x?id=7001", sess);
  j = await r.json();
  check("a session gets a card, fetched from the preview service by id", r.status === 200 && j.ok && j.card.author.handle === "someone" && calls2.api.length === 1 && calls2.api[0] === "https://mbedfx.app/_api/v1?url=" + encodeURIComponent("https://x.com/i/status/7001"), JSON.stringify(j));
  check("the avatar comes back as its address on X's CDN (the redirect was followed by the Worker, not the browser)", j.card.author.avatar === "https://pbs.twimg.com/profile_images/1/a_normal.jpg" && calls2.media.every(([, mode]) => mode === "manual"), JSON.stringify([j.card.author, calls2.media]));
  await get("/api/preview/x?id=7001", sess);
  check("the same post is remembered, not fetched again", calls2.api.length === 1);
  for (const bad of ["", "abc", "1".repeat(30), "../../etc"]) {
    r = await get("/api/preview/x?id=" + bad, sess);
    if (r.status !== 400) check("a bad post id is refused: " + bad, false);
  }
  check("bad post ids never reach the preview service", calls2.api.length === 1);
  r = await get("/api/preview/x?id=7005", sess);
  j = await r.json();
  check("a post's picture is resolved to X's CDN too", j.ok && j.card.media.kind === "photo" && j.card.media.url === "https://pbs.twimg.com/media/photo.jpg" && j.card.media.width === 10, JSON.stringify(j.card));
  r = await get("/api/preview/x?id=7002", sess);
  j = await r.json();
  check("a private post is a 404 with its reason, remembered briefly", r.status === 404 && j.ok === false && /private/.test(j.error) && (await get("/api/preview/x?id=7002", sess)).status === 404 && calls2.api.filter((x) => x.includes("7002")).length === 1);
  r = await get("/api/preview/x?id=7003", sess);
  check("nonsense from the service is a 502, not a crash", r.status === 502);
  r = await get("/api/preview/x?id=7006", sess);
  check("a failing service is a 502 saying what it answered", r.status === 502 && /503/.test((await r.json()).error));
  r = await get("/api/preview/x?id=7004", sess);
  check("an unreachable service is a 502 with a plain message", r.status === 502 && /reach/.test((await r.json()).error));
  globalThis.fetch = realFetch2;

  // Imgur album preview route.
  const imgurCalls = [];
  globalThis.fetch = async (u, init) => {
    const url = String(u);
    if (url.startsWith("https://api.imgur.com/3/")) {
      imgurCalls.push([url, init && init.headers && init.headers.Authorization]);
      const [, kind, id] = /\/3\/(album|image)\/(\w+)/.exec(url);
      if (id === "Gone404") return Response.json({ success: false }, { status: 404 });
      if (id === "Busy503") return new Response("busy", { status: 503 });
      if (id === "Single1" && kind === "album") return Response.json({ success: false }, { status: 404 });
      if (id === "Single1") return Response.json({ data: { id: "Single1", title: null, type: "image/png", animated: false } });
      if (id === "Mature1") return Response.json({ data: { id: "Mature1", title: "Spicy", nsfw: true, images_count: 1, images: [{ id: "Pic0001", type: "image/jpeg" }] } });
      return Response.json({ data: { id, title: "My album", images_count: 6, images: ["Aaaaa1", "Bbbbb2", "Ccccc3", "Ddddd4", "Eeeee5", "Fffff6"].map((i, n) => ({ id: i, type: n === 1 ? "video/mp4" : "image/jpeg", animated: n === 1, width: 1200, height: 800 })) } });
    }
    return realFetch2(u, init);
  };
  r = await get("/api/preview/imgur?id=Album01");
  check("album previews need a session", r.status === 401 && imgurCalls.length === 0);
  r = await get("/api/preview/imgur?id=Album01", sess);
  j = await r.json();
  check("an album becomes a card: title, true count, the first four pictures on i.imgur.com (a large one, then smaller)",
    r.status === 200 && j.ok && j.card.title === "My album" && j.card.count === 6 && j.card.thumbs.length === 4 && j.card.thumbs[0].url === "https://i.imgur.com/Aaaaa1h.jpg" && j.card.thumbs[1].url === "https://i.imgur.com/Bbbbb2l.jpg" && j.card.thumbs[1].video === true && j.card.thumbs[0].video === false && j.card.thumbs[0].width === 1200 && j.card.thumbs[0].height === 800 && j.card.url === "https://imgur.com/a/Album01" && !j.card.sensitive, JSON.stringify(j));
  await get("/api/preview/imgur?id=Album01", sess);
  check("the same album is remembered, not fetched again", imgurCalls.length === 1);
  for (const bad of ["", "abc", "x".repeat(30), "../../etc", "a b c d e"]) {
    r = await get("/api/preview/imgur?id=" + encodeURIComponent(bad), sess);
    if (r.status !== 400) check("a bad album id is refused: " + bad, false);
  }
  check("bad album ids never reach Imgur", imgurCalls.length === 1);
  r = await get("/api/preview/imgur?id=Single1", sess);
  j = await r.json();
  check("a gallery link that is one picture still gets a card", j.ok && j.card.count === 1 && j.card.thumbs.length === 1 && j.card.thumbs[0].url === "https://i.imgur.com/Single1h.jpg" && j.card.url === "https://imgur.com/gallery/Single1", JSON.stringify(j));
  r = await get("/api/preview/imgur?id=Mature1", sess);
  check("a mature album is flagged so the page doesn't load it", (await r.json()).card.sensitive === true);
  r = await get("/api/preview/imgur?id=Gone404", sess);
  check("a missing album is a 404", r.status === 404);
  r = await get("/api/preview/imgur?id=Busy503", sess);
  check("a failing Imgur is a 502 saying what it answered", r.status === 502 && /503/.test((await r.json()).error));
  check("requests use the website's public client id and no one's credentials", imgurCalls.every(([, h]) => /^Client-ID \w+$/.test(h)));
  globalThis.fetch = realFetch2;

  // Syncing settings between devices.
  const syncReq = (method, bodyObj, cookie = sess) => worker.default.fetch(req("/api/sync", { method, headers: { Cookie: cookie, Origin: "https://app.test", "Content-Type": "application/json" }, ...(bodyObj !== undefined ? { body: JSON.stringify(bodyObj) } : {}) }), env);
  r = await get("/api/sync");
  check("sync needs a session", r.status === 401);
  r = await syncReq("GET");
  check("sync: nothing saved yet", (await r.json()).sync === null);
  const good = { at: 1700000000000, settings: { rules: [] }, tabs: ["yappa"], pinned: null };
  r = await syncReq("POST", good);
  check("sync: a valid copy is saved", r.status === 200 && syncSaved && syncSaved.tabs[0] === "yappa");
  r = await syncReq("GET");
  check("sync: ...and read back", (await r.json()).sync.at === good.at);
  for (const [label, bad] of [["a bad time", { ...good, at: "now" }], ["settings that aren't an object", { ...good, settings: [] }], ["tabs that aren't channel names", { ...good, tabs: ["<script>"] }], ["too many tabs", { ...good, tabs: Array(101).fill("a") }], ["a bad pinned name", { ...good, pinned: "x y" }], ["oversized settings", { ...good, settings: { big: "x".repeat(70000) } }]]) {
    r = await syncReq("POST", bad);
    check("sync refuses " + label, r.status === 400);
  }
  r = await worker.default.fetch(req("/api/sync", { method: "POST", headers: { Cookie: sess, Origin: "https://evil.test", "Content-Type": "application/json" }, body: JSON.stringify(good) }), env);
  check("sync from another origin is refused", r.status === 403);

  // Bodies that aren't what a route expects.
  const postBody = (path, body, headers = {}) => worker.default.fetch(req(path, { method: "POST", headers: { Origin: "https://app.test", Cookie: sess, "Content-Type": "application/json", ...headers }, body, ...(typeof body === "string" ? {} : { duplex: "half" }) }), env);
  const routes = ["/api/sync", "/api/cycle", "/api/cycle/bump", "/api/hls/master", "/api/chat/subscribe", "/api/chat/send", "/api/chat/unsubscribe", "/api/chat/mod", "/api/chat/automod", "/api/chat/settings", "/api/clips/create", "/api/whispers/subscribe", "/api/whisper", "/api/blocks", ...["announce", "shoutout", "warn", "terms", "terms/remove", "shield", "suspicious", "unbans"].map((x) => "/api/mod/" + x)];
  const crashed = [];
  for (const path of routes) for (const b of ["null", "[]", "1", "nope"]) { r = await postBody(path, b); if (r.status >= 500) crashed.push(path + " " + b + " " + r.status); }
  check("a body of null, a list, a number or no JSON at all never crashes a POST route", crashed.length === 0, crashed.join("; "));
  r = await postBody("/api/sync", JSON.stringify({ ...good, settings: { big: "x".repeat(600000) } }));
  check("an oversized request is refused with 413", r.status === 413 && (await r.json()).ok === false);
  let pulled = 0;
  r = await postBody("/api/sync", new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(100000)); } }));
  check("...also when it doesn't declare its length, without reading on", r.status === 413 && pulled < 12, String(pulled));
  r = await postBody("/api/sync", JSON.stringify({ ...good, settings: { big: "x".repeat(255000) } }));
  check("a 250 KB settings sync fits through (whether it's stored is up to the sync limit)", r.status !== 413);
  r = await postBody("/api/chat/send", JSON.stringify({ broadcaster_id: "9", message: "\u{1F600}".repeat(300) }));
  check("the message limit counts characters: 300 emoji are passed on", r.status === 200 && [...calls.sent.at(-1)].length === 300);
  r = await postBody("/api/chat/send", JSON.stringify({ broadcaster_id: "9", message: "x".repeat(501) }));
  check("...and 501 letters are refused", r.status === 400);

  // Failures and version skew.
  const withStub = (extra) => ({ ...env, COLOR_LOOP: { getByName: (n) => ({ ...env.COLOR_LOOP.getByName(n), ...extra }) } });
  const realError = console.error; // these failures are logged on purpose
  const logged = [];
  console.error = (...a) => { logged.push(a.map(String).join(" ")); };
  r = await worker.default.fetch(req("/api/status", { headers: { Cookie: sess } }), withStub({ status: async () => { throw new Error("internal detail"); } }));
  body = await r.text();
  check("an unexpected failure is a plain sentence; the details go to the log", r.status === 500 && !body.includes("internal detail") && /went wrong/.test(body) && logged.some((l) => l.includes("internal detail")), body);
  r = await get("/api/following", sess);
  check("a Durable Object still on older code answers 'updating, try again', not 'signed out'", r.status === 503 && (await r.json()).retry === true);
  let revoked = calls.revoked;
  twitchLogin = { user_id: "4242", login: "alloweduser" };
  storeFails = true;
  r = await cb("code=abc&state=st8");
  storeFails = false;
  check("when the tokens can't be stored you're back at the sign-in page and the new grant is revoked", r.status === 302 && r.headers.get("Location") === "/?error=failed" && !cookieOf(r) && calls.revoked === revoked + 1);
  const storedCount = calls.stored.length;
  revoked = calls.revoked;
  r = await worker.default.fetch(req("/auth/callback?code=abc&state=st8", { headers: { Cookie: "__Host-yappa_oauth_state=st8" } }), { ...env, SESSION_SECRET: "short" });
  check("with an unusable SESSION_SECRET nothing is stored", r.headers.get("Location") === "/?error=failed" && calls.stored.length === storedCount && calls.revoked === revoked + 1);

  // The front page and files.
  for (const code of ["constructor", "toString", "__proto__"]) {
    r = await get("/?error=" + code);
    body = await r.text();
    if (r.status !== 200 || body.includes('role="alert"')) check("an error code that is an object's built-in property is ignored: " + code, false, r.status + " " + body.slice(0, 100));
  }
  // Written out on purpose: loosening these must be a decision, not a side effect.
  const CSP = "script-src 'self' https://player.twitch.tv; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  for (const [who, c] of [["signed out", undefined], ["signed in", sess]]) {
    r = await get("/", c);
    const h = r.headers;
    check("security headers, " + who, h.get("Content-Security-Policy") === CSP && h.get("X-Frame-Options") === "DENY" && h.get("X-Content-Type-Options") === "nosniff" && h.get("Cross-Origin-Opener-Policy") === "same-origin-allow-popups" && h.get("Strict-Transport-Security") === "max-age=31536000", JSON.stringify([...h]));
  }
  const at = (href, init = {}, e = env) => worker.default.fetch(new Request(href, init), e);
  r = await at("https://old.test/");
  body = await r.text();
  const nonce = (/script-src 'nonce-([^']+)'/.exec(r.headers.get("Content-Security-Policy") || "") || [])[1];
  check("the moved page has a language, can't be framed, and allows only its own script", body.includes('<html lang="en">') && !!nonce && body.includes(`<script nonce="${nonce}">`) && /frame-ancestors 'none'/.test(r.headers.get("Content-Security-Policy")) && r.headers.get("X-Frame-Options") === "DENY" && r.headers.get("X-Content-Type-Options") === "nosniff");
  r = await at("https://old.test/auth/login");
  check("signing in at the old address moves you to the new one first", r.status === 302 && r.headers.get("Location") === "/" && !r.headers.get("Set-Cookie"));
  for (const typed of ["App.Test", "https://app.test/", " app.test:443 "]) {
    const e = { ...env, APP_HOST: typed };
    const own = await (await at("https://app.test/", {}, e)).text(), old = await (await at("https://old.test/", {}, e)).text();
    if (!own.includes("Sign in with Twitch") || !old.includes('"https://app.test/"')) check("APP_HOST works however it's typed: " + typed, false);
  }
  const appJs = (await (await get("/", sess)).text()).match(/\/app\.js\?v=\w+/)[0];
  const cacheOf = async (path) => (await get(path)).headers.get("Cache-Control");
  check("files are cached for a year only under their exact version", /immutable/.test(await cacheOf(appJs)) && (await cacheOf("/app.js?v=other")) === "no-store" && (await cacheOf("/app.js")) === "no-store" && (await cacheOf("/sw.js")) === "no-cache" && (await cacheOf("/manifest.webmanifest")) === "no-cache");
  for (const [path, c] of [["/", undefined], ["/", sess], ["/app.js", undefined]]) {
    r = await worker.default.fetch(req(path, { method: "HEAD", headers: c ? { Cookie: c } : {} }), env);
    check(`HEAD ${path}${c ? " (signed in)" : ""} answers like GET, without a body or a cookie`, r.status === 200 && !!r.headers.get("Content-Type") && (await r.text()) === "" && !r.headers.get("Set-Cookie"));
  }
  r = await worker.default.fetch(req("/auth/login", { method: "HEAD" }), env);
  check("HEAD doesn't start a sign-in", !r.headers.get("Set-Cookie"));
  const edge = { "CF-Ray": "abc-LHR" };
  r = await at("http://app.test/x?y=1", { headers: edge });
  check("plain http is redirected to https", r.status === 308 && r.headers.get("Location") === "https://app.test/x?y=1");
  r = await at("http://app.test/api/chat/send", { method: "POST", headers: { ...edge, Origin: "http://app.test", Cookie: sess }, body: "{}" });
  check("...and a POST over it is refused", r.status === 403);
  r = await at("http://app.test/");
  check("wrangler dev (no Cloudflare edge) isn't redirected to the live site, even under its hostname", r.status === 200 && !r.headers.get("Strict-Transport-Security"));

  // Someone taken off the list can still have their stored connection deleted; nothing happens by itself.
  const without = { ...env, ALLOWED_LOGINS: "somebodyelse" };
  r = await at("https://app.test/", { headers: { Cookie: sess } }, without);
  body = await r.text();
  check("a removed account's sign-in page offers Disconnect Twitch, and opening it disconnects nothing", /<form method="post" action="\/auth\/disconnect">/.test(body) && body.includes("AllowedUser") && calls.disconnected.length === 0 && !r.headers.get("Set-Cookie"));
  check("...which other visitors don't see", !(await (await get("/")).text()).includes("/auth/disconnect"));
  const pressDisconnect = (origin = "https://app.test") => at("https://app.test/auth/disconnect", { method: "POST", headers: { Origin: origin, Cookie: sess } }, without);
  r = await pressDisconnect("https://evil.test");
  check("the button only works from our own page", r.status === 403 && calls.disconnected.length === 0);
  disconnectFails = true;
  r = await pressDisconnect();
  check("if that fails it says so and keeps the cookie, to try again", r.status === 303 && r.headers.get("Location") === "/?error=disconnect" && !r.headers.get("Set-Cookie"));
  r = await post("/auth/logout", sess);
  let out = await r.json();
  check("logging out clears the cookie even when Twitch can't be disconnected, and reports that", r.status === 200 && out.ok === true && out.disconnected === false && /__Host-yappa_session=;[^]*Max-Age=0/.test(r.headers.get("Set-Cookie") || ""));
  disconnectFails = false;
  r = await pressDisconnect();
  check("the button deletes the stored connection and clears the cookie", r.headers.get("Location") === "/?error=disconnected" && calls.disconnected.join() === "4242" && /__Host-yappa_session=;[^]*Max-Age=0/.test(r.headers.get("Set-Cookie") || ""));
  check("...and the page confirms it", /disconnected and its stored/.test(await (await get("/?error=disconnected")).text()));
  gen = 0;
  calls.disconnected.length = 0;
  console.error = realError;

  // Logging out.
  r = await post("/auth/logout", sess);
  check("logging out disconnects Twitch for that account and clears the cookie", calls.disconnected.at(-1) === "4242" && /__Host-yappa_session=;[^]*Max-Age=0/.test(r.headers.get("Set-Cookie") || ""));
  r = await get("/api/status", sess);
  check("a copy of the cookie from before the log-out no longer works", r.status === 401 && (await r.json()).signedOut === true);
  twitchLogin = { user_id: "4242", login: "alloweduser" };
  const again = cookieOf(await cb("code=abc&state=st8"));
  check("...also after signing in again, while the new sign-in does", (await get("/api/status", sess)).status === 401 && (await get("/api/status", again)).status === 200);
  check("...and opening the app with it doesn't turn it into a valid one", (await get("/api/status", cookieOf(await get("/", sess)))).status === 401 && (await get("/api/status", cookieOf(await get("/", again)))).status === 200);
  await post("/auth/logout", sess);
  check("logging out with an ended sign-in leaves the new one alone", calls.disconnected.length === 1 && (await get("/api/status", again)).status === 200);
  r = await pressDisconnect();
  check("Disconnect Twitch with an ended sign-in doesn't claim to have deleted anything", r.status === 303 && r.headers.get("Location") === "/?error=ended" && calls.disconnected.length === 1 && /__Host-yappa_session=;[^]*Max-Age=0/.test(r.headers.get("Set-Cookie") || ""));
  body = await (await get("/?error=ended")).text();
  check("...and the page says what to do instead", /already ended, so nothing was disconnected/.test(body) && /settings\/connections/.test(body) && !/stored sign-in is deleted/.test(body));
  r = await at("https://app.test/auth/disconnect", { method: "POST", headers: { Origin: "https://app.test" } }, without);
  check("...nor without any sign-in", r.headers.get("Location") === "/?error=ended" && calls.disconnected.length === 1);
  r = await post("/auth/logout", sess, "https://evil.test");
  check("logging out from another origin is refused", r.status === 403);
  globalThis.fetch = realFetch;
}

// =============== setup guide, README and CI: things that drift from the code ===============
{
  const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
  const pkg = JSON.parse(read("package.json"));
  const ver = (v) => v.match(/\d+/g).map(Number);
  const atLeast = (a, b) => { const [x, y] = [ver(a), ver(b)]; for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return true; };
  const needs = JSON.parse(read("node_modules/wrangler/package.json")).engines.node;
  const guide = read("docs/SELF-HOSTING.md"), readme = read("README.md"), ci = read(".github/workflows/ci.yml");
  const guideNode = (/Node\.js ([\d.]+) or newer/.exec(guide) || [])[1] || "0";
  check("the Node version we ask for is new enough for wrangler (package.json and the guide)", atLeast(pkg.engines?.node || "0", needs) && atLeast(guideNode, needs), JSON.stringify([pkg.engines, guideNode, needs]));
  check("the guide and the config template both warn that the Worker name must not change", /`name` \|.*don't change it/.test(guide) && /never change it[^]*"name":/.test(read("wrangler.sample.jsonc")));
  const privacy = guide.slice(guide.indexOf("## Privacy"));
  check("the guide's privacy notes name every outside service", ["7TV", "BTTV", "FrankerFaceZ", "recent-messages.robotty.de", "mbedfx.app", "Giphy", "Imgur", "Google Translate"].every((x) => privacy.includes(x)));
  const uses = ci.match(/uses: .*/g) || [];
  check("CI: read-only token, not left in the checkout, and actions pinned to a commit", /^permissions:\n  contents: read\n/m.test(ci) && /persist-credentials: false/.test(ci) && uses.length >= 2 && uses.every((x) => /@[0-9a-f]{40} # v\d/.test(x)), JSON.stringify(uses));
  check("CI builds the Worker with wrangler", /run: npm run check:bundle/.test(ci) && /check-bundle/.test(pkg.scripts["check:bundle"] || ""));
  const missing = readdirSync(new URL("../docs/screenshots", import.meta.url)).filter((f) => f.endsWith(".png") && !readme.includes("docs/screenshots/" + f));
  check("README shows every screenshot and gives no counts to keep up to date", !missing.length && !/\(\d+ screens\)/.test(readme), JSON.stringify(missing));
  const social = read("scripts/draw-social.mjs");
  const named = (/Roboto-([\w/]+) \.woff2/.exec(social) || ["", ""])[1].split("/"), used = [...social.matchAll(/"Roboto-(\w+)\.woff2"/g)].map((m) => m[1]);
  check("draw-social.mjs names the font files it reads", used.length > 0 && JSON.stringify(named) === JSON.stringify(used), JSON.stringify([named, used]));
}

// =============== sign-in generations (the Durable Object itself) ===============
{
  const store = new Map();
  const storage = { get: async (k) => structuredClone(store.get(k)), put: async (k, v) => { store.set(k, structuredClone(v)); }, delete: async (k) => store.delete(k) };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 200 });
  const dobj = new worker.ColorLoop({ storage }, { TWITCH_CLIENT_ID: "cid", TWITCH_CLIENT_SECRET: "sec" });
  const signIn = () => dobj.storeTokens({ access_token: "at", refresh_token: "rt", expires_in: 3600 }, { user_id: "1", login: "someone", scopes: [] });
  check("cookies from before generations existed keep working (generation 0)", (await signIn()) === 0 && (await dobj.asSession(0, "diag", [])).value.login === "someone");
  await dobj.disconnectTwitch();
  check("logging out ends them and deletes the tokens", (await dobj.asSession(0, "diag", [])).ended === true && !store.has("tokens"));
  const next = await signIn();
  check("the next sign-in gets the next generation; the old one stays ended", next === 1 && (await dobj.asSession(1, "diag", [])).value.login === "someone" && (await dobj.asSession(0, "diag", [])).ended === true);
  const err = await dobj.asSession(1, "notThere", []).catch((e) => e.message);
  check("an unknown method is worded so the Worker answers 'updating, try again'", /does not implement the method/.test(err));
  globalThis.fetch = realFetch;
}

// =============== limits on what outside services send ===============
{
  const realFetch = globalThis.fetch, realError = console.error;
  console.error = () => {};
  let pulled = 0, cancelled = false;
  const token = { login: "yappa", sig: "a".repeat(40), token: JSON.stringify({ channel: "yappa" }) };
  const answer = (body) => { globalThis.fetch = async () => new Response(body); };
  const endless = () => { pulled = 0; cancelled = false; return new ReadableStream({ pull(c) { pulled++; c.enqueue(new TextEncoder().encode("#EXTM3U\n".padEnd(50000, "x"))); }, cancel() { cancelled = true; } }); };
  answer(endless());
  let m = await relayMaster(token);
  check("an endless playlist is dropped soon after the limit", m.ok === false && m.status === 502 && /unexpected/.test(m.error) && cancelled && pulled < 10, JSON.stringify([m, pulled]));
  answer(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("#EXTM3U\n")); }, pull(c) { c.error(new Error("boom")); } }));
  m = await relayMaster(token);
  check("a playlist that breaks off is the usual plain 502", m.ok === false && m.status === 502 && /Couldn't reach/.test(m.error), JSON.stringify(m));
  const euro = new TextEncoder().encode("#EXTM3U\n\u20ac");
  answer(new ReadableStream({ start(c) { c.enqueue(euro.slice(0, -1)); c.enqueue(euro.slice(-1)); c.close(); } }));
  m = await relayMaster(token);
  check("a character split between chunks survives", m.ok && m.playlist === "#EXTM3U\n\u20ac");
  answer(endless());
  m = await lib.fetchX("990001");
  check("an endless answer from the preview service is dropped", m.ok === false && m.status === 502 && cancelled && pulled < 30, String(pulled));
  answer(endless());
  m = await lib.fetchImgur("Endless1");
  check("...and from Imgur", m.ok === false && m.status === 502 && cancelled && pulled < 30, String(pulled));
  globalThis.fetch = realFetch;
  console.error = realError;
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
