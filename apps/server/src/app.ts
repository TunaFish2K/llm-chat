import { configuredOrigin, DEFAULT_AUTHENTICATION, type AuthenticationConfig } from "./auth-configuration";
import { OidcLogin, OIDC_COOKIE, OIDC_CALLBACK, OIDC_TRANSACTION_SECONDS } from "./oidc";
import { DEFAULT_AGENT_SYSTEM_PROMPT } from "./generation-policy";
import { registerCommandReceipts } from "./command-receipts";
import { Readable } from "node:stream";
import { FileUploads, registerFileUploadRoutes, UploadError } from "./file-uploads";
import { MediaTicketStore } from "./media-tickets";
import { FilePreviewService } from "./file-preview/service";
import { isSafeInlineMediaMime } from "./file-preview/classify";
import { registerFilePreviewRoutes } from "./file-preview-routes";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { ContainerResources } from "./container-resources";
import { registerContainerResourceRoutes } from "./container-resource-routes";
import { errorI18n, withMessage } from "@llm-chat/i18n";
import { ConversationService } from "./conversations";
import { activeGenerationNotifications, publishGenerationState } from "./generation-notifications";
import { assertImageConfiguration } from "./image-configuration";
import { recoverInterruptedWork } from "./runtime/startup-recovery";
import type { OutgoingHttpHeaders } from "node:http";
import { dirname, parse as parsePath, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyCompress from "@fastify/compress";
import fastifyCookie from "@fastify/cookie";
import fastifyHelmet from "@fastify/helmet";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import {
  acpProfileInputSchema,
  acpProfilePatchSchema,
  agentInputPatchSchema,
  agentRuntimeSchema,
  appSettingsUpdateSchema,
  agentInputSchema,
  agentModelSelectionSchema,
  agentSearchSecretInputSchema,
  connectionInputSchema,
  connectionInputPatchSchema,
  conversationInputSchema,
  conversationRoleplayStatePatchSchema,
  encodedFileSchema,
  fileUploadMetadataSchema,
  forkConversationSchema,
  imageGenerationInputSchema,
  imageSessionDraftPatchSchema,
  imageUploadSchema,
  mcpServerInputSchema,
  mcpServerPatchSchema,
  memoryIdParamsSchema,
  memoryInputSchema,
  modelInputSchema,
  modelBatchEnableSchema,
  patchConversationSchema,
  retryGenerationSchema,
  roleplayScriptExecutionSchema,
  roleplayPresetImportSchema,
  sendMessageSchema,
  steerQueueSchema,
  startConversationSchema,
  continueGenerationInputSchema,
  toolApprovalInputSchema,
  toolSettingsInputSchema,
  serviceSettingsInputSchema,
  type FileAssetDto,
  type ImageAssetDto,
  type GenerationEvent,
  type ImageModelOptionDto,
  type ModelDto
} from "@llm-chat/contracts";
import { describeNetworkError, listConnectionModels, ProviderError } from "@llm-chat/providers";
import { enableFatalReports, watchMemory } from "./runtime/memory-watch";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import { offlineManifest, offlineSourceId } from "./offline-history";
import { Store } from "./database";
import { StoreError } from "./errors";
import { exportCharacterCardWithAssets, importCharacterCardWithAssets } from "./character-card";
import { GenerationRunner } from "./generations";
import { ContainerEnvironments } from "./container-environments";
import { TaskManager } from "./background-tasks";
import { EventHub } from "./events";
import { SseWriter } from "./sse-writer";
import { closeMcpManager, mcpManager } from "./mcp";
import { PluginManager } from "./plugins";
import { SkillManager } from "./skills";
import { ToolRegistry } from "./tool-registry";
import { canonicalWorkspace, createDirectory, listDirectories } from "./workspaces";
import { BalanceError, BalanceService } from "./balance";
import { AuthError, AuthManager, type AuthIdentity } from "./auth";
import { compactConversationContext, ContextError } from "./context";
import { ImageService } from "./images";
import { VisionService } from "./vision";
import { THUMBNAIL_PROFILE } from "./image-derivatives";
import { ModelCatalogService } from "./model-catalog";
import { MessageQueue } from "./message-queue";
import { ServiceSettings } from "./service-settings";
import { BrowserFetchManager } from "./browser-fetch";
import { ReadonlyShellManager } from "./readonly-shell";
import { AppTools } from "./app-tools";
import { importSillyTavernPreset } from "./roleplay";
import { executeRestrictedStscript } from "./stscript";
import { providerRequestContextForConversation } from "./provider-context";
import { AcpClientError, AcpClientManager } from "./acp-client-manager";
import { AcpGenerationExecutor } from "./acp-generation-executor";
import { AcpMcpBridge } from "./acp-mcp-bridge";
import { cleanupAcpSkillRoot, cleanupOrphanedAcpSkillRoots } from "./acp-skill-staging";
import { AcpTerminalAuthManager } from "./acp-terminal-auth";
import { persistLargeToolOutput } from "./tools";
import { ImageGenerationManager } from "./image-generation";
import { imageModelCapabilities } from "./image-model-capabilities";

export interface AppOptions {
  dataFile: string;
  logger?: boolean;
  webRoot?: string;
  skillDiscoveryRoot?: string;
  authAnnounce?: (message: string) => void;
  authentication?: AuthenticationConfig;
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const webRoot = options.webRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist");
  assertWebArtifact(webRoot);
  const app = Fastify({
    logger: options.logger === false ? false : {
      serializers: {
        req(request) {
          return { method: request.method, url: request.url.startsWith("/api/auth/")
            ? request.url.split("?")[0]! : request.url, hostname: request.hostname,
            remoteAddress: request.ip, remotePort: request.socket.remotePort ?? 0 };
        }
      }
    },
    bodyLimit: 65 * 1024 * 1024
  });
  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, { global: false });
  await app.register(fastifyCompress, { global: true });
  app.addContentTypeParser("application/octet-stream", {
    parseAs: "buffer",
    bodyLimit: 64 * 1024 * 1024
  }, (_request, body, done) => done(null, body));
  app.addContentTypeParser("*", (request, payload, done) => {
    if (request.headers["content-type"] !== undefined) {
      done(unsupportedMediaTypeError());
      return;
    }
    let settled = false;
    const cleanup = () => {
      payload.off("data", onData);
      payload.off("end", onEnd);
      payload.off("error", onError);
    };
    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const nonEmpty = Buffer.isBuffer(chunk) ? chunk.byteLength > 0 : chunk.length > 0;
      if (!nonEmpty) return;
      settled = true;
      cleanup();
      payload.pause();
      done(unsupportedMediaTypeError());
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      done(null, undefined);
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      done(error);
    };
    payload.on("data", onData);
    payload.on("end", onEnd);
    payload.on("error", onError);
    payload.resume();
  });
  // Server channels can live on any host, domain, IP, or port pointing to this
  // server, so allow HTTP(S) connections and images while keeping script-src strict.
  await app.register(fastifyHelmet, {
    crossOriginResourcePolicy: { policy: "cross-origin" },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "blob:", "https:", "http:"],
        mediaSrc: ["'self'", "blob:", "https:", "http:"],
        frameSrc: ["'self'", "data:", "blob:"],
        connectSrc: ["'self'", "https:", "http:"],
        workerSrc: ["'self'", "blob:"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: null
      }
    }
  });
  // Only the empty preview runner receives executable-document permissions.
  // The main application keeps its existing script policy.
  app.addHook("onSend", async (request, reply, payload) => {
    if (request.url.split("?")[0] === "/render-frame.html" && [200, 304].includes(reply.statusCode)) {
      reply.header("content-security-policy", "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https: http: data: blob:; style-src 'unsafe-inline' https: http: data:; img-src https: http: data: blob:; font-src https: http: data:; connect-src https: http: wss: ws:; media-src https: http: data: blob:; frame-src 'self' https: http:; worker-src blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts allow-same-origin");
      reply.header("referrer-policy", "no-referrer");
    }
    return payload;
  });
  const store = new Store(options.dataFile);
  recoverInterruptedWork(store.sqlite);
  await cleanupOrphanedAcpSkillRoots(
    store.dataDir,
    new Set(store.listConversationAcpSessions().map((item) => item.skillRootPath).filter((p): p is string => Boolean(p)))
  );
  const acpMcpBridge = new AcpMcpBridge();
  const acpClients = new AcpClientManager();
  const acpTerminalAuth = new AcpTerminalAuthManager();
  const imageService = new ImageService(store);
  await imageService.initialize();
  const mediaTickets = new MediaTicketStore();
  const filePreview = new FilePreviewService({ store, imageService });
  const uploads = new FileUploads(store, imageService);
  await uploads.initialize();
  const visionService = new VisionService(store, imageService);
  const authentication = options.authentication ?? DEFAULT_AUTHENTICATION;
  const oidc = new OidcLogin(store, authentication);
  const auth = new AuthManager(store, options.authAnnounce ?? ((message) => {
    if (options.logger !== false) process.stderr.write(`\n${message}\n`);
  }), authentication);
  await auth.ensurePassword();
  const balanceService = new BalanceService();
  const modelCatalog = new ModelCatalogService();
  const eventHub = new EventHub();
  const imageJobs = new ImageGenerationManager(store, imageService, eventHub);
  await imageJobs.initialize();
  const containerResources = new ContainerResources(store, eventHub);
  await containerResources.initialize();
  const environments = new ContainerEnvironments(store, undefined, containerResources);
  await environments.initialize();
  const taskManager = new TaskManager(store, eventHub, environments);
  const pluginManager = new PluginManager(store, eventHub);
  const skillManager = new SkillManager(store, eventHub,
    options.skillDiscoveryRoot === undefined ? {} : { discoveryRoot: options.skillDiscoveryRoot });
  await skillManager.initialize();
  const conversations = new ConversationService({
    store, environments, acpClients, tasks: taskManager, imageJobs, files: imageService, events: eventHub,
    startGeneration: (id) => runner.start(id)
  });
  const appTools = new AppTools({
    store, conversations, tasks: taskManager, plugins: pluginManager, skills: skillManager, files: imageService,
    events: eventHub, balance: balanceService, catalog: modelCatalog
  });
  const browser = new BrowserFetchManager();
  const readonlyShell = new ReadonlyShellManager();
  await readonlyShell.initialize();
  const registry = new ToolRegistry(store, taskManager, pluginManager, skillManager, imageService, appTools, imageJobs, browser, readonlyShell, environments);
  const acpExecutor = new AcpGenerationExecutor({
    store,
    acpClients,
    mcpBridge: acpMcpBridge,
    skills: skillManager,
    buildTools: (_currentStore, record) => registry.tools(record),
    persistToolOutput: persistLargeToolOutput,
    imageService
  });
  const runner = new GenerationRunner(store, {
    onStateChange: (id) => publishGenerationState(store, eventHub, id),
    onSettled: (conversationId) => { queue.changed(conversationId); queue.kick(conversationId); },
    buildTools: (_currentStore, record) => registry.tools(record),
    prepareImages: (_currentStore, record, model, signal, onAnalysis, reuse) =>
      visionService.prepare(record, model, signal, onAnalysis, reuse),
    runtimePrompt: (_currentStore, record) => buildRuntimePrompt(record, taskManager.runtimePrompt(record.conversationId)),
    runAcpGeneration: (record, callbacks) => acpExecutor.run(record, callbacks),
    imageService
  });
  const queue = new MessageQueue(store, runner, imageService, eventHub, (conversationId, assets) => {
    const imageAssets = assets.filter((id) => store.getFileAsset(id)?.kind === "image");
    if (!imageAssets.length) return;
    const conversation = store.getConversation(conversationId)!;
    const resolved = store.resolveGeneration(conversation);
    assertImageConfiguration(store, resolved.agent.id, resolved.model?.id ?? null, imageAssets);
  });
  queue.initialize();
  const serviceSettings = new ServiceSettings(store);
  app.decorate("store", store);
  app.decorate("runner", runner);
  app.decorateRequest("authIdentity", null);

  app.setErrorHandler((rawError, request, reply) => {
    const error = describeNetworkError(rawError) ?? rawError;
    const code = (error as { code?: string }).code;
    if (error instanceof UploadError) {
      return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message, i18n: errorI18n(error) } });
    }
    if (code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      return reply.code(413).send({ error: { code: "file_too_large", message: "Request exceeds the size limit", i18n: { key: "uploads.request_limit" } } });
    }
    if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
      request.log.warn({
        code,
        method: request.method,
        url: request.url.split("?", 1)[0],
        contentType: request.headers["content-type"],
        contentLength: request.headers["content-length"],
        transferEncoding: request.headers["transfer-encoding"]
      }, "Unsupported media type");
      return reply.code(415).send({ error: { code: "unsupported_media_type", message: "Unsupported Media Type", i18n: { key: "error.validation" } } });
    }
    if (code === "FST_ERR_CTP_EMPTY_JSON_BODY" || code === "FST_ERR_CTP_INVALID_JSON_BODY" || code === "FST_ERR_CTP_INVALID_CONTENT_LENGTH") {
      request.log.warn({
        code,
        method: request.method,
        url: request.url.split("?", 1)[0],
        contentType: request.headers["content-type"],
        contentLength: request.headers["content-length"],
        transferEncoding: request.headers["transfer-encoding"]
      }, "Malformed request body");
      return reply.code(400).send({
        error: { code: "validation_error", i18n: { key: "error.validation" }, message: "请求参数无效" }
      });
    }
    if (error instanceof ZodError) {
      request.log.warn({
        method: request.method,
        url: request.url.split("?", 1)[0],
        issues: error.issues.map((issue) => ({ path: issue.path, code: issue.code }))
      }, "Request validation failed");
      return reply.code(400).send({
        error: { code: "validation_error", i18n: { key: "error.validation" }, message: "请求参数无效", details: z.treeifyError(error) }
      });
    }
    if (error instanceof StoreError) {
      const status = ["client_update_required", "submission_conflict"].includes(error.code) ? 409 : error.code.endsWith("not_found") ? 404 : 400;
      return reply.code(status).send({ error: { code: error.code, message: error.message, ...(errorI18n(error) ? { i18n: errorI18n(error) } : {}) } });
    }
    if (error instanceof BalanceError) {
      return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message, ...(errorI18n(error) ? { i18n: errorI18n(error) } : {}) } });
    }
    if (error instanceof AuthError || error instanceof AuthHttpError) {
      return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message, ...(errorI18n(error) ? { i18n: errorI18n(error) } : {}) } });
    }
    if (error instanceof ProviderError) {
      return reply.code(error.status && (error.status < 500 || error.status === 504) ? error.status : 502).send({
        error: { code: error.code, message: error.message, ...(errorI18n(error) ? { i18n: errorI18n(error) } : {}) }
      });
    }
    if (error instanceof AcpClientError) {
      const status = error.isAuthRequired ? 401 : error.code === "acp_process_failed" ? 400 : 502;
      return reply.code(status).send({
        error: { code: error.code, message: error.message, ...(errorI18n(error) ? { i18n: errorI18n(error) } : {}) }
      });
    }
    app.log.error(error);
    return reply.code(500).send({ error: { code: "internal_error", i18n: { key: "error.internal" }, message: "服务端发生错误" } });
  });

  app.get("/api/health", async () => ({ ok: true }));
  app.get("/api/identity", async () => ({ id: offlineSourceId(store) }));

  const serverId = offlineSourceId(store);
  app.addHook("onRequest", async (request, reply) => {
    const origin = allowedCorsOrigin(request);
    // Always vary: an <img> load without Origin must not be cached for a later CORS fetch.
    reply.header("vary", "origin");
    if (origin) {
      reply.header("access-control-allow-origin", origin);
      reply.header("access-control-allow-credentials", "true");
      reply.header("access-control-expose-headers", CORS_EXPOSED_HEADERS);
    }
    if (request.url.startsWith("/api/")) reply.header(SERVER_ID_HEADER, serverId);
    if (origin && request.method === "OPTIONS" && request.headers["access-control-request-method"]) {
      return reply.code(204)
        .header("access-control-allow-methods", "GET, HEAD, POST, PUT, PATCH, DELETE")
        .header("access-control-allow-headers", CORS_REQUEST_HEADERS)
        .header("access-control-max-age", "7200")
        .send();
    }
  });

  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/")) return;
    if (!isReadMethod(request.method)) requireMutationSource(request);
    if (isPublicApiRoute(request)) return;
    const rawPreviewPath = request.url.split("?", 1)[0] === "/api/preview/raw" && (request.method === "GET" || request.method === "HEAD");
    const queryTicket = rawPreviewPath ? (request.query as Record<string, string | undefined> | undefined)?.ticket : undefined;
    const bearer = bearerToken(request);
    const token = sessionToken(request, authentication);
    const identity = auth.authenticate(token);
    const cookieAllowed = !bearer && request.headers["sec-fetch-site"] !== "cross-site";
    const upgradingLegacyCookie = cookieAllowed && authentication.oidc && configuredOrigin(authentication, request.headers.host)
      && !request.cookies[sessionCookieName(request, authentication)] && Boolean(request.cookies.llm_chat_session);
    if (!identity || (upgradingLegacyCookie && identity.method !== "password")) {
      if (rawPreviewPath && mediaTickets.hasValidTicket(queryTicket)) return;
      return reply.code(401).send({ error: { code: "authentication_required", i18n: { key: "error.authentication_required" }, message: "请输入访问密码" } });
    }
    if (cookieAllowed) {
      if (identity.refreshCookie || upgradingLegacyCookie) setSessionCookie(request, reply, token!, authentication);
      if (upgradingLegacyCookie) reply.clearCookie("llm_chat_session", { path: "/", httpOnly: true, secure: true, sameSite: "strict" });
    }
    request.authIdentity = identity;
  });

  registerCommandReceipts(app, store);

  app.addHook("onSend", async (request, reply, payload) => {
    const cacheableAsset = (request.method === "GET" || request.method === "HEAD")
      && (request.url.startsWith("/api/images/")
        || request.url.startsWith("/api/files/")
        || request.url.startsWith("/api/preview/raw")
        || request.url.startsWith("/api/preview/embedded/"));
    if (request.url.startsWith("/api/") && !cacheableAsset && !reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
    return payload;
  });

  app.post("/api/images", async (request, reply) => {
    const value = imageUploadSchema.parse(request.body);
    const asset = await imageService.importBytes(value.fileName, Buffer.from(value.dataBase64, "base64"));
    return reply.code(201).send(asset);
  });
  app.post("/api/files", async (request, reply) => {
    const fileNameHeader = Array.isArray(request.headers["x-file-name"])
      ? request.headers["x-file-name"][0]
      : request.headers["x-file-name"];
    const mimeHeader = Array.isArray(request.headers["x-file-type"])
      ? request.headers["x-file-type"][0]
      : request.headers["x-file-type"];
    let fileName = "file";
    try { fileName = decodeURIComponent(fileNameHeader ?? "file"); } catch {}
    const metadata = fileUploadMetadataSchema.parse({ fileName, mimeType: mimeHeader ?? "application/octet-stream" });
    if (!Buffer.isBuffer(request.body)) throw withMessage(new StoreError("file_body_invalid", "文件请求体无效"), "error.invalid_file_request_body");
    return reply.code(201).send(await imageService.importFile(metadata.fileName, metadata.mimeType, request.body));
  });
  await registerFileUploadRoutes(app, uploads);
  for (const resource of ["files", "images"]) {
    app.get<{ Params: { id: string }; Querystring: { v?: string; size?: string; inline?: string } }>(`/api/${resource}/:id`, { config: { compress: false } }, async (request, reply) => {
      const { asset, path } = await imageService.fileAssetLocation(request.params.id);
      if (resource === "images" && asset.kind !== "image") throw new StoreError("image_asset_not_found", "Image asset not found");
      // GIFs keep their animation, so they are always served in full.
      const thumbnail = request.query.size === "thumb" && asset.kind === "image" && asset.mimeType !== "image/gif";
      if (request.query.v !== asset.sha256) {
        const suffix = thumbnail ? "&size=thumb" : request.query.inline === "1" ? "&inline=1" : "";
        return reply.header("cache-control", "no-store").redirect(`${asset.url}${suffix}`, 307);
      }
      if (thumbnail) return sendThumbnail(request, reply, asset as ImageAssetDto, path, visionService);
      return sendFileAsset(request, reply, asset, path, request.query.inline === "1");
    });
  }
  registerFilePreviewRoutes(app, { store, imageService, mediaTickets, preview: filePreview });
  app.get<{ Querystring: { url?: string } }>("/api/image-proxy", async (request, reply) => {
    const value = z.object({ url: z.string().url().max(4096) }).parse(request.query);
    const proxied = await imageService.proxy(value.url);
    return reply.header("cache-control", "private, max-age=3600").header("x-content-type-options", "nosniff")
      .type(proxied.mimeType).send(Buffer.from(proxied.bytes));
  });

  app.get("/api/auth/methods", async (request) => ({
    password: authentication.password.enabled,
    oidc: Boolean(configuredOrigin(authentication, request.headers.host)),
    oidcLabel: authentication.oidc?.label ?? null,
    oidcLoginPath: configuredOrigin(authentication, request.headers.host) ? "/api/auth/oidc/start" : null
  }));
  app.get("/api/auth/session", async (request) => ({
    method: request.authIdentity!.method,
    password: authentication.password.enabled,
    identity: request.authIdentity!.subject ?? null
  }));
  app.get<{ Querystring: { returnTo?: string } }>("/api/auth/oidc/start", authRateLimit(20), async (request, reply) => {
    const result = await oidc.start(request.headers.host, request.cookies[OIDC_COOKIE], request.query.returnTo);
    reply.setCookie(OIDC_COOKIE, result.browser, { path: "/api/auth/oidc", httpOnly: true,
      secure: result.secure, sameSite: "lax", maxAge: OIDC_TRANSACTION_SECONDS });
    return reply.redirect(result.url);
  });
  app.get(OIDC_CALLBACK, authRateLimit(30), async (request, reply) => {
    const result = await oidc.callback(request.headers.host, request.url, request.cookies[OIDC_COOKIE], auth);
    setSessionCookie(request, reply, result.token, authentication);
    return reply.redirect(result.returnTo);
  });
  app.post("/api/auth/oidc/logout", async (request, reply) => {
    if (request.authIdentity!.method !== "oidc") throw new AuthError(400, "oidc_session_required", "当前会话未使用 OIDC 登录");
    mediaTickets.revokeSession(request.authIdentity!.sessionId);
    auth.logout(sessionToken(request, authentication));
    clearSessionCookies(reply);
    // Local logout succeeds even when provider discovery is unavailable.
    const url = await oidc.logoutUrl(request.headers.host).catch(() => null);
    return { url };
  });

  app.post("/api/auth/login", authRateLimit(8), async (request, reply) => {
    const value = z.object({ password: z.string().min(1).max(128) }).parse(request.body);
    const result = await auth.login(value.password);
    if (request.headers["sec-fetch-site"] === "cross-site") {
      return { ok: true, token: result.token };
    }
    setSessionCookie(request, reply, result.token, authentication);
    return { ok: true };
  });
  app.put("/api/auth/password", async (request, reply) => {
    const value = z.object({ password: passwordSchema }).parse(request.body);
    const result = await auth.changePassword(request.authIdentity!.sessionId, value.password);
    if (request.headers["sec-fetch-site"] === "cross-site" || bearerToken(request)) {
      return { ok: true, sessionsRevoked: result.sessionsRevoked, token: result.token };
    }
    setSessionCookie(request, reply, result.token, authentication);
    return { ok: true, sessionsRevoked: result.sessionsRevoked };
  });
  app.post("/api/auth/logout", async (request, reply) => {
    if (request.authIdentity) mediaTickets.revokeSession(request.authIdentity.sessionId);
    auth.logout(sessionToken(request, authentication));
    if (request.headers["sec-fetch-site"] !== "cross-site") clearSessionCookies(reply);
    return reply.code(204).send();
  });

  app.get<{ Querystring: { conversationId?: string } }>("/api/bootstrap", async (request) => {
    const conversationId = request.query.conversationId;
    const conversation = conversationId ? store.getConversation(conversationId) : undefined;
    return { sourceId: offlineSourceId(store),
      settings: store.getSettings(),
      agents: store.listAgents(),
      connections: store.listConnections(),
      acpProfiles: store.listAcpProfiles(),
      models: store.listModels(),
      conversations: store.listConversations(),
      messages: conversation ? store.listMessages(conversation.id) : undefined
    };
  });

  app.get("/api/offline/manifest", async () => offlineManifest(store));
  app.get<{ Params: { id: string } }>("/api/offline/conversations/:id", async (request) => {
    const conversation = store.getConversation(request.params.id);
    if (!conversation) throw withMessage(new StoreError("conversation_not_found", "会话不存在"), "error.conversation_not_found");
    return { sourceId: offlineSourceId(store), revision: store.conversationCacheRevision(conversation.id), conversation, messages: store.listMessages(conversation.id) };
  });
  app.get("/api/settings", async () => store.getSettings());
  app.patch("/api/settings", async (request) => {
    const patch = appSettingsUpdateSchema.parse(request.body);
    for (const agentId of [patch.defaultAgentId, patch.lastAgentId]) {
      if (agentId && !store.getAgent(agentId)) throw withMessage(new StoreError("agent_not_found", "Agent 不存在"), "error.agent_not_found");
    }
    const saved = store.updateSettings(patch);
    eventHub.emit({ type: "resource-changed", resource: "settings" });
    return saved;
  });
  app.get("/api/agents/defaults", async () => ({ baseSystemPrompt: DEFAULT_AGENT_SYSTEM_PROMPT }));
  app.get("/api/agents", async () => store.listAgents());
  app.post("/api/agents", async (request, reply) => {
    const value = agentInputSchema.parse(request.body);
    return reply.code(201).send(store.createAgent(value));
  });
  app.post("/api/agents/import", async (request, reply) => {
    const value = encodedFileSchema.parse(request.body);
    return reply.code(201).send(await importCharacterCardWithAssets(
      store, imageService, value.fileName, Buffer.from(value.dataBase64, "base64")
    ));
  });
  app.get<{ Params: { id: string } }>("/api/agents/:id", async (request) => {
    const agent = store.getAgent(request.params.id);
    if (!agent) throw withMessage(new StoreError("agent_not_found", "Agent 不存在"), "error.agent_not_found");
    return agent;
  });
  app.patch<{ Params: { id: string } }>("/api/agents/:id", async (request) => {
    const patch = agentInputPatchSchema.parse(request.body);
    const agent = store.updateAgent(request.params.id, patch);
    if (!agent) throw withMessage(new StoreError("agent_not_found", "Agent 不存在"), "error.agent_not_found");
    taskManager.notifyAgentPolicyChanged(request.params.id);
    return agent;
  });
  app.patch<{ Params: { id: string } }>("/api/agents/:id/model-selection", async (request) => {
    const { modelId } = agentModelSelectionSchema.parse(request.body);
    const agent = store.rememberAgentModel(request.params.id, modelId);
    eventHub.emit({ type: "resource-changed", resource: "agents" });
    return agent;
  });
  app.patch<{ Params: { id: string } }>("/api/agents/:id/search-secret", async (request) => {
    const value = agentSearchSecretInputSchema.parse(request.body);
    return store.updateAgentSearchSecret(request.params.id, value.provider, value.apiKey);
  });
  app.post<{ Params: { id: string } }>("/api/agents/:id/roleplay/presets/import", async (request, reply) => {
    const value = roleplayPresetImportSchema.parse(request.body);
    const agent = store.getAgent(request.params.id);
    if (!agent) throw withMessage(new StoreError("agent_not_found", "Agent 不存在"), "error.agent_not_found");
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.from(value.dataBase64, "base64").toString("utf8"));
    } catch {
      throw withMessage(new StoreError("roleplay_preset_invalid", "预设文件不是有效的 JSON"), "error.the_preset_file_is_not_valid_json");
    }
    let preset;
    try {
      preset = importSillyTavernPreset(raw, value.fileName);
    } catch (error) {
      throw new StoreError("roleplay_preset_invalid", error instanceof Error ? error.message : "无法导入预设");
    }
    const updated = store.updateAgent(agent.id, {
      roleplay: {
        ...agent.roleplay,
        presets: [...agent.roleplay.presets, preset],
        defaultPresetId: agent.roleplay.defaultPresetId ?? preset.id
      }
    });
    return reply.code(201).send(updated);
  });
  app.post<{ Params: { id: string } }>("/api/agents/:id/roleplay/assets", async (request, reply) => {
    const metadata = z.object({
      fileName: z.string().trim().min(1).max(255),
      mimeType: z.string().trim().max(255).default("application/octet-stream"),
      type: z.string().trim().min(1).max(100).default("asset"),
      dataBase64: z.string().min(1).max(14_000_000).regex(/^[A-Za-z0-9+/]*={0,2}$/)
    }).parse(request.body);
    const agent = store.getAgent(request.params.id);
    if (!agent) throw withMessage(new StoreError("agent_not_found", "Agent 不存在"), "error.agent_not_found");
    const asset = await imageService.importFile(
      metadata.fileName, metadata.mimeType, Buffer.from(metadata.dataBase64, "base64")
    );
    store.attachFileToAgent(agent.id, asset.id);
    const ext = metadata.fileName.split(".").at(-1)?.replace(/[^A-Za-z0-9]/g, "").slice(0, 20) || "bin";
    const roleplayAsset = {
      id: asset.id, type: metadata.type, name: asset.fileName, ext,
      uri: asset.url, mimeType: asset.mimeType, hash: asset.sha256
    };
    const updated = store.updateAgent(agent.id, {
      roleplay: { ...agent.roleplay, assets: [...agent.roleplay.assets, roleplayAsset] }
    });
    return reply.code(201).send(updated);
  });
  app.delete<{ Params: { id: string; assetId: string } }>("/api/agents/:id/roleplay/assets/:assetId", async (request, reply) => {
    const agent = store.getAgent(request.params.id);
    if (!agent) throw withMessage(new StoreError("agent_not_found", "Agent 不存在"), "error.agent_not_found");
    if (!agent.roleplay.assets.some((asset) => asset.id === request.params.assetId)) {
      throw withMessage(new StoreError("roleplay_asset_not_found", "角色素材不存在"), "error.character_asset_not_found");
    }
    store.detachFileFromAgent(agent.id, request.params.assetId);
    store.updateAgent(agent.id, {
      roleplay: {
        ...agent.roleplay,
        assets: agent.roleplay.assets.filter((asset) => asset.id !== request.params.assetId),
        personas: agent.roleplay.personas.map((persona) => persona.avatarAssetId === request.params.assetId
          ? { ...persona, avatarAssetId: null }
          : persona)
      }
    });
    return reply.code(204).send();
  });
  app.delete<{ Params: { id: string } }>("/api/agents/:id", async (request, reply) => {
    if (taskManager.hasNonterminalForAgent(request.params.id)) {
      throw withMessage(new StoreError("agent_busy", "该 Agent 仍有排队或运行中的后台任务"), "error.this_agent_still_has_queued_or_running_background_tasks");
    }
    if (!store.deleteAgent(request.params.id)) throw withMessage(new StoreError("agent_not_found", "Agent 不存在"), "error.agent_not_found");
    return reply.code(204).send();
  });
  app.get<{ Params: { id: string } }>("/api/agents/:id/avatar", async (request, reply) => {
    if (!store.getAgent(request.params.id)) throw withMessage(new StoreError("agent_not_found", "Agent 不存在"), "error.agent_not_found");
    const avatar = store.getAgentAvatar(request.params.id);
    if (!avatar) throw withMessage(new StoreError("agent_avatar_not_found", "Agent 没有头像"), "error.the_agent_has_no_avatar");
    return reply.type("image/png").send(Buffer.from(avatar));
  });
  app.put<{ Params: { id: string } }>("/api/agents/:id/avatar", async (request) => {
    const value = encodedFileSchema.parse(request.body);
    const bytes = Buffer.from(value.dataBase64, "base64");
    if (bytes.byteLength > 10 * 1024 * 1024 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      throw withMessage(new StoreError("agent_avatar_invalid", "头像必须是小于 10 MiB 的 PNG"), "error.the_avatar_must_be_a_png_smaller_than_10_mib");
    }
    const agent = store.setAgentAvatar(request.params.id, bytes);
    if (!agent) throw withMessage(new StoreError("agent_not_found", "Agent 不存在"), "error.agent_not_found");
    return agent;
  });
  app.delete<{ Params: { id: string } }>("/api/agents/:id/avatar", async (request, reply) => {
    const agent = store.setAgentAvatar(request.params.id, null);
    if (!agent) throw withMessage(new StoreError("agent_not_found", "Agent 不存在"), "error.agent_not_found");
    return reply.code(204).send();
  });
  app.get<{ Params: { id: string }; Querystring: { format?: "json" | "png" | "charx" } }>("/api/agents/:id/export", async (request, reply) => {
    const agent = store.getAgent(request.params.id);
    if (!agent) throw withMessage(new StoreError("agent_not_found", "Agent 不存在"), "error.agent_not_found");
    const exported = await exportCharacterCardWithAssets(store, imageService, agent, request.query.format ?? "json");
    reply.header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(exported.fileName)}`);
    return reply.type(exported.contentType).send(Buffer.from(exported.bytes));
  });
  app.get("/api/tools/settings", async () => store.getToolSettings());
  app.get("/api/tools/services", async () => serviceSettings.get());
  app.patch("/api/tools/services", async (request) => {
    const result = serviceSettings.update(serviceSettingsInputSchema.parse(request.body));
    eventHub.emit({ type: "resource-changed", resource: "tools" });
    return result;
  });
  app.patch("/api/tools/settings", async (request) => store.updateToolSettings(toolSettingsInputSchema.parse(request.body)));
  app.get<{ Querystring: { agentId?: string; runtime?: string } }>("/api/tools/catalog", async (request) => {
    const runtime = request.query.runtime ? agentRuntimeSchema.parse(request.query.runtime) : undefined;
    return registry.catalog(request.query.agentId, runtime);
  });
  app.get("/api/plugins", async () => pluginManager.list());
  app.post("/api/plugins/install", async (request, reply) => {
    const value = z.object({ sourcePath: z.string().min(1).max(4096) }).parse(request.body);
    return reply.code(201).send(await userOperation("plugin_invalid", () => pluginManager.install(value.sourcePath)));
  });
  app.patch<{ Params: { id: string } }>("/api/plugins/:id/config", async (request) => {
    const value = z.object({ config: z.record(z.string(), z.unknown()).default({}), secrets: z.record(z.string(), z.unknown()).default({}) }).parse(request.body);
    return userOperation("plugin_invalid", () => pluginManager.configure(request.params.id, value.config, value.secrets));
  });
  app.post<{ Params: { id: string } }>("/api/plugins/:id/reload", async (request) => userOperation("plugin_invalid", () => pluginManager.reload(request.params.id)));
  app.post<{ Params: { id: string } }>("/api/plugins/:id/unload", async (request) => userOperation("plugin_invalid", () => pluginManager.unload(request.params.id)));
  app.delete<{ Params: { id: string } }>("/api/plugins/:id", async (request, reply) => {
    await userOperation("plugin_invalid", () => pluginManager.remove(request.params.id));
    return reply.code(204).send();
  });
  app.get("/api/skills", async () => skillManager.list());
  app.post("/api/skills/discover", async () => {
    return userOperation("skill_discovery_failed", () => skillManager.discover());
  });
  app.post("/api/skills/install", async (request, reply) => {
    const value = z.object({ sourcePath: z.string().min(1).max(4096) }).parse(request.body);
    return reply.code(201).send(await userOperation("skill_invalid", () => skillManager.install(value.sourcePath)));
  });
  app.post<{ Params: { id: string } }>("/api/skills/:id/reload", async (request) => userOperation("skill_invalid", () => skillManager.reload(request.params.id)));
  app.delete<{ Params: { id: string } }>("/api/skills/:id", async (request, reply) => {
    await userOperation("skill_invalid", () => skillManager.remove(request.params.id));
    return reply.code(204).send();
  });
  app.get<{ Querystring: { path?: string } }>("/api/filesystem/directories", async (request) => {
    const query = z.object({ path: z.string().optional() }).parse(request.query);
    return userOperation("workspace_invalid", () => listDirectories(query.path ?? parsePath(process.cwd()).root));
  });
  app.post("/api/filesystem/directories", async (request, reply) => {
    const value = z.object({ path: z.string() }).parse(request.body);
    return reply.code(201).send({ path: await userOperation("workspace_invalid", () => createDirectory(value.path)) });
  });
  app.post("/api/filesystem/validate", async (request) => {
    const value = z.object({ path: z.string() }).parse(request.body);
    return { path: await userOperation("workspace_invalid", () => canonicalWorkspace(value.path)) };
  });
  app.get("/api/memories", async () => store.listMemories());
  app.post("/api/memories", async (request, reply) => {
    const { content } = memoryInputSchema.parse(request.body);
    const memory = store.createMemory(content);
    eventHub.emit({ type: "resource-changed", resource: "memories" });
    return reply.code(201).send(memory);
  });
  app.patch<{ Params: { id: string } }>("/api/memories/:id", async (request) => {
    const { id } = memoryIdParamsSchema.parse(request.params);
    const { content } = memoryInputSchema.parse(request.body);
    const memory = store.updateMemory(id, content);
    eventHub.emit({ type: "resource-changed", resource: "memories" });
    return memory;
  });
  app.delete<{ Params: { id: string } }>("/api/memories/:id", async (request, reply) => {
    const { id } = memoryIdParamsSchema.parse(request.params);
    store.deleteMemory(id);
    eventHub.emit({ type: "resource-changed", resource: "memories" });
    return reply.code(204).send();
  });
  app.get("/api/mcp/servers", async () => store.listMcpServers());
  app.post("/api/mcp/servers", async (request, reply) => {
    const value = mcpServerInputSchema.parse(request.body);
    if (store.listMcpServers().some((item) => item.name === value.name)) throw withMessage(new StoreError("mcp_name_conflict", "MCP 名称已存在"), "error.an_mcp_server_with_this_name_already_exists");
    return reply.code(201).send(store.createMcpServer(value));
  });
  app.patch<{ Params: { id: string } }>("/api/mcp/servers/:id", async (request) => {
    const value = mcpServerPatchSchema.parse(request.body);
    const duplicate = value.name && store.listMcpServers().some((item) => item.name === value.name && item.id !== request.params.id);
    if (duplicate) throw withMessage(new StoreError("mcp_name_conflict", "MCP 名称已存在"), "error.an_mcp_server_with_this_name_already_exists");
    const result = store.updateMcpServer(request.params.id, value);
    if (!result) throw withMessage(new StoreError("mcp_server_not_found", "MCP 服务不存在"), "error.mcp_server_not_found");
    mcpManager(store).invalidate(request.params.id);
    return result;
  });
  app.delete<{ Params: { id: string } }>("/api/mcp/servers/:id", async (request, reply) => {
    mcpManager(store).invalidate(request.params.id);
    if (!store.deleteMcpServer(request.params.id)) throw withMessage(new StoreError("mcp_server_not_found", "MCP 服务不存在"), "error.mcp_server_not_found");
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>("/api/mcp/servers/:id/test", async (request) => {
    if (!store.getMcpServer(request.params.id)) throw withMessage(new StoreError("mcp_server_not_found", "MCP 服务不存在"), "error.mcp_server_not_found");
    return mcpManager(store).test(request.params.id);
  });

  app.get("/api/acp/profiles", async () => store.listAcpProfiles());
  app.post("/api/acp/profiles", async (request, reply) => {
    const value = acpProfileInputSchema.parse(request.body);
    const created = store.createAcpProfile(value);
    eventHub.emit({ type: "resource-changed", resource: "acp", resourceId: created.id });
    return reply.code(201).send(created);
  });
  app.patch<{ Params: { id: string } }>("/api/acp/profiles/:id", async (request) => {
    const value = acpProfilePatchSchema.parse(request.body);
    const updated = store.updateAcpProfile(request.params.id, value);
    if (!updated) throw withMessage(new StoreError("acp_profile_not_found", "ACP 连接不存在"), "error.acp_profile_not_found");
    await acpClients.closeProfile(request.params.id);
    eventHub.emit({ type: "resource-changed", resource: "acp", resourceId: updated.id });
    return updated;
  });
  app.delete<{ Params: { id: string } }>("/api/acp/profiles/:id", async (request, reply) => {
    await acpClients.closeProfile(request.params.id);
    if (!store.deleteAcpProfile(request.params.id)) {
      throw withMessage(new StoreError("acp_profile_not_found", "ACP 连接不存在"), "error.acp_profile_not_found");
    }
    eventHub.emit({ type: "resource-changed", resource: "acp", resourceId: request.params.id });
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>("/api/acp/profiles/:id/probe", async (request) => {
    const profile = store.getAcpProfile(request.params.id);
    if (!profile) throw withMessage(new StoreError("acp_profile_not_found", "ACP 连接不存在"), "error.acp_profile_not_found");
    const body = z.object({ discoverConfigOptions: z.boolean().default(false) }).parse(request.body ?? {});
    try {
      const result = await acpClients.probeProfile(profile, { discoverConfigOptions: body.discoverConfigOptions });
      const saved = store.setAcpProfileProbeResult(profile.id, result.capabilities, result.authRequiredError)!;
      eventHub.emit({ type: "resource-changed", resource: "acp", resourceId: profile.id });
      return {
        ok: !result.authRequiredError,
        profile: saved,
        capabilities: result.capabilities,
        authRequiredError: result.authRequiredError
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      store.setAcpProfileProbeResult(profile.id, profile.detectedCapabilities, message);
      eventHub.emit({ type: "resource-changed", resource: "acp", resourceId: profile.id });
      throw error;
    }
  });
  app.post<{ Params: { id: string } }>("/api/acp/profiles/:id/terminal-auth", async (request, reply) => {
    const profile = store.getAcpProfile(request.params.id);
    if (!profile) throw withMessage(new StoreError("acp_profile_not_found", "ACP 连接不存在"), "error.acp_profile_not_found");
    const body = z.object({ methodId: z.string().trim().min(1).optional() }).parse(request.body ?? {});
    let capabilities = profile.detectedCapabilities;
    if (!capabilities || !capabilities.authMethods.length) {
      const probed = await acpClients.probeProfile(profile, { discoverConfigOptions: false });
      capabilities = probed.capabilities;
      store.setAcpProfileProbeResult(profile.id, capabilities, probed.authRequiredError);
      eventHub.emit({ type: "resource-changed", resource: "acp", resourceId: profile.id });
    }
    const method = body.methodId
      ? capabilities.authMethods.find((item) => item.id === body.methodId && item.type === "terminal")
      : capabilities.authMethods.find((item) => item.type === "terminal");
    if (!method) {
      throw withMessage(new StoreError("acp_terminal_auth_unsupported", "该 ACP 连接未声明终端登录方式"), "error.acp_terminal_auth_unsupported");
    }
    const session = acpTerminalAuth.start(profile, method);
    return reply.code(201).send(session);
  });
  app.get<{ Params: { sessionId: string } }>("/api/acp/terminal-auth/:sessionId", async (request) => {
    const session = acpTerminalAuth.get(request.params.sessionId);
    if (!session) throw withMessage(new StoreError("acp_terminal_auth_not_found", "终端登录会话不存在"), "error.acp_terminal_auth_not_found");
    return session;
  });
  app.post<{ Params: { sessionId: string } }>("/api/acp/terminal-auth/:sessionId/input", async (request) => {
    const body = z.object({ data: z.string().max(4096) }).parse(request.body);
    const session = acpTerminalAuth.sendInput(request.params.sessionId, body.data);
    if (!session) throw withMessage(new StoreError("acp_terminal_auth_not_found", "终端登录会话不存在"), "error.acp_terminal_auth_not_found");
    return session;
  });
  app.delete<{ Params: { sessionId: string } }>("/api/acp/terminal-auth/:sessionId", async (request) => {
    const session = acpTerminalAuth.cancel(request.params.sessionId);
    if (!session) throw withMessage(new StoreError("acp_terminal_auth_not_found", "终端登录会话不存在"), "error.acp_terminal_auth_not_found");
    return session;
  });

  app.get("/api/connections", async () => store.listConnections());
  app.post("/api/connections", async (request, reply) => {
    const value = connectionInputSchema.parse(request.body);
    return reply.code(201).send(store.createConnection(value));
  });
  app.patch<{ Params: { id: string } }>("/api/connections/:id", async (request) => {
    const value = connectionInputPatchSchema.parse(request.body);
    const result = store.updateConnection(request.params.id, value);
    if (!result) throw withMessage(new StoreError("connection_not_found", "连接不存在"), "error.connection_not_found");
    return result;
  });
  app.delete<{ Params: { id: string } }>("/api/connections/:id", async (request, reply) => {
    if (!store.deleteConnection(request.params.id)) throw withMessage(new StoreError("connection_not_found", "连接不存在"), "error.connection_not_found");
    return reply.code(204).send();
  });
  app.get<{ Params: { id: string }; Querystring: { refresh?: string } }>(
    "/api/connections/:id/balance",
    async (request) => {
      const connection = store.getConnection(request.params.id);
      if (!connection) throw withMessage(new StoreError("connection_not_found", "连接不存在"), "error.connection_not_found");
      const query = z.object({ refresh: z.enum(["true", "false", "1", "0"]).optional() }).parse(request.query);
      return balanceService.get(connection, query.refresh === "true" || query.refresh === "1");
    }
  );
  app.post<{ Params: { id: string } }>("/api/connections/:id/test", async (request) => {
    const connection = store.getConnection(request.params.id);
    if (!connection) throw withMessage(new StoreError("connection_not_found", "连接不存在"), "error.connection_not_found");
    if (connection.providerId === "stability") return { ok: true, modelsFound: 0 };
    const models = await listConnectionModels(
      connection,
      AbortSignal.timeout(60_000),
      providerRequestContextForConversation(connection.id, "models")
    );
    return { ok: true, modelsFound: models.length };
  });
  app.post<{ Params: { id: string } }>("/api/connections/:id/models/discover", async (request) => {
    const connection = store.getConnection(request.params.id);
    if (!connection) throw withMessage(new StoreError("connection_not_found", "连接不存在"), "error.connection_not_found");
    if (connection.providerId === "stability") {
      return { discovered: 0, created: [], updated: [], skipped: 0, unmatched: 0, warnings: ["Stability 图片模型需要手动添加模型标识"] };
    }
    const discovered = await listConnectionModels(
      connection,
      AbortSignal.timeout(60_000),
      providerRequestContextForConversation(connection.id, "models")
    );
    const enrichment = await modelCatalog.enrich(connection, discovered);
    const created: ModelDto[] = [];
    const updated: ModelDto[] = [];
    let skipped = 0;
    let unmatched = 0;
    for (const item of enrichment.models) {
      if (!item.matched) unmatched += 1;
      const result = store.upsertDiscoveredModel(item.input, item.catalogMetadata);
      if (result.status === "created") created.push(result.model);
      else if (result.status === "updated") updated.push(result.model);
      else skipped += 1;
    }
    return {
      discovered: discovered.length,
      created,
      updated,
      skipped,
      unmatched,
      warnings: enrichment.warning ? [enrichment.warning] : []
    };
  });

  app.get<{ Querystring: { connectionId?: string } }>("/api/models", async (request) => {
    return store.listModels(request.query.connectionId);
  });
  app.post("/api/models", async (request, reply) => {
    const value = modelInputSchema.parse(request.body);
    if (!store.getConnection(value.connectionId)) throw withMessage(new StoreError("connection_not_found", "连接不存在"), "error.connection_not_found");
    return reply.code(201).send(store.createModel(value));
  });
  app.post("/api/models/batch-enable", async (request) => {
    const { modelIds, enabled } = modelBatchEnableSchema.parse(request.body);
    const result = store.setModelsEnabled(modelIds, enabled);
    eventHub.emit({ type: "resource-changed", resource: "models" });
    if (!enabled) {
      eventHub.emit({ type: "resource-changed", resource: "settings" });
      eventHub.emit({ type: "resource-changed", resource: "conversations" });
    }
    return result;
  });
  app.patch<{ Params: { id: string } }>("/api/models/:id", async (request) => {
    const value = modelInputSchema.partial().parse(request.body);
    const result = store.updateModel(request.params.id, value);
    if (!result) throw withMessage(new StoreError("model_not_found", "模型不存在"), "error.model_not_found");
    return result;
  });
  app.post<{ Params: { id: string } }>("/api/models/:id/catalog/restore", async (request) => {
    const model = store.getModel(request.params.id);
    if (!model) throw withMessage(new StoreError("model_not_found", "模型不存在"), "error.model_not_found");
    const connection = store.getConnection(model.connectionId);
    if (!connection) throw withMessage(new StoreError("connection_not_found", "连接不存在"), "error.connection_not_found");
    const enriched = await modelCatalog.enrichOne(connection, model.modelKey, model.modelKey);
    if (!enriched?.catalogMetadata) {
      throw withMessage(new StoreError("model_catalog_match_not_found", "models.dev 中没有找到可信的模型匹配"), "error.no_trusted_model_match_found_in_models_dev");
    }
    return store.restoreCatalogModel(model.id, enriched.input, enriched.catalogMetadata)!;
  });
  app.delete<{ Params: { id: string } }>("/api/models/:id", async (request, reply) => {
    if (!store.deleteModel(request.params.id)) throw withMessage(new StoreError("model_not_found", "模型不存在"), "error.model_not_found");
    return reply.code(204).send();
  });

  app.get("/api/conversations", async () => store.listConversations());
  const submissionAcceptance = (id: string | undefined, scope?: string): import("@llm-chat/contracts").SubmissionAcceptedDto | undefined => {
    if (!id) return;
    const receipt = store.submissionReceipt(id, scope);
    if (!receipt) return;
    const kind = receipt.scope === "start" ? "start" : receipt.scope.startsWith("messages:") ? "send" : "queue";
    const result = receipt.value as import("@llm-chat/contracts").ConversationStartedDto & import("@llm-chat/contracts").GenerationCreatedDto & import("@llm-chat/contracts").QueuedMessageDto;
    const conversationId = kind === "start" ? result.conversation.id : receipt.scope.slice(receipt.scope.indexOf(":") + 1);
    const conversation = store.getConversation(conversationId);
    if (!conversation) return;
    const generation = kind === "start" ? result.generation : kind === "send" ? result : null;
    const messages = generation ? store.listMessages(conversationId, false, [generation.userMessageId, generation.assistantMessageId].filter((value): value is string => Boolean(value))) : [];
    return { clientSubmissionId: id, sourceId: offlineSourceId(store), conversation, messages, kind, result } as import("@llm-chat/contracts").SubmissionAcceptedDto;
  };
  const publishAcceptance = (id: string | undefined, scope: string) => {
    const acceptance = submissionAcceptance(id, scope);
    if (acceptance) eventHub.emit({ type: "submission-accepted", submission: acceptance });
    return acceptance;
  };
  const startAcceptedGeneration = async (conversationId: string, generation: import("@llm-chat/contracts").GenerationCreatedDto) => {
    if (store.getGeneration(generation.generationId)?.status !== "queued") return;
    try {
      if (generation.userMessageId) await imageService.materializeMessageAttachments(conversationId, generation.userMessageId);
    } catch (error) {
      if (store.getGeneration(generation.generationId)?.status === "queued") {
        const i18n = errorI18n(error);
        store.finishGeneration(generation.generationId, "failed", { code: "attachment_materialization_failed", message: error instanceof Error ? error.message : String(error), ...(i18n ? { i18n } : {}) });
        publishGenerationState(store, eventHub, generation.generationId);
        queue.kick(conversationId);
      }
      throw error;
    }
    runner.start(generation.generationId);
  };
  app.get<{ Params: { id: string } }>("/api/submissions/:id", async (request, reply) => {
    const id = z.string().uuid().parse(request.params.id);
    const query = z.object({ kind: z.enum(["start", "send", "queue"]).optional(), conversationId: z.string().uuid().optional() }).parse(request.query);
    const scope = query.kind === "start" ? "start" : query.kind && query.conversationId ? `${query.kind === "send" ? "messages" : "queue"}:${query.conversationId}` : undefined;
    const acceptance = submissionAcceptance(id, scope);
    return acceptance ?? reply.code(404).send({ error: { code: "submission_not_found", message: "Submission has not been accepted" } });
  });
  app.post("/api/conversations", async (request, reply) => {
    const value = conversationInputSchema.parse(request.body ?? {});
    const workspacePath = value.workspacePath ? await userOperation("workspace_invalid", () => canonicalWorkspace(value.workspacePath!)) : null;
    return reply.code(201).send(store.createConversation({ ...value, workspacePath }));
  });
  app.post("/api/conversations/start", async (request, reply) => {
    requireCurrentMessageClient(request.body);
    const value = startConversationSchema.parse(request.body);
    const submissionInput = structuredClone(value);
    const previous = store.submissionResult<import("@llm-chat/contracts").ConversationStartedDto>(value.clientSubmissionId, "start", submissionInput);
    if (previous) {
      const result = previous.value;
      if (!store.getConversation(result.conversation.id)) throw new StoreError("conversation_not_found", "Conversation not found");
      const acceptance = publishAcceptance(value.clientSubmissionId, "start");
      await startAcceptedGeneration(result.conversation.id, result.generation);
      return reply.code(202).send({ ...result, acceptance });
    }
    value.executionOverrides = store.newConversationOverrides(value.agentId, value.executionOverrides);
    const imageAssetIds = attachmentIds(value).filter((id) => store.getFileAsset(id)?.kind === "image");
    if (imageAssetIds.length) {
      const agent = store.getAgent(value.agentId);
      const modelId = Object.hasOwn(value.executionOverrides, "modelId")
        ? value.executionOverrides.modelId ?? null
        : agent?.execution.modelId ?? null;
      assertImageConfiguration(store, agent?.id ?? null, modelId, imageAssetIds);
    }
    const workspacePath = value.workspacePath ? await userOperation("workspace_invalid", () => canonicalWorkspace(value.workspacePath!)) : null;
    const result = store.acceptSubmission(value.clientSubmissionId, "start", submissionInput, () => store.startConversation({ ...value, workspacePath }));
    const acceptance = publishAcceptance(value.clientSubmissionId, "start");
    await startAcceptedGeneration(result.conversation.id, result.generation);
    return reply.code(202).send({ ...result, acceptance });
  });
  app.get<{ Params: { id: string } }>("/api/conversations/:id", async (request) => {
    const conversation = store.getConversation(request.params.id);
    if (!conversation) throw withMessage(new StoreError("conversation_not_found", "会话不存在"), "error.conversation_not_found");
    return conversation;
  });
  app.patch<{ Params: { id: string } }>("/api/conversations/:id", async (request) => {
    const value = patchConversationSchema.parse(request.body);
    const workspacePath = value.workspacePath ? await userOperation("workspace_invalid", () => canonicalWorkspace(value.workspacePath!)) : value.workspacePath;
    const result = store.updateConversation(request.params.id, { ...value, ...(value.workspacePath !== undefined ? { workspacePath } : {}) });
    if (!result) throw withMessage(new StoreError("conversation_not_found", "会话不存在"), "error.conversation_not_found");
    if (value.modelId !== undefined || value.executionOverrides?.modelId !== undefined) {
      eventHub.emit({ type: "resource-changed", resource: "agents" });
    }
    return result;
  });
  app.patch<{ Params: { id: string } }>("/api/conversations/:id/active-branch", async (request) => {
    const value = z.object({ branchId: z.string().uuid() }).parse(request.body);
    return store.selectConversationBranch(request.params.id, value.branchId);
  });
  app.get<{ Params: { id: string } }>("/api/conversations/:id/roleplay-state", async (request) => {
    return store.getConversationRoleplayState(request.params.id);
  });
  app.patch<{ Params: { id: string } }>("/api/conversations/:id/roleplay-state", async (request) => {
    const patch = conversationRoleplayStatePatchSchema.parse(request.body);
    return store.updateConversationRoleplayState(request.params.id, patch);
  });
  app.post<{ Params: { id: string } }>("/api/conversations/:id/roleplay-scripts/execute", async (request) => {
    const input = roleplayScriptExecutionSchema.parse(request.body);
    return store.acceptSubmission(input.clientSubmissionId, `script:${request.params.id}`, input, () => {
    const conversation = store.getConversation(request.params.id);
    if (!conversation?.agentId) throw withMessage(new StoreError("conversation_agent_required", "请先为会话选择 Agent"), "error.select_an_agent_for_this_conversation_first");
    const agent = store.getAgent(conversation.agentId);
    if (!agent?.roleplay.enabled) throw withMessage(new StoreError("roleplay_disabled", "当前 Agent 未启用角色扮演"), "error.roleplay_is_not_enabled_for_this_agent");
    let state = store.getConversationRoleplayState(conversation.id);
    const activeSets = agent.roleplay.quickReplySets.filter((set) =>
      set.enabled && state.enabledQuickReplySetIds.includes(set.id)
    );
    const selected = input.script
      ? [{ id: undefined, source: input.script, kind: "inline" as const }]
      : input.quickReplyId
      ? activeSets.flatMap((set) => set.replies).filter((reply) =>
          reply.enabled && reply.mode === "script" && reply.id === input.quickReplyId
        ).map((reply) => ({ id: reply.id, source: reply.content, kind: "quick_reply" as const }))
      : activeSets.flatMap((set) => set.replies).filter((reply) =>
          reply.enabled && reply.mode === "script" && input.trigger && reply.autoTriggers.includes(input.trigger)
        ).map((reply) => ({ id: reply.id, source: reply.content, kind: "trigger" as const }));
    if (!selected.length) throw withMessage(new StoreError("roleplay_script_not_found", "没有可执行的受限脚本"), "error.no_sandboxed_scripts_to_run");
    let draft = input.draft;
    let sendText: string | null = null;
    const output: string[] = [];
    let commandCount = 0;
    for (const script of selected) {
      try {
        const result = executeRestrictedStscript(script.source, draft, state, agent.roleplay);
        state = store.updateConversationRoleplayState(conversation.id, result.patch);
        draft = result.draft;
        sendText = result.sendText ?? sendText;
        output.push(...result.output);
        commandCount += result.commands;
        store.recordRoleplayScriptAudit({
          conversationId: conversation.id, agentId: agent.id, sourceKind: script.kind,
          ...(script.id ? { sourceId: script.id } : {}), commandCount: result.commands, success: true
        });
      } catch (error) {
        store.recordRoleplayScriptAudit({
          conversationId: conversation.id, agentId: agent.id, sourceKind: script.kind,
          ...(script.id ? { sourceId: script.id } : {}), commandCount: 0, success: false,
          error: error instanceof Error ? error.message : String(error)
        });
        throw error;
      }
    }
    return { draft, sendText, output, state, commands: commandCount };
    });
  });
  app.get<{ Params: { id: string } }>("/api/conversations/:id/roleplay-scripts/audit", async (request) => {
    if (!store.getConversation(request.params.id)) throw withMessage(new StoreError("conversation_not_found", "会话不存在"), "error.conversation_not_found");
    return store.listRoleplayScriptAudit(request.params.id);
  });
  app.post<{ Params: { id: string } }>("/api/conversations/:id/acp/reset", async (request) => {
    const conversation = store.getConversation(request.params.id);
    if (!conversation) throw withMessage(new StoreError("conversation_not_found", "会话不存在"), "error.conversation_not_found");
    if (store.isConversationBusy(request.params.id)) {
      throw withMessage(new StoreError("conversation_busy", "该会话还有生成或工具审批未完成"), "error.this_conversation_has_an_unfinished_generation_or_tool_approval_2");
    }
    const existing = store.getConversationAcpSession(request.params.id);
    await acpClients.closeConversation(request.params.id, existing?.acpSessionId ?? null);
    await cleanupAcpSkillRoot(existing?.skillRootPath);
    store.deleteConversationAcpSession(request.params.id);
    eventHub.emit({ type: "resource-changed", resource: "conversations", resourceId: request.params.id });
    return store.getConversation(request.params.id)!;
  });
  app.delete<{ Params: { id: string } }>("/api/conversations/:id", async (request, reply) => {
    await conversations.delete(request.params.id);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>("/api/conversations/:id/forks", async (request, reply) => {
    const value = forkConversationSchema.parse(request.body);
    const result = await conversations.fork(request.params.id, value);
    return reply.code(result.generation ? 202 : 201).send(result);
  });
  app.get<{ Params: { id: string } }>("/api/conversations/:id/context/compact", async (request) => {
    if (!store.getConversation(request.params.id)) throw withMessage(new StoreError("conversation_not_found", "会话不存在"), "error.conversation_not_found");
    return store.getContextSummary(request.params.id) ?? null;
  });
  app.post<{ Params: { id: string } }>("/api/conversations/:id/context/compact", async (request, reply) => {
    if (store.isConversationBusy(request.params.id)) {
      throw withMessage(new StoreError("conversation_busy", "该会话还有生成或工具审批未完成"), "error.this_conversation_has_an_unfinished_generation_or_tool_approval_2");
    }
    const controller = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableEnded) controller.abort(withMessage(new Error("压缩请求已断开"), "error.the_compaction_request_was_disconnected"));
    };
    reply.raw.once("close", onClose);
    try {
      return await compactConversationContext(store, request.params.id, controller.signal);
    } catch (error) {
      if (error instanceof ContextError) throw new StoreError(error.code, error.message);
      throw error;
    } finally {
      reply.raw.off("close", onClose);
    }
  });
  app.get<{ Params: { id: string } }>("/api/conversations/:id/messages", async (request) => {
    if (!store.getConversation(request.params.id)) throw withMessage(new StoreError("conversation_not_found", "会话不存在"), "error.conversation_not_found");
    return store.listMessages(request.params.id);
  });
  app.get<{ Querystring: { query?: string } }>("/api/conversations/search", async (request) => {
    const query = z.string().trim().max(200).parse(request.query.query ?? "");
    if (!query) return [];
    const matches = new Map(store.searchChats(query, 500).map((item) => [item.conversationId, { ...item, titleMatch: item.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()) }]));
    for (const conversation of store.listConversations()) {
      if (conversation.forkedFrom || !conversation.title.toLocaleLowerCase().includes(query.toLocaleLowerCase())) continue;
      const id = conversation.activeBranchId ?? conversation.id;
      const previous = matches.get(id);
      matches.set(id, { conversationId: id, title: conversation.title, snippet: previous?.snippet ?? "", updatedAt: conversation.updatedAt, titleMatch: true });
    }
    return [...matches.values()].sort((a, b) => Number(b.titleMatch) - Number(a.titleMatch) || b.updatedAt - a.updatedAt || a.conversationId.localeCompare(b.conversationId)).slice(0, 50);
  });
  // Compatibility for cached clients: no history is loaded or changed.
  app.get<{ Params: { id: string } }>("/api/conversations/:id/history", async (request) => ({
    revision: 0, canUndo: false, canRedo: false, records: [], queuePaused: store.isQueuePaused(request.params.id)
  }));
  app.post<{ Params: { id: string } }>("/api/conversations/:id/history", async (request, reply) => {
    store.isQueuePaused(request.params.id);
    return reply.code(410).send({ error: { code: "history_retired", i18n: { key: "error.history_retired" }, message: "撤回功能已退役，请更新页面并使用分叉。" } });
  });
  app.get<{ Params: { id: string } }>("/api/conversations/:id/queue", async (request) => ({
    items: store.listQueuedMessages(request.params.id), paused: store.isQueuePaused(request.params.id)
  }));
  app.post<{ Params: { id: string } }>("/api/conversations/:id/queue/steer", async (request) => {
    const { scope } = steerQueueSchema.parse(request.body);
    store.steerQueuedMessages(request.params.id, scope);
    queue.changed(request.params.id);
    queue.kick(request.params.id);
    return { items: store.listQueuedMessages(request.params.id), paused: store.isQueuePaused(request.params.id) };
  });
  app.post<{ Params: { id: string } }>("/api/conversations/:id/queue/resume", async (request) => {
    store.resumeQueue(request.params.id);
    queue.changed(request.params.id);
    queue.kick(request.params.id);
    return { ok: true };
  });
  app.get<{ Params: { id: string } }>("/api/conversations/:id/image-generations", async (request) => {
    if (!store.getConversation(request.params.id)) throw withMessage(new StoreError("conversation_not_found", "会话不存在"), "error.conversation_not_found");
    return store.listImageGenerationJobs(request.params.id);
  });
  app.post<{ Params: { id: string } }>("/api/conversations/:id/image-generations", async (request, reply) => {
    const input = imageGenerationInputSchema.parse(request.body);
    const job = imageJobs.create({ conversationId: request.params.id, input });
    imageJobs.start(job.id);
    return reply.code(202).send(job);
  });
  app.get<{ Params: { id: string } }>("/api/image-generations/:id", async (request) => {
    const job = store.getImageGenerationJob(request.params.id);
    if (!job) throw withMessage(new StoreError("image_generation_not_found", "图片生成任务不存在"), "error.image_generation_task_not_found");
    return job;
  });
  app.post<{ Params: { id: string } }>("/api/image-generations/:id/cancel", async (request) => {
    return imageJobs.cancel(request.params.id);
  });
  app.post<{ Params: { id: string } }>("/api/image-generations/:id/retry", async (request, reply) => {
    const previous = store.getImageGenerationJob(request.params.id);
    if (!previous) throw withMessage(new StoreError("image_generation_not_found", "图片生成任务不存在"), "error.image_generation_task_not_found");
    if (previous.status !== "failed" && previous.status !== "cancelled") {
      throw withMessage(new StoreError("image_generation_not_retryable", "当前图片任务不能重试"), "error.this_image_task_cannot_be_retried");
    }
    const input = store.getImageGenerationInput(previous.id);
    if (!input) throw withMessage(new StoreError("image_generation_config_invalid", "图片生成请求已损坏"), "error.the_image_generation_request_is_corrupt");
    const job = previous.conversationId
      ? imageJobs.create({ conversationId: previous.conversationId, input })
      : previous.imageSessionId && previous.imageNodeId
        ? imageJobs.create({ imageSessionId: previous.imageSessionId, imageNodeId: previous.imageNodeId, input })
        : (() => { throw withMessage(new StoreError("image_generation_config_invalid", "图片任务缺少归属"), "error.the_image_generation_request_is_corrupt"); })();
    imageJobs.start(job.id);
    return reply.code(202).send(job);
  });
  app.get("/api/image-models", async (): Promise<ImageModelOptionDto[]> => store.listModels().flatMap((model) => {
    if (!model.enabled || !model.capabilities.imageOutput || !model.imageProtocol) return [];
    const connection = store.getConnection(model.connectionId);
    if (!connection) return [];
    return [{ id: model.id, displayName: model.displayName, modelKey: model.modelKey,
      connectionName: connection.name, imageProtocol: model.imageProtocol,
      capabilities: imageModelCapabilities(model.imageProtocol) }];
  }));
  app.get("/api/image-sessions", async () => store.listImageSessions());
  app.post("/api/image-sessions", async (request, reply) => {
    const value = z.object({ title: z.string().trim().max(120).optional(), draft: imageSessionDraftPatchSchema.optional() }).parse(request.body ?? {});
    return reply.code(201).send(store.createImageSession(value));
  });
  app.get<{ Params: { id: string } }>("/api/image-sessions/:id", async (request) => {
    const session = store.getImageSession(request.params.id);
    if (!session) throw withMessage(new StoreError("image_session_not_found", "绘图会话不存在"), "error.image_session_not_found");
    return session;
  });
  app.patch<{ Params: { id: string } }>("/api/image-sessions/:id", async (request) => {
    const patch = z.object({ title: z.string().trim().min(1).max(120).optional(), draft: imageSessionDraftPatchSchema.optional() }).parse(request.body);
    const session = store.updateImageSession(request.params.id, patch);
    if (!session) throw withMessage(new StoreError("image_session_not_found", "绘图会话不存在"), "error.image_session_not_found");
    return session;
  });
  app.delete<{ Params: { id: string } }>("/api/image-sessions/:id", async (request, reply) => {
    const session = store.getImageSession(request.params.id);
    if (!session) throw withMessage(new StoreError("image_session_not_found", "绘图会话不存在"), "error.image_session_not_found");
    if (session.activeCount) {
      throw withMessage(new StoreError("image_generation_active", "请先取消正在运行的图片任务"), "error.image_generation_active");
    }
    store.deleteImageSession(request.params.id);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>("/api/image-sessions/:id/assets", async (request) => {
    const { assetIds } = z.object({ assetIds: z.array(z.string().uuid()).min(1).max(8) }).parse(request.body);
    return store.attachAssetsToImageSession(request.params.id, assetIds);
  });
  app.post<{ Params: { id: string } }>("/api/image-sessions/:id/nodes", async (request, reply) => {
    const input = imageGenerationInputSchema.parse(request.body);
    const job = imageJobs.create({ imageSessionId: request.params.id, input });
    imageJobs.start(job.id);
    return reply.code(202).send(job);
  });
  app.post<{ Params: { id: string; nodeId: string } }>("/api/image-sessions/:id/nodes/:nodeId/versions", async (request, reply) => {
    const { jobId, prompt, referenceAssetIds } = z.object({
      jobId: z.string().uuid(),
      prompt: imageGenerationInputSchema.shape.prompt.optional(),
      referenceAssetIds: z.array(z.string().uuid()).max(4).optional()
    }).parse(request.body);
    const previous = store.getImageGenerationJob(jobId);
    if (!previous || previous.imageSessionId !== request.params.id || previous.imageNodeId !== request.params.nodeId) {
      throw withMessage(new StoreError("image_generation_not_found", "图片生成任务不存在"), "error.image_generation_task_not_found");
    }
    const input = store.getImageGenerationInput(jobId);
    if (!input) throw withMessage(new StoreError("image_generation_config_invalid", "图片生成请求已损坏"), "error.the_image_generation_request_is_corrupt");
    // Editing a prompt adds a version to the same node, like editing a chat message adds a branch.
    const edited = referenceAssetIds
      ? { ...input, referenceAssetIds, operation: referenceAssetIds.length ? "edit" as const : "generate" as const }
      : input;
    const job = imageJobs.create({
      imageSessionId: request.params.id,
      imageNodeId: request.params.nodeId,
      input: prompt ? { ...edited, prompt } : edited
    });
    imageJobs.start(job.id);
    return reply.code(202).send(job);
  });
  app.patch<{ Params: { id: string; nodeId: string } }>("/api/image-sessions/:id/nodes/:nodeId", async (request) => {
    const { selectedJobId } = z.object({ selectedJobId: z.string().uuid() }).parse(request.body);
    return store.selectImageSessionVersion(request.params.id, request.params.nodeId, selectedJobId);
  });
  app.delete<{ Params: { id: string; nodeId: string } }>("/api/image-sessions/:id/nodes/:nodeId", async (request, reply) => {
    const node = store.getImageSession(request.params.id)?.nodes.find((item) => item.id === request.params.nodeId);
    if (node?.versions.some((job) => ["queued", "running", "waiting-provider"].includes(job.status))) {
      throw withMessage(new StoreError("image_generation_active", "请先取消正在运行的图片任务"), "error.image_generation_active");
    }
    if (!store.deleteImageSessionNode(request.params.id, request.params.nodeId)) {
      throw withMessage(new StoreError("image_node_not_found", "绘图节点不存在"), "error.image_node_not_found");
    }
    return reply.code(204).send();
  });
  app.delete<{ Params: { id: string; nodeId: string; jobId: string } }>("/api/image-sessions/:id/nodes/:nodeId/versions/:jobId", async (request, reply) => {
    const job = store.getImageGenerationJob(request.params.jobId);
    if (job && ["queued", "running", "waiting-provider"].includes(job.status)) {
      throw withMessage(new StoreError("image_generation_active", "请先取消正在运行的图片任务"), "error.image_generation_active");
    }
    store.deleteImageSessionVersion(request.params.id, request.params.nodeId, request.params.jobId);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>("/api/conversations/:id/messages", async (request, reply) => {
    requireCurrentMessageClient(request.body);
    const value = sendMessageSchema.parse(request.body);
    if (!store.getConversation(request.params.id)) throw withMessage(new StoreError("conversation_not_found", "会话不存在"), "error.conversation_not_found");
    const result = store.acceptSubmission(value.clientSubmissionId, `messages:${request.params.id}`, value, () => {
    if (!store.isQueuePaused(request.params.id) && store.listQueuedMessages(request.params.id).some((item) => item.status !== "failed")) {
      throw withMessage(new StoreError("conversation_busy", "已有待发送消息，请加入队列"), "error.messages_are_already_waiting_add_this_message_to_the_queue");
    }
    if (store.isConversationBusy(request.params.id)) throw withMessage(new StoreError("conversation_busy", "该会话还有生成或工具审批未完成"), "error.this_conversation_has_an_unfinished_generation_or_tool_approval_2");
    const ids = attachmentIds(value);
    const imageAssetIds = ids.filter((id) => store.getFileAsset(id)?.kind === "image");
    if (imageAssetIds.length) {
      const conversation = store.getConversation(request.params.id);
      if (!conversation) throw withMessage(new StoreError("conversation_not_found", "会话不存在"), "error.conversation_not_found");
      const resolved = store.resolveGeneration(conversation);
      assertImageConfiguration(store, resolved.agent.id, resolved.model?.id ?? null, imageAssetIds);
    }
    return store.createMessageGeneration(request.params.id, value.text, ids);
    });
    const acceptance = publishAcceptance(value.clientSubmissionId, `messages:${request.params.id}`);
    await startAcceptedGeneration(request.params.id, result);
    return reply.code(202).send({ ...result, acceptance });
  });

  app.get<{ Params: { id: string } }>("/api/conversations/:id/queued-messages", async (request) => store.listQueuedMessages(request.params.id));
  app.post<{ Params: { id: string } }>("/api/conversations/:id/queued-messages", async (request, reply) => {
    requireCurrentMessageClient(request.body);
    const value = sendMessageSchema.parse(request.body);
    const { mode } = z.object({ mode: z.enum(["queue", "steer"]).default("queue") }).parse(request.body);
    if (!store.getConversation(request.params.id)) throw withMessage(new StoreError("conversation_not_found", "会话不存在"), "error.conversation_not_found");
    const item = store.acceptSubmission(value.clientSubmissionId, `queue:${request.params.id}`, { ...value, mode }, () => store.enqueueMessage(request.params.id, value.text, attachmentIds(value), mode));
    const acceptance = publishAcceptance(value.clientSubmissionId, `queue:${request.params.id}`);
    queue.changed(request.params.id);
    queue.kick(request.params.id);
    return reply.code(202).send({ ...item, acceptance });
  });
  app.delete<{ Params: { id: string; itemId: string } }>("/api/conversations/:id/queued-messages/:itemId", async (request, reply) => {
    store.deleteQueuedMessages(request.params.id, request.params.itemId);
    queue.changed(request.params.id);
    return reply.code(204).send();
  });
  app.delete<{ Params: { id: string } }>("/api/conversations/:id/queued-messages", async (request, reply) => {
    store.deleteQueuedMessages(request.params.id);
    queue.changed(request.params.id);
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>("/api/messages/:id/generations", async (request, reply) => {
    retryGenerationSchema.parse(request.body ?? {});
    const conversationId = store.conversationIdForMessage(request.params.id);
    if (!conversationId) throw withMessage(new StoreError("message_not_found", "助手消息不存在"), "error.assistant_message_not_found");
    if (store.isConversationBusy(conversationId)) throw withMessage(new StoreError("conversation_busy", "该会话还有生成或工具审批未完成"), "error.this_conversation_has_an_unfinished_generation_or_tool_approval_2");
    const result = store.createRetryGeneration(request.params.id);
    runner.start(result.generationId);
    return reply.code(202).send(result);
  });

  app.get<{ Querystring: { conversationId?: string; scope?: "current" | "all" } }>("/api/background-tasks", async (request) => {
    return taskManager.list(request.query.scope === "all" ? {} : request.query.conversationId ? { conversationId: request.query.conversationId } : {});
  });
  app.get<{ Params: { id: string } }>("/api/background-tasks/:id", async (request) => {
    const task = taskManager.get(request.params.id);
    if (!task) throw withMessage(new StoreError("background_task_not_found", "后台任务不存在"), "error.background_task_not_found");
    return { task, events: taskManager.eventsFor(task.id) };
  });
  app.get<{ Params: { id: string }; Querystring: { cursor?: string; limit?: string } }>("/api/background-tasks/:id/output", async (request) => {
    if (!taskManager.get(request.params.id)) throw withMessage(new StoreError("background_task_not_found", "后台任务不存在"), "error.background_task_not_found");
    const query = z.object({
      cursor: z.coerce.number().int().nonnegative().default(0),
      limit: z.coerce.number().int().positive().max(128 * 1024).default(128 * 1024)
    }).parse(request.query);
    return taskManager.read(request.params.id, query.cursor, query.limit);
  });
  app.post<{ Params: { id: string } }>("/api/background-tasks/:id/stop", async (request) => {
    const value = z.object({ reason: z.string().trim().min(1).max(2_000) }).parse(request.body);
    if (!taskManager.get(request.params.id)) throw withMessage(new StoreError("background_task_not_found", "后台任务不存在"), "error.background_task_not_found");
    return taskManager.stop(request.params.id, value.reason);
  });
  app.post<{ Params: { id: string } }>("/api/background-tasks/:id/resize", async (request) => {
    const value = z.object({ columns: z.number().int().min(20).max(500), rows: z.number().int().min(5).max(200) }).parse(request.body);
    if (!taskManager.get(request.params.id)) throw withMessage(new StoreError("background_task_not_found", "后台任务不存在"), "error.background_task_not_found");
    taskManager.resize(request.params.id, value.columns, value.rows);
    return { ok: true };
  });
  const streams = new Set<SseWriter>();
  const createEventStream = (reply: FastifyReply): SseWriter => {
    const stream = new SseWriter(reply.raw, (reason) => {
      streams.delete(stream);
      app.log.info({ reason, activeSse: streams.size }, "SSE connection closed");
    });
    streams.add(stream);
    return stream;
  };
  const memoryTimer = setInterval(() => {
    app.log.info({ ...process.memoryUsage(), activeGenerations: runner.activeCount, activeSse: streams.size,
      sseBufferedBytes: [...streams].reduce((sum, stream) => sum + stream.bufferedBytes, 0) }, "Runtime memory");
  }, 60_000);
  memoryTimer.unref();
  const diagnostics = enableFatalReports(store.dataDir);
  if (diagnostics) app.log.info({ directory: diagnostics }, "Fatal error reports enabled");
  const stopMemoryWatch = watchMemory(app.log, () => ({
    activeGenerations: runner.activeCount,
    activeSse: streams.size,
    sseBufferedBytes: [...streams].reduce((sum, stream) => sum + stream.bufferedBytes, 0)
  }), { intervalMs: 15_000 });
  app.addHook("preClose", async () => {
    clearInterval(memoryTimer);
    stopMemoryWatch();
    for (const stream of streams) stream.close();
  });
  app.get("/api/events", async (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      ...hookHeaders(reply),
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no"
    });
    // Flush an initial body frame so EventSource reaches `open` immediately
    // even when the event hub has nothing to replay yet.
    const stream = createEventStream(reply);
    stream.send(": connected\n\n");
    // No SSE id: the snapshot must not replace the replay cursor of other app events.
    // The synchronous snapshot and subscription have no intervening state changes.
    stream.send(`event: generation-snapshot\ndata: ${JSON.stringify({
      type: "generation-snapshot", id: eventHub.cursor, sourceId: offlineSourceId(store), active: activeGenerationNotifications(store)
    })}\n\n`);
    const header = request.headers["last-event-id"];
    const lastId = header === undefined ? NaN : Number(header);
    const replay = eventHub.canReplay(lastId);
    if (!replay) stream.send(`id: ${eventHub.cursor}\nevent: resync\ndata: ${JSON.stringify({ type: "resync", id: eventHub.cursor })}\n\n`);
    stream.addCleanup(eventHub.subscribe(replay ? lastId : eventHub.cursor, (event) => {
      stream.send(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }));
  });
  app.patch<{ Params: { id: string } }>("/api/messages/:id/active-generation", async (request) => {
    const value = z.object({ generationId: z.string().uuid() }).parse(request.body);
    if (!store.selectGeneration(request.params.id, value.generationId)) {
      throw withMessage(new StoreError("generation_not_found", "生成版本不存在"), "error.generation_version_not_found");
    }
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>("/api/generations/:id", async (request) => {
    const generation = store.getGeneration(request.params.id);
    if (!generation) throw withMessage(new StoreError("generation_not_found", "生成不存在"), "error.generation_not_found");
    return generation;
  });
  app.get<{ Params: { id: string } }>("/api/generations/:id/events", async (request, reply) => {
    if (!store.getGeneration(request.params.id)) throw withMessage(new StoreError("generation_not_found", "生成不存在"), "error.generation_not_found");
    reply.hijack();
    reply.raw.writeHead(200, {
      ...hookHeaders(reply),
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no"
    });
    const stream = createEventStream(reply);
    const send = (event: GenerationEvent) => {
      stream.send(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    const buffered: GenerationEvent[] = [];
    let snapshotSent = false;
    const unsubscribe = runner.subscribe(request.params.id, (event) => {
      if (!snapshotSent) {
        buffered.push(event);
        return;
      }
      send(event);
      if (event.type === "status" && isStreamEnd(event.status)) stream.end();
    });
    stream.addCleanup(unsubscribe);
    const generation = store.getGeneration(request.params.id)!;
    // subscribe synchronously replays the latest in-memory blocks. Fold them
    // into the snapshot so a large reply is not queued twice on reconnect.
    for (const event of buffered) if (event.type === "block-delta") {
      const index = generation.blocks.findIndex((block) => block.index === event.block.index && block.stepIndex === event.block.stepIndex);
      if (index < 0) generation.blocks.push(event.block); else generation.blocks[index] = event.block;
    }
    generation.blocks.sort((a, b) => a.index - b.index);
    send({ type: "snapshot", generation });
    snapshotSent = true;
    for (const event of buffered) if (event.type !== "block-delta") send(event);
    buffered.length = 0;
    if (isStreamEnd(generation.status)) {
      stream.end();
      return;
    }

  });
  app.post<{ Params: { id: string } }>("/api/generations/:id/cancel", async (request) => {
    const generation = store.getGeneration(request.params.id);
    if (!generation) throw withMessage(new StoreError("generation_not_found", "生成不存在"), "error.generation_not_found");
    const ok = runner.cancel(request.params.id);
    return { ok, status: store.getGeneration(request.params.id)?.status === "stopped" ? "stopped" : ok ? "stopping" : generation.status };
  });
  app.post<{ Params: { id: string } }>("/api/generations/:id/continue", async (request) => {
    const value = continueGenerationInputSchema.parse(request.body ?? { action: "continue" });
    const generation = store.getGeneration(request.params.id);
    if (!generation) throw withMessage(new StoreError("generation_not_found", "生成不存在"), "error.generation_not_found");
    if (generation.status !== "waiting-continue") {
      throw withMessage(new StoreError("generation_not_waiting_continue", "生成当前不在等待继续状态"), "error.the_generation_is_not_waiting_to_continue");
    }
    if (value.action === "stop") {
      runner.finishWaitingContinue(generation.id);
      return { ok: true, generationId: generation.id, status: "completed" as const, resumed: false, maxToolRounds: null };
    }
    const record = store.getGenerationRecord(generation.id)!;
    const calls = store.listToolCalls(generation.id);
    const currentSteps = calls.length ? Math.floor(Math.max(...calls.map((call) => call.index)) / 1000) + 1 : 0;
    let nextMaxRounds = record.agentSnapshot.execution.maxToolRounds;
    if (value.action === "unlimited") {
      nextMaxRounds = null;
      store.updateGenerationMaxToolRounds(generation.id, null);
    } else if (nextMaxRounds !== null) {
      const add = value.additionalRounds ?? 32;
      nextMaxRounds = Math.min(10_000, Math.max(currentSteps, nextMaxRounds) + add);
      store.updateGenerationMaxToolRounds(generation.id, nextMaxRounds);
    }
    publishGenerationState(store, eventHub, generation.id);
    runner.start(generation.id);
    return { ok: true, generationId: generation.id, status: "running" as const, resumed: true, maxToolRounds: nextMaxRounds };
  });
  app.post<{ Params: { id: string } }>("/api/tool-calls/:id/approval", async (request) => {
    const value = toolApprovalInputSchema.parse(request.body);
    const call = store.getToolCall(request.params.id);
    if (!call) throw withMessage(new StoreError("tool_call_not_found", "工具调用不存在"), "error.tool_call_not_found");
    if (call.approvalState !== "pending") throw withMessage(new StoreError("tool_call_not_pending", "工具调用已处理"), "error.the_tool_call_has_already_been_handled");
    const generationId = store.generationIdForToolCall(call.id)!;
    const generation = store.getGeneration(generationId);
    if (generation?.status !== "waiting-approval") throw withMessage(new StoreError("generation_not_waiting", "生成当前不在等待审批"), "error.the_generation_is_not_waiting_for_approval");
    const updated = value.approved
      ? store.updateToolCall(call.id, { approvalState: "approved" })!
      : store.updateToolCall(call.id, {
          approvalState: "denied",
          output: JSON.stringify({ error: `Tool execution denied by user${value.reason ? `: ${value.reason}` : ""}` }),
          completedAt: Date.now()
        })!;
    const pending = store.listToolCalls(generationId).some((item) => item.approvalState === "pending");
    const resolvedLive = runner.resolvePendingApproval(generationId, call.id, value.approved, value.reason);
    publishGenerationState(store, eventHub, generationId);
    if (!resolvedLive && !pending) runner.start(generationId);
    return { toolCall: updated, generationId, resumed: resolvedLive || !pending };
  });

  registerContainerResourceRoutes(app, containerResources);
  app.get("/api/container-engines", async () => environments.catalog());
  app.get<{ Params: { id: string } }>("/api/conversations/:id/environments", async (request) => {
    if (!store.getConversation(request.params.id)) throw new StoreError("conversation_not_found", "Conversation not found");
    return environments.list(request.params.id);
  });
  app.post<{ Params: { id: string; environmentId: string }; Body: { reset?: boolean } }>("/api/conversations/:id/environments/:environmentId/stop", async (request) => {
    if (!store.getConversation(request.params.id)) throw new StoreError("conversation_not_found", "Conversation not found");
    await userOperation("environment_busy", () => environments.stop(request.params.id, request.params.environmentId, request.body?.reset === true));
    return environments.list(request.params.id);
  });

  await registerWeb(app, webRoot);

  app.addHook("preClose", async () => { await uploads.close(); });
  app.addHook("onClose", async () => {
    await queue.close();
    await runner.close();
    await filePreview.close();
    mediaTickets.clear();
    acpTerminalAuth.close();
    await acpClients.closeAll();
    await acpMcpBridge.close();
    await readonlyShell.close();
    await browser.close();
    await imageJobs.close();
    await taskManager.close();
    await environments.close();
    registry.close();
    await closeMcpManager(store);
    store.close();
  });
  return app;
}

async function userOperation<T>(code: string, operation: () => T | Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof StoreError) throw error;
    const wrapped = new StoreError(code, error instanceof Error ? error.message : "操作失败");
    const descriptor = errorI18n(error);
    throw descriptor ? withMessage(wrapped, descriptor.key, descriptor.params) : wrapped;
  }
}

function attachmentIds(value: { assetIds?: string[] | undefined; imageAssetIds?: string[] | undefined }): string[] {
  return [...new Set([...(value.assetIds ?? []), ...(value.imageAssetIds ?? [])])];
}

async function sendThumbnail(request: FastifyRequest, reply: FastifyReply, asset: ImageAssetDto, path: string, vision: VisionService) {
  // Phones would otherwise download and decode a full-size photo for a 100 px chip.
  const etag = `"${asset.sha256}-thumb"`;
  reply.header("etag", etag)
    .header("cache-control", "private, max-age=31536000, immutable")
    .header("x-content-type-options", "nosniff")
    .header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(asset.fileName)}`);
  if (request.headers["if-none-match"] === etag) return reply.code(304).send();
  let derived;
  try { derived = await vision.derivatives.derive(asset, THUMBNAIL_PROFILE); }
  catch (error) {
    request.log.warn({ err: error, assetId: asset.id }, "thumbnail failed; serving the original");
    return sendFileAsset(request, reply, asset, path);
  }
  reply.type(derived.mimeType).header("content-length", derived.bytes.byteLength);
  return reply.send(request.method === "HEAD" ? Readable.from([]) : derived.bytes);
}

function sendFileAsset(
  request: FastifyRequest,
  reply: FastifyReply,
  asset: FileAssetDto,
  path: string,
  allowSafeInline = false
) {
  const etag = `"${asset.sha256}"`;
  reply.header("etag", etag);
  reply.header("cache-control", "private, max-age=31536000, immutable");
  reply.header("x-content-type-options", "nosniff");
  reply.header("accept-ranges", "bytes");
  const safeInline = asset.kind === "image" || (allowSafeInline && isSafeInlineMediaMime(asset.mimeType));
  if (!safeInline) {
    reply.header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(asset.fileName)}`);
    reply.type("application/octet-stream");
  } else {
    reply.header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(asset.fileName)}`);
    reply.type(asset.mimeType);
  }
  if (request.headers["if-none-match"] === etag) return reply.code(304).send();
  const range = request.headers.range;
  if (!range) {
    reply.header("content-length", asset.byteSize);
    return reply.send(request.method === "HEAD" ? Readable.from([]) : createReadStream(path));
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) return reply.code(416).header("content-range", `bytes */${asset.byteSize}`).send();
  const requestedStart = match[1] ? Number(match[1]) : null;
  const requestedEnd = match[2] ? Number(match[2]) : null;
  const start = requestedStart ?? Math.max(0, asset.byteSize - (requestedEnd ?? 0));
  const end = requestedStart === null ? asset.byteSize - 1 : Math.min(asset.byteSize - 1, requestedEnd ?? asset.byteSize - 1);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= asset.byteSize) {
    return reply.code(416).header("content-range", `bytes */${asset.byteSize}`).send();
  }
  return reply.code(206)
    .header("content-range", `bytes ${start}-${end}/${asset.byteSize}`)
    .header("content-length", end - start + 1)
    .send(request.method === "HEAD" ? Readable.from([]) : createReadStream(path, { start, end }));
}

function isStreamEnd(status: string): boolean {
  return ["waiting-approval", "waiting-continue", "completed", "stopped", "failed", "interrupted"].includes(status);
}

class AuthHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

const passwordSchema = z.string().min(8).max(128);

function authRateLimit(max: number) {
  return { config: { rateLimit: {
    max, timeWindow: 60 * 1000,
    errorResponseBuilder: () => withMessage(new AuthHttpError(429, "rate_limit_exceeded", "登录尝试过于频繁，请稍后重试"), "error.too_many_sign_in_attempts_try_again_later")
  } } };
}

const SERVER_ID_HEADER = "x-llm-chat-server-id";
// The service worker copies these security headers into its cached app shell.
const CORS_EXPOSED_HEADERS = `${SERVER_ID_HEADER}, retry-after, content-security-policy, cross-origin-opener-policy, origin-agent-cluster, referrer-policy, x-content-type-options, x-frame-options`;
const CORS_REQUEST_HEADERS = "authorization, content-type, x-llm-chat-request, x-llm-chat-request-id, x-file-name, x-file-type, last-event-id";

/**
 * Returns the caller origin of a browser request from another server channel.
 * Same-site channels may authenticate with session cookies; cross-site channels
 * must authenticate explicitly via a bearer token so ambient cookies are never
 * exposed to third-party origins.
 */
function allowedCorsOrigin(request: FastifyRequest): string | null {
  const origin = request.headers.origin;
  const fetchSite = request.headers["sec-fetch-site"];
  if ((fetchSite !== "same-site" && fetchSite !== "cross-site") || typeof origin !== "string") return null;
  let caller: URL;
  try { caller = new URL(origin); } catch { return null; }
  if (caller.origin !== origin || !["http:", "https:"].includes(caller.protocol)) return null;
  return origin;
}

function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

/** Headers set by hooks (security, CORS, identity) for a hijacked response. */
function hookHeaders(reply: FastifyReply): OutgoingHttpHeaders {
  return Object.fromEntries(Object.entries(reply.getHeaders()).filter((entry) => entry[1] !== undefined)) as OutgoingHttpHeaders;
}

function isPublicApiRoute(request: FastifyRequest): boolean {
  const pathname = request.url.split("?", 1)[0] ?? "";
  if (pathname === "/api/health" || pathname === "/api/identity") return true;
  return ["/api/auth/login", "/api/auth/methods", "/api/auth/oidc/start", OIDC_CALLBACK].includes(pathname);
}

function isReadMethod(method: string): boolean {
  return method === "GET" || method === "HEAD" || method === "OPTIONS";
}

function requireMutationSource(request: FastifyRequest): void {
  if (request.headers["x-llm-chat-request"] !== "1") {
    throw withMessage(new AuthHttpError(403, "request_header_required", "缺少写请求验证标记"), "error.the_write_request_verification_marker_is_missing");
  }
  const fetchSite = request.headers["sec-fetch-site"];
  if (!fetchSite || fetchSite === "same-origin" || fetchSite === "none") return;
  if (fetchSite === "same-site" && allowedCorsOrigin(request)) return;
  if (fetchSite === "cross-site" && allowedCorsOrigin(request)) {
    const pathname = request.url.split("?", 1)[0] ?? "";
    if (pathname === "/api/auth/login" || Boolean(bearerToken(request))) return;
  }
  throw withMessage(new AuthHttpError(403, "cross_site_request_rejected", "已拒绝跨站请求"), "error.cross_site_request_rejected");
}

function sessionToken(request: FastifyRequest, authentication: AuthenticationConfig): string | undefined {
  const bearer = bearerToken(request);
  if (bearer) return bearer;
  // Never accept ambient cookies on cross-site requests.
  if (request.headers["sec-fetch-site"] === "cross-site") return undefined;
  return request.cookies[sessionCookieName(request, authentication)]
    ?? (authentication.oidc && configuredOrigin(authentication, request.headers.host) ? request.cookies.llm_chat_session : undefined);
}

function sessionCookieName(request: FastifyRequest, authentication: AuthenticationConfig): "__Host-llm_chat_session" | "llm_chat_session" {
  return (configuredOrigin(authentication, request.headers.host)?.startsWith("https:") || request.protocol === "https")
    ? "__Host-llm_chat_session" : "llm_chat_session";
}

function setSessionCookie(request: FastifyRequest, reply: FastifyReply, token: string, authentication: AuthenticationConfig): void {
  const secure = sessionCookieName(request, authentication) === "__Host-llm_chat_session";
  reply.setCookie(sessionCookieName(request, authentication), token, {
    path: "/",
    httpOnly: true,
    sameSite: authentication.oidc ? "lax" : "strict",
    secure,
    maxAge: 180 * 24 * 60 * 60
  });
}

function clearSessionCookies(reply: FastifyReply): void {
  reply.clearCookie("llm_chat_session", { path: "/", httpOnly: true, sameSite: "strict" });
  reply.clearCookie("__Host-llm_chat_session", { path: "/", httpOnly: true, sameSite: "strict", secure: true });
}

export const WEB_ARTIFACT_FILES = ["index.html", "app-shell.json"] as const;

export function assertWebArtifact(root: string): void {
  for (const file of WEB_ARTIFACT_FILES) {
    if (!existsSync(resolve(root, file))) {
      throw new Error(`Web build artifact is missing: ${resolve(root, file)}. Run pnpm build before starting the server.`);
    }
  }
}

async function registerWeb(app: FastifyInstance, root: string): Promise<void> {
  await app.register(fastifyStatic, {
    root,
    // Resolve files at request time so a running server survives web rebuilds
    // that replace content-hashed asset names.
    wildcard: true,
    cacheControl: false,
    setHeaders(reply, filePath) {
      const fileName = parsePath(filePath).base;
      if (filePath.includes(`${resolve(root, "assets")}/`) && /-[A-Za-z0-9_-]{8,}\./.test(fileName)) {
        reply.header("cache-control", "public, max-age=31536000, immutable");
      } else {
        reply.header("cache-control", "no-cache");
      }
    }
  });
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith("/api/")) {
      return reply.code(404).send({ error: { code: "not_found", i18n: { key: "error.api_not_found" }, message: "API 不存在" } });
    }
    if (request.url.startsWith("/assets/")) {
      return reply.code(404).type("text/plain; charset=utf-8").send("Asset not found");
    }
    return reply.header("cache-control", "no-cache").sendFile("index.html");
  });
}

function detectGitBranch(workspacePath: string | null): string | null {
  if (!workspacePath) return null;
  try {
    const dotGit = resolve(workspacePath, ".git");
    if (!existsSync(dotGit)) return null;
    let gitDir = dotGit;
    if (statSync(dotGit).isFile()) {
      const pointer = readFileSync(dotGit, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/i.exec(pointer);
      if (!match?.[1]) return null;
      gitDir = resolve(workspacePath, match[1].trim());
    }
    const headPath = resolve(gitDir, "HEAD");
    if (!existsSync(headPath)) return null;
    const head = readFileSync(headPath, "utf8").trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (ref?.[1]) return ref[1];
    return head.slice(0, 12) || null;
  } catch {
    return null;
  }
}

function buildRuntimePrompt(
  record: import("./generation-types").GenerationRecord,
  taskPrompt: string
): string {
  const env = record.agentSnapshot.execution.environment;
  const now = new Date();
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const dateStr = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: zone }).format(now);
  const workspacePath = record.agentSnapshot.workspacePath;
  const branch = detectGitBranch(workspacePath);
  const contextLines = [
    `Date: ${dateStr} (${zone})`,
    `OS: ${process.platform} (${process.arch})`,
    ...(workspacePath ? [`Workspace: ${workspacePath}`] : ["Workspace: none selected"]),
    ...(branch ? [`Git branch: ${branch}`] : [])
  ];
  const envBlock = env?.type === "container"
    ? "<execution_environment>Commands run in a persistent container. The selected project is mounted at /workdir and conversation attachments at /attachments. Use workspace_shell for commands; workspace_shell_readonly is not offered here. sudo installs system packages inside the container. Networking, including localhost and TUN routing, is shared with the host. Container commands and workspace tools do not require approval.</execution_environment>"
    : env?.type === "host" && env.sandbox === false
      ? "<execution_environment>Host direct mode (sandbox disabled). workspace_shell runs directly in the host shell with full host environment (HOME, PATH, git/ssh, toolchains, proxies). workspace_shell_readonly is disabled. Workspace path containment and tool approval rules remain active.</execution_environment>"
      : "<execution_environment>Host sandboxed mode. Prefer file tools or workspace_shell_readonly (Linux bwrap, read-only /workspace, no network) for read-only inspection; use workspace_shell when writes, network, or host env are needed.</execution_environment>";
  return [
    taskPrompt.trim(),
    `<runtime_context>\n${contextLines.join("\n")}\n</runtime_context>`,
    envBlock
  ].filter(Boolean).join("\n");
}

function unsupportedMediaTypeError(): Error & { code: string; statusCode: number } {
  return Object.assign(new Error("Unsupported Media Type"), {
    code: "FST_ERR_CTP_INVALID_MEDIA_TYPE",
    statusCode: 415
  });
}

function requireCurrentMessageClient(body: unknown): void {
  // A tab from the reverted release must not silently lose its retry protection.
  if (body && typeof body === "object" && Object.hasOwn(body, "clientRequestId")) {
    throw withMessage(new StoreError("client_update_required", "版本已回退，请刷新页面后重试"), "error.the_version_was_rolled_back_refresh_the_page_and_try_again");
  }
}

declare module "fastify" {
  interface FastifyInstance {
    store: Store;
    runner: GenerationRunner;
  }
  interface FastifyRequest {
    authIdentity: AuthIdentity | null;
  }
}
