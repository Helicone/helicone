import { describe, expect, it } from "@jest/globals";
import {
  dbProviderToProvider,
  getProvider,
  heliconeProviderToModelProviderName,
} from "../../cost/models/provider-helpers";
import { getUsageProcessor } from "../../cost/usage/getUsageProcessor";
import { OpenAIUsageProcessor } from "../../cost/usage/openAIUsageProcessor";

describe("provider-helpers", () => {
  describe("heliconeProviderToModelProviderName", () => {
    it("maps UNCENSOREDLABS and uncensoredlabs to uncensoredlabs", () => {
      expect(heliconeProviderToModelProviderName("UNCENSOREDLABS")).toBe(
        "uncensoredlabs",
      );
      expect(heliconeProviderToModelProviderName("uncensoredlabs")).toBe(
        "uncensoredlabs",
      );
    });
  });

  describe("dbProviderToProvider", () => {
    it("maps UncensoredLabs database provider names to uncensoredlabs", () => {
      expect(dbProviderToProvider("uncensoredlabs")).toBe("uncensoredlabs");
      expect(dbProviderToProvider("UncensoredLabs")).toBe("uncensoredlabs");
    });
  });

  describe("UncensoredLabs provider registration", () => {
    it("resolves provider definition and OpenAI usage processor", () => {
      const result = getProvider("uncensoredlabs");
      expect(result.error).toBeNull();
      expect(result.data?.displayName).toBe("UncensoredLabs");
      expect(result.data?.baseUrl).toBe("https://uncensoredlabs.dev/v1");
      expect(result.data?.buildUrl({} as any, {} as any)).toBe(
        "https://uncensoredlabs.dev/v1/chat/completions",
      );
      expect(getUsageProcessor("uncensoredlabs")).toBeInstanceOf(
        OpenAIUsageProcessor,
      );
    });
  });
});
