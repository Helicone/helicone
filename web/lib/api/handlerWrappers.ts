import { getSSRHeliconeAuthClient } from "@/packages/common/auth/client/getSSRHeliconeAuthClient";
import { HeliconeAuthClient } from "@/packages/common/auth/client/HeliconeAuthClient";
import { HeliconeUser } from "@/packages/common/auth/types";
import { clickhouseReadsRelayed } from "./db/orgCutovers";
import {
  GetServerSideProps,
  GetServerSidePropsContext,
  NextApiRequest,
  NextApiResponse,
} from "next";
import { Database } from "../../db/database.types";
import { Result, err, ok } from "@/packages/common/result";
import { FilterNode, TimeFilter } from "@helicone-package/filters/filterDefs";
import { Permission, Role, hasPermission } from "../../services/lib/user";
import { dbExecute } from "./db/dbExecute";
import {
  isExperientialClickhouse,
  runWithClickhouseOrg,
} from "./db/experientialClickhouse";
import { logger } from "@/lib/telemetry/logger";

export interface HandlerWrapperNext<RetVal> {
  req: NextApiRequest;
  res: NextApiResponse<RetVal>;
}

export class RequestBodyParser {
  private body: any;
  constructor(private req: NextApiRequest) {
    try {
      if (typeof req.body === "string" && req.body.length > 0) {
        this.body = JSON.parse(req.body);
      } else {
        this.body = req.body;
      }
    } catch (e) {
      logger.error({ error: e, body: req.body }, "RequestBodyParser error");
      this.body = {};
    }
  }

  get<T>(): T {
    return this.body;
  }

  getFilter(): Result<FilterNode, string> {
    if (this.body.filter) {
      return ok(this.body.filter);
    } else {
      return err("No filter provided");
    }
  }

  getTimeFilter(): Result<TimeFilter, string> {
    try {
      if (this.body.timeFilter) {
        return ok({
          start: new Date(this.body.timeFilter.start),
          end: new Date(this.body.timeFilter.end),
        });
      } else {
        return err("No time filter provided");
      }
    } catch (e) {
      return err(
        "Invalid time filter" + JSON.stringify(this.body.timeFilter) + e,
      );
    }
  }
}
export interface HandlerWrapperOptions<RetVal>
  extends HandlerWrapperNext<RetVal> {
  heliconeClient: HeliconeAuthClient;
  userData: {
    userId: string;
    orgHasOnboarded: boolean;
    orgId: string;
    org?: Database["public"]["Tables"]["organization"]["Row"];
    user: HeliconeUser;
    role: string;
  };
  body: RequestBodyParser;
}

export interface HandlerWrapperOptionsAPI<RetVal>
  extends HandlerWrapperNext<RetVal> {
  userData?: HandlerWrapperOptions<RetVal>["userData"];
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether a request may run: a session (else 401), and an organization the
 * user belongs to, with a real id (else 403). The organization id scopes every
 * ClickHouse read of the request, so a handler never runs without one.
 */
export function requestAccess(
  user: { data: unknown; error: unknown },
  org: { data: { org?: { id?: unknown } | null } | null; error: unknown },
): "no_session" | "no_org" | "ok" {
  if (user.error || !user.data) {
    return "no_session";
  }
  const orgId = org.error ? undefined : org.data?.org?.id;
  if (typeof orgId !== "string" || !UUID_PATTERN.test(orgId)) {
    return "no_org";
  }
  return "ok";
}

export function withAuth<T>(
  handler: (heliconeClient: HandlerWrapperOptions<T>) => Promise<void>,
  permissions?: Permission[],
) {
  return async (
    req: NextApiRequest,
    res: NextApiResponse<T | { error: string }>,
  ) => {
    const client = await getSSRHeliconeAuthClient({ ctx: { req, res } });

    const user = await client.getUser();
    const org = await client.getOrg();

    const access = requestAccess(user, org);
    if (access === "no_session") {
      res.status(401).json({
        error: `Unauthorized: error`,
      });
      return;
    }
    if (access === "no_org") {
      // Signed in, but not a member of the organization the request names:
      // never run the handler (or scope ClickHouse) without one.
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    if (!org.data || !user.data) {
      // Unreachable (requestAccess checked both); keeps the types narrow.
      res.status(401).json({ error: `Unauthorized: error` });
      return;
    }

    // Check permissions
    if (
      permissions &&
      permissions.length > 0 &&
      !permissions.every((permission) =>
        hasPermission(org.data.role as Role, permission),
      )
    ) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const run = () =>
      handler({
        req,
        res,
        heliconeClient: client,
        userData: {
          orgHasOnboarded: org.data.org.has_onboarded,
          orgId: org.data.org.id,
          org: org.data.org,
          user: user.data,
          role: org.data.role,
          userId: user.data.id,
        },
        body: new RequestBodyParser(req),
      });
    // Experiential's ClickHouse: every ClickHouse read of this request is
    // scoped to the signed-in organization. On Helicone's web, a canary org
    // (lib/api/db/orgCutovers.ts) reads Experiential's through the relay;
    // every other org runs exactly as before.
    if (isExperientialClickhouse()) {
      await runWithClickhouseOrg(org.data.org.id, run);
    } else if (await clickhouseReadsRelayed(org.data.org.id)) {
      await runWithClickhouseOrg(org.data.org.id, run, true);
    } else {
      await run();
    }
  };
}

export interface HandlerWrapperOptionsSSR<RetVal> {
  context: GetServerSidePropsContext;
  userData: {
    userId: string;
  };
}

export function withAuthSSR<T>(
  getServerSidePropsFunc: (
    options: HandlerWrapperOptionsSSR<T>,
  ) => ReturnType<GetServerSideProps>,
) {
  return async (
    context: GetServerSidePropsContext,
  ): Promise<ReturnType<GetServerSideProps>> => {
    const authClient = await getSSRHeliconeAuthClient({ ctx: context });

    const user = await authClient.getUser();

    if (user.error || !user.data) {
      return {
        redirect: {
          destination: "/signin?unauthorized=true",
          permanent: false,
        },
      };
    } else {
      return await getServerSidePropsFunc({
        context,
        userData: {
          userId: user.data.id,
        },
      });
    }
  };
}

/**
 * Platform (Helicone staff) admin check: the user must be listed in the
 * `admins` table. Fails closed on DB errors.
 */
export async function isPlatformAdmin(userId: string | undefined) {
  if (!userId) {
    return false;
  }
  const { data, error } = await dbExecute<{ user_id: string }>(
    "SELECT user_id FROM admins WHERE user_id = $1",
    [userId],
  );
  if (error) {
    return false;
  }
  return (data ?? []).some((admin) => admin.user_id === userId);
}

/**
 * API-route counterpart of withAdminSSR: 401 without a session, 403 unless
 * the session user is a platform admin.
 */
export function withAdminAuth<T>(
  handler: (options: {
    req: NextApiRequest;
    res: NextApiResponse<T>;
    userId: string;
  }) => Promise<void>,
) {
  return async (
    req: NextApiRequest,
    res: NextApiResponse<T | { error: string }>,
  ) => {
    const client = await getSSRHeliconeAuthClient({ ctx: { req, res } });
    const user = await client.getUser();
    if (user.error || !user.data?.id) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    if (!(await isPlatformAdmin(user.data.id))) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    await handler({
      req,
      res: res as NextApiResponse<T>,
      userId: user.data.id,
    });
  };
}

export const withAdminSSR = withAuthSSR(async (options) => {
  const {
    userData: { userId },
  } = options;

  if (!(await isPlatformAdmin(userId))) {
    return {
      redirect: {
        destination: "/",
        permanent: false,
      },
    };
  }

  return {
    props: {},
  };
});
