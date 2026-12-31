/**
 * MoonshotAI model registry aggregation
 * Combines all models and endpoints from subdirectories
 */

import type { ModelConfig, ModelProviderConfig } from "../../types";
import { models as protofaceModels } from "./kimi-k3.1-pro/models";
import { endpoints as protofaceEndpoints } from "./kimi-k3.1-pro/endpoints";

// Import models
import { models as kimiK2Models } from "./kimi-k2/models";
import { models as kimiK25Models } from "./kimi-k2.5/models";

// Import endpoints
import { endpoints as kimiK2Endpoints } from "./kimi-k2/endpoints";
import { endpoints as kimiK25Endpoints } from "./kimi-k2.5/endpoints";

// Aggregate models
export const moonshotaiModels = {
  ...protofaceModels,
  ...kimiK2Models,
  ...kimiK25Models,
} satisfies Record<string, ModelConfig>;

// Aggregate endpoints
export const moonshotaiEndpointConfig = {
  ...protofaceEndpoints,
  ...kimiK2Endpoints,
  ...kimiK25Endpoints,
} satisfies Record<string, ModelProviderConfig>;
