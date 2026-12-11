/**
 * End to end: the worker (in workerd, via miniflare) logs an async request into a
 * running Experiential stack. Run by test/experiential/run_e2e.sh, which starts
 * nothing itself: it needs EXPERIENTIAL_INGEST_URL / _SECRET of a local platform
 * stack and E2E_REQUEST_ID, then checks the row in that stack's ClickHouse.
 */
import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    include: ["test/experiential/e2e.spec.ts"],
    testTimeout: 60000,
    poolOptions: {
      workers: {
        singleWorker: true,
        wrangler: { configPath: "../../wrangler.toml" },
        miniflare: {
          compatibilityDate: "2025-08-03",
          compatibilityFlags: ["nodejs_compat"],
          bindings: {
            WORKER_TYPE: "HELICONE_API",
            LOG_SINK: "experiential",
            EXPERIENTIAL_INGEST_URL: process.env.EXPERIENTIAL_INGEST_URL ?? "",
            EXPERIENTIAL_INGEST_SECRET: process.env.EXPERIENTIAL_INGEST_SECRET ?? "",
            E2E_REQUEST_ID: process.env.E2E_REQUEST_ID ?? "",
            E2E_ORG_ID: process.env.E2E_ORG_ID ?? "",
          },
          kvNamespaces: [
            "CACHE_KV",
            "SECURE_CACHE",
            "EU_SECURE_CACHE",
            "RATE_LIMIT_KV",
            "INSERT_KV",
            "UTILITY_KV",
            "REQUEST_AND_RESPONSE_QUEUE_KV",
            "WALLET_KV",
          ],
        },
      },
    },
  },
  resolve: {
    alias: {
      "@helicone-package/cost": new URL("../../../packages/cost", import.meta.url).pathname,
      "@helicone-package/llm-mapper": new URL("../../../packages/llm-mapper", import.meta.url)
        .pathname,
      "@helicone-package/secrets": new URL("../../../packages/secrets", import.meta.url)
        .pathname,
    },
  },
});
