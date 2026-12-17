/* eslint-disable @typescript-eslint/no-explicit-any */
import { syncOrgCutovers } from "./lib/experiential/orgCutover";
import { createClient } from "@supabase/supabase-js";
import { Database } from "../supabase/database.types";
import { InMemoryRateLimiter } from "./lib/clients/InMemoryRateLimiter";
import { RateLimiterDO } from "./lib/durable-objects/RateLimiterDO";
import { BucketRateLimiterDO } from "./lib/durable-objects/BucketRateLimiterDO";
import { Wallet } from "./lib/durable-objects/Wallet";
import { AlertStore } from "./lib/db/AlertStore";
import { ClickhouseClientWrapper } from "./lib/db/ClickhouseWrapper";
import { AlertManager } from "./lib/managers/AlertManager";
import { updateLoopUsers } from "./lib/managers/LoopsManager";
import {
  ALERT_CRON,
  alertReportCronsMode,
  cronJobs,
  usCronClickhouseEnv,
} from "./lib/experiential/alertReportCrons";
import { RequestWrapper } from "./lib/RequestWrapper";
import { ProviderName } from "@helicone-package/cost/providers/mappings";
import { buildRouter } from "./routers/routerFactory";
import { ReportManager } from "./lib/managers/ReportManager";
import { ReportStore } from "./lib/db/ReportStore";
import { ProviderKeysManager } from "./lib/managers/ProviderKeysManager";
import { ProviderKeysStore } from "./lib/db/ProviderKeysStore";
import { APIKeysStore } from "./lib/db/APIKeysStore";
import { APIKeysManager } from "./lib/managers/APIKeysManager";
import { SecretManagerClass } from "@helicone-package/secrets/SecretManager";
import { ModelProviderName } from "@helicone-package/cost/models/providers";

// Needed for migrations
export { RequestBodyBufferContainer } from "./RequestBodyBuffer/RequestBodyContainer";

import {
  FallbackMessage,
  drainFallbackBatch,
} from "./lib/experiential/ExperientialLogSink";

const FALLBACK_QUEUE = "fallback-queue";

export type Provider = ProviderName | "CUSTOM" | ModelProviderName;

export async function hash(key: string): Promise<string> {
  const encoder = new TextEncoder();
  const hashedKey = await crypto.subtle.digest(
    { name: "SHA-256" },
    encoder.encode(key)
  );
  const byteArray = Array.from(new Uint8Array(hashedKey));
  const hexCodes = byteArray.map((value) => {
    const hexCode = value.toString(16);
    const paddedHexCode = hexCode.padStart(2, "0");
    return paddedHexCode;
  });
  return hexCodes.join("");
}

function isRootPath(url: URL) {
  return url.pathname === "/" || url.pathname === "" || !url.pathname;
}

// If the url starts with oai.*.<>.com then we know WORKER_TYPE is OPENAI_PROXY
async function modifyEnvBasedOnPath(
  env: Env,
  request: RequestWrapper
): Promise<Env> {
  const secretManager = new SecretManagerClass([
    (key: string) => {
      try {
        if (typeof env[key as keyof Env] === "string") {
          return env[key as keyof Env] as string;
        }
        return undefined;
      } catch (e) {
        return undefined;
      }
    },
  ]);

  // This configures all the blue <> green secrets
  for (const key of Object.keys(env)) {
    if (typeof env[key as keyof Env] === "string") {
      const value = secretManager.getSecret(key);
      if (value) {
        env[key as keyof Env] = value as any;
      }
    }
  }

  const url = new URL(request.getUrl());
  const host = url.host;
  const hostParts = host.split(".");
  if (request.isEU()) {
    env = {
      ...env,
      VALHALLA_URL: env.EU_VALHALLA_URL,
      CLICKHOUSE_HOST: env.EU_CLICKHOUSE_HOST,
      CLICKHOUSE_USER: env.EU_CLICKHOUSE_USER,
      CLICKHOUSE_PASSWORD: env.EU_CLICKHOUSE_PASSWORD,
      SUPABASE_SERVICE_ROLE_KEY: env.EU_SUPABASE_SERVICE_ROLE_KEY,
      SUPABASE_URL: env.EU_SUPABASE_URL,
      S3_BUCKET_NAME: env.EU_S3_BUCKET_NAME,
      SECURE_CACHE: env.EU_SECURE_CACHE,
      REQUEST_LOGS_QUEUE_URL: env.EU_REQUEST_LOGS_QUEUE_URL,
      REQUEST_LOGS_QUEUE_URL_LOW_PRIORITY:
        env.EU_REQUEST_LOGS_QUEUE_URL_LOW_PRIORITY,
      S3_REGION: "eu-west-1",
      AWS_REGION: env.EU_AWS_REGION ?? "eu-west-1",
      HELICONE_ORG_ID: env.EU_HELICONE_ORG_ID,
      // EU logs stay on Helicone's EU stack (Experiential serves no EU region).
      LOG_SINK: "sqs",
      // and no EU organization takes a canary stage (orgCutover.ts).
      ORG_CUTOVER: "off",
    };

    request.requestBodyBuffer.resetS3Client(env);
  }
  if (env.WORKER_TYPE) {
    return env;
  }

  if (
    (host.includes("hconeai") || host.includes("helicone.ai")) &&
    hostParts.length >= 3
  ) {
    // helicone.ai requests
    if (hostParts[0].includes("ai-gateway")) {
      return {
        ...env,
        WORKER_TYPE: "AI_GATEWAY_API",
      };
    } else if (hostParts[0].includes("gateway")) {
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
      };
    } else if (hostParts[0].includes("generate")) {
      return {
        ...env,
        WORKER_TYPE: "GENERATE_API",
      };
    } else if (hostParts[0].includes("oai")) {
      return {
        ...env,
        WORKER_TYPE: "OPENAI_PROXY",
      };
    } else if (hostParts[0].includes("anthropic")) {
      return {
        ...env,
        WORKER_TYPE: "ANTHROPIC_PROXY",
      };
    } else if (hostParts[0].includes("api")) {
      return {
        ...env,
        WORKER_TYPE: "HELICONE_API",
      };
    } else if (hostParts[0].includes("vercel")) {
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://ai-gateway.vercel.sh",
      };
    } else if (hostParts[0].includes("together")) {
      if (isRootPath(url) && request.getMethod() === "GET") {
        return {
          ...env,
          WORKER_DEFINED_REDIRECT_URL: "https://together.xyz",
        };
      } else {
        return {
          ...env,
          WORKER_TYPE: "GATEWAY_API",
          GATEWAY_TARGET: "https://api.together.xyz",
        };
      }
    } else if (hostParts[0].includes("llmmapper")) {
      if (isRootPath(url) && request.getMethod() === "GET") {
        return {
          ...env,
          WORKER_DEFINED_REDIRECT_URL: "THIS_DOESNT_MATTER",
        };
      } else {
        if (url.pathname.startsWith("/oai2ant")) {
          return {
            ...env,
            WORKER_TYPE: "GATEWAY_API",
            GATEWAY_TARGET: "https://gateway.llmmapper.com",
          };
        }
        throw new Error("Unknown path");
      }
    } else if (hostParts[0] === "google") {
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://generativelanguage.googleapis.com",
      };
    } else if (hostParts[0] === "llama") {
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://api.llama.com",
      };
    } else if (hostParts[0] === "nvidia") {
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://integrate.api.nvidia.com",
      };
    } else if (hostParts[0].includes("openrouter")) {
      if (isRootPath(url) && request.getMethod() === "GET") {
        return {
          ...env,
          WORKER_DEFINED_REDIRECT_URL: "https://openrouter.ai",
        };
      } else {
        return {
          ...env,
          WORKER_TYPE: "GATEWAY_API",
          GATEWAY_TARGET: "https://openrouter.ai",
        };
      }
    } else if (hostParts[0].includes("deepinfra")) {
      if (isRootPath(url) && request.getMethod() === "GET") {
        return {
          ...env,
          WORKER_DEFINED_REDIRECT_URL: "https://deepinfra.com",
        };
      }
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://api.deepinfra.com",
      };
    } else if (hostParts[0].includes("groq")) {
      if (isRootPath(url) && request.getMethod() === "GET") {
        return {
          ...env,
          WORKER_DEFINED_REDIRECT_URL: "https://groq.com",
        };
      }

      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://api.groq.com",
      };
    } else if (hostParts[0] === "perplexity") {
      if (isRootPath(url) && request.getMethod() === "GET") {
        return {
          ...env,
          WORKER_DEFINED_REDIRECT_URL: "https://api.perplexity.ai",
        };
      }

      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://api.perplexity.ai",
      };
    } else if (hostParts[0].includes("hyperbolic")) {
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://api.hyperbolic.xyz",
      };
    } else if (hostParts[0].includes("cerebras")) {
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://api.cerebras.ai",
      };
    } else if (hostParts[0].includes("mistral")) {
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://api.mistral.ai",
      };
    } else if (hostParts[0].includes("bedrock")) {
      request.removeBedrock();
      const region = url.pathname.split("/v1/")[1].split("/")[0];
      const forwardToHost =
        "bedrock-runtime." +
        url.pathname.split("/v1/")[1].split("/")[0] +
        ".amazonaws.com";
      const forwardToUrl =
        "https://" +
        forwardToHost +
        "/" +
        url.pathname.split("/v1/")[1].split("/").slice(1).join("/");
      await request.signAWSRequest({
        region,
        forwardToHost,
      });

      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: forwardToUrl,
      };
    } else if (hostParts[0].includes("fireworks")) {
      if (isRootPath(url) && request.getMethod() === "GET") {
        return {
          ...env,
          WORKER_DEFINED_REDIRECT_URL: "https://fireworks.ai",
        };
      } else {
        return {
          ...env,
          WORKER_TYPE: "GATEWAY_API",
          GATEWAY_TARGET: "https://api.fireworks.ai",
        };
      }
    } else if (hostParts[0].includes("predibase")) {
      if (isRootPath(url) && request.getMethod() === "GET") {
        return {
          ...env,
          WORKER_DEFINED_REDIRECT_URL: "https://app.predibase.com",
        };
      } else {
        return {
          ...env,
          WORKER_TYPE: "GATEWAY_API",
          GATEWAY_TARGET: "https://api.app.predibase.com",
        };
      }
    } else if (hostParts[0].includes("qstash")) {
      const pathname = new URL(request.url).pathname;
      if (!pathname.startsWith("/llm")) {
        throw new Error("QStash only accepts routes that start with /llm");
      }
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://qstash.upstash.io",
      };
    } else if (hostParts[0] === "x") {
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://api.x.ai",
      };
    } else if (hostParts[0].includes("deepseek")) {
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://api.deepseek.com",
      };
    } else if (hostParts[0] === "nebius") {
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://api.tokenfactory.nebius.com",
      };
    } else if (hostParts[0] === "novita") {
      return {
        ...env,
        WORKER_TYPE: "GATEWAY_API",
        GATEWAY_TARGET: "https://api.novita.ai",
      };
    } else if (hostParts[0].includes("firecrawl")) {
      if (isRootPath(url) && request.getMethod() === "GET") {
        return {
          ...env,
          WORKER_DEFINED_REDIRECT_URL: "https://www.firecrawl.dev/",
        };
      } else {
        if (url.pathname.includes("scrape")) {
          return {
            ...env,
            WORKER_TYPE: "GATEWAY_API",
            GATEWAY_TARGET: "https://api.firecrawl.dev/v0/scrape",
          };
        }
        if (url.pathname.includes("search")) {
          return {
            ...env,
            WORKER_TYPE: "GATEWAY_API",
            GATEWAY_TARGET: "https://api.firecrawl.dev/v0/search",
          };
        }
        return {
          ...env,
          WORKER_TYPE: "GATEWAY_API",
          GATEWAY_TARGET: "https://api.firecrawl.dev/v0/crawl",
        };
      }
    }
  }

  if (
    hostParts.length >= 3 &&
    host.includes("gateway") &&
    !host.includes("hconeai") &&
    !host.includes("helicone")
  ) {
    // if it is not a helicone.ai request, but it is a gateway request, then it is a customer gateway request
    return {
      ...env,
      WORKER_TYPE: "CUSTOMER_GATEWAY",
    };
  }

  throw new Error("Could not determine worker type");
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    try {
      const requestWrapper = await RequestWrapper.create(request, env);
      if (requestWrapper.error || !requestWrapper.data) {
        return handleError(requestWrapper.error);
      }
      env = await modifyEnvBasedOnPath(env, requestWrapper.data);

      if (env.WORKER_DEFINED_REDIRECT_URL) {
        return Response.redirect(env.WORKER_DEFINED_REDIRECT_URL, 301);
      }

      const router = buildRouter(
        env.WORKER_TYPE,
        request.url.includes("browser")
      );

      return router
        .handle(request, requestWrapper.data, env, ctx)
        .catch(handleError);
    } catch (e) {
      return handleError(e);
    }
  },
  async queue(_batch: MessageBatch<unknown>, _env: Env): Promise<void> {
    if (_batch.queue.includes(FALLBACK_QUEUE)) {
      // The Experiential log ingest's bounded fallback (ExperientialLogSink).
      await drainFallbackBatch(_env, _batch as MessageBatch<FallbackMessage>);
    } else {
      console.error(`Unknown queue: ${_batch.queue}`);
    }
  },
  async scheduled(
    controller: ScheduledController,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<void> {
    // Every minute: copy Experiential's per-organization canary stages into
    // WALLET_KV (lib/experiential/orgCutover.ts). Nothing happens unless
    // EXPERIENTIAL_ORG_CUTOVER_URL and _KEY are set; a failed read changes no key.
    if (controller.cron === ALERT_CRON) {
      try {
        const synced = await syncOrgCutovers(env);
        if (synced && (synced.put > 0 || synced.deleted > 0)) {
          console.log(`[org-cutover] synced: ${synced.put} set, ${synced.deleted} removed`);
        }
      } catch (error) {
        console.error("[org-cutover] sync failed; keys unchanged", error);
      }
    }
    // ALERT_REPORT_CRONS decides where the US alert and report crons run
    // (lib/experiential/alertReportCrons.ts); unset runs everything, as before.
    const jobs = cronJobs(controller.cron, alertReportCronsMode(env));
    const supabaseClientUS = () =>
      createClient<Database>(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
    const supabaseClientEU = () =>
      createClient<Database>(
        env.EU_SUPABASE_URL,
        env.EU_SUPABASE_SERVICE_ROLE_KEY
      );
    // EU never takes the backend switch: it stays on Helicone's EU ClickHouse.
    const clickhouseEU = () =>
      new ClickhouseClientWrapper({
        CLICKHOUSE_HOST: env.EU_CLICKHOUSE_HOST,
        CLICKHOUSE_USER: env.EU_CLICKHOUSE_USER,
        CLICKHOUSE_PASSWORD: env.EU_CLICKHOUSE_PASSWORD,
      });
    const clickhouseUS = () =>
      new ClickhouseClientWrapper(usCronClickhouseEnv(env));

    for (const job of jobs) {
      switch (job) {
        case "loops_users":
          await updateLoopUsers(env);
          break;
        case "us_reports":
        case "eu_reports": {
          const us = job === "us_reports";
          const reportManager = new ReportManager(
            new ReportStore(
              us ? supabaseClientUS() : supabaseClientEU(),
              us ? clickhouseUS() : clickhouseEU()
            ),
            env
          );
          const { error: sendReportsErr } = await reportManager.sendReports();
          if (sendReportsErr) {
            console.error(`Failed to check reports: ${sendReportsErr}`);
          }
          break;
        }
        case "us_alerts":
        case "eu_alerts": {
          const us = job === "us_alerts";
          const alertManager = new AlertManager(
            new AlertStore(
              us ? supabaseClientUS() : supabaseClientEU(),
              us ? clickhouseUS() : clickhouseEU()
            ),
            env
          );
          const { error: checkAlertErr } = await alertManager.checkAlerts();
          if (checkAlertErr) {
            console.error(`Failed to check alerts: ${checkAlertErr}`);
          }
          break;
        }
        case "keys": {
          const us = supabaseClientUS();
          const eu = supabaseClientEU();
          await Promise.all([
            new ProviderKeysManager(
              new ProviderKeysStore(us),
              env
            ).setProviderKeys(),
            new ProviderKeysManager(
              new ProviderKeysStore(eu),
              env
            ).setProviderKeys(),
            new APIKeysManager(new APIKeysStore(us), env).setAPIKeys(),
            new APIKeysManager(new APIKeysStore(eu), env).setAPIKeys(),
          ]);
          break;
        }
        case "unknown_cron":
          console.error(`Unknown cron: ${controller.cron}`);
          break;
        default: {
          const unreachable: never = job;
          throw new Error(`Unhandled cron job: ${String(unreachable)}`);
        }
      }
    }
  },
};

function handleError(e: unknown): Response {
  return new Response(
    JSON.stringify({
      "helicone-message":
        "Helicone ran into an error servicing your request" +
        (e instanceof Error ? ": " + e.message : ""),
      support:
        "Please reach out on our discord or email us at help@helicone.ai, we'd love to help!",
      "helicone-error": JSON.stringify(e),
    }),
    {
      status: 500,
      headers: {
        "content-type": "application/json;charset=UTF-8",
        "helicone-error": "true",
      },
    }
  );
}
export { InMemoryRateLimiter, RateLimiterDO, BucketRateLimiterDO, Wallet };
