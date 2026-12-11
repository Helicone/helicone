import { describe, expect, it } from "@jest/globals";
import {
  HELICONE_RMT_COLUMN_METADATA,
  withHeliconeColumnMetadata,
} from "../experientialClickhouse";

describe("HQL schema metadata on the experiential backend (verify-2b section 3)", () => {
  const plain = {
    name: "storage_location",
    type: "LowCardinality(String)",
    default_type: "",
    default_expression: "",
    comment: "",
    codec_expression: "",
    ttl_expression: "",
  };

  it("shows Helicone's DEFAULT, CODEC and TTL for request_response_rmt", () => {
    expect(withHeliconeColumnMetadata("request_response_rmt", plain)).toEqual({
      ...plain,
      default_type: "DEFAULT",
      default_expression: "'s3'",
    });
    const body = withHeliconeColumnMetadata("request_response_rmt", { ...plain, name: "request_body" });
    expect(body.ttl_expression).toBe("toDateTime(request_created_at) + toIntervalMonth(3)");
    expect(HELICONE_RMT_COLUMN_METADATA.model).toEqual({ codec_expression: "ZSTD(1)" });
  });

  it("leaves other tables and columns Helicone gave no clause as they are", () => {
    expect(withHeliconeColumnMetadata("cache_metrics", plain)).toEqual(plain);
    const id = { ...plain, name: "request_id", type: "UUID" };
    expect(withHeliconeColumnMetadata("request_response_rmt", id)).toEqual(id);
  });
});
