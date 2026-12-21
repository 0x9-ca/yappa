// Builds the Worker the way a deploy does (`wrangler deploy --dry-run`: nothing is uploaded, no sign-in or
// secrets needed), using the config template, and checks that every client file src/static.ts imports ends up in
// the bundle unchanged. The tests bundle with their own settings, so they can't notice a "rules" entry in the
// wrangler config that no longer matches: the file would then be bundled as code instead of being served.
// Usage: npm run check:bundle
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = mkdtempSync(join(tmpdir(), "yappa-bundle-"));
let failed = false;
try {
  const wrangler = join(root, "node_modules/wrangler/bin/wrangler.js");
  const r = spawnSync(process.execPath, [wrangler, "deploy", "--dry-run", "--config", "wrangler.sample.jsonc", "--outdir", out], { cwd: root, stdio: "inherit" });
  if (r.status !== 0) throw new Error("wrangler couldn't build the Worker");
  const src = join(root, "src");
  const assets = [...readFileSync(join(src, "static.ts"), "utf8").matchAll(/^import \w+ from "(.+\.(?:js|css|png))";/gm)].map((m) => m[1]);
  if (!assets.length) throw new Error("found no client files in src/static.ts");
  const built = readdirSync(out);
  for (const path of assets) {
    // Wrangler writes a text or data import to its own file, "<hash>-<name>".
    const want = readFileSync(path.startsWith(".") ? resolve(src, path) : join(root, "node_modules", path));
    const ok = built.some((f) => f.endsWith("-" + basename(path)) && readFileSync(join(out, f)).equals(want));
    console.log((ok ? "PASS " : "FAIL ") + path + (ok ? "" : ' isn\'t in the bundle as a file (check "rules" in wrangler.sample.jsonc)'));
    if (!ok) failed = true;
  }
} catch (e) {
  console.error("FAIL " + e.message);
  failed = true;
} finally {
  rmSync(out, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
