/**
 * Token accounting shared by jawn's log handlers and the worker's Experiential
 * log sink: the registry's structured usage (ModelUsage) wins, the legacy body
 * processors' usage is the fallback. Moved here from jawn's HandlerContext so the
 * worker computes exactly the numbers jawn wrote to request_response_rmt.
 */
import type { ModelUsage } from "./types";

export type LegacyTokenUsage = {
  promptTokens?: number;
  promptCacheWriteTokens?: number;
  promptCacheReadTokens?: number;
  promptAudioTokens?: number;
  completionTokens?: number;
  completionAudioTokens?: number;
  reasoningTokens?: number;
};

export function getPromptTokens(
  modelUsage: ModelUsage | undefined,
  legacyUsage: LegacyTokenUsage,
): number | null {
  if (modelUsage) {
    const modalityInput =
      (modelUsage.audio?.input ?? 0) +
      (modelUsage.image?.input ?? 0) +
      (modelUsage.video?.input ?? 0) +
      (modelUsage.file?.input ?? 0);
    if (modelUsage.input > 0 || modalityInput > 0) {
      return modelUsage.input + modalityInput;
    }
  }
  return legacyUsage.promptTokens ?? null;
}

export function getCompletionTokens(
  modelUsage: ModelUsage | undefined,
  legacyUsage: LegacyTokenUsage,
): number | null {
  if (modelUsage) {
    const modalityOutput =
      (modelUsage.audio?.output ?? 0) +
      (modelUsage.image?.output ?? 0) +
      (modelUsage.video?.output ?? 0) +
      (modelUsage.file?.output ?? 0);
    // Note: reasoning/thinking tokens are now tracked separately and NOT included in completion tokens
    if (modelUsage.output > 0 || modalityOutput > 0) {
      return modelUsage.output + modalityOutput;
    }
  }
  return legacyUsage.completionTokens ?? null;
}

export function getPromptCacheWriteTokens(
  modelUsage: ModelUsage | undefined,
  legacyUsage: LegacyTokenUsage,
): number | null {
  const cacheDetails = modelUsage?.cacheDetails;
  if (cacheDetails) {
    const write5m = cacheDetails.write5m ?? 0;
    const write1h = cacheDetails.write1h ?? 0;
    return write5m + write1h;
  }
  return legacyUsage.promptCacheWriteTokens ?? null;
}

export function getPromptCacheReadTokens(
  modelUsage: ModelUsage | undefined,
  legacyUsage: LegacyTokenUsage,
): number | null {
  if (modelUsage) {
    const textCached = modelUsage.cacheDetails?.cachedInput ?? 0;
    const modalityCached =
      (modelUsage.audio?.cachedInput ?? 0) +
      (modelUsage.image?.cachedInput ?? 0) +
      (modelUsage.video?.cachedInput ?? 0) +
      (modelUsage.file?.cachedInput ?? 0);
    if (textCached > 0 || modalityCached > 0) {
      return textCached + modalityCached;
    }
  }
  return legacyUsage.promptCacheReadTokens ?? null;
}

export function getPromptAudioTokens(
  modelUsage: ModelUsage | undefined,
  legacyUsage: LegacyTokenUsage,
): number | null {
  if (modelUsage?.audio?.input) {
    return modelUsage.audio.input;
  }
  return legacyUsage.promptAudioTokens ?? null;
}

export function getCompletionAudioTokens(
  modelUsage: ModelUsage | undefined,
  legacyUsage: LegacyTokenUsage,
): number | null {
  if (modelUsage?.audio?.output) {
    return modelUsage.audio.output;
  }
  return legacyUsage.completionAudioTokens ?? null;
}

export function getReasoningTokens(
  modelUsage: ModelUsage | undefined,
): number | null {
  if (modelUsage?.thinking !== undefined && modelUsage.thinking > 0) {
    return modelUsage.thinking;
  }
  return null;
}
