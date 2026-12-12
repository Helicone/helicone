/**
 * Preview only: point every AI Gateway endpoint URL at a loopback mock.
 *
 * ``EXPERIENTIAL_PREVIEW_PROVIDER_ORIGIN`` (for example
 * ``http://127.0.0.1:18080``) applies only where a local provider target is
 * allowed at all (ALLOW_LOCAL_PROVIDER_TARGETS=1 in development, preview or
 * test; localProviderTargets.ts). Anywhere else it is ignored and URLs stay
 * the providers' own. Used by the parity proof that runs the same requests
 * through Helicone's worker and Experiential's AI gateway against one mock.
 */
import { setPreviewProviderOrigin } from "@helicone-package/cost/models/provider-helpers";
import {
  LocalTargetEnv,
  localProviderTargetAllowed,
} from "./localProviderTargets";

export type PreviewOriginEnv = LocalTargetEnv & {
  EXPERIENTIAL_PREVIEW_PROVIDER_ORIGIN?: string;
};

export function configurePreviewProviderOrigin(env: PreviewOriginEnv): void {
  const origin = env.EXPERIENTIAL_PREVIEW_PROVIDER_ORIGIN;
  if (origin && localProviderTargetAllowed(env, origin)) {
    setPreviewProviderOrigin(origin);
  } else {
    setPreviewProviderOrigin(null);
  }
}
