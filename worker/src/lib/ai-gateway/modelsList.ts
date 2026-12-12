import { registry } from "@helicone-package/cost/models/registry";

/**
 * GET /v1/models: the registry's routable models in OpenAI's list shape.
 * Shared with Experiential's AI-gateway sidecar.
 */
export function aiGatewayModelsResponse(): Response {
  try {
    const allModelsResult = registry.getAllModelsWithIds();
    if (allModelsResult.error) {
      return new Response(
        JSON.stringify({
          error: {
            message: "Failed to fetch models from registry",
            type: "internal_error",
          },
        }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    interface OAIModel {
      id: string;
      object: "model";
      created: number;
      owned_by: string;
    }

    const dateToUnixTimestamp = (dateString?: string): number => {
      if (!dateString) {
        return Math.floor(new Date("2024-01-01").getTime() / 1000);
      }
      return Math.floor(new Date(dateString).getTime() / 1000);
    };

    const oaiModels: OAIModel[] = [];

    for (const [modelId, modelConfig] of Object.entries(
      allModelsResult.data!
    )) {
      const endpointsResult = registry.getEndpointsByModel(modelId);
      if (
        !endpointsResult.data ||
        endpointsResult.data.length === 0 ||
        endpointsResult.error
      ) {
        continue;
      }

      const allEndpointsRequireExplicitRouting = endpointsResult.data.every(
        (ep: any) => ep.modelConfig.requireExplicitRouting === true
      );
      if (allEndpointsRequireExplicitRouting) {
        continue;
      }

      oaiModels.push({
        id: modelId,
        object: "model",
        created: dateToUnixTimestamp((modelConfig as any).created),
        owned_by: (modelConfig as any).author,
      });
    }

    return new Response(
      JSON.stringify({
        object: "list",
        data: oaiModels,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  } catch (error) {
    console.error("Error fetching models:", error);
    return new Response(
      JSON.stringify({
        error: {
          message: "Internal server error while fetching models",
          type: "internal_error",
        },
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
}
