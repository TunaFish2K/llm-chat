import type { AuthenticationMethodsDto, AuthenticationSessionDto } from "@llm-chat/contracts";
import type { ContainerResourceCatalog, ContainerResourceJob, ContainerResourceNode } from "@llm-chat/contracts";
import { ApiRequestError, channelFetch, httpRequest, uploadFileHttp, type HttpResult } from "./http-client";
import { clearChannelToken, setChannelToken } from "./server-channel";
import { conversationDeleted, DeletedConversationError, localDeletions, markConversationsDeleted, trackConversationRequest } from "./conversation-lifecycle";
import { markOffline, offlineRequest, offlineStore } from "./offline-history";
import type {
  AcpDetectedCapabilities,
  AcpProfileDto,
  AcpProfileInput,
  AcpProfilePatch,
  AcpTerminalAuthSessionDto,
  AgentRuntime,
  ContainerEngineDto,
  ConversationEnvironmentDto,
  AgentDto,
  AgentInput,
  AgentSearchSecretDto,
  AgentSearchSecretInput,
  AgentSummaryDto,
  AppSettings,
  AppSettingsUpdate,
  BackgroundTaskDto,
  BackgroundTaskEventDto,
  ConnectionBalanceDto,
  ConnectionDto,
  ConnectionInput,
  ContextSummaryDto,
  ConversationDto,
  ConversationExecutionOverrides,
  ConversationRoleplayState,
  ConversationRoleplayStatePatch,
  RoleplayScriptExecutionDto,
  ConversationForkDto,
  ConversationStartedDto,
  DirectoryListingDto,
  GenerationCreatedDto,
  GenerationDto,
  ForkConversationInput,
  FileAssetDto,
  FilePreviewDocumentDto,
  FilePreviewMetaDto,
  FilePreviewPdfInfoDto,
  FilePreviewPdfSearchDto,
  FilePreviewPdfTextDto,
  FilePreviewSource,
  FilePreviewTableDto,
  FilePreviewTextDto,
  MediaTicketDto,
  WorkspaceFileScope,
  WorkspaceFileSearchDto,
  WorkspaceFileSort,
  WorkspaceFileTreeDto,
  ImageAssetDto,
  ImageGenerationInput,
  ImageGenerationJobDto,
  ImageModelOptionDto,
  ImageSessionDraft,
  ImageSessionDto,
  ImageSessionNodeDto,
  ImageSessionSummaryDto,
  McpServerDto,
  McpServerInput,
  McpServerPatch,
  MemoryDto,
  MemoryInput,
  MessageDto,
  ModelDto,
  ModelInput,
  PluginDto,
  SkillDiscoverySummary,
  SkillDto,
  ToolCatalogItemDto,
  ToolSettingsDto,
  ToolSettingsInput
} from "@llm-chat/contracts";

export { ApiRequestError, onAuthRequired } from "./http-client";

interface RequestContext {
  conversationId?: string;
  deletesConversation?: boolean;
  networkOnly?: boolean;
  allowOffline?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  retries?: number;
}

async function request<T>(method: string, path: string, body?: unknown, context: RequestContext = {}): Promise<T> {
  const { conversationId, deletesConversation: deleting = false } = context;
  if (conversationId && conversationDeleted(conversationId)) throw new DeletedConversationError();
  if (deleting && conversationId) localDeletions.add(conversationId);
  const controller = new AbortController();
  const untrack = conversationId ? trackConversationRequest(conversationId, controller) : () => {};
  try {
    const result = await performRequest<T>(method, path, body, context.signal ? AbortSignal.any([controller.signal, context.signal]) : controller.signal, context);
    if (deleting && conversationId && result.status === 204) markConversationsDeleted([conversationId], true);
    if (!deleting && conversationId && conversationDeleted(conversationId)) throw new DeletedConversationError();
    return result.data;
  } catch (error) {
    if (conversationId && error instanceof ApiRequestError && error.status === 404 && error.code === "conversation_not_found") {
      markConversationsDeleted([conversationId]);
    } else if (conversationId && conversationDeleted(conversationId)) throw new DeletedConversationError();
    throw error;
  } finally {
    untrack();
    if (deleting && conversationId) localDeletions.delete(conversationId);
  }
}

async function performRequest<T>(method: string, path: string, body: unknown, signal: AbortSignal, context: RequestContext = {}): Promise<HttpResult<T>> {
  const offline = async (): Promise<HttpResult<T>> => ({ data: await offlineRequest(path) as T, status: 200 });
  try {
    const options = {
      ...(context.retries !== undefined ? { retries: context.retries } : {}),
      ...(context.timeoutMs !== undefined ? { timeoutMs: context.timeoutMs } : {})
    };
    const result = await httpRequest<T>(method, path, body, signal, options);
    if (offlineStore.get().offline) offlineStore.set({ offline: false });
    return result;
  } catch (error) {
    if (signal.aborted) throw error;
    if (!context.networkOnly && method === "GET" && error instanceof ApiRequestError) {
      if ([502, 503, 504].includes(error.status)) { markOffline(); return offline(); }
      if (error.status === 0) {
        markOffline();
        try { return await offline(); } catch { /* Preserve the network error when no snapshot exists. */ }
      }
    }
    throw error;
  }
}

async function uploadFile(file: File): Promise<FileAssetDto> {
  return uploadFileHttp(file);
}

export const api = {
  get: <T>(path: string, context?: RequestContext) => request<T>("GET", path, undefined, context),
  post: <T>(path: string, body?: unknown, context?: RequestContext) => request<T>("POST", path, body, context),
  put: <T>(path: string, body?: unknown, context?: RequestContext) => request<T>("PUT", path, body, context),
  patch: <T>(path: string, body?: unknown, context?: RequestContext) => request<T>("PATCH", path, body, context),
  delete: <T>(path: string, context?: RequestContext) => request<T>("DELETE", path, undefined, context)
};

async function setModelsEnabled(input: import("@llm-chat/contracts").ModelBatchEnableInput): Promise<ModelDto[]> {
  try {
    return await api.post<ModelDto[]>("/api/models/batch-enable", input);
  } catch (error) {
    // Frontend previews can run against the previous backend. Only a missing
    // route permits fallback: validation/auth/model errors must stay errors.
    if (!(error instanceof ApiRequestError) || error.status !== 404 || error.code !== "not_found") throw error;
  }
  const updated: ModelDto[] = [];
  // Serial writes stop on failure; the view refreshes authoritative state even
  // when this older, non-transactional API has completed only part of a batch.
  for (const id of new Set(input.modelIds)) {
    updated.push(await api.patch<ModelDto>(`/api/models/${encodeURIComponent(id)}`, { enabled: input.enabled }));
  }
  return updated;
}

interface ModelDiscoveryResult {
  discovered: number;
  created: ModelDto[];
  updated: ModelDto[];
  skipped: number;
  unmatched: number;
  warnings: string[];
}

async function discoverModels(id: string): Promise<ModelDiscoveryResult> {
  const result = await api.post<ModelDiscoveryResult>(`/api/connections/${id}/models/discover`, {}, { timeoutMs: 60_000, retries: 0 });
  // Older backends create enabled entries. Normalize only newly created rows;
  // existing choices must survive discovery. New backends need no extra write.
  const enabled = result.created.filter(model => model.enabled).map(model => model.id);
  if (enabled.length) {
    const disabled = new Map((await setModelsEnabled({ modelIds: enabled, enabled: false })).map(model => [model.id, model]));
    result.created = result.created.map(model => disabled.get(model.id) ?? model);
  }
  return result;
}

export interface BootstrapDto {
  sourceId?: string;
  settings: AppSettings;
  agents: AgentSummaryDto[];
  connections: ConnectionDto[];
  acpProfiles?: AcpProfileDto[];
  models: ModelDto[];
  conversations: ConversationDto[];
  messages?: MessageDto[];
}

export interface TaskDetailDto {
  task: BackgroundTaskDto;
  events: BackgroundTaskEventDto[];
}

export interface TaskOutputDto {
  task: BackgroundTaskDto;
  cursor: number;
  earliestCursor: number;
  gap: boolean;
  raw: string;
  text: string;
  screen: string | null;
}

export interface McpTestResult {
  ok: boolean;
  tools?: number;
  transport?: "http" | "sse";
  error?: string;
}

export interface AcpProbeResponseDto {
  ok: boolean;
  profile: AcpProfileDto;
  capabilities: AcpDetectedCapabilities;
  authRequiredError: string | null;
}

export const endpoints = {
  authenticationMethods: () => api.get<AuthenticationMethodsDto>("/api/auth/methods"),
  authenticationSession: () => api.get<AuthenticationSessionDto>("/api/auth/session"),
  logoutIdentityProvider: () => api.post<{ url: string | null }>("/api/auth/oidc/logout", {}),
  submission: (id: string, conversationId: string | null = null, kind: "start" | "send" | "queue" = "start") => api.get<import("@llm-chat/contracts").SubmissionAcceptedDto>(`/api/submissions/${encodeURIComponent(id)}?kind=${kind}${conversationId ? `&conversationId=${encodeURIComponent(conversationId)}` : ""}`, { networkOnly: true }),
  containerResources: () => request<ContainerResourceCatalog>("GET", "/api/container-resources"),
  setContainerResourceNode: (node: ContainerResourceNode) => request("PUT", "/api/container-resources/settings", { node }),
  downloadContainerResources: (ids: string[]) => request<ContainerResourceJob>("POST", "/api/container-resources/download", { ids }),
  cancelContainerResourceJob: (id: string) => request("POST", `/api/container-resources/jobs/${id}/cancel`, {}),
  clearContainerResourceCache: () => request("DELETE", "/api/container-resources/cache"),
  containerEngines: () => request<ContainerEngineDto[]>("GET", "/api/container-engines"),
  conversationEnvironments: (id: string) => request<ConversationEnvironmentDto[]>("GET", `/api/conversations/${id}/environments`),
  stopEnvironment: (id: string, environmentId: string, reset = false) => request<ConversationEnvironmentDto[]>("POST", `/api/conversations/${id}/environments/${environmentId}/stop`, { reset }),
  serviceSettings: () => api.get<import("@llm-chat/contracts").ServiceSettingsDto>("/api/tools/services"),
  updateServiceSettings: (input: import("@llm-chat/contracts").ServiceSettingsInput) => api.patch<import("@llm-chat/contracts").ServiceSettingsDto>("/api/tools/services", input),
  queueState: (id: string) => api.get<import("@llm-chat/contracts").MessageQueueStateDto>(`/api/conversations/${id}/queue`, { conversationId: id }),
  steerQueue: (id: string, scope: "first" | "all") => api.post<import("@llm-chat/contracts").MessageQueueStateDto>(`/api/conversations/${id}/queue/steer`, { scope }, { conversationId: id }),
  resumeQueue: (id: string) => api.post<{ ok: true }>(`/api/conversations/${id}/queue/resume`, {}, { conversationId: id }),
  queuedMessages: (id: string) => api.get<import("@llm-chat/contracts").QueuedMessageDto[]>(`/api/conversations/${id}/queued-messages`, { conversationId: id }),
  enqueueMessage: (id: string, text: string, assetIds: string[], mode: "queue" | "steer" = "queue", clientSubmissionId?: string, signal?: AbortSignal) => api.post<import("@llm-chat/contracts").QueuedMessageDto>(`/api/conversations/${id}/queued-messages`, { text, assetIds, mode, clientSubmissionId }, { conversationId: id, allowOffline: true, ...(signal ? { signal } : {}) }),
  searchConversations: (query: string, signal?: AbortSignal) => api.get<Array<{ conversationId: string; title: string; snippet: string; updatedAt: number }>>(`/api/conversations/search?query=${encodeURIComponent(query)}`, signal ? { signal } : {}),
  deleteQueuedMessage: (id: string, itemId?: string) => api.delete<void>(`/api/conversations/${id}/queued-messages${itemId ? `/${itemId}` : ""}`, { conversationId: id }),
  login: async (password: string) => {
    const result = await api.post<{ ok: true; token?: string }>("/api/auth/login", { password });
    if (result.token) setChannelToken(result.token);
    return result;
  },
  logout: async () => {
    try { return await api.post<undefined>("/api/auth/logout", {}); }
    finally { clearChannelToken(); }
  },
  changePassword: async (password: string) => {
    const result = await api.put<{ ok: true; sessionsRevoked: number; token?: string }>("/api/auth/password", { password });
    if (result.token) setChannelToken(result.token);
    return result;
  },

  bootstrap: (conversationId?: string, networkOnly = false) =>
    api.get<BootstrapDto>(`/api/bootstrap${conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : ""}`, { networkOnly }),
  settings: () => api.get<AppSettings>("/api/settings"),
  updateSettings: (patch: Omit<AppSettingsUpdate, "theme" | "uiPreferences">) => api.patch<AppSettings>("/api/settings", patch),

  agents: () => api.get<AgentSummaryDto[]>("/api/agents"),
  agentDefaults: () => api.get<{ baseSystemPrompt: string }>("/api/agents/defaults"),
  agent: (id: string) => api.get<AgentDto>(`/api/agents/${id}`),
  createAgent: (input: AgentInput) => api.post<AgentDto>("/api/agents", input),
  updateAgent: (id: string, patch: Partial<AgentInput>) => api.patch<AgentDto>(`/api/agents/${id}`, patch),
  selectAgentModel: (id: string, modelId: string) => api.patch<AgentDto>(`/api/agents/${id}/model-selection`, { modelId }),
  updateAgentSearchSecret: (id: string, input: AgentSearchSecretInput) =>
    api.patch<AgentSearchSecretDto>(`/api/agents/${id}/search-secret`, input),
  deleteAgent: (id: string) => api.delete<undefined>(`/api/agents/${id}`),
  importAgent: (fileName: string, dataBase64: string) =>
    api.post<AgentDto>("/api/agents/import", { fileName, dataBase64 }),
  setAgentAvatar: (id: string, fileName: string, dataBase64: string) =>
    api.put<AgentDto>(`/api/agents/${id}/avatar`, { fileName, dataBase64 }),
  deleteAgentAvatar: (id: string) => api.delete<undefined>(`/api/agents/${id}/avatar`),
  importRoleplayPreset: (id: string, fileName: string, dataBase64: string) =>
    api.post<AgentDto>(`/api/agents/${id}/roleplay/presets/import`, { fileName, dataBase64 }),
  uploadRoleplayAsset: (id: string, file: File, dataBase64: string, type: string) =>
    api.post<AgentDto>(`/api/agents/${id}/roleplay/assets`, {
      fileName: file.name, mimeType: file.type || "application/octet-stream", type, dataBase64
    }),
  deleteRoleplayAsset: (id: string, assetId: string) =>
    api.delete<undefined>(`/api/agents/${id}/roleplay/assets/${assetId}`),

  toolSettings: () => api.get<ToolSettingsDto>("/api/tools/settings"),
  updateToolSettings: (patch: ToolSettingsInput) => api.patch<ToolSettingsDto>("/api/tools/settings", patch),
  toolCatalog: (agentId?: string, runtime?: AgentRuntime) => {
    const params = new URLSearchParams();
    if (agentId) params.set("agentId", agentId);
    if (runtime) params.set("runtime", runtime);
    const query = params.toString();
    return api.get<ToolCatalogItemDto[]>(`/api/tools/catalog${query ? `?${query}` : ""}`);
  },

  plugins: () => api.get<PluginDto[]>("/api/plugins"),
  installPlugin: (sourcePath: string) => api.post<PluginDto>("/api/plugins/install", { sourcePath }, { timeoutMs: 300_000, retries: 0 }),
  configurePlugin: (id: string, config: Record<string, unknown>, secrets: Record<string, unknown>) =>
    api.patch<PluginDto>(`/api/plugins/${id}/config`, { config, secrets }),
  reloadPlugin: (id: string) => api.post<PluginDto>(`/api/plugins/${id}/reload`, {}, { timeoutMs: 300_000, retries: 0 }),
  unloadPlugin: (id: string) => api.post<PluginDto>(`/api/plugins/${id}/unload`, {}),
  removePlugin: (id: string) => api.delete<undefined>(`/api/plugins/${id}`),

  skills: () => api.get<SkillDto[]>("/api/skills"),
  discoverSkills: () => api.post<SkillDiscoverySummary>("/api/skills/discover", {}),
  installSkill: (sourcePath: string) => api.post<SkillDto>("/api/skills/install", { sourcePath }),
  reloadSkill: (id: string) => api.post<SkillDto>(`/api/skills/${id}/reload`, {}),
  removeSkill: (id: string) => api.delete<undefined>(`/api/skills/${id}`),

  memories: () => api.get<MemoryDto[]>("/api/memories"),
  createMemory: (input: MemoryInput) => api.post<MemoryDto>("/api/memories", input),
  updateMemory: (id: number, input: MemoryInput) => api.patch<MemoryDto>(`/api/memories/${id}`, input),
  deleteMemory: (id: number) => api.delete<undefined>(`/api/memories/${id}`),

  mcpServers: () => api.get<McpServerDto[]>("/api/mcp/servers"),
  createMcpServer: (input: McpServerInput) => api.post<McpServerDto>("/api/mcp/servers", input),
  updateMcpServer: (id: string, patch: McpServerPatch) => api.patch<McpServerDto>(`/api/mcp/servers/${id}`, patch),
  deleteMcpServer: (id: string) => api.delete<undefined>(`/api/mcp/servers/${id}`),
  testMcpServer: (id: string) => api.post<McpTestResult>(`/api/mcp/servers/${id}/test`, {}, { timeoutMs: 60_000, retries: 0 }),

  acpProfiles: () => api.get<AcpProfileDto[]>("/api/acp/profiles"),
  createAcpProfile: (input: AcpProfileInput) => api.post<AcpProfileDto>("/api/acp/profiles", input),
  updateAcpProfile: (id: string, patch: AcpProfilePatch) => api.patch<AcpProfileDto>(`/api/acp/profiles/${id}`, patch),
  deleteAcpProfile: (id: string) => api.delete<undefined>(`/api/acp/profiles/${id}`),
  probeAcpProfile: (id: string, discoverConfigOptions = false) =>
    api.post<AcpProbeResponseDto>(`/api/acp/profiles/${id}/probe`, { discoverConfigOptions }, { timeoutMs: 60_000, retries: 0 }),
  startAcpTerminalAuth: (id: string, methodId?: string) =>
    api.post<AcpTerminalAuthSessionDto>(`/api/acp/profiles/${id}/terminal-auth`, methodId ? { methodId } : {}, { retries: 0 }),
  getAcpTerminalAuth: (sessionId: string) =>
    api.get<AcpTerminalAuthSessionDto>(`/api/acp/terminal-auth/${sessionId}`),
  sendAcpTerminalAuthInput: (sessionId: string, data: string) =>
    api.post<AcpTerminalAuthSessionDto>(`/api/acp/terminal-auth/${sessionId}/input`, { data }),
  cancelAcpTerminalAuth: (sessionId: string) =>
    api.delete<AcpTerminalAuthSessionDto>(`/api/acp/terminal-auth/${sessionId}`),
  resetConversationAcpSession: (id: string) =>
    api.post<ConversationDto>(`/api/conversations/${id}/acp/reset`, {}, { conversationId: id }),

  connections: () => api.get<ConnectionDto[]>("/api/connections"),
  createConnection: (input: ConnectionInput) => api.post<ConnectionDto>("/api/connections", input),
  updateConnection: (id: string, patch: Partial<ConnectionInput>) =>
    api.patch<ConnectionDto>(`/api/connections/${id}`, patch),
  deleteConnection: (id: string) => api.delete<undefined>(`/api/connections/${id}`),
  connectionBalance: (id: string, refresh = false) =>
    api.get<ConnectionBalanceDto>(`/api/connections/${id}/balance${refresh ? "?refresh=1" : ""}`),
  testConnection: (id: string) => api.post<{ ok: true; modelsFound: number }>(`/api/connections/${id}/test`, {}, { timeoutMs: 60_000, retries: 0 }),
  discoverModels,

  models: (connectionId?: string) =>
    api.get<ModelDto[]>(`/api/models${connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : ""}`),
  createModel: (input: ModelInput) => api.post<ModelDto>("/api/models", input),
  setModelsEnabled,
  updateModel: (id: string, patch: Partial<ModelInput>) => api.patch<ModelDto>(`/api/models/${id}`, patch),
  deleteModel: (id: string) => api.delete<undefined>(`/api/models/${id}`),
  restoreModelCatalog: (id: string) => api.post<ModelDto>(`/api/models/${id}/catalog/restore`, {}),

  conversations: () => api.get<ConversationDto[]>("/api/conversations"),
  createConversation: (input: {
    title?: string;
    agentId: string;
    executionOverrides?: ConversationExecutionOverrides;
    workspacePath?: string | null;
  }) =>
    api.post<ConversationDto>("/api/conversations", input),
  startConversation: (input: {
    text: string;
    clientSubmissionId?: string;
    assetIds?: string[];
    imageAssetIds?: string[];
    agentId: string;
    greetingIndex?: number;
    executionOverrides?: ConversationExecutionOverrides;
    workspacePath?: string | null;
  }, signal?: AbortSignal) => api.post<ConversationStartedDto>("/api/conversations/start", input, { allowOffline: true, ...(signal ? { signal } : {}) }),
  conversation: (id: string) => api.get<ConversationDto>(`/api/conversations/${id}`, { conversationId: id }),
  updateConversation: (id: string, patch: Record<string, unknown>) =>
    api.patch<ConversationDto>(`/api/conversations/${id}`, patch, { conversationId: id }),
  selectConversationBranch: (id: string, branchId: string) =>
    api.patch<{ activeBranchId: string }>(`/api/conversations/${id}/active-branch`, { branchId }, { conversationId: id }),
  conversationRoleplayState: (id: string) =>
    api.get<ConversationRoleplayState>(`/api/conversations/${id}/roleplay-state`, { conversationId: id }),
  updateConversationRoleplayState: (id: string, patch: ConversationRoleplayStatePatch) =>
    api.patch<ConversationRoleplayState>(`/api/conversations/${id}/roleplay-state`, patch, { conversationId: id }),
  executeRoleplayScript: (id: string, input: { clientSubmissionId?: string; script?: string; quickReplyId?: string; trigger?: "new_chat" | "before_send" | "after_reply" | "lore_activated"; draft?: string }, signal?: AbortSignal) =>
    api.post<RoleplayScriptExecutionDto>(`/api/conversations/${id}/roleplay-scripts/execute`, input, { conversationId: id, allowOffline: true, ...(signal ? { signal } : {}) }),
  roleplayScriptAudit: (id: string) =>
    api.get<Array<Record<string, unknown>>>(`/api/conversations/${id}/roleplay-scripts/audit`, { conversationId: id }),
  deleteConversation: (id: string) => api.delete<undefined>(`/api/conversations/${id}`, { conversationId: id, deletesConversation: true }),
  forkConversation: (id: string, input: ForkConversationInput) =>
    api.post<ConversationForkDto>(`/api/conversations/${id}/forks`, input, { conversationId: id }),
  contextSummary: (id: string) => api.get<ContextSummaryDto | null>(`/api/conversations/${id}/context/compact`, { conversationId: id }),
  compactContext: (id: string) => api.post<ContextSummaryDto>(`/api/conversations/${id}/context/compact`, {}, { conversationId: id, timeoutMs: 600_000, retries: 0 }),
  messages: (conversationId: string) => api.get<MessageDto[]>(`/api/conversations/${conversationId}/messages`, { conversationId }),
  imageGenerations: (conversationId: string) => api.get<ImageGenerationJobDto[]>(`/api/conversations/${conversationId}/image-generations`, { conversationId }),
  startImageGeneration: (conversationId: string, input: ImageGenerationInput) =>
    api.post<ImageGenerationJobDto>(`/api/conversations/${conversationId}/image-generations`, input, { conversationId }),
  imageGeneration: (conversationId: string, id: string) => api.get<ImageGenerationJobDto>(`/api/image-generations/${id}`, { conversationId }),
  cancelImageGeneration: (conversationId: string, id: string) => api.post<ImageGenerationJobDto>(`/api/image-generations/${id}/cancel`, {}, { conversationId }),
  retryImageGeneration: (conversationId: string, id: string) => api.post<ImageGenerationJobDto>(`/api/image-generations/${id}/retry`, {}, { conversationId }),
  imageModels: () => api.get<ImageModelOptionDto[]>("/api/image-models", { networkOnly: true }),
  imageSessions: () => api.get<ImageSessionSummaryDto[]>("/api/image-sessions", { networkOnly: true }),
  imageSession: (id: string) => api.get<ImageSessionDto>(`/api/image-sessions/${id}`, { networkOnly: true }),
  createImageSession: (input: { title?: string; draft?: Partial<ImageSessionDraft> }) =>
    api.post<ImageSessionDto>("/api/image-sessions", input, { networkOnly: true }),
  updateImageSession: (id: string, patch: { title?: string; draft?: Partial<ImageSessionDraft> }) =>
    api.patch<ImageSessionDto>(`/api/image-sessions/${id}`, patch, { networkOnly: true }),
  deleteImageSession: (id: string) => api.delete<void>(`/api/image-sessions/${id}`, { networkOnly: true }),
  attachImageSessionAssets: (id: string, assetIds: string[]) =>
    api.post<ImageSessionDto>(`/api/image-sessions/${id}/assets`, { assetIds }, { networkOnly: true }),
  createImageSessionNode: (id: string, input: ImageGenerationInput) =>
    api.post<ImageGenerationJobDto>(`/api/image-sessions/${id}/nodes`, input, { networkOnly: true }),
  rerunImageSessionNode: (id: string, nodeId: string, jobId: string, edit?: { prompt: string; referenceAssetIds: string[] }) =>
    api.post<ImageGenerationJobDto>(`/api/image-sessions/${id}/nodes/${nodeId}/versions`, { jobId, ...edit }, { networkOnly: true }),
  selectImageSessionVersion: (id: string, nodeId: string, selectedJobId: string) =>
    api.patch<ImageSessionNodeDto>(`/api/image-sessions/${id}/nodes/${nodeId}`, { selectedJobId }, { networkOnly: true }),
  deleteImageSessionNode: (id: string, nodeId: string) =>
    api.delete<void>(`/api/image-sessions/${id}/nodes/${nodeId}`, { networkOnly: true }),
  deleteImageSessionVersion: (id: string, nodeId: string, jobId: string) =>
    api.delete<void>(`/api/image-sessions/${id}/nodes/${nodeId}/versions/${jobId}`, { networkOnly: true }),
  cancelImageSessionGeneration: (id: string) => api.post<ImageGenerationJobDto>(`/api/image-generations/${id}/cancel`, {}, { networkOnly: true }),
  retryImageSessionGeneration: (id: string) => api.post<ImageGenerationJobDto>(`/api/image-generations/${id}/retry`, {}, { networkOnly: true }),
  uploadImage: (fileName: string, dataBase64: string) =>
    api.post<ImageAssetDto>("/api/images", { fileName, dataBase64 }),
  uploadFile,
  sendMessage: (conversationId: string, text: string, assetIds: string[] = [], clientSubmissionId?: string, signal?: AbortSignal) =>
    api.post<GenerationCreatedDto>(`/api/conversations/${conversationId}/messages`, {
      text, clientSubmissionId,
      ...(assetIds.length ? { assetIds } : {})
    }, { conversationId, allowOffline: true, ...(signal ? { signal } : {}) }),
  retryGeneration: (conversationId: string, messageId: string) => api.post<GenerationCreatedDto>(`/api/messages/${messageId}/generations`, {}, { conversationId }),
  selectGeneration: (conversationId: string, messageId: string, generationId: string) =>
    api.patch<{ ok: true }>(`/api/messages/${messageId}/active-generation`, { generationId }, { conversationId }),
  cancelGeneration: (conversationId: string, generationId: string) =>
    api.post<{ ok: boolean; status: GenerationDto["status"] | "stopping" }>(`/api/generations/${generationId}/cancel`, {}, { conversationId }),
  continueGeneration: (
    conversationId: string,
    generationId: string,
    input: { action: "continue" | "unlimited" | "stop"; additionalRounds?: number }
  ) =>
    api.post<{ ok: boolean; generationId: string; status: GenerationDto["status"]; resumed: boolean; maxToolRounds: number | null }>(
      `/api/generations/${generationId}/continue`,
      input,
      { conversationId }
    ),
  generation: (conversationId: string, id: string) => api.get<GenerationDto>(`/api/generations/${id}`, { conversationId }),
  resolveToolCall: (conversationId: string, toolCallId: string, approved: boolean, reason?: string) =>
    api.post<{ toolCall: unknown; generationId: string; resumed: boolean }>(
      `/api/tool-calls/${toolCallId}/approval`,
      reason ? { approved, reason } : { approved }
    , { conversationId }),

  backgroundTasks: (conversationId?: string, scope?: "current" | "all") => {
    const params = new URLSearchParams();
    if (scope) params.set("scope", scope);
    else if (conversationId) params.set("conversationId", conversationId);
    const suffix = params.size ? `?${params.toString()}` : "";
    return api.get<BackgroundTaskDto[]>(`/api/background-tasks${suffix}`);
  },
  backgroundTask: (id: string) => api.get<TaskDetailDto>(`/api/background-tasks/${id}`),
  backgroundTaskOutput: (id: string, cursor: number) =>
    api.get<TaskOutputDto>(`/api/background-tasks/${id}/output?cursor=${cursor}`),
  stopBackgroundTask: (id: string, reason: string) =>
    api.post<BackgroundTaskDto>(`/api/background-tasks/${id}/stop`, { reason }),
  resizeBackgroundTask: (id: string, columns: number, rows: number) =>
    api.post<{ ok: true }>(`/api/background-tasks/${id}/resize`, { columns, rows }),

  listDirectories: (path?: string, signal?: AbortSignal) =>
    api.get<DirectoryListingDto>(`/api/filesystem/directories${path !== undefined ? `?path=${encodeURIComponent(path)}` : ""}`, signal ? { signal } : {}),
  createDirectory: (path: string) => api.post<{ path: string }>("/api/filesystem/directories", { path }),
  validatePath: (path: string) => api.post<{ path: string }>("/api/filesystem/validate", { path }),

  listWorkspaceFiles: (
    conversationId: string,
    options: { path?: string; scope?: WorkspaceFileScope; includeHidden?: boolean; sort?: WorkspaceFileSort } = {},
    signal?: AbortSignal
  ) => {
    const params = new URLSearchParams();
    if (options.path && options.path !== ".") params.set("path", options.path);
    if (options.scope) params.set("scope", options.scope);
    if (options.includeHidden) params.set("includeHidden", "1");
    if (options.sort) params.set("sort", options.sort);
    const qs = params.size ? `?${params.toString()}` : "";
    return api.get<WorkspaceFileTreeDto>(`/api/conversations/${conversationId}/files/tree${qs}`, {
      conversationId,
      ...(signal ? { signal } : {})
    });
  },
  searchWorkspaceFiles: (
    conversationId: string,
    query: string,
    options: { scope?: WorkspaceFileScope; includeHidden?: boolean } = {},
    signal?: AbortSignal
  ) => {
    const params = new URLSearchParams({ q: query });
    if (options.scope) params.set("scope", options.scope);
    if (options.includeHidden) params.set("includeHidden", "1");
    return api.get<WorkspaceFileSearchDto>(`/api/conversations/${conversationId}/files/search?${params.toString()}`, {
      conversationId,
      ...(signal ? { signal } : {})
    });
  },
  previewMeta: (source: FilePreviewSource, signal?: AbortSignal) =>
    api.get<FilePreviewMetaDto>(`/api/preview/meta?${previewSourceParams(source).toString()}`, signal ? { signal } : {}),
  previewText: (
    source: FilePreviewSource,
    options: { mode?: "highlighted" | "plain"; lineOffset?: number; lineLimit?: number } = {},
    signal?: AbortSignal
  ) => {
    const params = previewSourceParams(source);
    if (options.mode) params.set("mode", options.mode);
    if (options.lineOffset !== undefined) params.set("lineOffset", String(options.lineOffset));
    if (options.lineLimit !== undefined) params.set("lineLimit", String(options.lineLimit));
    return api.get<FilePreviewTextDto>(`/api/preview/text?${params.toString()}`, signal ? { signal } : {});
  },
  previewTable: (
    source: FilePreviewSource,
    options: { sheet?: string; rowOffset?: number; rowLimit?: number; colOffset?: number; colLimit?: number; q?: string } = {},
    signal?: AbortSignal
  ) => {
    const params = previewSourceParams(source);
    if (options.sheet) params.set("sheet", options.sheet);
    if (options.rowOffset !== undefined) params.set("rowOffset", String(options.rowOffset));
    if (options.rowLimit !== undefined) params.set("rowLimit", String(options.rowLimit));
    if (options.colOffset !== undefined) params.set("colOffset", String(options.colOffset));
    if (options.colLimit !== undefined) params.set("colLimit", String(options.colLimit));
    if (options.q) params.set("q", options.q);
    return api.get<FilePreviewTableDto>(`/api/preview/table?${params.toString()}`, signal ? { signal } : {});
  },
  previewDocument: (source: FilePreviewSource, signal?: AbortSignal) =>
    api.get<FilePreviewDocumentDto>(`/api/preview/document?${previewSourceParams(source).toString()}`, signal ? { signal } : {}),
  previewPdfInfo: (source: FilePreviewSource, password?: string, signal?: AbortSignal) =>
    api.post<FilePreviewPdfInfoDto>("/api/preview/pdf/info", password ? { source, password } : { source }, signal ? { signal } : {}),
  previewPdfText: (source: FilePreviewSource, page: number, password?: string, signal?: AbortSignal) =>
    api.post<FilePreviewPdfTextDto>("/api/preview/pdf/text", password ? { source, page, password } : { source, page }, signal ? { signal } : {}),
  previewPdfSearch: (source: FilePreviewSource, query: string, password?: string, signal?: AbortSignal) =>
    api.post<FilePreviewPdfSearchDto>("/api/preview/pdf/search", password ? { source, query, password } : { source, query }, signal ? { signal } : {}),
  previewPdfRender: async (source: FilePreviewSource, page: number, scale: number, password?: string, signal?: AbortSignal): Promise<Blob> => {
    const response = await channelFetch("/api/preview/pdf/render", {
      method: "POST",
      headers: { "content-type": "application/json", "x-llm-chat-request": "1" },
      body: JSON.stringify(password ? { source, page, scale, password } : { source, page, scale }),
      ...(signal ? { signal } : {})
    });
    if (!response.ok) {
      let code = "preview_failed";
      let message = `HTTP ${response.status}`;
      try {
        const err = (await response.json()) as { error?: { code?: string; message?: string; i18n?: import("@llm-chat/i18n").LocalizedMessage } };
        if (err.error?.code) code = err.error.code;
        if (err.error?.message) message = err.error.message;
        throw new ApiRequestError(response.status, code, message, undefined, err.error?.i18n);
      } catch (inner) {
        if (inner instanceof ApiRequestError) throw inner;
        throw new ApiRequestError(response.status, code, message);
      }
    }
    return response.blob();
  },
  createMediaTicket: (source: FilePreviewSource, signal?: AbortSignal) =>
    api.post<MediaTicketDto>("/api/preview/media-ticket", { source }, signal ? { signal } : {})
};

export function previewSourceParams(source: FilePreviewSource): URLSearchParams {
  const params = new URLSearchParams({ kind: source.kind });
  if (source.kind === "asset") {
    params.set("assetId", source.assetId);
  } else {
    params.set("conversationId", source.conversationId);
    params.set("path", source.path);
    params.set("scope", source.scope);
  }
  if (source.zipEntry) params.set("zipEntry", source.zipEntry);
  return params;
}

export function previewRawUrl(source: FilePreviewSource, options: { download?: boolean; transcodeImage?: boolean; ticket?: string } = {}): string {
  const params = previewSourceParams(source);
  if (options.download) params.set("download", "1");
  if (options.transcodeImage) params.set("transcode", "image");
  if (options.ticket) params.set("ticket", options.ticket);
  return `/api/preview/raw?${params.toString()}`;
}
