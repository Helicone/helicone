/**
 * Where the US alert and report crons run (the Helicone infrastructure move).
 *
 * The minute alert cron and the Monday report cron read ClickHouse. After the
 * move US logs land in Experiential's ClickHouse, whose logins admit only an
 * IP allowlist, and a Cloudflare worker has no fixed egress. So in production
 * the US half of those two crons runs from this same worker code on
 * Experiential's cluster (with CLICKHOUSE_BACKEND=experiential), and the
 * Cloudflare worker stops running it. EU stays on Helicone: its half keeps
 * running on Cloudflare against EU's own ClickHouse in every mode.
 *
 * ALERT_REPORT_CRONS:
 *   here     (default, unset) today's behaviour: every cron, US and EU.
 *   skip     the Cloudflare worker during the move: everything but the US
 *            alert and US report crons.
 *   us_only  the instance on Experiential's cluster: only the US alert and US
 *            report crons; no Loops sync, no key refresh, no EU.
 */

export type AlertReportCronsMode = "here" | "skip" | "us_only";

export type CronJob =
  | "loops_users" // updateLoopUsers, before any cron today
  | "us_reports"
  | "eu_reports"
  | "us_alerts"
  | "eu_alerts"
  | "keys" // provider and API key refresh, US and EU
  | "unknown_cron";

export const ALERT_CRON = "* * * * *";
export const REPORT_CRON = "0 10 * * mon";
export const HOURLY_CRON = "0 * * * *";
export const KEYS_CRON = "*/5 * * * *";

export function alertReportCronsMode(env: object): AlertReportCronsMode {
  const value: unknown = Reflect.get(env, "ALERT_REPORT_CRONS");
  const mode = value === undefined || value === "" ? "here" : value;
  if (mode !== "here" && mode !== "skip" && mode !== "us_only") {
    throw new Error(`Unknown ALERT_REPORT_CRONS: ${String(mode)}`);
  }
  return mode;
}

/** The jobs one cron tick runs, in order, under `mode`. */
export function cronJobs(cron: string, mode: AlertReportCronsMode): CronJob[] {
  let jobs: CronJob[];
  switch (cron) {
    case HOURLY_CRON:
      jobs = [];
      break;
    case REPORT_CRON:
      jobs = ["us_reports", "eu_reports"];
      break;
    case ALERT_CRON:
      jobs = ["us_alerts", "eu_alerts"];
      break;
    case KEYS_CRON:
      jobs = ["keys"];
      break;
    default:
      jobs = ["unknown_cron"];
  }
  switch (mode) {
    case "here":
      return ["loops_users", ...jobs];
    case "skip":
      return [
        "loops_users",
        ...jobs.filter((job) => job !== "us_alerts" && job !== "us_reports"),
      ];
    case "us_only":
      return jobs.filter(
        (job) =>
          job === "us_alerts" || job === "us_reports" || job === "unknown_cron"
      );
  }
}

/**
 * The US ClickHouse connection for the alert and report crons: the worker's
 * CLICKHOUSE_* plus the backend switch, read by name (not Cloudflare vars).
 */
export function usCronClickhouseEnv(env: {
  CLICKHOUSE_HOST: string;
  CLICKHOUSE_USER: string;
  CLICKHOUSE_PASSWORD: string;
}) {
  const read = (name: string): string | undefined => {
    const value: unknown = Reflect.get(env, name);
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  return {
    CLICKHOUSE_HOST: env.CLICKHOUSE_HOST,
    CLICKHOUSE_USER: env.CLICKHOUSE_USER,
    CLICKHOUSE_PASSWORD: env.CLICKHOUSE_PASSWORD,
    CLICKHOUSE_BACKEND: read("CLICKHOUSE_BACKEND"),
    CLICKHOUSE_COMPAT_DATABASE: read("CLICKHOUSE_COMPAT_DATABASE"),
  };
}
