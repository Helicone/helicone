/**
 * SafeSlice model registry aggregation
 * Combines all models and endpoints from subdirectories
 */

import type { ModelConfig, ModelProviderConfig } from "../../types";

import { models as safesliceV2Models } from "./safeslice-v2/models";
import { endpoints as safesliceV2Endpoints } from "./safeslice-v2/endpoints";

export const safesliceModels = {
  ...safesliceV2Models,
} satisfies Record<string, ModelConfig>;

export const safesliceEndpointConfig = {
  ...safesliceV2Endpoints,
} satisfies Record<string, ModelProviderConfig>;
