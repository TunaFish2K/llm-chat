# ADR-010: ACP External Agent Backends

## Status

Accepted. Extends [ADR-007](ADR-007-conversation-and-lightweight-tasks.md) without reintroducing a bespoke coding-agent console.

## Context

`llm-chat` provides a unified single-user web/mobile chat interface, offline history, approval UX, long-term memory, conversation search, image generation, asset publishing, isolated ESM plugins, managed Skills, and remote MCP servers. Users also want to connect external Agent Client Protocol (ACP) agents such as Google Antigravity CLI (`agy acp`), Codex (`codex-acp`), Claude Agent (`claude-agent-acp`), GitHub Copilot CLI (`copilot --acp`), Gemini CLI (`gemini --acp`), and open-source ACP agents (`opencode acp`, `goose`, etc.) while keeping the platform's compliance, safety, and product boundaries intact.

## Decision

### 1. Explicit Runtime Boundary (`runtime: "llm" | "acp"`)

- Agents declare an immutable runtime at creation time: `llm` (existing stateless HTTP provider loop) or `acp` (stateful external ACP subprocess). Updating an existing Agent cannot switch `runtime`.
- Existing conversations cannot cross runtimes:
  - LLM conversations may switch only among `llm` Agents.
  - ACP conversations require an explicit workspace directory (`workspacePath`) before starting, never auto-create or auto-delete user workspace directories, and lock both `agentId` and `workspacePath` once bound (1:1 `conversation_acp_sessions` mapping). Switching workspace or Agent requires starting a new conversation.
- ACP Agents explicitly omit incompatible or overlapping platform features:
  - No Character Card roleplay presets, Lorebooks, regex scripts, STscript, or prompt `override` mode.
  - No `llm-chat` context trimming/summarization, fallback vision model, or Docker/Podman container execution ([ADR-008](ADR-008-conversation-containers.md)).
  - Overlapping local execution tools (`workspace_list`, `workspace_read_file`, `workspace_write_file`, `workspace_edit_file`, `workspace_glob`, `workspace_grep`, `workspace_shell`, `workspace_shell_readonly`, `background_*`, `eval_javascript`, `get_time_info`, `fetch_url`) and the `command-execution-guide` bundled Skill are excluded from ACP Agents. Conversation attachments are exposed to ACP Agents via `additionalDirectories` rather than duplicate file tools.

### 2. Platform Value-Add Bridging

`llm-chat` provides non-overlapping platform capabilities to ACP Agents through standard ACP extension points:

- **Platform Tools & Plugins**: Hosted in-process via a loopback-only (`127.0.0.1`) Streamable HTTP MCP Bridge with per-session cryptographic Bearer authentication (plus a thin `stdio` shim fallback for ACP agents without `mcpCapabilities.http`). The bridge enforces `llm-chat` `ToolPolicy` authorization and approval even if the ACP agent skips `session/request_permission`, while preserving asset attachment and tool presentation snapshots.
- **Platform MCP Servers**: Proxied through the Platform MCP Bridge by default (supporting both Streamable HTTP and legacy SSE upstreams without exposing upstream credentials to external processes, while preserving per-tool `ToolPolicy`). Individual Streamable HTTP MCP servers may opt into direct HTTP passthrough (`acpPassthrough`) when native MCP Resources/Prompts/Apps are desired; passed-through servers are automatically deduplicated from the MCP Bridge.
- **Platform Skills**: Non-overlapping managed Skills (`manual` and non-excluded `bundled`) are exposed via `use_skill` on the MCP Bridge and optionally materialized into a read-only per-session `.agents/skills/` root passed via `additionalDirectories` (normalizing YAML frontmatter `name` and skipping `~/.agents/skills/` duplicates that ACP agents discover natively).
- **Zero-Noise Appended Instructions**: Only user-authored `appendInstructions` and optional `<memories>` snapshots are delivered via capability negotiation (`sessionCapabilities.systemPrompt` `mode: "append"` → `_meta.antigravity.systemPrompt.append` → first-turn fallback). Empty instructions omit `systemPrompt` entirely.

### 3. Compliance & Security Guardrails

- `llm-chat` launches only unmodified user-configured ACP binaries and reports its real `clientInfo` (`llm-chat`). It never extracts, stores, or proxies third-party OAuth tokens, never strips or overrides an ACP harness to act as a raw model proxy, and targets single-user local self-hosting.
- Authentication uses existing host credentials or official ACP Terminal Authentication (`clientCapabilities.auth.terminal: true`, e.g., `agy acp --login`) and surfaces Linux `SSH_CONNECTION` diagnostics to avoid keyring vs. token-file mismatches.
- LLM-callable `app_*` administration tools cannot create, edit, delete, or read secrets of ACP executable profiles (`command`, `args`, `env`).
- ACP processes run with host service-account permissions outside `llm-chat` sandboxes; idle ACP sessions are closed and reaped after 15 minutes and transparently resumed via `session/resume` on the next turn.

## Consequences

- `llm-chat` reuses its existing conversation stream, approval cards, notifications, and offline history for ACP sessions without building a separate coding-agent console.
- ACP agents retain their native tools, prompts, and context management without interference, while gaining access to `llm-chat` memories, history search, image generation, asset publishing, plugins, and managed MCP/Skills.
