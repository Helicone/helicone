// The log builder runs under Node (the Helicone proxy service's sidecar), not
// workerd: it reaches jawn's body processors, which need Node built-ins.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "log-builder",
    environment: "node",
    include: ["**/*.spec.ts"],
  },
  resolve: {
    alias: {
      "@helicone-package/cost": new URL("../../../packages/cost", import.meta.url).pathname,
      "@helicone-package/llm-mapper": new URL("../../../packages/llm-mapper", import.meta.url).pathname,
      "@worker": new URL("../../src", import.meta.url).pathname,
      "cloudflare:workers": new URL("../../log-builder/cloudflare-workers-stub.mjs", import.meta.url).pathname,
    },
  },
});
