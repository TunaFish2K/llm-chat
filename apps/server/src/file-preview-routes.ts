import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  filePreviewSourceSchema,
  workspaceFileScopeSchema,
  workspaceFileSortSchema,
  type FilePreviewSource
} from "@llm-chat/contracts";
import { withMessage } from "@llm-chat/i18n";
import { z } from "zod";
import type { Store } from "./database";
import { StoreError } from "./errors";
import type { ImageService } from "./images";
import type { MediaTicketStore } from "./media-tickets";
import { classifyFileForPreview, isSafeInlineMediaMime } from "./file-preview/classify";
import type { FilePreviewService } from "./file-preview/service";
import { previewSourceKey } from "./file-preview/source";
import { listWorkspaceDirectory, searchWorkspaceFiles } from "./workspace-files";

const previewSourceQuerySchema = z.object({
  kind: z.enum(["asset", "workspace"]),
  assetId: z.string().uuid().optional(),
  conversationId: z.string().uuid().optional(),
  path: z.string().max(4096).optional(),
  scope: workspaceFileScopeSchema.optional(),
  zipEntry: z.string().max(2048).optional()
});

function parseSourceFromQuery(query: unknown): FilePreviewSource {
  const parsed = previewSourceQuerySchema.parse(query);
  if (parsed.kind === "asset") {
    return filePreviewSourceSchema.parse({
      kind: "asset",
      assetId: parsed.assetId,
      ...(parsed.zipEntry ? { zipEntry: parsed.zipEntry } : {})
    });
  }
  return filePreviewSourceSchema.parse({
    kind: "workspace",
    conversationId: parsed.conversationId,
    path: parsed.path,
    scope: parsed.scope ?? "project",
    ...(parsed.zipEntry ? { zipEntry: parsed.zipEntry } : {})
  });
}

function sendRangedStream(
  request: FastifyRequest,
  reply: FastifyReply,
  input: {
    byteSize: number;
    etag: string;
    mimeType: string;
    fileName: string;
    inline: boolean;
    immutable: boolean;
    openStream: (range?: { start: number; end: number }) => Readable;
  }
) {
  reply.header("etag", input.etag);
  reply.header("cache-control", input.immutable ? "private, max-age=31536000, immutable" : "private, no-cache");
  reply.header("x-content-type-options", "nosniff");
  reply.header("accept-ranges", "bytes");
  const safeInline = input.inline && isSafeInlineMediaMime(input.mimeType);
  if (safeInline) {
    reply.header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(input.fileName)}`);
    reply.type(input.mimeType);
  } else {
    reply.header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(input.fileName)}`);
    reply.type("application/octet-stream");
  }

  if (request.headers["if-none-match"] === input.etag) return reply.code(304).send();

  const range = request.headers.range;
  if (!range) {
    reply.header("content-length", input.byteSize);
    return reply.send(request.method === "HEAD" ? Readable.from([]) : input.openStream());
  }
  if (input.byteSize === 0) {
    return reply.code(416).header("content-range", "bytes */0").send();
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) return reply.code(416).header("content-range", `bytes */${input.byteSize}`).send();
  const requestedStart = match[1] ? Number(match[1]) : null;
  const requestedEnd = match[2] ? Number(match[2]) : null;
  const start = requestedStart ?? Math.max(0, input.byteSize - (requestedEnd ?? 0));
  const end = requestedStart === null ? input.byteSize - 1 : Math.min(input.byteSize - 1, requestedEnd ?? input.byteSize - 1);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= input.byteSize) {
    return reply.code(416).header("content-range", `bytes */${input.byteSize}`).send();
  }
  return reply.code(206)
    .header("content-range", `bytes ${start}-${end}/${input.byteSize}`)
    .header("content-length", end - start + 1)
    .send(request.method === "HEAD" ? Readable.from([]) : input.openStream({ start, end }));
}

export function registerFilePreviewRoutes(
  app: FastifyInstance,
  deps: {
    store: Store;
    imageService: ImageService;
    mediaTickets: MediaTicketStore;
    preview: FilePreviewService;
  }
): void {
  const workspaceRootFor = (conversationId: string, scope: "project" | "attachments"): string => {
    const conversation = deps.store.getConversation(conversationId);
    if (!conversation) {
      throw withMessage(new StoreError("conversation_not_found", "会话不存在"), "error.conversation_not_found");
    }
    const root = scope === "attachments"
      ? deps.imageService.attachmentWorkspace(conversation.id)
      : conversation.workspacePath;
    if (!root) {
      throw withMessage(new StoreError("preview_file_not_found", "当前会话未指定工作目录"), "error.preview_file_not_found");
    }
    return root;
  };

  /* Workspace file explorer ------------------------------------------------ */

  app.get<{
    Params: { id: string };
    Querystring: { path?: string; scope?: string; includeHidden?: string; sort?: string };
  }>("/api/conversations/:id/files/tree", async (request) => {
    const scope = workspaceFileScopeSchema.parse(request.query.scope ?? "project");
    const sort = workspaceFileSortSchema.parse(request.query.sort ?? "name");
    const includeHidden = request.query.includeHidden === "1" || request.query.includeHidden === "true";
    const root = workspaceRootFor(request.params.id, scope);
    return listWorkspaceDirectory(root, {
      relativePath: request.query.path,
      scope,
      includeHidden,
      sort
    });
  });

  app.get<{
    Params: { id: string };
    Querystring: { q?: string; scope?: string; includeHidden?: string };
  }>("/api/conversations/:id/files/search", async (request) => {
    const scope = workspaceFileScopeSchema.parse(request.query.scope ?? "project");
    const query = z.string().max(256).parse(request.query.q ?? "");
    const includeHidden = request.query.includeHidden === "1" || request.query.includeHidden === "true";
    const root = workspaceRootFor(request.params.id, scope);
    return searchWorkspaceFiles(root, { query, scope, includeHidden });
  });

  /* Unified preview inspection & content endpoints ------------------------- */

  app.get("/api/preview/meta", async (request) => {
    const source = parseSourceFromQuery(request.query);
    return deps.preview.inspectMeta(source);
  });

  app.get<{
    Querystring: Record<string, string | undefined>;
  }>("/api/preview/text", async (request) => {
    const source = parseSourceFromQuery(request.query);
    const params = z.object({
      mode: z.enum(["highlighted", "plain"]).optional(),
      lineOffset: z.coerce.number().int().nonnegative().optional(),
      lineLimit: z.coerce.number().int().positive().max(5_000).optional()
    }).parse(request.query);
    return deps.preview.readText(source, params);
  });

  app.get<{
    Querystring: Record<string, string | undefined>;
  }>("/api/preview/table", async (request) => {
    const source = parseSourceFromQuery(request.query);
    const params = z.object({
      sheet: z.string().max(256).optional(),
      rowOffset: z.coerce.number().int().nonnegative().optional(),
      rowLimit: z.coerce.number().int().positive().max(500).optional(),
      colOffset: z.coerce.number().int().nonnegative().optional(),
      colLimit: z.coerce.number().int().positive().max(100).optional(),
      q: z.string().max(256).optional()
    }).parse(request.query);
    return deps.preview.readTable(source, {
      sheet: params.sheet,
      rowOffset: params.rowOffset,
      rowLimit: params.rowLimit,
      colOffset: params.colOffset,
      colLimit: params.colLimit,
      query: params.q
    });
  });

  app.get("/api/preview/document", async (request) => {
    const source = parseSourceFromQuery(request.query);
    return deps.preview.readDocument(source);
  });

  /* PDF endpoints (POST so optional password never enters URL logs) -------- */

  const pdfBaseSchema = z.object({
    source: filePreviewSourceSchema,
    password: z.string().max(512).optional()
  });

  app.post("/api/preview/pdf/info", async (request) => {
    const body = pdfBaseSchema.parse(request.body);
    return deps.preview.getPdfInfo(body.source, body.password);
  });

  app.post("/api/preview/pdf/render", { config: { compress: false } }, async (request, reply) => {
    const body = pdfBaseSchema.extend({
      page: z.number().int().positive(),
      scale: z.number().min(0.25).max(3).default(1.5)
    }).parse(request.body);
    const rendered = await deps.preview.renderPdfPage(body.source, {
      page: body.page,
      scale: body.scale,
      password: body.password
    });
    return reply
      .header("cache-control", body.password ? "no-store" : "private, max-age=300")
      .header("x-content-type-options", "nosniff")
      .type(rendered.mimeType)
      .header("content-length", rendered.bytes.byteLength)
      .send(Buffer.from(rendered.bytes));
  });

  app.post("/api/preview/pdf/text", async (request) => {
    const body = pdfBaseSchema.extend({
      page: z.number().int().positive()
    }).parse(request.body);
    return deps.preview.readPdfText(body.source, { page: body.page, password: body.password });
  });

  app.post("/api/preview/pdf/search", async (request) => {
    const body = pdfBaseSchema.extend({
      query: z.string().trim().min(1).max(256)
    }).parse(request.body);
    return deps.preview.searchPdf(body.source, { query: body.query, password: body.password });
  });

  /* Embedded Office images & Media stream tickets -------------------------- */

  app.get<{ Params: { key: string } }>("/api/preview/embedded/:key", { config: { compress: false } }, async (request, reply) => {
    if (!/^[a-f0-9]{32}$/.test(request.params.key)) {
      throw withMessage(new StoreError("preview_file_not_found", "文件不存在或已被移除"), "error.preview_file_not_found");
    }
    const image = deps.preview.cache.getEmbeddedImage(request.params.key);
    if (!image) {
      throw withMessage(new StoreError("preview_file_not_found", "内嵌图片已过期，请刷新预览"), "error.preview_file_not_found");
    }
    return reply
      .header("cache-control", "private, max-age=3600")
      .header("x-content-type-options", "nosniff")
      .header("content-disposition", "inline")
      .type(image.mimeType)
      .header("content-length", image.bytes.byteLength)
      .send(Buffer.from(image.bytes));
  });

  app.post("/api/preview/media-ticket", async (request) => {
    const body = z.object({ source: filePreviewSourceSchema }).parse(request.body);
    // Validate the source exists before minting a scoped stream ticket
    await deps.preview.resolve(body.source);
    const key = previewSourceKey(body.source);
    const record = deps.mediaTickets.issue(request.authIdentity!.sessionId, key);
    return { ticket: record.ticket, expiresAt: record.expiresAt };
  });

  /* Raw file streaming (HTTP Range 206, sharp transcode, download) --------- */

  app.get<{
    Querystring: Record<string, string | undefined>;
  }>("/api/preview/raw", { config: { compress: false } }, async (request, reply) => {
    const source = parseSourceFromQuery(request.query);
    if (!request.authIdentity) {
      const ticket = request.query.ticket;
      if (!deps.mediaTickets.verify(ticket, previewSourceKey(source))) {
        return reply.code(401).send({
          error: {
            code: "preview_ticket_invalid",
            i18n: { key: "error.preview_ticket_invalid" },
            message: "媒体流票据无效或已过期"
          }
        });
      }
    }

    const resolved = await deps.preview.resolve(source);
    const download = request.query.download === "1" || request.query.download === "true";
    const transcode = request.query.transcode === "image";

    if (transcode && !download) {
      const converted = await deps.preview.transcodeImage(resolved);
      const etag = `"${resolved.revision}-webp"`;
      reply
        .header("etag", etag)
        .header("cache-control", resolved.sha256 ? "private, max-age=31536000, immutable" : "private, no-cache")
        .header("x-content-type-options", "nosniff")
        .header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(resolved.fileName)}`);
      if (request.headers["if-none-match"] === etag) return reply.code(304).send();
      reply.type(converted.mimeType).header("content-length", converted.bytes.byteLength);
      return reply.send(request.method === "HEAD" ? Readable.from([]) : Buffer.from(converted.bytes));
    }

    const sample = await resolved.readSample();
    const info = classifyFileForPreview({
      fileName: resolved.fileName,
      declaredMime: resolved.declaredMime,
      byteSize: resolved.byteSize,
      sample
    });

    return sendRangedStream(request, reply, {
      byteSize: resolved.byteSize,
      etag: `"${resolved.revision}"`,
      mimeType: info.mimeType,
      fileName: resolved.fileName,
      inline: !download,
      immutable: Boolean(resolved.sha256),
      openStream: (range) => resolved.openStream(range)
    });
  });
}
