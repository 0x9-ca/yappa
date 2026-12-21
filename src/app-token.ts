import { PAGE_SIZE, slimClip, slimVideo } from "./browse";
import type { ClipsQuery, VideosQuery } from "./browse";
import { slimCategory, slimChannel, slimChannelDetails, slimSegment, slimStreamRow } from "./tools";
import type { SearchQuery } from "./tools";
import type { Clip } from "./twitch";
import { TwitchError, getChannelInfo, getProfileByLogin, getUserById, getSchedule, getTopStreams, searchCategories, searchChannels, getBadges, getCheermotes, getClip, getClipsByIds, getClipsPage, getGameName, getGameNames, getStreamsByIds, getVideosPage, twitchFetch } from "./twitch";

/**
 * Public Twitch lookups (live status, clips, badges, cheermotes) don't need the user's own
 * token, so the Worker answers them with an app access token instead of waking the user's
 * Durable Object. The token is shared by every user and lives in isolate memory, backed by
 * the Cache API so new isolates don't each mint one. Requests to a custom domain
 * always run the Worker, so that cache entry is never served to anyone.
 */
const CACHE_PATH = "/__internal/twitch-app-token";
let memo: { token: string; expiresAt: number } | undefined;

/** `rejected`: a token Twitch just refused. Another request may already have replaced it, so only that very one is passed over. */
async function appToken(env: Env, origin: string, rejected?: string): Promise<string> {
  const key = origin + CACHE_PATH;
  const usable = (m: typeof memo) => !!m && m.token !== rejected && m.expiresAt - Date.now() > 60_000;
  if (memo && usable(memo)) return memo.token;
  const cache = caches.default;
  const hit = (await (await cache.match(key))?.json()) as typeof memo;
  if (hit && usable(hit)) {
    memo = hit;
    return hit.token;
  }
  // (Requests that find no token at the same moment each get one: Twitch allows that, and sharing a
  // pending promise between requests isn't safe in a Worker.)
  const res = await twitchFetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.TWITCH_CLIENT_ID,
      client_secret: env.TWITCH_CLIENT_SECRET,
      grant_type: "client_credentials",
    }),
  });
  if (!res.ok) throw new TwitchError(res.status, `App token request failed (${res.status})`);
  const tok = (await res.json()) as { access_token: string; expires_in: number };
  memo = { token: tok.access_token, expiresAt: Date.now() + tok.expires_in * 1000 };
  // Cache for well under the token's lifetime (Twitch issues ~60-day app tokens).
  const ttl = Math.max(60, Math.min(tok.expires_in - 3600, 7 * 86400));
  await cache.put(key, new Response(JSON.stringify(memo), { headers: { "Cache-Control": `max-age=${ttl}` } }));
  return memo.token;
}

/** Runs fn with the app token, minting a new one once if Twitch rejects it. */
async function withAppToken<T>(env: Env, origin: string, fn: (token: string) => Promise<T>): Promise<T> {
  const token = await appToken(env, origin);
  try {
    return await fn(token);
  } catch (err) {
    if (!(err instanceof TwitchError && err.status === 401)) throw err;
    return fn(await appToken(env, origin, token));
  }
}

/** What went wrong with a lookup, in words, and the HTTP status to answer with. `restart`: a list's page cursor is no longer good. */
export class LookupFailure {
  readonly error: string;
  readonly status: number;
  readonly restart: boolean;
  constructor(twitchStatus?: number) {
    this.restart = twitchStatus === 400;
    this.status = twitchStatus === 429 ? 429 : 502;
    this.error = twitchStatus === 429 ? "Twitch is rate limiting this. Wait a moment and try again."
      : twitchStatus === 400 ? "Twitch didn't accept that request. Try loading the list again."
      : "Couldn't reach Twitch.";
  }
}

/**
 * These return a LookupFailure when Twitch can't be reached or refuses, which callers must not confuse
 * with a real empty answer: "no live streams" would mark every channel offline and pause the video.
 */
async function lookup<T>(env: Env, origin: string, fn: (token: string) => Promise<T>): Promise<T | LookupFailure> {
  try {
    return await withAppToken(env, origin, fn);
  } catch (err) {
    console.error("app-token lookup failed", (err as Error).message);
    return new LookupFailure(err instanceof TwitchError ? err.status : undefined);
  }
}

export const streams = (env: Env, origin: string, ids: string[]) => lookup(env, origin, (t) => getStreamsByIds(env, t, ids));
export const cheermotes = (env: Env, origin: string, broadcasterId: string) => lookup(env, origin, (t) => getCheermotes(env, t, broadcasterId));
export const badges = (env: Env, origin: string, broadcasterId: string) => lookup(env, origin, (t) => getBadges(env, t, broadcasterId));

/** Clip details for link cards in chat. */
export async function clip(env: Env, origin: string, id: string): Promise<{ ok: true; clip: unknown } | { ok: false; error: string }> {
  try {
    return await withAppToken(env, origin, async (t) => {
      const c = await getClip(env, t, id);
      if (!c) return { ok: true as const, clip: null };
      const game = c.game_id ? await getGameName(env, t, c.game_id).catch(() => null) : null;
      return {
        ok: true as const,
        clip: {
          id: c.id, url: c.url, title: c.title, broadcaster: c.broadcaster_name, creator: c.creator_name,
          views: c.view_count, createdAt: c.created_at, thumbnail: c.thumbnail_url, duration: c.duration, game,
        },
      };
    });
  } catch (err) {
    console.error("app-token lookup failed", (err as Error).message);
    return { ok: false, error: (err as Error).message };
  }
}

const gameNames = new Map<string, string>(); // category names rarely change; remembered per isolate

/** Clips as the page needs them, with their category names. */
async function withCategories(env: Env, token: string, clips: Clip[]) {
  const names = new Map(clips.map((c) => [c.game_id, gameNames.get(c.game_id)]));
  const missing = [...names].filter(([id, name]) => id && !name).map(([id]) => id);
  for (const [id, name] of await getGameNames(env, token, missing).catch(() => new Map<string, string>())) {
    names.set(id, name);
    if (gameNames.size >= 2000) gameNames.clear(); // (this page's names are kept apart)
    gameNames.set(id, name);
  }
  return clips.map((c) => slimClip(c, names.get(c.game_id) ?? null));
}

/** A page of a channel's clips with category names filled in, or a LookupFailure. */
export const clipsPage = (env: Env, origin: string, q: ClipsQuery) =>
  lookup(env, origin, async (t) => {
    const page = await getClipsPage(env, t, q.broadcasterId, { startedAt: q.startedAt, endedAt: q.endedAt, after: q.after, first: PAGE_SIZE });
    return { ok: true as const, clips: await withCategories(env, t, page.clips), cursor: page.cursor };
  });

/** A page of a channel's past broadcasts, highlights or uploads, or a LookupFailure. */
export const videosPage = (env: Env, origin: string, q: VideosQuery) =>
  lookup(env, origin, async (t) => {
    const page = await getVideosPage(env, t, q.userId, { type: q.type, sort: q.sort, after: q.after, first: PAGE_SIZE });
    return { ok: true as const, videos: page.videos.map(slimVideo), cursor: page.cursor };
  });

/** Details for specific clips, in the order of `ids` (deleted ones drop out), or a LookupFailure. */
export const clipsByIds = (env: Env, origin: string, ids: string[]) =>
  lookup(env, origin, async (t) => {
    const found = await getClipsByIds(env, t, ids);
    const byId = new Map(found.map((c) => [c.id, c]));
    return withCategories(env, t, ids.flatMap((id) => byId.get(id) ?? []));
  });

/** Channel search (live ones first), or a LookupFailure. */
export const searchChannelsFor = (env: Env, origin: string, q: SearchQuery) =>
  lookup(env, origin, async (t) => {
    const r = await searchChannels(env, t, q.q, q.liveOnly, q.after);
    return { ok: true as const, channels: r.channels.map(slimChannel).sort((a, b) => Number(b.live) - Number(a.live)), cursor: r.cursor };
  });

export const categoriesFor = (env: Env, origin: string, q: string) =>
  lookup(env, origin, async (t) => ({ ok: true as const, categories: (await searchCategories(env, t, q)).map(slimCategory) }));

export const topStreamsFor = (env: Env, origin: string, gameId?: string, after?: string) =>
  lookup(env, origin, async (t) => {
    const r = await getTopStreams(env, t, gameId, after);
    return { ok: true as const, streams: r.streams.map(slimStreamRow), cursor: r.cursor };
  });

export const scheduleFor = (env: Env, origin: string, broadcasterId: string) =>
  lookup(env, origin, async (t) => ({ ok: true as const, segments: (await getSchedule(env, t, broadcasterId)).map(slimSegment) }));

/** A channel's title, tags, language, content labels and profile, for the channel info sheet. */
export const channelInfoFor = (env: Env, origin: string, broadcasterId: string) =>
  lookup(env, origin, async (t) => {
    const [info, user] = await Promise.all([getChannelInfo(env, t, broadcasterId), getUserById(env, t, broadcasterId)]);
    const d = slimChannelDetails(info, user);
    return d ? { ok: true as const, channel: d } : { ok: false as const, error: "No such channel." };
  });

/** Anyone's public profile by login (the /user command), or a LookupFailure. */
export const userByLoginFor = (env: Env, origin: string, login: string) =>
  lookup(env, origin, async (t) => {
    const u = await getProfileByLogin(env, t, login);
    return u
      ? { ok: true as const, user: { id: u.id, login: u.login, name: u.display_name, avatar: u.profile_image_url || null, about: u.description.slice(0, 1000), createdAt: u.created_at, type: u.broadcaster_type } }
      : { ok: false as const, error: `No Twitch user named ${login}.` };
  });
