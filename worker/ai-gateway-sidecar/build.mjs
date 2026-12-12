// Bundle Experiential's AI-gateway sidecar (sidecar/aiGatewaySidecarServer.ts)
// into one Node file for the Helicone proxy service's image.
//   node ai-gateway-sidecar/build.mjs [outfile]   (default dist-ai-gateway-sidecar/sidecar.mjs)
import { build } from "esbuild";

const outfile = process.argv[2] ?? "dist-ai-gateway-sidecar/sidecar.mjs";
await build({
  entryPoints: ["sidecar/aiGatewaySidecarServer.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile,
  // Same stand-in as the log builder: shared imports reach Durable Object
  // classes, and the sidecar never constructs one.
  alias: { "cloudflare:workers": "./log-builder/cloudflare-workers-stub.mjs" },
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  minify: true,
  legalComments: "none",
  logLevel: "warning",
});
console.log(`wrote ${outfile}`);
