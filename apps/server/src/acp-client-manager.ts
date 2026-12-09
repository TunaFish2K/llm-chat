import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withMessage } from "@llm-chat/i18n";
import type {
  AcpAuthMethodDto,
  AcpConfigOptionChoiceDto,
  AcpConfigOptionDto,
  AcpDetectedCapabilities,
  AcpSystemPromptDeliveryMode
} from "@llm-chat/contracts";
import type { AcpProfileRecord } from "./generation-types";
import type { AcpMcpServerEntry } from "./acp-mcp-bridge";

const ACP_PROTOCOL_VERSION = 1;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_STDERR_CHARS = 16 * 1024;

const ALLOWED_BASELINE_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TERM",
  "COLORTERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TZ",
  "EDITOR",
  "VISUAL",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "SSH_TTY",
  "SSH_AUTH_SOCK",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GNOME_KEYRING_CONTROL"
]);

export function buildAcpSpawnEnv(
  profileEnv: Record<string, string> = {},
  extraEnv?: Record<string, string>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (ALLOWED_BASELINE_ENV_KEYS.has(key) || key.startsWith("LC_") || key.startsWith("XDG_")) {
      result[key] = value;
    }
  }
  for (const [key, value] of Object.entries(profileEnv)) {
    result[key] = value;
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      result[key] = value;
    }
  }
  // Ensure user-local CLI installs (e.g. ~/.local/bin/agy) are discoverable even
  // when the supervisor (served/systemd) uses a minimal system PATH.
  if (result.HOME) {
    const localBin = join(result.HOME, ".local", "bin");
    const parts = (result.PATH ?? "").split(":").filter(Boolean);
    if (!parts.includes(localBin)) {
      result.PATH = [...parts, localBin].join(":");
    }
  }
  return result;
}

export function isSshSessionEnv(env: Record<string, string | undefined>): boolean {
  return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
}

export class AcpClientError extends Error {
  readonly code: string;
  readonly rpcCode: number | null;
  readonly isAuthRequired: boolean;
  readonly stderr: string;

  constructor(
    code: string,
    message: string,
    options: { rpcCode?: number | null; isAuthRequired?: boolean; stderr?: string } = {}
  ) {
    super(message);
    this.name = "AcpClientError";
    this.code = code;
    this.rpcCode = options.rpcCode ?? null;
    this.isAuthRequired = Boolean(options.isAuthRequired);
    this.stderr = options.stderr ?? "";
  }
}

export interface AcpInboundRequest {
  id: string | number;
  method: string;
  params: Record<string, unknown>;
}

export interface AcpInboundNotification {
  method: string;
  params: Record<string, unknown>;
}

export interface AcpSessionUpdateParams {
  sessionId: string;
  update: Record<string, unknown>;
}

export interface AcpPermissionRequestParams {
  sessionId: string;
  toolCall?: Record<string, unknown>;
  options?: Array<{
    optionId: string;
    name?: string;
    kind?: string;
  }>;
}

export type AcpPermissionOutcome =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

export interface AcpSessionNewParams {
  cwd: string;
  mcpServers: AcpMcpServerEntry[];
  additionalDirectories?: string[];
  systemPrompt?: {
    mode: "append";
    content: Array<{ type: "text"; text: string }>;
  };
  _meta?: Record<string, unknown>;
}

export interface AcpSessionResumeParams {
  sessionId: string;
  cwd: string;
  mcpServers: AcpMcpServerEntry[];
  additionalDirectories?: string[];
  systemPrompt?: {
    mode: "append";
    content: Array<{ type: "text"; text: string }>;
  };
  _meta?: Record<string, unknown>;
}

export interface AcpSessionResult {
  sessionId: string;
  configOptions: AcpConfigOptionDto[];
  raw: Record<string, unknown>;
}

export interface AcpPromptResult {
  stopReason: string;
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    thoughtTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    totalTokens?: number;
  } | null;
  raw: Record<string, unknown>;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
  abortCleanup: (() => void) | null;
}

export class AcpRpcProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private stdoutBuffer = "";
  private stderrTail = "";
  private closed = false;
  private requestHandler: ((req: AcpInboundRequest) => Promise<unknown> | unknown) | null = null;
  private notificationHandler: ((note: AcpInboundNotification) => void) | null = null;
  private readonly closeListeners = new Set<(error: Error | null) => void>();

  constructor(
    command: string,
    args: string[],
    options: { cwd: string; env: Record<string, string> }
  ) {
    this.child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      this.stdoutBuffer += chunk.toString("utf8");
      let newlineIndex = this.stdoutBuffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
        if (line) this.handleLine(line);
        newlineIndex = this.stdoutBuffer.indexOf("\n");
      }
    });

    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString("utf8")}`.slice(-MAX_STDERR_CHARS);
    });

    this.child.on("error", (error) => {
      this.terminatePending(new AcpClientError(
        "acp_process_failed",
        `ACP 进程启动失败：${error.message}`,
        { stderr: this.stderrTail }
      ));
    });

    this.child.on("close", (code, signal) => {
      const wasClosed = this.closed;
      this.closed = true;
      const err = wasClosed
        ? null
        : new AcpClientError(
          "acp_process_exited",
          this.stderrTail.trim()
            ? `ACP 进程意外退出 (code=${code ?? "null"}, signal=${signal ?? "null"}): ${this.stderrTail.trim().slice(-400)}`
            : `ACP 进程意外退出 (code=${code ?? "null"}, signal=${signal ?? "null"})`,
          { stderr: this.stderrTail }
        );
      this.terminatePending(err ?? new AcpClientError("acp_closed", "ACP 连接已关闭"));
      for (const listener of this.closeListeners) listener(err);
      this.closeListeners.clear();
    });
  }

  get alive(): boolean {
    return !this.closed && this.child.exitCode === null;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  onRequest(handler: ((req: AcpInboundRequest) => Promise<unknown> | unknown) | null): void {
    this.requestHandler = handler;
  }

  onNotification(handler: ((note: AcpInboundNotification) => void) | null): void {
    this.notificationHandler = handler;
  }

  onClose(listener: (error: Error | null) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async request<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options: { timeoutMs?: number | null; signal?: AbortSignal } = {}
  ): Promise<T> {
    if (!this.alive) {
      throw new AcpClientError("acp_closed", "ACP 进程未运行", { stderr: this.stderrTail });
    }
    const id = this.nextId++;
    const timeoutMs = options.timeoutMs === undefined ? DEFAULT_REQUEST_TIMEOUT_MS : options.timeoutMs;
    return new Promise<T>((resolveReq, rejectReq) => {
      const timer = timeoutMs !== null && timeoutMs > 0
        ? setTimeout(() => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          entry.abortCleanup?.();
          rejectReq(new AcpClientError(
            "acp_timeout",
            `ACP 请求超时 (${method})`,
            { stderr: this.stderrTail }
          ));
        }, timeoutMs)
        : null;

      let abortCleanup: (() => void) | null = null;
      if (options.signal) {
        const onAbort = () => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          if (entry.timer) clearTimeout(entry.timer);
          rejectReq(new AcpClientError("acp_cancelled", `ACP 请求已取消 (${method})`));
        };
        if (options.signal.aborted) {
          if (timer) clearTimeout(timer);
          rejectReq(new AcpClientError("acp_cancelled", `ACP 请求已取消 (${method})`));
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
        abortCleanup = () => options.signal?.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, {
        method,
        resolve: resolveReq as (value: unknown) => void,
        reject: rejectReq,
        timer,
        abortCleanup
      });

      this.writeMessage({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {})
      });
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (!this.alive) return;
    this.writeMessage({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {})
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.terminatePending(new AcpClientError("acp_closed", "ACP 连接已关闭"));
    try {
      this.child.stdin.end();
    } catch {
      // Ignore stdin close errors.
    }
    try {
      this.child.kill("SIGTERM");
    } catch {
      // Ignore kill errors.
    }
    const forceTimer = setTimeout(() => {
      if (this.child.exitCode === null) {
        try {
          this.child.kill("SIGKILL");
        } catch {
          // Ignore SIGKILL errors.
        }
      }
    }, 1500);
    forceTimer.unref?.();
  }

  private writeMessage(payload: Record<string, unknown>): void {
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Process close handler will reject pending requests.
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    // Response to an outgoing request
    if (hasId && !hasMethod && (Object.prototype.hasOwnProperty.call(msg, "result") || Object.prototype.hasOwnProperty.call(msg, "error"))) {
      const numId = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const pending = this.pending.get(numId);
      if (!pending) return;
      this.pending.delete(numId);
      if (pending.timer) clearTimeout(pending.timer);
      pending.abortCleanup?.();
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { code?: unknown; message?: unknown; data?: unknown };
        const rpcCode = typeof errObj.code === "number" ? errObj.code : null;
        const rawMessage = typeof errObj.message === "string" ? errObj.message : "ACP JSON-RPC error";
        const isAuthRequired = rpcCode === -32000;
        const wrapped = isAuthRequired
          ? withMessage(
            new AcpClientError("acp_auth_required", rawMessage, { rpcCode, isAuthRequired: true, stderr: this.stderrTail }),
            "error.acp_auth_required"
          )
          : new AcpClientError("acp_rpc_error", `${pending.method}: ${rawMessage}`, { rpcCode, stderr: this.stderrTail });
        pending.reject(wrapped);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Inbound request from agent (e.g. session/request_permission)
    if (hasId && hasMethod) {
      const id = msg.id as string | number;
      const method = msg.method as string;
      const params = isRecord(msg.params) ? msg.params : {};
      void this.dispatchInboundRequest({ id, method, params });
      return;
    }

    // Inbound notification from agent (e.g. session/update)
    if (hasMethod) {
      const method = msg.method as string;
      const params = isRecord(msg.params) ? msg.params : {};
      this.notificationHandler?.({ method, params });
    }
  }

  private async dispatchInboundRequest(req: AcpInboundRequest): Promise<void> {
    if (!this.requestHandler) {
      this.writeMessage({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Client does not support method: ${req.method}` }
      });
      return;
    }
    try {
      const result = await this.requestHandler(req);
      this.writeMessage({ jsonrpc: "2.0", id: req.id, result: result ?? {} });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.writeMessage({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32000, message }
      });
    }
  }

  private terminatePending(error: Error): void {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.abortCleanup?.();
      entry.reject(error);
    }
    this.pending.clear();
  }
}

export interface AcpManagedSessionClient {
  readonly capabilities: AcpDetectedCapabilities;
  readonly rpc: AcpRpcProcess;
  newSession: (params: AcpSessionNewParams) => Promise<AcpSessionResult>;
  resumeSession: (params: AcpSessionResumeParams) => Promise<AcpSessionResult>;
  setConfigOption: (sessionId: string, configId: string, value: string) => Promise<AcpConfigOptionDto[] | null>;
  setMode: (sessionId: string, modeId: string) => Promise<void>;
  forkSession: (sessionId: string, cwd: string) => Promise<string | null>;
  closeSession: (sessionId: string) => Promise<void>;
  prompt: (
    sessionId: string,
    promptBlocks: Array<Record<string, unknown>>,
    handlers: {
      onUpdate: (update: Record<string, unknown>) => void;
      onPermissionRequest: (req: AcpPermissionRequestParams) => Promise<AcpPermissionOutcome>;
      signal: AbortSignal;
    }
  ) => Promise<AcpPromptResult>;
}

interface PooledConnection {
  conversationId: string;
  profileId: string;
  profileFingerprint: string;
  cwd: string;
  rpc: AcpRpcProcess;
  capabilities: AcpDetectedCapabilities;
  lastSessionId: string | null;
  activePrompts: number;
  idleTimer: NodeJS.Timeout | null;
}

export interface AcpProbeResult {
  capabilities: AcpDetectedCapabilities;
  authRequiredError: string | null;
}

export class AcpClientManager {
  private readonly pool = new Map<string, PooledConnection>();
  private closed = false;

  constructor(private readonly options: { idleTimeoutMs?: number } = {}) {}

  async probeProfile(
    profile: AcpProfileRecord,
    options: { discoverConfigOptions?: boolean } = {}
  ): Promise<AcpProbeResult> {
    const tempDir = await mkdtemp(join(tmpdir(), "llm-chat-acp-probe-"));
    const spawnEnv = buildAcpSpawnEnv(profile.env);
    const rpc = new AcpRpcProcess(profile.command, profile.args, { cwd: tempDir, env: spawnEnv });
    try {
      const initResult = await rpc.request<Record<string, unknown>>("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { auth: { terminal: true } },
        clientInfo: { name: "llm-chat", version: "0.1.0" }
      }, { timeoutMs: DEFAULT_INIT_TIMEOUT_MS });
      const capabilities = parseInitializeCapabilities(initResult, spawnEnv);

      let authRequiredError: string | null = null;
      if (options.discoverConfigOptions) {
        try {
          const sessionRaw = await rpc.request<Record<string, unknown>>("session/new", {
            cwd: tempDir,
            mcpServers: []
          }, { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS });
          const sessionId = typeof sessionRaw.sessionId === "string" ? sessionRaw.sessionId : null;
          const configOptions = parseConfigOptions(sessionRaw);
          if (configOptions.length > 0) {
            capabilities.configOptions = configOptions;
          }
          if (sessionId) {
            await rpc.request("session/close", { sessionId }, { timeoutMs: 5_000 }).catch(() => {});
          }
        } catch (error) {
          if (error instanceof AcpClientError && error.isAuthRequired) {
            authRequiredError = error.message;
          } else {
            throw error;
          }
        }
      }

      return { capabilities, authRequiredError };
    } finally {
      rpc.close();
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async acquireForConversation(options: {
    conversationId: string;
    profile: AcpProfileRecord;
    cwd: string;
  }): Promise<AcpManagedSessionClient> {
    if (this.closed) {
      throw new AcpClientError("acp_closed", "ACP 客户端管理器正在关闭");
    }

    const fingerprint = profileFingerprint(options.profile);
    const existing = this.pool.get(options.conversationId);
    if (
      existing
      && existing.rpc.alive
      && existing.profileId === options.profile.id
      && existing.profileFingerprint === fingerprint
      && existing.cwd === options.cwd
    ) {
      this.clearIdleTimer(existing);
      return this.wrapConnection(existing);
    }

    if (existing) {
      await this.closeConversation(options.conversationId);
    }

    const spawnEnv = buildAcpSpawnEnv(options.profile.env);
    const rpc = new AcpRpcProcess(options.profile.command, options.profile.args, {
      cwd: options.cwd,
      env: spawnEnv
    });
    try {
      const initResult = await rpc.request<Record<string, unknown>>("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { auth: { terminal: true } },
        clientInfo: { name: "llm-chat", version: "0.1.0" }
      }, { timeoutMs: DEFAULT_INIT_TIMEOUT_MS });
      const capabilities = parseInitializeCapabilities(initResult, spawnEnv);
      const pooled: PooledConnection = {
        conversationId: options.conversationId,
        profileId: options.profile.id,
        profileFingerprint: fingerprint,
        cwd: options.cwd,
        rpc,
        capabilities,
        lastSessionId: null,
        activePrompts: 0,
        idleTimer: null
      };
      rpc.onClose(() => {
        if (this.pool.get(options.conversationId) === pooled) {
          this.clearIdleTimer(pooled);
          this.pool.delete(options.conversationId);
        }
      });
      this.pool.set(options.conversationId, pooled);
      return this.wrapConnection(pooled);
    } catch (error) {
      rpc.close();
      throw error;
    }
  }

  async closeConversation(conversationId: string, explicitSessionId?: string | null): Promise<void> {
    const pooled = this.pool.get(conversationId);
    if (!pooled) return;
    this.clearIdleTimer(pooled);
    this.pool.delete(conversationId);
    const sessionId = explicitSessionId ?? pooled.lastSessionId;
    if (sessionId && pooled.rpc.alive) {
      await pooled.rpc.request("session/close", { sessionId }, { timeoutMs: 3_000 }).catch(() => {});
    }
    pooled.rpc.close();
  }

  async closeProfile(profileId: string): Promise<void> {
    const matching = [...this.pool.values()].filter((item) => item.profileId === profileId);
    await Promise.allSettled(matching.map((item) => this.closeConversation(item.conversationId)));
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    const ids = [...this.pool.keys()];
    await Promise.allSettled(ids.map((id) => this.closeConversation(id)));
  }

  private wrapConnection(pooled: PooledConnection): AcpManagedSessionClient {
    const scheduleIdle = () => {
      if (pooled.activePrompts > 0 || !pooled.rpc.alive) return;
      this.clearIdleTimer(pooled);
      const timeoutMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
      pooled.idleTimer = setTimeout(() => {
        if (pooled.activePrompts === 0) {
          void this.closeConversation(pooled.conversationId);
        }
      }, timeoutMs);
      pooled.idleTimer.unref?.();
    };

    return {
      capabilities: pooled.capabilities,
      rpc: pooled.rpc,
      newSession: async (params) => {
        this.clearIdleTimer(pooled);
        const payload: Record<string, unknown> = {
          cwd: params.cwd,
          mcpServers: params.mcpServers,
          ...(params.additionalDirectories?.length ? { additionalDirectories: params.additionalDirectories } : {}),
          ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
          ...(params._meta ? { _meta: params._meta } : {})
        };
        const raw = await pooled.rpc.request<Record<string, unknown>>("session/new", payload, {
          timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS
        });
        const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : "";
        if (!sessionId) {
          throw new AcpClientError("acp_invalid_session", "ACP session/new 未返回有效的 sessionId");
        }
        pooled.lastSessionId = sessionId;
        scheduleIdle();
        return { sessionId, configOptions: parseConfigOptions(raw), raw };
      },
      resumeSession: async (params) => {
        this.clearIdleTimer(pooled);
        const payload: Record<string, unknown> = {
          sessionId: params.sessionId,
          cwd: params.cwd,
          mcpServers: params.mcpServers,
          ...(params.additionalDirectories?.length ? { additionalDirectories: params.additionalDirectories } : {}),
          ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
          ...(params._meta ? { _meta: params._meta } : {})
        };
        const raw = await pooled.rpc.request<Record<string, unknown>>("session/resume", payload, {
          timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS
        });
        const sessionId = typeof raw.sessionId === "string" && raw.sessionId ? raw.sessionId : params.sessionId;
        pooled.lastSessionId = sessionId;
        scheduleIdle();
        return { sessionId, configOptions: parseConfigOptions(raw), raw };
      },
      setConfigOption: async (sessionId, configId, value) => {
        const raw = await pooled.rpc.request<Record<string, unknown>>("session/set_config_option", {
          sessionId,
          configId,
          value
        }, { timeoutMs: 15_000 });
        const parsed = parseConfigOptions(raw);
        return parsed.length ? parsed : null;
      },
      setMode: async (sessionId, modeId) => {
        await pooled.rpc.request("session/set_mode", { sessionId, modeId }, { timeoutMs: 15_000 });
      },
      forkSession: async (sessionId, cwd) => {
        if (!pooled.capabilities.forkSession) return null;
        try {
          const raw = await pooled.rpc.request<Record<string, unknown>>("session/fork", {
            sessionId,
            cwd
          }, { timeoutMs: 30_000 });
          return typeof raw.sessionId === "string" && raw.sessionId ? raw.sessionId : null;
        } catch {
          return null;
        }
      },
      closeSession: async (sessionId) => {
        if (pooled.lastSessionId === sessionId) pooled.lastSessionId = null;
        await pooled.rpc.request("session/close", { sessionId }, { timeoutMs: 5_000 }).catch(() => {});
      },
      prompt: async (sessionId, promptBlocks, handlers) => {
        pooled.activePrompts += 1;
        this.clearIdleTimer(pooled);
        pooled.lastSessionId = sessionId;

        const onAbort = () => {
          pooled.rpc.notify("session/cancel", { sessionId });
        };
        if (handlers.signal.aborted) {
          pooled.activePrompts -= 1;
          scheduleIdle();
          throw new AcpClientError("acp_cancelled", "ACP 对话已取消");
        }
        handlers.signal.addEventListener("abort", onAbort, { once: true });

        pooled.rpc.onNotification((note) => {
          if (note.method !== "session/update") return;
          if (typeof note.params.sessionId === "string" && note.params.sessionId !== sessionId) return;
          if (isRecord(note.params.update)) {
            handlers.onUpdate(note.params.update);
          }
        });

        pooled.rpc.onRequest(async (req) => {
          if (req.method === "session/request_permission") {
            const outcome = await handlers.onPermissionRequest(req.params as unknown as AcpPermissionRequestParams);
            return { outcome };
          }
          throw new Error(`Unsupported ACP client request: ${req.method}`);
        });

        try {
          const raw = await pooled.rpc.request<Record<string, unknown>>("session/prompt", {
            sessionId,
            prompt: promptBlocks
          }, {
            timeoutMs: null
          });
          const stopReason = typeof raw.stopReason === "string" ? raw.stopReason : "end_turn";
          const usage = parsePromptUsage(raw.usage);
          return { stopReason, usage, raw };
        } finally {
          handlers.signal.removeEventListener("abort", onAbort);
          pooled.rpc.onNotification(null);
          pooled.rpc.onRequest(null);
          pooled.activePrompts = Math.max(0, pooled.activePrompts - 1);
          scheduleIdle();
        }
      }
    };
  }

  private clearIdleTimer(pooled: PooledConnection): void {
    if (pooled.idleTimer) {
      clearTimeout(pooled.idleTimer);
      pooled.idleTimer = null;
    }
  }
}

export function parseInitializeCapabilities(
  raw: Record<string, unknown>,
  spawnEnv: Record<string, string | undefined>
): AcpDetectedCapabilities {
  const agentInfo = isRecord(raw.agentInfo) ? raw.agentInfo : {};
  const agentCaps = isRecord(raw.agentCapabilities) ? raw.agentCapabilities : {};
  const mcpCaps = isRecord(agentCaps.mcpCapabilities) ? agentCaps.mcpCapabilities : {};
  const sessionCaps = isRecord(agentCaps.sessionCapabilities) ? agentCaps.sessionCapabilities : {};
  const promptCaps = isRecord(agentCaps.promptCapabilities) ? agentCaps.promptCapabilities : {};
  const meta = isRecord(agentCaps._meta) ? agentCaps._meta : {};
  const antigravityMeta = isRecord(meta.antigravity) ? meta.antigravity : {};
  const antigravitySystemPrompt = isRecord(antigravityMeta.systemPrompt) ? antigravityMeta.systemPrompt : {};

  let systemPromptMode: AcpSystemPromptDeliveryMode = "first-turn-fallback";
  const stdSystemPrompt = sessionCaps.systemPrompt;
  if (stdSystemPrompt) {
    const modes = isRecord(stdSystemPrompt) && Array.isArray(stdSystemPrompt.modes)
      ? stdSystemPrompt.modes.filter((item): item is string => typeof item === "string")
      : null;
    if (!modes || modes.includes("append")) {
      systemPromptMode = "standard-append";
    }
  } else if (antigravitySystemPrompt.append === true) {
    systemPromptMode = "antigravity-meta-append";
  }

  const authMethods: AcpAuthMethodDto[] = Array.isArray(raw.authMethods)
    ? raw.authMethods
      .filter(isRecord)
      .map((entry): AcpAuthMethodDto | null => {
        const id = typeof entry.id === "string" ? entry.id : "";
        const name = typeof entry.name === "string" ? entry.name : id;
        if (!id) return null;
        const type = entry.type === "terminal" ? "terminal" : entry.type === "agent" ? "agent" : undefined;
        const args = Array.isArray(entry.args)
          ? entry.args.filter((item): item is string => typeof item === "string")
          : undefined;
        const env = isRecord(entry.env)
          ? Object.fromEntries(Object.entries(entry.env).filter(([, v]) => typeof v === "string") as Array<[string, string]>)
          : undefined;
        return {
          id,
          name,
          ...(typeof entry.description === "string" ? { description: entry.description } : {}),
          ...(type ? { type } : {}),
          ...(args && args.length ? { args } : {}),
          ...(env && Object.keys(env).length ? { env } : {})
        };
      })
      .filter((item): item is AcpAuthMethodDto => item !== null)
    : [];

  return {
    protocolVersion: typeof raw.protocolVersion === "number" ? raw.protocolVersion : ACP_PROTOCOL_VERSION,
    agentName: typeof agentInfo.name === "string" ? agentInfo.name : null,
    agentVersion: typeof agentInfo.version === "string" ? agentInfo.version : null,
    sshSession: isSshSessionEnv(spawnEnv),
    mcpHttp: Boolean(mcpCaps.http),
    mcpSse: Boolean(mcpCaps.sse),
    systemPromptMode,
    additionalDirectories: Boolean(sessionCaps.additionalDirectories),
    loadSession: Boolean(agentCaps.loadSession),
    resumeSession: Boolean(sessionCaps.resume),
    forkSession: Boolean(sessionCaps.fork),
    imageInput: Boolean(promptCaps.image),
    authMethods,
    probedAt: Date.now()
  };
}

export function parseConfigOptions(raw: Record<string, unknown>): AcpConfigOptionDto[] {
  const result: AcpConfigOptionDto[] = [];
  if (Array.isArray(raw.configOptions)) {
    for (const item of raw.configOptions) {
      if (!isRecord(item)) continue;
      const id = typeof item.id === "string" ? item.id : "";
      const name = typeof item.name === "string" ? item.name : id;
      if (!id) continue;
      const choices = flattenChoices(item.options);
      result.push({
        id,
        name,
        ...(typeof item.category === "string" ? { category: item.category } : {}),
        ...(typeof item.currentValue === "string" ? { currentValue: item.currentValue } : {}),
        options: choices
      });
    }
  }
  if (result.length > 0) return result;

  // Fallback for agents that report legacy `models` / `modes` instead of `configOptions`.
  if (isRecord(raw.models) && Array.isArray(raw.models.availableModels)) {
    const choices: AcpConfigOptionChoiceDto[] = raw.models.availableModels
      .filter(isRecord)
      .map((model): AcpConfigOptionChoiceDto | null => {
        const value = typeof model.modelId === "string" ? model.modelId : typeof model.id === "string" ? model.id : "";
        if (!value) return null;
        return {
          value,
          name: typeof model.name === "string" ? model.name : value,
          ...(typeof model.description === "string" ? { description: model.description } : {})
        };
      })
      .filter((item): item is AcpConfigOptionChoiceDto => item !== null);
    if (choices.length) {
      result.push({
        id: "model",
        category: "model",
        name: "Model",
        ...(typeof raw.models.currentModelId === "string" ? { currentValue: raw.models.currentModelId } : {}),
        options: choices
      });
    }
  }

  if (isRecord(raw.modes) && Array.isArray(raw.modes.availableModes)) {
    const choices: AcpConfigOptionChoiceDto[] = raw.modes.availableModes
      .filter(isRecord)
      .map((mode): AcpConfigOptionChoiceDto | null => {
        const value = typeof mode.id === "string" ? mode.id : "";
        if (!value) return null;
        return {
          value,
          name: typeof mode.name === "string" ? mode.name : value,
          ...(typeof mode.description === "string" ? { description: mode.description } : {})
        };
      })
      .filter((item): item is AcpConfigOptionChoiceDto => item !== null);
    if (choices.length) {
      result.push({
        id: "mode",
        category: "mode",
        name: "Mode",
        ...(typeof raw.modes.currentModeId === "string" ? { currentValue: raw.modes.currentModeId } : {}),
        options: choices
      });
    }
  }

  return result;
}

function flattenChoices(rawOptions: unknown): AcpConfigOptionChoiceDto[] {
  if (!Array.isArray(rawOptions)) return [];
  const choices: AcpConfigOptionChoiceDto[] = [];
  for (const entry of rawOptions) {
    if (!isRecord(entry)) continue;
    if (Array.isArray(entry.options)) {
      choices.push(...flattenChoices(entry.options));
      continue;
    }
    const value = typeof entry.value === "string" ? entry.value : "";
    if (!value) continue;
    choices.push({
      value,
      name: typeof entry.name === "string" ? entry.name : value,
      ...(typeof entry.description === "string" ? { description: entry.description } : {})
    });
  }
  return choices;
}

function parsePromptUsage(raw: unknown): AcpPromptResult["usage"] {
  if (!isRecord(raw)) return null;
  const result: NonNullable<AcpPromptResult["usage"]> = {};
  if (typeof raw.inputTokens === "number") result.inputTokens = raw.inputTokens;
  if (typeof raw.outputTokens === "number") result.outputTokens = raw.outputTokens;
  if (typeof raw.thoughtTokens === "number") result.thoughtTokens = raw.thoughtTokens;
  if (typeof raw.cachedReadTokens === "number") result.cachedReadTokens = raw.cachedReadTokens;
  if (typeof raw.cachedWriteTokens === "number") result.cachedWriteTokens = raw.cachedWriteTokens;
  if (typeof raw.totalTokens === "number") result.totalTokens = raw.totalTokens;
  return Object.keys(result).length ? result : null;
}

function profileFingerprint(profile: AcpProfileRecord): string {
  return JSON.stringify([profile.command, profile.args, profile.env]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
