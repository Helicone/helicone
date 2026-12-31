/**
 * Zai model registry aggregation
 * Combines all models and endpoints from Zai
 */

import type { ModelConfig, ModelProviderConfig } from "../../types";
import { models as protofaceModels } from "./glm-5.3/models";
import { endpoints as protofaceEndpoints } from "./glm-5.3/endpoints";

// Import models and endpoints
import { models as glm4Models } from "./glm-4/models";
import { endpoints as glm4Endpoints } from "./glm-4/endpoints";

// Aggregate models
export const zaiModels = {
  ...protofaceModels,
  ...glm4Models
} satisfies Record<string, ModelConfig>;

// Aggregate endpoints
export const zaiEndpointConfig = {
  ...protofaceEndpoints,
  ...glm4Endpoints
} satisfies Record<string, ModelProviderConfig>;
