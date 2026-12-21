/**
 * What gets synced between a user's devices: the app's settings, the open tabs and the pinned
 * stream. Per-device things (player choice, theme, text size, notification permission) stay
 * out; the client decides which keys go in. The server only checks the shape and size.
 */

export interface SyncBlob {
  /** When it was last changed (ms, on the server's clock); also the copy's version: two copies never share it. */
  at: number;
  settings: Record<string, unknown>;
  tabs: string[];
  pinned: string | null;
}

/** What a device sends. Older copies of the app send only the blob, with `at` from their own clock. */
export interface SyncPush extends SyncBlob {
  /** The `at` of the account's copy this change was made on top of. */
  base?: number;
  /** How long ago the change was made (ms), so a device's clock being wrong doesn't matter. */
  age?: number;
  /** Twitch id of the account the data belongs to: another browser tab may have signed in as someone else since. */
  user?: string;
}

/**
 * Room for the app's own limits (300 notes, 100 bookmarks, 30 quick messages) together. A Durable
 * Object value may be up to 2 MB, but this also travels with the first status answer.
 */
export const MAX_SYNC_BYTES = 250_000;
const CHANNEL = /^[a-z0-9_]{1,25}$/;

export function parseSync(body: unknown): SyncPush | string {
  if (!body || typeof body !== "object") return "Bad sync data.";
  const b = body as Record<string, unknown>;
  if (typeof b.at !== "number" || !Number.isFinite(b.at) || b.at < 0) return "Bad sync time.";
  if (!b.settings || typeof b.settings !== "object" || Array.isArray(b.settings)) return "Bad settings.";
  if (!Array.isArray(b.tabs) || b.tabs.length > 100 || !b.tabs.every((t) => typeof t === "string" && CHANNEL.test(t))) return "Bad tab list.";
  if (b.pinned != null && !(typeof b.pinned === "string" && CHANNEL.test(b.pinned))) return "Bad pinned stream.";
  if (new TextEncoder().encode(JSON.stringify(b.settings)).length > MAX_SYNC_BYTES) return "Settings are too large to sync.";
  const ms = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);
  return {
    at: Math.floor(b.at), settings: b.settings as Record<string, unknown>, tabs: b.tabs as string[], pinned: (b.pinned as string | null) ?? null,
    base: ms(b.base), age: ms(b.age), user: typeof b.user === "string" ? b.user : undefined,
  };
}

/**
 * The newest change wins. Returns the copy to store, or null if the account's is newer. Times are
 * put on the server's clock and never lie in the future, so a device with a fast clock can't
 * outrank the others (a future time stored by an older version loses to the next push).
 */
export function resolvePush(current: SyncBlob | null, push: SyncPush, now: number): SyncBlob | null {
  let at = Math.min(push.age === undefined ? push.at : now - push.age, now);
  if (current && current.at <= now) {
    // A change made on top of the current copy always beats it, whatever the clocks say.
    if (push.base !== current.at && at < current.at) return null;
    at = Math.max(at, current.at + 1);
  }
  return { at, settings: push.settings, tabs: push.tabs, pinned: push.pinned };
}
