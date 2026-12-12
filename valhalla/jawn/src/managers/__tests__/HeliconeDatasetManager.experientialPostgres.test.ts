import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";

jest.mock("../../lib/shared/db/dbExecute", () => ({
  dbExecute: jest.fn(),
  dbQueryClickhouse: jest.fn(),
}));

import { dbExecute } from "../../lib/shared/db/dbExecute";
import { S3Client } from "../../lib/shared/db/s3Client";
import { HeliconeDatasetManager } from "../dataset/HeliconeDatasetManager";

const ORG = "11111111-1111-1111-1111-111111111111";
const DATASET = "dddddddd-0000-0000-0000-000000000001";
const ROW = "eeeeeeee-0000-0000-0000-000000000001";

const mockDbExecute = dbExecute as jest.MockedFunction<typeof dbExecute>;
const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();
const UPDATE =
  "update helicone_dataset_row set request_response_body = $1::jsonb where id = $2 and dataset_id = $3 and organization_id = $4";
const saved = { ...process.env };

beforeEach(() => {
  mockDbExecute.mockReset();
  mockDbExecute.mockResolvedValue({ data: [], error: null });
  jest.spyOn(S3Client.prototype, "store").mockResolvedValue({ data: "ok", error: null });
});

afterEach(() => {
  process.env = { ...saved };
  jest.restoreAllMocks();
});

describe("dataset row bodies on POSTGRES_BACKEND", () => {
  test("updateDatasetRequest records the stored document on Experiential's Postgres", async () => {
    process.env.POSTGRES_BACKEND = "experiential";
    const manager = new HeliconeDatasetManager({ organizationId: ORG });
    const result = await manager.updateDatasetRequest(DATASET, ROW, {
      requestBody: { model: "m" },
      responseBody: { id: "r" },
    });
    expect(result.error).toBeNull();
    const [sql, params] = mockDbExecute.mock.calls[0] as [string, any[]];
    expect(norm(sql)).toBe(UPDATE);
    expect(params).toEqual([
      JSON.stringify({ request: { model: "m" }, response: { id: "r" } }),
      ROW,
      DATASET,
      ORG,
    ]);
  });

  test("updateDatasetRequest writes S3 only on Helicone's Postgres", async () => {
    delete process.env.POSTGRES_BACKEND;
    const manager = new HeliconeDatasetManager({ organizationId: ORG });
    const result = await manager.updateDatasetRequest(DATASET, ROW, {
      requestBody: {},
      responseBody: {},
    });
    expect(result.error).toBeNull();
    expect(mockDbExecute).not.toHaveBeenCalled();
  });
});
