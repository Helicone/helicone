// This request wrapper allows us to mock the request object in tests.
// It also allows us to add additional functionality to the request object
// without modifying the request object itself.
// This also allows us to not have to redefine other objects repetitively like URL.

import { HeliconeHeaders } from "../../../../../shared/proxy/heliconeHeaders";
import { HeliconeAuth } from "../../../../../shared/proxy/types/heliconeAuth";
import { Result, err, ok } from "../../packages/common/result";

import { Request } from "express";
import { usageLimitManager } from "../../managers/UsageLimitManager";

import { parseJSXObject } from "@helicone/prompts";
import { Headers } from "node-fetch";
import { Readable as ReadableStream } from "stream";
import { getAndStoreInCache } from "../cache/staticMemCache";
import { Database } from "../db/database.types";
import { hashAuth } from "../db/hash";
import { dbExecute } from "../shared/db/dbExecute";
import {
  checkOrgProviderKeyOwnership,
  needsResellerTypeCheck,
} from "../../../../../packages/common/providerKeys/orgProviderKeyOwnership";
import { nodeArgon2 } from "../../../../../packages/common/proxyKeys/nodeArgon2";
import { verifyProxyKey } from "../../../../../packages/common/proxyKeys/sodiumPwhash";
import { postgresBackend } from "../db/experientialPostgres";

export const HELICONE_RATE_LIMITED_API_KEY_REGEX = [
  /^sk-helicone-rl-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}$/,
  /^pk-helicone-rl-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}$/,
  /^pk-helicone-eu-rl-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}$/,
  /^sk-helicone-eu-rl-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}$/,
];

export const HELICONE_API_KEY_REGEX = [
  /^sk-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}$/,
  /^sk-helicone-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}$/,
  /^pk-helicone-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}$/,
  /^pk-helicone-eu-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}$/,
  /^sk-helicone-eu-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}-[a-z0-9]{7}$/,
  /^[sp]k(-helicone)?(-eu)?(-cp)?-\w{7}-\w{7}-\w{7}-\w{7}$/,
  ...HELICONE_RATE_LIMITED_API_KEY_REGEX,
];

export type RequestHandlerType =
  | "proxy_only"
  | "proxy_log"
  | "logging"
  | "feedback";

export type PromptSettings =
  | { promptId: string; promptMode: "production" | "testing" }
  | { promptId: undefined; promptMode: "testing" | "deactivated" };

export class RequestWrapper {
  private authorization: string | undefined;
  url: URL;
  heliconeHeaders: HeliconeHeaders<Headers>;
  providerAuth: string | undefined;
  headers: Headers;
  heliconeProxyKeyId: string | undefined;
  baseURLOverride: string | null;
  promptSettings: PromptSettings;

  private cachedText: string | null = null;
  private bodyKeyOverride: object | null = null;

  /*
  We allow the Authorization header to take both the provider key and the helicone auth key comma seprated.
  like this (Bearer sk-123, Beaer helicone-sk-123)
  */
  private mutatedAuthorizationHeaders(request: Request): Headers {
    const HELICONE_KEY_ID = "sk-helicone-";
    const authorization = request.headers["authorization"];

    // Convert IncomingHttpHeaders to an array of key-value pairs
    const headersArray = Object.entries(request.headers) as [string, string][];
    const headers = new Headers(headersArray);

    if (!authorization) {
      return headers;
    }

    if (
      !authorization.includes(",") ||
      !authorization.includes(HELICONE_KEY_ID)
    ) {
      return headers;
    }

    if (headers.has("helicone-auth")) {
      throw new Error(
        "Cannot have both helicone-auth and Helicone Authorization headers"
      );
    }

    const authorizationKeys = authorization.split(",").map((x) => x.trim());
    const heliconeAuth = authorizationKeys.find((x) =>
      x.includes(HELICONE_KEY_ID)
    );
    const providerAuth = authorizationKeys.find(
      (x) => !x.includes(HELICONE_KEY_ID)
    );

    if (providerAuth) {
      headers.set("authorization", providerAuth);
    }
    if (heliconeAuth) {
      headers.set("helicone-auth", heliconeAuth);
    }

    return headers;
  }

  private constructor(private request: Request) {
    const protocol = request.protocol;
    const host = request.get("host");
    const fullUrl = `${protocol}://${host}${request.originalUrl}`;
    this.url = new URL(fullUrl);
    this.headers = this.mutatedAuthorizationHeaders(request);
    this.heliconeHeaders = new HeliconeHeaders(this.headers);
    this.promptSettings = this.getPromptSettings();
    this.injectPromptProperties();
    this.baseURLOverride = null;
  }

  private injectPromptProperties() {
    const promptId = this.promptSettings.promptId;
    if (promptId) {
      this.heliconeHeaders.heliconeProperties[`Helicone-Prompt-Id`] = promptId;
    }
  }

  private getPromptMode(
    promptId?: string,
    promptMode?: string
  ): PromptSettings["promptMode"] {
    const validPromptModes = ["production", "testing", "deactivated"];

    if (promptMode && !validPromptModes.includes(promptMode)) {
      throw new Error("Invalid prompt mode");
    }

    if (promptMode) {
      return promptMode as PromptSettings["promptMode"];
    }

    if (!promptMode && promptId) {
      return "production";
    }

    return "deactivated";
  }

  private getPromptSettings(): PromptSettings {
    const promptId = this.heliconeHeaders.promptHeaders.promptId ?? undefined;
    const promptMode = this.getPromptMode(
      promptId,
      this.heliconeHeaders.promptHeaders.promptMode ?? undefined
    );

    return {
      promptId,
      promptMode,
    } as PromptSettings;
  }

  static async create(
    request: Request
  ): Promise<Result<RequestWrapper, string>> {
    const requestWrapper = new RequestWrapper(request);
    const authorization = await requestWrapper.setAuthorization();

    if (authorization.error) {
      return { data: null, error: authorization.error };
    }

    return { data: requestWrapper, error: null };
  }

  getNodeId(): string | null {
    return this.heliconeHeaders.nodeId;
  }

  setBaseURLOverride(url: string): void {
    this.baseURLOverride = url;
  }

  async auth(): Promise<Result<HeliconeAuth, string>> {
    if (!this.heliconeHeaders.heliconeAuthV2?._type) {
      return err("invalid auth key");
    }
    const tokenType = this.heliconeHeaders.heliconeAuthV2._type;
    const token = this.heliconeHeaders.heliconeAuthV2.token;

    if (tokenType === "jwt") {
      return ok({
        _type: "jwt",
        token,
        orgId: this.heliconeHeaders.heliconeAuthV2.orgId,
      });
    } else if (tokenType === "bearer" && this.heliconeProxyKeyId) {
      return ok({
        _type: "bearerProxy",
        token,
      });
    } else if (tokenType === "bearer") {
      const res = await this.validateHeliconeAuthHeader(
        this.heliconeHeaders.heliconeAuthV2.token ?? this.authorization
      );
      if (res.error) {
        return err(res.error);
      }
      return ok({ _type: "bearer", token });
    }
    throw new Error("Unreachable");
  }

  setBodyKeyOverride(bodyKeyOverride: object): void {
    this.bodyKeyOverride = bodyKeyOverride;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private overrideBody(body: any, override: object): object {
    for (const [key, value] of Object.entries(override)) {
      if (key in body && typeof value !== "object") {
        body[key] = value;
      } else {
        body[key] = this.overrideBody(body[key], value);
      }
    }
    return body;
  }

  async getRawText(): Promise<string> {
    if (this.cachedText) {
      return this.cachedText;
    }
    this.cachedText = JSON.stringify(this.request.body);
    return this.cachedText;
  }

  shouldFormatPrompt(): boolean {
    return (
      this.promptSettings.promptMode === "production" ||
      this.promptSettings.promptMode === "testing"
    );
  }

  async getText(): Promise<string> {
    let text = await this.getRawText();

    if (this.bodyKeyOverride) {
      try {
        const bodyJson = await JSON.parse(text);
        const bodyOverrideJson = await JSON.parse(
          JSON.stringify(this.bodyKeyOverride)
        );
        const body = this.overrideBody(bodyJson, bodyOverrideJson);
        text = JSON.stringify(body);
      } catch (e) {
        throw new Error("Could not stringify bodyKeyOverride");
      }
    } else if (this.shouldFormatPrompt()) {
      const { objectWithoutJSXTags } = parseJSXObject(JSON.parse(text));

      return JSON.stringify(objectWithoutJSXTags);
    }

    return text;
  }

  async getJson<T>(): Promise<T> {
    try {
      const text = await this.getText();
      return JSON.parse(text);
    } catch (e) {
      console.error("RequestWrapper.getJson", e, await this.getText());
      throw new Error("Failed to parse JSON");
    }
  }

  async getFormData(): Promise<Result<Express.Multer.File[], string>> {
    const contentType = this.headers.get("content-type");
    if (!contentType || !contentType.includes("multipart/form-data")) {
      return err("Content type must be multipart/form-data");
    }

    const files = this.request.files as Express.Multer.File[];
    if (!files || files.length === 0) {
      return err("No files found in the form data");
    }

    return ok(files);
  }

  getBody(): ReadableStream {
    return this.request.body;
  }

  getHeaders(): Headers {
    return this.headers;
  }

  remapHeaders(headers: Headers): void {
    this.headers = headers;
  }

  setHeader(key: string, value: string): void {
    this.headers.set(key, value);
  }

  getMethod(): string {
    return this.request.method;
  }

  getUrl(): string {
    return this.request.url;
  }

  private async validateHeliconeAuthHeader(
    heliconeAuth: string
  ): Promise<Result<null, string>> {
    if (!heliconeAuth) {
      return { data: null, error: null };
    }
    if (!heliconeAuth.includes("Bearer ")) {
      return { data: null, error: "Must included Bearer in API Key" };
    }

    const apiKey = heliconeAuth.replace("Bearer ", "").trim();

    if (
      !HELICONE_API_KEY_REGEX.map((regex) => regex.test(apiKey)).some(Boolean)
    ) {
      return err("API Key is not well formed");
    }
    return ok(null);
  }

  async getProviderAuthHeader(): Promise<string | undefined> {
    return this.authorization ? await hashAuth(this.authorization) : undefined;
  }

  async getUserId(): Promise<string | undefined> {
    const userId =
      this.heliconeHeaders.userId ||
      (await this.getJson<{ user?: string }>()).user;
    return userId;
  }

  getAuthorization(): string | undefined {
    return this.authorization || undefined;
  }

  private async setAuthorization(): Promise<
    Result<string | undefined, string>
  > {
    if (this.authorization) {
      return { data: this.authorization, error: null };
    }

    const authKey =
      this.headers.get("Authorization") ?? // Openai
      this.headers.get("x-api-key") ?? // Anthropic
      this.headers.get("api-key") ?? // Azure
      undefined;

    // If using proxy key, get the real key from vault
    if (authKey?.startsWith("Bearer sk-helicone-cp")) {
      const { data, error } =
        await this.getProviderKeyFromCustomerPortalKey(authKey);

      if (error || !data || !data.providerKey) {
        return err(
          `Provider key not found using Customer Portal Key. Error: ${error}`
        );
      }
      this.authorization = data.providerKey;
      const headers = new Headers(this.headers);
      headers.set("Authorization", `Bearer ${this.authorization}`);
      this.headers = headers;
      this.heliconeHeaders.heliconeAuthV2 = {
        token: authKey,
        _type: "bearer",
      };
      this.heliconeHeaders.heliconeAuth = authKey;
    } else if (
      (process.env.VAULT_ENABLED ?? "false") === "true" &&
      authKey?.startsWith("Bearer sk-helicone-proxy")
    ) {
      const { data, error } = await this.getProviderKeyFromProxy(authKey);

      if (error || !data || !data.providerKey || !data.proxyKeyId) {
        return err(`Proxy key not found. Error: ${error}`);
      }
      const providerKeyRow = data;

      this.heliconeProxyKeyId = providerKeyRow.proxyKeyId;
      this.authorization = providerKeyRow.providerKey;
      const headers = new Headers(this.headers);
      headers.set("Authorization", `Bearer ${this.authorization}`);
      this.headers = headers;
    } else {
      this.authorization = authKey;
      return { data: this.authorization, error: null };
    }

    return { data: this.authorization, error: null };
  }

  private async getProviderKeyFromProxy(
    authKey: string
  ): Promise<Result<ProxyKeyRow, string>> {
    return getProviderKeyFromProxyCache(authKey);
  }

  private async getProviderKeyFromCustomerPortalKey(
    authKey: string
  ): Promise<Result<CustomerPortalValues, string>> {
    return await getAndStoreInCache(
      `getProxy-CP-${authKey}`,

      async () => await getProviderKeyFromPortalKey(authKey)
    );
  }

  public getRequest(): Request {
    return this.request;
  }
}

interface CustomerPortalValues {
  providerKey: string;
}

export interface ProxyKeyRow {
  providerKey: string;
  proxyKeyId: string;
  organizationId: string;
}

export async function getProviderKeyFromProxyCache(
  authKey: string
): Promise<Result<ProxyKeyRow, string>> {
  return await getAndStoreInCache(
    `getProxyKey-${authKey}`,
    async () => await getProviderKeyFromProxy(authKey)
  );
}

export interface ProxyKeyRow {
  providerKey: string;
  proxyKeyId: string;
  organizationId: string;
}

export async function getProviderKeyFromPortalKey(
  authKey: string
): Promise<Result<CustomerPortalValues, string>> {
  const apiKey = await dbExecute<{ organization_id: string }>(
    `SELECT organization_id FROM helicone_api_keys
     WHERE api_key_hash = $1 AND soft_delete = false
     LIMIT 1`,
    [await hashAuth(authKey)]
  );

  if (apiKey.error) {
    return err(apiKey.error);
  }

  const organizationId = apiKey.data?.[0]?.organization_id;
  if (!organizationId) {
    return err("API key not found");
  }

  // reseller_id is read through to_jsonb so this query does not depend on
  // the column existing in every environment.
  const organization = await dbExecute<{
    id: string;
    org_provider_key: string | null;
    reseller_id: string | null;
    limits: any;
  }>(
    `SELECT id, org_provider_key, to_jsonb(organization)->>'reseller_id' AS reseller_id, limits
     FROM organization
     WHERE id = $1 AND soft_delete = false
     LIMIT 1`,
    [organizationId]
  );

  if (organization.error) {
    return err(organization.error);
  }

  const org = organization.data?.[0];
  if (!org?.org_provider_key) {
    return err("Organization has no provider key");
  }

  const providerKeyId = await dbExecute<
    Database["public"]["Tables"]["provider_keys"]["Row"]
  >(`SELECT * FROM provider_keys WHERE id = $1 AND soft_delete = false LIMIT 1`, [
    org.org_provider_key,
  ]);

  if (providerKeyId.error) {
    return err(providerKeyId.error);
  }

  // Defense in depth: only use org_provider_key when the provider key
  // belongs to this organization or to the reseller that created it.
  const providerKeyOrgId = providerKeyId.data?.[0]?.org_id;
  let resellerOrganizationType: string | null = null;
  if (
    needsResellerTypeCheck({
      orgId: org.id,
      resellerId: org.reseller_id,
      providerKeyOrgId,
    })
  ) {
    const reseller = await dbExecute<{ organization_type: string }>(
      `SELECT organization_type FROM organization
       WHERE id = $1 AND soft_delete = false
       LIMIT 1`,
      [org.reseller_id]
    );
    if (reseller.error) {
      return err(reseller.error);
    }
    resellerOrganizationType = reseller.data?.[0]?.organization_type ?? null;
  }
  const ownership = checkOrgProviderKeyOwnership({
    orgId: org.id,
    resellerId: org.reseller_id,
    providerKeyOrgId,
    resellerOrganizationType,
  });
  if (!ownership.allowed) {
    console.warn(
      `Refusing org_provider_key for organization ${org.id}: ${ownership.reason} (provider key ${org.org_provider_key}, provider key org ${providerKeyOrgId ?? "none"})`
    );
    return err("Provider key not found");
  }

  const check = await usageLimitManager.checkLimitsSingle(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (organization.data?.[0]?.limits as any)["cost"],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (organization.data?.[0]?.limits as any)["requests"],
    "month",
    apiKey.data?.[0]?.organization_id ?? ""
  );

  if (check.error) {
    return err(check.error);
  } else {
    console.log("check.data", check.data);
  }

  const providerKey = await dbExecute<{
    decrypted_provider_key: string;
  }>(
    `SELECT decrypted_provider_key FROM decrypted_provider_keys_v2 WHERE id = $1 LIMIT 1`,
    [providerKeyId.data?.[0]?.id ?? ""]
  );

  if (providerKey.error) {
    return err(providerKey.error);
  }
  return ok({
    providerKey: providerKey.data?.[0]?.decrypted_provider_key ?? "",
  });
}

export async function getProviderKeyFromProxy(
  authKey: string
): Promise<Result<ProxyKeyRow, string>> {
  const proxyKey = authKey?.replace("Bearer ", "").trim();
  const regex =
    /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;
  const match = proxyKey.match(regex);

  if (!match) {
    return {
      data: null,
      error: "Proxy key id not found",
    };
  }
  const proxyKeyId = match[0];

  //TODO figure out how to make this into one query with this syntax
  // https://supabase.com/docs/guides/api/joins-and-nesting

  const [storedProxyKey, limits] = await Promise.all([
    dbExecute<Database["public"]["Tables"]["helicone_proxy_keys"]["Row"]>(
      `SELECT * FROM helicone_proxy_keys WHERE id = $1 AND soft_delete = false LIMIT 1`,
      [proxyKeyId]
    ),
    dbExecute<Database["public"]["Tables"]["helicone_proxy_key_limits"]["Row"]>(
      `SELECT * FROM helicone_proxy_key_limits WHERE helicone_proxy_key = $1`,
      [proxyKeyId]
    ),
  ]);

  if (storedProxyKey.error || !storedProxyKey.data) {
    return err("Proxy key not found in storedProxyKey");
  }

  if (limits.data && limits.data.length > 0) {
    console.log("CHECKING LIMITS");
    if (!(await usageLimitManager.checkLimits(limits.data))) {
      return err("Limits are not valid");
    }
  }

  if (postgresBackend() !== "helicone") {
    // No pgsodium on Experiential's Postgres, and the hash format is the same on
    // both databases: behind the switch pooler (either database) verify the stored libsodium hash
    // in the app, and require an actual match.
    if (
      !(await verifyProxyKey(
        proxyKey,
        storedProxyKey.data?.[0]?.helicone_proxy_key,
        nodeArgon2
      ))
    ) {
      return err("Proxy key not verified");
    }
  } else {
    const verified = await dbExecute<{ result: boolean }>(
      `SELECT verify_helicone_proxy_key($1, $2) as result`,
      [proxyKey, storedProxyKey.data?.[0]?.helicone_proxy_key ?? ""]
    );

    if (verified.error || !verified.data) {
      return err("Proxy key not verified");
    }
  }

  const providerKey = await dbExecute<{
    decrypted_provider_key: string;
  }>(
    `SELECT decrypted_provider_key FROM decrypted_provider_keys_v2 WHERE id = $1 AND soft_delete = false LIMIT 1`,
    [storedProxyKey.data?.[0]?.provider_key_id ?? ""]
  );

  if (providerKey.error || !providerKey.data?.[0]?.decrypted_provider_key) {
    return err("Provider key not found");
  }

  return ok({
    providerKey: providerKey.data?.[0]?.decrypted_provider_key ?? "",
    proxyKeyId: storedProxyKey.data?.[0]?.id ?? "",
    organizationId: storedProxyKey.data?.[0]?.org_id ?? "",
  });
}
