// Tests that need no browser: request checking, the usher relay, and the Worker itself
// (sign-in, sessions, allowlist, sync) run directly in Node with the Durable Object faked.
// Run with `npm run test:unit`; `npm test` runs these and then the browser tests.
import { readFileSync, readdirSync } from "node:fs";
import { loadBundles, makeColorLoop } from "./support.mjs";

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
  const calls = { stored: [], disconnected: [], revoked: 0, names: [], said: [] };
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
      setCycle: async () => ({ enabled: false }), cycleBump: async () => ({ enabled: false }), chatUnsubscribe: async () => {},
      status: async () => ({ ok: true, twitch: null }),
      diag: async () => ({ login: "alloweduser", userId: name, scopes: ["user:read:chat"], expiresAt: 1, validatedAt: 2 }),
      chatSend: async (_id, message) => { calls.said.push(message); return { ok: true, messageId: "m1" }; },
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
  // Message length: an emoji is one character, as in the message box.
  const say = (message) => worker.default.fetch(req("/api/chat/send", { method: "POST", headers: { Origin: "https://app.test", Cookie: sess, "Content-Type": "application/json" }, body: JSON.stringify({ broadcaster_id: "1", message }) }), env);
  check("a chat message can have 500 characters, emoji counting as one", (await say("\u{1F600}".repeat(500))).status === 200 && calls.said.at(-1).length === 1000);
  check("501 characters are refused", (await say("a".repeat(501))).status === 400 && (await say("\u{1F600}".repeat(499) + "ab")).status === 400 && calls.said.length === 1);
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
  // A flood of different posts: the page spaces them out (queuedPreview). Here none may wait for another's answer, or the Workers runtime kills it.
  let letGo, asked = 0;
  const held = new Promise((ok) => { letGo = ok; });
  const quickFetch = globalThis.fetch;
  globalThis.fetch = async (u, init) => { if (String(u).startsWith("https://mbedfx.app/_api/v1")) { asked++; await held; } return quickFetch(u, init); };
  const flood = Array.from({ length: 25 }, (_, i) => get("/api/preview/x?id=" + (7100 + i), sess));
  await new Promise((ok) => setTimeout(ok, 50));
  const together = asked;
  letGo();
  check("no preview lookup waits for another request's", together === 25 && (await Promise.all(flood)).every((x) => x.status === 200), String(together));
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
  for (const [label, bad] of [["a bad time", { ...good, at: "now" }], ["settings that aren't an object", { ...good, settings: [] }], ["tabs that aren't channel names", { ...good, tabs: ["<script>"] }], ["too many tabs", { ...good, tabs: Array(101).fill("a") }], ["a bad pinned name", { ...good, pinned: "x y" }], ["oversized settings", { ...good, settings: { big: "é".repeat(130000) } }]]) {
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
  check("the message limit counts characters: 300 emoji are passed on", r.status === 200 && [...calls.said.at(-1)].length === 300);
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
  syncSaved = null;
  r = await syncReq("POST", { ...good, user: "777" });
  j = await r.json();
  check("sync: data of another account (signed in since from another browser tab) is refused", r.status === 409 && j.otherAccount === true && syncSaved === null, JSON.stringify(j));
  r = await syncReq("POST", { ...good, user: "4242" });
  check("sync: ...the signed-in account's own is stored", r.status === 200 && syncSaved && syncSaved.at === good.at);
  check("sync: ...and the copy isn't handed to a page showing another account", (await get("/api/sync?user=777", sess)).status === 409 && (await get("/api/sync?user=4242", sess)).status === 200);
  // Something breaking on our side (a Durable Object reset, say) is marked as passing, so a join is tried again.
  {
    const quiet = console.error;
    console.error = () => {};
    r = await worker.default.fetch(req("/api/chat/subscribe", { method: "POST", headers: { Cookie: sess, Origin: "https://app.test", "Content-Type": "application/json" }, body: '{"channel":"yappa","session_id":"s"}' }), { ...env, COLOR_LOOP: { idFromName: (n) => n, getByName: () => { throw new Error("internal error; reference = abc"); }, get: () => { throw new Error("internal error; reference = abc"); } } });
    console.error = quiet;
    const b = await r.json();
    check("an internal error answers 500 and says to try again", r.status === 500 && b.ok === false && b.retry === true, r.status + " " + JSON.stringify(b));
  }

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
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 200 });
  const { loop: dobj, data: store } = makeColorLoop(worker.ColorLoop, { TWITCH_CLIENT_ID: "cid", TWITCH_CLIENT_SECRET: "sec" });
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

// =============== the Durable Object: tokens, joining, moderation (the real class on faked storage) ===============
{
  const env = { TWITCH_CLIENT_ID: "cid", TWITCH_CLIENT_SECRET: "sec", CF_VERSION_METADATA: { id: "v1", timestamp: "2026-10-14T00:00:00Z" } };
  const signIn = new URL((await worker.default.fetch(new Request("https://app.test/auth/login"), { ...env, APP_HOST: "app.test" })).headers.get("Location"));
  const ALL = signIn.searchParams.get("scope").split(" ");
  const HOUR = 3600e3;
  const tokens = (extra = {}) => ({ accessToken: "A1", refreshToken: "R1", expiresAt: Date.now() + 3 * HOUR, validatedAt: Date.now(), userId: "111", login: "testuser", scopes: ALL, ...extra });
  const data = (d, extra = {}) => Response.json({ data: d, ...extra });
  const refused = (status, message) => Response.json({ message }, { status });
  const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
  const turn = () => new Promise((r) => setTimeout(r, 5));

  // Twitch: `on` maps "METHOD /path" to an answer; anything else gets a harmless default. Every request is logged.
  let on = {}, seen = [], subs = 0;
  const count = (key) => seen.filter((s) => s.key === key).length;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, init = {}) => {
    const url = new URL(String(u));
    const key = (init.method || "GET") + " " + url.pathname.replace(/^\/(helix|oauth2)/, "");
    const s = { key, q: url.searchParams, headers: init.headers || {}, signal: init.signal, body: init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body ? JSON.parse(init.body) : null };
    seen.push(s);
    if (on[key]) { const r = await on[key](s); if (r) return r; }
    switch (key) {
      case "POST /token": return Response.json({ access_token: "A2", refresh_token: "R2", expires_in: 14400, scope: [] });
      case "GET /validate": return Response.json({ client_id: "cid", login: "testuser", user_id: "111", scopes: ALL, expires_in: 9999 });
      case "GET /users": return data([{ id: "999", login: "somechan", display_name: "SomeChan", profile_image_url: "" }]);
      case "POST /eventsub/subscriptions": return data([{ id: "sub-" + ++subs }]);
      case "POST /chat/messages": return data([{ message_id: "m" + seen.length, is_sent: true }]);
      case "DELETE /eventsub/subscriptions": case "PUT /chat/color": case "POST /revoke": return new Response(null, { status: 204 });
      default: return data([]);
    }
  };
  const make = (stored = {}, handlers = {}) => { on = handlers; seen = []; return makeColorLoop(worker.ColorLoop, env, { tokens: tokens(), ...stored }); };
  let d, r;

  // Refreshing
  d = make({ tokens: tokens({ expiresAt: 0 }) });
  await Promise.all([d.loop.chatSend("999", "a"), d.loop.chatSend("999", "b"), d.loop.chatters("999")]);
  check("requests that need a refresh at the same time share one", count("POST /token") === 1 && d.data.get("tokens").refreshToken === "R2" && seen.filter((s) => s.key === "POST /chat/messages").every((s) => s.headers.Authorization === "Bearer A2"));
  d = make({ tokens: tokens({ expiresAt: 0 }) }, { "POST /token": () => refused(400, "Invalid refresh token") });
  r = await d.loop.chatSend("999", "a");
  check("a refused refresh forgets the grant and says to reconnect", !r.ok && /reconnect your account/.test(r.error) && !d.data.has("tokens"));
  d = make({ tokens: tokens({ expiresAt: 0 }) }, { "POST /token": () => refused(503, "busy") });
  await d.loop.chatSend("999", "a");
  check("a refresh Twitch couldn't answer keeps the grant", d.data.get("tokens").refreshToken === "R1");
  d = make({ tokens: tokens({ expiresAt: 0 }) }, { "POST /token": () => { throw new DOMException("timed out", "TimeoutError"); } });
  r = await d.loop.chatSend("999", "a");
  check("...as does one that timed out", d.data.get("tokens").refreshToken === "R1" && /didn't answer in time/.test(r.error), r.error);

  // Logging out and signing in while something is on its way
  d = make({}, { "DELETE /eventsub/subscriptions": () => refused(401, "Invalid OAuth token") });
  const late = d.loop.chatUnsubscribe(["x"]);
  await d.loop.disconnectTwitch();
  await late;
  check("a request that finds its token revoked by a logout doesn't bring the grant back", !d.data.has("tokens") && count("POST /token") === 0);
  let g = gate();
  d = make({ tokens: tokens({ expiresAt: 0 }) }, { "POST /token": () => g.p });
  let pending = d.loop.chatSend("999", "a");
  await turn();
  await d.loop.disconnectTwitch();
  g.open();
  r = await pending;
  check("a refresh that finishes after logging out is thrown away and revoked", !r.ok && !d.data.has("tokens") && seen.some((s) => s.key === "POST /revoke" && s.body.token === "A2"));
  g = gate();
  d = make({ tokens: tokens({ expiresAt: 0, scopes: ["user:write:chat"] }) }, { "POST /token": () => g.p });
  pending = d.loop.chatSend("999", "a");
  await turn();
  await d.loop.storeTokens({ access_token: "A9", refresh_token: "R9", expires_in: 14400 }, { user_id: "111", login: "testuser", scopes: ALL });
  g.open();
  r = await pending;
  check("a sign-in during a refresh wins, with its new permissions", r.ok && d.data.get("tokens").refreshToken === "R9" && d.data.get("tokens").scopes.includes("clips:edit") && count("POST /revoke") === 0);

  // The hourly validation
  g = gate();
  const stale = () => tokens({ validatedAt: Date.now() - 2 * HOUR });
  d = make({ tokens: stale() }, { "GET /validate": () => g.p });
  pending = Promise.all([d.loop.chatSend("999", "a"), d.loop.chatSend("999", "b")]);
  await turn();
  d.data.set("tokens", tokens({ accessToken: "A5", refreshToken: "R5" })); // someone else refreshed meanwhile
  g.open();
  await pending;
  check("a slow validation is shared, and doesn't overwrite newer tokens", count("GET /validate") === 1 && d.data.get("tokens").refreshToken === "R5");
  for (const [why, answer] of [["503", () => refused(503, "down")], ["a dropped connection", () => { throw new Error("connection lost"); }]]) {
    d = make({ tokens: stale() }, { "GET /validate": answer });
    r = [await d.loop.chatSend("999", "a"), await d.loop.chatSend("999", "b")];
    check("chat still works when validation fails with " + why + ", and it isn't asked again at once", r.every((x) => x.ok) && count("GET /validate") === 1 && d.data.get("tokens").validatedAt < Date.now() - HOUR);
  }
  d = make({ tokens: stale() }, { "GET /validate": () => refused(401, "invalid access token") });
  r = await d.loop.chatSend("999", "a");
  check("a token the validation refuses is refreshed", r.ok && d.data.get("tokens").accessToken === "A2");
  d = make({ tokens: stale() }, { "GET /validate": () => Response.json({ login: "renamed", user_id: "111", scopes: ["user:write:chat"] }) });
  await d.loop.chatSend("999", "a");
  r = await d.loop.status();
  check("a renamed account shows its new login after a validation, and the scopes Twitch reports", r.twitch.login === "renamed" && r.twitch.missingScopes.includes("user:read:chat"));
  d = make({ tokens: tokens({ expiresAt: 0 }) }, { "POST /token": () => refused(400, "Invalid refresh token") });
  r = await d.loop.status();
  check("status says disconnected in the very call that found the grant gone", r.twitch === null);

  // A new deploy
  const later = "2026-10-15T00:00:00Z";
  g = gate();
  d = make({ tokens: tokens({ expiresAt: 0 }) }, { "POST /token": () => g.p });
  pending = d.loop.chatSend("999", "a");
  await turn();
  const restart = d.loop.syncVersion(later);
  await turn();
  const early = d.log.aborted.length;
  g.open();
  await Promise.all([restart, pending]);
  check("restarting for a new deploy waits until a running refresh is stored", early === 0 && d.log.aborted.length === 1 && d.log.synced === 1 && d.data.get("tokens").refreshToken === "R2");
  d = make();
  await d.loop.syncVersion(env.CF_VERSION_METADATA.timestamp);
  await d.loop.syncVersion("2026-10-13T00:00:00Z");
  check("the same or an older deploy doesn't restart it", d.log.aborted.length === 0);

  // Joining
  const MODERATES = { "GET /moderation/channels": () => data([{ broadcaster_id: "999" }]) };
  const typesAsked = () => seen.filter((s) => s.key === "POST /eventsub/subscriptions").map((s) => s.body.type + "@" + s.body.version);
  d = make({}, MODERATES);
  r = await d.loop.chatSubscribe("somechan", "sock", { modLog: true });
  check("joining a channel you moderate asks for chat, raids and every moderator feed, for this socket", r.ok && r.isMod === true && r.automod && r.feeds.modLog && r.feeds.suspicious && r.feeds.unbans && !r.modUnknown && r.subscriptionIds.length === 13 && typesAsked().includes("channel.moderate@2") && seen.filter((s) => s.body && s.body.transport).every((s) => s.body.transport.session_id === "sock"), JSON.stringify([r, typesAsked()]));
  const NEEDS = ["blocked_terms", "chat_settings", "unban_requests", "banned_users", "chat_messages", "warnings"];
  check("signing in asks for every permission the moderator log needs", [...NEEDS.map((n) => "moderator:manage:" + n), "moderator:read:moderators", "moderator:read:vips"].every((s) => ALL.includes(s)));
  let tried = 0;
  for (const s of [...NEEDS.map((n) => "moderator:manage:" + n), "moderator:read:moderators", "moderator:read:vips"]) {
    d = make({ tokens: tokens({ scopes: ALL.filter((x) => x !== s) }) }, MODERATES);
    r = await d.loop.chatSubscribe("somechan", "sock", { modLog: true });
    if (r.feeds.modLog || typesAsked().some((t) => t.startsWith("channel.moderate@"))) tried++;
  }
  check("...and the log isn't requested when any one of them is missing", tried === 0);
  check("a read permission does where Twitch accepts one", toolsLib.canReadModLog([...NEEDS.map((n) => "moderator:read:" + n), "moderator:read:moderators", "moderator:read:vips"]) && !toolsLib.canReadModLog(undefined));

  const uuid = (n) => "0000000" + n + "-1111-4222-8333-444455556666";
  let n = 0;
  d = make({}, { "POST /eventsub/subscriptions": () => refused(409, "subscription already exists: " + uuid(++n % 10)) });
  r = await d.loop.chatSubscribe("somechan", "sock");
  check("joining again after a lost answer works, with the subscriptions that already exist", r.ok && r.subscriptionIds.length === 7 && r.subscriptionIds.includes(uuid(1)), JSON.stringify(r));
  d = make({}, { "POST /eventsub/subscriptions": () => refused(409, "subscription already exists") });
  r = [await d.loop.chatSubscribe("somechan", "sock"), await d.loop.whisperSubscribe("sock")];
  check("...also when Twitch doesn't name them (then there's no id to end later)", r[0].ok && r[0].subscriptionIds.length === 0 && r[1].ok === true && !r[1].id, JSON.stringify(r));
  d = make({}, { ...MODERATES, "POST /eventsub/subscriptions": (s) => s.body.type === "channel.chat.clear" && refused(503, "busy") });
  r = await d.loop.chatSubscribe("somechan", "sock");
  check("a join that half fails takes back what it created", !r.ok && /\(503\)/.test(r.error) && count("DELETE /eventsub/subscriptions") === typesAsked().length - 1);

  let down = true;
  d = make({}, { "GET /moderation/channels": () => (down ? refused(503, "busy") : data([{ broadcaster_id: "999" }])) });
  r = await d.loop.chatSubscribe("somechan", "sock");
  check("when Twitch can't say whether you moderate, the join works and says it's unknown", r.ok && r.isMod === null && r.modUnknown === true);
  down = false; seen = [];
  r = await d.loop.chatSubscribe("somechan", "sock", { modOnly: true });
  check("asking again adds just the moderator feeds", r.ok && r.isMod === true && !r.modUnknown && r.automod && !typesAsked().some((t) => /channel\.(chat|raid)/.test(t)) && r.subscriptionIds.length === 5, JSON.stringify(typesAsked()));
  down = true;
  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60e3;
  r = await d.loop.chatSubscribe("somechan", "sock");
  Date.now = realNow;
  check("a later failure goes by the last list Twitch gave", r.isMod === true && !r.modUnknown);
  d = make({ tokens: tokens({ scopes: ["user:read:chat"] }) });
  r = await d.loop.chatSubscribe("somechan", "sock");
  check("without the permission to look it up it's just not known (nothing to ask again)", r.ok && r.isMod === null && !r.modUnknown);

  // Sending, and color cycling
  d = make();
  await d.loop.chatSend("999", "hello", "parent1");
  const sent = seen.find((s) => s.key === "POST /chat/messages").body;
  check("a message goes to the channel, from you, as a reply", JSON.stringify(sent) === '{"broadcaster_id":"999","sender_id":"111","message":"hello","reply_parent_message_id":"parent1"}', JSON.stringify(sent));
  g = gate();
  d = make({ cycle: { enabled: true, changes: 4 } }, { "PUT /chat/color": () => g.p });
  r = await Promise.race([d.loop.chatSend("999", "a"), new Promise((res) => setTimeout(() => res("waited"), 200))]);
  check("a sent message is confirmed without waiting for the color change", r.ok === true, JSON.stringify(r));
  const bump = d.loop.cycleBump(r.messageId), shown = d.loop.status();
  g.open();
  const cyc = [await bump, (await shown).cycle];
  check("...whose result the next status or bump waits for, counting the message once", cyc.every((c) => c.changes === 5 && /^#/.test(c.lastColor)) && count("PUT /chat/color") === 1, JSON.stringify(cyc));
  g = gate();
  d = make({ cycle: { enabled: true, changes: 0 } }, { "PUT /chat/color": () => g.p });
  await d.loop.chatSend("999", "a");
  await d.loop.chatSend("999", "b");
  await turn();
  await d.loop.setCycle(false);
  g.open();
  await Promise.all(d.log.waiting);
  check("turning cycling off stops the changes still waiting their turn", count("PUT /chat/color") === 1 && d.data.get("cycle").enabled === false);
  d = make({}, { "POST /chat/messages": () => { throw new DOMException("timed out", "TimeoutError"); } });
  r = await d.loop.chatSend("999", "a");
  check("a send that timed out says it may have gone through, and isn't repeated", !r.ok && /may have gone through/.test(r.error) && count("POST /chat/messages") === 1);

  // Moderation requests
  d = make();
  await d.loop.chatMod("999", "timeout", { userId: "5", duration: 60, reason: "spam" });
  await d.loop.chatMod("999", "ban", { userId: "5" });
  await d.loop.chatMod("999", "unban", { userId: "5" });
  await d.loop.chatMod("999", "delete", { messageId: "msg1" });
  const mod = seen.map((s) => s.key + " " + s.q + " " + JSON.stringify(s.body));
  check("timeout, ban, unban and delete ask for the right thing, as you", JSON.stringify(mod) === JSON.stringify([
    'POST /moderation/bans broadcaster_id=999&moderator_id=111 {"data":{"user_id":"5","duration":60,"reason":"spam"}}',
    'POST /moderation/bans broadcaster_id=999&moderator_id=111 {"data":{"user_id":"5"}}',
    "DELETE /moderation/bans broadcaster_id=999&moderator_id=111&user_id=5 null",
    "DELETE /moderation/chat broadcaster_id=999&moderator_id=111&message_id=msg1 null"]), JSON.stringify(mod));
  d = make();
  await d.loop.automodAction("h1", true);
  await d.loop.automodAction("h2", false);
  await d.loop.setShield("999", true);
  await d.loop.block("5", true);
  await d.loop.block("5", false);
  check("AutoMod allow and deny, Shield Mode and blocking aren't mixed up", seen[0].body.action === "ALLOW" && seen[1].body.action === "DENY" && seen[1].body.msg_id === "h2" && seen[2].body.is_active === true && seen[3].key === "PUT /users/blocks" && seen[4].key === "DELETE /users/blocks");

  // The tools' refusals
  d = make({}, { "GET /moderation/banned": () => data([{ user_id: "5", user_login: "x", user_name: "X", created_at: "c", expires_at: "", reason: "", moderator_login: "m", moderator_name: "M" }]) });
  r = await d.loop.bannedUsers("999");
  check("someone else's banned list isn't asked for: Twitch only gives it to the owner", !r.ok && /owner/.test(r.error) && !r.needsScope && seen.length === 0);
  r = await d.loop.bannedUsers("111");
  check("your own is", r.ok && r.bans[0].name === "X" && seen[0].q.get("broadcaster_id") === "111");
  d = make({}, { "POST /whispers": () => refused(401, "The user in the from_user_id query parameter must have a verified phone number.") });
  r = await d.loop.whisper("5", "hi");
  check("a whisper refused for want of a verified phone number says so, not 'reconnect'", !r.ok && /verified phone number/.test(r.error) && !/[Rr]econnect/.test(r.error) && !r.needsScope, JSON.stringify(r));
  d = make({}, { "POST /whispers": () => refused(401, "Missing scope: user:manage:whispers") });
  r = await d.loop.whisper("5", "hi");
  check("a missing permission still offers a reconnect, with Twitch's reason", r.needsScope === true && /Missing scope/.test(r.error) && /Reconnect Twitch/.test(r.error), JSON.stringify(r));
  d = make({ tokens: tokens({ expiresAt: 0 }) }, { "POST /token": () => refused(400, "Invalid refresh token") });
  r = await d.loop.whisper("5", "hi");
  check("so does a grant that is gone", r.needsScope === true && /expired or was revoked/.test(r.error), JSON.stringify(r));
  d = make({ tokens: tokens({ scopes: [] }) });
  r = await d.loop.announce("999", "hi", "blue");
  check("a tool whose permission is missing never reaches Twitch", r.needsScope === true && seen.length === 0);

  // Long lists
  const endless = () => data([{ id: "x", user_id: "1", broadcaster_id: "1" }], { pagination: { cursor: "more" } });
  d = make({}, { "GET /moderation/blocked_terms": endless, "GET /moderation/unban_requests": endless, "GET /users/blocks": endless, "GET /channels/followed": endless });
  r = [await d.loop.blockedTerms("999"), await d.loop.unbanRequests("999"), await d.loop.blockedUsers(), await d.loop.followed()];
  check("lists too long to fetch whole say that there is more", r.every((x) => x.ok && x.more === true) && r[2].users.length === 30, JSON.stringify(r.map((x) => x.more)));
  d = make();
  r = [await d.loop.blockedTerms("999"), await d.loop.unbanRequests("999"), await d.loop.blockedUsers(), await d.loop.followed()];
  check("complete ones don't", r.every((x) => x.ok && x.more === false));

  // Followed channels: a fresh list isn't overwritten by an older request
  g = gate();
  let first = true;
  d = make({}, { "GET /channels/followed": async () => { if (!first) return data([]); first = false; await g.p; return data([{ broadcaster_id: "1", broadcaster_login: "a", broadcaster_name: "A" }]); } });
  const older = d.loop.followed();
  await turn();
  const fresh = await d.loop.followed(true);
  g.open();
  r = await older;
  check("an older followed list arriving late doesn't replace a fresh one, for anyone", fresh.channels.length === 0 && r.channels.length === 0 && (await d.loop.followed()).channels.length === 0);

  // Emote owners' names
  let namesDown = true;
  d = make({}, {
    "GET /chat/emotes/user": () => data([{ id: "e1", name: "abc", emote_type: "subscriptions", owner_id: "77", format: ["static"] }, { id: "e2", name: "def", emote_type: "subscriptions", owner_id: "78", format: ["static"] }]),
    "GET /users": () => (namesDown ? refused(503, "busy") : data([{ id: "77", display_name: "Owner77" }])),
  });
  r = await d.loop.chatEmotes("999");
  namesDown = false;
  const again = await d.loop.chatEmotes("999"), third = await d.loop.chatEmotes("999");
  check("a failed lookup of emote owners is tried again, and a deleted owner isn't", r.ok && r.emotes[0].owner === "" && again.emotes[0].owner === "Owner77" && third === again && count("GET /chat/emotes/user") === 2);

  // Time limits
  d = make({ tokens: stale() });
  await d.loop.status(); await d.loop.chatSubscribe("somechan", "sock"); await d.loop.followed(); await d.loop.chatSend("999", "a"); await d.loop.disconnectTwitch();
  check("every request to Twitch has a time limit", seen.length > 15 && seen.every((s) => s.signal instanceof AbortSignal));
  const T = toolsLib;
  check("a conflict reads as a sentence and keeps Twitch's reason", T.toolFailure("warn them", 409, "") === "Couldn't warn them: it conflicts with something already set or another change in progress." && T.toolFailure("warn them", 409, "why").endsWith("in progress (why)."));
  for (const bad of ["constructor", "toString", "__proto__"]) check("clips: the period " + bad + " is refused", parseClipsQuery(new URLSearchParams({ broadcaster_id: "1", period: bad })) === "Bad period.");

  // =============== the Worker's routes: what each asks of the Durable Object, and how failures come back ===============
  let uid = 9000, stubCalls = [], answer = { ok: true };
  const wenv = { ...env, SESSION_SECRET: "s".repeat(48), APP_HOST: "app.test", ALLOWED_LOGINS: "routes", COLOR_LOOP: { getByName: () => ({ syncVersion: async () => {}, asSession: async (_gen, m, a) => { stubCalls.push([m, ...a]); if (answer instanceof Error) throw answer; return { value: answer }; } }) } };
  const call = async (method, path, body) => {
    const cookie = "__Host-yappa_session=" + (await worker.signSession(wenv, String(++uid), "routes"));
    stubCalls = [];
    const res = await worker.default.fetch(new Request("https://app.test" + path, { method, headers: { Cookie: cookie, Origin: "https://app.test", "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }), wenv);
    return { status: res.status, json: await res.json(), calls: JSON.stringify(stubCalls) };
  };
  const B = { broadcaster_id: "9" };
  for (const [method, path, body, want] of [
    ["POST", "/api/chat/send", { ...B, message: " hi ", reply_parent_message_id: "p" }, ["chatSend", "9", "hi", "p"]],
    ["POST", "/api/chat/subscribe", { channel: "SomeChan", session_id: "s", mod_log: true }, ["chatSubscribe", "somechan", "s", { modLog: true, modOnly: false }]],
    ["POST", "/api/chat/subscribe", { channel: "somechan", session_id: "s", mod_only: true }, ["chatSubscribe", "somechan", "s", { modLog: false, modOnly: true }]],
    ["POST", "/api/chat/unsubscribe", { ids: ["a", 1, "b"] }, ["chatUnsubscribe", ["a", "b"]]],
    ["POST", "/api/chat/mod", { ...B, action: "timeout", user_id: "5", duration: 60, reason: "r" }, ["chatMod", "9", "timeout", { userId: "5", duration: 60, reason: "r" }]],
    ["POST", "/api/chat/automod", { msg_id: "m", allow: true }, ["automodAction", "m", true]],
    ["POST", "/api/chat/automod", { msg_id: "m" }, ["automodAction", "m", false]],
    ["POST", "/api/chat/settings", { ...B, slow_mode: true, slow_mode_wait_time: 5, junk: 1 }, ["updateSettings", "9", { slow_mode: true, slow_mode_wait_time: 5 }]],
    ["POST", "/api/cycle", { enabled: true }, ["setCycle", true]],
    ["POST", "/api/cycle/bump", { message_id: "m" }, ["cycleBump", "m"]],
    ["POST", "/api/clips/create", { ...B, title: "t", duration: 30 }, ["createClip", "9", { title: "t", duration: 30 }]],
    ["POST", "/api/mod/announce", { ...B, message: "m", color: "blue" }, ["announce", "9", "m", "blue"]],
    ["POST", "/api/mod/shoutout", { ...B, to_login: "other" }, ["shoutout", "9", "other"]],
    ["POST", "/api/mod/warn", { ...B, user_id: "5", reason: "r" }, ["warn", "9", "5", "r"]],
    ["GET", "/api/mod/banned?broadcaster_id=9&after=c", null, ["bannedUsers", "9", "c"]],
    ["POST", "/api/mod/terms", { ...B, text: "bad" }, ["addTerm", "9", "bad"]],
    ["POST", "/api/mod/terms/remove", { ...B, id: "t1" }, ["removeTerm", "9", "t1"]],
    ["POST", "/api/mod/shield", { ...B, active: false }, ["setShield", "9", false]],
    ["POST", "/api/mod/suspicious", { ...B, user_id: "5", status: "RESTRICTED" }, ["suspicious", "9", "5", "RESTRICTED"]],
    ["POST", "/api/mod/unbans", { ...B, id: "r1", status: "denied", text: "no" }, ["resolveUnban", "9", "r1", "denied", "no"]],
    ["POST", "/api/blocks", { user_id: "5", block: false }, ["block", "5", false]],
    ["POST", "/api/whisper", { user_id: "5", message: "m" }, ["whisper", "5", "m"]],
  ]) {
    r = await call(method, path, body);
    check("route " + method + " " + path.split("?")[0] + " → " + want[0], r.status === 200 && r.calls === JSON.stringify([want]), r.status + " " + r.calls);
  }
  answer = { ok: false, error: "x", needsScope: true };
  r = [await call("GET", "/api/mod/terms?broadcaster_id=9"), await call("POST", "/api/clips/create", { ...B })];
  answer = { ok: false, error: "x" };
  r.push(await call("GET", "/api/mod/terms?broadcaster_id=9"), await call("POST", "/api/chat/send", { ...B, message: "m" }));
  check("a missing permission is a 403 and a refusal by Twitch a 502", r.map((x) => x.status).join() === "403,403,502,502");
  const quiet = console.error;
  console.error = () => {};
  r = [];
  for (const e of [new Error("The RPC receiver does not implement the method \"x\""), new Error("A newer Worker version is deployed"), Object.assign(new Error("Network connection lost."), { retryable: true }), new Error("boom")]) { answer = e; r.push(await call("POST", "/api/chat/subscribe", { channel: "somechan", session_id: "s" })); }
  check("a restarting Durable Object is a 503, any other error a 500, and both say to try again", r.map((x) => x.status + ":" + !!x.json.retry).join() === "503:true,503:true,503:true,500:true", JSON.stringify(r));

  // =============== public lookups (the app's own token) ===============
  let cached = null, minted = 0, good = null;
  globalThis.caches = { default: { match: async () => (cached ? new Response(cached) : undefined), put: async (_, res) => { cached = await res.text(); } } };
  const app = (path) => call("GET", path);
  const minting = () => { good = "app" + ++minted; return Response.json({ access_token: good, expires_in: 5e6 }); };
  const needsGood = (s) => (s.headers.Authorization !== "Bearer " + good ? refused(401, "Invalid OAuth token") : undefined);
  on = { "POST /token": minting, "GET /streams": needsGood }; seen = [];
  r = [await app("/api/streams?ids=1"), await app("/api/streams?ids=1")];
  check("the app token is made once and reused", r.every((x) => x.status === 200) && minted === 1);
  // The token is revoked; one request replaces it while another is still being refused with the old one.
  good = "none"; g = gate(); first = true;
  on["GET /streams"] = async (s) => { const bad = needsGood(s); if (first) { first = false; await g.p; } return bad; };
  const slow = app("/api/streams?ids=1");
  await turn();
  r = await app("/api/streams?ids=2");
  g.open();
  check("a late refusal of the old token uses the new one instead of making another", r.status === 200 && (await slow).status === 200 && minted === 2, String(minted));
  good = "none"; r = await app("/api/streams?ids=1");
  check("...and when memory and cache both hold the refused one, a new one is made", r.status === 200 && minted === 3);
  r = [];
  for (const status of [400, 429, 503]) { on["GET /streams"] = () => refused(status, "nope"); r.push(await app("/api/discover/top?after=abc")); }
  check("a refused lookup says what kind of failure it was, never as an empty answer", r.map((x) => x.status + ":" + x.json.ok).join() === "502:false,429:false,502:false" && r[0].json.restart === true && /loading the list again/.test(r[0].json.error) && /rate limiting/.test(r[1].json.error) && r[2].json.error === "Couldn't reach Twitch." && !r[2].json.restart, JSON.stringify(r));
  answer = { ids: ["c1"], total: 1 };
  on["GET /clips"] = () => refused(503, "down");
  check("a page of your own clips fails the same way", (await app("/api/my/clips")).status === 502);

  // Category names: the page that fills the memory still has its names.
  let page = 0;
  on["GET /clips"] = () => data(Array.from({ length: 20 }, (_, i) => ({ id: "c" + i, url: "", title: "", broadcaster_name: "", creator_name: "", view_count: 1, created_at: "", thumbnail_url: "", duration: 1, game_id: i === 0 ? "1" : String(page * 100 + i) })));
  on["GET /games"] = (s) => data(s.q.getAll("id").map((id) => ({ id, name: "G" + id })));
  let unnamed = 0;
  for (page = 1; page <= 120; page++) unnamed += (await app("/api/channel/clips?broadcaster_id=1")).json.clips.filter((c, i) => c.game !== "G" + (i === 0 ? "1" : page * 100 + i)).length;
  check("clips keep their category names however many have been seen", unnamed === 0, unnamed + " without");
  console.error = quiet;

  // Imgur asking for a pause
  let imgur = 0, limited = true;
  globalThis.fetch = async (u) => { imgur++; return limited ? new Response("", { status: 429 }) : Response.json({ data: { id: "x", title: "t", images: [{ id: "Pic0001" }] } }); };
  lib.clearImgurCache();
  const t0 = Date.now();
  r = [await lib.fetchImgur("Limit01", t0), await lib.fetchImgur("Limit02", t0 + 1000)];
  limited = false;
  const after = await lib.fetchImgur("Limit01", t0 + 31000);
  check("when Imgur limits requests it gets a short pause, and the album isn't held against", r.every((x) => !x.ok && x.status === 502) && after.ok && imgur === 2, JSON.stringify([r, after, imgur]));
  globalThis.fetch = realFetch;
}
// =============== sync: whose change wins (the real Durable Object code, with its storage faked) ===============
{
  const { parseSync, MAX_SYNC_BYTES } = lib;
  const device = () => {
    const data = new Map();
    const o = Object.create(worker.ColorLoop.prototype);
    o.ctx = { storage: { get: async (k) => data.get(k), put: async (k, v) => { data.set(k, structuredClone(v)); } } };
    return { data, get: () => o.getSync(), put: (b) => o.putSync(parseSync({ settings: {}, tabs: [], pinned: null, ...b })) };
  };
  const DAY = 86400e3;
  let d = device(), now = Date.now();
  let r = await d.put({ at: now + DAY, settings: { from: "fast clock" } });
  check("sync: a time in the future is stored as the server's now, and reported back", r.stored && Math.abs(r.current.at - now) < 5000 && d.data.get("sync").at === r.current.at, JSON.stringify(r));
  await new Promise((done) => setTimeout(done, 5));
  r = await d.put({ at: Date.now(), settings: { from: "right clock" } });
  check("sync: ...so the next change from a device with the right time is stored", r.stored && d.data.get("sync").settings.from === "right clock");
  d = device();
  d.data.set("sync", { at: now + 365 * DAY, settings: { from: "old version" }, tabs: [], pinned: null });
  r = await d.put({ at: Date.now(), settings: { from: "new" } });
  check("sync: a future copy stored by an older version loses to the next change", r.stored && r.current.at < now + DAY && d.data.get("sync").settings.from === "new");
  d = device();
  d.data.set("sync", { at: now - 1000, settings: { from: "account" }, tabs: [], pinned: null });
  r = await d.put({ at: now - DAY, base: now - 1000, age: DAY, settings: { from: "slow clock" } });
  check("sync: a change made on top of the current copy is always stored, as a newer version", r.stored && r.current.at === now - 999 && !("base" in d.data.get("sync")) && !("age" in d.data.get("sync")), JSON.stringify(r.current));
  d.data.set("sync", { at: now - 60000, settings: { from: "account" }, tabs: [], pinned: null });
  r = await d.put({ at: now + DAY, base: 5, age: 3600e3, settings: { from: "an hour ago" } });
  check("sync: an older change on top of an older copy is refused, whatever its clock says, with the current copy", !r.stored && r.current.settings.from === "account");
  r = await d.put({ at: 5, base: 5, age: 1000, settings: { from: "a second ago" } });
  check("sync: ...a newer one is stored, even from a slow clock", r.stored && Math.abs(r.current.at - (Date.now() - 1000)) < 5000);
  r = await d.put({ at: 5, settings: { from: "older app version" } });
  check("sync: an older copy from an older version of the app is still refused", !r.stored);
  const got = await d.get();
  check("sync: reading it says what time it is on the server", got.settings.from === "a second ago" && Math.abs(got.now - Date.now()) < 5000 && (await device().get()) === null);

  const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  const full = {
    notes: Object.fromEntries(many(300, (i) => [String(1e9 + i), { login: "l".repeat(25), label: "x".repeat(16), color: "#3aa0ff", note: "n".repeat(200) }])),
    bookmarks: many(100, (i) => ({ id: "0b1e4bb6-7f8c-4d6e-9f63-" + i, login: "l".repeat(25), channel: "l".repeat(25), user: "u".repeat(25), color: "#1E90FF", text: "é".repeat(100) + "e".repeat(400), ts: now })),
    snippets: many(30, () => ({ label: "x".repeat(20), text: "é".repeat(100) + "e".repeat(400) })),
    favEmotes: many(60, () => ({ name: "e".repeat(30), url: "https://static-cdn.jtvnw.net/emoticons/v2/emotesv2_" + "0".repeat(32) + "/animated/dark/2.0" })),
  };
  check("sync: every list at the app's own limit fits", typeof parseSync({ at: 1, settings: full, tabs: [], pinned: null }) === "object");
  check("sync: the limit is in bytes, not characters", typeof parseSync({ at: 1, settings: { a: "\u20ac".repeat(MAX_SYNC_BYTES / 2) }, tabs: [], pinned: null }) === "string");
}

// =============== joining a channel: which failures pass ===============
{
  const realFetch = globalThis.fetch;
  const now = Date.now();
  const tokens = { accessToken: "a", refreshToken: "r", expiresAt: now + 3600e3, validatedAt: now, userId: "111", login: "testuser", scopes: [] };
  const join = async (answer) => {
    const { loop } = makeColorLoop(worker.ColorLoop, { TWITCH_CLIENT_ID: "id" }, { tokens });
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes("/helix/users")) return Response.json({ data: u.includes("nobody") ? [] : [{ id: "9", login: "yappa", display_name: "Yappa" }] });
      if (u.includes("/eventsub/subscriptions") && init && init.method === "POST") return answer();
      return Response.json({ data: [] });
    };
    try { return await loop.chatSubscribe(answer ? "yappa" : "nobody", "sess"); } finally { globalThis.fetch = realFetch; }
  };
  const status = (n) => () => Response.json({ message: "x" }, { status: n });
  const dropped = await join(() => { throw new Error("Network connection lost."); });
  check("a dropped connection to Twitch while joining can be retried", dropped.ok === false && dropped.retry === true && /Network connection lost/.test(dropped.error), JSON.stringify(dropped));
  check("so can Twitch being busy or down", (await join(status(503))).retry === true && (await join(status(429))).retry === true);
  const refused = [await join(status(400)), await join(status(403)), await join(null)];
  check("a refusal or an unknown channel is final", refused.every((x) => x.ok === false && !x.retry), JSON.stringify(refused));
}
// =============== Durable Object: what joining a moderated channel subscribes to ===============
{
  const realFetch = globalThis.fetch;
  const types = [];
  globalThis.fetch = async (u, init) => {
    const url = String(u);
    if (url.includes("/eventsub/subscriptions")) { types.push(JSON.parse(init.body).type); return Response.json({ data: [{ id: "s" + types.length }] }); }
    if (url.includes("/users")) return Response.json({ data: [{ id: "4242", login: "testuser", display_name: "TestUser" }] });
    return Response.json({ data: [{}] });
  };
  const join = async (scopes) => {
    types.length = 0;
    const tokens = { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600e3, validatedAt: Date.now(), userId: "4242", login: "testuser", scopes };
    return makeColorLoop(worker.ColorLoop, { TWITCH_CLIENT_ID: "test" }, { tokens }).loop.chatSubscribe("testuser", "sess");
  };
  const r = await join(["moderator:manage:unban_requests"]);
  check("a moderator hears about unban requests being made and being answered", r.ok && r.feeds.unbans && types.includes("channel.unban_request.create") && types.includes("channel.unban_request.resolve"), JSON.stringify([r, types]));
  await join([]);
  check("...but neither is asked for without the permission", !types.some((t) => t.includes("unban")), types.join());
  globalThis.fetch = realFetch;
}


console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
