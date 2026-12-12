import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    retry: 2,
    testTimeout: 30000, // Increase timeout for Durable Object tests
    poolOptions: {
      workers: {
        singleWorker: true, // Run tests sequentially to avoid isolated storage conflicts
        wrangler: { configPath: "../../wrangler.toml" },
        miniflare: {
          compatibilityDate: "2025-08-03",
          compatibilityFlags: ["nodejs_compat"],
          bindings: {
            // Force WORKER_TYPE for testing AI Gateway
            WORKER_TYPE: "AI_GATEWAY_API",
            HELICONE_ORG_ID: "0afe3a6e-d095-4ec0-bc1e-2af6f57bd2a5",
            // wallet-move-preview.spec.ts only (a preview, never production);
            // empty everywhere else, so the wallet's forwarder stays unconfigured.
            EXPERIENTIAL_BILLING_BASE_URL: process.env.EXPERIENTIAL_PREVIEW_BASE_URL ?? "",
            EXPERIENTIAL_BILLING_KEY: process.env.EXPERIENTIAL_PREVIEW_KEY ?? "",
            EXPERIENTIAL_PREVIEW_ORG: process.env.EXPERIENTIAL_PREVIEW_ORG ?? "",
            EXPERIENTIAL_PREVIEW_WIDTH: process.env.EXPERIENTIAL_PREVIEW_WIDTH ?? "5",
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
          durableObjects: {
            WALLET: {
              className: "Wallet",
              useSQLite: true,
            },
          },
        },
      },
    },
    setupFiles: ["./../setup.ts"],
  },
  resolve: {
    alias: {
      "@helicone-package/cost": new URL(
        "../../../packages/cost",
        import.meta.url
      ).pathname,
      "@helicone-package/secrets": new URL(
        "../../../packages/secrets",
        import.meta.url
      ).pathname,
      "@worker": new URL("../../src", import.meta.url).pathname,
    },
  },
});
