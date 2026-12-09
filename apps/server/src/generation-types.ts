import type { ProviderMessage } from "@llm-chat/providers";
import type {
  AcpAgentConfig,
  AcpProfileDto,
  AgentRuntime,
  ExecutionEnvironment,
  AgentSearchConfig,
  AgentRoleplayConfig,
  CharacterCardV2,
  ConnectionDto,
  ContextPolicy,
  ConversationRoleplayState,
  FileAssetDto,
  GenerationDto,
  GenerationProtocol,
  GenerationSettings,
  ImageAssetDto,
  ProviderProtocol,
  ReasoningEffort,
  ReasoningSelection,
  RoleplayGenerationTrigger,
  ToolPolicy
} from "@llm-chat/contracts";

export interface ConnectionRecord extends ConnectionDto {
  /** Connection-level requests only (listing models); model requests use resolveModelProtocol. */
  protocol: ProviderProtocol;
  apiKey: string;
  secretHeaders: Record<string, string>;
}

export interface AcpProfileRecord extends AcpProfileDto {
  env: Record<string, string>;
}

export interface ConversationAcpSessionRecord {
  conversationId: string;
  acpProfileId: string;
  cwd: string;
  acpSessionId: string;
  configFingerprint: string;
  promptHash: string;
  skillRootPath: string | null;
  lastUsedAt: number;
  createdAt: number;
}

export interface ContextGenerationStep extends ProviderMessage {
  stepIndex?: number;
  imageAssets?: ImageAssetDto[];
}

export interface GenerationStepCompactionRecord {
  id: string;
  generationId: string;
  throughStepIndex: number;
  text: string;
  connectionId: string;
  modelKey: string;
  usage: import("@llm-chat/contracts").UsageDto;
  compactionCount: number;
  createdAt: number;
}

export interface ContextMessageRecord {
  generationId?: string;
  stepCompaction?: GenerationStepCompactionRecord;
  steps?: ContextGenerationStep[];
  messageId: string;
  ordinal: number;
  role: "user" | "assistant";
  text: string;
  images?: ImageAssetDto[];
  files?: FileAssetDto[];
  providerPayload?: unknown;
  providerConnectionId?: string;
  providerProtocol?: ProviderProtocol;
  providerModelKey?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  toolResults?: Array<{ callId: string; name: string; content: string; isError?: boolean }>;
}

export interface GenerationRecord {
  id: string;
  assistantMessageId: string;
  conversationId: string;
  connectionId: string;
  modelId: string;
  modelKey: string;
  protocol: GenerationProtocol;
  settings: GenerationSettings;
  generationKind: RoleplayGenerationTrigger;
  agentSnapshot: AgentSnapshot;
  status: GenerationDto["status"];
}

export interface AgentSnapshot {
  agentId: string | null;
  name: string;
  revision: number;
  card: CharacterCardV2;
  userProfile: { displayName: string; description: string };
  baseSystemPrompt: string;
  roleplay: AgentRoleplayConfig;
  roleplayState: ConversationRoleplayState;
  generationKind: RoleplayGenerationTrigger;
  workspacePath: string | null;
  extensionsPinned: boolean;
  skillRevisions: Record<string, string>;
  toolRevisions: Record<string, string>;
  execution: {
    runtime?: AgentRuntime;
    acp?: AcpAgentConfig;
    acpOverrides?: {
      modelValue?: string | null;
      effortValue?: string | null;
      modeValue?: string | null;
    };
    environment?: ExecutionEnvironment;
    modelId: string;
    visionModelId: string | null;
    search: AgentSearchConfig;
    contextPolicy: ContextPolicy;
    reasoningEffort: ReasoningEffort;
    reasoningSelection?: ReasoningSelection;
    settings: GenerationSettings;
    tools: ToolPolicy;
    enabledSkillIds: string[];
    maxToolRounds: number | null;
    maxBackgroundTasks: number | null;
    taskLogLimitBytes: number | null;
  };
}

