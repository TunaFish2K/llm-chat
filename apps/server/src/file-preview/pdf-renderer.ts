import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import { withMessage } from "@llm-chat/i18n";
import { StoreError } from "../errors";
import { executePdfTask, PdfTaskError, type PdfTaskRequest, type PdfTaskResponse } from "./pdf-task";

const IDLE_TIMEOUT_MS = 5 * 60 * 1000;

interface PendingJob {
  resolve: (value: PdfTaskResponse) => void;
  reject: (error: Error) => void;
}

/**
 * Executes PDFium WASM rendering & text extraction in a dedicated worker thread
 * in compiled production builds (dist/pdfium-worker.js), falling back cleanly
 * to a lazy in-process PDFiumLibrary when running uncompiled TypeScript under
 * vitest or tsx.
 */
export class PdfRenderer {
  private worker: Worker | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingJob>();
  private inProcessLib: Promise<PDFiumLibrary> | null = null;
  private closed = false;

  async run(task: PdfTaskRequest): Promise<PdfTaskResponse> {
    if (this.closed) {
      throw new StoreError("preview_unavailable", "PDF renderer is closed");
    }
    const workerEntry = this.resolveCompiledWorkerPath();
    if (!workerEntry) {
      try {
        if (!this.inProcessLib) this.inProcessLib = PDFiumLibrary.init();
        const library = await this.inProcessLib;
        return await executePdfTask(library, task);
      } catch (error) {
        throw mapPdfError(error);
      }
    }

    return this.runInWorker(workerEntry, task);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.worker) {
      const target = this.worker;
      this.worker = null;
      await target.terminate().catch(() => {});
    }
    for (const job of this.pending.values()) {
      job.reject(new StoreError("preview_unavailable", "PDF renderer stopped"));
    }
    this.pending.clear();
    if (this.inProcessLib) {
      const lib = await this.inProcessLib.catch(() => null);
      this.inProcessLib = null;
      lib?.destroy();
    }
  }

  private resolveCompiledWorkerPath(): string | null {
    const current = fileURLToPath(import.meta.url);
    if (!current.endsWith(".js")) return null;
    const candidate = join(dirname(current), "pdfium-worker.js");
    return existsSync(candidate) ? candidate : null;
  }

  private runInWorker(workerPath: string, task: PdfTaskRequest): Promise<PdfTaskResponse> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const worker = this.ensureWorker(workerPath);
    const id = this.nextId++;
    return new Promise<PdfTaskResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ id, task });
    }).finally(() => {
      if (this.pending.size === 0 && this.worker && !this.closed) {
        this.idleTimer = setTimeout(() => {
          if (this.pending.size === 0 && this.worker) {
            const target = this.worker;
            this.worker = null;
            void target.terminate().catch(() => {});
          }
        }, IDLE_TIMEOUT_MS);
        this.idleTimer.unref();
      }
    });
  }

  private ensureWorker(workerPath: string): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(workerPath);
    worker.on("message", (msg: { id: number; ok: boolean; result?: PdfTaskResponse; code?: PdfTaskError["code"]; message?: string }) => {
      const job = this.pending.get(msg.id);
      if (!job) return;
      this.pending.delete(msg.id);
      if (msg.ok && msg.result) {
        job.resolve(msg.result);
      } else {
        job.reject(mapPdfError(new PdfTaskError(msg.code ?? "preview_corrupt_archive", msg.message ?? "PDF render failed")));
      }
    });
    const failAll = (cause: unknown) => {
      if (this.worker === worker) this.worker = null;
      for (const job of this.pending.values()) {
        job.reject(mapPdfError(cause));
      }
      this.pending.clear();
    };
    worker.on("error", failAll);
    worker.on("exit", (code) => {
      if (code !== 0 && this.pending.size > 0) {
        failAll(new Error(`PDF worker exited with code ${code}`));
      } else if (this.worker === worker) {
        this.worker = null;
      }
    });
    this.worker = worker;
    return worker;
  }
}

function mapPdfError(error: unknown): Error {
  if (error instanceof StoreError) return error;
  if (error instanceof PdfTaskError) {
    const key =
      error.code === "preview_pdf_password_required"
        ? "error.preview_pdf_password_required"
        : error.code === "preview_pdf_password_invalid"
          ? "error.preview_pdf_password_invalid"
          : error.code === "preview_file_not_found"
            ? "error.preview_file_not_found"
            : "error.preview_corrupt_archive";
    return withMessage(new StoreError(error.code, error.message), key);
  }
  return withMessage(
    new StoreError("preview_corrupt_archive", error instanceof Error ? error.message : "PDF render failed"),
    "error.preview_corrupt_archive"
  );
}
