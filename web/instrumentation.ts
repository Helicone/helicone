import * as Sentry from "@sentry/nextjs";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./sentry.server.config");
    // Proxy keys are hashed in-process with libsodium on Experiential's
    // Postgres: size the bounded pool at boot so its size is logged.
    if ((process.env.POSTGRES_BACKEND ?? "helicone") !== "helicone") {
      const { sodiumPool } = await import(
        "@helicone-package/common/proxyKeys/sodiumPool"
      );
      sodiumPool();
    }
  }

  if (process.env.NEXT_RUNTIME === "edge") {
    await import("./sentry.edge.config");
  }
}

export const onRequestError = Sentry.captureRequestError;
