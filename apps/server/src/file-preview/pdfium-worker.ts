import { parentPort } from "node:worker_threads";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import { executePdfTask, PdfTaskError, type PdfTaskRequest } from "./pdf-task";

let libraryPromise: Promise<PDFiumLibrary> | null = null;

function getLibrary(): Promise<PDFiumLibrary> {
  if (!libraryPromise) {
    libraryPromise = PDFiumLibrary.init();
  }
  return libraryPromise;
}

if (parentPort) {
  const port = parentPort;
  port.on("message", async (message: { id: number; task: PdfTaskRequest }) => {
    try {
      const library = await getLibrary();
      const result = await executePdfTask(library, message.task);
      port.postMessage({ id: message.id, ok: true, result });
    } catch (error) {
      if (error instanceof PdfTaskError) {
        port.postMessage({ id: message.id, ok: false, code: error.code, message: error.message });
      } else {
        port.postMessage({
          id: message.id,
          ok: false,
          code: "preview_corrupt_archive",
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
  });
}
