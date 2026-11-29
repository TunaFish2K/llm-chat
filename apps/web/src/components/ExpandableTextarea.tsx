import { Presence } from "../lib/motion";
import { t, useLocale } from "../lib/i18n";
import { useEffect, useRef, useState } from "react";
import { Maximize2 } from "lucide-react";
import { ConfirmModal, Modal } from "../lib/ui";

export function ExpandableTextarea({
  label,
  value,
  onChange,
  placeholder,
  mono = false,
  disabled = false
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  mono?: boolean;
  disabled?: boolean;
}) {
  useLocale();
  const [open, setOpen] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [draft, setDraft] = useState(value);
  const editor = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open) setDraft(value);
  }, [open, value]);

  const close = () => {
    if (draft !== value) {
      setConfirmDiscard(true);
      return;
    }
    setOpen(false);
  };
  const apply = () => {
    onChange(draft);
    setConfirmDiscard(false);
    setOpen(false);
  };

  return (
    <>
      <button
        type="button"
        className={`expandable-textarea-preview${mono ? " mono" : ""}`}
        onClick={() => {
          setDraft(value);
          setOpen(true);
        }}
        disabled={disabled}
        aria-label={t("ExpandableTextarea.expand_editor", { value1: (label) })}
      >
        <span className={value ? "" : "muted"}>{value || placeholder || t("ExpandableTextarea.click_to_expand_editor")}</span>
        <Maximize2 size={16} aria-hidden="true" />
      </button>
      <Presence>{open ? (
        <Modal
          title={label}
          onClose={close}
          fullscreen
          footer={
            <>
              <span className="small muted fullscreen-editor-hint">{t("ExpandableTextarea.ctrl_enter_to_apply")}</span>
              <button type="button" className="btn" onClick={close}>{t("WorkspaceSidebar.cancel")}</button>
              <button type="button" className="btn primary" onClick={apply}>{t("ExpandableTextarea.apply")}</button>
            </>
          }
        >
          <textarea
            ref={editor}
            autoFocus
            className={`textarea fullscreen-textarea${mono ? " mono" : ""}`}
            value={draft}
            placeholder={placeholder}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                apply();
              }
            }}
          />
        </Modal>
      ) : null}</Presence>
      <Presence>{confirmDiscard ? (
        <ConfirmModal
          title={t("ExpandableTextarea.discard_title")}
          message={t("ExpandableTextarea.discard_edits_that_have_not_been_applied")}
          confirmLabel={t("ExpandableTextarea.discard_action")}
          danger
          onClose={() => setConfirmDiscard(false)}
          onConfirm={() => {
            setConfirmDiscard(false);
            setOpen(false);
          }}
        />
      ) : null}</Presence>
    </>
  );
}
