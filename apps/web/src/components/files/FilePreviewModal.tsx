import { useCallback, useEffect, useRef } from "react";
import { closeFilePreview, filePreviewStore } from "../../lib/file-preview";
import { t, useLocale } from "../../lib/i18n";
import { useBackLayer } from "../../lib/mobile-navigation";
import { m, MotionProvider, Presence, useIsPresent, useReducedMotion } from "../../lib/motion";
import { useStore } from "../../lib/store";
import { FilePreviewPane } from "./FilePreviewPane";

/**
 * App-wide fullscreen file preview overlay:
 * - On mobile (<768px): default container whenever any file preview opens.
 * - On desktop: opens when user clicks "Expand fullscreen" from the right dock,
 *   or when previewing a file outside a conversation (e.g., pending draft on welcome).
 */
export function FilePreviewModal({
  mobile,
  hasDock
}: {
  mobile: boolean;
  hasDock: boolean;
}) {
  const open = useStore(filePreviewStore, (state) => state.open);
  const fullscreen = useStore(filePreviewStore, (state) => state.fullscreen);
  const showModal = open && (mobile || fullscreen || !hasDock);

  return (
    <Presence>
      {showModal ? (
        <MotionProvider>
          <ModalShell mobile={mobile} />
        </MotionProvider>
      ) : null}
    </Presence>
  );
}

function ModalShell({ mobile }: { mobile: boolean }) {
  useLocale();
  const present = useIsPresent();
  const reduced = useReducedMotion();
  const rootRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => {
    if (present) closeFilePreview();
  }, [present]);

  useBackLayer(true, close, 40);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (event: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs[dialogs.length - 1] !== rootRef.current || event.isComposing || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [close]);

  return (
    <m.div
      ref={rootRef}
      className="fp-modal-backdrop"
      data-mobile={mobile || undefined}
      role="dialog"
      aria-modal="true"
      aria-label={t("FilePreview.title")}
      aria-hidden={!present || undefined}
      inert={!present ? true : undefined}
      initial={{ opacity: reduced ? 1 : 0 }}
      animate={{ opacity: 1, transition: { duration: reduced ? 0 : 0.16 } }}
      exit={{ opacity: 0, transition: { duration: reduced ? 0 : 0.12 } }}
      onMouseDown={(event) => {
        if (!mobile && event.target === event.currentTarget) close();
      }}
    >
      <m.div
        className="fp-modal-surface"
        data-mobile={mobile || undefined}
        initial={{ scale: reduced || mobile ? 1 : 0.985, opacity: reduced ? 1 : 0.92 }}
        animate={{ scale: 1, opacity: 1, transition: { duration: reduced ? 0 : 0.16 } }}
        exit={{ scale: reduced || mobile ? 1 : 0.985, opacity: 0 }}
      >
        <FilePreviewPane mode="fullscreen" mobile={mobile} onClose={close} />
      </m.div>
    </m.div>
  );
}
