import { createClient } from "@supabase/supabase-js";
import { Database } from "../../../supabase/database.types";
import {
  CREDIT_LINE_PAUSED,
  CREDIT_LINE_PAUSED_MESSAGE,
  OrgCreditLine,
  hasCreditLine,
} from "../../lib/experiential/creditLinePause";
import crypto, { timingSafeEqual } from "crypto";
import { OpenAPIRouterType } from "@cloudflare/itty-router-openapi";
import { Route } from "itty-router";
import { RequestWrapper } from "../../lib/RequestWrapper";
import { StripeManager } from "../../lib/managers/StripeManager";
import { InternalResponse } from "../../api/lib/internalResponse";
import { createAPIClient } from "../../api/lib/apiClient";
import { Wallet } from "../../lib/durable-objects/Wallet";
import { forwarderEnv } from "../../lib/experiential/walletForwarder";
import {
  HOME_EXPERIENTIAL,
  WALLET_HOME_KEY,
  walletCaller,
} from "../../lib/experiential/walletLedger";

/**
 * Validates admin authentication using the manual access key.
 * Returns a Response error if authentication fails, null if successful.
 */
function validateAdminAuth(
  requestWrapper: RequestWrapper,
  env: Env
): Response | null {
  const authHeader = requestWrapper.headers.get("Authorization");
  if (!authHeader) {
    return InternalResponse.unauthorized();
  }

  const providedToken = authHeader.replace("Bearer ", "");
  const expectedToken = env.HELICONE_MANUAL_ACCESS_KEY;

  if (!expectedToken) {
    console.error("HELICONE_MANUAL_ACCESS_KEY not configured");
    return InternalResponse.newError("Server configuration error", 500);
  }

  const providedBuffer = Buffer.from(providedToken);
  const expectedBuffer = Buffer.from(expectedToken);

  // Check length first to avoid timingSafeEqual error
  if (providedBuffer.length !== expectedBuffer.length) {
    return InternalResponse.unauthorized();
  }

  if (!timingSafeEqual(providedBuffer, expectedBuffer)) {
    return InternalResponse.unauthorized();
  }

  return null; // Authentication successful
}

// The credit-line pause (owner decision): a 409 with a stable code the bulk
// tooling reads.
function creditLinePausedResponse(): Response {
  return new Response(
    JSON.stringify({
      error: CREDIT_LINE_PAUSED_MESSAGE,
      code: CREDIT_LINE_PAUSED,
    }),
    { status: 409, headers: { "content-type": "application/json" } }
  );
}

// The organization's credit line from Helicone's Postgres, the row the AI
// gateway admits against. Null when it cannot be read (never handed off then).
// After the handoff: book the opening on Experiential (forward until the
// queue is empty), copy the wallet's disallow list, then point the worker's
// home key at Experiential. Returns null when done, else what is missing (the
// caller repeats the handoff call, every step is idempotent).
async function completeMove(
  env: Env,
  walletStub: DurableObjectStub<Wallet>,
  orgId: string
): Promise<string | null> {
  for (let i = 0; i < 5; i++) {
    if (await walletStub.forwardMovements(orgId)) {
      break;
    }
  }
  const state = await walletStub.getMigrationState();
  if (state.forwardedMovements === 0) {
    return `the opening is not booked yet: ${state.lastForwardError ?? "pending"}`;
  }
  const call = walletCaller(forwarderEnv(env));
  for (const entry of await walletStub.getDisallowListWithRequests()) {
    const answer = await call(orgId, {
      op: "disallow_add",
      provider: entry.provider,
      model: entry.model,
      helicone_request_id: entry.helicone_request_id,
    });
    if (answer.status !== "ok") {
      return `the disallow list was not copied (${answer.status})`;
    }
  }
  await env.WALLET_KV.put(WALLET_HOME_KEY(orgId), HOME_EXPERIENTIAL);
  return null;
}

export async function readOrgCreditLine(
  env: Env,
  orgId: string
): Promise<OrgCreditLine | null> {
  try {
    const supabase = createClient<Database>(
      env.SUPABASE_URL,
      env.SUPABASE_SERVICE_ROLE_KEY
    );
    const { data, error } = await supabase
      .from("organization")
      .select("allow_negative_balance, credit_limit")
      .eq("id", orgId)
      .single();
    if (error || !data) {
      return null;
    }
    return {
      allowNegativeBalance: data.allow_negative_balance,
      creditLimit: data.credit_limit,
    };
  } catch {
    return null;
  }
}

export function getWalletRouter(
  router: OpenAPIRouterType<
    Route,
    [requestWrapper: RequestWrapper, env: Env, ctx: ExecutionContext]
  >
) {
  // Get the current wallet state, useful for debugging.
  router.get(
    "/wallet/state",
    async (
      _,
      requestWrapper: RequestWrapper,
      env: Env,
      _ctx: ExecutionContext
    ) => {
      const client = await createAPIClient(env, _ctx, requestWrapper);
      const authParams = await client.db.getAuthParams();
      if (authParams.error !== null) {
        return client.response.unauthorized();
      }

      const orgId = authParams.data.organizationId;
      const walletId = env.WALLET.idFromName(orgId);
      const walletStub = env.WALLET.get(walletId);

      try {
        const state = await walletStub.getWalletState(orgId);
        return client.response.successJSON(state);
      } catch (e) {
        return client.response.newError(
          e instanceof Error ? e.message : "Failed to fetch credits",
          500
        );
      }
    }
  );

  // get total credits purchased
  router.get(
    "/wallet/credits/total",
    async (
      { query: { orgId } },
      requestWrapper: RequestWrapper,
      env: Env,
      _ctx: ExecutionContext
    ) => {
      if (!orgId || Array.isArray(orgId)) {
        return InternalResponse.newError(
          "orgId is required and must be a string",
          400
        );
      }

      const authError = validateAdminAuth(requestWrapper, env);
      if (authError) return authError;

      const walletId = env.WALLET.idFromName(orgId);
      const walletStub = env.WALLET.get(walletId);

      try {
        const creditsPurchases = await walletStub.getTotalCreditsPurchased();
        return InternalResponse.successJSON(creditsPurchases);
      } catch (e) {
        return InternalResponse.newError(
          e instanceof Error
            ? e.message
            : "Failed to fetch total credits purchased",
          500
        );
      }
    }
  );

  // Admin endpoint to get wallet state for any org
  router.get(
    "/admin/wallet/:orgId/state",
    async (
      { params: { orgId } },
      requestWrapper: RequestWrapper,
      env: Env,
      _ctx: ExecutionContext
    ) => {
      const authError = validateAdminAuth(requestWrapper, env);
      if (authError) return authError;

      const walletId = env.WALLET.idFromName(orgId);
      const walletStub = env.WALLET.get(walletId);

      try {
        const state = await walletStub.getWalletState(orgId);
        return InternalResponse.successJSON(state);
      } catch (e) {
        return InternalResponse.newError(
          e instanceof Error ? e.message : "Failed to fetch wallet state",
          500
        );
      }
    }
  );

  // Admin endpoint to get table data from wallet for any org
  router.get(
    "/admin/wallet/:orgId/tables/:tableName",
    async (
      { params: { orgId, tableName }, query: { page, pageSize } },
      requestWrapper: RequestWrapper,
      env: Env,
      _ctx: ExecutionContext
    ) => {
      const authError = validateAdminAuth(requestWrapper, env);
      if (authError) return authError;

      // Validate table name to prevent injection
      const allowedTables = [
        "credit_purchases",
        "aggregated_debits",
        "escrows",
        "disallow_list",
        "processed_webhook_events",
      ];

      if (!allowedTables.includes(tableName)) {
        return InternalResponse.newError(
          `Invalid table name: ${tableName}`,
          400
        );
      }

      const walletId = env.WALLET.idFromName(orgId);
      const walletStub = env.WALLET.get(walletId);

      try {
        // Parse pagination parameters
        const pageNum = Math.max(0, page ? parseInt(page as string) : 0);
        const pageSizeNum = Math.min(
          Math.max(1, pageSize ? parseInt(pageSize as string) : 50),
          1000
        );

        // Get table data from the wallet durable object
        const tableDataResult: any = await walletStub.getTableData(
          tableName,
          pageNum,
          pageSizeNum
        );

        const data: any[] = Array.isArray(tableDataResult.data)
          ? tableDataResult.data
          : [];
        const total: number =
          typeof tableDataResult.total === "number" ? tableDataResult.total : 0;

        return InternalResponse.successJSON({
          tableName,
          orgId,
          page: pageNum,
          pageSize: pageSizeNum,
          data,
          total,
        });
      } catch (e) {
        console.error(`Error fetching table ${tableName} for org ${orgId}:`, e);
        return InternalResponse.newError(
          e instanceof Error ? e.message : `Failed to fetch table ${tableName}`,
          500
        );
      }
    }
  );

  // Admin endpoint to modify wallet balance for any org
  router.post(
    "/admin/wallet/:orgId/modify-balance",
    async (
      { params: { orgId } },
      requestWrapper: RequestWrapper,
      env: Env,
      _ctx: ExecutionContext
    ) => {
      const authError = validateAdminAuth(requestWrapper, env);
      if (authError) return authError;

      // Parse request body
      const data = await requestWrapper.unsafeGetJson<{
        amount: number;
        type: "credit" | "debit";
        reason: string;
        referenceId: string;
        adminUserId: string;
      }>();

      if (!data) {
        return InternalResponse.newError("Invalid request body", 400);
      }

      // Validate inputs
      if (!data.amount || data.amount <= 0) {
        return InternalResponse.newError(
          "Amount must be a positive number",
          400
        );
      }

      if (!data.type || (data.type !== "credit" && data.type !== "debit")) {
        return InternalResponse.newError(
          "Type must be 'credit' or 'debit'",
          400
        );
      }

      if (!data.reason || data.reason.trim().length === 0) {
        return InternalResponse.newError("Reason is required", 400);
      }

      if (!data.referenceId) {
        return InternalResponse.newError("Reference ID is required", 400);
      }

      const walletId = env.WALLET.idFromName(orgId);
      const walletStub = env.WALLET.get(walletId);

      try {
        // Modify the wallet balance
        if (data.type === "credit") {
          // Add credits
          await walletStub.addCredits(data.amount, data.referenceId);
        } else {
          // Deduct credits (similar to refund)
          const deductResult = await walletStub.deductCredits(
            data.amount,
            data.referenceId,
            orgId
          );

          if (deductResult.error) {
            return InternalResponse.newError(deductResult.error, 400);
          }
        }

        // Get updated wallet state
        const walletState = await walletStub.getWalletState(orgId);

        // Log the modification for audit trail
        console.log(
          `Admin wallet modification: orgId=${orgId}, type=${data.type}, amount=${data.amount}, reason=${data.reason}, adminUserId=${data.adminUserId}`
        );

        return InternalResponse.successJSON(walletState);
      } catch (e) {
        console.error(`Error modifying wallet balance for org ${orgId}:`, e);
        return InternalResponse.newError(
          e instanceof Error ? e.message : "Failed to modify wallet balance",
          500
        );
      }
    }
  );

  // The handoff to Experiential, with no interruption: from now on the wallet
  // keeps serving and forwards every money movement (the balance first) to
  // Experiential's credit ledger. Idempotent. A wallet below zero (a credit
  // line) hands off only with carryDebt, an owner decision per org.
  // Read-only: whether this wallet may be handed off (the bulk tooling and
  // the verify tool list paused credit-line wallets from this).
  router.get(
    "/admin/wallet/:orgId/migration/eligibility",
    async (
      { params: { orgId } },
      requestWrapper: RequestWrapper,
      env: Env,
      _ctx: ExecutionContext
    ) => {
      const authError = validateAdminAuth(requestWrapper, env);
      if (authError) return authError;
      const creditLine = await readOrgCreditLine(env, orgId);
      if (creditLine === null) {
        return InternalResponse.newError(
          "Could not read the organization's credit line",
          503
        );
      }
      const paused = hasCreditLine(creditLine);
      return InternalResponse.successJSON({
        eligible: !paused,
        code: paused ? CREDIT_LINE_PAUSED : null,
        allowNegativeBalance: creditLine.allowNegativeBalance,
        creditLimit: creditLine.creditLimit,
      });
    }
  );

  router.post(
    "/admin/wallet/:orgId/migration/handoff",
    async (
      { params: { orgId } },
      requestWrapper: RequestWrapper,
      env: Env,
      _ctx: ExecutionContext
    ) => {
      const authError = validateAdminAuth(requestWrapper, env);
      if (authError) return authError;
      const data = await requestWrapper.unsafeGetJson<{ carryDebt?: boolean }>();
      const carryDebt = data?.carryDebt === true;
      const creditLine = await readOrgCreditLine(env, orgId);
      if (creditLine === null) {
        return InternalResponse.newError(
          "Could not read the organization's credit line; nothing was handed off",
          503
        );
      }
      if (hasCreditLine(creditLine)) {
        return creditLinePausedResponse();
      }
      const walletStub = env.WALLET.get(env.WALLET.idFromName(orgId));
      try {
        // The below-zero rule is decided inside the wallet's own transaction
        // (and the credit-line pause again, so no caller can skip it).
        const result = await walletStub.handoffToExperiential(
          orgId,
          carryDebt,
          creditLine
        );
        if (result.error !== null) {
          if (result.error.startsWith(CREDIT_LINE_PAUSED)) {
            return creditLinePausedResponse();
          }
          return InternalResponse.newError(result.error, 409);
        }
        // The opening must be booked before new requests go to Experiential;
        // then the disallow list follows and the worker's home key flips.
        const moved = await completeMove(env, walletStub, orgId);
        if (moved !== null) {
          return InternalResponse.newError(
            `Handed off; finish the move by repeating this call (${moved})`,
            409
          );
        }
        console.log(`Wallet moved to Experiential: orgId=${orgId}`);
        return InternalResponse.successJSON(await walletStub.getMigrationState());
      } catch (e) {
        return InternalResponse.newError(
          e instanceof Error ? e.message : "Failed to hand off wallet",
          500
        );
      }
    }
  );

  // Undo a handoff: once every movement is booked, Experiential books its
  // balance for the org back to zero and this wallet takes exactly that back
  // (plus whatever happened here meanwhile). Retry on a 409.
  router.post(
    "/admin/wallet/:orgId/migration/undo-handoff",
    async (
      { params: { orgId } },
      requestWrapper: RequestWrapper,
      env: Env,
      _ctx: ExecutionContext
    ) => {
      const authError = validateAdminAuth(requestWrapper, env);
      if (authError) return authError;
      const walletStub = env.WALLET.get(env.WALLET.idFromName(orgId));
      try {
        const result = await walletStub.undoHandoff(orgId);
        if (result.error !== null) {
          return InternalResponse.newError(result.error, 409);
        }
        // The wallet admits again (with what Experiential handed back so far):
        // send this org's requests to it. Experiential's open leases drain there.
        await env.WALLET_KV.put(WALLET_HOME_KEY(orgId), "helicone");
        console.log(
          `Wallet undo ${result.data.returning ? "in progress (Experiential's leases drain)" : "finished"}: orgId=${orgId}`
        );
        return InternalResponse.successJSON(result.data);
      } catch (e) {
        return InternalResponse.newError(
          e instanceof Error ? e.message : "Failed to undo the handoff",
          500
        );
      }
    }
  );

  // Admin endpoint to remove entry from disallow list
  router.delete(
    "/admin/wallet/:orgId/disallow-list",
    async (
      { params: { orgId } },
      requestWrapper: RequestWrapper,
      env: Env,
      _ctx: ExecutionContext
    ) => {
      const authError = validateAdminAuth(requestWrapper, env);
      if (authError) return authError;

      // Parse request body
      const data = await requestWrapper.unsafeGetJson<{
        provider: string;
        model: string;
      }>();

      if (!data || !data.provider || !data.model) {
        return InternalResponse.newError(
          "Provider and model are required",
          400
        );
      }

      const walletId = env.WALLET.idFromName(orgId);
      const walletStub = env.WALLET.get(walletId);

      try {
        await walletStub.removeFromDisallowList(data.provider, data.model);

        // Get updated wallet state to return
        const walletState = await walletStub.getWalletState(orgId);

        console.log(
          `Removed from disallow list: orgId=${orgId}, provider=${data.provider}, model=${data.model}`
        );

        return InternalResponse.successJSON(walletState);
      } catch (e) {
        console.error(`Error removing from disallow list for org ${orgId}:`, e);
        return InternalResponse.newError(
          e instanceof Error
            ? e.message
            : "Failed to remove from disallow list",
          500
        );
      }
    }
  );

  // Stripe Webhook Handler
  router.post(
    "/stripe/webhook",
    async (
      _,
      requestWrapper: RequestWrapper,
      env: Env,
      _ctx: ExecutionContext
    ) => {
      if (!env.STRIPE_WEBHOOK_SECRET) {
        console.error("STRIPE_WEBHOOK_SECRET not configured");
        return new Response("Webhook endpoint not configured", { status: 500 });
      }

      const signature = requestWrapper.headers.get("stripe-signature");
      if (!signature) {
        return new Response("Missing stripe-signature header", { status: 400 });
      }

      const body = await requestWrapper.requestBodyBuffer.unsafeGetRawText();
      if (!body) {
        return new Response("Missing request body", { status: 400 });
      }

      const webhookManager = new StripeManager(
        env.STRIPE_WEBHOOK_SECRET,
        env.STRIPE_SECRET_KEY,
        env.WALLET,
        env
      );

      const { data, error: verifyError } =
        await webhookManager.verifyAndConstructEvent(body, signature);

      if (verifyError || !data) {
        console.error("Webhook verification failed:", verifyError);
        return new Response(verifyError || "Invalid webhook", { status: 400 });
      }

      const { error: handleError } = await webhookManager.handleEvent(data);

      if (handleError) {
        console.error("Error handling webhook event:", handleError);

        // Check if error is related to insufficient balance (refund exceeds effective balance)
        if (handleError.includes("Refund amount exceeds effective balance")) {
          return new Response(handleError, { status: 400 });
        }

        return new Response("", { status: 500 });
      }

      return new Response("", { status: 200 });
    }
  );
}
