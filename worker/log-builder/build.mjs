// Bundle the Experiential log builder (src/lib/experiential/logBuilderServer.ts)
// into one Node file for the Helicone proxy service's sidecar image.
//   node log-builder/build.mjs [outfile]   (default dist-log-builder/server.mjs)
import { build } from "esbuild";

const outfile = process.argv[2] ?? "dist-log-builder/server.mjs";
await build({
  entryPoints: ["src/lib/experiential/logBuilderServer.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile,
  // "cloudflare:workers" is reached through shared imports (Durable Object
  // classes) but never used on this path: a stub stands in for it.
  alias: { "cloudflare:workers": "./log-builder/cloudflare-workers-stub.mjs" },
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  minify: true,
  legalComments: "none",
  logLevel: "warning",
});
console.log(`wrote ${outfile}`);
