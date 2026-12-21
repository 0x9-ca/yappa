import * as publicApi from "./app-token";
import { movedHeaders, renderMoved } from "./moved";
import { PAGE_HEADERS, renderLogin, renderPage } from "./page";
import { readLimited } from "./limits";
import { clearSessionCookie, isAllowed, readSession, sessionCookie, signSession, type Session } from "./session";
import { cacheFor, staticFiles } from "./static";
import { relayMaster } from "./usher";
import { parseSync } from "./sync";
import { fetchX, parseXId } from "./previews";
import { fetchImgur, parseImgurId } from "./imgur";
import { parseAnnounce, parseBanned, parseLoginQuery, parseBlock, parseBroadcaster, parseShield, parseShoutout, parseSuspicious, parseTerm, parseTermRemove, parseUnbanResolve, parseSearch, parseTop, parseWarn, parseWhisper } from "./tools";
import { PAGE_SIZE, parseClipsQuery, parseCreateClip, parseOffset, parseVideosQuery } from "./browse";
import { authorizeUrl, exchangeCode, revokeToken, validateToken } from "./twitch";

import { RESTART_REASON } from "./color-loop";
export { ColorLoop } from "./color-loop";

// The __Host- prefix keeps other subdomains from planting one (it requires Secure, Path=/ and no Domain).
const STATE_COOKIE = "__Host-yappa_oauth_state";
// Largest request body accepted: well above a full settings sync (src/sync.ts), the biggest thing the app sends.
const MAX_BODY = 512_000;

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

/** The page still holds another account's data (someone signed in from another browser tab): it must not mix the two. */
function otherAccount(): Response {
  return json({ ok: false, error: "You're signed in with a different account now. Reload the page.", otherAccount: true }, 409);
}

/** A lookup's result, or an error status the client can tell apart from a genuinely empty answer. */
function orFail(data: unknown): Response {
  if (!(data instanceof publicApi.LookupFailure)) return json(data);
  return json({ ok: false, error: data.error, ...(data.restart ? { restart: true } : {}) }, data.status);
}

/** A tool's result: 403 for a missing permission (the page offers a reconnect), 502 for Twitch refusing. */
function toolResult(r: { ok: boolean; needsScope?: boolean }): Response {
  return json(r, r.ok ? 200 : r.needsScope ? 403 : 502);
}

function getCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("Cookie") ?? "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
}

/** Accepts "name", "#name", "@name" or a twitch.tv URL; returns a lowercase login or null. */
function parseChannel(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let s = input.trim().replace(/^https?:\/\/(www\.)?twitch\.tv\//i, "").replace(/^[#@]/, "");
  s = s.split(/[/?#]/)[0].toLowerCase();
  return /^[a-z0-9_]{1,25}$/.test(s) ? s : null;
}

/** APP_HOST as a bare lowercase hostname, however it was typed ("" = not set). */
const appHost = (env: Env): string => String(env.APP_HOST ?? "").trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/:].*$/, "");

/** A POST's JSON object ({} if it isn't one, for the route to refuse), or null if it's too large. */
async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  if (Number(request.headers.get("Content-Length")) > MAX_BODY) return null;
  const text = await readLimited(request.body, MAX_BODY);
  if (text === null) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

const HTML_HEADERS = { ...PAGE_HEADERS, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };

async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  // Only Cloudflare's edge adds CF-Ray: `wrangler dev` can present the live hostname over plain http, and must not land there.
  if (url.protocol === "http:" && request.headers.has("CF-Ray")) {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Use https", { status: 403 });
    url.protocol = "https:";
    return new Response(null, { status: 308, headers: { Location: url.href } });
  }
  // The old address: send the page (only) to the new one. API calls keep working so
  // already-open copies of the app don't break mid-session.
  const home = appHost(env);
  const oldAddress = !!home && !isLocal(url) && url.hostname !== home;
  if (oldAddress && request.method === "GET" && url.pathname === "/") {
    const nonce = crypto.randomUUID();
    return new Response(renderMoved(home, nonce), { headers: movedHeaders(nonce) });
  }
  // The app's own files hold no secrets and no data, so they're public (the manifest and
  // service worker are fetched without the page's cookies in some browsers).
  const file = request.method === "GET" ? staticFiles[url.pathname] : undefined;
  if (file) {
    return new Response(file.body, { headers: { "Content-Type": file.type, "Cache-Control": cacheFor(url) } });
  }

  // Cross-site form/fetch protection for state-changing requests.
  if (request.method === "POST" && request.headers.get("Origin") !== url.origin) {
    return new Response("Bad origin", { status: 403 });
  }

  const redirectUri = `${url.origin}/auth/callback`;

  // Signing in doesn't need a session (it creates one).
  if (request.method === "GET" && url.pathname === "/auth/login") {
    // A sign-in here would only count here. The front page moves this browser, with its data, to the new address first.
    if (oldAddress) return new Response(null, { status: 302, headers: { Location: "/" } });
    const state = crypto.randomUUID();
    return new Response(null, {
      status: 302,
      headers: {
        Location: authorizeUrl(env.TWITCH_CLIENT_ID, redirectUri, state),
        "Set-Cookie": `${STATE_COOKIE}=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
      },
    });
  }
  if (request.method === "GET" && url.pathname === "/auth/callback") return handleCallback(request, env, url, redirectUri);
  if (request.method === "POST" && url.pathname === "/auth/logout") {
    // This browser is signed out whatever happens; the page says so if Twitch is still connected.
    const disconnected = (await disconnect(env, await readSession(request, env))) !== "failed";
    return new Response(JSON.stringify({ ok: true, disconnected }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Set-Cookie": clearSessionCookie },
    });
  }
  // The sign-in page's button for someone taken off the allowlist, who can't reach Log out any more.
  if (request.method === "POST" && url.pathname === "/auth/disconnect") {
    const result = await disconnect(env, await readSession(request, env));
    const headers = new Headers({ Location: `/?error=${{ done: "disconnected", ended: "ended", failed: "disconnect" }[result]}` });
    if (result !== "failed") headers.set("Set-Cookie", clearSessionCookie); // else keep it, to try again
    return new Response(null, { status: 303, headers });
  }

  // Everything else is for allowed, signed-in users only. The allowlist is checked on every
  // request, so removing a login from it ends that person's access immediately.
  const session = await readSession(request, env);
  if (!session || !isAllowed(env, session.uid, session.login)) {
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(renderLogin(url.searchParams.get("error"), session?.login), { headers: HTML_HEADERS });
    }
    return json({ ok: false, error: "Sign in again.", signedOut: true }, 401);
  }

  const input = request.method === "POST" ? await readBody(request) : {};
  if (!input) return json({ ok: false, error: "That's too much data to send at once." }, 413);

  // Public Twitch data: answered with the app token, without waking the user's Durable Object.
  switch (`${request.method} ${url.pathname}`) {
    case "GET /api/streams": {
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter((x) => /^\d+$/.test(x)).slice(0, 100);
      return orFail(await publicApi.streams(env, url.origin, ids));
    }
    case "GET /api/chat/cheermotes": {
      const id = url.searchParams.get("broadcaster_id");
      if (!id) return json({ ok: false, error: "Missing broadcaster_id." }, 400);
      return orFail(await publicApi.cheermotes(env, url.origin, id));
    }
    case "GET /api/chat/badges": {
      const id = url.searchParams.get("broadcaster_id");
      if (!id) return json({ ok: false, error: "Missing broadcaster_id." }, 400);
      return orFail(await publicApi.badges(env, url.origin, id));
    }
    case "GET /api/chat/clip": {
      const id = url.searchParams.get("id") ?? "";
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) return json({ ok: false, error: "Bad clip id." }, 400);
      const result = await publicApi.clip(env, url.origin, id);
      return json(result, result.ok ? 200 : 502);
    }
    // Browsing a channel's clips and VODs: public data, answered with the app token.
    case "GET /api/channel/clips": {
      const q = parseClipsQuery(url.searchParams);
      if (typeof q === "string") return json({ ok: false, error: q }, 400);
      return orFail(await publicApi.clipsPage(env, url.origin, q));
    }
    case "GET /api/channel/videos": {
      const q = parseVideosQuery(url.searchParams);
      if (typeof q === "string") return json({ ok: false, error: q }, 400);
      return orFail(await publicApi.videosPage(env, url.origin, q));
    }
    // Discovery: public data, answered with the app token.
    case "GET /api/discover/search": {
      const q = parseSearch(url.searchParams);
      return typeof q === "string" ? json({ ok: false, error: q }, 400) : orFail(await publicApi.searchChannelsFor(env, url.origin, q));
    }
    case "GET /api/discover/categories": {
      const q = parseSearch(url.searchParams);
      return typeof q === "string" ? json({ ok: false, error: q }, 400) : orFail(await publicApi.categoriesFor(env, url.origin, q.q));
    }
    case "GET /api/discover/top": {
      const q = parseTop(url.searchParams);
      return typeof q === "string" ? json({ ok: false, error: q }, 400) : orFail(await publicApi.topStreamsFor(env, url.origin, q.gameId, q.after));
    }
    case "GET /api/schedule": {
      const id = url.searchParams.get("broadcaster_id") ?? "";
      return /^\d{1,20}$/.test(id) ? orFail(await publicApi.scheduleFor(env, url.origin, id)) : json({ ok: false, error: "Bad broadcaster_id." }, 400);
    }
    // A channel's info sheet and anyone's profile by login: public data.
    case "GET /api/channel/info": {
      const id = parseBroadcaster(url.searchParams);
      return id ? orFail(await publicApi.channelInfoFor(env, url.origin, id)) : json({ ok: false, error: "Bad broadcaster_id." }, 400);
    }
    case "GET /api/lookup/user": {
      const login = parseLoginQuery(url.searchParams);
      return login ? orFail(await publicApi.userByLoginFor(env, url.origin, login)) : json({ ok: false, error: "Enter a Twitch username." }, 400);
    }
    // Preview card for an X/Twitter post linked in chat (see src/previews.ts).
    case "GET /api/preview/x": {
      const id = parseXId(url.searchParams.get("id"));
      if (!id) return json({ ok: false, error: "Bad post id." }, 400);
      const r = await fetchX(id);
      return json(r, r.ok ? 200 : r.status);
    }
    // Preview card for an Imgur album linked in chat (see src/imgur.ts).
    case "GET /api/preview/imgur": {
      const id = parseImgurId(url.searchParams.get("id"));
      if (!id) return json({ ok: false, error: "Bad album id." }, 400);
      const r = await fetchImgur(id);
      return json(r, r.ok ? 200 : r.status);
    }
    // The native player's quality list (see src/usher.ts). No Durable Object needed.
    case "POST /api/hls/master": {
      const result = await relayMaster(input);
      return json(result, result.ok ? 200 : result.status);
    }
  }

  if (request.method === "GET" && url.pathname === "/") {
    // Renewing the cookie on every page load keeps a regularly used sign-in from ever expiring.
    // The page itself needs nothing from the user's Durable Object, so it isn't kept waiting for it.
    return new Response(renderPage(), {
      headers: { ...HTML_HEADERS, "Set-Cookie": sessionCookie(await signSession(env, session.uid, session.login, Date.now(), session.gen)) },
    });
  }

  // The first status call of a page load (it carries ?sync) makes sure the Durable Object runs this
  // deploy's code before anything else is asked of it.
  const stub = sessionStub(await currentStub(env, session.uid, url.pathname === "/api/status" && url.searchParams.has("sync")), session.gen);

  switch (`${request.method} ${url.pathname}`) {

    case "GET /api/following":
      return json(await stub.followed(url.searchParams.has("fresh")));

    case "GET /api/sync":
      if ((url.searchParams.get("user") ?? session.uid) !== session.uid) return otherAccount();
      return json({ ok: true, sync: await stub.getSync() });

    case "POST /api/sync": {
      const blob = parseSync(input);
      if (typeof blob === "string") return json({ ok: false, error: blob }, 400);
      if ((blob.user ?? session.uid) !== session.uid) return otherAccount();
      return json(await stub.putSync(blob));
    }

    case "GET /api/diag":
      return json({ ok: true, version: { id: env.CF_VERSION_METADATA.id, at: env.CF_VERSION_METADATA.timestamp }, twitch: await stub.diag() });

    case "GET /api/status":
      // The first call after opening the app also carries the account's synced settings, saving a round trip.
      if (url.searchParams.has("sync")) {
        const [status, sync] = await Promise.all([stub.status(), stub.getSync()]);
        return json({ ...status, sync });
      }
      return json(await stub.status());

    case "POST /api/cycle": {
      const body = input as { enabled?: unknown };
      return json({ ok: true, cycle: await stub.setCycle(body.enabled === true) });
    }

    case "POST /api/chat/subscribe": {
      const body = input as { channel?: unknown; session_id?: unknown; mod_log?: unknown; mod_only?: unknown };
      const channel = parseChannel(body.channel);
      if (!channel) return json({ ok: false, error: "Enter a valid channel name." }, 400);
      if (typeof body.session_id !== "string") return json({ ok: false, error: "Missing session_id." }, 400);
      const result = await stub.chatSubscribe(channel, body.session_id, { modLog: body.mod_log === true, modOnly: body.mod_only === true });
      return json(result, result.ok ? 200 : 502);
    }

    case "POST /api/chat/send": {
      const body = input as {
        broadcaster_id?: unknown;
        message?: unknown;
        reply_parent_message_id?: unknown;
      };
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (typeof body.broadcaster_id !== "string" || !message || [...message].length > 500) { // (counted as the message box does: an emoji is one)
        return json({ ok: false, error: "Message must be 1–500 characters." }, 400);
      }
      const reply = typeof body.reply_parent_message_id === "string" ? body.reply_parent_message_id : undefined;
      const result = await stub.chatSend(body.broadcaster_id, message, reply);
      return json(result, result.ok ? 200 : 502);
    }

    case "POST /api/whispers/subscribe": {
      const body = input as { session_id?: unknown };
      if (typeof body.session_id !== "string") return json({ ok: false, error: "Missing session_id." }, 400);
      return json(await stub.whisperSubscribe(body.session_id));
    }

    case "POST /api/chat/unsubscribe": {
      const body = input as { ids?: unknown };
      const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string").slice(0, 50) : [];
      await stub.chatUnsubscribe(ids);
      return json({ ok: true });
    }

    case "POST /api/chat/mod": {
      const body = input;
      const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
      const action = body.action;
      const broadcasterId = str(body.broadcaster_id);
      if (!broadcasterId || !["delete", "clear", "ban", "timeout", "unban"].includes(action as string)) {
        return json({ ok: false, error: "Bad moderation request." }, 400);
      }
      const login = str(body.login)?.replace(/^@/, "").toLowerCase();
      const result = await stub.chatMod(broadcasterId, action as "delete" | "clear" | "ban" | "timeout" | "unban", {
        userId: str(body.user_id),
        login,
        messageId: str(body.message_id),
        duration: typeof body.duration === "number" ? body.duration : undefined,
        reason: str(body.reason)?.slice(0, 500),
      });
      return json(result, result.ok ? 200 : 502);
    }

    case "GET /api/chat/emotes": {
      const id = url.searchParams.get("broadcaster_id");
      if (!id) return json({ ok: false, error: "Missing broadcaster_id." }, 400);
      return json(await stub.chatEmotes(id));
    }

    case "GET /api/chat/user": {
      const b = url.searchParams.get("broadcaster_id"), u = url.searchParams.get("user_id");
      if (!b || !u) return json({ ok: false, error: "Missing broadcaster_id or user_id." }, 400);
      const result = await stub.userCard(b, u);
      return json(result, result.ok ? 200 : 502);
    }

    case "POST /api/chat/automod": {
      const body = input as { msg_id?: unknown; allow?: unknown };
      if (typeof body.msg_id !== "string") return json({ ok: false, error: "Missing msg_id." }, 400);
      const result = await stub.automodAction(body.msg_id, body.allow === true);
      return json(result, result.ok ? 200 : 502);
    }

    case "POST /api/chat/settings": {
      const body = input;
      if (typeof body.broadcaster_id !== "string") return json({ ok: false, error: "Missing broadcaster_id." }, 400);
      // Only pass through known setting fields with the right types.
      const patch: Record<string, unknown> = {};
      for (const k of ["slow_mode", "follower_mode", "subscriber_mode", "emote_mode", "unique_chat_mode"]) {
        if (typeof body[k] === "boolean") patch[k] = body[k];
      }
      for (const k of ["slow_mode_wait_time", "follower_mode_duration"]) {
        if (typeof body[k] === "number" && Number.isFinite(body[k])) patch[k] = body[k];
      }
      const result = await stub.updateSettings(body.broadcaster_id, patch);
      return json(result, result.ok ? 200 : 502);
    }

    // Clips this user made through Yappa (Twitch can't list them by creator), with fresh details.
    case "GET /api/my/clips": {
      const offset = parseOffset(url.searchParams);
      if (typeof offset === "string") return json({ ok: false, error: offset }, 400);
      const page = await stub.myClips(offset, PAGE_SIZE);
      if (!page.ids.length) return json({ ok: true, clips: [], cursor: null });
      const clips = await publicApi.clipsByIds(env, url.origin, page.ids);
      if (clips instanceof publicApi.LookupFailure) return orFail(clips);
      const next = offset + page.ids.length;
      return json({ ok: true, clips, cursor: next < page.total ? String(next) : null });
    }

    // Creating a clip needs the user's own token, so it goes through their Durable Object.
    case "POST /api/clips/create": {
      const req = parseCreateClip(input);
      if (typeof req === "string") return json({ ok: false, error: req }, 400);
      const result = await stub.createClip(req.broadcasterId, { title: req.title, duration: req.duration });
      return json(result, result.ok ? 200 : result.needsScope ? 403 : 502);
    }

    // Moderator tools: the channel is named by the page, Twitch checks that you moderate it.
    case "POST /api/mod/announce": {
      const r = parseAnnounce(input);
      return typeof r === "string" ? json({ ok: false, error: r }, 400) : toolResult(await stub.announce(r.broadcasterId, r.message, r.color));
    }
    case "POST /api/mod/shoutout": {
      const r = parseShoutout(input);
      return typeof r === "string" ? json({ ok: false, error: r }, 400) : toolResult(await stub.shoutout(r.broadcasterId, r.toLogin));
    }
    case "POST /api/mod/warn": {
      const r = parseWarn(input);
      return typeof r === "string" ? json({ ok: false, error: r }, 400) : toolResult(await stub.warn(r.broadcasterId, r.userId, r.reason));
    }
    case "GET /api/mod/banned": {
      const q = parseBanned(url.searchParams);
      return typeof q === "string" ? json({ ok: false, error: q }, 400) : toolResult(await stub.bannedUsers(q.broadcasterId, q.after));
    }
    case "GET /api/mod/terms": {
      const id = parseBroadcaster(url.searchParams);
      return id ? toolResult(await stub.blockedTerms(id)) : json({ ok: false, error: "Bad broadcaster_id." }, 400);
    }
    case "POST /api/mod/terms": {
      const r = parseTerm(input);
      return typeof r === "string" ? json({ ok: false, error: r }, 400) : toolResult(await stub.addTerm(r.broadcasterId, r.text));
    }
    case "POST /api/mod/terms/remove": {
      const r = parseTermRemove(input);
      return typeof r === "string" ? json({ ok: false, error: r }, 400) : toolResult(await stub.removeTerm(r.broadcasterId, r.id));
    }
    case "GET /api/mod/shield": {
      const id = parseBroadcaster(url.searchParams);
      return id ? toolResult(await stub.shield(id)) : json({ ok: false, error: "Bad broadcaster_id." }, 400);
    }
    case "POST /api/mod/shield": {
      const r = parseShield(input);
      return typeof r === "string" ? json({ ok: false, error: r }, 400) : toolResult(await stub.setShield(r.broadcasterId, r.active));
    }
    case "POST /api/mod/suspicious": {
      const r = parseSuspicious(input);
      return typeof r === "string" ? json({ ok: false, error: r }, 400) : toolResult(await stub.suspicious(r.broadcasterId, r.userId, r.status));
    }
    case "GET /api/mod/unbans": {
      const id = parseBroadcaster(url.searchParams);
      return id ? toolResult(await stub.unbanRequests(id)) : json({ ok: false, error: "Bad broadcaster_id." }, 400);
    }
    case "POST /api/mod/unbans": {
      const r = parseUnbanResolve(input);
      return typeof r === "string" ? json({ ok: false, error: r }, 400) : toolResult(await stub.resolveUnban(r.broadcasterId, r.id, r.status, r.text));
    }
    case "GET /api/mod/chatters": {
      const id = parseBroadcaster(url.searchParams);
      return id ? toolResult(await stub.chatters(id)) : json({ ok: false, error: "Bad broadcaster_id." }, 400);
    }
    // Personal tools.
    case "GET /api/sub": {
      const id = parseBroadcaster(url.searchParams);
      return id ? toolResult(await stub.subscription(id)) : json({ ok: false, error: "Bad broadcaster_id." }, 400);
    }
    case "GET /api/blocks":
      return toolResult(await stub.blockedUsers());
    case "POST /api/blocks": {
      const r = parseBlock(input);
      return typeof r === "string" ? json({ ok: false, error: r }, 400) : toolResult(await stub.block(r.userId, r.block));
    }
    case "POST /api/whisper": {
      const r = parseWhisper(input);
      return typeof r === "string" ? json({ ok: false, error: r }, 400) : toolResult(await stub.whisper(r.userId, r.message));
    }

    case "POST /api/cycle/bump": {
      const body = input as { message_id?: unknown };
      const messageId = typeof body.message_id === "string" && body.message_id ? body.message_id.slice(0, 100) : undefined;
      return json({ ok: true, cycle: await stub.cycleBump(messageId) });
    }

  }

  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    // Uptime monitors and link checkers ask with HEAD: the same answer as GET, without the body or a renewed cookie.
    const head = request.method === "HEAD" && (url.pathname === "/" || url.pathname in staticFiles);
    let res = await answer(head ? new Request(request.url, { headers: request.headers }) : request, env);
    if (head) {
      res = new Response(null, res);
      res.headers.delete("Set-Cookie");
    }
    if (url.protocol === "https:" && !isLocal(url)) res.headers.set("Strict-Transport-Security", "max-age=31536000");
    return res;
  },
} satisfies ExportedHandler<Env>;

/** handle(), with failures turned into answers the page understands. */
async function answer(request: Request, env: Env): Promise<Response> {
  try {
    return await handle(request, env);
  } catch (err) {
    if (err instanceof SessionEnded) return json({ ok: false, error: "Sign in again.", signedOut: true }, 401);
    const message = (err as Error).message ?? String(err);
    // Right after a deploy the Durable Object can briefly still run the previous version.
    // It also restarts itself for a new one (syncVersion), which ends the requests it was working on.
    if (message.includes("does not implement the method") || message.includes(RESTART_REASON) || (err as { retryable?: boolean }).retryable === true) {
      synced.clear(); // check again next time
      return json({ ok: false, error: "The server is updating; try again in a minute.", retry: true }, 503);
    }
    console.error(err); // the details are for the logs, not the page
    // Not an answer from Twitch but something here that broke or was reset; it usually passes.
    return json({ ok: false, error: "Something went wrong on the server. Try again.", retry: true }, 500);
  }
}

/** wrangler dev */
const isLocal = (url: URL): boolean => url.hostname === "localhost" || url.hostname === "127.0.0.1";

// Users whose Durable Object this isolate has already brought up to its own version. An
// object can't fall back to older code, so each isolate needs to check only once per user
// (new isolates start empty after every deploy).
const synced = new Set<string>();

/**
 * Gets the user's Durable Object, first restarting it if it's still on an older deploy.
 * Checks on every page load, and otherwise once per isolate per user.
 */
async function currentStub(env: Env, user: string, pageLoad: boolean) {
  if (pageLoad || !synced.has(user)) {
    try {
      await env.COLOR_LOOP.getByName(user).syncVersion(env.CF_VERSION_METADATA.timestamp);
      synced.add(user);
    } catch {
      // Either it just restarted itself (a fresh stub reaches the new instance), or it
      // predates syncVersion; both are fine to continue past.
    }
  }
  return env.COLOR_LOOP.getByName(user);
}

/** The cookie is validly signed, but the account logged out after it was issued. */
class SessionEnded extends Error {}

/** The Durable Object as seen by one sign-in: every call checks, in the same round trip, that it wasn't ended by a log-out. */
function sessionStub<T extends object>(stub: T, gen: number): T {
  const object = stub as unknown as { asSession(gen: number, method: string, args: unknown[]): Promise<{ ended: true } | { value: unknown }> };
  return new Proxy(stub, {
    get: (_, method) => async (...args: unknown[]) => {
      const r = await object.asSession(gen, String(method), args);
      if ("ended" in r) throw new SessionEnded();
      return r.value;
    },
  });
}

/** Deletes the account's stored Twitch connection and ends its sign-ins.
 * "ended": this sign-in was over already, so nothing was deleted (a later sign-in may still be connected). */
async function disconnect(env: Env, session: Session | null): Promise<"done" | "ended" | "failed"> {
  if (!session) return "ended";
  try {
    await sessionStub(await currentStub(env, session.uid, false), session.gen).disconnectTwitch();
  } catch (err) {
    if (err instanceof SessionEnded) return "ended"; // logged out elsewhere
    console.error("disconnecting failed", (err as Error).message);
    return "failed";
  }
  return "done";
}

/** Back to the front page with a short error code (never free text: it's shown on the page). */
function redirectHome(setCookie: string, error: string): Response {
  return new Response(null, { status: 302, headers: { Location: `/?error=${error}`, "Set-Cookie": setCookie } });
}

/** Twitch sends the browser back here after sign-in. Only the Worker ever sees the code and tokens. */
async function handleCallback(request: Request, env: Env, url: URL, redirectUri: string): Promise<Response> {
  const clearState = `${STATE_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
  const fail = (code: string) => redirectHome(clearState, code);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (url.searchParams.get("error")) return fail("cancelled");
  if (!state || !code || state !== getCookie(request, STATE_COOKIE)) return fail("state");
  let tok;
  try {
    tok = await exchangeCode(env, code, redirectUri);
    const info = await validateToken(tok.access_token);
    if (!isAllowed(env, info.user_id, info.login)) {
      await revokeToken(env, tok.access_token).catch(() => {}); // nothing is kept for anyone not on the list
      console.log(JSON.stringify({ event: "sign-in refused" }));
      return fail("denied");
    }
    await signSession(env, info.user_id, info.login); // fails on a bad SESSION_SECRET, before anything is stored
    const gen = await (await currentStub(env, info.user_id, true)).storeTokens(tok, info);
    const headers = new Headers({ Location: "/" });
    headers.append("Set-Cookie", clearState);
    // (a Durable Object still on older code returns nothing: generation 0)
    headers.append("Set-Cookie", sessionCookie(await signSession(env, info.user_id, info.login, Date.now(), gen ?? 0)));
    return new Response(null, { status: 302, headers });
  } catch (err) {
    console.error("sign-in failed", (err as Error).message);
    if (tok) await revokeToken(env, tok.access_token).catch(() => {}); // a sign-in that came to nothing leaves no grant behind
    return fail("failed");
  }
}
