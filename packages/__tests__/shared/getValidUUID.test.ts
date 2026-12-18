import { getValidUUID } from "../../../shared/utils/getValidUUID";

describe("getValidUUID", () => {
  it("keeps a valid version 4 UUID", () => {
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    expect(getValidUUID(uuid)).toBe(uuid);
  });

  it("keeps version 6, 7 and 8 UUIDs instead of replacing them", () => {
    for (const uuid of [
      "1ec9414c-232a-6b00-b3c8-9f6bdeced846",
      "01890a5d-ac96-774b-bcce-b302099a8057",
      "2480e2c9-7a1f-8c3d-9e2b-1a2b3c4d5e6f",
    ]) {
      expect(getValidUUID(uuid)).toBe(uuid);
    }
  });

  it("replaces missing or malformed values with a generated UUID", () => {
    for (const value of [undefined, null, "", "not-a-uuid"]) {
      expect(getValidUUID(value)).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      );
    }
  });
});
