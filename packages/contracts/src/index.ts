import type { LocalizedMessage } from "@llm-chat/i18n";
import { z } from "zod";
export * from "./history-services";

export const protocolSchema = z.enum([
  "openai-responses",
  "openai-chat",
  "anthropic-messages"
]);
export type ProviderProtocol = z.infer<typeof protocolSchema>;

export const generationProtocolSchema = z.enum([
  "openai-responses",
  "openai-chat",
  "anthropic-messages",
  "acp"
]);
export type GenerationProtocol = z.infer<typeof generationProtocolSchema>;

export const acpPresetIdSchema = z.enum([
  "antigravity",
  "claude-agent",
  "codex",
  "copilot",
  "gemini-cli",
  "opencode",
  "custom"
]);
export type AcpPresetId = z.infer<typeof acpPresetIdSchema>;

export interface AcpPresetDefinition {
  id: AcpPresetId;
  label: string;
  description: string;
  command: string;
  args: readonly string[];
}

export const acpPresetDefinitions: readonly AcpPresetDefinition[] = [
  {
    id: "antigravity",
    label: "Antigravity CLI (agy)",
    description: "Google Antigravity CLI over official ACP (--process-per-session enables HTTP MCP).",
    command: "agy",
    args: ["acp", "--process-per-session"]
  },
  {
    id: "codex",
    label: "Codex (codex-acp)",
    description: "OpenAI Codex via @agentclientprotocol/codex-acp.",
    command: "npx",
    args: ["-y", "@agentclientprotocol/codex-acp"]
  },
  {
    id: "claude-agent",
    label: "Claude Agent (claude-agent-acp)",
    description: "Claude Agent SDK via @agentclientprotocol/claude-agent-acp (API key recommended).",
    command: "npx",
    args: ["-y", "@agentclientprotocol/claude-agent-acp"]
  },
  {
    id: "copilot",
    label: "GitHub Copilot CLI",
    description: "GitHub Copilot CLI ACP server.",
    command: "copilot",
    args: ["--acp", "--stdio"]
  },
  {
    id: "gemini-cli",
    label: "Gemini CLI",
    description: "Google Gemini CLI ACP mode.",
    command: "gemini",
    args: ["--acp"]
  },
  {
    id: "opencode",
    label: "OpenCode",
    description: "Open-source OpenCode ACP agent.",
    command: "opencode",
    args: ["acp"]
  },
  {
    id: "custom",
    label: "自定义 ACP",
    description: "手动配置本机 ACP 可执行命令与参数。",
    command: "",
    args: []
  }
] as const;

export function acpPreset(id: AcpPresetId): AcpPresetDefinition {
  return acpPresetDefinitions.find((item) => item.id === id) ?? acpPresetDefinitions[acpPresetDefinitions.length - 1]!;
}

export const acpEnvKeySchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Invalid environment variable name");

export const acpProfileInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  preset: acpPresetIdSchema.default("custom"),
  command: z.string().trim().min(1).max(1024),
  args: z.array(z.string().max(1024)).max(64).default([]),
  env: z.record(acpEnvKeySchema, z.string().max(4096)).default({}),
  enabled: z.boolean().default(true)
});
export const acpProfilePatchSchema = acpProfileInputSchema.partial();
export type AcpProfileInput = z.input<typeof acpProfileInputSchema>;
export type AcpProfilePatch = z.input<typeof acpProfilePatchSchema>;

export interface AcpAuthMethodDto {
  id: string;
  name: string;
  description?: string;
  type?: "agent" | "terminal";
  args?: string[];
  env?: Record<string, string>;
}

export interface AcpConfigOptionChoiceDto {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOptionDto {
  id: string;
  category?: string;
  name: string;
  currentValue?: string;
  options: AcpConfigOptionChoiceDto[];
}

export type AcpSystemPromptDeliveryMode = "standard-append" | "antigravity-meta-append" | "first-turn-fallback";

export interface AcpDetectedCapabilities {
  protocolVersion: number;
  agentName: string | null;
  agentVersion: string | null;
  sshSession: boolean;
  mcpHttp: boolean;
  mcpSse: boolean;
  systemPromptMode: AcpSystemPromptDeliveryMode;
  additionalDirectories: boolean;
  loadSession: boolean;
  resumeSession: boolean;
  forkSession: boolean;
  imageInput: boolean;
  authMethods: AcpAuthMethodDto[];
  configOptions?: AcpConfigOptionDto[];
  probedAt: number;
}

export interface AcpProfileDto {
  id: string;
  name: string;
  preset: AcpPresetId;
  command: string;
  args: string[];
  envNames: string[];
  enabled: boolean;
  detectedCapabilities: AcpDetectedCapabilities | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AcpTerminalAuthSessionDto {
  id: string;
  profileId: string;
  methodId: string;
  status: "running" | "completed" | "failed" | "cancelled";
  output: string;
  urls: string[];
  exitCode: number | null;
  error: string | null;
  startedAt: number;
  completedAt: number | null;
}

export const providerPresetIdSchema = z.enum([
  "custom",
  "openai",
  "anthropic",
  "google",
  "stability",
  "openrouter",
  "deepseek",
  "xai",
  "mistral",
  "moonshot",
  "alibaba",
  "zai",
  "minimax",
  "volcengine",
  "opencode-go"
]);
export type ProviderPresetId = z.infer<typeof providerPresetIdSchema>;

export const imageProviderProtocolSchema = z.enum([
  "openai-images",
  "google-imagen",
  "google-interactions",
  "stability-image"
]);
export type ImageProviderProtocol = z.infer<typeof imageProviderProtocolSchema>;

export interface ProviderPresetDefinition {
  id: ProviderPresetId;
  label: string;
  description: string;
  baseUrl: string;
  defaultProtocol: ProviderProtocol;
  protocols: readonly ProviderProtocol[];
  imageProtocols: readonly ImageProviderProtocol[];
  sessionHeaders: "none" | "opencode-go";
}

export const providerPresetDefinitions: readonly ProviderPresetDefinition[] = [
  {
    id: "custom", label: "自定义", description: "手动配置兼容端点。", baseUrl: "",
    defaultProtocol: "openai-responses", protocols: ["openai-responses", "openai-chat", "anthropic-messages"], imageProtocols: [], sessionHeaders: "none"
  },
  {
    id: "openai", label: "OpenAI", description: "OpenAI 官方 API。", baseUrl: "https://api.openai.com/v1",
    defaultProtocol: "openai-responses", protocols: ["openai-responses", "openai-chat"], imageProtocols: ["openai-images"], sessionHeaders: "none"
  },
  {
    id: "anthropic", label: "Anthropic", description: "Anthropic Messages API。", baseUrl: "https://api.anthropic.com/v1",
    defaultProtocol: "anthropic-messages", protocols: ["anthropic-messages"], imageProtocols: [], sessionHeaders: "none"
  },
  {
    id: "google", label: "Google Gemini", description: "Gemini OpenAI 兼容 API。", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultProtocol: "openai-chat", protocols: ["openai-chat"], imageProtocols: ["google-imagen", "google-interactions"], sessionHeaders: "none"
  },
  {
    id: "stability", label: "Stability AI", description: "Stable Image 图片生成与编辑 API。", baseUrl: "https://api.stability.ai/v2beta",
    defaultProtocol: "openai-chat", protocols: ["openai-chat"], imageProtocols: ["stability-image"], sessionHeaders: "none"
  },
  {
    id: "openrouter", label: "OpenRouter", description: "聚合多个模型提供方的 OpenAI 兼容 API。", baseUrl: "https://openrouter.ai/api/v1",
    defaultProtocol: "openai-chat", protocols: ["openai-chat"], imageProtocols: [], sessionHeaders: "none"
  },
  {
    id: "deepseek", label: "DeepSeek", description: "DeepSeek 官方 API。", baseUrl: "https://api.deepseek.com/v1",
    defaultProtocol: "openai-chat", protocols: ["openai-chat"], imageProtocols: [], sessionHeaders: "none"
  },
  {
    id: "xai", label: "xAI", description: "Grok API。", baseUrl: "https://api.x.ai/v1",
    defaultProtocol: "openai-chat", protocols: ["openai-chat"], imageProtocols: [], sessionHeaders: "none"
  },
  {
    id: "mistral", label: "Mistral", description: "Mistral AI API。", baseUrl: "https://api.mistral.ai/v1",
    defaultProtocol: "openai-chat", protocols: ["openai-chat"], imageProtocols: [], sessionHeaders: "none"
  },
  {
    id: "moonshot", label: "Moonshot / Kimi", description: "Moonshot AI OpenAI 兼容 API。", baseUrl: "https://api.moonshot.cn/v1",
    defaultProtocol: "openai-chat", protocols: ["openai-chat"], imageProtocols: [], sessionHeaders: "none"
  },
  {
    id: "alibaba", label: "通义千问 / DashScope", description: "DashScope OpenAI 兼容 API。", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultProtocol: "openai-chat", protocols: ["openai-chat"], imageProtocols: [], sessionHeaders: "none"
  },
  {
    id: "zai", label: "智谱 / Z.AI", description: "Z.AI OpenAI 兼容 API。", baseUrl: "https://api.z.ai/api/paas/v4",
    defaultProtocol: "openai-chat", protocols: ["openai-chat"], imageProtocols: [], sessionHeaders: "none"
  },
  {
    id: "minimax", label: "MiniMax", description: "MiniMax OpenAI 兼容 API。", baseUrl: "https://api.minimaxi.com/v1",
    defaultProtocol: "openai-chat", protocols: ["openai-chat"], imageProtocols: [], sessionHeaders: "none"
  },
  {
    id: "volcengine", label: "火山方舟", description: "火山引擎方舟 OpenAI 兼容 API。", baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultProtocol: "openai-chat", protocols: ["openai-chat"], imageProtocols: [], sessionHeaders: "none"
  },
  {
    id: "opencode-go", label: "OpenCode Go", description: "OpenCode Go 编程模型服务。", baseUrl: "https://opencode.ai/zen/go/v1",
    defaultProtocol: "openai-chat", protocols: ["openai-responses", "openai-chat", "anthropic-messages"], imageProtocols: [], sessionHeaders: "opencode-go"
  }
] as const;

export function providerPreset(id: ProviderPresetId): ProviderPresetDefinition {
  return providerPresetDefinitions.find((item) => item.id === id) ?? providerPresetDefinitions[0]!;
}

// Exact model IDs from https://opencode.ai/docs/go/#endpoints (2026-09-12).
const goModelProtocols: Readonly<Record<string, ProviderProtocol>> = Object.fromEntries([
  ...["grok-4.6", "gpt-5.6-luna", "muse-spark-1.3-contributor", "muse-spark-1.2-contributor"].map((id) => [id, "openai-responses"] as const),
  ...["minimax-m3", "minimax-m2.7", "minimax-m2.5", "qwen3.8-max", "qwen3.8-flash", "qwen3.7-max", "qwen3.7-plus", "qwen3.6-plus"].map((id) => [id, "anthropic-messages"] as const),
  ...["glm-5.3-flash", "glm-5.3", "glm-5.2", "glm-5.1", "kimi-k3", "kimi-k2.7-code", "kimi-k2.6", "longcat-2.0", "deepseek-v4.1-flash", "deepseek-v4-pro", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "mimo-v2.5", "mimo-v2.5-pro", "hy4-preview", "hy3"].map((id) => [id, "openai-chat"] as const)
]);

export function knownModelProtocol(providerId: ProviderPresetId, modelKey: string): ProviderProtocol | null {
  return providerId === "opencode-go" && Object.hasOwn(goModelProtocols, modelKey) ? goModelProtocols[modelKey]! : null;
}

const OFFICIAL_PROVIDERS: Readonly<Record<string, string>> = {
  gpt: "openai", o1: "openai", o3: "openai", o4: "openai", o5: "openai", codex: "openai",
  claude: "anthropic", deepseek: "deepseek", gemini: "google", glm: "zhipuai", kimi: "moonshotai",
  moonshot: "moonshotai", minimax: "minimax", qwen: "alibaba", doubao: "volcengine", seed: "volcengine",
  llama: "meta", mistral: "mistral", grok: "xai", command: "cohere"
};

/** Lowercase, dash-separated form used to compare model IDs across catalogs. */
export function normalizeModelId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** models.dev provider that publishes a model, inferred from its normalized ID prefix. */
export function officialModelProvider(normalizedModelKey: string): string | undefined {
  if (/^o[1-9]\d*(?:-|$)/.test(normalizedModelKey)) return "openai";
  const brand = /^[a-z]+/.exec(normalizedModelKey)?.[0];
  return brand ? OFFICIAL_PROVIDERS[brand] : undefined;
}

/** Protocol for a model served by a custom (relay) endpoint, inferred from its vendor. */
export function inferModelProtocol(modelKey: string): ProviderProtocol {
  const official = officialModelProvider(normalizeModelId(modelKey.split("/").at(-1) ?? modelKey));
  if (official === "openai") return "openai-responses";
  if (official === "anthropic") return "anthropic-messages";
  return "openai-chat";
}

/** Protocol for connection-level requests such as listing models; model requests resolve their own. */
export function connectionDefaultProtocol(providerId: ProviderPresetId): ProviderProtocol {
  return providerId === "custom" ? "openai-chat" : providerPreset(providerId).defaultProtocol;
}

/**
 * Manual choice, then detection, then the official OpenCode Go map. Custom relays fall back
 * to the model vendor; presets fall back to their default protocol.
 */
export function resolveModelProtocol(
  model: { modelKey: string; protocol?: ProviderProtocol | null | undefined; detectedProtocol?: ProviderProtocol | null | undefined },
  connection: Pick<ConnectionDto, "providerId">
): ProviderProtocol {
  const allowed = providerPreset(connection.providerId).protocols;
  const detected = model.detectedProtocol && allowed.includes(model.detectedProtocol) ? model.detectedProtocol : null;
  return model.protocol ?? detected ?? knownModelProtocol(connection.providerId, model.modelKey)
    ?? (connection.providerId === "custom" ? inferModelProtocol(model.modelKey) : providerPreset(connection.providerId).defaultProtocol);
}

export const contextPolicySchema = z.enum(["auto", "trim", "summarize", "full"]);
export type ContextPolicy = z.infer<typeof contextPolicySchema>;

export const generationStatusSchema = z.enum([
  "queued",
  "running",
  "waiting-approval",
  "waiting-continue",
  "completed",
  "stopped",
  "failed",
  "interrupted"
]);
export type GenerationStatus = z.infer<typeof generationStatusSchema>;

export const blockTypeSchema = z.enum(["text", "reasoning", "refusal", "unsupported"]);
export type BlockType = z.infer<typeof blockTypeSchema>;

/** Legacy tiers retained for configuration and snapshot compatibility. */
export const reasoningEffortSchema = z.enum(["none", "low", "medium", "high", "xhigh", "max"]);
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;

export const nativeReasoningEffortSchema = z.string().trim().min(1).max(64);
export const nativeReasoningEffortsSchema = z.array(nativeReasoningEffortSchema).max(20)
  .transform((values) => [...new Set(values)]);
export const reasoningSelectionSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("default") }),
  z.object({ mode: z.literal("effort"), value: nativeReasoningEffortSchema })
]);
export type ReasoningSelection = z.infer<typeof reasoningSelectionSchema>;

export function legacyReasoningSelection(effort: ReasoningEffort = "none"): ReasoningSelection {
  return effort === "none" ? { mode: "default" } : { mode: "effort", value: effort };
}

export function effectiveReasoningSelection(
  agent: { reasoningSelection?: ReasoningSelection | undefined; reasoningEffort?: ReasoningEffort | undefined },
  overrides: { reasoningSelection?: ReasoningSelection | undefined; reasoningEffort?: ReasoningEffort | undefined } = {}
): ReasoningSelection {
  return overrides.reasoningSelection ?? (overrides.reasoningEffort !== undefined
    ? legacyReasoningSelection(overrides.reasoningEffort)
    : agent.reasoningSelection ?? legacyReasoningSelection(agent.reasoningEffort));
}

/** null means omit the provider parameter; native "none" remains a string. */
export function providerReasoningEffort(settings: { reasoningSelection?: ReasoningSelection | undefined; reasoningEffort: ReasoningEffort }): string | null {
  const selection = settings.reasoningSelection ?? legacyReasoningSelection(settings.reasoningEffort);
  return selection.mode === "effort" ? selection.value : null;
}


export const commonSettingsSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  maxOutputTokens: z.number().int().positive().max(1_000_000),
  stopSequences: z.array(z.string().min(1).max(256)).max(8).default([])
});

/**
 * Protocol-level knobs that still legitimately live on a model's
 * defaultSettings: reasoningSummary / thinkingBudgetTokens.
 * `reasoningEffort`, `thinkingMode`, `anthropicEffort`, `verbosity`
 * are deprecated write targets; new generations must not write
 * them. They are kept in the schema purely so that historical
 * generations' `settings_json` can still be parsed and displayed.
 */
export const protocolSettingsSchema = z.object({
  /** @deprecated read-only compat for old snapshots. */
  reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh"]).optional(),
  reasoningSummary: z.enum(["auto", "concise", "detailed"]).optional(),
  /** @deprecated read-only compat for old snapshots. */
  verbosity: z.enum(["low", "medium", "high"]).optional(),
  /** @deprecated read-only compat for old snapshots. */
  thinkingMode: z.enum(["off", "adaptive", "enabled"]).optional(),
  thinkingBudgetTokens: z.number().int().min(1024).optional(),
  /** @deprecated read-only compat for old snapshots. */
  anthropicEffort: z.enum(["low", "medium", "high", "max"]).optional()
});

export const modelSettingsSchema = z.object({
  common: commonSettingsSchema,
  protocol: protocolSettingsSchema.default({})
});
export type ModelSettings = z.infer<typeof modelSettingsSchema>;

export const generationSettingsSchema = modelSettingsSchema.extend({
  reasoningEffort: reasoningEffortSchema,
  reasoningSelection: reasoningSelectionSchema.optional(),
  /** Resolved token budget used by Anthropic manual Thinking. */
  resolvedThinkingBudgetTokens: z.number().int().min(1024).optional()
});
export type GenerationSettings = z.infer<typeof generationSettingsSchema>;

export const modelCapabilitiesSchema = z.object({
  tools: z.boolean().default(true),
  imageInput: z.boolean().default(false),
  /** Maximum number of image attachments accepted in one context request. */
  maxImageInputs: z.number().int().positive().nullable().optional(),
  imageOutput: z.boolean().optional(),
  imageEdit: z.boolean().optional(),
  imageInpaint: z.boolean().optional(),
  imageVariation: z.boolean().optional(),
  imageMultiple: z.boolean().optional(),
  temperature: z.boolean().default(true),
  topP: z.boolean().default(true),
  reasoning: z.boolean().default(false),
  reasoningSummary: z.boolean().default(false),
  adaptiveThinking: z.boolean().default(false),
  manualThinking: z.boolean().default(false)
});
export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;

export const BALANCE_EXPRESSION_MAX_LENGTH = 512;

const rootRelativeApiPathSchema = z.string().trim().min(1).max(2048).superRefine((value, context) => {
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
    context.addIssue({ code: "custom", message: "apiPath must be a root-relative path" });
    return;
  }
  try {
    const url = new URL(value, "https://balance.invalid");
    if (url.origin !== "https://balance.invalid") {
      context.addIssue({ code: "custom", message: "apiPath must stay on the connection origin" });
    }
  } catch {
    context.addIssue({ code: "custom", message: "apiPath must be a valid root-relative path" });
  }
});

export const balanceConfigSchema = z.object({
  enabled: z.boolean(),
  apiPath: rootRelativeApiPathSchema,
  resultExpression: z.string().trim().min(1).max(BALANCE_EXPRESSION_MAX_LENGTH)
});
export type BalanceConfig = z.infer<typeof balanceConfigSchema>;

export const httpHeaderNameSchema = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, "Invalid HTTP header name");
export const httpHeaderValueSchema = z.string().regex(/^[\t\x20-\x7e\x80-\xff]*$/, "Invalid HTTP header value");

const connectionInputObjectSchema = z.object({
  name: z.string().trim().min(1).max(80),
  providerId: providerPresetIdSchema.default("custom"),
  baseUrl: z.string().url(),
  apiKey: httpHeaderValueSchema.max(4096).optional(),
  secretHeaders: z.record(httpHeaderNameSchema, httpHeaderValueSchema.max(4096)).default({}),
  balanceConfig: balanceConfigSchema.optional()
});

// Connections no longer carry a protocol; zod strips the field sent by older clients.
export const connectionInputSchema = connectionInputObjectSchema;
export const connectionInputPatchSchema = connectionInputObjectSchema.partial();
export type ConnectionInput = z.input<typeof connectionInputSchema>;

export interface ConnectionDto {
  id: string;
  name: string;
  providerId: ProviderPresetId;
  baseUrl: string;
  hasApiKey: boolean;
  secretHeaderNames: string[];
  balanceConfig?: BalanceConfig;
  createdAt: number;
  updatedAt: number;
}

export interface ConnectionBalanceDto {
  connectionId: string;
  value: number;
  fetchedAt: number;
  cached: boolean;
}

export const modelInputSchema = z.object({
  connectionId: z.string().uuid(),
  modelKey: z.string().trim().min(1).max(200),
  displayName: z.string().trim().min(1).max(200),
  contextWindow: z.number().int().positive().max(10_000_000).nullable(),
  maxInputTokens: z.number().int().positive().max(10_000_000).nullable().optional(),
  maxOutputTokens: z.number().int().positive().max(1_000_000),
  protocol: protocolSchema.nullable().optional(),
  reasoningEffortsOverride: nativeReasoningEffortsSchema.nullable().optional(),
  imageProtocol: imageProviderProtocolSchema.nullable().optional(),
  capabilities: modelCapabilitiesSchema,
  defaultSettings: modelSettingsSchema,
  enabled: z.boolean().default(true)
});
export const modelBatchEnableSchema = z.object({
  modelIds: z.array(z.string().uuid()).min(1).max(10_000),
  enabled: z.boolean()
});
export type ModelBatchEnableInput = z.infer<typeof modelBatchEnableSchema>;

export type ModelInput = z.infer<typeof modelInputSchema>;

export const modelCatalogPricingSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  reasoning: z.number().nonnegative().optional(),
  cacheRead: z.number().nonnegative().optional(),
  cacheWrite: z.number().nonnegative().optional(),
  tiers: z.array(z.object({
    contextTokens: z.number().int().positive().optional(),
    input: z.number().nonnegative(),
    output: z.number().nonnegative(),
    cacheRead: z.number().nonnegative().optional(),
    cacheWrite: z.number().nonnegative().optional()
  })).default([])
});

export const modelCatalogMetadataSchema = z.object({
  providerId: z.string().min(1).max(200),
  modelId: z.string().min(1).max(300),
  description: z.string().max(20_000).optional(),
  family: z.string().max(200).optional(),
  releaseDate: z.string().max(40).optional(),
  inputModalities: z.array(z.string().max(40)).max(20).default([]),
  outputModalities: z.array(z.string().max(40)).max(20).default([]),
  reasoningEfforts: nativeReasoningEffortsSchema.default([]),
  pricing: modelCatalogPricingSchema.optional(),
  fetchedAt: z.number().int().nonnegative()
});
export type ModelCatalogMetadata = z.infer<typeof modelCatalogMetadataSchema>;

export interface ModelDto extends Omit<ModelInput, "maxInputTokens"> {
  id: string;
  readonly detectedProtocol?: ProviderProtocol | null;
  readonly detectedReasoningEfforts?: string[] | null;
  maxInputTokens: number | null;
  source: "manual" | "discovered";
  catalogManaged: boolean;
  catalogMetadata: ModelCatalogMetadata | null;
  createdAt: number;
  updatedAt: number;
}

/** Shared by all editors and new-generation validation. */
export function modelReasoningOptions(model: Pick<ModelDto, "capabilities" | "reasoningEffortsOverride" | "detectedReasoningEfforts"> | undefined): { values: string[]; source: "manual" | "catalog" | "unknown" | "unsupported" } {
  if (!model?.capabilities.reasoning) return { values: [], source: model ? "unsupported" : "unknown" };
  if (model.reasoningEffortsOverride != null) return { values: model.reasoningEffortsOverride, source: "manual" };
  if (model.detectedReasoningEfforts != null) return { values: model.detectedReasoningEfforts, source: "catalog" };
  return { values: [], source: "unknown" };
}

const reasoningStrengths: readonly string[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Resolve a preference for this model without changing the stored preference or native option order. */
export function resolveModelReasoningSelection(
  model: Parameters<typeof modelReasoningOptions>[0],
  requested: ReasoningSelection
): ReasoningSelection {
  const { values } = modelReasoningOptions(model);
  if (requested.mode === "default" || !values.length) return { mode: "default" };
  if (values.includes(requested.value)) return { ...requested };
  const rank = reasoningStrengths.indexOf(requested.value);
  const comparable = values.filter(value => reasoningStrengths.includes(value))
    .sort((a, b) => reasoningStrengths.indexOf(a) - reasoningStrengths.indexOf(b));
  const value = rank < 0 || !comparable.length ? values[values.length - 1]!
    : comparable.find(value => reasoningStrengths.indexOf(value) >= rank) ?? comparable[comparable.length - 1]!;
  return { mode: "effort", value };
}

export const characterBookEntrySchema = z.object({
  keys: z.array(z.string()).default([]),
  content: z.string().default(""),
  extensions: z.record(z.string(), z.unknown()).default({}),
  enabled: z.boolean().default(true),
  insertion_order: z.number().int().default(0),
  case_sensitive: z.boolean().optional(),
  name: z.string().optional(),
  priority: z.number().int().optional(),
  id: z.union([z.number().int(), z.string().max(200)]).optional(),
  comment: z.string().optional(),
  selective: z.boolean().optional(),
  secondary_keys: z.array(z.string()).optional(),
  constant: z.boolean().optional(),
  position: z.enum([
    "before_char",
    "after_char",
    "before_examples",
    "after_examples",
    "top_author_note",
    "bottom_author_note",
    "at_depth"
  ]).optional(),
  use_regex: z.boolean().optional(),
  match_whole_words: z.boolean().optional(),
  secondary_logic: z.enum(["and_any", "and_all", "not_any", "not_all"]).optional(),
  scan_depth: z.number().int().nonnegative().max(10_000).optional(),
  probability: z.number().min(0).max(100).optional(),
  depth: z.number().int().nonnegative().max(10_000).optional(),
  role: z.enum(["system", "user", "assistant"]).optional(),
  sticky: z.number().int().nonnegative().max(10_000).optional(),
  cooldown: z.number().int().nonnegative().max(10_000).optional(),
  delay: z.number().int().nonnegative().max(10_000).optional()
}).passthrough();
export type CharacterBookEntry = z.infer<typeof characterBookEntrySchema>;

export const characterBookSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  scan_depth: z.number().int().positive().optional(),
  token_budget: z.number().int().positive().optional(),
  recursive_scanning: z.boolean().optional(),
  extensions: z.record(z.string(), z.unknown()).default({}),
  entries: z.array(characterBookEntrySchema).default([])
}).passthrough();
export type CharacterBook = z.infer<typeof characterBookSchema>;

export const characterCardDataSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(200_000).default(""),
  personality: z.string().max(100_000).default(""),
  scenario: z.string().max(100_000).default(""),
  first_mes: z.string().max(200_000).default(""),
  mes_example: z.string().max(500_000).default(""),
  creator_notes: z.string().max(200_000).default(""),
  system_prompt: z.string().max(200_000).default(""),
  post_history_instructions: z.string().max(200_000).default(""),
  alternate_greetings: z.array(z.string().max(200_000)).max(100).default([]),
  character_book: characterBookSchema.optional(),
  tags: z.array(z.string().max(100)).max(200).default([]),
  creator: z.string().max(200).default(""),
  character_version: z.string().max(100).default(""),
  extensions: z.record(z.string(), z.unknown()).default({})
}).passthrough();
export type CharacterCardData = z.infer<typeof characterCardDataSchema>;

export const characterCardV2Schema = z.object({
  spec: z.literal("chara_card_v2"),
  spec_version: z.literal("2.0"),
  data: characterCardDataSchema
}).passthrough();
export type CharacterCardV2 = z.infer<typeof characterCardV2Schema>;

export const generationOverridesSchema = z.object({
  common: commonSettingsSchema.partial().optional(),
  protocol: protocolSettingsSchema.partial().optional()
});
export type GenerationOverrides = z.infer<typeof generationOverridesSchema>;

const roleplayIdSchema = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/);
export const roleplayGenerationTriggerSchema = z.enum(["normal", "continue", "regenerate", "script"]);
export type RoleplayGenerationTrigger = z.infer<typeof roleplayGenerationTriggerSchema>;

export const roleplayPromptBlockSchema = z.object({
  id: roleplayIdSchema,
  name: z.string().trim().min(1).max(200),
  kind: z.enum([
    "main",
    "lore_before",
    "character",
    "lore_after",
    "persona",
    "examples",
    "history",
    "author_note",
    "post_history",
    "custom"
  ]),
  enabled: z.boolean().default(true),
  role: z.enum(["system", "user", "assistant"]).default("system"),
  position: z.enum(["relative", "in_chat"]).default("relative"),
  depth: z.number().int().nonnegative().max(10_000).default(0),
  order: z.number().int().min(-1_000_000).max(1_000_000).default(0),
  triggers: z.array(roleplayGenerationTriggerSchema).max(4)
    .default(["normal", "continue", "regenerate", "script"]),
  content: z.string().max(500_000).default("")
});
export type RoleplayPromptBlock = z.infer<typeof roleplayPromptBlockSchema>;

export const roleplayPresetSchema = z.object({
  id: roleplayIdSchema,
  name: z.string().trim().min(1).max(200),
  blocks: z.array(roleplayPromptBlockSchema).min(1).max(100),
  generation: generationOverridesSchema.default({}),
  importedFrom: z.enum(["native", "sillytavern"]).default("native"),
  importWarnings: z.array(z.string().max(500)).max(200).default([]),
  source: z.record(z.string(), z.unknown()).optional()
});
export type RoleplayPreset = z.infer<typeof roleplayPresetSchema>;

export const agentPersonaSchema = z.object({
  id: roleplayIdSchema,
  name: z.string().trim().min(1).max(100),
  description: z.string().max(100_000).default(""),
  avatarAssetId: roleplayIdSchema.nullable().default(null)
});
export type AgentPersona = z.infer<typeof agentPersonaSchema>;

export const agentLorebookSchema = z.object({
  id: roleplayIdSchema,
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean().default(true),
  book: characterBookSchema
});
export type AgentLorebook = z.infer<typeof agentLorebookSchema>;

export const agentRegexScriptSchema = z.object({
  id: roleplayIdSchema,
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean().default(false),
  pattern: z.string().max(20_000),
  replacement: z.string().max(200_000).default(""),
  flags: z.string().max(10).default("gu"),
  scopes: z.array(z.enum(["user_prompt", "assistant_prompt", "world_info", "display"])).min(1).max(4),
  runOnEdit: z.boolean().default(false),
  importWarning: z.string().max(500).nullable().default(null)
});
export type AgentRegexScript = z.infer<typeof agentRegexScriptSchema>;

export const quickReplySchema = z.object({
  id: roleplayIdSchema,
  label: z.string().trim().min(1).max(100),
  tooltip: z.string().max(500).default(""),
  mode: z.enum(["insert", "send", "script"]),
  content: z.string().max(500_000),
  enabled: z.boolean().default(true),
  pinned: z.boolean().default(false),
  autoTriggers: z.array(z.enum(["new_chat", "before_send", "after_reply", "lore_activated"]))
    .max(4).default([])
});
export type QuickReply = z.infer<typeof quickReplySchema>;

export const agentQuickReplySetSchema = z.object({
  id: roleplayIdSchema,
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean().default(true),
  replies: z.array(quickReplySchema).max(100)
});
export type AgentQuickReplySet = z.infer<typeof agentQuickReplySetSchema>;

export const roleplayAssetSchema = z.object({
  id: roleplayIdSchema,
  type: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(200),
  ext: z.string().trim().min(1).max(20),
  uri: z.string().max(10_000),
  mimeType: z.string().max(200).nullable().default(null),
  hash: z.string().max(128).nullable().default(null)
});
export type RoleplayAsset = z.infer<typeof roleplayAssetSchema>;

export const agentRoleplayConfigSchema = z.object({
  enabled: z.boolean().default(false),
  presets: z.array(roleplayPresetSchema).max(100).default([]),
  defaultPresetId: roleplayIdSchema.nullable().default(null),
  personas: z.array(agentPersonaSchema).max(100).default([]),
  defaultPersonaId: roleplayIdSchema.nullable().default(null),
  lorebooks: z.array(agentLorebookSchema).max(100).default([]),
  regexScripts: z.array(agentRegexScriptSchema).max(200).default([]),
  quickReplySets: z.array(agentQuickReplySetSchema).max(100).default([]),
  assets: z.array(roleplayAssetSchema).max(2_000).default([])
});
export type AgentRoleplayConfig = z.infer<typeof agentRoleplayConfigSchema>;

export const conversationRoleplayStateSchema = z.object({
  presetId: roleplayIdSchema.nullable().default(null),
  personaId: roleplayIdSchema.nullable().default(null),
  authorNote: z.string().max(200_000).default(""),
  scenarioOverride: z.string().max(200_000).default(""),
  variables: z.record(z.string().max(200), z.union([z.string(), z.number(), z.boolean()])).default({}),
  enabledLorebookIds: z.array(roleplayIdSchema).max(100).default([]),
  enabledRegexScriptIds: z.array(roleplayIdSchema).max(200).default([]),
  enabledQuickReplySetIds: z.array(roleplayIdSchema).max(100).default([]),
  backgroundAssetId: roleplayIdSchema.nullable().default(null),
  expressionAssetId: roleplayIdSchema.nullable().default(null)
});
export type ConversationRoleplayState = z.infer<typeof conversationRoleplayStateSchema>;

export const conversationRoleplayStatePatchSchema = conversationRoleplayStateSchema.partial();
export type ConversationRoleplayStatePatch = z.infer<typeof conversationRoleplayStatePatchSchema>;

export const roleplayPresetImportSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  dataBase64: z.string().min(1).max(16 * 1024 * 1024)
});
export type RoleplayPresetImport = z.infer<typeof roleplayPresetImportSchema>;

export const roleplayScriptExecutionSchema = z.object({
  clientSubmissionId: z.string().uuid().optional(),
  script: z.string().max(500_000).optional(),
  quickReplyId: roleplayIdSchema.optional(),
  trigger: z.enum(["new_chat", "before_send", "after_reply", "lore_activated"]).optional(),
  draft: z.string().max(1_000_000).default("")
}).refine((value) => Boolean(value.script || value.quickReplyId || value.trigger), {
  message: "script, quickReplyId, or trigger is required"
});
export type RoleplayScriptExecutionInput = z.infer<typeof roleplayScriptExecutionSchema>;

export interface RoleplayScriptExecutionDto {
  draft: string;
  sendText: string | null;
  output: string[];
  state: ConversationRoleplayState;
  commands: number;
}

const toolPolicyObjectSchema = z.object({
  defaultEnabled: z.boolean().default(true),
  overrides: z.record(z.string(), z.boolean()).default({}),
  directOverrides: z.record(z.string(), z.boolean()).default({}),
  approvalOverrides: z.record(z.string(), z.enum(["default", "always", "never"])).default({})
});
// Runtime parsing always supplies directOverrides. Its static optionality keeps
// source compatibility for callers that construct pre-v15 policies directly.
export const toolPolicySchema = toolPolicyObjectSchema as z.ZodType<{
  defaultEnabled: boolean;
  overrides: Record<string, boolean>;
  directOverrides?: Record<string, boolean>;
  approvalOverrides: Record<string, "default" | "always" | "never">;
}>;
export type ToolPolicy = z.infer<typeof toolPolicySchema>;
export type ApprovalPolicy = "default" | "always" | "never";

export const agentSearchProviderSchema = z.enum(["searxng", "tavily"]);
export type AgentSearchProvider = z.infer<typeof agentSearchProviderSchema>;

export const agentSearchConfigSchema = z.object({
  provider: agentSearchProviderSchema.default("searxng"),
  baseUrl: z.string().url().or(z.literal("")).default("")
});
export type AgentSearchConfig = z.infer<typeof agentSearchConfigSchema>;

export const agentSearchSecretInputSchema = z.object({
  provider: agentSearchProviderSchema,
  apiKey: z.string().max(4096)
});
export type AgentSearchSecretInput = z.infer<typeof agentSearchSecretInputSchema>;

export interface AgentSearchSecretDto {
  provider: AgentSearchProvider;
  hasApiKey: boolean;
}

export const executionEnvironmentSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("host"),
    sandbox: z.boolean().optional()
  }),
  z.object({
    type: z.literal("container"),
    engine: z.enum(["docker", "podman"]),
    image: z.string().trim().min(1).max(512).regex(/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/).default("llm-chat-runtime:local"),
    preloadResourceIds: z.array(z.string().min(1).max(300)).max(100).optional(),
    idleTimeoutMinutes: z.number().int().min(1).max(10080).default(15)
  })
]);
export type ExecutionEnvironment = z.infer<typeof executionEnvironmentSchema>;
export type ContainerEngine = "docker" | "podman";
export interface ContainerEngineDto { engine: ContainerEngine; available: boolean; version: string | null; error: string | null; }
export interface ConversationEnvironmentDto {
  id: string; conversationId: string; engine: ContainerEngine; image: string;
  workspacePath: string; status: "created" | "running" | "stopped" | "error";
  error: string | null; lastUsedAt: number; idleTimeoutMinutes: number;
}

export const agentRuntimeSchema = z.enum(["llm", "acp"]);
export type AgentRuntime = z.infer<typeof agentRuntimeSchema>;

export const acpAgentConfigSchema = z.object({
  profileId: z.string().uuid(),
  defaultModelValue: z.string().trim().min(1).max(200).nullable().default(null),
  defaultEffortValue: z.string().trim().min(1).max(64).nullable().default(null),
  defaultModeValue: z.string().trim().min(1).max(64).nullable().default(null),
  appendInstructions: z.string().max(100_000).default(""),
  includeMemories: z.boolean().default(true),
  exposeSkillDirectory: z.boolean().default(true)
});
export type AcpAgentConfig = z.infer<typeof acpAgentConfigSchema>;

export function agentRuntime(execution?: Pick<AgentExecutionConfig, "runtime"> | null): AgentRuntime {
  return execution?.runtime === "acp" ? "acp" : "llm";
}

export const agentExecutionConfigSchema = z.object({
  runtime: agentRuntimeSchema.optional(),
  acp: acpAgentConfigSchema.optional(),
  environment: executionEnvironmentSchema.optional(),
  baseSystemPrompt: z.string().max(100_000).optional(),
  modelId: z.string().min(1).max(200).nullable(),
  visionModelId: z.string().min(1).max(200).nullable().default(null),
  contextPolicy: contextPolicySchema,
  reasoningEffort: reasoningEffortSchema,
  reasoningSelection: reasoningSelectionSchema.optional(),
  search: agentSearchConfigSchema.default({ provider: "searxng", baseUrl: "" }),
  generation: generationOverridesSchema.default({}),
  tools: toolPolicySchema,
  enabledSkillIds: z.array(z.string().min(1).max(200)).max(500).default([]),
  maxToolRounds: z.number().int().positive().max(10_000).nullable().default(null),
  maxBackgroundTasks: z.number().int().nonnegative().max(1_000).nullable().default(2),
  taskLogLimitBytes: z.number().int().positive().max(10 * 1024 * 1024 * 1024).nullable().default(64 * 1024 * 1024)
});
export type AgentExecutionConfig = z.infer<typeof agentExecutionConfigSchema>;

export const agentUserProfileOverrideSchema = z.object({
  displayName: z.string().trim().min(1).max(100).optional(),
  description: z.string().max(20_000).optional()
});
export type AgentUserProfileOverride = z.infer<typeof agentUserProfileOverrideSchema>;

const agentInputObjectSchema = z.object({
  card: characterCardV2Schema,
  execution: agentExecutionConfigSchema,
  userProfile: agentUserProfileOverrideSchema.default({}),
  roleplay: agentRoleplayConfigSchema.optional()
});

function validateAgentRuntimeBoundary(
  value: { execution?: Partial<AgentExecutionConfig> | undefined; roleplay?: Partial<AgentRoleplayConfig> | undefined },
  context: z.RefinementCtx
): void {
  if (value.execution?.runtime !== "acp") return;
  if (!value.execution.acp) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["execution", "acp"], message: "ACP Agent 必须绑定 ACP 后端配置" });
  }
  if (value.roleplay?.enabled) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["roleplay", "enabled"], message: "ACP Agent 不支持角色扮演模式" });
  }
  if (value.execution.environment?.type === "container") {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["execution", "environment"], message: "ACP Agent 不支持会话容器模式" });
  }
}

export const agentInputSchema = agentInputObjectSchema.superRefine(validateAgentRuntimeBoundary);
export const agentInputPatchSchema = agentInputObjectSchema.partial().superRefine(validateAgentRuntimeBoundary);
export type AgentInput = z.infer<typeof agentInputSchema>;

export const agentModelSelectionSchema = z.object({ modelId: z.string().uuid() });

export interface AgentSummaryDto {
  id: string;
  name: string;
  description: string;
  protected: boolean;
  revision: number;
  hasAvatar: boolean;
  modelId: string | null;
  execution: AgentExecutionConfig;
  lastSelectedModelId: string | null;
  searchApiKeyConfigured: boolean;
  userProfile: AgentUserProfileOverride;
  firstMessage: string;
  alternateGreetings: string[];
  roleplayEnabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AgentDto extends AgentSummaryDto {
  card: CharacterCardV2;
  roleplay: AgentRoleplayConfig;
}

export const encodedFileSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  dataBase64: z.string().min(1).max(14_000_000).regex(/^[A-Za-z0-9+/]*={0,2}$/)
});
export type EncodedFileInput = z.infer<typeof encodedFileSchema>;

export const conversationExecutionOverridesSchema = z.object({
  modelId: z.string().min(1).max(200).nullable().optional(),
  acpModelValue: z.string().trim().min(1).max(200).nullable().optional(),
  acpEffortValue: z.string().trim().min(1).max(64).nullable().optional(),
  acpModeValue: z.string().trim().min(1).max(64).nullable().optional(),
  contextPolicy: contextPolicySchema.optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  reasoningSelection: reasoningSelectionSchema.optional(),
  generation: generationOverridesSchema.optional(),
  tools: z.record(z.string(), z.boolean()).optional()
});
export type ConversationExecutionOverrides = z.infer<typeof conversationExecutionOverridesSchema>;

export const DEFAULT_MAX_IMAGE_UPLOAD_MIB = 100;
export const MAX_IMAGE_UPLOAD_MIB = 1024;
export const MAX_IMAGES_PER_MESSAGE = 100;
export const MAX_ATTACHMENTS_PER_MESSAGE = 100;
export const MAX_ATTACHMENT_FILE_BYTES = 2 * 1024 ** 3;
export const MAX_MESSAGE_ATTACHMENT_BYTES = 4 * 1024 ** 3;
/** Byte limits for images that enter the model context; attachments use the file limits. */
export function imageUploadLimits(maxImageUploadMiB = DEFAULT_MAX_IMAGE_UPLOAD_MIB): { image: number; message: number } {
  const image = maxImageUploadMiB * 1024 ** 2;
  return { image, message: Math.max(image, MAX_MESSAGE_ATTACHMENT_BYTES) };
}

export const appSettingsSchema = z.object({
  theme: z.enum(["system", "light", "dark"]),
  defaultAgentId: z.string().uuid(),
  lastAgentId: z.string().uuid(),
  userProfile: z.object({
    displayName: z.string().trim().min(1).max(100),
    description: z.string().max(20_000)
  }),
  uiPreferences: z.object({
    sidebarCollapsed: z.boolean(),
    reasoningCollapsePolicy: z.enum(["always-collapsed", "collapse-on-answer", "never-auto-collapse"]),
    generationHaptics: z.boolean().default(true),
    accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
    amoled: z.boolean().optional(),
    chatFontSize: z.number().min(12).max(24).optional(),
    chatLetterSpacing: z.number().min(0).max(0.15).optional(),
    chatLineHeight: z.number().min(1.2).max(2.4).optional()
  }),
  lastWorkspacePath: z.string().max(4096).nullable().default(null),
  maxImageUploadMiB: z.number().int().min(1).max(MAX_IMAGE_UPLOAD_MIB).default(DEFAULT_MAX_IMAGE_UPLOAD_MIB)
});
export const appSettingsUpdateSchema = z.preprocess((value, ctx) => {
  if (value && typeof value === "object" && ["defaultModelId", "defaultContextPolicy", "reasoningEffort", "defaultSystemPrompt"]
    .some((key) => Object.hasOwn(value, key))) {
    ctx.addIssue({ code: "custom", message: "生成配置已移至 Agent，请通过 Agent 配置接口修改。" });
  }
  return value;
}, appSettingsSchema.partial().extend({
  // Patch schemas must not insert read defaults into unrelated updates.
  lastWorkspacePath: appSettingsSchema.shape.lastWorkspacePath.unwrap().optional(),
  maxImageUploadMiB: appSettingsSchema.shape.maxImageUploadMiB.unwrap().optional(),
  uiPreferences: appSettingsSchema.shape.uiPreferences.partial().extend({ generationHaptics: z.boolean().optional() }).optional()
}));
export type AppSettings = z.infer<typeof appSettingsSchema>;
export type AppSettingsUpdate = z.output<typeof appSettingsUpdateSchema>;

export const conversationInputSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  agentId: z.string().uuid(),
  executionOverrides: conversationExecutionOverridesSchema.default({}),
  workspacePath: z.string().max(4096).nullable().default(null)
});

export interface ConversationDto {
  id: string;
  activeBranchId?: string | null;
  title: string;
  systemPrompt: string;
  contextPolicy: ContextPolicy;
  modelId: string | null;
  agentId: string | null;
  executionOverrides: ConversationExecutionOverrides;
  workspacePath: string | null;
  acpSessionBound?: boolean;
  forkedFrom?: {
    conversationId: string;
    messageId: string | null;
    messageOrdinal: number | null;
    mode: "edit" | "continue" | "greeting";
    greetingIndex: number | null;
    sourceGreetingIndex: number | null;
  } | null;
  draft: string;
  createdAt: number;
  updatedAt: number;
}

export interface GeneratedModelDto {
  modelId: string;
  displayName: string;
  modelKey: string;
  connectionName: string;
  protocol: GenerationProtocol;
}

export interface GeneratedAgentDto {
  agentId: string | null;
  name: string;
  revision: number;
}

export const greetingMessageSchema = z.object({
  variants: z.array(z.string().max(200_000)).min(1).max(101),
  activeIndex: z.number().int().nonnegative(),
  agent: z.object({
    agentId: z.string().uuid().nullable(),
    name: z.string().min(1).max(200),
    revision: z.number().int().positive()
  })
}).refine((value) => value.activeIndex < value.variants.length, {
  message: "activeIndex must reference a greeting variant"
});
export type GreetingMessageDto = z.infer<typeof greetingMessageSchema>;

export interface GenerationBlockDto {
  id: string;
  index: number;
  stepIndex: number;
  type: BlockType;
  content: string;
  complete: boolean;
}

export interface UsageDto {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
  totalTokens?: number;
}

export const toolApprovalStateSchema = z.enum([
  "auto",
  "pending",
  "approved",
  "denied",
  "running",
  "completed",
  "failed"
]);
export type ToolApprovalState = z.infer<typeof toolApprovalStateSchema>;

export interface ToolMarkdown { summary?: string; detail?: string; }
export interface ToolPresentation { builtin?: { name: string; version: 1 }; arguments?: ToolMarkdown; result?: ToolMarkdown; }
export interface ToolResultFormatInput { input: Record<string, unknown>; output: string | null; error: string | null; }

export interface ToolCallDto {
  errorI18n?: LocalizedMessage;
  presentation?: ToolPresentation;
  origin?: "platform" | "acp-native";
  id: string;
  /** Provider-visible call ID; differs from id for cloned branch history. */
  providerId?: string;
  index: number;
  stepIndex: number;
  name: string;
  arguments: string;
  approvalState: ToolApprovalState;
  requiresApproval: boolean;
  output: string | null;
  error: string | null;
  startedAt: number | null;
  completedAt: number | null;
  artifacts: FileAssetDto[];
}

export interface FileAssetDto {
  id: string;
  fileName: string;
  mimeType: string;
  kind: "image" | "file";
  byteSize: number;
  sha256: string;
  url: string;
  createdAt: number;
}

export interface ImageAssetDto extends FileAssetDto {
  mimeType: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
  kind: "image";
}

export const imageGenerationOperationSchema = z.enum(["generate", "edit", "inpaint", "variation"]);
export type ImageGenerationOperation = z.infer<typeof imageGenerationOperationSchema>;

export const imageGenerationJobStatusSchema = z.enum([
  "queued", "running", "waiting-provider", "completed", "failed", "cancelled"
]);
export type ImageGenerationJobStatus = z.infer<typeof imageGenerationJobStatusSchema>;

export const imageGenerationInputSchema = z.object({
  modelId: z.string().uuid(),
  prompt: z.string().trim().min(1).max(10_000),
  operation: imageGenerationOperationSchema.default("generate"),
  referenceAssetIds: z.array(z.string().uuid()).max(4).default([]),
  maskAssetId: z.string().uuid().nullable().optional(),
  negativePrompt: z.string().trim().max(10_000).optional(),
  count: z.number().int().min(1).max(4).default(1),
  aspectRatio: z.string().trim().max(20).optional(),
  size: z.string().trim().max(32).optional(),
  quality: z.enum(["auto", "low", "medium", "high"]).optional(),
  outputFormat: z.enum(["png", "jpeg", "webp"]).optional(),
  seed: z.number().int().min(0).max(4_294_967_295).optional(),
  strength: z.number().min(0).max(1).optional(),
  providerOptions: z.record(z.string(), z.unknown()).optional()
});
export type ImageGenerationInput = z.infer<typeof imageGenerationInputSchema>;

export const imageSessionDraftSchema = z.object({
  modelId: z.string().uuid().nullable().default(null),
  prompt: z.string().max(10_000).default(""),
  referenceAssetIds: z.array(z.string().uuid()).max(4).default([]),
  negativePrompt: z.string().max(10_000).default(""),
  count: z.number().int().min(1).max(4).default(1),
  aspectRatio: z.string().max(20).nullable().default(null),
  size: z.string().max(32).nullable().default(null),
  quality: z.enum(["auto", "low", "medium", "high"]).nullable().default(null),
  outputFormat: z.enum(["png", "jpeg", "webp"]).nullable().default(null),
  seed: z.number().int().min(0).max(4_294_967_295).nullable().default(null)
});
export type ImageSessionDraft = z.infer<typeof imageSessionDraftSchema>;

export const imageSessionDraftPatchSchema = z.object({
  modelId: z.string().uuid().nullable().optional(),
  prompt: z.string().max(10_000).optional(),
  referenceAssetIds: z.array(z.string().uuid()).max(4).optional(),
  negativePrompt: z.string().max(10_000).optional(),
  count: z.number().int().min(1).max(4).optional(),
  aspectRatio: z.string().max(20).nullable().optional(),
  size: z.string().max(32).nullable().optional(),
  quality: z.enum(["auto", "low", "medium", "high"]).nullable().optional(),
  outputFormat: z.enum(["png", "jpeg", "webp"]).nullable().optional(),
  seed: z.number().int().min(0).max(4_294_967_295).nullable().optional()
});
export type ImageSessionDraftPatch = z.infer<typeof imageSessionDraftPatchSchema>;

export interface ImageModelCapabilitiesDto {
  operations: Array<"generate" | "edit">;
  maxReferenceImages: number;
  count: boolean;
  aspectRatio: boolean;
  size: boolean;
  quality: boolean;
  outputFormat: boolean;
  negativePrompt: boolean;
  seed: boolean;
}

export interface ImageModelOptionDto {
  id: string;
  displayName: string;
  modelKey: string;
  connectionName: string;
  imageProtocol: ImageProviderProtocol;
  capabilities: ImageModelCapabilitiesDto;
}

export interface ImageGenerationJobDto {
  id: string;
  conversationId: string | null;
  assistantMessageId: string | null;
  imageSessionId: string | null;
  imageNodeId: string | null;
  toolCallId: string | null;
  modelId: string;
  modelKey: string;
  connectionName: string;
  imageProtocol: ImageProviderProtocol;
  operation: ImageGenerationOperation;
  prompt: string;
  input: ImageGenerationInput;
  status: ImageGenerationJobStatus;
  progress: number | null;
  providerJobId: string | null;
  outputAssets: ImageAssetDto[];
  revisedPrompt: string | null;
  error: { code: string; message: string; i18n?: LocalizedMessage } | null;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
}

export interface ImageSessionSummaryDto {
  id: string;
  title: string;
  coverAsset: ImageAssetDto | null;
  nodeCount: number;
  activeCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface ImageSessionNodeDto {
  id: string;
  sessionId: string;
  selectedJobId: string;
  versions: ImageGenerationJobDto[];
  createdAt: number;
  updatedAt: number;
}

export interface ImageSessionDto extends ImageSessionSummaryDto {
  draft: ImageSessionDraft;
  assets: ImageAssetDto[];
  nodes: ImageSessionNodeDto[];
}

export interface VisionAnalysisDto {
  errorI18n?: LocalizedMessage;
  id: string;
  asset: ImageAssetDto;
  status: "running" | "completed" | "failed";
  model: GeneratedModelDto;
  description: string | null;
  usage: UsageDto;
  cached: boolean;
  error: string | null;
  createdAt: number;
  completedAt: number | null;
}

export interface GenerationDto {
  id: string;
  version: number;
  generationKind: RoleplayGenerationTrigger;
  status: GenerationStatus;
  connectionName: string;
  protocol: GenerationProtocol;
  modelKey: string;
  /** Effective settings actually used for this generation. */
  settings: GenerationSettings;
  generatedAgent?: GeneratedAgentDto | null;
  blocks: GenerationBlockDto[];
  toolCalls: ToolCallDto[];
  visionAnalyses: VisionAnalysisDto[];
  usage: UsageDto;
  stopReason: string | null;
  error: { code: string; message: string; i18n?: LocalizedMessage } | null;
  context: {
    policy: ContextPolicy;
    strategy?: "raw" | "full" | "trim" | "summary" | "summary-trim" | "acp-managed";
    omittedMessages: number;
    estimatedInputTokens: number;
    summaryUsed: boolean;
    summaryId?: string | null;
    fallbackReason?: string | null;
    compactedSteps?: number;
    compactedThroughStep?: number | null;
    compactionCount?: number;
    prunedSteps?: number;
    acpSessionId?: string | null;
    acpPromptDelivery?: AcpSystemPromptDeliveryMode | "none" | null;
    acpBridgedTools?: number;
    acpPassthroughMcpServers?: string[];
  } | null;
  createdAt: number;
  completedAt: number | null;
}

export interface MessageDto {
  id: string;
  ordinal: number;
  role: "user" | "assistant";
  text: string | null;
  attachments: FileAssetDto[];
  generatedModel: GeneratedModelDto | null;
  activeGenerationId: string | null;
  generations: GenerationDto[];
  greeting: GreetingMessageDto | null;
  imageGenerationJob?: ImageGenerationJobDto | null;
  createdAt: number;
}

export interface QueuedMessageDto {
  errorI18n?: LocalizedMessage;
  mode?: "queue" | "steer";
  id: string;
  conversationId: string;
  text: string;
  attachments: FileAssetDto[];
  status: "pending" | "dispatching" | "failed";
  error: string | null;
  createdAt: number;
  generationId: string | null;
}

const messageTextSchema = z.string().trim().max(1_000_000).default("");
const imageAssetIdsSchema = z.array(z.string().uuid()).max(MAX_IMAGES_PER_MESSAGE).default([]);
const fileAssetIdsSchema = z.array(z.string().uuid()).max(MAX_ATTACHMENTS_PER_MESSAGE);

export const sendMessageSchema = z.object({
  clientSubmissionId: z.string().uuid().optional(),
  text: messageTextSchema,
  assetIds: fileAssetIdsSchema.optional(),
  imageAssetIds: imageAssetIdsSchema
}).refine((value) => value.text.length > 0 || (value.assetIds?.length ?? 0) > 0 || value.imageAssetIds.length > 0, {
  message: "Message text or at least one attachment is required"
});

export const steerQueueSchema = z.object({ scope: z.enum(["first", "all"]) });
export type SteerQueueInput = z.infer<typeof steerQueueSchema>;

export const startConversationSchema = sendMessageSchema.extend({
  agentId: z.string().uuid(),
  greetingIndex: z.number().int().nonnegative().max(100).default(0),
  executionOverrides: conversationExecutionOverridesSchema.default({}),
  workspacePath: z.string().max(4096).nullable().default(null)
});

export const retryGenerationSchema = z.object({});

export const forkConversationSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("edit"),
    messageId: z.string().uuid(),
    text: messageTextSchema,
    assetIds: fileAssetIdsSchema.optional(),
    imageAssetIds: imageAssetIdsSchema
  }).refine((value) => value.text.length > 0 || (value.assetIds?.length ?? 0) > 0 || value.imageAssetIds.length > 0, {
    message: "Message text or at least one attachment is required"
  }),
  z.object({
    mode: z.literal("continue"),
    throughMessageId: z.string().uuid().nullable()
  }),
  z.object({
    mode: z.literal("greeting"),
    messageId: z.string().uuid(),
    greetingIndex: z.number().int().nonnegative().max(100)
  })
]);
export type ForkConversationInput = z.input<typeof forkConversationSchema>;

export const patchConversationSchema = z.object({
  modelId: z.string().min(1).max(200).nullable().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  agentId: z.string().uuid().nullable().optional(),
  executionOverrides: conversationExecutionOverridesSchema.optional(),
  draft: z.string().max(1_000_000).optional(),
  workspacePath: z.string().max(4096).nullable().optional()
});
export type PatchConversationInput = z.infer<typeof patchConversationSchema>;

export const imageUploadSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  dataBase64: z.string().min(1).max(7_500_000).regex(/^[A-Za-z0-9+/]*={0,2}$/)
});
export type ImageUploadInput = z.infer<typeof imageUploadSchema>;

export const fileUploadMetadataSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().max(255).default("application/octet-stream")
});
export type FileUploadMetadata = z.infer<typeof fileUploadMetadataSchema>;

export const FILE_UPLOAD_CHUNK_BYTES = 4 * 1024 ** 2;
export const fileUploadInputSchema = fileUploadMetadataSchema.extend({
  id: z.string().uuid(),
  // "image" enters the model context and is limited by the image setting;
  // "file" is stored as an attachment even when its bytes are an image.
  kind: z.enum(["file", "image"]).default("file"),
  byteSize: z.number().int().positive().max(MAX_ATTACHMENT_FILE_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/)
});
/** `kind` is optional so uploads created before it existed keep sniffing image bytes. */
export type FileUploadInput = Omit<z.infer<typeof fileUploadInputSchema>, "kind"> & { kind?: "file" | "image" };
export interface FileUploadDto extends FileUploadInput {
  offset: number;
  state: "uploading" | "checking" | "completed" | "failed";
  expiresAt: number;
  asset: FileAssetDto | null;
  error: string | null;
}


export interface GenerationCreatedDto {
  userMessageId?: string;
  assistantMessageId: string;
  generationId: string;
}

export interface ConversationStartedDto {
  conversation: ConversationDto;
  generation: GenerationCreatedDto;
}

export type SubmissionAcceptedDto = {
  clientSubmissionId: string;
  sourceId: string;
  conversation: ConversationDto;
  messages: MessageDto[];
} & (
  | { kind: "start"; result: ConversationStartedDto }
  | { kind: "send"; result: GenerationCreatedDto }
  | { kind: "queue"; result: QueuedMessageDto }
);

export interface ConversationForkDto {
  conversation: ConversationDto;
  generation: GenerationCreatedDto | null;
}

export interface ContextSummaryDto {
  id: string;
  conversationId: string;
  throughOrdinal: number;
  text: string;
  connectionId: string;
  modelKey: string;
  usage: UsageDto;
  createdAt: number;
}

export type GenerationEvent =
  | { type: "snapshot"; generation: GenerationDto }
  | { type: "block-delta"; generationId: string; block: GenerationBlockDto }
  /** `block.content` holds only the text after `offset`; the client appends it to what it has. */
  | { type: "block-append"; generationId: string; block: GenerationBlockDto; offset: number }
  | { type: "usage"; generationId: string; usage: UsageDto }
  | { type: "context"; generationId: string; context: NonNullable<GenerationDto["context"]> }
  | { type: "tool-call"; generationId: string; toolCall: ToolCallDto }
  | { type: "vision-analysis"; generationId: string; analysis: VisionAnalysisDto }
  | { type: "status"; generationId: string; status: GenerationStatus; stopReason?: string }
  | { type: "error"; generationId: string; code: string; message: string; i18n?: LocalizedMessage };

export const continueGenerationInputSchema = z.object({
  action: z.enum(["continue", "unlimited", "stop"]),
  additionalRounds: z.number().int().positive().max(10_000).optional()
});
export type ContinueGenerationInput = z.infer<typeof continueGenerationInputSchema>;

export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    i18n: z.object({ key: z.string(), params: z.record(z.string(), z.union([z.string(), z.number()])).optional() }).optional(),
    details: z.unknown().optional()
  })
});
export type ApiError = z.infer<typeof apiErrorSchema>;

export const toolApprovalInputSchema = z.object({
  approved: z.boolean(),
  reason: z.string().max(2_000).optional()
});

export const toolSettingsInputSchema = z.object({
  enabled: z.record(z.string(), z.boolean()).optional(),
  workspaceShellEnabled: z.boolean().optional()
});
export type ToolSettingsInput = z.infer<typeof toolSettingsInputSchema>;

export interface ToolSettingsDto {
  enabled: Record<string, boolean>;
  workspaceShellEnabled: boolean;
  workspacePath: string;
  skillsPath: string;
}

export interface ToolCatalogItemDto {
  errorI18n?: LocalizedMessage;
  name: string;
  label: string;
  description: string;
  category: "web" | "local" | "workspace" | "memory" | "conversation" | "skill" | "mcp" | "background" | "plugin" | "app";
  requiresApproval: boolean;
  available: boolean;
  approvalMode?: "always" | "never" | "dynamic";
  sourceKind?: "builtin" | "plugin" | "mcp";
  sourceId?: string;
  sourceName?: string;
  revision?: string;
  operationalState?: "loaded" | "pending-reload" | "error" | "unloaded";
  error?: string | null;
}

export const containerResourceNodeSchema = z.enum(["official", "tuna", "ustc"]);
export type ContainerResourceNode = z.infer<typeof containerResourceNodeSchema>;
export const containerResourceFileSchema = z.object({
  name: z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().positive().max(20 * 1024 ** 3),
  url: z.string().url().refine(value => value.startsWith("https://")),
  mirrors: z.object({ tuna: z.string().url().startsWith("https://mirrors.tuna.tsinghua.edu.cn/").optional(), ustc: z.string().url().startsWith("https://mirrors.ustc.edu.cn/").optional() }).optional()
});
export const containerResourceDefinitionSchema = z.object({
  id: z.string().min(1).max(100).regex(/^[a-z0-9][a-z0-9._-]*$/),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).default(""),
  version: z.string().min(1).max(100),
  dependencies: z.array(z.string().min(1).max(300)).max(100).default([]),
  variants: z.array(z.object({
    platform: z.enum(["linux/amd64", "linux/arm64"]),
    distro: z.literal("alpine-3.24"),
    files: z.array(containerResourceFileSchema).min(1).max(500).refine(files => new Set(files.map(file => file.name)).size === files.length, "Duplicate resource filename"),
    install: z.string().min(1).max(20000),
    verify: z.string().min(1).max(10000)
  })).min(1).max(2).refine(variants => new Set(variants.map(variant => variant.platform)).size === variants.length, "Duplicate resource platform")
});
export type ContainerResourceDefinition = z.infer<typeof containerResourceDefinitionSchema>;
export type ContainerResourceFile = z.infer<typeof containerResourceFileSchema>;
export interface ContainerResourceRevision {
  id: string; revision: string; source: string; definition: ContainerResourceDefinition;
}
export interface ContainerResourceItem extends ContainerResourceRevision {
  available: boolean; availabilityError?: string; files: Array<ContainerResourceFile & { cached: boolean; downloadUrl: string }>;
}
export interface ContainerResourceJob {
  id: string; key: string; kind: "download" | "prepare"; state: "running" | "complete" | "error" | "cancelled";
  message: string; completedBytes: number; totalBytes: number; error: string | null; updatedAt: number;
}
export interface ContainerResourceCatalog {
  node: ContainerResourceNode; platform: string; resources: ContainerResourceItem[];
  jobs: ContainerResourceJob[]; cacheBytes: number;
}

export const pluginManifestSchema = z.object({
  id: z.string().min(1).max(100).regex(/^[a-z0-9][a-z0-9._-]*$/),
  name: z.string().trim().min(1).max(200),
  version: z.string().trim().min(1).max(100),
  apiVersion: z.literal(1),
  entry: z.string().min(1).max(500).optional(),
  containerResources: z.array(containerResourceDefinitionSchema).max(100).default([]).refine(resources => new Set(resources.map(resource => resource.id)).size === resources.length, "Duplicate resource id"),
  description: z.string().max(20_000).default(""),
  configSchema: z.record(z.string(), z.unknown()).optional(),
  secretFields: z.array(z.string().min(1).max(200)).max(100).default([])
}).refine(value => Boolean(value.entry) || value.containerResources.length > 0, "Plugin needs an entry or container resources");
export type PluginManifest = z.infer<typeof pluginManifestSchema>;

export interface PluginDto {
  id: string;
  manifest: PluginManifest;
  revision: string;
  sourcePath: string;
  state: "loaded" | "pending-reload" | "error" | "unloaded";
  error: string | null;
  config: Record<string, unknown>;
  configuredSecretFields: string[];
  installedAt: number;
  updatedAt: number;
}

export interface SkillDto {
  id: string;
  name: string;
  description: string;
  revision: string;
  sourcePath: string;
  state: "loaded" | "pending-reload" | "error" | "unloaded";
  error: string | null;
  requiredTools: string[];
  recommendedApprovals: Record<string, ApprovalPolicy>;
  bundled: boolean;
  /** Optional on input-facing consumers for compatibility; server DTOs always include it. */
  sourceKind?: "bundled" | "manual" | "agents";
  compatibility?: string | null;
  installedAt: number;
  updatedAt: number;
}

export interface SkillDiscoveryError {
  path: string;
  message: string;
}

export interface SkillDiscoverySummary {
  discovered: number;
  updated: number;
  unchanged: number;
  unloaded: number;
  errors: SkillDiscoveryError[];
}

export const backgroundTaskStatusSchema = z.enum([
  "queued", "starting", "running", "completed", "failed", "stopped", "timed_out", "interrupted"
]);
export type BackgroundTaskStatus = z.infer<typeof backgroundTaskStatusSchema>;

export interface BackgroundTaskDto {
  errorI18n?: LocalizedMessage;
  id: string;
  conversationId: string;
  generationId: string;
  agentId: string | null;
  agentName: string;
  agentRevision: number;
  command: string;
  mode: "pipe" | "pty";
  workspacePath: string;
  status: BackgroundTaskStatus;
  expectedDurationMs: number | null;
  hardTimeoutMs: number | null;
  overdue: boolean;
  exitCode: number | null;
  error: string | null;
  outputCursor: number;
  earliestCursor: number;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
}

export interface BackgroundTaskEventDto {
  id: number;
  taskId: string;
  type: "state" | "output" | "write" | "stop" | "warning";
  reason: string | null;
  data: Record<string, unknown>;
  createdAt: number;
}

export interface DirectoryEntryDto {
  name: string;
  path: string;
  directory: boolean;
  hidden: boolean;
}

export interface DirectoryListingDto {
  path: string;
  parentPath: string | null;
  entries: DirectoryEntryDto[];
}

/** Lightweight state for browser notifications; excludes message and tool content. */
export interface GenerationNotificationState {
  generationId: string;
  conversationId: string;
  messageId: string;
  conversationTitle: string;
  status: GenerationStatus;
  stopReason: string | null;
  pendingTools: Array<{ id: string; name: string; stepIndex: number }>;
}

export type AppEvent =
  | { id: number; type: "submission-accepted"; submission: SubmissionAcceptedDto }
  | { id: number; type: "container-resource"; job: ContainerResourceJob }
  | { id: number; type: "resync" }
  | { id: number; type: "generation-state"; generation: GenerationNotificationState }
  | { id: number; type: "generation-snapshot"; sourceId: string; active: GenerationNotificationState[] }
  | { id: number; type: "message-queue"; conversationId: string; generation?: GenerationCreatedDto }
  | { id: number; type: "task"; taskId: string; task: BackgroundTaskDto }
  | { id: number; type: "task-output"; taskId: string; cursor: number }
  | { id: number; type: "plugin"; pluginId: string; state: PluginDto["state"]; message?: string }
  | { id: number; type: "skill"; skillId: string; state: SkillDto["state"]; message?: string }
  | { id: number; type: "image-generation"; jobId: string; conversationId: string; job: ImageGenerationJobDto }
  | { id: number; type: "image-session-generation"; jobId: string; imageSessionId: string; imageNodeId: string; job: ImageGenerationJobDto }
  | { id: number; type: "resource-changed"; resource: "container-resources" | "agents" | "conversations" | "settings" | "connections" | "models" | "mcp" | "skills" | "plugins" | "tools" | "memories" | "acp"; resourceId?: string };

const mcpServerFields = {
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .refine((value) => !/[\r\n\t]/.test(value), "名称不能包含换行或制表符"),
  url: z
    .string()
    .trim()
    .url("请输入有效的 HTTP/HTTPS 地址")
    .refine((value) => /^https?:\/\//i.test(value), "URL 必须以 http:// 或 https:// 开头"),
  headers: z.record(z.string(), z.string().max(4096)),
  enabled: z.boolean(),
  acpPassthrough: z.boolean()
};

export const mcpServerInputSchema = z.object({
  ...mcpServerFields,
  headers: mcpServerFields.headers.default({}),
  enabled: mcpServerFields.enabled.default(true),
  acpPassthrough: mcpServerFields.acpPassthrough.default(false)
});
export type McpServerInput = z.input<typeof mcpServerInputSchema>;

export const mcpServerPatchSchema = z.object(mcpServerFields).partial();
export type McpServerPatch = z.infer<typeof mcpServerPatchSchema>;

export interface McpServerDto {
  id: string;
  name: string;
  url: string;
  headerNames: string[];
  enabled: boolean;
  acpPassthrough?: boolean;
  detectedTransport?: "http" | "sse" | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export const memoryInputSchema = z.object({ content: z.string().trim().min(1).max(20_000) });
export type MemoryInput = z.infer<typeof memoryInputSchema>;
export const memoryIdParamsSchema = z.object({ id: z.coerce.number().int().positive() });

export interface MemoryDto {
  id: number;
  content: string;
  createdAt: number;
  updatedAt: number;
}

/** Read-only snapshots used for device-local history downloads. */
export interface OfflineManifestDto {
  sourceId: string;
  settings: AppSettings;
  agents: AgentSummaryDto[];
  connections: ConnectionDto[];
  models: ModelDto[];
  acpProfiles?: AcpProfileDto[];
  conversations: Array<ConversationDto & { cacheRevision: number }>;
}
export interface OfflineConversationDto {
  sourceId: string;
  revision: number;
  conversation: ConversationDto;
  messages: MessageDto[];
}

/** Public login capabilities contain no provider credentials. */
export interface AuthenticationMethodsDto {
  password: boolean;
  oidc: boolean;
  oidcLabel: string | null;
  oidcLoginPath: string | null;
}
export interface AuthenticationSessionDto {
  method: "password" | "oidc";
  password: boolean;
  identity: string | null;
}

/* Workspace File Explorer & Universal File Preview ------------------------- */

export const workspaceFileScopeSchema = z.enum(["project", "attachments"]);
export type WorkspaceFileScope = z.infer<typeof workspaceFileScopeSchema>;

export const workspaceFileSortSchema = z.enum(["name", "modified", "size"]);
export type WorkspaceFileSort = z.infer<typeof workspaceFileSortSchema>;

export const filePreviewKindSchema = z.enum([
  "code",
  "markdown",
  "html",
  "svg",
  "image",
  "video",
  "audio",
  "pdf",
  "spreadsheet",
  "json",
  "docx",
  "pptx",
  "zip",
  "binary"
]);
export type FilePreviewKind = z.infer<typeof filePreviewKindSchema>;

export const filePreviewSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("asset"),
    assetId: z.string().uuid(),
    zipEntry: z.string().min(1).max(2048).optional()
  }),
  z.object({
    kind: z.literal("workspace"),
    conversationId: z.string().uuid(),
    path: z.string().min(1).max(4096),
    scope: workspaceFileScopeSchema.default("project"),
    zipEntry: z.string().min(1).max(2048).optional()
  })
]);
export type FilePreviewSource = z.infer<typeof filePreviewSourceSchema>;
export type FilePreviewSourceInput = z.input<typeof filePreviewSourceSchema>;

export interface WorkspaceFileEntryDto {
  name: string;
  /** POSIX-style path relative to the workspace root. */
  path: string;
  kind: "file" | "directory";
  size: number;
  modifiedAt: number;
  hidden: boolean;
  extension: string;
  previewKind: FilePreviewKind | null;
}

export interface WorkspaceFileTreeDto {
  scope: WorkspaceFileScope;
  rootLabel: string;
  path: string;
  entries: WorkspaceFileEntryDto[];
}

export interface WorkspaceFileSearchDto {
  scope: WorkspaceFileScope;
  query: string;
  entries: WorkspaceFileEntryDto[];
  truncated: boolean;
}

export interface FilePreviewMetaDto {
  fileName: string;
  relativePath: string | null;
  zipEntry: string | null;
  byteSize: number;
  modifiedAt: number | null;
  revision: string;
  sha256: string | null;
  mimeType: string;
  extension: string;
  previewKind: FilePreviewKind;
  canPreview: boolean;
  canViewSource: boolean;
  tooLargeReason: string | null;
  language: string | null;
  transcodedImage?: boolean;
  imageDimensions?: { width: number; height: number } | null;
  sheets?: string[];
  slideCount?: number;
  zipEntryCount?: number;
  passwordRequired?: boolean;
  legacyOfficeFormat?: boolean;
}

/** [text, lightColor, darkColor] compact token tuple for dual-theme Shiki highlighting. */
export type HighlightToken = readonly [string, string, string];

export interface FilePreviewFrontmatterRowDto {
  key: string;
  value: string;
}

export interface FilePreviewTextDto {
  revision: string;
  mode: "highlighted" | "plain";
  language: string | null;
  totalLines: number;
  lineOffset: number;
  lines: string[];
  tokens?: HighlightToken[][];
  frontmatter?: FilePreviewFrontmatterRowDto[];
  body?: string;
  truncated: boolean;
}

export interface FilePreviewTableCellDto {
  display: string;
  raw?: string | number | boolean | null;
  formula?: string | null;
  type?: "string" | "number" | "boolean" | "date" | "error" | "empty";
  format?: string | null;
  truncated?: boolean;
}

export interface FilePreviewTableDto {
  revision: string;
  format: "xlsx" | "csv" | "tsv" | "jsonl";
  sheets: string[];
  activeSheet: string;
  totalRows: number;
  totalCols: number;
  rowOffset: number;
  colOffset: number;
  rowLimit: number;
  colLimit: number;
  headers: string[];
  rows: FilePreviewTableCellDto[][];
  issues?: Array<{ row: number; col?: number; message: string }>;
  searchMatches?: Array<{ row: number; col: number }>;
}

export interface FilePreviewDocxHeadingDto {
  level: number;
  text: string;
  id: string;
}

export interface FilePreviewDocxDto {
  kind: "docx";
  revision: string;
  html: string;
  headings: FilePreviewDocxHeadingDto[];
  warnings: string[];
}

export interface FilePreviewPptxSlideBlockDto {
  type: "heading" | "paragraph" | "list" | "table" | "image";
  text?: string;
  items?: string[];
  rows?: string[][];
  imageUrl?: string;
  alt?: string;
}

export interface FilePreviewPptxSlideDto {
  index: number;
  title: string | null;
  blocks: FilePreviewPptxSlideBlockDto[];
}

export interface FilePreviewPptxDto {
  kind: "pptx";
  revision: string;
  slideCount: number;
  slides: FilePreviewPptxSlideDto[];
}

export interface FilePreviewZipEntryDto {
  path: string;
  name: string;
  directory: boolean;
  size: number;
  compressedSize: number;
  previewKind: FilePreviewKind | null;
}

export interface FilePreviewZipDto {
  kind: "zip";
  revision: string;
  entryCount: number;
  totalUncompressedBytes: number;
  totalCompressedBytes: number;
  entries: FilePreviewZipEntryDto[];
  truncated: boolean;
}

export interface FilePreviewBinaryDto {
  kind: "binary";
  revision: string;
  hexPreview: Array<{ offset: string; hex: string; ascii: string }>;
}

export type FilePreviewDocumentDto =
  | FilePreviewDocxDto
  | FilePreviewPptxDto
  | FilePreviewZipDto
  | FilePreviewBinaryDto;

export interface FilePreviewPdfOutlineItemDto {
  title: string;
  page: number;
  children?: FilePreviewPdfOutlineItemDto[];
}

export interface FilePreviewPdfInfoDto {
  revision: string;
  pageCount: number;
  encrypted: boolean;
  outline: FilePreviewPdfOutlineItemDto[];
}

export interface FilePreviewPdfTextDto {
  revision: string;
  page: number;
  text: string;
  width: number;
  height: number;
}

export interface FilePreviewPdfSearchDto {
  revision: string;
  query: string;
  matches: Array<{ page: number; snippet: string; count: number }>;
  truncated: boolean;
}

export interface MediaTicketDto {
  ticket: string;
  expiresAt: number;
}
