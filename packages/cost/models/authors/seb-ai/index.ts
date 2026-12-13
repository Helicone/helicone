// Seb AI model registry aggregation
// Combines all models and endpoints from Seb AI
import type { ModelConfig, ModelProviderConfig } from "../../types";
import { models as sebAIS1Models } from "./seb-ai-s1/models";
import { endpoints as sebAIS1Endpoints } from "./seb-ai-s1/endpoints";
import { models as sebAIS2Models } from "./seb-ai-s2/models";
import { endpoints as sebAIS2Endpoints } from "./seb-ai-s2/endpoints";
import { models as sebAICoderModels } from "./seb-ai-coder/models";
import { endpoints as sebAICoderEndpoints } from "./seb-ai-coder/endpoints";
import { models as sebAIS3Models } from "./seb-ai-s3/models";
import { endpoints as sebAIS3Endpoints } from "./seb-ai-s3/endpoints";
import { models as sebAIS4Models } from "./seb-ai-s4/models";
import { endpoints as sebAIS4Endpoints } from "./seb-ai-s4/endpoints";

export const sebaiModels = {
  ...sebAIS1Models,
  ...sebAIS2Models,
  ...sebAICoderModels,
  ...sebAIS3Models,
  ...sebAIS4Models,
} satisfies Record<string, ModelConfig>;

export const sebaiEndpointConfig = {
  ...sebAIS1Endpoints,
  ...sebAIS2Endpoints,
  ...sebAICoderEndpoints,
  ...sebAIS3Endpoints,
  ...sebAIS4Endpoints,
} satisfies Record<string, ModelProviderConfig>;
