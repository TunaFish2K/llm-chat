/**
 * Standalone stdio-to-loopback-HTTP MCP bridge shim for ACP agents that do not
 * advertise `mcpCapabilities.http` (or when `--process-per-session` is disabled).
 *
 * Reads newline-delimited JSON-RPC 2.0 requests from stdin, forwards them to
 * the local llm-chat loopback MCP bridge with the ephemeral Bearer token, and
 * writes JSON-RPC responses back to stdout.
 */
import readline from "node:readline";

const url = process.env.LLM_CHAT_MCP_URL;
const token = process.env.LLM_CHAT_MCP_TOKEN;

if (!url || !token) {
  process.stderr.write("Missing LLM_CHAT_MCP_URL or LLM_CHAT_MCP_TOKEN\n");
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  void forward(trimmed);
});

async function forward(raw: string): Promise<void> {
  let parsedId: unknown = undefined;
  try {
    const parsed = JSON.parse(raw) as { id?: unknown };
    parsedId = parsed.id;
  } catch {
    return;
  }
  try {
    const response = await fetch(url!, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`
      },
      body: raw
    });
    if (response.status === 202 || response.status === 204) return;
    const text = await response.text();
    if (text.trim()) process.stdout.write(`${text.trim()}\n`);
  } catch (error) {
    if (parsedId !== undefined) {
      const payload = {
        jsonrpc: "2.0",
        id: parsedId,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : String(error)
        }
      };
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    }
  }
}
