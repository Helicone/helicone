// Run with: npx tsx --test lib/api/__tests__/requestAccess.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { requestAccess } from "../handlerWrappers";

const ORG = "52df6a48-10da-438d-a7fe-756ba5f35ce9";
const user = { data: { id: "u" }, error: null };

describe("requestAccess (withAuth)", () => {
  it("answers no_session without a user", () => {
    assert.equal(requestAccess({ data: null, error: "no session" }, { data: null, error: "x" }), "no_session");
    assert.equal(requestAccess({ data: null, error: null }, { data: { org: { id: ORG } }, error: null }), "no_session");
  });

  it("answers no_org when the user is not a member of the requested org", () => {
    // getOrg's answer for a currentOrgId the user does not belong to.
    assert.equal(requestAccess(user, { data: null, error: "Org not found" }), "no_org");
    assert.equal(requestAccess(user, { data: { org: undefined }, error: null }), "no_org");
    assert.equal(requestAccess(user, { data: { org: { id: undefined } }, error: null }), "no_org");
    assert.equal(requestAccess(user, { data: { org: { id: null } }, error: null }), "no_org");
    assert.equal(requestAccess(user, { data: { org: { id: "na" } }, error: null }), "no_org");
  });

  it("lets a member's request run, scoped to a real organization id", () => {
    assert.equal(requestAccess(user, { data: { org: { id: ORG } }, error: null }), "ok");
  });
});
