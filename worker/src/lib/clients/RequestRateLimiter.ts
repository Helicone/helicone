import { AuthParams } from "../dbLogger/DBLoggable";
import { StateClient, StateEnv } from "../experiential/stateClient";
import { Result, err, ok } from "../util/results";

export class RateLimiter {
  constructor(
    private rateLimiter: Env["RATE_LIMITER"],
    private authParams: AuthParams,
    private state?: StateEnv
  ) {}

  async checkRateLimit(tier: string): Promise<
    Result<
      {
        isRateLimited: boolean;
        shouldLogInDB: boolean;
        rlIncrementDB: number;
      },
      string
    >
  > {
    // EXPERIENTIAL_TIER_LIMIT_MODE=experiential: the same sliding log on
    // Experiential's MemoryDB (state_service.py TIER_SCRIPT); the object is the
    // fallback when Experiential does not answer.
    if (this.state?.tierMode === "experiential") {
      try {
        const limited = await new StateClient(this.state).tier(
          this.authParams.organizationId,
          60,
          getRPMFromTier(tier),
          Date.now()
        );
        return ok({
          isRateLimited: limited,
          shouldLogInDB: false,
          rlIncrementDB: 0,
        });
      } catch (error) {
        console.error("[cf-state] tier check failed; using the object", error);
      }
    }
    try {
      const rateLimiterId = this.rateLimiter.idFromName(
        this.authParams.organizationId
      );

      const rateLimiter = this.rateLimiter.get(rateLimiterId);

      const rateLimitRes = await rateLimiter.fetch(
        "https://www.this_does_matter.helicone.ai",
        {
          method: "POST",
          body: JSON.stringify({
            windowSizeSeconds: 60,
            maxCount: getRPMFromTier(tier),
          }),
          headers: {
            "content-type": "application/json",
          },
        }
      );

      return ok(
        (await rateLimitRes.json()) as {
          isRateLimited: boolean;
          shouldLogInDB: boolean;
          rlIncrementDB: number;
        }
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (error: any) {
      return err(JSON.stringify(error));
    }
  }
}

function getRPMFromTier(tier: string): number {
  if (!tier || typeof tier !== "string") {
    return 60;
  } else if (tier.startsWith("enterprise")) {
    return 520;
  } else if (tier.startsWith("team")) {
    return 240;
  } else if (tier.startsWith("pro")) {
    return 120;
  } else if (tier.startsWith("growth")) {
    return 60;
  } else {
    return 60;
  }
}
