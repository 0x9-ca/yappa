import { DurableObject } from "cloudflare:workers";
import {
  OPTIONAL_SCOPES,
  SCOPES,
  TwitchError,
  addBlockedTerm,
  banUser,
  checkSubscription,
  getBlockedTerms,
  getBlockedUsers,
  getChatters,
  getShieldMode,
  getUnbanRequests,
  removeBlockedTerm,
  resolveUnbanRequest,
  sendAnnouncement,
  sendShoutout,
  sendWhisper,
  setBlocked,
  setShieldMode,
  setSuspicious,
  warnUser,
  createClip,
  createWebSocketSubscription,
  deleteChatMessages,
  deleteSubscription,
  getBannedUsers,
  getChatSettings,
  getFollowedAt,
  getUserById,
  getDisplayNames,
  manageHeldMessage,
  updateChatSettings,
  getUser,
  getModeratedChannelIds,
  getFollowedChannels,
  getFollowedStreams,
  getUserEmotes,
  refreshToken,
  revokeToken,
  sendChatMessage,
  setChatColor,
  unbanUser,
  validateToken,
} from "./twitch";
import { clipFailure } from "./browse";
import { canReadModLog, errorDetail, needsReconnect, slimBan, slimTerm, slimUnban, toolFailure } from "./tools";
import type { Ban, SubStatus, Term, UnbanRequest } from "./tools";
import { resolvePush } from "./sync";
import type { SyncBlob, SyncPush } from "./sync";

// Twitch requires apps to re-validate held tokens at least hourly.
const VALIDATE_EVERY_MS = 55 * 60_000;
const VALIDATE_RETRY_MS = 60_000;
/** Why the object restarts itself; the Worker recognizes it and asks the page to try again. */
export const RESTART_REASON = "A newer Worker version is deployed";
const CHAT_EVENTS = [
  "channel.chat.message",
  "channel.chat.notification",
  "channel.chat.message_delete",
  "channel.chat.clear",
  "channel.chat.clear_user_messages",
  "channel.chat_settings.update",
];
// Moderator-only; condition uses moderator_user_id rather than user_id.
const AUTOMOD_EVENTS = ["automod.message.hold", "automod.message.update"];

interface Tokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  validatedAt: number;
  userId: string;
  login: string;
  scopes?: string[];
}

/** "Change my chat color every time I send a message." */
interface Cycle {
  enabled: boolean;
  lastColor?: string;
  changes: number;
  lastError?: string;
}

export interface Status {
  twitch: {
    login: string;
    userId: string;
    displayName: string;
    avatar: string | null;
    missingScopes: string[];
    missingOptionalScopes: string[];
  } | null;
  cycle: Cycle;
}

/** Who the connected account is, for the account menu. Cached: it rarely changes. */
interface Profile {
  userId: string;
  displayName: string;
  avatar: string | null;
  at: number;
}

const PROFILE_TTL_MS = 24 * 3600_000;
const MAX_CLIP_HISTORY = 500;

interface Following {
  /** The list of channels is longer than what was fetched. */
  more: boolean;
  channels: { id: string; login: string; name: string }[];
  live: { id: string; login: string; name: string; title: string; game: string; viewers: number; startedAt: string }[];
}

function randomHexColor(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(3));
  return "#" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}

/** One instance per Access user. Holds Twitch tokens and the color-cycling setting. */
export class ColorLoop extends DurableObject<Env> {
  /** Channel owners' display names, for grouping emotes. */
  private ownerNames = new Map<string, string>();
  private channelCache = new Map<string, { at: number; user: NonNullable<Awaited<ReturnType<typeof getUser>>> }>();
  /** Twitch emote lists per channel, kept briefly (and shared by concurrent requests): the list is paged and slow. */
  private emoteCache = new Map<string, { at: number; value: Awaited<ReturnType<ColorLoop["loadEmotes"]>> }>();
  private emotePending = new Map<string, Promise<Awaited<ReturnType<ColorLoop["loadEmotes"]>>>>();
  private followingPending: Promise<Following> | undefined;
  private moderatedPending: Promise<string[]> | undefined;
  private moderated: { at: number; ids: Set<string> } | undefined;
  /** The refresh in progress, shared so concurrent requests don't spend the refresh token twice. */
  private refreshing: Promise<Tokens> | undefined;
  /** The hourly check in progress, shared by the requests using that same token. */
  private validating: { accessToken: string; run: Promise<Tokens> } | undefined;
  /** After a check Twitch couldn't answer: when to try again. */
  private validateAfter = 0;
  /** Color changes run one after another, without the message that caused them waiting. */
  private colorQueue: Promise<void> = Promise.resolve();
  /** Recent message ids that already advanced the color (from any device running the app). */
  private colored = new Set<string>();
  /** Followed channels, briefly cached: the list is fetched whenever the channel box is focused. */
  private following: { at: number; data: Following } | undefined;

  private async getTokens(): Promise<Tokens | undefined> {
    return this.ctx.storage.get<Tokens>("tokens");
  }

  private async getCycle(): Promise<Cycle> {
    return (await this.ctx.storage.get<Cycle>("cycle")) ?? { enabled: false, changes: 0 };
  }

  /**
   * Restarts this object if the calling Worker runs newer code. A deploy doesn't always
   * restart a busy Durable Object, which would leave it without newly added methods.
   */
  async syncVersion(callerTimestamp: string): Promise<void> {
    if (Date.parse(callerTimestamp) > Date.parse(this.env.CF_VERSION_METADATA.timestamp)) {
      // A refresh under way may have spent the refresh token already: get the new one onto the disk first.
      await Promise.race([this.refreshing?.catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
      await this.ctx.storage.sync();
      this.ctx.abort(RESTART_REASON);
    }
  }

  /** Which generation of sign-in cookies is current: logging out moves on to the next, ending all earlier ones. */
  private async sessionGen(): Promise<number> {
    return (await this.ctx.storage.get<number>("sessionGen")) ?? 0;
  }

  /** Runs one of this object's methods for a sign-in cookie of generation `gen`, unless that sign-in was ended. One round trip. */
  async asSession(gen: number, method: string, args: unknown[]): Promise<{ ended: true } | { value: unknown }> {
    if (gen !== (await this.sessionGen())) return { ended: true };
    const fn = (this as unknown as Record<string, unknown>)[method];
    // Worded like the runtime's own error, which the Worker answers with "updating, try again".
    if (typeof fn !== "function") throw new Error(`This Durable Object does not implement the method "${method}"`);
    return { value: await fn.apply(this, args) };
  }

  /** What the Diagnostics section shows about the Twitch connection. Never the tokens themselves. */
  async diag(): Promise<{ login: string; userId: string; scopes: string[]; expiresAt: number; validatedAt: number } | null> {
    const t = await this.getTokens();
    return t ? { login: t.login, userId: t.userId, scopes: t.scopes ?? [], expiresAt: t.expiresAt, validatedAt: t.validatedAt } : null;
  }

  async status(): Promise<Status> {
    await this.colorQueue; // the page asks right after sending, to show the new color
    const [before, cycle] = await Promise.all([this.getTokens(), this.getCycle()]);
    const profile = before ? await this.getProfile(before) : null;
    // Looking up the profile can find out that the grant is gone (or renew it).
    const tokens = before && (await this.getTokens());
    return {
      twitch: tokens
        ? {
            login: tokens.login,
            userId: tokens.userId,
            displayName: profile?.displayName ?? tokens.login,
            avatar: profile?.avatar ?? null,
            missingScopes: SCOPES.filter((s) => !tokens.scopes?.includes(s)),
            missingOptionalScopes: OPTIONAL_SCOPES.filter((s) => !tokens.scopes?.includes(s)),
          }
        : null,
      cycle,
    };
  }

  /** The account's display name and picture, refreshed at most daily. Never fails the caller. */
  private async getProfile(tokens: Tokens): Promise<Profile | undefined> {
    const stored = await this.ctx.storage.get<Profile>("profile");
    if (stored && stored.userId === tokens.userId && Date.now() - stored.at < PROFILE_TTL_MS) return stored;
    try {
      const u = await this.withToken((t) => getUserById(this.env, t.accessToken, tokens.userId));
      if (!u) return stored;
      const fresh: Profile = { userId: tokens.userId, displayName: u.display_name, avatar: u.profile_image_url || null, at: Date.now() };
      await this.ctx.storage.put("profile", fresh);
      return fresh;
    } catch {
      return stored?.userId === tokens.userId ? stored : undefined; // try again next time
    }
  }

  /** Keeps the tokens from a completed sign-in (the Worker already exchanged the code and validated them). Returns the generation for the new cookie. */
  async storeTokens(tok: { access_token: string; refresh_token: string; expires_in: number }, info: { user_id: string; login: string; scopes: string[] }): Promise<number> {
    this.moderated = undefined;
    this.following = undefined;
    this.followingPending = undefined;
    await this.ctx.storage.put<Tokens>("tokens", {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: Date.now() + tok.expires_in * 1000,
      validatedAt: Date.now(),
      userId: info.user_id,
      login: info.login,
      scopes: info.scopes,
    });
    return this.sessionGen();
  }

  /**
   * Subscribes the browser's EventSub WebSocket session to a channel's chat events.
   * isMod is null when we lack the scope to find out, or (modUnknown) when Twitch couldn't say just
   * now: the page asks again later with modOnly, which adds only the moderator feeds.
   */
  async chatSubscribe(
    channel: string,
    sessionId: string,
    opts: { modLog?: boolean; modOnly?: boolean } = {},
  ): Promise<
    | {
        ok: true;
        broadcaster: { id: string; login: string; name: string };
        isMod: boolean | null;
        modUnknown?: true;
        subscriptionIds: string[];
        automod: boolean;
        settings: unknown;
        /** Which extra moderator feeds are on for this channel. */
        feeds: { suspicious: boolean; unbans: boolean; modLog: boolean };
      }
    /** `retry`: a passing failure (Twitch busy, a dropped connection), so the browser tries again. */
    | { ok: false; error: string; retry?: boolean }
  > {
    try {
      return await this.withToken(async (t) => {
        const user = await this.channelUser(t.accessToken, channel);
        if (!user) return { ok: false as const, error: `No Twitch channel named ${channel}.` };
        const condition = { broadcaster_user_id: user.id, user_id: t.userId };
        const modCondition = { broadcaster_user_id: user.id, moderator_user_id: t.userId };
        const make = (type: string, cond: Record<string, string>, version = "1") =>
          createWebSocketSubscription(this.env, t.accessToken, type, cond, sessionId, version);
        const isModP = this.isModerator(t, user.id);

        // Everything is requested at once; the moderator-only extras start as soon as we know the
        // account moderates here (usually instantly, from the cached list), not after the rest.
        const chatP = Promise.allSettled((opts.modOnly ? [] : CHAT_EVENTS).map((type) => make(type, condition)));
        // Outgoing raids from this channel (no special permission needed); best effort.
        const raidP = opts.modOnly ? [] : make("channel.raid", { from_broadcaster_user_id: user.id }).then((id) => [id], () => [] as string[]);
        const settingsP = opts.modOnly ? null : getChatSettings(this.env, t.accessToken, user.id).catch(() => null);
        const feeds = { suspicious: false, unbans: false, modLog: false };
        let automod = false;
        const modP = isModP.then(async (isMod) => {
          const ids: string[] = [];
          if (!isMod) return ids;
          const best = async (type: string, version: string): Promise<string | null> => {
            try { const id = await make(type, modCondition, version); ids.push(id); return id; } catch { return null; }
          };
          const feed = async (key: keyof typeof feeds, type: string, allowed: boolean) => {
            if (allowed) feeds[key] = (await best(type, key === "modLog" ? "2" : "1")) !== null;
          };
          const has = (scope: string) => !!t.scopes?.includes(scope);
          await Promise.all([
            // AutoMod queue (an old token may lack the scope)
            (async () => {
              if (!t.scopes?.includes("moderator:manage:automod")) return;
              const results = await Promise.all(AUTOMOD_EVENTS.map((type) => best(type, "2")));
              automod = results.every((r) => r !== null);
            })(),
            feed("suspicious", "channel.suspicious_user.message", has("moderator:read:suspicious_users") || has("moderator:manage:suspicious_users")),
            feed("unbans", "channel.unban_request.create", has("moderator:manage:unban_requests")),
            has("moderator:manage:unban_requests") ? best("channel.unban_request.resolve", "1") : null, // so the count drops when someone else answers
            ...(opts.modLog ? [feed("modLog", "channel.moderate", canReadModLog(t.scopes))] : []),
          ]);
          return ids;
        });

        const [created, raidIds, isMod, settings, modIds] = await Promise.all([chatP, raidP, isModP, settingsP, modP]);
        const subscriptionIds = [...created.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])), ...raidIds, ...modIds].filter(Boolean);
        const failed = created.find((r) => r.status === "rejected");
        if (failed) {
          // Don't leave half a channel subscribed (they count against the session's limit).
          await Promise.all(subscriptionIds.map((id) => deleteSubscription(this.env, t.accessToken, id).catch(() => {})));
          throw (failed as PromiseRejectedResult).reason;
        }
        return {
          ok: true as const,
          broadcaster: { id: user.id, login: user.login, name: user.display_name },
          isMod: isMod ?? null,
          ...(isMod === undefined ? { modUnknown: true as const } : {}),
          subscriptionIds,
          automod,
          settings,
          feeds,
        };
      });
    } catch (err) {
      const lasting = err instanceof TwitchError && err.status !== 429 && err.status < 500;
      return { ok: false, error: (err as Error).message, ...(lasting ? {} : { retry: true }) };
    }
  }

  /** A channel's id and names by login. Ids don't change, so a lookup is remembered for hours (one less call per join). */
  private async channelUser(accessToken: string, login: string) {
    const hit = this.channelCache.get(login);
    if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.user;
    const user = await getUser(this.env, accessToken, login);
    if (user) {
      if (this.channelCache.size > 200) this.channelCache.clear();
      this.channelCache.set(login, { at: Date.now(), user });
    }
    return user;
  }

  /** Incoming whispers for this browser session (one subscription per socket, not per channel). */
  async whisperSubscribe(sessionId: string): Promise<{ ok: boolean; id?: string }> {
    const tokens = await this.getTokens();
    if (!tokens?.scopes?.includes("user:read:whispers")) return { ok: false };
    try {
      const id = await this.withToken((t) => createWebSocketSubscription(this.env, t.accessToken, "user.whisper.message", { user_id: t.userId }, sessionId));
      return { ok: true, id: id || undefined };
    } catch {
      return { ok: false };
    }
  }

  /** null: we lack the scope to find out. undefined: Twitch couldn't say (and we've no earlier list to go by). */
  private async isModerator(t: Tokens, broadcasterId: string): Promise<boolean | null | undefined> {
    if (broadcasterId === t.userId) return true;
    if (!t.scopes?.includes("user:read:moderated_channels")) return null;
    if (!this.moderated || Date.now() - this.moderated.at > 5 * 60_000) {
      try {
        // Several channels joining at once share one fetch of the list.
        this.moderatedPending ??= getModeratedChannelIds(this.env, t.accessToken, t.userId).finally(() => { this.moderatedPending = undefined; });
        const ids = await this.moderatedPending;
        this.moderated = { at: Date.now(), ids: new Set(ids) };
      } catch (err) {
        console.error("moderated channels lookup failed", (err as Error).message);
      }
    }
    return this.moderated?.ids.has(broadcasterId);
  }

  async chatUnsubscribe(ids: string[]): Promise<void> {
    await this.withToken((t) => Promise.all(ids.map((id) => deleteSubscription(this.env, t.accessToken, id)))).catch(
      () => {},
    );
  }

  /** Moderator actions. Target users can be given by id or login. */
  async chatMod(
    broadcasterId: string,
    action: "delete" | "clear" | "ban" | "timeout" | "unban",
    target: { userId?: string; login?: string; messageId?: string; duration?: number; reason?: string },
  ): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
    try {
      return await this.withToken(async (t) => {
        if (action === "delete") {
          if (!target.messageId) return { ok: false as const, error: "Missing message." };
          await deleteChatMessages(this.env, t.accessToken, broadcasterId, t.userId, target.messageId);
          return { ok: true as const, message: "Message deleted." };
        }
        if (action === "clear") {
          await deleteChatMessages(this.env, t.accessToken, broadcasterId, t.userId);
          return { ok: true as const, message: "Chat cleared." };
        }
        let userId = target.userId;
        let name = target.login ?? "user";
        if (!userId && target.login) {
          const u = await getUser(this.env, t.accessToken, target.login);
          if (!u) return { ok: false as const, error: `No user named ${target.login}.` };
          userId = u.id;
          name = u.display_name;
        }
        if (!userId) return { ok: false as const, error: "Missing user." };
        if (action === "unban") {
          await unbanUser(this.env, t.accessToken, broadcasterId, t.userId, userId);
          return { ok: true as const, message: `Unbanned ${name}.` };
        }
        const duration = action === "timeout" ? Math.round(Math.min(1_209_600, Math.max(1, target.duration ?? 600))) : undefined;
        await banUser(this.env, t.accessToken, broadcasterId, t.userId, userId, duration, target.reason);
        return { ok: true as const, message: duration ? `Timed out ${name} for ${duration}s.` : `Banned ${name}.` };
      });
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async chatSend(
    broadcasterId: string,
    message: string,
    replyParentId?: string,
  ): Promise<{ ok: true; messageId: string } | { ok: false; error: string }> {
    try {
      const res = await this.withToken((t) =>
        sendChatMessage(this.env, t.accessToken, broadcasterId, t.userId, message, replyParentId),
      );
      if (!res.is_sent) return { ok: false, error: res.drop_reason?.message ?? "Message was not sent." };
      // Pick the next color now, so Twitch has applied it well before the next message.
      if (this.markColored(res.message_id)) this.ctx.waitUntil(this.queueColor());
      return { ok: true, messageId: res.message_id };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Twitch emotes the user can use in this channel, slimmed down for the picker (kept for 5 minutes). */
  async chatEmotes(broadcasterId: string) {
    const hit = this.emoteCache.get(broadcasterId);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.value;
    let pending = this.emotePending.get(broadcasterId);
    if (!pending) {
      let complete = true;
      pending = this.loadEmotes(broadcasterId, () => { complete = false; }).then((value) => {
        if (value.ok && complete) {
          if (this.emoteCache.size > 30) this.emoteCache.clear();
          this.emoteCache.set(broadcasterId, { at: Date.now(), value });
        }
        return value;
      }).finally(() => this.emotePending.delete(broadcasterId));
      this.emotePending.set(broadcasterId, pending);
    }
    return pending;
  }

  /** `incomplete` is called when the list is usable but some owners' names couldn't be looked up. */
  private async loadEmotes(
    broadcasterId: string,
    incomplete: () => void,
  ): Promise<{ ok: true; emotes: { id: string; name: string; group: string; animated: boolean; owner?: string }[] } | { ok: false; error: string; needsScope?: boolean }> {
    const tokens = await this.getTokens();
    if (!tokens?.scopes?.includes("user:read:emotes")) return { ok: false, error: "Missing user:read:emotes", needsScope: true };
    try {
      const list = await this.withToken((t) => getUserEmotes(this.env, t.accessToken, t.userId, broadcasterId));
      const seen = new Set<string>();
      const emotes = [];
      for (const e of list) {
        if (seen.has(e.id)) continue;
        seen.add(e.id);
        const group =
          e.owner_id === broadcasterId
            ? "This channel"
            : e.emote_type === "globals" || e.owner_id === "0"
              ? "Twitch global"
              : e.emote_type === "subscriptions" || e.emote_type === "follower"
                ? "Other channels"
                : "Other";
        emotes.push({ id: e.id, name: e.name, group, animated: e.format.includes("animated"), owner: group === "Other channels" ? e.owner_id : undefined });
      }
      // Other channels' emotes are listed per channel, so look up whose they are (names rarely change: remembered).
      const unknown = [...new Set(emotes.map((e) => e.owner).filter((o): o is string => !!o && !this.ownerNames.has(o)))];
      if (unknown.length) {
        const names = await this.withToken((t) => getDisplayNames(this.env, t.accessToken, unknown)).catch(() => { incomplete(); return new Map<string, string>(); });
        for (const [id, name] of names) this.ownerNames.set(id, name);
      }
      return { ok: true, emotes: emotes.map((e) => (e.owner ? { ...e, owner: this.ownerNames.get(e.owner) ?? "" } : e)) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Profile + follow date for the user card. followedAt is undefined when we can't know. */
  async userCard(
    broadcasterId: string,
    userId: string,
  ): Promise<{ ok: true; user: unknown; followedAt?: string | null } | { ok: false; error: string }> {
    try {
      return await this.withToken(async (t) => {
        const canSeeFollows = t.scopes?.includes("moderator:read:followers") && (await this.isModerator(t, broadcasterId));
        const [user, followedAt] = await Promise.all([
          getUserById(this.env, t.accessToken, userId),
          canSeeFollows ? getFollowedAt(this.env, t.accessToken, broadcasterId, userId).catch(() => undefined) : undefined,
        ]);
        if (!user) return { ok: false as const, error: "User not found." };
        return { ok: true as const, user, followedAt };
      });
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async automodAction(messageId: string, allow: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await this.withToken((t) => manageHeldMessage(this.env, t.accessToken, t.userId, messageId, allow ? "ALLOW" : "DENY"));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async updateSettings(
    broadcasterId: string,
    patch: Record<string, unknown>,
  ): Promise<{ ok: true; settings: unknown } | { ok: false; error: string }> {
    try {
      const settings = await this.withToken((t) => updateChatSettings(this.env, t.accessToken, broadcasterId, t.userId, patch));
      return { ok: true, settings };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * The user chatted from somewhere else (e.g. the official app): next color, if cycling.
   * Every open copy of the app reports the same message, so each id only counts once.
   */
  async cycleBump(messageId?: string): Promise<Cycle> {
    if (!messageId || this.markColored(messageId)) this.queueColor();
    await this.colorQueue; // (the change for a message sent from here may still be on its way)
    return this.getCycle();
  }

  /** Records that a message advanced the color; false if it already had. */
  private markColored(messageId: string): boolean {
    if (this.colored.has(messageId)) return false;
    this.colored.add(messageId);
    if (this.colored.size > 500) this.colored.delete(this.colored.values().next().value!);
    return true;
  }

  /**
   * Creates a clip of the channel's live stream as the user (needs the clips:edit permission).
   * Asynchronous on Twitch's side: the caller polls for the clip with the returned id.
   */
  async createClip(
    broadcasterId: string,
    opts: { title?: string; duration?: number },
  ): Promise<{ ok: true; id: string; editUrl: string } | { ok: false; error: string; needsScope?: boolean }> {
    const tokens = await this.getTokens();
    if (!tokens?.scopes?.includes("clips:edit")) return { ok: false, error: "Missing clips:edit", needsScope: true };
    try {
      const r = await this.withToken((t) => createClip(this.env, t.accessToken, broadcasterId, opts));
      // Twitch can't list the clips someone made, so keep our own list (newest first).
      const ids = await this.clipHistory(tokens.userId);
      await this.ctx.storage.put("clips", { userId: tokens.userId, ids: [r.id, ...ids.filter((id) => id !== r.id)].slice(0, MAX_CLIP_HISTORY) });
      return { ok: true, id: r.id, editUrl: r.edit_url };
    } catch (err) {
      if (err instanceof TwitchError) {
        return { ok: false, error: clipFailure(err.status, errorDetail(err.message)) };
      }
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * Moderator and personal tools. The scope is checked first so the page can offer a reconnect;
   * Twitch itself decides whether this account may moderate the channel (moderator_id is always
   * the signed-in user). `what` words the errors ("send the announcement").
   */
  private async tool<T extends object>(
    what: string,
    scope: string,
    fn: (t: Tokens) => Promise<T>,
  ): Promise<({ ok: true } & T) | { ok: false; error: string; needsScope?: boolean }> {
    const tokens = await this.getTokens();
    if (!tokens?.scopes?.includes(scope)) return { ok: false, error: "Reconnect Twitch to allow this.", needsScope: true };
    try {
      return { ok: true, ...(await this.withToken(fn)) };
    } catch (err) {
      if (err instanceof TwitchError) {
        const detail = errorDetail(err.message);
        return { ok: false, error: toolFailure(what, err.status, detail), needsScope: needsReconnect(err.status, detail) || undefined };
      }
      return { ok: false, error: (err as Error).message };
    }
  }

  announce(broadcasterId: string, message: string, color: string) {
    return this.tool("send the announcement", "moderator:manage:announcements", async (t) => {
      await sendAnnouncement(this.env, t.accessToken, broadcasterId, t.userId, message, color);
      return {};
    });
  }

  shoutout(broadcasterId: string, toLogin: string) {
    return this.tool("send the shoutout", "moderator:manage:shoutouts", async (t): Promise<{ target: string }> => {
      const to = await getUser(this.env, t.accessToken, toLogin);
      if (!to) throw new TwitchError(404, "Send Shoutout failed (404): no such channel");
      await sendShoutout(this.env, t.accessToken, broadcasterId, to.id, t.userId);
      return { target: to.display_name };
    });
  }

  warn(broadcasterId: string, userId: string, reason: string) {
    return this.tool("warn them", "moderator:manage:warnings", async (t) => {
      await warnUser(this.env, t.accessToken, broadcasterId, t.userId, userId, reason);
      return {};
    });
  }

  async bannedUsers(broadcasterId: string, after?: string) {
    // Twitch answers a moderator's request with a 401, which would look like a permission problem.
    const tokens = await this.getTokens();
    if (tokens && tokens.userId !== broadcasterId) return { ok: false as const, error: "Twitch only shows this list to the channel's owner." };
    return this.tool("load the banned users", "moderator:manage:banned_users", async (t): Promise<{ bans: Ban[]; cursor: string | null }> => {
      const page = await getBannedUsers(this.env, t.accessToken, broadcasterId, after);
      return { bans: page.data.map(slimBan), cursor: page.cursor };
    });
  }

  blockedTerms(broadcasterId: string) {
    return this.tool("load the blocked terms", "moderator:manage:blocked_terms", async (t): Promise<{ terms: Term[]; more: boolean }> => {
      const { items, more } = await getBlockedTerms(this.env, t.accessToken, broadcasterId, t.userId);
      return { terms: items.map(slimTerm), more };
    });
  }

  addTerm(broadcasterId: string, text: string) {
    return this.tool("add the term", "moderator:manage:blocked_terms", async (t): Promise<{ term: Term }> => ({
      term: slimTerm(await addBlockedTerm(this.env, t.accessToken, broadcasterId, t.userId, text)),
    }));
  }

  removeTerm(broadcasterId: string, id: string) {
    return this.tool("remove the term", "moderator:manage:blocked_terms", async (t) => {
      await removeBlockedTerm(this.env, t.accessToken, broadcasterId, t.userId, id);
      return {};
    });
  }

  shield(broadcasterId: string) {
    return this.tool("read Shield Mode", "moderator:manage:shield_mode", async (t): Promise<{ active: boolean }> => ({
      active: await getShieldMode(this.env, t.accessToken, broadcasterId, t.userId),
    }));
  }

  setShield(broadcasterId: string, active: boolean) {
    return this.tool("change Shield Mode", "moderator:manage:shield_mode", async (t): Promise<{ active: boolean }> => ({
      active: await setShieldMode(this.env, t.accessToken, broadcasterId, t.userId, active),
    }));
  }

  suspicious(broadcasterId: string, userId: string, status: "ACTIVE_MONITORING" | "RESTRICTED" | "NONE") {
    return this.tool("change their status", "moderator:manage:suspicious_users", async (t) => {
      await setSuspicious(this.env, t.accessToken, broadcasterId, t.userId, userId, status);
      return {};
    });
  }

  unbanRequests(broadcasterId: string) {
    return this.tool("load unban requests", "moderator:manage:unban_requests", async (t): Promise<{ requests: UnbanRequest[]; more: boolean }> => {
      const { items, more } = await getUnbanRequests(this.env, t.accessToken, broadcasterId, t.userId);
      return { requests: items.map(slimUnban), more };
    });
  }

  resolveUnban(broadcasterId: string, id: string, status: "approved" | "denied", text?: string) {
    return this.tool("answer the request", "moderator:manage:unban_requests", async (t) => {
      await resolveUnbanRequest(this.env, t.accessToken, broadcasterId, t.userId, id, status, text);
      return {};
    });
  }

  chatters(broadcasterId: string) {
    return this.tool("load the chatters", "moderator:read:chatters", async (t): Promise<{ total: number; names: string[] }> => getChatters(this.env, t.accessToken, broadcasterId, t.userId));
  }

  /** Whether you subscribe to a channel (sub: null when you don't, or it has no subscriptions). */
  subscription(broadcasterId: string) {
    return this.tool("check your subscription", "user:read:subscriptions", async (t): Promise<{ sub: SubStatus | null }> => {
      const s = await checkSubscription(this.env, t.accessToken, broadcasterId, t.userId);
      return { sub: s ? { tier: s.tier, isGift: s.is_gift, gifter: s.gifter_name ?? null } : null };
    });
  }

  blockedUsers() {
    return this.tool("load your block list", "user:read:blocked_users", async (t): Promise<{ users: { id: string; login: string; name: string }[]; more: boolean }> => {
      const { items, more } = await getBlockedUsers(this.env, t.accessToken, t.userId);
      return { users: items.map((u) => ({ id: u.user_id, login: u.user_login, name: u.display_name })), more };
    });
  }

  block(userId: string, block: boolean) {
    return this.tool(block ? "block them" : "unblock them", "user:manage:blocked_users", async (t) => {
      await setBlocked(this.env, t.accessToken, userId, block);
      return {};
    });
  }

  whisper(userId: string, message: string) {
    return this.tool("send the whisper", "user:manage:whispers", async (t) => {
      await sendWhisper(this.env, t.accessToken, t.userId, userId, message);
      return {};
    });
  }

  /** Clip ids made through Yappa by this account (a different account's history doesn't count). */
  private async clipHistory(userId: string): Promise<string[]> {
    const stored = await this.ctx.storage.get<{ userId: string; ids: string[] }>("clips");
    return stored && stored.userId === userId ? stored.ids : [];
  }

  /** One page of the ids of clips made through Yappa, newest first. */
  async myClips(offset: number, limit: number): Promise<{ ids: string[]; total: number }> {
    const tokens = await this.getTokens();
    const history = tokens ? await this.clipHistory(tokens.userId) : [];
    return { ids: history.slice(offset, offset + limit), total: history.length };
  }

  /** Channels the user follows, and which of them are live (for the channel picker). */
  async followed(fresh = false): Promise<({ ok: true } & Following) | { ok: false; error: string; needsScope?: boolean }> {
    const tokens = await this.getTokens();
    if (!tokens?.scopes?.includes("user:read:follows")) return { ok: false, error: "Missing user:read:follows", needsScope: true };
    if (!fresh && this.following && Date.now() - this.following.at < 2 * 60_000) return { ok: true, ...this.following.data };
    const askedAt = Date.now();
    try {
      // Concurrent callers (the channel box, the heart button, the go-live poll) share one fetch of the whole list.
      if (!this.followingPending || fresh) {
        const run: Promise<Following> = this.withToken(async (t) => {
          const [channels, live] = await Promise.all([
            getFollowedChannels(this.env, t.accessToken, t.userId),
            getFollowedStreams(this.env, t.accessToken, t.userId),
          ]);
          return {
            more: channels.more,
            channels: channels.items.map((c) => ({ id: c.broadcaster_id, login: c.broadcaster_login, name: c.broadcaster_name })),
            live: live.items.map((s) => ({
              id: s.user_id, login: s.user_login, name: s.user_name, title: s.title, game: s.game_name,
              viewers: s.viewer_count, startedAt: s.started_at,
            })),
          };
        });
        this.followingPending = run;
        // Only the newest fetch counts: an older one finishing late must not bring back an old list.
        run.then((data) => {
          if (this.followingPending !== run) return;
          this.following = { at: Date.now(), data };
          this.followingPending = undefined;
        }, () => { if (this.followingPending === run) this.followingPending = undefined; });
      }
      // If a fresh fetch takes over while we wait, answer with that one.
      let run: Promise<Following>, data: Following;
      do {
        run = this.followingPending!;
        data = await run;
      } while (this.followingPending && this.followingPending !== run);
      return { ok: true, ...(this.following && this.following.at >= askedAt ? this.following.data : data) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Settings, open tabs and the pinned stream, as last saved from any of the user's devices. */
  async getSync(): Promise<(SyncBlob & { now: number }) | null> {
    const sync = await this.ctx.storage.get<SyncBlob>("sync");
    return sync ? { ...sync, now: Date.now() } : null; // (`now` tells the device how old the copy is)
  }

  /** Newest change wins: an older one (a device that's been offline) doesn't overwrite a newer one. */
  async putSync(push: SyncPush): Promise<{ ok: true; stored: boolean; current: SyncBlob }> {
    const current = (await this.ctx.storage.get<SyncBlob>("sync")) ?? null;
    const next = resolvePush(current, push, Date.now());
    if (!next) return { ok: true, stored: false, current: current as SyncBlob };
    await this.ctx.storage.put("sync", next);
    return { ok: true, stored: true, current: next };
  }

  /** Logging out: forgets the Twitch connection and ends every sign-in cookie issued so far, on all devices. */
  async disconnectTwitch(): Promise<void> {
    await this.ctx.storage.delete("profile");
    this.following = undefined;
    this.followingPending = undefined;
    this.moderated = undefined;
    await this.setCycle(false);
    const tokens = await this.getTokens();
    await this.ctx.storage.delete("tokens");
    await this.ctx.storage.put("sessionGen", (await this.sessionGen()) + 1);
    if (tokens) await revokeToken(this.env, tokens.accessToken).catch(() => {});
  }

  /** Turning cycling on picks a color immediately, so the very next message is already new. */
  async setCycle(enabled: boolean): Promise<Cycle> {
    const cycle = { ...(await this.getCycle()), enabled, lastError: undefined };
    await this.ctx.storage.put("cycle", cycle);
    if (enabled) await this.queueColor();
    return this.getCycle();
  }

  /** The next color, if cycling is (still) on when its turn comes. Never fails. */
  private queueColor(): Promise<void> {
    this.colorQueue = this.colorQueue.then(async () => {
      if ((await this.getCycle()).enabled) await this.changeColor();
    }).catch((err) => console.error("color change failed", (err as Error).message));
    return this.colorQueue;
  }

  private async changeColor(): Promise<void> {
    const color = randomHexColor();
    let error: string | undefined;
    try {
      await this.withToken((t) => setChatColor(this.env, t.accessToken, t.userId, color));
    } catch (err) {
      error = (err as Error).message;
    }
    const cycle = await this.getCycle();
    if (error) {
      // 400 usually means no Turbo/Prime (hex colors not allowed); 401 means the grant
      // was revoked. Neither fixes itself, so switch cycling off and say why.
      const permanent = /\((400|401)\)/.test(error);
      await this.ctx.storage.put("cycle", { ...cycle, lastError: error, enabled: permanent ? false : cycle.enabled });
      return;
    }
    await this.ctx.storage.put("cycle", { ...cycle, lastColor: color, changes: cycle.changes + 1, lastError: undefined });
  }

  /** Clears the timer-based loop from earlier versions, which may still have an alarm set. */
  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.delete("run");
  }

  /**
   * Runs fn with a fresh access token: refreshes ahead of expiry, re-validates
   * hourly, and retries once after a refresh if Twitch says 401.
   */
  private async withToken<T>(fn: (t: Tokens) => Promise<T>): Promise<T> {
    let tokens = await this.getTokens();
    if (!tokens) throw new TwitchError(401, "Twitch account not connected");

    if (tokens.expiresAt - Date.now() < 60_000) {
      tokens = await this.refresh(tokens);
    } else if (Date.now() - tokens.validatedAt > VALIDATE_EVERY_MS && Date.now() >= this.validateAfter) {
      tokens = await this.validate(tokens);
    }

    try {
      return await fn(tokens);
    } catch (err) {
      if (!(err instanceof TwitchError && err.status === 401)) throw err;
      return fn(await this.refresh(tokens));
    }
  }

  /** The hourly check. Single-flight per token, so a new sign-in never gets an older token's result. */
  private validate(tokens: Tokens): Promise<Tokens> {
    if (this.validating?.accessToken !== tokens.accessToken) {
      const run = this.doValidate(tokens).finally(() => {
        if (this.validating?.run === run) this.validating = undefined;
      });
      this.validating = { accessToken: tokens.accessToken, run };
    }
    return this.validating.run;
  }

  private async doValidate(tokens: Tokens): Promise<Tokens> {
    let info;
    try {
      info = await validateToken(tokens.accessToken);
    } catch (err) {
      if (err instanceof TwitchError && err.status === 401) return this.refresh(tokens);
      // Twitch couldn't answer: that says nothing about the token, so carry on with it and check again soon.
      this.validateAfter = Date.now() + VALIDATE_RETRY_MS;
      return tokens;
    }
    // The login changes when the account is renamed.
    const known = info.user_id === tokens.userId ? { login: info.login || tokens.login, scopes: info.scopes ?? tokens.scopes } : {};
    return this.replaceTokens("accessToken", tokens, { ...known, validatedAt: Date.now() });
  }

  /**
   * Stores the outcome of a request to Twitch that started from `from`, unless the tokens were replaced
   * (a sign-in, a refresh) or removed (logging out) meanwhile: those win.
   */
  private async replaceTokens(key: "accessToken" | "refreshToken", from: Tokens, changes: Partial<Tokens>): Promise<Tokens> {
    const stored = await this.getTokens();
    if (!stored) throw new TwitchError(401, "Twitch account not connected");
    if (stored[key] !== from[key]) return stored;
    const next = { ...stored, ...changes };
    await this.ctx.storage.put("tokens", next);
    return next;
  }

  /** Single-flight: requests that need a refresh at the same time share one. */
  private refresh(tokens: Tokens): Promise<Tokens> {
    this.refreshing ??= this.doRefresh(tokens).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async doRefresh(tokens: Tokens): Promise<Tokens> {
    // Another request may already have refreshed since `tokens` was read.
    const stored = await this.getTokens();
    if (!stored) throw new TwitchError(401, "Twitch account not connected"); // logged out meanwhile
    if (stored.accessToken !== tokens.accessToken && stored.expiresAt - Date.now() > 60_000) return stored;
    tokens = stored;
    let tok;
    try {
      tok = await refreshToken(this.env, tokens.refreshToken);
    } catch (err) {
      if (err instanceof TwitchError && (err.status === 400 || err.status === 401)) {
        // Only forget the grant if nobody replaced it meanwhile (e.g. a reconnect).
        if ((await this.getTokens())?.refreshToken === tokens.refreshToken) await this.ctx.storage.delete("tokens");
        throw new TwitchError(401, "Twitch authorization expired or was revoked; reconnect your account.");
      }
      throw err;
    }
    try {
      return await this.replaceTokens("refreshToken", tokens, {
        accessToken: tok.access_token,
        refreshToken: tok.refresh_token,
        expiresAt: Date.now() + tok.expires_in * 1000,
        validatedAt: Date.now(),
      });
    } catch (err) {
      await revokeToken(this.env, tok.access_token).catch(() => {}); // logged out meanwhile: leave no grant behind
      throw err;
    }
  }
}
