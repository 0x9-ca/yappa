// Shared by the two test files: builds the Worker's code into bundles Node can import
// (with the Durable Object runtime faked) and a tiny pass/fail counter.
import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("..", import.meta.url));
export const outDir = fileURLToPath(new URL("./output", import.meta.url)); // screenshots + bundles (git-ignored)

/** The pure modules plus the whole Worker, bundled for Node. */
export async function loadBundles() {
  mkdirSync(outDir, { recursive: true });
  await build({
    stdin: {
      contents: [
        'export { renderPage, renderLogin, PAGE_HEADERS } from "./src/page.ts";',
        'export { renderMoved, movedHeaders } from "./src/moved.ts";',
        'export * as toolsLib from "./src/tools.ts";',
        'export { relayMaster } from "./src/usher.ts";',
        'export { parseClipsQuery, parseVideosQuery, parseCreateClip, parseDuration, videoThumb, slimClip, slimVideo, clipFailure } from "./src/browse.ts";',
        'export { staticFiles } from "./src/static.ts";',
        'export { slimPost, parseXId, twimgUrl, mbedfxMediaUrl, fetchX } from "./src/previews.ts";',
        'export { fetchImgur, clearImgurCache } from "./src/imgur.ts";',
        'export { parseSync, resolvePush, MAX_SYNC_BYTES } from "./src/sync.ts";',
      ].join("\n"),
      resolveDir: root, sourcefile: "entry.ts", loader: "ts",
    },
    bundle: true, format: "esm", outfile: outDir + "/page.bundle.mjs", logLevel: "warning",
    loader: { ".css": "text", ".js": "text", ".png": "base64" },
  });
  // The Worker itself (sign-in, sessions, allowlist), with the Durable Object runtime faked so it runs in Node.
  await build({
    stdin: { contents: 'export { default, ColorLoop } from "./src/index.ts"; export { signSession, isAllowed } from "./src/session.ts";', resolveDir: root, loader: "ts" },
    bundle: true, format: "esm", outfile: outDir + "/worker.bundle.mjs", logLevel: "warning",
    loader: { ".css": "text", ".js": "text", ".png": "base64" },
    plugins: [{ name: "fake-cloudflare-workers", setup(b) {
      b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "cf-workers", namespace: "fake" }));
      b.onLoad({ filter: /.*/, namespace: "fake" }, () => ({ contents: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }", loader: "js" }));
    } }],
  });
  const stamp = "?" + Date.now();
  return { worker: await import(outDir + "/worker.bundle.mjs" + stamp), lib: await import(outDir + "/page.bundle.mjs" + stamp) };
}

/**
 * A real ColorLoop on faked Durable Object plumbing: storage is a Map (copies in and out, like the real
 * one), waitUntil work is collected, and abort() is recorded instead of ending anything.
 */
export function makeColorLoop(ColorLoop, env, stored = {}) {
  const data = new Map(Object.entries(structuredClone(stored)));
  const log = { aborted: [], waiting: [], synced: 0 };
  const ctx = {
    storage: {
      get: async (k) => structuredClone(data.get(k)),
      put: async (k, v) => { data.set(k, structuredClone(v)); },
      delete: async (k) => data.delete(k),
      deleteAlarm: async () => {},
      sync: async () => { log.synced++; },
    },
    waitUntil: (p) => { log.waiting.push(p); },
    abort: (why) => { log.aborted.push(why); },
  };
  return { loop: new ColorLoop(ctx, env), data, log };
}
