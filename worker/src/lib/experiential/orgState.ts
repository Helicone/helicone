import { StateClient, StateEnv, stateEnv } from "./stateClient";
import { responseCacheStore } from "./cacheStores";
import { stateEnvForOrg } from "./orgCutover";

/**
 * The state settings, cache store and bucket routing of one request, per
 * organization (resolved after authentication, at most once each per org).
 */
export function orgStateResolver<R>(
  env: Env,
  ctx: ExecutionContext,
  routing: (settings: StateEnv, ctx: ExecutionContext) => R
) {
  const base = stateEnv(env);
  const settings = new Map<string, Promise<StateEnv>>();
  const stores = new Map<string, Promise<ReturnType<typeof responseCacheStore>>>();
  const settingsFor = (orgId: string) => {
    let hit = settings.get(orgId);
    if (!hit) {
      hit = stateEnvForOrg(env, base, orgId);
      settings.set(orgId, hit);
    }
    return hit;
  };
  return {
    settings: settingsFor,
    cacheStore: (orgId: string) => {
      let hit = stores.get(orgId);
      if (!hit) {
        hit = settingsFor(orgId).then((s) =>
          responseCacheStore(env.CACHE_KV, s.cacheMode, new StateClient(s), (work) =>
            ctx.waitUntil(work)
          )
        );
        stores.set(orgId, hit);
      }
      return hit;
    },
    bucketRouting: async (orgId: string) =>
      routing(await settingsFor(orgId), ctx),
  };
}

