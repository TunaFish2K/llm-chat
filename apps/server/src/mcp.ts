import { createHash } from "node:crypto";
import { Client, SSEClientTransport, StreamableHTTPClientTransport, type Transport } from "@modelcontextprotocol/client";
import { describeNetworkError } from "@llm-chat/providers";
import type { Store } from "./database";
import type { ServerTool } from "./tools";

interface Session {
  client: McpClient;
  transport: Transport;
  transportKind: "http" | "sse";
  fingerprint: string;
}

type McpClient = Pick<Client, "connect" | "close" | "listTools" | "callTool" | "getServerVersion">;

export interface McpManagerDependencies {
  createClient: () => McpClient;
  createHttpTransport: (url: URL, requestInit: RequestInit) => Transport;
  createSseTransport: (url: URL, requestInit: RequestInit) => Transport;
}

const defaultDependencies: McpManagerDependencies = {
  createClient: () => new Client({ name: "llm-chat", version: "0.1.0" }),
  createHttpTransport: (url, requestInit) => new StreamableHTTPClientTransport(url, { requestInit }),
  createSseTransport: (url, requestInit) => new SSEClientTransport(url, { requestInit })
};

const managers = new WeakMap<Store, McpManager>();

export function mcpManager(store: Store): McpManager {
  let manager = managers.get(store);
  if (!manager) {
    manager = new McpManager(store);
    managers.set(store, manager);
  }
  return manager;
}

export async function closeMcpManager(store: Store): Promise<void> {
  await managers.get(store)?.close();
  managers.delete(store);
}

export class McpManager {
  private readonly sessions = new Map<string, Session>();
  private readonly dependencies: McpManagerDependencies;

  constructor(private readonly store: Store, dependencies: Partial<McpManagerDependencies> = {}) {
    this.dependencies = { ...defaultDependencies, ...dependencies };
  }

  async tools(): Promise<ServerTool[]> {
    const result: ServerTool[] = [];
    const usedNames = new Set<string>();
    for (const server of this.store.listMcpServers().filter((item) => item.enabled)) {
      try {
        const session = await this.session(server.id);
        const listed = await session.client.listTools(undefined, { timeout: 60_000 });
        this.store.setMcpServerError(server.id, null);
        const prefix = `mcp__${serverToolPrefix(server)}__`;
        const maxRemoteLen = Math.max(8, Math.min(48, 64 - prefix.length));
        for (const remote of listed.tools) {
          const name = deduplicateToolName(`${prefix}${normalizeName(remote.name, maxRemoteLen)}`, usedNames);
          result.push({
            definition: {
              name,
              description: remote.description ?? remote.title ?? `MCP tool ${remote.name} from ${server.name}`,
              inputSchema: remote.inputSchema as Record<string, unknown>
            },
            label: `${server.name} / ${remote.title ?? remote.name}`,
            category: "mcp",
            available: true,
            sourceKind: "mcp",
            sourceId: server.id,
            sourceName: server.name,
            requiresApproval: () => remote.annotations?.readOnlyHint !== true || remote.annotations?.destructiveHint === true,
            execute: async (input, signal) => {
              const live = await this.session(server.id);
              const output = await live.client.callTool(
                { name: remote.name, arguments: input },
                { timeout: 120_000, signal, toolDefinition: remote }
              );
              if (output.isError) throw new Error(toolResultText(output));
              return toolResultText(output);
            }
          });
        }
      } catch (error) {
        const shown = describeNetworkError(error, server.url) ?? error;
        this.store.setMcpServerError(server.id, shown instanceof Error ? shown.message : String(shown));
      }
    }
    return result;
  }

  async test(serverId: string): Promise<{ ok: true; tools: number; serverName: string; transport?: "http" | "sse" }> {
    this.invalidate(serverId);
    const session = await this.session(serverId);
    const result = await session.client.listTools(undefined, { timeout: 60_000, cacheMode: "refresh" });
    this.store.setMcpServerError(serverId, null);
    this.store.setMcpServerTransport(serverId, session.transportKind);
    return { ok: true, tools: result.tools.length, serverName: session.client.getServerVersion()?.name ?? "MCP", transport: session.transportKind };
  }

  invalidate(serverId: string): void {
    const existing = this.sessions.get(serverId);
    this.sessions.delete(serverId);
    if (existing) void existing.client.close().catch(() => {});
  }

  async close(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(sessions.map((session) => session.client.close()));
  }

  private async session(serverId: string): Promise<Session> {
    const server = this.store.getMcpServer(serverId);
    if (!server || !server.enabled) throw new Error("MCP server is unavailable");
    const fingerprint = JSON.stringify([server.url, server.headers]);
    const existing = this.sessions.get(serverId);
    if (existing?.fingerprint === fingerprint) return existing;
    this.invalidate(serverId);

    const requestInit: RequestInit = { headers: server.headers };
    let client = this.dependencies.createClient();
    let transport = this.dependencies.createHttpTransport(new URL(server.url), requestInit);
    let transportKind: "http" | "sse" = "http";
    try {
      await client.connect(transport);
    } catch (firstError) {
      await client.close().catch(() => {});
      client = this.dependencies.createClient();
      transport = this.dependencies.createSseTransport(new URL(server.url), requestInit);
      transportKind = "sse";
      try {
        await client.connect(transport);
      } catch {
        await client.close().catch(() => {});
        throw describeNetworkError(firstError, server.url) ?? firstError;
      }
    }
    this.store.setMcpServerTransport(serverId, transportKind);
    const session = { client, transport, transportKind, fingerprint };
    this.sessions.set(serverId, session);
    return session;
  }
}

function serverToolPrefix(server: { id: string; name: string }): string {
  if (/^[A-Za-z0-9]+$/.test(server.name) && server.name.length <= 40) return server.name;
  const ascii = server.name.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 16).replace(/_+$/, "");
  const hash = createHash("sha256").update(server.id).digest("hex").slice(0, 6);
  return ascii ? `${ascii}_${hash}` : `s_${hash}`;
}

function normalizeName(value: string, maxLength = 48): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, maxLength) || "tool";
}

function deduplicateToolName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let index = 2; ; index += 1) {
    const suffix = `_${index}`;
    const candidate = `${base.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

function toolResultText(output: { content: unknown[]; structuredContent?: unknown }): string {
  const blocks = output.content.map((item) => {
    if (item && typeof item === "object" && "type" in item && (item as { type: unknown }).type === "text") {
      return String((item as { text?: unknown }).text ?? "");
    }
    return JSON.stringify(item);
  }).filter(Boolean);
  if (output.structuredContent !== undefined) blocks.push(JSON.stringify(output.structuredContent));
  return blocks.join("\n") || "{}";
}
