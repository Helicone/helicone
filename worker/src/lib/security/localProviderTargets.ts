/**
 * The gateway path's preview-only allowance for a loopback provider origin.
 */

// A local provider origin (a mock on the pod's loopback) the gateway path may
// target in a preview, where no real provider is reachable: only with
// ALLOW_LOCAL_PROVIDER_TARGETS=1, only in these environments, never in production.
const LOCAL_TARGET_ORIGIN = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;
const LOCAL_TARGET_ENVIRONMENTS = new Set(["development", "preview", "test"]);

export type LocalTargetEnv = Pick<Env, "ENVIRONMENT"> & {
  ALLOW_LOCAL_PROVIDER_TARGETS?: string;
};

/**
 * Whether ``origin`` is a loopback provider the gateway may call here.
 *
 * The provider allowlist accepts plain http only for ``http://127.0.0.1:<port>/vN``
 * (the openai proxy's local mock), while the gateway authorizes the target's
 * ORIGIN, so no local target passed and live failover could not be exercised
 * on a preview. Off unless ``ALLOW_LOCAL_PROVIDER_TARGETS`` is exactly "1" AND
 * ``ENVIRONMENT`` is a non-production environment; a production worker never
 * matches, whatever its flag says (the flag there is logged and ignored).
 */
export function localProviderTargetAllowed(
  env: LocalTargetEnv | undefined,
  origin: string
): boolean {
  if (env?.ALLOW_LOCAL_PROVIDER_TARGETS !== "1") {
    return false;
  }
  if (!LOCAL_TARGET_ENVIRONMENTS.has(env.ENVIRONMENT ?? "")) {
    console.error(
      `ALLOW_LOCAL_PROVIDER_TARGETS ignored in environment "${env.ENVIRONMENT ?? ""}"`
    );
    return false;
  }
  return LOCAL_TARGET_ORIGIN.test(origin);
}

