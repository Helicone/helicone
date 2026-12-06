import { ModelDetailsMap, ModelRow } from "../interfaces/Cost";
import { anthropicProvider } from "./anthropic";
import { costs as avianCosts } from "./avian";
import { costs as awsBedrockCosts } from "./aws/awsBedrock";
import { costs as awsNovaCosts } from "./aws/awsNova";
import { costs as azureCosts } from "./azure";
import { costs as llamaCosts } from "./llama";
import { costs as nvidiaCosts } from "./nvidia";
import { costs as cohereCosts } from "./cohere";
import { costs as deepseekCosts } from "./deepseek";
import { costs as fireworksAICosts } from "./fireworks";
import { costs as groqCosts } from "./groq";
import { costs as inferenceNetCosts } from "./inference-net";
import { costs as mistralCosts } from "./mistral";
import { costs as nebiusCosts } from "./nebius";
import { costs as novitaCosts } from "./novita";
import { openAIProvider } from "./openai";
import { costs as fineTunedOpenAICosts } from "./openai/fine-tuned-models";
import { costs as openRouterCosts } from "./openrouter";
import { costs as perplexityCosts } from "./perplexity";
import { costs as qstashCosts } from "./qstash";
import { costs as togetherAIChatCosts } from "./togetherai/chat";
import { costs as togetherAIChatLlamaCosts } from "./togetherai/chat/llama";
import {
  costs as togetherAICompletionCosts,
  costs as togetherAICompletionLlamaCosts,
} from "./togetherai/completion";
import { costs as xCosts } from "./x";
import { googleProvider } from "./google";
import { costs as vercelCosts } from "./vercel";

// Matches both standard api.openai.com and US data residency us.api.openai.com
const openAiPattern = /^https:\/\/(us\.)?api\.openai\.com(\/|$)/;
const anthropicPattern = /^https:\/\/api\.anthropic\.com(\/|$)/;
// The subdomain label excludes "/" so a dotless host cannot borrow an Azure
// suffix from the path ("https://intranet/.openai.azure.com").
export const azurePattern =
  /^(https?:\/\/)?([^./]*\.)?(openai\.azure\.com|azure-api\.net|cognitiveservices\.azure\.com|services\.ai\.azure\.com)(\/.*)?$/;
const llamaApiPattern = /^https:\/\/api\.llama\.com(\/|$)/;
const nvidiaApiPattern = /^https:\/\/integrate\.api\.nvidia\.com(\/|$)/;
const localProxyPattern = /^http:\/\/127\.0\.0\.1:\d+\/v\d+\/?$/;
const heliconeProxyPattern = /^https:\/\/oai\.hconeai\.com(\/|$)/;
const heliconeInferencePattern = /^https:\/\/inference\.helicone\.ai(\/|$)/;
const amdbartekPattern = /^https:\/\/([a-z0-9-]+\.)+amdbartek\.dev(\/|$)/;
const anyscalePattern = /^https:\/\/api\.endpoints\.anyscale\.com(\/|$)/;
const cloudflareAiGatewayPattern =
  /^https:\/\/gateway\.ai\.cloudflare\.com(\/|$)/;
const twoYFV = /^https:\/\/api\.2yfv\.com(\/|$)/;
const togetherPattern = /^https:\/\/api\.together\.xyz(\/|$)/;
const lemonFox = /^https:\/\/api\.lemonfox\.ai(\/|$)/;
const fireworks = /^https:\/\/api\.fireworks\.ai(\/|$)/;
const perplexity = /^https:\/\/api\.perplexity\.ai(\/|$)/;
const googleapis = /^https:\/\/([a-z0-9-]+\.)*googleapis\.com(\/|$)/;
// openrouter.ai or api.openrouter.ai
const openRouter = /^https:\/\/(api\.)?openrouter\.ai(\/|$)/;
//api.wisdominanutshell.academy
const wisdomInANutshell = /^https:\/\/api\.wisdominanutshell\.academy(\/|$)/;
// api.groq.com
const groq = /^https:\/\/api\.groq\.com(\/|$)/;
// cohere.ai
const cohere = /^https:\/\/api\.cohere\.ai(\/|$)/;
// api.mistral.ai
const mistral = /^https:\/\/api\.mistral\.ai(\/|$)/;
// https://api.deepinfra.com
const deepinfra = /^https:\/\/api\.deepinfra\.com(\/|$)/;
//https://qstash.upstash.io/llm
const qstash = /^https:\/\/qstash\.upstash\.io(\/|$)/;
//https://www.firecrawl.dev/
const firecrawl = /^https:\/\/api\.firecrawl\.dev(\/|$)/;
// https://bedrock-runtime.{some-region}.amazonaws.com/{something-after}
const awsBedrock =
  /^https:\/\/bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com(\/|$)/;
// https://bedrock-runtime.{some-region}.amazonaws.com/{something-after} same runtime
const awsNova = /^https:\/\/bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com(\/|$)/;
// https://api.deepseek.com
const deepseek = /^https:\/\/api\.deepseek\.com(\/|$)/;
// https://api.x.ai
const x = /^https:\/\/api\.x\.ai(\/|$)/;
const avianPattern = /^https:\/\/api\.avian\.io(\/|$)/;

//https://api.tokenfactory.nebius.com
const nebius = /^https:\/\/api\.tokenfactory\.nebius\.com(\/|$)/;

// https://ai-gateway.vercel.sh
const vercelGateway = /^https:\/\/ai-gateway\.vercel\.sh(\/|$)/;

// https://api.novita.ai
const novita = /^https:\/\/api\.novita\.ai(\/|$)/;

// api.openpipe.ai
const openpipe = /^https:\/\/api\.openpipe\.ai(\/|$)/;

// llm.chutes.com and chutes.com
const chutes = /^https:\/\/(llm\.)?chutes\.com(\/|$)/;

// https://api.cerebras.ai
const cerebras = /^https:\/\/api\.cerebras\.ai(\/|$)/;

// https://inference.canopywave.io
const canopywave = /^https:\/\/inference\.canopywave\.io(\/|$)/;

// https://api.inference.net and https://us.api.inference.net
const inferenceNet = /^https:\/\/(us\.)?api\.inference\.net(\/|$)/;

export const providersNames = [
  "OPENAI",
  "ANTHROPIC",
  "AZURE",
  "LOCAL",
  "HELICONE",
  "AMDBARTEK",
  "ANYSCALE",
  "CLOUDFLARE",
  "2YFV",
  "TOGETHER",
  "LEMONFOX",
  "FIREWORKS",
  "PERPLEXITY",
  "GOOGLE",
  "OPENROUTER",
  "WISDOMINANUTSHELL",
  "GROQ",
  "COHERE",
  "MISTRAL",
  "DEEPINFRA",
  "QSTASH",
  "FIRECRAWL",
  "AWS",
  "BEDROCK",
  "DEEPSEEK",
  "X",
  "AVIAN",
  "NEBIUS",
  "NOVITA",
  "OPENPIPE",
  "CHUTES",
  "LLAMA",
  "NVIDIA",
  "VERCEL",
  "CEREBRAS",
  "BASETEN",
  "CANOPYWAVE",
  "INFERENCE_NET",
] as const;

export type ProviderName = (typeof providersNames)[number];

export type ModelNames = (typeof modelNames)[number];

export const providers: {
  pattern: RegExp;
  provider: ProviderName;
  costs?: ModelRow[];
  modelDetails?: ModelDetailsMap;
}[] = [
  {
    pattern: openAiPattern,
    provider: "OPENAI",
    costs: [...openAIProvider.costs, ...fineTunedOpenAICosts],
    modelDetails: openAIProvider.modelDetails,
  },
  {
    pattern: anthropicPattern,
    provider: "ANTHROPIC",
    costs: anthropicProvider.costs,
    modelDetails: anthropicProvider.modelDetails,
  },
  {
    pattern: llamaApiPattern,
    provider: "LLAMA",
    costs: llamaCosts,
  },
  {
    pattern: nvidiaApiPattern,
    provider: "NVIDIA",
    costs: nvidiaCosts,
  },
  {
    pattern: azurePattern,
    provider: "AZURE",
    costs: [...azureCosts, ...openAIProvider.costs],
  },
  {
    pattern: nebius,
    provider: "NEBIUS",
    costs: nebiusCosts,
  },
  {
    pattern: localProxyPattern,
    provider: "LOCAL",
  },
  {
    pattern: heliconeProxyPattern,
    provider: "HELICONE",
  },
  {
    pattern: heliconeInferencePattern,
    provider: "HELICONE",
  },
  {
    pattern: amdbartekPattern,
    provider: "AMDBARTEK",
  },
  {
    pattern: anyscalePattern,
    provider: "ANYSCALE",
  },
  {
    pattern: cloudflareAiGatewayPattern,
    provider: "CLOUDFLARE",
  },
  {
    pattern: x,
    provider: "X",
    costs: xCosts,
  },
  {
    pattern: twoYFV,
    provider: "2YFV",
  },
  {
    pattern: togetherPattern,
    provider: "TOGETHER",
    costs: [
      ...togetherAIChatCosts,
      ...togetherAIChatLlamaCosts,
      ...togetherAICompletionCosts,
      ...togetherAICompletionLlamaCosts,
    ],
  },
  {
    pattern: lemonFox,
    provider: "LEMONFOX",
  },
  {
    pattern: fireworks,
    provider: "FIREWORKS",
    costs: fireworksAICosts,
  },
  {
    pattern: perplexity,
    provider: "PERPLEXITY",
    costs: perplexityCosts,
  },
  {
    pattern: googleapis,
    provider: "GOOGLE",
    costs: googleProvider.costs,
    modelDetails: googleProvider.modelDetails,
  },
  {
    pattern: openRouter,
    provider: "OPENROUTER",
    costs: openRouterCosts,
  },
  {
    pattern: wisdomInANutshell,
    provider: "WISDOMINANUTSHELL",
  },
  {
    pattern: groq,
    provider: "GROQ",
    costs: groqCosts,
  },
  {
    pattern: cohere,
    provider: "COHERE",
    costs: cohereCosts,
  },
  {
    pattern: mistral,
    provider: "MISTRAL",
    costs: mistralCosts,
  },
  {
    pattern: deepinfra,
    provider: "DEEPINFRA",
  },
  {
    pattern: qstash,
    provider: "QSTASH",
    costs: qstashCosts,
  },
  {
    pattern: firecrawl,
    provider: "FIRECRAWL",
  },
  {
    pattern: awsBedrock,
    provider: "AWS",
    costs: [...awsBedrockCosts, ...awsNovaCosts],
  },
  {
    pattern: awsBedrock,
    provider: "BEDROCK",
    costs: awsBedrockCosts,
  },
  {
    pattern: deepseek,
    provider: "DEEPSEEK",
    costs: deepseekCosts,
  },
  {
    pattern: avianPattern,
    provider: "AVIAN",
    costs: avianCosts,
  },
  {
    pattern: novita,
    provider: "NOVITA",
    costs: novitaCosts,
  },
  {
    pattern: openpipe,
    provider: "OPENPIPE",
    costs: [],
  },
  {
    pattern: chutes,
    provider: "CHUTES",
    costs: [],
  },
  {
    pattern: vercelGateway,
    provider: "VERCEL",
    costs: vercelCosts,
  },
  {
    pattern: cerebras,
    provider: "CEREBRAS",
    costs: [],
  },
  {
    pattern: canopywave,
    provider: "CANOPYWAVE",
    costs: [],
  },
  {
    pattern: inferenceNet,
    provider: "INFERENCE_NET",
    costs: inferenceNetCosts,
  },
];

// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
export const defaultProvider = providers.find(
  (provider) => provider.provider === "OPENAI",
)!;

export const allCosts = providers.flatMap((provider) => provider.costs ?? []);

// Hosts the worker forwards to that have no entry in `providers` (no provider
// detection or cost data), but which the gateway must still be allowed to
// reach: AI Gateway registry endpoints (baseten, chutes) and the hardcoded
// GATEWAY_TARGETs in worker/src/index.ts (hyperbolic, predibase, llmmapper).
// Previously these were only rate limited; now unapproved hosts get a 403.
const gatewayOnlyApprovedDomains: RegExp[] = [
  /^https:\/\/inference\.baseten\.co(\/|$)/,
  /^https:\/\/(llm|api)\.chutes\.ai(\/|$)/,
  /^https:\/\/api\.hyperbolic\.xyz(\/|$)/,
  /^https:\/\/api\.app\.predibase\.com(\/|$)/,
  /^https:\/\/gateway\.llmmapper\.com(\/|$)/,
];

export const approvedDomains = [
  ...providers.map((provider) => provider.pattern),
  ...gatewayOnlyApprovedDomains,
];

/**
 * Returns true when `apiBase` points at an approved provider host.
 *
 * The check runs against the *parsed* URL (origin + pathname), never the raw
 * string, so userinfo, query, and fragment tricks cannot split what the regex
 * sees from what `fetch` will actually connect to:
 *
 *   "https://api.anthropic.com@attacker.com/"  -> origin "https://attacker.com" -> rejected
 *   "https://api.anthropic.com.evil.com/"      -> rejected by the (\/|$) anchors
 *   "https://api.anthropic.com/v1/messages"    -> accepted
 *
 * `undefined` means "no override requested" and is accepted; an unparseable
 * string, one carrying credentials, or plain http (other than the local dev
 * proxy) is rejected.
 */
export function isApprovedApiBase(apiBase: string | undefined | null): boolean {
  if (apiBase === undefined || apiBase === null) return true;

  let url: URL;
  try {
    url = new URL(apiBase);
  } catch {
    return false;
  }

  if (url.username || url.password) return false;
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;

  const normalized = `${url.origin}${url.pathname}`;
  // Plain http is only acceptable for the local development proxy. Every
  // provider host must be reached over TLS so the forwarded key is not sent
  // in the clear.
  if (url.protocol === "http:" && !localProxyPattern.test(normalized)) {
    return false;
  }
  return approvedDomains.some((domain) => domain.test(normalized));
}

export const modelNames = allCosts.map((cost) => cost.model.value);

export const parentModelNames = providers.reduce(
  (acc, provider) => {
    if (provider.modelDetails) {
      acc[provider.provider] = Object.keys(provider.modelDetails);
    }
    return acc;
  },
  {} as Record<ProviderName, string[]>,
);
