import {
  RequestResponseRMT,
  CacheMetricSMT,
  clickhouseDb,
} from "../../db/ClickhouseWrapper";
import { isExperientialClickhouse } from "../../db/experientialClickhouse";
import { dbExecute } from "../../shared/db/dbExecute";
import { mirrorClickhouseWrite } from "../../experiential/canaryMirror";
import {
  PromiseGenericResult,
  Result,
  err,
  ok,
  resultMap,
} from "../../../packages/common/result";

export function formatTimeString(timeString: string): string {
  return new Date(timeString).toISOString().replace("Z", "");
}

export class VersionedRequestStore {
  constructor(private orgId: string) {}

  async insertRequestResponseVersioned(
    requestResponseLog: RequestResponseRMT[]
  ): PromiseGenericResult<string> {
    const result = await clickhouseDb.dbInsertClickhouse(
      "request_response_rmt",
      requestResponseLog
    );

    if (result.error || !result.data) {
      return err(`Error inserting request response logs: ${result.error}`);
    }

    return ok(result.data);
  }

  async insertCacheMetricVersioned(
    cacheMetricLog: CacheMetricSMT[]
  ): PromiseGenericResult<string> {
    const result = await clickhouseDb.dbInsertClickhouse(
      "cache_metrics",
      cacheMetricLog
    );

    if (result.error || !result.data) {
      return err(`Error inserting cache metric logs: ${result.error}`);
    }

    return ok(result.data);
  }

  // DEPRECATED: This method previously updated the legacy Postgres request table.
  // Now fetches from ClickHouse instead to get the existing properties and provider.
  private async getRequestFromClickhouse(requestId: string): Promise<
    Result<
      {
        id: string;
        version: number;
        provider: string;
        properties: Record<string, string>;
      },
      string
    >
  > {
    const result = await clickhouseDb.dbQuery<RequestResponseRMT>(
      `
      SELECT *
      FROM request_response_rmt
      WHERE request_id = {val_0: UUID}
      AND organization_id = {val_1: String}
      ORDER BY updated_at DESC
      LIMIT 1
      `,
      [requestId, this.orgId]
    );

    if (result.error || !result.data?.[0]) {
      return err("Request not found in ClickHouse");
    }

    const row = result.data[0];
    return ok({
      id: row.request_id,
      version: 1, // Version is not tracked in ClickHouse, defaulting to 1
      provider: row.provider,
      properties: row.properties || {},
    });
  }

  // Updates the request_response_rmt table in Clickhouse
  // We must include all of the primary keys in the delete statement and then insert the new row
  private async putPropertyIntoClickhouse(newVersion: {
    id: string;
    version: number;
    provider: string;
    properties: Record<string, string>;
  }): Promise<Result<RequestResponseRMT, string>> {
    let rowContents = resultMap(
      await clickhouseDb.dbQuery<RequestResponseRMT>(
        `
      SELECT *
      FROM request_response_rmt
      WHERE request_id = {val_0: UUID}
      AND organization_id = {val_1: String}
      AND provider = {val_2: String}
      ORDER BY updated_at DESC
      LIMIT 1
    `,
        [newVersion.id, this.orgId, newVersion.provider]
      ),
      (x) => x[0]
    );

    if (rowContents.error || !rowContents.data) {
      return err("Could not find previous version of request");
    }

    const row = rowContents.data;
    const res = await clickhouseDb.dbInsertClickhouse("request_response_rmt", [
      {
        response_id: row.response_id,
        response_created_at: row.response_created_at,
        latency: row.latency,
        status: row.status,
        completion_tokens: row.completion_tokens,
        prompt_tokens: row.prompt_tokens,
        model:
          row.model && row.model !== ""
            ? row.model
            : this.getModelFromPath(row.target_url),
        request_id: row.request_id,
        request_created_at: row.request_created_at,
        user_id: row.user_id,
        organization_id: row.organization_id,
        proxy_key_id: row.proxy_key_id,
        threat: row.threat,
        time_to_first_token: row.time_to_first_token,
        provider: row.provider,
        country_code: row.country_code,
        target_url: row.target_url,
        request_body: row.request_body,
        response_body: row.response_body,
        cost: row.cost,
        assets: row.assets,
        scores: row.scores,
        properties: newVersion.properties,
        prompt_cache_write_tokens: row.prompt_cache_write_tokens,
        prompt_cache_read_tokens: row.prompt_cache_read_tokens,
        prompt_audio_tokens: row.prompt_audio_tokens,
        completion_audio_tokens: row.completion_audio_tokens,
        reasoning_tokens: row.reasoning_tokens,
        cache_enabled: row.cache_enabled,
        cache_reference_id: row.cache_reference_id,
        is_passthrough_billing: row.is_passthrough_billing,
        ai_gateway_body_mapping: row.ai_gateway_body_mapping,
        storage_location: row.storage_location,
        size_bytes: row.size_bytes,
      },
    ]);

    if (res.error) {
      return err(res.error);
    }

    return ok(rowContents.data);
  }

  private getModelFromPath(path: string): string {
    const regex1 = /\/engines\/([^/]+)/;
    const regex2 = /models\/([^/:]+)/;

    let match = path.match(regex1);

    if (!match) {
      match = path.match(regex2);
    }

    if (match && match[1]) {
      return match[1];
    }

    return "";
  }

  private async addPropertiesToLegacyTables(
    request: RequestResponseRMT,
    newProperties: { key: string; value: string }[]
  ): Promise<Result<null, string>> {
    const { error: e } = await clickhouseDb.dbInsertClickhouse(
      "property_with_response_v1",
      newProperties.map((p) => {
        return {
          ...request,
          auth_hash: "",
          property_key: p.key,
          property_value: p.value,
        };
      })
    );
    if (e) {
      console.error("Error inserting into clickhouse:", e);
    }

    await clickhouseDb.dbInsertClickhouse(
      "properties_v3",
      newProperties.map((p) => {
        return {
          id: 1,
          request_id: request.request_id,
          key: p.key,
          value: p.value,
          organization_id: request.organization_id,
          created_at: formatTimeString(new Date().toISOString()),
        };
      })
    );

    return ok(null);
  }

  async addPropertyToRequest(
    requestId: string,
    property: string,
    value: string
  ): Promise<Result<null, string>> {
    // An ours_reads org forwarded here: Helicone's store first (canaryMirror.ts).
    const mirrored = await mirrorClickhouseWrite({
      op: "request_property",
      requestId,
      key: property,
      value,
    });
    if (mirrored !== null) {
      return err(mirrored);
    }

    // Fetch existing request from ClickHouse
    const request = await this.getRequestFromClickhouse(requestId);

    if (request.error || !request.data) {
      return err(request.error || "Request not found");
    }

    if (isExperientialClickhouse()) {
      // Experiential's ClickHouse: the request row is its ingest's, so the
      // change is one annotation row that request_response_rmt shows over it.
      const written = await clickhouseDb.insertRequestAnnotations([
        { request_id: request.data.id, kind: "property", key: property, value },
      ]);
      return written.error ? err(written.error) : ok(null);
    }

    // Merge new property with existing properties
    const updatedProperties = {
      ...request.data.properties,
      [property]: value,
    };

    // Update in ClickHouse
    const requestInClickhouse = await this.putPropertyIntoClickhouse({
      id: request.data.id,
      version: request.data.version,
      provider: request.data.provider,
      properties: updatedProperties,
    });

    if (requestInClickhouse.error || !requestInClickhouse.data) {
      return err(requestInClickhouse.error || "Failed to update in ClickHouse");
    }

    // Also update legacy tables for backward compatibility
    await this.addPropertiesToLegacyTables(requestInClickhouse.data, [
      { key: property, value },
    ]);

    return ok(null);
  }
}
