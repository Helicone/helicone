import { Json } from "../../lib/db/database.types";
import { AuthParams } from "../../packages/common/auth/types";
import { dbExecute, dbQueryClickhouse } from "../../lib/shared/db/dbExecute";
import { runInMode } from "../../lib/shared/db/modeTransaction";
import { S3Client } from "../../lib/shared/db/s3Client";
import { isExperientialPostgres } from "../../lib/db/experientialPostgres";
import {
  Result,
  err,
  ok,
  promiseResultMap,
} from "../../packages/common/result";
import { BaseManager } from "../BaseManager";

export interface MutateParams {
  addRequests: string[];
  removeRequests: string[];
}

export interface HeliconeDataset {
  created_at: string | null;
  dataset_type: string;
  id: string;
  meta: Json | null;
  name: string | null;
  organization: string;
  requests_count: number;
}

export interface HeliconeDatasetRow {
  id: string;
  origin_request_id: string;
  dataset_id: string;
  created_at: string;
  signed_url: Result<string, string>;
}

export class HeliconeDatasetManager extends BaseManager {
  private s3Client: S3Client;

  constructor(authParams: AuthParams) {
    super(authParams);
    this.s3Client = new S3Client(
      process.env.S3_ACCESS_KEY || undefined,
      process.env.S3_SECRET_KEY || undefined,
      process.env.S3_ENDPOINT_PUBLIC ?? process.env.S3_ENDPOINT ?? "",
      process.env.S3_BUCKET_NAME ?? "",
      (process.env.S3_REGION as "us-west-2" | "eu-west-1") ?? "us-west-2"
    );
  }

  private async isOwnedDataset(
    datasetId: string
  ): Promise<Result<boolean, string>> {
    const result = await dbExecute<{ id: string }>(
      `SELECT id
       FROM helicone_dataset
       WHERE id = $1
       AND organization = $2
       AND deleted_at IS NULL
       LIMIT 1`,
      [datasetId, this.authParams.organizationId]
    );
    if (result.error) {
      return err(result.error);
    }
    return ok((result.data?.length ?? 0) > 0);
  }

  private async getTodayRowCount(): Promise<number> {
    const result = await dbExecute<{ count: number }>(
      `SELECT COUNT(*)::int as count
       FROM helicone_dataset_row
       WHERE organization_id = $1
         AND created_at >= CURRENT_DATE`,
      [this.authParams.organizationId]
    );
    return result.data?.[0]?.count ?? 0;
  }

  async getDatasets(params: {
    datasetIds?: string[];
  }): Promise<Result<HeliconeDataset[], string>> {
    let sql = `
      SELECT
        hd.*,
        -- A correlated count rather than GROUP BY hd.id: on the Experiential compatibility
        -- views there is no primary key to group the rest by.
        (SELECT COUNT(hdr.id) FROM helicone_dataset_row hdr
          WHERE hdr.dataset_id = hd.id
            AND hdr.organization_id = hd.organization) AS requests_count
      FROM
        helicone_dataset hd
      WHERE
        hd.organization = $1
        AND hd.dataset_type = 'helicone'
        AND hd.deleted_at IS NULL
    `;

    const values: any[] = [this.authParams.organizationId];

    if (params.datasetIds && params.datasetIds.length > 0) {
      sql += ` AND hd.id = ANY($2::uuid[])`;
      values.push(params.datasetIds);
    }

    sql += `
      ORDER BY hd.created_at DESC
    `;

    const result = await dbExecute<HeliconeDataset>(sql, values);

    if (result.error || !result.data) {
      return err(result.error);
    }

    return ok(
      result.data.map((d) => ({
        ...d,
        signed_url: this.s3Client.getSignedUrl(
          this.s3Client.getDatasetKey(
            d.id,
            d.id,
            this.authParams.organizationId
          )
        ),
      }))
    );
  }

  async query(datasetId: string, params: { offset: number; limit: number }) {
    const limit = Math.max(1, Math.min(Math.floor(Number(params.limit) || 50), 10000));
    const offset = Math.max(0, Math.floor(Number(params.offset) || 0));
    const query = `
      SELECT 
        hdr.id,
        hdr.origin_request_id,
        hdr.dataset_id,
        hdr.created_at
      FROM helicone_dataset_row hdr
      JOIN helicone_dataset hd ON hd.id = hdr.dataset_id
      WHERE hdr.dataset_id = $1
      AND hdr.organization_id = $2
      AND hd.deleted_at IS NULL
      ORDER BY hdr.created_at DESC
      LIMIT ${limit}
      OFFSET ${offset}
    `;

    const result = await dbExecute<HeliconeDatasetRow>(query, [
      datasetId,
      this.authParams.organizationId,
    ]);

    return promiseResultMap(result, async (rows) => {
      return Promise.all(
        rows.map(async (row) => ({
          ...row,
          signed_url: await this.s3Client.getSignedUrl(
            this.s3Client.getDatasetKey(
              row.dataset_id,
              row.id,
              this.authParams.organizationId
            )
          ),
        }))
      );
    });
  }

  async count(datasetId: string): Promise<Result<number, string>> {
    const query = `
      SELECT COUNT(*)
      FROM helicone_dataset_row
      JOIN helicone_dataset hd ON hd.id = helicone_dataset_row.dataset_id
      WHERE dataset_id = $1
      AND organization_id = $2
      AND hd.deleted_at IS NULL
    `;

    const result = await dbExecute<{ count: number }>(query, [
      datasetId,
      this.authParams.organizationId,
    ]);

    return promiseResultMap(result, async (rows) => {
      return rows[0].count;
    });
  }

  async mutate(
    datasetId: string,
    params: MutateParams
  ): Promise<Result<null, string>> {
    const { addRequests, removeRequests } = params;

    if (addRequests.length > 0) {
      const addResult = await this.addRequests(datasetId, addRequests);
      if (addResult.error) return addResult;
    }

    if (removeRequests.length > 0) {
      const removeResult = await this.removeRequests(datasetId, removeRequests);
      if (removeResult.error) return removeResult;
    }

    return ok(null);
  }

  async updateDatasetRequest(
    datasetId: string,
    requestId: string,
    params: {
      requestBody: Json;
      responseBody: Json;
    }
  ): Promise<Result<null, string>> {
    if (!requestId) return err("Request ID is required");
    if (!datasetId) return err("Dataset ID is required");
    const key = this.s3Client.getDatasetKey(
      datasetId,
      requestId,
      this.authParams.organizationId
    );

    const updatedData = JSON.stringify({
      request: params.requestBody,
      response: params.responseBody,
    });

    const s3result = await this.s3Client.store(key, updatedData);

    if (s3result.error) return err(s3result.error);

    return await this.recordDatasetRowBody(datasetId, requestId, updatedData);
  }

  /**
   * On Experiential's Postgres (POSTGRES_BACKEND=experiential) the dataset row
   * also carries the body document stored at its dataset key, so Experiential's
   * datasets serve it without S3. On Helicone's Postgres this does nothing.
   */
  private async recordDatasetRowBody(
    datasetId: string,
    rowId: string,
    document: string
  ): Promise<Result<null, string>> {
    // A statement that exists only on Experiential's Postgres: built in the
    // mode it runs in (its own short transaction behind the switch pooler).
    return runInMode(async (mode): Promise<Result<null, string>> => {
      if (mode !== "experiential") {
        return ok(null);
      }
      const result = await dbExecute(
        `update helicone_dataset_row set request_response_body = $1::jsonb
         where id = $2 and dataset_id = $3 and organization_id = $4`,
        [document, rowId, datasetId, this.authParams.organizationId]
      );
      return result.error ? err(result.error) : ok(null);
    });
  }

  /** The document stored at a dataset key (read back after an S3 copy). */
  private async readDatasetBody(key: string): Promise<Result<string, string>> {
    const signedUrl = await this.s3Client.getSignedUrl(key);
    if (signedUrl.error || !signedUrl.data) {
      return err(signedUrl.error ?? "Failed to sign the dataset body URL");
    }
    try {
      const response = await fetch(signedUrl.data);
      if (!response.ok) {
        return err(`Failed to read the dataset body: ${response.status}`);
      }
      const text = await response.text();
      JSON.parse(text); // a body that is not JSON must not reach the jsonb column
      return ok(text);
    } catch (error) {
      return err(`Failed to read the dataset body: ${error}`);
    }
  }

  private async addRequests(
    datasetId: string,
    addRequests: string[]
  ): Promise<Result<null, string>> {
    // The rows: one logical write, one mode, one transaction (runInMode). The
    // S3 copies run after it, so S3 never holds a pooled connection.
    const inserted = await runInMode(async (): Promise<
      Result<{ id: string; origin_request_id: string }[], string>
    > => {
    // The target dataset must belong to the caller's org; otherwise rows (and
    // copied request bodies) could be attached to another org's dataset.
    const owned = await this.isOwnedDataset(datasetId);
    if (owned.error) {
      return err(owned.error);
    }
    if (!owned.data) {
      return err("Dataset not found");
    }

    // Rate limit: 1000 rows per day per organization
    const todayCount = await this.getTodayRowCount();
    if (todayCount + addRequests.length > 1000) {
      return err(
        `Rate limit exceeded: You can add up to 1000 dataset rows per day. ` +
          `Today's usage: ${todayCount}. Requested: ${addRequests.length}. ` +
          `Limit resets at midnight UTC.`
      );
    }

    try {
      // Build the VALUES part of the query dynamically
      const values = addRequests
        .map((_, index) => `($1, $${index + 2}, $${addRequests.length + 2})`)
        .join(",");

      // Prepare parameters array with organization_id, request IDs, and dataset_id
      const params = [
        this.authParams.organizationId,
        ...addRequests,
        datasetId,
      ];

      const result = await dbExecute<{
        id: string;
        origin_request_id: string;
      }>(
        `INSERT INTO helicone_dataset_row (organization_id, origin_request_id, dataset_id)
         VALUES ${values}
         RETURNING id, origin_request_id`,
        params
      );

      if (result.error || !result.data) {
        return err(result.error ?? "Failed to add requests to dataset");
      }
      return ok(result.data);
    } catch (error) {
      return err(`Failed to add requests to dataset: ${error}`);
    }
  });
    if (inserted.error !== null) {
      return err(inserted.error);
    }

    try {
      const results = await Promise.all(
        inserted.data.map(async (row) => {
          const key = this.s3Client.getRequestResponseKey(
            row.origin_request_id,
            this.authParams.organizationId
          );
          const newKey = this.s3Client.getDatasetKey(
            datasetId,
            row.id,
            this.authParams.organizationId
          );

          // Try to copy from S3 first
          const copyResult = await this.s3Client.copyObject(key, newKey);

          // If copy fails (e.g., source doesn't exist), try to fetch from ClickHouse and store directly
          if (copyResult.error) {
            const fallbackResult = await this.fetchAndStoreRequestBody(
              row.origin_request_id,
              newKey
            );
            if (fallbackResult.error !== null) {
              return fallbackResult;
            }
            return await this.recordDatasetRowBody(
              datasetId,
              row.id,
              fallbackResult.data
            );
          }

          if (isExperientialPostgres()) {
            const stored = await this.readDatasetBody(newKey);
            if (stored.error !== null) {
              return stored;
            }
            return await this.recordDatasetRowBody(
              datasetId,
              row.id,
              stored.data
            );
          }

          return copyResult;
        })
      );

      if (results.some((result) => result.error)) {
        return err(results.find((result) => result.error)?.error!);
      }

      return ok(null);
    } catch (error) {
      return err(`Failed to add requests to dataset: ${error}`);
    }
  }

  /**
   * Fetches request/response body from ClickHouse and stores it in S3
   * Used as a fallback when the source S3 object doesn't exist
   */
  private async fetchAndStoreRequestBody(
    requestId: string,
    destinationKey: string
  ): Promise<Result<string, string>> {
    try {
      // Fetch the request/response body from ClickHouse
      const query = `
        SELECT
          request_body,
          response_body
        FROM request_response_rmt
        WHERE request_id = {val_0: String}
        AND organization_id = {val_1: String}
        LIMIT 1
      `;

      const result = await dbQueryClickhouse<{
        request_body: string;
        response_body: string;
      }>(query, [requestId, this.authParams.organizationId]);

      if (result.error || !result.data || result.data.length === 0) {
        return err(
          `Request body not found in ClickHouse for request ${requestId}`
        );
      }

      const { request_body, response_body } = result.data[0];

      // Store the body in S3 at the dataset location
      const bodyData = JSON.stringify({
        request: request_body ? JSON.parse(request_body) : {},
        response: response_body ? JSON.parse(response_body) : {},
      });

      const storeResult = await this.s3Client.store(destinationKey, bodyData);

      if (storeResult.error) {
        return err(`Failed to store request body: ${storeResult.error}`);
      }

      // The stored document (recorded on the row on Experiential's Postgres).
      return ok(bodyData);
    } catch (error) {
      return err(`Failed to fetch and store request body: ${error}`);
    }
  }

  private async removeRequests(
    datasetId: string,
    removeRequests: string[]
  ): Promise<Result<null, string>> {
    try {
      // Build the placeholders for the IN clause
      const placeholders = removeRequests
        .map((_, index) => `$${index + 3}`)
        .join(",");

      const result = await dbExecute(
        `DELETE FROM helicone_dataset_row
         WHERE dataset_id = $1
         AND organization_id = $2
         AND id IN (${placeholders})`,
        [datasetId, this.authParams.organizationId, ...removeRequests]
      );

      if (result.error) {
        return err(result.error);
      }

      const removeResults = await Promise.all(
        removeRequests.map(async (request) => {
          const key = this.s3Client.getDatasetKey(
            datasetId,
            request,
            this.authParams.organizationId
          );
          return await this.s3Client.remove(key);
        })
      );

      if (removeResults.some((result) => result.error)) {
        return err(removeResults.find((result) => result.error)?.error!);
      }

      return ok(null);
    } catch (error) {
      return err(`Failed to remove requests from dataset: ${error}`);
    }
  }

  async createDataset(params: {
    name: string;
    meta?: Record<string, any>;
  }): Promise<Result<string, string>> {
    try {
      const sql = `
        INSERT INTO helicone_dataset (name, organization, dataset_type, meta)
        VALUES ($1, $2, 'helicone', $3)
        RETURNING id
      `;

      const result = await dbExecute<{ id: string }>(sql, [
        params.name,
        this.authParams.organizationId,
        params.meta ? JSON.stringify(params.meta) : null,
      ]);

      if (result.error || !result.data || result.data.length === 0) {
        return err(result.error ?? "Failed to create dataset");
      }

      return ok(result.data[0].id);
    } catch (error) {
      return err(`Error creating dataset: ${error}`);
    }
  }

  async createDatasetWithRequests(params: {
    name: string;
    requestIds: string[];
    meta?: Record<string, any>;
  }): Promise<Result<string, string>> {
    // First create the dataset
    const datasetResult = await this.createDataset({
      name: params.name,
      meta: params.meta,
    });

    if (datasetResult.error || !datasetResult.data) {
      return datasetResult;
    }

    const datasetId = datasetResult.data;

    // If there are request IDs, add them to the dataset
    if (params.requestIds && params.requestIds.length > 0) {
      const addResult = await this.addRequests(datasetId, params.requestIds);
      if (addResult.error) {
        // If adding requests fails, we should clean up the dataset
        await this.deleteDataset(datasetId);
        return err(addResult.error);
      }
    }

    return ok(datasetId);
  }

  async deleteDataset(datasetId: string): Promise<Result<null, string>> {
    try {
      const sql = `
        UPDATE helicone_dataset
        SET deleted_at = now()
        WHERE id = $1
        AND organization = $2
        RETURNING id
      `;

      const result = await dbExecute<{ id: string }>(sql, [
        datasetId,
        this.authParams.organizationId,
      ]);

      if (result.error || !result.data || result.data.length === 0) {
        return err(
          result.error ?? "Failed to delete dataset or dataset not found"
        );
      }

      return ok(null);
    } catch (error) {
      return err(`Error deleting dataset: ${error}`);
    }
  }
}
