// This line must come before importing any instrumented module.
import "./tracer";

// Load env before anything else
import "./lib/env";

import bodyParser from "body-parser";
import express, { Request as ExpressRequest, NextFunction } from "express";
import swaggerUi from "swagger-ui-express";
import cors from "cors";
import { ENVIRONMENT } from "./lib/clients/constant";
import {
  DLQ_WORKER_COUNT,
  NORMAL_WORKER_COUNT,
  SCORES_WORKER_COUNT,
} from "./lib/clients/kafkaConsumers/constant";
import { RequestWrapper } from "./lib/requestWrapper/requestWrapper";
import { DelayedOperationService } from "./lib/shared/delayedOperationService";
import { authFromRequest, authMiddleware } from "./middleware/auth";
import { IS_RATE_LIMIT_ENABLED, limiter } from "./middleware/ratelimitter";
import { unauthorizedCacheMiddleware } from "./middleware/unauthorizedCache";
import { RegisterRoutes as registerPrivateTSOARoutes } from "./tsoa-build/private/routes";
import { RegisterRoutes as registerPublicTSOARoutes } from "./tsoa-build/public/routes";
import * as publicSwaggerDoc from "./tsoa-build/public/swagger.json";
import { initLogs } from "./utils/injectLogs";
import { initSentry } from "./utils/injectSentry";
import { startConsumers, startSQSConsumers } from "./workers/consumerInterface";
import { isExperientialClickhouse } from "./lib/db/experientialClickhouse";
import {
  logSinkMode,
  startExperientialOutboxDrain,
} from "./lib/experiential/experientialLogs";
import {
  canaryProxyConfig,
  canaryReceiverConfigErrors,
  canaryReceiverGate,
} from "./lib/experiential/canaryProxy";
import {
  experientialLogsPossible,
  orgCutovers,
} from "./lib/experiential/orgCutovers";
import {
  experientialConsumerQueueUrl,
  startExperientialConsumer,
} from "./lib/experiential/experientialConsumer";
import { IS_ON_PREM } from "./constants/IS_ON_PREM";
import { toExpressRequest } from "./utils/expressHelpers";
import { webSocketControlPlaneServer } from "./controlPlane/controlPlane";
import {
  experientialPostgresConfigErrors,
  isPoolerPostgres,
  poolerModeReader,
  postgresBackend,
} from "./lib/db/experientialPostgres";
import { verifyProxyKeyRoute } from "./lib/proxyKeys/verifyRoute";
import { canaryMirrorRoute } from "./lib/experiential/canaryMirrorRoute";
import { sodiumPool } from "../../../packages/common/proxyKeys/sodiumPool";
import { startDBListener } from "./controlPlane/dbListener";
import { ValidateError } from "tsoa";
import { SecretManager } from "@helicone-package/secrets/SecretManager";

const getAppUrlRegex = () => {
  const appUrl =
    process.env.APP_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    "http://localhost:3000";
  try {
    const url = new URL(appUrl);
    const protocol = url.protocol.replace(":", "");
    const hostname = url.hostname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const port = url.port ? `:${url.port}` : "";
    return new RegExp(`^${protocol}:\/\/${hostname}${port}$`);
  } catch {
    return /^http:\/\/localhost:3000$/;
  }
};

const allowedOriginsEnv = {
  production: [
    /^https?:\/\/(www\.)?helicone\.ai$/,
    /^https?:\/\/helicone-[a-z0-9-]+-helicone\.vercel\.app$/,
    /^https?:\/\/(www\.)?helicone\.vercel\.app$/,
    /^https?:\/\/(www\.)?helicone-git-valhalla-use-jawn-to-read-helicone\.vercel\.app$/,
    getAppUrlRegex(),
    /^https?:\/\/(www\.)?eu\.helicone\.ai$/, // Added eu.helicone.ai
    /^https?:\/\/(www\.)?us\.helicone\.ai$/,
  ],
  development: [getAppUrlRegex()],
  preview: [getAppUrlRegex()],
};

const allowedOrigins = allowedOriginsEnv[ENVIRONMENT];

const app = express();

const corsOptions = {
  origin: function (
    origin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void
  ) {
    if (!origin) {
      // Allow requests with no origin (like server-to-server, curl)
      callback(null, true);
      return;
    }
    if (
      allowedOrigins.some((allowedOrigin) => allowedOrigin.test(origin)) ||
      IS_ON_PREM
    ) {
      callback(null, true);
    } else {
      // Important: Disallow origins not in the list
      callback(new Error("Not allowed by CORS"));
    }
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "Helicone-Authorization",
    "x-vercel-set-bypass-cookie",
    "x-vercel-protection-bypass",
  ],
  credentials: true,
  optionsSuccessStatus: 204,
};

app.options("/{*any}", cors(corsOptions));
app.use(cors(corsOptions));

var rawBodySaver = function (req: any, res: any, buf: any, encoding: any) {
  if (buf && buf.length) {
    req.rawBody = buf.toString(encoding || "utf8");
  }
};

app.use(bodyParser.json({ verify: rawBodySaver, limit: "10mb" }));
app.use(
  bodyParser.urlencoded({
    verify: rawBodySaver,
    extended: true,
    limit: "10mb",
    parameterLimit: 1000,
  })
);
app.use(bodyParser.raw({ verify: rawBodySaver, type: "*/*", limit: "10mb" }));

const SQS_ENABLED = SecretManager.getSecret("SQS_ENABLED") === "true";

// On Experiential's Postgres (lib/db/experientialPostgres.ts) refuse to boot
// with configuration that cannot work there.
const postgresConfigErrors = [
  ...experientialPostgresConfigErrors(),
  ...canaryReceiverConfigErrors(),
];
// A misconfigured canary forward refuses to boot (throws here).
canaryProxyConfig();
if (postgresConfigErrors.length > 0) {
  throw new Error(postgresConfigErrors.join("; "));
}
// Behind the switch pooler the Postgres mode is read live from its /state;
// start reading now. Until the first answer the mode is unknown: /readyz says
// so and mode-dependent work waits or fails, never guesses.
if (isPoolerPostgres()) {
  poolerModeReader();
}
// Proxy keys are hashed in-process with libsodium on Experiential's Postgres:
// size the bounded pool now so its size is in the boot log.
if (postgresBackend() !== "helicone") {
  sodiumPool();
}

// On Experiential's ClickHouse (lib/db/experientialClickhouse.ts) jawn is the
// REST API only: Experiential's ingest writes every request, so a log
// consumer here would have nothing it may write. Refuse to boot rather than
// start consumers that fail on every message.
if (SQS_ENABLED && isExperientialClickhouse()) {
  throw new Error(
    "SQS_ENABLED=true cannot run with CLICKHOUSE_BACKEND=experiential: logging is Experiential's ingest"
  );
}

let sqsConsumers: ReturnType<typeof startSQSConsumers> | undefined;
if (SQS_ENABLED) {
  console.log("Starting SQS consumers");
  startConsumers({
    dlqCount: 0,
    normalCount: 0,
    scoresCount: 0,
    scoresDlqCount: 0,
    backFillCount: 0,
  });
  sqsConsumers = startSQSConsumers({
    dlqCount: DLQ_WORKER_COUNT,
    normalCount: NORMAL_WORKER_COUNT,
    scoresCount: SCORES_WORKER_COUNT,
    scoresDlqCount: SCORES_WORKER_COUNT,
    lowCount: NORMAL_WORKER_COUNT,
    backFillCount: 0,
  });
}

startDBListener();

app.get("/healthcheck", (req, res) => {
  res.json({
    status: "healthy :)",
  });
});

// Readiness, apart from liveness (/healthcheck): a stopping replica answers 503
// here while it still serves, so a load balancer or Kubernetes takes it out of
// rotation before it stops accepting connections (JAWN_SHUTDOWN_DRAIN_SECONDS).
let draining = false;
app.get("/readyz", (req, res) => {
  if (draining) {
    res.status(503).json({ status: "draining" });
    return;
  }
  if (isPoolerPostgres() && poolerModeReader().mode() === null) {
    res.status(503).json({ status: "postgres_mode_unknown" });
    return;
  }
  res.json({ status: "ready" });
});
// While draining, every answer asks its client to reconnect (to a ready replica).
app.use((req, res, next) => {
  if (draining) {
    res.setHeader("Connection", "close");
  }
  next();
});

// Experiential's canary receiver answers only requests carrying the shared
// secret (lib/experiential/canaryProxy.ts); a no-op elsewhere.
app.use(canaryReceiverGate());

initSentry(app);
initLogs(app);

const v1APIRouter = express.Router();
const unAuthenticatedRouter = express.Router();

unAuthenticatedRouter.use(
  "/docs",
  swaggerUi.serve,
  swaggerUi.setup(publicSwaggerDoc as any)
);

unAuthenticatedRouter.use("/download/swagger.json", (req, res) => {
  res.json(publicSwaggerDoc as any);
});

// The worker's proxy-key verification on Experiential's Postgres (manual
// access key; lib/proxyKeys/verifyRoute.ts).
unAuthenticatedRouter.post("/v1/internal/proxy-keys/verify", (req, res) => {
  void verifyProxyKeyRoute(req, res);
});

// Experiential's receiving jawn applies an ours_reads org's dashboard
// ClickHouse writes here too (lib/experiential/canaryMirror.ts); 403 unless
// the canary secret is configured and presented.
unAuthenticatedRouter.post("/v1/internal/canary/clickhouse-op", (req, res) => {
  void canaryMirrorRoute(req, res);
});

v1APIRouter.use(
  "/v1/public/stats",
  unauthorizedCacheMiddleware("stats", 4 * 60 * 60 * 1000)
);

v1APIRouter.use(authMiddleware);

// Create and use the rate limiter
if (IS_RATE_LIMIT_ENABLED) {
  v1APIRouter.use(limiter);
}

v1APIRouter.use(bodyParser.json({ limit: "50mb" }));
v1APIRouter.use(
  bodyParser.urlencoded({
    limit: "50mb",
    extended: true,
    parameterLimit: 50000,
  })
);

registerPublicTSOARoutes(v1APIRouter);
registerPrivateTSOARoutes(v1APIRouter);

app.use(unAuthenticatedRouter);
app.use(v1APIRouter);

// Helper to detect safe-to-expose ClickHouse/database errors
function getSafeErrorMessage(err: Error): string | null {
  const msg = err.message.toLowerCase();
  if (msg.includes("max_execution_time") || msg.includes("timeout")) {
    return "Query timeout. Try a shorter time range or simpler filters.";
  }
  if (msg.includes("max_memory_usage")) {
    return "Query exceeded memory limit. Try a shorter time range.";
  }
  if (msg.includes("max_result_rows") || msg.includes("max_rows_to_read")) {
    return "Query returned too many rows. Add more filters.";
  }
  return null;
}

function errorHandler(
  err: unknown,
  req: express.Request,
  res: express.Response,
  next: NextFunction
): express.Response | void {
  if (err instanceof ValidateError) {
    console.warn(`Caught Validation Error for ${req.path}:`, err.fields);
    return res.status(422).json({
      message: "Validation Failed",
      details: err.fields,
    });
  }
  if (err instanceof Error) {
    const safeMessage = getSafeErrorMessage(err);
    return res.status(500).json({
      message: safeMessage || "Internal Server Error",
      details:
        safeMessage ||
        (ENVIRONMENT === "production" ? "Internal Server Error" : err.message),
      stack: ENVIRONMENT === "production" ? undefined : err.stack,
    });
  }

  next();
}

app.use(errorHandler);

function setRouteTimeout(
  req: express.Request,
  res: express.Response,
  next: NextFunction
) {
  const timeout = setTimeout(() => {
    if (!res.headersSent) {
      res.status(408).send("Request timed out");
    }
  }, 10000); // 10 seconds

  res.on("finish", () => clearTimeout(timeout));
  next();
}

app.use(setRouteTimeout);

const port = parseInt(process.env.PORT ?? "8585");
const server = app.listen(port, "0.0.0.0", () => {
  console.log(`Server is running on http://localhost:${port}`);
});
// The per-org canary map (lib/experiential/orgCutovers.ts); a no-op where unconfigured.
orgCutovers();
if (experientialLogsPossible(logSinkMode())) {
  // Logs the ingest could not take are parked in Postgres and retried here
  // (LOG_SINK not sqs, or an org on the canary map may send to the ingest).
  startExperientialOutboxDrain();
}

// Helicone's log consumer side effects (webhooks, PostHog, Segment, evaluators,
// ...) for logs Experiential stored: lib/experiential/experientialConsumer.ts.
const consumerQueueUrl = experientialConsumerQueueUrl();
if (consumerQueueUrl !== undefined && !isExperientialClickhouse()) {
  throw new Error(
    "EXPERIENTIAL_CONSUMER_QUEUE_URL needs CLICKHOUSE_BACKEND=experiential"
  );
}
const experientialConsumer =
  consumerQueueUrl === undefined
    ? undefined
    : startExperientialConsumer(consumerQueueUrl);

server.on("upgrade", async (req, socket, head) => {
  const { data: requestWrapper, error: requestWrapperErr } =
    await RequestWrapper.create(toExpressRequest(req));

  if (requestWrapperErr || !requestWrapper) {
    throw new Error("Error creating request wrapper");
  }
  if (req.url?.startsWith("/ws/v1/router/control-plane")) {
    return webSocketControlPlaneServer(requestWrapper, socket, head);
  } else {
    socket.destroy();
  }
});

// ... existing code ...
server.on("error", console.error);

server.setTimeout(1000 * 60 * 10); // 10 minutes

// Keep idle sockets open longer than the ALB idle timeout (60s in US and EU).
// With Node's 5s default, the ALB can reuse a socket Node already closed and
// return a 502 to the client. headersTimeout must stay above keepAliveTimeout.
server.keepAliveTimeout = 65 * 1000;
server.headersTimeout = 66 * 1000;

// This shuts down the server and all delayed operations with delay only locally, on AWS it will be killed by the OS with no delay
// Please wait few minutes before terminating the original task on AWS
/**
 * Seconds a stopping replica keeps serving after it turned not-ready, so the
 * endpoints that still route to it (Kubernetes removes a pod asynchronously)
 * drain instead of meeting a refused connection. 0 (the default) stops at once,
 * as before. On Experiential's cluster, set above the readiness probe's period
 * times its failure threshold, and keep the pod's termination grace above it
 * plus 30 s.
 */
function shutdownDrainSeconds(): number {
  const value = Number(process.env.JAWN_SHUTDOWN_DRAIN_SECONDS ?? "0");
  if (!Number.isFinite(value) || value < 0 || value > 300) {
    throw new Error("JAWN_SHUTDOWN_DRAIN_SECONDS must be between 0 and 300");
  }
  return value;
}

const SHUTDOWN_DRAIN_SECONDS = shutdownDrainSeconds();

/**
 * Seconds a stopping log consumer has to finish the messages it holds, side
 * effects included: Experiential's consumer (lib/experiential/experientialConsumer.ts)
 * and Helicone's SQS consumer threads (lib/clients/sqsConsumers/sqsConsumers.ts)
 * alike. A message whose side effects could not finish in time does not start
 * them and is handed back. 25 (the default) as before; set it above
 * EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS to let a started batch finish, and
 * keep the pod's termination grace above JAWN_SHUTDOWN_DRAIN_SECONDS plus it
 * plus 30 s (the HTTP server's close). A batch still in hand when the process
 * ends is not deleted: it comes back after the queue's visibility timeout.
 */
function consumerDrainSeconds(): number {
  const value = Number(process.env.EXPERIENTIAL_CONSUMER_DRAIN_SECONDS ?? "25");
  if (!Number.isInteger(value) || value < 1 || value > 900) {
    throw new Error(
      "EXPERIENTIAL_CONSUMER_DRAIN_SECONDS must be an integer from 1 to 900"
    );
  }
  return value;
}

const CONSUMER_DRAIN_SECONDS = consumerDrainSeconds();

async function gracefulShutdown(signal: string) {
  if (draining) {
    return;
  }
  draining = true;
  console.log(
    `Received ${signal}. Not ready; serving for ${SHUTDOWN_DRAIN_SECONDS}s before shutting down...`
  );
  if (SHUTDOWN_DRAIN_SECONDS > 0) {
    await new Promise((resolve) =>
      setTimeout(resolve, SHUTDOWN_DRAIN_SECONDS * 1000)
    );
  }
  // Idle keep-alive sockets would hold close() open: ask clients to reconnect.
  server.closeIdleConnections?.();
  // The consumer takes nothing new and finishes the messages it holds, side
  // effects included, for at most EXPERIENTIAL_CONSUMER_DRAIN_SECONDS (an
  // unfinished one is redelivered).
  if (experientialConsumer || sqsConsumers) {
    const drainMs = CONSUMER_DRAIN_SECONDS * 1000;
    const deadline = Date.now() + drainMs;
    await Promise.race([
      Promise.all([
        experientialConsumer?.stop(deadline),
        sqsConsumers?.stop(deadline),
      ]),
      new Promise((resolve) => setTimeout(resolve, drainMs)),
    ]);
  }

  server.close(async () => {
    console.log("HTTP server closed.");

    await DelayedOperationService.getInstance().executeShutdown();

    console.log("Graceful shutdown completed.");
    process.exit(0);
  });

  // If server hasn't closed in 30 seconds, force shutdown
  setTimeout(() => {
    console.error(
      "Could not close connections in time, forcefully shutting down"
    );
    process.exit(1);
  }, 30000);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
