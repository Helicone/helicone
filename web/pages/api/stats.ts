// Next.js API route support: https://nextjs.org/docs/api-routes/introduction
import type { NextApiRequest, NextApiResponse } from "next";
import { dbQueryClickhouse, dbExecuteInMode } from "../../lib/api/db/dbExecute";
import { Result } from "@/packages/common/result";
import { withAdminAuth } from "../../lib/api/handlerWrappers";
import { authUsersTable, PostgresMode } from "@/lib/api/db/experientialPostgres";

type CountOverTime = {
  count_step: number;
  time_step: Date;
};
type WeeklyActiveIntegrations = {
  request_count_step: number;
  user_count_step: number;
  time_step: Date;
};

type RetentionAndChurnRate = {
  time_step: Date;
  rate: number;
};

export interface HeliconeStats {
  weeklyActiveUsers: WeeklyActiveIntegrations[];
  monthlyActiveUsers: WeeklyActiveIntegrations[];
  dailyActiveUsers: WeeklyActiveIntegrations[];
  integratedUsers: CountOverTime[];
  growthOverTime: CountOverTime[];
  growthPerMonth: CountOverTime[];
  growthPerWeek: CountOverTime[];
  monthlyChurnRate: RetentionAndChurnRate[];
  weeklyChurnRate: RetentionAndChurnRate[];
  monthlyRetentionRate: RetentionAndChurnRate[];
  weeklyRetentionRate: RetentionAndChurnRate[];
  weeklyUserBounceRate: RetentionAndChurnRate[];
}

export async function getModelUsageOverTime(): Promise<
  Result<HeliconeStats, string>
> {
  const weeklyActiveUsersQuery = `
  SELECT date_trunc('week'::text, request_created_at) AS time_step,
    count(DISTINCT request_response_rmt.organization_id) AS user_count_step,
    count(request_response_rmt.request_id) AS request_count_step
  FROM request_response_rmt
  GROUP BY (date_trunc('week'::text, request_created_at))
  ORDER BY (date_trunc('week'::text, request_created_at)) DESC;
`;
  const monthlyActiveUsersQuery = `
SELECT date_trunc('month'::text, request_created_at) AS time_step,
  count(DISTINCT request_response_rmt.organization_id) AS user_count_step,
  count(request_response_rmt.request_id) AS request_count_step
FROM request_response_rmt
GROUP BY (date_trunc('month'::text, request_created_at))
ORDER BY (date_trunc('month'::text, request_created_at)) DESC;
`;

  const dailyActiveUsersQuery = `
SELECT date_trunc('day'::text, request_created_at) AS time_step,
  count(DISTINCT request_response_rmt.organization_id) AS user_count_step,
  count(request_response_rmt.request_id) AS request_count_step
FROM request_response_rmt
GROUP BY (date_trunc('day'::text, request_created_at))
ORDER BY (date_trunc('day'::text, request_created_at)) DESC;
`;

  const usersOverTimeQuery = (mode: PostgresMode) =>
      `
  WITH aggregated_data AS (
    SELECT
      date_trunc('day', u.created_at) AS day,
      COUNT(u.id) AS new_users
    FROM
      ${authUsersTable(mode)} u
    GROUP BY
      date_trunc('day', u.created_at)
  )
  SELECT
      all_days.day AS time_step,
      (SUM(COALESCE(aggregated_data.new_users, 0)) OVER (ORDER BY all_days.day))::bigint AS count_step
  FROM
      generate_series(
        (SELECT MIN(day) FROM aggregated_data),
        (SELECT MAX(day) FROM aggregated_data),
        INTERVAL '1 day'
      ) AS all_days(day)
  LEFT JOIN
      aggregated_data ON all_days.day = aggregated_data.day
  ORDER BY
      all_days.day;
`;

  const growthOverTimeQuery = (mode: PostgresMode) =>
      `
SELECT
date_trunc('day', u.created_at) AS time_step,
COUNT(u.id) AS count_step
FROM
  ${authUsersTable(mode)} u
GROUP BY
  date_trunc('day', u.created_at)
ORDER BY
time_step DESC;`;

  const growthPerMonthQuery = (mode: PostgresMode) =>
      `
SELECT
date_trunc('month', u.created_at) AS time_step,
COUNT(u.id) AS count_step
FROM
  ${authUsersTable(mode)} u
GROUP BY
  date_trunc('month', u.created_at)
ORDER BY
time_step DESC;`;

  const growthPerWeekQuery = (mode: PostgresMode) =>
      `
SELECT
date_trunc('week', u.created_at) AS time_step,
COUNT(u.id) AS count_step
FROM
  ${authUsersTable(mode)} u
GROUP BY
  date_trunc('week', u.created_at)
ORDER BY
time_step DESC;`;

  const monthlyRetentionRateQuery = (mode: PostgresMode) =>
      `
SELECT 
    DATE_TRUNC('month', u.created_at) AS time_step,
    COUNT(DISTINCT CASE WHEN u.last_sign_in_at >= DATE_TRUNC('month', u.created_at) + INTERVAL '1 month' THEN u.id END)::float / COUNT(DISTINCT u.id)::float AS rate
FROM
    ${authUsersTable(mode)} u
WHERE
    u.last_sign_in_at - u.created_at > INTERVAL '1 day'
GROUP BY 
    DATE_TRUNC('month', u.created_at)
ORDER BY 
    time_step DESC;
`;

  const weeklyRetentionRateQuery = (mode: PostgresMode) =>
      `
SELECT 
    DATE_TRUNC('week', u.created_at) AS time_step,
    COUNT(DISTINCT CASE WHEN u.last_sign_in_at >= DATE_TRUNC('week', u.created_at) + INTERVAL '1 week' THEN u.id END)::float / COUNT(DISTINCT u.id)::float AS rate
FROM
    ${authUsersTable(mode)} u
WHERE
    u.last_sign_in_at - u.created_at > INTERVAL '1 day'
GROUP BY 
    DATE_TRUNC('week', u.created_at)
ORDER BY 
    time_step DESC;
`;

  const monthlyChurnRateQuery = (mode: PostgresMode) =>
      `
SELECT 
    DATE_TRUNC('month', u.created_at) AS time_step,
    COUNT(DISTINCT CASE WHEN u.last_sign_in_at < DATE_TRUNC('month', u.created_at) + INTERVAL '1 month' THEN u.id END)::float / COUNT(DISTINCT u.id)::float AS rate
FROM
    ${authUsersTable(mode)} u
WHERE
    u.last_sign_in_at - u.created_at > INTERVAL '1 day'
GROUP BY 
    DATE_TRUNC('month', u.created_at)
ORDER BY 
    time_step DESC;
`;

  const weeklyChurnRateQuery = (mode: PostgresMode) =>
      `
SELECT 
    DATE_TRUNC('week', u.created_at) AS time_step,
    COUNT(DISTINCT CASE WHEN u.last_sign_in_at < DATE_TRUNC('week', u.created_at) + INTERVAL '1 week' THEN u.id END)::float / COUNT(DISTINCT u.id)::float AS rate
FROM
    ${authUsersTable(mode)} u
WHERE
    u.last_sign_in_at - u.created_at > INTERVAL '1 day'
GROUP BY 
    DATE_TRUNC('week', u.created_at)
ORDER BY 
    time_step DESC;
`;

  const weeklyUserBounceRateQuery = (mode: PostgresMode) =>
      `
SELECT 
    DATE_TRUNC('week', u.created_at) AS time_step,
    COUNT(DISTINCT CASE WHEN u.last_sign_in_at < DATE_TRUNC('week', u.created_at) + INTERVAL '1 week' THEN u.id END)::float / COUNT(DISTINCT u.id)::float AS rate
FROM
    ${authUsersTable(mode)} u
WHERE 
    u.last_sign_in_at - u.created_at < INTERVAL '1 day'
GROUP BY 
    DATE_TRUNC('week', u.created_at)
ORDER BY 
    time_step DESC;
`;

  // const newUsersOverTimeQuery = `
  // WITH users_with_api_keys AS (

  const [
    { data: integratedUsers, error: integratedUsersError },
    { data: weeklyActiveUsers, error: weeklyActiveUsersError },
    { data: monthlyActiveUsers, error: monthlyActiveUsersError },
    { data: dailyActive, error: dailyActiveError },
    { data: growthOverTime, error: growthOverTimeError },
    { data: growthPerMonth, error: growthPerMonthError },
    { data: growthPerWeek, error: growthPerWeekError },
    { data: monthlyRetentionRate, error: monthlyRetentionRateError },
    { data: weeklyRetentionRate, error: weeklyRetentionRateError },
    { data: monthlyChurnRate, error: monthlyChurnRateError },
    { data: weeklyChurnRate, error: weeklyChurnRateError },
    { data: weeklyUserBounceRate, error: weeklyUserBounceRateError },
  ] = await Promise.all([
    dbExecuteInMode<CountOverTime>((mode) => [
      usersOverTimeQuery(mode),
      [],
    ]),
    dbQueryClickhouse<WeeklyActiveIntegrations>(weeklyActiveUsersQuery, []),
    dbQueryClickhouse<WeeklyActiveIntegrations>(monthlyActiveUsersQuery, []),
    dbQueryClickhouse<WeeklyActiveIntegrations>(dailyActiveUsersQuery, []),
    dbExecuteInMode<CountOverTime>((mode) => [
      growthOverTimeQuery(mode),
      [],
    ]),
    dbExecuteInMode<CountOverTime>((mode) => [
      growthPerMonthQuery(mode),
      [],
    ]),
    dbExecuteInMode<CountOverTime>((mode) => [
      growthPerWeekQuery(mode),
      [],
    ]),
    dbExecuteInMode<RetentionAndChurnRate>((mode) => [
      monthlyRetentionRateQuery(mode),
      [],
    ]),
    dbExecuteInMode<RetentionAndChurnRate>((mode) => [
      weeklyRetentionRateQuery(mode),
      [],
    ]),
    dbExecuteInMode<RetentionAndChurnRate>((mode) => [
      monthlyChurnRateQuery(mode),
      [],
    ]),
    dbExecuteInMode<RetentionAndChurnRate>((mode) => [
      weeklyChurnRateQuery(mode),
      [],
    ]),
    dbExecuteInMode<RetentionAndChurnRate>((mode) => [
      weeklyUserBounceRateQuery(mode),
      [],
    ]),
  ]);

  if (integratedUsersError !== null) {
    return { data: null, error: integratedUsersError };
  }

  if (weeklyActiveUsersError !== null) {
    return { data: null, error: weeklyActiveUsersError };
  }

  if (monthlyActiveUsersError !== null) {
    return { data: null, error: monthlyActiveUsersError };
  }

  if (dailyActiveError !== null) {
    return { data: null, error: dailyActiveError };
  }

  if (growthOverTimeError !== null) {
    return { data: null, error: growthOverTimeError };
  }

  if (growthPerMonthError !== null) {
    return { data: null, error: growthPerMonthError };
  }

  if (growthPerWeekError !== null) {
    return { data: null, error: growthPerWeekError };
  }

  if (monthlyRetentionRateError !== null) {
    return { data: null, error: monthlyRetentionRateError };
  }

  if (weeklyRetentionRateError !== null) {
    return { data: null, error: weeklyRetentionRateError };
  }

  if (monthlyChurnRateError !== null) {
    return { data: null, error: monthlyChurnRateError };
  }

  if (weeklyChurnRateError !== null) {
    return { data: null, error: weeklyChurnRateError };
  }

  if (weeklyUserBounceRateError !== null) {
    return { data: null, error: weeklyUserBounceRateError };
  }

  return {
    data: {
      weeklyActiveUsers: weeklyActiveUsers!.map((d) => ({
        ...d,
        time_step: new Date(d.time_step),
      })),
      monthlyActiveUsers: monthlyActiveUsers!.map((d) => ({
        ...d,
        time_step: new Date(d.time_step),
      })),
      integratedUsers: integratedUsers!.map((d) => ({
        ...d,
        time_step: new Date(d.time_step),
      })),
      dailyActiveUsers: dailyActive!.map((d) => ({
        ...d,
        time_step: new Date(d.time_step),
      })),
      growthOverTime: growthOverTime!.map((d) => ({
        ...d,
        time_step: new Date(d.time_step),
      })),
      growthPerMonth: growthPerMonth!.map((d) => ({
        ...d,
        time_step: new Date(d.time_step),
      })),
      growthPerWeek: growthPerWeek!.map((d) => ({
        ...d,
        time_step: new Date(d.time_step),
      })),
      monthlyRetentionRate: monthlyRetentionRate!.map((d) => ({
        ...d,
        time_step: new Date(d.time_step),
      })),
      weeklyRetentionRate: weeklyRetentionRate!.map((d) => ({
        ...d,
        time_step: new Date(d.time_step),
      })),
      monthlyChurnRate: monthlyChurnRate!.map((d) => ({
        ...d,
        time_step: new Date(d.time_step),
      })),
      weeklyChurnRate: weeklyChurnRate!.map((d) => ({
        ...d,
        time_step: new Date(d.time_step),
      })),
      weeklyUserBounceRate: weeklyUserBounceRate!.map((d) => ({
        ...d,
        time_step: new Date(d.time_step),
      })),
    },
    error: null,
  };
}

async function handler({
  req,
  res,
}: {
  req: NextApiRequest;
  res: NextApiResponse<Result<HeliconeStats, string>>;
}) {
  if (req.method !== "GET") {
    res.status(405).json({ error: "Method not allowed", data: null });
    return;
  }
  // Internal business metrics: platform admins only. Must not be cached by a
  // shared CDN, or the admin's response would be served to everyone.
  res.setHeader("Cache-Control", "private, no-store");

  res.status(200).json(await getModelUsageOverTime());
}

export default withAdminAuth(handler);
