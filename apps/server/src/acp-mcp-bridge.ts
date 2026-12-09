import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ACP_PLATFORM_MCP_SERVER_NAME } from "./acp-boundary";
import { validateToolInput } from "./tool-validation";
import type { ServerTool } from "./tools";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_MCP_PROTOCOL_VERSION = "2025-11-25";

export type AcpMcpServerEntry =
  | {
    type: "http";
    name: string;
    url: string;
    headers: Array<{ name: string; value: string }>;
  }
  | {
    name: string;
    command: string;
    args: string[];
    env: Array<{ name: string; value: string }>;
  };

export interface AcpMcpToolCallRequest {
  tool: ServerTool;
  args: Record<string, unknown>;
  signal: AbortSignal;
}

export interface AcpMcpScopeOptions {
  tools: ServerTool[];
  onToolCall: (request: AcpMcpToolCallRequest) => Promise<string>;
}

export interface AcpMcpScopeHandle {
  token: string;
  url: string;
  secret: string;
  httpServerConfig: Extract<AcpMcpServerEntry, { type: "http" }>;
  stdioServerConfig: Extract<AcpMcpServerEntry, { command: string }>;
  unregister: () => void;
}

interface ActiveScope {
  secret: string;
  tools: Map<string, ServerTool>;
  onToolCall: (request: AcpMcpToolCallRequest) => Promise<string>;
  activeControllers: Set<AbortController>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export class AcpMcpBridge {
  private server: Server | null = null;
  private startPromise: Promise<number> | null = null;
  private port: number | null = null;
  private closed = false;
  private readonly scopes = new Map<string, ActiveScope>();

  async ensureStarted(): Promise<number> {
    if (this.closed) throw new Error("ACP MCP bridge is closed");
    if (this.port !== null) return this.port;
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise<number>((resolvePort, rejectPort) => {
      const server = createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      this.server = server;
      server.once("error", (error) => {
        this.startPromise = null;
        this.server = null;
        rejectPort(error);
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          rejectPort(new Error("Failed to resolve ACP MCP bridge loopback address"));
          return;
        }
        this.port = address.port;
        resolvePort(address.port);
      });
    });
    return this.startPromise;
  }

  async registerScope(options: AcpMcpScopeOptions): Promise<AcpMcpScopeHandle> {
    const port = await this.ensureStarted();
    const token = randomBytes(24).toString("hex");
    const secret = randomBytes(32).toString("hex");
    const scope: ActiveScope = {
      secret,
      tools: new Map(options.tools.map((tool) => [tool.definition.name, tool])),
      onToolCall: options.onToolCall,
      activeControllers: new Set()
    };
    this.scopes.set(token, scope);

    const url = `http://127.0.0.1:${port}/mcp/${token}`;
    const httpServerConfig: Extract<AcpMcpServerEntry, { type: "http" }> = {
      type: "http",
      name: ACP_PLATFORM_MCP_SERVER_NAME,
      url,
      headers: [{ name: "Authorization", value: `Bearer ${secret}` }]
    };

    const currentFile = fileURLToPath(import.meta.url);
    const currentDir = dirname(currentFile);
    const development = currentFile.endsWith(".ts");
    const shimPath = resolve(currentDir, development ? "acp-mcp-stdio-shim.ts" : "acp-mcp-stdio-shim.js");
    const stdioServerConfig: Extract<AcpMcpServerEntry, { command: string }> = {
      name: ACP_PLATFORM_MCP_SERVER_NAME,
      command: process.execPath,
      args: development ? ["--import", "tsx", shimPath] : [shimPath],
      env: [
        { name: "LLM_CHAT_MCP_URL", value: url },
        { name: "LLM_CHAT_MCP_TOKEN", value: secret }
      ]
    };

    return {
      token,
      url,
      secret,
      httpServerConfig,
      stdioServerConfig,
      unregister: () => {
        const existing = this.scopes.get(token);
        if (!existing) return;
        this.scopes.delete(token);
        for (const controller of existing.activeControllers) controller.abort();
        existing.activeControllers.clear();
      }
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const scope of this.scopes.values()) {
      for (const controller of scope.activeControllers) controller.abort();
      scope.activeControllers.clear();
    }
    this.scopes.clear();
    const server = this.server;
    this.server = null;
    this.port = null;
    this.startPromise = null;
    if (!server) return;
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = (req.url ?? "").split("?")[0] ?? "";
    const match = pathname.match(/^\/mcp\/([a-f0-9]+)$/);
    if (!match) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    const token = match[1]!;
    const scope = this.scopes.get(token);
    if (!scope) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unknown MCP scope" }));
      return;
    }

    if (!verifyBearer(req.headers.authorization, scope.secret)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json", allow: "POST, DELETE" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBody(req, MAX_BODY_BYTES);
    } catch (error) {
      const code = error instanceof Error && error.message === "BODY_TOO_LARGE" ? 413 : 400;
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: code === 413 ? "Payload too large" : "Invalid body" }));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify(jsonRpcError(null, -32700, "Parse error")));
      return;
    }

    const controller = new AbortController();
    scope.activeControllers.add(controller);
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once("close", onClose);

    try {
      if (Array.isArray(parsed)) {
        const responses = [];
        for (const item of parsed) {
          const reply = await this.dispatchRpc(scope, token, item as JsonRpcRequest, controller.signal);
          if (reply !== null) responses.push(reply);
        }
        if (!responses.length) {
          res.writeHead(202, { "mcp-session-id": token });
          res.end();
        } else {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": token });
          res.end(JSON.stringify(responses));
        }
        return;
      }

      const reply = await this.dispatchRpc(scope, token, parsed as JsonRpcRequest, controller.signal);
      if (reply === null) {
        res.writeHead(202, { "mcp-session-id": token });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": token });
      res.end(JSON.stringify(reply));
    } finally {
      res.off("close", onClose);
      scope.activeControllers.delete(controller);
    }
  }

  private async dispatchRpc(
    scope: ActiveScope,
    token: string,
    msg: JsonRpcRequest,
    signal: AbortSignal
  ): Promise<Record<string, unknown> | null> {
    if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
      if (msg && typeof msg === "object" && "id" in msg) {
        return jsonRpcError(msg.id ?? null, -32600, "Invalid Request");
      }
      return null;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const id = hasId ? (msg.id ?? null) : null;
    const method = msg.method;
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};

    // Notifications require no JSON-RPC response payload.
    if (!hasId || method.startsWith("notifications/")) {
      return null;
    }

    if (method === "server/discover") {
      // Allow MCP clients like Antigravity CLI to fall back cleanly to standard MCP initialize.
      return jsonRpcError(id, -32601, "Method not found");
    }

    if (method === "initialize") {
      const requestedVersion = typeof params.protocolVersion === "string" && params.protocolVersion.trim()
        ? params.protocolVersion
        : DEFAULT_MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: ACP_PLATFORM_MCP_SERVER_NAME,
            version: "0.1.0"
          },
          sessionId: token
        }
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      const tools = [...scope.tools.values()].map((tool) => ({
        name: tool.definition.name,
        title: tool.label,
        description: tool.definition.description,
        inputSchema: tool.definition.inputSchema,
        annotations: {
          title: tool.label
        }
      }));
      return {
        jsonrpc: "2.0",
        id,
        result: { tools }
      };
    }

    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      const rawArgs = params.arguments;
      const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
      const tool = scope.tools.get(name);
      if (!tool) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Unknown platform tool: ${name}` }]
          }
        };
      }
      try {
        validateToolInput(tool.definition.name, tool.definition.inputSchema, args);
        const output = await scope.onToolCall({ tool, args, signal });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: output }]
          }
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: message }]
          }
        };
      }
    }

    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }
}

function jsonRpcError(id: string | number | null, code: number, message: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message }
  };
}

function verifyBearer(header: string | undefined, secret: string): boolean {
  if (!header || !header.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(secret, "utf8");
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        rejectBody(new Error("BODY_TOO_LARGE"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectBody);
  });
}
