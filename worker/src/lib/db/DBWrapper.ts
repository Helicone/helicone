import { SupabaseClient, createClient } from "@supabase/supabase-js";
import { stateEnvForOrg } from "../experiential/orgCutover";
import { hash } from "../..";
import { Database } from "../../../supabase/database.types";
import { getProviderKeyFromProxyCache } from "../RequestWrapper";
import { AuthParams } from "../dbLogger/DBLoggable";
import {
  SecureCacheEnv,
  getAndStoreInCache,
  getFromCache,
  storeInCache,
} from "../util/cache/secureCache";
import {
  AUTH_CACHE_TTL_SECONDS,
  CACHE_KEY_PREFIXES,
} from "../util/cache/cacheKeys";
import { Result, err, ok } from "../util/results";
import {
  LOGGING_AUTH_PREFIX,
  LOGGING_AUTH_TTL_SECONDS,
  withLoggingFallback,
} from "./loggingAuth";
import { stateEnv } from "../experiential/stateClient";
import { RateLimiter } from "../clients/RequestRateLimiter";

export interface InternalAuthParams {
  organizationId: string;
  userId?: string;
  heliconeApiKeyId?: number;
}

export type RateLimitPolicy = {
  name: string;
  id: string;
  quota: number;
  unit: "request" | "cents";
  windowSeconds: number;
  segment: string | undefined;
};

const RATE_LIMIT_CACHE_TTL = AUTH_CACHE_TTL_SECONDS;

async function getHeliconeApiKeyRow(
  dbClient: SupabaseClient<Database>,
  heliconeApi: string
): Promise<Result<InternalAuthParams, string>> {
  const { data, error } = await dbClient
    .from("helicone_api_keys")
    .select("*")
    .eq("api_key_hash", await hash(heliconeApi))
    .eq("soft_delete", false)
    .single();

  if (error !== null) {
    return { data: null, error: error.message };
  }
  return {
    data: {
      organizationId: data?.organization_id,
      userId: data?.user_id,
      heliconeApiKeyId: data?.id,
    },
    error: null,
  };
}
async function getHeliconeProxyKeyRow(
  dbClient: SupabaseClient<Database>,
  { token }: BearerAuthProxy,
  env: Env
): Promise<Result<InternalAuthParams, string>> {
  const { data, error } = await getProviderKeyFromProxyCache(
    token,
    env,
    dbClient
  );

  if (error || !data) {
    return err(error);
  }

  return ok({
    organizationId: data.organizationId,
    userId: undefined,
    heliconeApiKeyId: undefined,
  });
}

async function getHeliconeJwtAuthParams(
  dbClient: SupabaseClient<Database>,
  orgId: string,
  heliconeJwt: string
): Promise<Result<InternalAuthParams, string>> {
  const user = await dbClient.auth.getUser(heliconeJwt);
  if (user.error) {
    console.error("Error fetching user:", user.error.message);
    return { error: user.error.message, data: null };
  }

  const orgOwner = await dbClient
    .from("organization")
    .select("*")
    .eq("id", orgId)
    .eq("owner", user.data.user.id);

  if (orgOwner.error) {
    console.error("Error fetching user:", orgOwner.error?.message);
    return { error: orgOwner.error?.message, data: null };
  }

  if (orgOwner.data.length > 0) {
    return {
      data: {
        organizationId: orgOwner.data[0].id,
        userId: user.data.user.id,
        heliconeApiKeyId: undefined,
      },
      error: null,
    };
  } else {
    const orgMember = await dbClient
      .from("organization_member")
      .select("*")
      .eq("member", user.data.user.id)
      .eq("organization", orgId)
      .single();

    if (orgMember.error) {
      console.error("Error fetching user:", orgMember.error.message);
      return { error: orgMember.error.message, data: null };
    }

    if (orgMember.data) {
      return {
        data: {
          organizationId: orgMember.data.organization,
          userId: user.data.user.id,
          heliconeApiKeyId: undefined,
        },
        error: null,
      };
    }

    return { data: null, error: "Invalid authentication." };
  }
}

export type JwtAuth = {
  _type: "jwt";
  token: string;
  orgId?: string;
};

export type BearerAuth = {
  _type: "bearer";
  token: string;
};

export type BearerAuthProxy = {
  _type: "bearerProxy";
  token: string;
};

export type HeliconeAuth = JwtAuth | BearerAuthProxy | BearerAuth;

export class DBWrapper {
  private supabaseClient: SupabaseClient<Database>;
  private secureCacheEnv: SecureCacheEnv;
  private atomicRateLimiter: Env["RATE_LIMITER"];
  private rateLimiter?: RateLimiter;
  private authParams?: AuthParams;
  private tier?: string;

  constructor(
    private env: Env,
    private auth: HeliconeAuth
  ) {
    this.supabaseClient = createClient(
      env.SUPABASE_URL,
      env.SUPABASE_SERVICE_ROLE_KEY
    );
    this.secureCacheEnv = {
      REQUEST_CACHE_KEY: env.REQUEST_CACHE_KEY,
      SECURE_CACHE: env.SECURE_CACHE,
      REQUEST_CACHE_KEY_2: env.REQUEST_CACHE_KEY_2,
    };
    this.atomicRateLimiter = env.RATE_LIMITER;
  }

  getClient(): SupabaseClient<Database> {
    return this.supabaseClient;
  }
  async getRateLimiter(): Promise<Result<RateLimiter, string>> {
    if (this.rateLimiter !== undefined) {
      return ok(this.rateLimiter);
    }
    const authParams = await this.getAuthParams();
    if (authParams.error !== null) {
      return err(authParams.error);
    }
    // The tier limit's home, raised per organization by its canary stage.
    this.rateLimiter = new RateLimiter(
      this.atomicRateLimiter,
      authParams.data,
      await stateEnvForOrg(
        this.env,
        stateEnv(this.env),
        authParams.data.organizationId
      )
    );

    return ok(this.rateLimiter);
  }

  private async _getAuthParamsInternal(): Promise<
    Result<InternalAuthParams, string>
  > {
    switch (this.auth._type) {
      case "jwt":
        if (!this.auth.orgId) {
          return err(
            "Helicone organization id is required for JWT authentication."
          );
        }
        return getHeliconeJwtAuthParams(
          this.supabaseClient,
          this.auth.orgId,
          this.auth.token
        );

      case "bearerProxy":
        return getHeliconeProxyKeyRow(this.supabaseClient, this.auth, this.env);
      case "bearer":
        return getHeliconeApiKeyRow(this.supabaseClient, this.auth.token);
    }
    throw new Error("Invalid authentication."); // this is unreachable
  }

  private async _getAuthParams(): Promise<Result<AuthParams, string>> {
    const internalAuthParams = await this._getAuthParamsInternal();
    if (internalAuthParams.error !== null) {
      return err(internalAuthParams.error);
    }

    // Soft-deleted organizations must not authenticate.
    const org = await this.supabaseClient
      .from("organization")
      .select("*")
      .eq("id", internalAuthParams.data.organizationId)
      .eq("soft_delete", false)
      .single();

    if (org.error !== null) {
      return err(org.error.message);
    }

    return ok({
      organizationId: internalAuthParams.data.organizationId,
      userId: internalAuthParams.data.userId,
      heliconeApiKeyId: internalAuthParams.data.heliconeApiKeyId,
      tier: org.data.tier ?? "free",
      accessDict: {
        cache: true,
      },
      metaData: {
        allowNegativeBalance: org.data.allow_negative_balance,
        creditLimit: org.data.credit_limit,
      },
    });
  }

  async getAuthParams(): Promise<Result<AuthParams, string>> {
    if (this.env.ENVIRONMENT === "development") {
      return this._getAuthParams();
    }

    if (this.authParams !== undefined) {
      return ok(this.authParams);
    }
    const cacheKey = (await hash(JSON.stringify(this.auth))).substring(0, 32);
    const authParams = await getAndStoreInCache(
      `${CACHE_KEY_PREFIXES.authParams}${cacheKey}`,
      this.env,
      async () => await this._getAuthParams(),
      AUTH_CACHE_TTL_SECONDS
    );
    if (!authParams || authParams.error || !authParams.data) {
      return err(authParams?.error || "Invalid authentication.");
    }

    this.authParams = authParams.data;
    return authParams;
  }

  /**
   * The key's org for LOGGING a request that was already served, never for
   * authorization: the live lookup, else the last org this key logged under
   * (kept a week, rewritten at most hourly). When Helicone's Postgres or
   * PostgREST cannot answer, the live lookup fails and the log used to be
   * dropped while the request itself was served (verify 3 rerun, 2026-12-09:
   * 832 of 1,440 logs lost over the 2 minutes PostgREST took to reconnect).
   */
  async getAuthParamsForLogging(): Promise<Result<AuthParams, string>> {
    const fresh = await this.getAuthParams();
    const key = `${LOGGING_AUTH_PREFIX}${(
      await hash(JSON.stringify(this.auth))
    ).substring(0, 32)}`;
    return await withLoggingFallback(fresh, {
      read: () =>
        getFromCache({ key, env: this.secureCacheEnv, useMemoryCache: false }),
      write: (value) =>
        storeInCache(key, value, this.secureCacheEnv, LOGGING_AUTH_TTL_SECONDS, false),
    });
  }

  async getAllRateLimitPolicies(): Promise<Result<RateLimitPolicy[], string>> {
    const authParams = await this.getAuthParams();
    if (authParams.error !== null) {
      return err(authParams.error);
    }

    return await getAndStoreInCache<RateLimitPolicy[], string>(
      `${CACHE_KEY_PREFIXES.rateLimitPolicies}${authParams.data.organizationId}`,
      this.secureCacheEnv,
      async () => {
        const { data, error } = await this.supabaseClient
          .from("org_rate_limits")
          .select("*")
          .eq("organization_id", authParams.data.organizationId)
          .is("deleted_at", null);

        if (error !== null) {
          return err(error.message);
        }

        if (!data) {
          return ok([]);
        }

        const mappedData: RateLimitPolicy[] = data.map((dbPolicy) => ({
          id: dbPolicy.id,
          organization_id: dbPolicy.organization_id,
          quota: dbPolicy.quota,
          windowSeconds: dbPolicy.window_seconds,
          unit: dbPolicy.unit as "request" | "cents",
          segment: dbPolicy.segment ?? undefined,
          name: dbPolicy.name,
        }));

        return ok(mappedData);
      },
      RATE_LIMIT_CACHE_TTL
    );
  }

  async getOrganization(): Promise<
    Result<
      {
        tier: string;
        id: string;
        percentLog: number;
        freeLimitExceeded: string | null; // YYYY-MM format or null
      },
      string
    >
  > {
    const authParams = await this.getAuthParams();
    if (authParams.error !== null) {
      return err(authParams.error);
    }
    return await getAndStoreInCache<
      {
        tier: string;
        id: string;
        percentLog: number;
        freeLimitExceeded: string | null;
      },
      string
    >(
      `${CACHE_KEY_PREFIXES.organization}${authParams.data.organizationId}`,
      this.secureCacheEnv,
      async () => {
        const { data, error } = await this.supabaseClient
          .from("organization")
          .select("*")
          .eq("id", authParams.data.organizationId)
          .single();

        if (error !== null) {
          return err(error.message);
        }
        return ok({
          tier: data?.tier ?? "free",
          id: data?.id ?? "",
          percentLog: data?.percent_to_log ?? 100_000,
          freeLimitExceeded:
            (data as { free_limit_exceeded?: string | null })?.free_limit_exceeded ??
            null,
        });
      },
      AUTH_CACHE_TTL_SECONDS // short so freeLimitExceeded / tier changes apply quickly
    );
  }

  async getTier(): Promise<Result<string, string>> {
    const org = await this.getOrganization();
    if (org.error !== null) {
      return err(org.error);
    }

    return ok(org.data.tier);
  }

  async isAuthorized(): Promise<boolean> {
    try {
      const params = await this.getAuthParams();
      if (params.error !== null || params.data.organizationId === undefined) {
        return false;
      }
    } catch (e) {
      return false;
    }
    return true;
  }

  async orgId(): Promise<string> {
    return (await this.getAuthParams()).data?.organizationId ?? "";
  }

  async getJobById(
    jobId: string
  ): Promise<Result<Database["public"]["Tables"]["job"]["Row"], string>> {
    const { data, error } = await this.supabaseClient
      .from("job")
      .select("*")
      .match({
        id: jobId,
      })
      .eq("org_id", await this.orgId())
      .single();
    if (error) {
      return { data: null, error: error.message };
    }
    return { data: data, error: null };
  }

  async getNodeById(
    nodeId: string
  ): Promise<Result<Database["public"]["Tables"]["job_node"]["Row"], string>> {
    const { data, error } = await this.supabaseClient
      .from("job_node")
      .select("*")
      .match({
        id: nodeId,
      })
      .eq("org_id", await this.orgId())
      .single();
    if (error) {
      return { data: null, error: error.message };
    }
    return { data: data, error: null };
  }

  async insertAlert(
    alert: Database["public"]["Tables"]["alert"]["Insert"]
  ): Promise<Result<Database["public"]["Tables"]["alert"]["Row"], string>> {
    const { data, error } = await this.supabaseClient
      .from("alert")
      .insert(alert)
      .select("*")
      .single();

    if (error) {
      return { data: null, error: error.message };
    }
    return { data: data, error: null };
  }

  async deleteAlert(
    alertId: string,
    orgId: string
  ): Promise<Result<null, string>> {
    const { error } = await this.supabaseClient
      .from("alert")
      .update({ soft_delete: true })
      .eq("id", alertId)
      .eq("org_id", orgId);

    if (error) {
      return { error: error.message, data: null };
    }

    return { error: null, data: null };
  }
}
