import {
  Body,
  Controller,
  Delete,
  Get,
  Path,
  Post,
  Query,
  Request,
  Route,
  Security,
  Tags,
} from "tsoa";
import { err, ok, Result } from "../../packages/common/result";
import { OrganizationManager } from "../../managers/organization/OrganizationManager";
import type {
  ClientOrganization,
  NewOrganizationParams,
  OnboardingStatus,
  OrganizationFilter,
  OrganizationLayout,
  OrganizationMember,
  OrganizationOwner,
  ResellerCustomerOrganization,
  UpdateOrganizationParams,
} from "../../managers/organization/OrganizationManager";
import { StripeManager } from "../../managers/stripe/StripeManager";
import type { JawnAuthenticatedRequest } from "../../types/request";
import { dbExecute } from "../../lib/shared/db/dbExecute";
import { runInMode } from "../../lib/shared/db/modeTransaction";
import { Database } from "../../lib/db/database.types";
import { RequestWrapper } from "../../lib/requestWrapper";
import { Request as ExpressRequest } from "express";
import { getHeliconeAuthClient } from "../../packages/common/auth/server/AuthClientFactory";
import { KVCache } from "../../lib/cache/kvCache";
import { cacheResultCustom } from "../../utils/cacheResult";
import { dbQueryClickhouse } from "../../lib/shared/db/dbExecute";
import { organizationClientSelect } from "../../lib/stores/OrganizationStore";
import { authorizeOrgActor, ORG_ADMIN_ROLES } from "../../utils/orgAuthz";
import { isExperientialPostgres } from "../../lib/db/experientialPostgres";
import { SupabaseConnector } from "../../packages/common/toImplement/server/SupabaseAuthWrapper";

const kvCache = new KVCache(12 * 60 * 60 * 1000);

@Route("v1/organization")
@Tags("Organization")
@Security("api_key")
export class OrganizationController extends Controller {
  @Get("/")
  public async getOrganizations(@Request() req: ExpressRequest): Promise<
    Result<
      (ClientOrganization & {
        org_role: string | null;
      })[],
      string
    >
  > {
    const request = new RequestWrapper(req);

    const authHeader = request.authHeader();
    if (authHeader.error) {
      return err(authHeader.error);
    }
    if (!authHeader.data) {
      return err("User not found");
    }

    if (authHeader.data._type !== "jwt") {
      return err("Invalid auth header");
    }

    const authParams = await getHeliconeAuthClient().getUser(
      authHeader.data,
      req.headers
    );
    if (authParams.error || !authParams.data) {
      return err(authParams.error ?? "User not found");
    }

    // Explicit column list: billing identifiers are never returned.
    const result = await dbExecute<
      ClientOrganization & {
        org_role: string | null;
      }
    >(
      `SELECT DISTINCT ON (organization.id) ${organizationClientSelect(
        "organization"
      )}, organization_member.org_role
      FROM organization
      left join organization_member on organization.id = organization_member.organization
      WHERE soft_delete = false
      and (organization_member.member = $1 or organization.owner = $1)
      `,
      [authParams.data.id]
    );
    if (result.error) {
      this.setStatus(500);
      return err(result.error ?? "Error getting organizations");
    }

    return ok(result.data!);
  }

  // NOTE: This endpoint MUST be defined BEFORE /{organizationId} to avoid route matching issues
  @Get("/models")
  public async getModels(@Request() request: JawnAuthenticatedRequest): Promise<
    Result<
      {
        model: string;
      }[],
      string
    >
  > {
    const result = await cacheResultCustom(
      "v1/organization/models" + JSON.stringify(request.authParams),
      async () => {
        // Use 90 days instead of full table scan to improve performance
        // for large organizations with millions of requests
        const result = await dbQueryClickhouse<{
          model: string;
          count: number;
        }>(
          `
          SELECT
          model,
          count() as count
          FROM request_response_rmt
          WHERE organization_id = {val_0: UUID}
            AND request_created_at >= now() - INTERVAL 90 DAY
          GROUP BY model
          ORDER BY count() DESC
          LIMIT 100
          `,
          [request.authParams.organizationId]
        );
        return ok(result);
      },
      kvCache
    );

    if (result.error || !result.data) {
      this.setStatus(500);
      return err(
        JSON.stringify(result.error) || "Failed to fetch models"
      );
    } else {
      this.setStatus(200);
      return ok(result.data.data?.map((r) => ({ model: r.model })) ?? []);
    }
  }

  @Get("/{organizationId}")
  public async getOrganization(
    @Path() organizationId: string,
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<ClientOrganization, string>> {
    // API keys are bound to their own organization: the stored user_id on a
    // key must not open up every other organization that user belongs to.
    if (
      request.authParams.authType !== "jwt" &&
      organizationId !== request.authParams.organizationId
    ) {
      this.setStatus(404);
      return err("Organization not found");
    }
    const result = await dbExecute<ClientOrganization>(
      `SELECT ${organizationClientSelect("organization")} FROM organization
      left join organization_member on organization.id = organization_member.organization
      WHERE soft_delete = false
      and (organization_member.member = $1 or organization.owner = $1)
      and organization.id = $2
      LIMIT 1`,
      [request.authParams.userId, organizationId]
    );

    if (result.error) {
      this.setStatus(500);
      return err(result.error ?? "Error getting organization");
    }
    const org = result.data?.at(0);
    if (!org) {
      this.setStatus(404);
      return err("Organization not found");
    }

    return ok(org);
  }

  @Get("/reseller/{resellerId}")
  public async getReseller(
    @Path() resellerId: string,
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<ResellerCustomerOrganization[], string>> {
    // Only an owner/admin signed in to the reseller organization itself may
    // list its customer organizations.
    const actor = await authorizeOrgActor(
      request.authParams,
      ORG_ADMIN_ROLES,
      resellerId
    );
    if (actor.error !== null) {
      this.setStatus(actor.error.status);
      return err(actor.error.message);
    }

    const result = await dbExecute<ResellerCustomerOrganization>(
      `SELECT id, name, created_at, color, icon, tier, organization_type
       FROM organization
       WHERE reseller_id = $1 and soft_delete = false`,
      [actor.data.organizationId]
    );
    if (result.error) {
      this.setStatus(500);
      return err("Error getting customer organizations");
    }

    return ok(result.data ?? []);
  }

  @Post("/user/accept_terms")
  public async acceptTerms(
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<null, string>> {
    // One logical write: one mode, one transaction (runInMode).
    return runInMode(async () => {
    if (!request.authParams.userId) {
      return err("User not found");
    }

    const acceptedAt = new Date().toISOString();
    if (isExperientialPostgres()) {
      // Experiential's Postgres holds no Helicone account metadata: the
      // acceptance goes to Helicone's GoTrue, which keeps owning accounts
      // until the dashboard retires (the same raw_user_meta_data key the
      // function below writes).
      const { error } = await new SupabaseConnector().client.auth.admin.updateUserById(
        request.authParams.userId,
        { user_metadata: { accepted_terms_date: acceptedAt } }
      );
      if (error) {
        return err(error.message);
      }
      return ok(null);
    }

    // Jawn's database login has no write access to auth.users, so the update
    // goes through a SECURITY DEFINER function.
    const result = await dbExecute(
      `SELECT public.jawn_set_accepted_terms_date($2::uuid, $1::jsonb)`,
      [JSON.stringify(acceptedAt), request.authParams.userId]
    );

    if (result.error) {
      return err(result.error);
    }

    return ok(null);
  });
  }

  @Post("/create")
  public async createNewOrganization(
    @Body()
    requestBody: NewOrganizationParams,
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<string, string>> {
    const organizationManager = new OrganizationManager(request.authParams);

    const result = await organizationManager.createOrganization(requestBody);
    if (result.error || !result.data) {
      this.setStatus(result.error === "Unauthorized" ? 403 : 400);
      return err(result.error ?? "Error creating organization");
    } else {
      this.setStatus(201); // set return status 201
      return ok(result.data.id ?? "");
    }
  }

  @Post("/{organizationId}/update")
  public async updateOrganization(
    @Body()
    requestBody: UpdateOrganizationParams,
    @Path() organizationId: string,
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<null, string>> {
    const organizationManager = new OrganizationManager(request.authParams);

    const result = await organizationManager.updateOrganization(
      requestBody,
      organizationId
    );
    if (result.error || !result.data) {
      this.setStatus(500);
      return err(result.error ?? "Error updating organization");
    } else {
      this.setStatus(201);
      return ok(null);
    }
  }

  @Post("onboard")
  public async onboardOrganization(
    @Body()
    requestBody: {},
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<null, string>> {
    const { error } = await dbExecute(
      `UPDATE organization
       SET has_onboarded = true
       WHERE id = $1`,
      [request.authParams.organizationId]
    );

    if (error) {
      return err(error);
    }

    return ok(null);
  }

  @Post("/{organizationId}/add_member")
  public async addMemberToOrganization(
    @Body()
    requestBody: { email: string },
    @Path() organizationId: string,
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<null, string>> {
    const organizationManager = new OrganizationManager(request.authParams);

    // Authorize first: JWT owner/admin of the organization the caller signed
    // in to. Seat and tier checks below therefore apply to the path org.
    const actor =
      await organizationManager.authorizeMemberManagement(organizationId);
    if (actor.error !== null) {
      this.setStatus(actor.error.status);
      return err(actor.error.message);
    }

    const org = await organizationManager.getOrg();
    if (org.error || !org.data) {
      return err(`Error getting organization: ${org.error}`);
    }

    // Check if user is already a member
    const members =
      await organizationManager.getOrganizationMembers(organizationId);
    if (members.error) {
      return err(`Error checking existing members: ${members.error}`);
    }

    const isExistingMember = members.data?.some(
      (member) =>
        member.email?.toLowerCase() === requestBody.email.toLowerCase()
    );

    if (isExistingMember) {
      return ok(null); // Silently succeed if member already exists
    }

    if (
      org.data.tier === "enterprise" ||
      org.data.tier === "team-20250130" ||
      org.data.tier === "team-20251210" ||
      org.data.tier === "pro-20251210"
    ) {
      // Enterprise, Team, and new Pro tiers: Proceed to add member without additional checks (unlimited seats)
    } else if (
      org.data.tier === "pro-20240913" ||
      org.data.tier === "pro-20250202"
    ) {
      // Pro tier: Check seat availability before adding member
      const memberCount = await organizationManager.getMemberCount(true);
      if (
        memberCount.error ||
        memberCount.data == null ||
        memberCount.data < 0
      ) {
        return err(memberCount.error ?? "Error getting member count");
      }

      // Check purchased seats
      const stripeManager = new StripeManager(request.authParams);
      const purchasedSeats = await stripeManager.getPurchasedSeatCount();
      if (purchasedSeats.error || purchasedSeats.data == null) {
        return err(purchasedSeats.error ?? "Error getting purchased seats");
      }

      // Automatically purchase more seats if needed
      if (memberCount.data + 1 > purchasedSeats.data) {
        const updateResult = await stripeManager.updateProUserCount(
          memberCount.data + 1
        );
        if (updateResult.error) {
          return err("Failed to purchase additional seats");
        }
      }

      // Update Stripe user count
      const userCount = await stripeManager.updateProUserCount(
        memberCount.data + 1
      );

      if (userCount.error) {
        return err(userCount.error ?? "Error updating pro user count");
      }
    }

    const result = await organizationManager.addMember(
      organizationId,
      requestBody.email
    );

    if (result.error || !result.data) {
      this.setStatus(400);
      return err(result.error ?? "Error adding member to organization");
    } else {
      this.setStatus(201);
      // Do not echo the resolved account id back to the caller: combined with
      // the members listing (which hides platform admins) it acted as an oracle
      // for discovering Helicone staff user ids. No credentials are ever
      // returned either.
      return ok(null);
    }
  }

  @Post("/{organizationId}/create_filter")
  public async createOrganizationFilter(
    @Body()
    requestBody: {
      filters: OrganizationFilter[];
      filterType: "dashboard" | "requests";
    },
    @Path() organizationId: string,
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<null, string>> {
    const organizationManager = new OrganizationManager(request.authParams);

    const result = await organizationManager.createFilter(
      organizationId,
      requestBody.filters,
      requestBody.filterType
    );
    if (result.error || !result.data) {
      this.setStatus(500);
      return err(result.error ?? "Error creating organization filter");
    } else {
      this.setStatus(201);
      return ok(null);
    }
  }

  @Post("/{organizationId}/update_filter")
  public async updateOrganizationFilter(
    @Body()
    requestBody: {
      filters: OrganizationFilter[];
      filterType: "dashboard" | "requests";
    },
    @Path() organizationId: string,
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<null, string>> {
    const organizationManager = new OrganizationManager(request.authParams);

    const result = await organizationManager.updateFilter(
      organizationId,
      requestBody.filterType,
      requestBody.filters
    );
    if (result.error || !result.data) {
      this.setStatus(500);
      return err(result.error ?? "Error updating organization filter");
    } else {
      this.setStatus(201);
      return ok(null);
    }
  }

  @Delete("/delete")
  public async deleteOrganization(
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<null, string>> {
    const organizationManager = new OrganizationManager(request.authParams);

    const result = await organizationManager.deleteOrganization();
    if (result.error || !result.data) {
      this.setStatus(403);
      return err(result.error ?? "Error deleting organization");
    } else {
      this.setStatus(201);
      return ok(null);
    }
  }

  @Get("/{organizationId}/layout")
  public async getOrganizationLayout(
    @Path() organizationId: string,
    @Query() filterType: string,
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<OrganizationLayout, string>> {
    const organizationManager = new OrganizationManager(request.authParams);

    const result = await organizationManager.getOrganizationLayout(
      organizationId,
      filterType
    );
    if (result.error || !result.data) {
      this.setStatus(500);
      return err(result.error ?? "Error getting organization layout");
    } else {
      this.setStatus(200);
      return ok(result.data);
    }
  }

  @Get("/{organizationId}/members")
  public async getOrganizationMembers(
    @Path() organizationId: string,
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<OrganizationMember[], string>> {
    const organizationManager = new OrganizationManager(request.authParams);

    const result =
      await organizationManager.getOrganizationMembers(organizationId);
    if (result.error || !result.data) {
      this.setStatus(500);
      return err(result.error ?? "Error getting organization members");
    } else {
      this.setStatus(200);
      return ok(result.data);
    }
  }

  @Post("/{organizationId}/update_member")
  public async updateOrganizationMember(
    @Body()
    requestBody: { role: string; memberId: string },
    @Path() organizationId: string,
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<null, string>> {
    const organizationManager = new OrganizationManager(request.authParams);

    const result = await organizationManager.updateMember(
      organizationId,
      requestBody.role,
      requestBody.memberId
    );
    if (result.error || !result.data) {
      this.setStatus(400);
      return err(result.error ?? "Error updating organization member");
    } else {
      this.setStatus(201);
      return ok(null);
    }
  }

  @Post("/{organizationId}/update_owner")
  public async updateOrganizationOwner(
    @Body()
    requestBody: { memberId: string },
    @Path() organizationId: string,
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<null, string>> {
    const organizationManager = new OrganizationManager(request.authParams);

    const result = await organizationManager.updateOwner(
      organizationId,
      requestBody.memberId
    );
    if (result.error || !result.data) {
      this.setStatus(400);
      return err(result.error ?? "Error updating organization owner");
    } else {
      this.setStatus(201);
      return ok(null);
    }
  }

  @Get("/{organizationId}/owner")
  public async getOrganizationOwner(
    @Path() organizationId: string,
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<OrganizationOwner[], string>> {
    const organizationManager = new OrganizationManager(request.authParams);

    const result =
      await organizationManager.getOrganizationOwner(organizationId);
    if (result.error || !result.data) {
      this.setStatus(500);
      return err(result.error ?? "Error getting organization owner");
    } else {
      this.setStatus(200);
      return ok(result.data);
    }
  }

  @Delete("/{organizationId}/remove_member")
  public async removeMemberFromOrganization(
    @Path() organizationId: string,
    @Query() memberId: string,
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<null, string>> {
    const stripeManager = new StripeManager(request.authParams);
    const organizationManager = new OrganizationManager(request.authParams);

    // Authorize before any billing side effect. The path org must be the
    // authenticated org, so the seat count below is for the same org.
    const authorized = await organizationManager.authorizeMemberRemoval(
      organizationId,
      memberId
    );
    if (authorized.error !== null) {
      this.setStatus(authorized.error.status);
      return err(authorized.error.message);
    }

    const memberCount = await organizationManager.getMemberCount(true);
    if (memberCount.error || memberCount.data == null || memberCount.data < 0) {
      return err(memberCount.error ?? "Error getting member count");
    }

    const org = await organizationManager.getOrg();
    if (org.error || !org.data) {
      return err(org.error ?? "Error getting organization");
    }

    if (
      memberCount.data > 0 &&
      org.data.tier != "free" &&
      org.data.tier != "team-20250130" &&
      org.data.tier != "team-20251210" &&
      org.data.tier != "pro-20251210" &&
      org.data.tier != "enterprise"
    ) {
      // Only update seat count for legacy per-seat tiers
      const userCount = await stripeManager.updateProUserCount(
        memberCount.data - 1
      );

      if (userCount.error) {
        return err(userCount.error ?? "Error updating pro user count");
      }
    }

    const result = await organizationManager.removeOrganizationMember(
      organizationId,
      memberId
    );
    if (result.error || !result.data) {
      this.setStatus(500);
      return err(result.error ?? "Error removing member from organization");
    } else {
      this.setStatus(201);
      return ok(null);
    }
  }

  @Post("/setup-demo")
  public async setupDemo(
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<null, string>> {
    const organizationManager = new OrganizationManager(request.authParams);

    const demoOrg = await dbExecute<
      Database["public"]["Tables"]["organization"]["Row"]
    >(
      `SELECT DISTINCT ON (organization.id) organization.* 
      FROM organization
      left join organization_member on organization.id = organization_member.organization
      WHERE tier = 'demo' 
      and coalesce((onboarding_status->>'demoDataSetup')::boolean, false) != true
      and (organization_member.member = $1 or organization.owner = $1)
      limit 1
      `,
      [request.authParams.userId]
    );

    if (demoOrg.error || !demoOrg.data) {
      return err(demoOrg.error ?? "Error getting demo organization");
    }

    if (demoOrg.data.length === 0) {
      return err("No demo organization found");
    }

    const result = await organizationManager.setupDemo(demoOrg.data[0].id);
    if (result.error) {
      this.setStatus(500);
      console.error(result.error);
      return err(result.error ?? "Error setting up demo");
    } else {
      this.setStatus(201);
      return ok(null);
    }
  }

  @Post("/update_onboarding")
  public async updateOnboardingStatus(
    @Body()
    requestBody: {
      onboarding_status: OnboardingStatus;
      name: string;
    },
    @Request() request: JawnAuthenticatedRequest
  ): Promise<Result<null, string>> {
    const organizationManager = new OrganizationManager(request.authParams);

    const result = await organizationManager.updateOnboardingStatus(
      request.authParams.organizationId ?? "",
      requestBody.onboarding_status,
      requestBody.name
    );

    if (result.error) {
      this.setStatus(500);
      return err(result.error ?? "Error updating onboarding status");
    } else {
      this.setStatus(201);
      return ok(null);
    }
  }
}
