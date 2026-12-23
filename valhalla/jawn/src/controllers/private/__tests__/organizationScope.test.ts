import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import { fetchMiddlewares } from "@tsoa/runtime";
import type { RequestHandler, Response } from "express";
import { dbExecute } from "../../../lib/shared/db/dbExecute";
import { OrganizationManager } from "../../../managers/organization/OrganizationManager";
import type { AuthParams } from "../../../packages/common/auth/types";
import { ok, type Result } from "../../../packages/common/result";
import type { JawnAuthenticatedRequest } from "../../../types/request";
import { OrganizationController } from "../organizationController";

jest.mock("../../../lib/shared/db/dbExecute", () => ({ dbExecute: jest.fn() }));
jest.mock("../../../lib/onboarding", () => ({}));
jest.mock("../../../lib/experiment/tempKeys/tempAPIKey", () => ({}));
jest.mock("../../../lib/cache/kvCache", () => ({ KVCache: jest.fn() }));
jest.mock("../../../managers/stripe/StripeManager", () => ({}));
jest.mock("../../../packages/common/auth/server/AuthClientFactory", () => ({}));

const mockDb = jest.mocked(dbExecute);
const currentOrg = "11111111-1111-1111-1111-111111111111";
const otherOrg = "22222222-2222-2222-2222-222222222222";
const userId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const filter = { filters: [], filterType: "dashboard" as const };

type Action = (
  controller: OrganizationController,
  target: string,
  request: JawnAuthenticatedRequest
) => Promise<Result<unknown, string>>;

const resources: {
  name: string;
  run: Action;
  databaseResults: unknown[][];
  status: number;
}[] = [
  {
    name: "organization details",
    run: (c, target, req) => c.getOrganization(target, req),
    databaseResults: [[{ name: "Workspace" }]],
    status: 200,
  },
  {
    name: "organization owner",
    run: (c, target, req) => c.getOrganizationOwner(target, req),
    databaseResults: [[{ email: "owner@example.test", tier: "free" }]],
    status: 200,
  },
  {
    name: "organization members",
    run: (c, target, req) => c.getOrganizationMembers(target, req),
    databaseResults: [[{ member: userId }], [], [{ member: userId }]],
    status: 200,
  },
  {
    name: "organization layout",
    run: (c, target, req) => c.getOrganizationLayout(target, "dashboard", req),
    databaseResults: [[{ member: userId }], [{ id: "layout", filters: [] }]],
    status: 200,
  },
  {
    name: "create filter",
    run: (c, target, req) => c.createOrganizationFilter(filter, target, req),
    databaseResults: [[{ member: userId }], [{ id: "layout" }]],
    status: 201,
  },
  {
    name: "update filter",
    run: (c, target, req) => c.updateOrganizationFilter(filter, target, req),
    databaseResults: [[{ member: userId }], []],
    status: 201,
  },
];

// Use the controller middleware from the same metadata as the generated routes.
async function callResource(
  action: Action,
  authType: AuthParams["authType"],
  target: string
) {
  const controller = new OrganizationController();
  const request = {
    authParams: { authType, userId, organizationId: currentOrg },
    params: { organizationId: target },
  } as unknown as JawnAuthenticatedRequest;
  const json = jest.fn<(body: Result<unknown, string>) => void>();
  const status = jest.fn((_code: number) => ({ json }));
  const [guard] = fetchMiddlewares<RequestHandler>(OrganizationController);
  let result: Promise<Result<unknown, string>> | undefined;
  guard(request, { status } as unknown as Response, () => {
    result = action(controller, target, request);
  });
  return {
    body: result ? await result : json.mock.calls[0][0],
    status: status.mock.calls[0]?.[0] ?? controller.getStatus() ?? 200,
  };
}

beforeEach(() => {
  mockDb.mockReset();
});

describe.each(resources)("$name organization scope", (resource) => {
  test("a key bound to another organization is denied before data access", async () => {
    const response = await callResource(resource.run, "bearer", otherOrg);
    expect(response).toEqual({
      body: { data: null, error: "Organization not found" },
      status: 404,
    });
    expect(mockDb).not.toHaveBeenCalled();
  });

  test.each([
    ["bearer", currentOrg],
    ["jwt", otherOrg],
  ] as const)("%s may access an authorized workspace", async (auth, target) => {
    for (const rows of resource.databaseResults) {
      mockDb.mockResolvedValueOnce(ok(rows));
    }
    const response = await callResource(resource.run, auth, target);
    expect(response.body.error).toBeNull();
    expect(response.status).toBe(resource.status);
    expect(mockDb.mock.calls[0][1]).toEqual(
      expect.arrayContaining([target, userId])
    );
    expect(mockDb).toHaveBeenCalledTimes(resource.databaseResults.length);
  });

  test.each([
    ["bearer", currentOrg],
    ["jwt", otherOrg],
  ] as const)(
    "%s without membership or ownership is denied",
    async (auth, target) => {
      mockDb.mockResolvedValueOnce(ok([]));
      const response = await callResource(resource.run, auth, target);
      expect(response.body.error).toBeTruthy();
      expect(mockDb).toHaveBeenCalledTimes(1);
    }
  );
});

test.each([undefined, "bearerProxy"] as const)(
  "credential type %s is denied on the organization path",
  async (auth) => {
    const response = await callResource(resources[0].run, auth, currentOrg);
    expect(response.status).toBe(404);
    expect(mockDb).not.toHaveBeenCalled();
  }
);

test("a route without a target organization keeps its own authentication checks", () => {
  const next = jest.fn();
  const [guard] = fetchMiddlewares<RequestHandler>(OrganizationController);
  guard({ params: {} } as JawnAuthenticatedRequest, {} as Response, next);
  expect(next).toHaveBeenCalledTimes(1);
});

describe("accepting personal terms", () => {
  test("a workspace key cannot consent for its creator", async () => {
    const controller = new OrganizationController();
    const result = await controller.acceptTerms({
      authParams: { authType: "bearer", organizationId: currentOrg, userId },
    } as JawnAuthenticatedRequest);
    expect(result.error).toBeTruthy();
    expect(controller.getStatus()).toBe(403);
    expect(mockDb).not.toHaveBeenCalled();
  });

  test("a session can consent for its own user", async () => {
    mockDb.mockResolvedValueOnce(ok([]));
    const result = await new OrganizationController().acceptTerms({
      authParams: { authType: "jwt", organizationId: currentOrg, userId },
    } as JawnAuthenticatedRequest);
    expect(result.error).toBeNull();
    expect(mockDb).toHaveBeenCalledWith(
      expect.stringContaining("public.jawn_set_accepted_terms_date"),
      [expect.any(String), userId]
    );
  });

  test("a session without a user cannot record consent", async () => {
    const controller = new OrganizationController();
    const result = await controller.acceptTerms({
      authParams: { authType: "jwt", organizationId: currentOrg },
    } as JawnAuthenticatedRequest);
    expect(result.error).toBeTruthy();
    expect(controller.getStatus()).toBe(401);
    expect(mockDb).not.toHaveBeenCalled();
  });
});

describe("demo workspace selection", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each([
    ["bearer", currentOrg, false],
    ["jwt", otherOrg, true],
  ] as const)(
    "scopes the lookup for %s",
    async (authType, selectedOrg, allowOther) => {
      const setup = jest
        .spyOn(OrganizationManager.prototype, "setupDemo")
        .mockResolvedValue(ok(null));
      const request = {
        authParams: { authType, organizationId: currentOrg, userId },
      } as JawnAuthenticatedRequest;
      mockDb.mockResolvedValueOnce(ok([{ id: selectedOrg }]));
      await new OrganizationController().setupDemo(request);
      expect(mockDb).toHaveBeenCalledWith(
        expect.stringContaining(
          "and ($2::boolean or organization.id = $3::uuid)"
        ),
        [userId, allowOther, currentOrg]
      );
      expect(setup).toHaveBeenCalledWith(selectedOrg);
    }
  );

  test("an empty scoped selection leaves demo setup untouched", async () => {
    mockDb.mockResolvedValueOnce(ok([]));
    const setup = jest.spyOn(OrganizationManager.prototype, "setupDemo");
    const result = await new OrganizationController().setupDemo({
      authParams: { authType: "bearer", organizationId: currentOrg, userId },
    } as JawnAuthenticatedRequest);
    expect(result.error).toBe("No demo organization found");
    expect(setup).not.toHaveBeenCalled();
  });
});
