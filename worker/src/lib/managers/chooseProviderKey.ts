/**
 * ProviderKeysManager's key choice, extracted verbatim so Experiential's
 * AI-gateway sidecar chooses keys exactly as the worker does. With a cuid the
 * provider is not checked (kept on purpose: ai-gateway-design.md 1.12).
 */
import { ModelProviderName } from "@helicone-package/cost/models/providers";
import { ProviderKey } from "../db/ProviderKeysStore";

export function chooseProviderKey(
  keys: ProviderKey[],
  provider: ModelProviderName,
  providerModelId: string,
  keyCuid?: string
): ProviderKey | null {
  // Filter out null sentinel keys (empty decrypted_provider_key)
  const validKeys = keys.filter((key) => key.decrypted_provider_key !== "");

  if (keyCuid) {
    const cuidKey = validKeys.filter((key) => key.cuid === keyCuid);
    if (cuidKey.length === 0) {
      return null;
    }
    return cuidKey[0];
  }
  let filteredKeys = validKeys.filter((key) => key.provider === provider);

  // For Azure OpenAI, filter by heliconeModelId
  filteredKeys = filteredKeys.filter((key) => {
    if (key.config && typeof key.config === "object" && key.config !== null) {
      const config = key.config as { heliconeModelId?: string };
      if (config.heliconeModelId) {
        return config.heliconeModelId === providerModelId;
      }
    }
    return true;
  });

  if (filteredKeys.length === 0) {
    return null;
  }

  return filteredKeys[0];
}
