import { translate, type Locale, type MessageKey } from "./index";
interface ToolMarkdown { summary?: string; detail?: string }
interface ToolResultFormatInput { input: Record<string, unknown>; output: string | null; error: string | null }

/** Version 1 only reads stored arguments and results. It never executes a tool. */
export function localizedToolFormatters(name: string, locale: Locale) {
  const t = (key: MessageKey, params?: Record<string, unknown>) => translate(locale, key, params);
  const builtinNames = new Set(`browser_fetch get_time_info eval_javascript fetch_url search_web image_generate recent_chats conversation_search memory_tool workspace_list workspace_read_file workspace_write_file workspace_edit_file workspace_glob workspace_grep workspace_shell workspace_shell_readonly workspace_publish_image workspace_publish_file use_skill background_start background_read background_wait background_write background_stop background_list search_tools plugin_install plugin_reload plugin_unload plugin_remove skill_install skill_reload app_agents app_conversations app_settings app_connections app_models app_mcp_servers app_skills app_plugins app_tool_settings app_roleplay`.split(" "));

  function clip(value: string, bytes: number): string {
    if (new TextEncoder().encode(value).length <= bytes) return value;
    const suffix = t("tool.truncated");
    return new TextDecoder().decode(new TextEncoder().encode(value).subarray(0, bytes - new TextEncoder().encode(suffix).length)).replace(/\uFFFD$/, "") + suffix;
  }

  function normalizeToolMarkdown(value: ToolMarkdown): ToolMarkdown {
    const summary = value.summary?.trim() ?? "";
    const detail = value.detail?.trim() ?? "";
    const suffix = t("tool.truncated");
    return {
      ...(summary ? { summary: Array.from(summary).length > 512 ? Array.from(summary).slice(0, 512 - Array.from(suffix).length).join("") + suffix : summary } : {}),
      ...(detail ? { detail: clip(detail, 64 * 1024) } : {})
    };
  }

  function parse(value: string): unknown {
    try { return JSON.parse(value); } catch { return value; }
  }
  function text(value: unknown): string { return typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? ""; }
  function inline(value: unknown): string { return text(value).replace(/[\\`*_{}\[\]()<>#!|~]/g, "\\$&").replace(/\s+/g, " "); }
  function code(value: unknown, language = ""): string {
    const content = text(value);
    const fence = "`".repeat(Math.max(3, ...[...content.matchAll(/`+/g)].map((match) => match[0].length + 1)));
    return `${fence}${language}\n${content}\n${fence}`;
  }
  function object(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
  function fields(value: unknown, depth = 0): string {
    if (typeof value === "string") return code(value);
    if (Array.isArray(value)) {
      if (!value.length) return t("tool.empty_list");
      if (value.every((item) => typeof item === "string")) return value.slice(0, 100).map((item) => `- ${inline(item)}`).join("\n") + (value.length > 100 ? t("tool.see_raw") : "");
      if (value.every(object)) {
        const columns = [...new Set(value.flatMap((item) => Object.keys(item)))];
        if (columns.length > 0 && columns.length <= 6 && value.every((item) => columns.every((key) => !object(item[key]) && !Array.isArray(item[key])))) {
          return `| ${columns.map(inline).join(" | ")} |\n| ${columns.map(() => "---").join(" | ")} |\n` + value.slice(0, 100).map((item) => `| ${columns.map((key) => inline(item[key] ?? "")).join(" | ")} |`).join("\n") + (value.length > 100 ? t("tool.see_raw") : "");
        }
      }
      return value.slice(0, 100).map((item, i) => `**${i + 1}**\n\n${fields(item, depth + 1)}`).join("\n\n") + (value.length > 100 ? t("tool.more_items", { count: value.length - 100 }) : "");
    }
    if (!object(value) || depth > 3) return code(value, "json");
    if (Object.keys(value).length && Object.values(value).every((item) => !object(item) && !Array.isArray(item) && !(typeof item === "string" && item.includes("\n")))) {
      return t("tool.fields") + Object.entries(value).map(([key, item]) => `| ${inline(key)} | ${inline(item)} |`).join("\n");
    }
    return Object.entries(value).map(([key, item]) => `**${inline(key)}**\n\n${object(item) || Array.isArray(item) ? fields(item, depth + 1) : typeof item === "string" && item.includes("\n") ? code(item) : inline(item)}`).join("\n\n") || t("tool.no_arguments");
  }
  function language(path: unknown): string {
    const ext = typeof path === "string" ? path.split(".").at(-1) : "";
    return ({ ts: "typescript", tsx: "tsx", js: "javascript", py: "python", json: "json", sh: "bash", md: "markdown", css: "css", html: "html" } as Record<string, string>)[ext ?? ""] ?? "";
  }

  function builtinToolFormatters(name: string) {
    if (!builtinNames.has(name)) return undefined;
    return {
      formatArguments(input: Record<string, unknown>) {
        const summary = inline(input.command ?? input.code ?? input.query ?? input.path ?? input.url ?? input.prompt ?? [input.action, input.id ?? input.task_id ?? input.name].filter(Boolean).join(" · ")) || t("tool.no_arguments_summary");
        let detail = fields(input);
        if (["workspace_shell", "workspace_shell_readonly", "eval_javascript"].includes(name)) {
          const { command, code: source, ...rest } = input;
          detail = code(command ?? source ?? "", name === "eval_javascript" ? "javascript" : "bash") + (Object.keys(rest).length ? `\n\n${fields(rest)}` : "");
        } else if (name === "workspace_edit_file") {
          const { old_text, new_text, ...rest } = input;
          detail = `${fields(rest)}\n\n**${t("tool.before")}**\n\n${code(old_text, language(input.path))}\n\n**${t("tool.after")}**\n\n${code(new_text, language(input.path))}`;
        } else if (name === "workspace_write_file") {
          const { text: content, ...rest } = input;
          detail = `${fields(rest)}\n\n${code(content, language(input.path))}`;
        }
        return normalizeToolMarkdown({ summary, detail });
      },
      formatResult({ input, output, error }: ToolResultFormatInput) {
        const value = parse(output ?? "");
        let detail = fields(value);
        let summary = error ? t("tool.failed", { error: inline(error) }) : Array.isArray(value) ? t("tool.items", { count: value.length }) : t("tool.completed");
        if (object(value)) {
          const count = Object.values(value).find(Array.isArray);
          summary = error ? summary : inline(value.status ?? (value.exitCode !== undefined ? t("tool.exit_code", { code: value.exitCode }) : count ? t("tool.items", { count: count.length }) : t("tool.completed")));
          if (typeof value.stdout === "string" || typeof value.stderr === "string") {
            const { stdout, stderr, ...rest } = value;
            detail = `${fields(rest)}\n\n**stdout**\n\n${code(stdout ?? "")}\n\n**stderr**\n\n${code(stderr ?? "")}`;
          } else if (["image_generate", "workspace_publish_image", "workspace_publish_file"].includes(name)) {
            const { assets, asset, markdown: _markdown, ...rest } = value;
            const files = Array.isArray(assets) ? assets : asset ? [asset] : [];
            detail = fields(rest) + "\n\n" + files.filter(object).map((file) => typeof file.url === "string" && /^\/api\/(images|files)\//.test(file.url) ? `[${inline(file.fileName ?? t("tool.file"))}](${file.url.replace(/[()\s]/g, character => character === "(" ? "%28" : character === ")" ? "%29" : encodeURIComponent(character))})` : fields(file)).join("\n\n");
            summary = error ? summary : t("tool.files", { count: files.length });
          } else if (name === "workspace_read_file") {
            const { content, text: fileText, ...rest } = value;
            detail = `${fields(rest)}\n\n${code(content ?? fileText ?? "", language(input.path))}`;
          } else if (name === "fetch_url" || name === "browser_fetch") {
            detail = `${typeof value.url === "string" && /^https?:\/\//.test(value.url) ? `<${value.url.replace(/[<>\s]/g, encodeURIComponent)}>` : ""}\n\n${code(value.text ?? value.content ?? "")}`;
          } else if (name === "search_web" && Array.isArray(value.results)) {
            detail = value.results.map((item) => object(item) ? `**${inline(item.title ?? t("tool.result"))}**\n\n${typeof item.url === "string" && /^https?:\/\//.test(item.url) ? `<${item.url.replace(/[<>\s]/g, encodeURIComponent)}>` : ""}\n\n${inline(item.snippet ?? item.text ?? item.content ?? "")}` : fields(item)).join("\n\n");
          }
        } else if (name === "search_web" && Array.isArray(value)) {
          detail = value.map((item) => object(item) ? `**${inline(item.title ?? t("tool.result"))}**\n\n${typeof item.url === "string" && /^https?:\/\//.test(item.url) ? `<${item.url.replace(/[<>\s]/g, encodeURIComponent)}>` : ""}\n\n${inline(item.snippet ?? item.text ?? item.content ?? "")}` : fields(item)).join("\n\n");
        } else if (name === "use_skill" && typeof value === "string") detail = value;
        else if (name === "workspace_read_file" && typeof value === "string") {
          const newline = value.indexOf("\n");
          if (value.startsWith("[path:") && newline > 0) {
            summary = error ? summary : inline(value.slice(1, newline - 1));
            detail = code(value.slice(newline + 1), language(input.path));
          } else {
            detail = code(value, language(input.path));
          }
        } else if (name === "workspace_edit_file" && typeof value === "string") {
          const newline = value.indexOf("\n");
          if (newline > 0) {
            summary = error ? summary : inline(value.slice(0, newline));
            detail = code(value.slice(newline + 1), "diff");
          } else {
            detail = code(value, "diff");
          }
        }
        return normalizeToolMarkdown({ summary, detail });
      }
    };
  }


  return builtinToolFormatters(name);
}
