import { PopoverLayer } from "../../lib/motion";
import { t, useLocale } from "../../lib/i18n";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Popover } from "radix-ui";
import { Lightbulb } from "lucide-react";
import { reasoningControl, reasoningFromKey, type ReasoningControlProps } from "../ReasoningControl";

export interface DiscreteLevelOption {
  key: string;
  label: string;
}

/** Vertical segmented column: segments fill from the bottom up to the chosen level. */
function DiscreteLevelSlider({ options, selectedKey, sliderLabel, disabled, onSelect }: {
  options: DiscreteLevelOption[];
  selectedKey: string;
  sliderLabel: string;
  disabled?: boolean | undefined;
  onSelect: (key: string) => void;
}) {
  const selectedLabel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    selectedLabel.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selectedKey]);
  const selectedIndex = Math.max(0, options.findIndex(option => option.key === selectedKey));
  const [preview, setPreview] = useState<{ key: string; index: number } | null>(null);
  useEffect(() => setPreview(null), [selectedKey, disabled]);
  const index = !disabled && preview?.key === selectedKey ? preview.index : selectedIndex;
  const commit = (next: number) => {
    setPreview(null);
    if (!disabled && options[next]) onSelect(options[next].key);
  };
  const sliderDisabled = disabled || options.length < 2;
  const last = Math.max(0, options.length - 1);
  const indexAt = (element: HTMLElement, clientY: number) => {
    const rect = element.getBoundingClientRect();
    const fromBottom = (rect.bottom - clientY) / Math.max(1, rect.height);
    return Math.min(last, Math.max(0, Math.floor(fromBottom * options.length)));
  };
  const keys: Record<string, (current: number) => number> = {
    ArrowUp: current => current + 1, ArrowRight: current => current + 1, PageUp: current => current + 1,
    ArrowDown: current => current - 1, ArrowLeft: current => current - 1, PageDown: current => current - 1,
    Home: () => 0, End: () => last
  };
  return <div className="reasoning-steps" style={{ "--reasoning-count": Math.max(1, options.length) } as CSSProperties}>
    <div className="reasoning-slider" role="slider" data-no-back-gesture
      tabIndex={options.length > 1 ? 0 : undefined}
      aria-label={sliderLabel} aria-orientation="vertical"
      aria-valuemin={0} aria-valuemax={Math.max(1, last)} aria-valuenow={index} aria-valuetext={options[index]?.label ?? ""}
      aria-disabled={sliderDisabled || undefined} data-disabled={sliderDisabled || undefined}
      onKeyDown={event => {
        const move = keys[event.key];
        if (!move) return;
        event.preventDefault();
        if (!sliderDisabled) commit(Math.min(last, Math.max(0, move(selectedIndex))));
      }}
      onPointerDown={event => {
        if (sliderDisabled || event.button !== 0) return;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        event.currentTarget.focus({ preventScroll: true });
        setPreview({ key: selectedKey, index: indexAt(event.currentTarget, event.clientY) });
      }}
      onPointerMove={event => {
        if (preview?.key === selectedKey && event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          setPreview({ key: selectedKey, index: indexAt(event.currentTarget, event.clientY) });
        }
      }}
      onPointerUp={event => { if (preview?.key === selectedKey) commit(indexAt(event.currentTarget, event.clientY)); }}
      onPointerCancel={() => setPreview(null)}
      onLostPointerCapture={() => setPreview(current => current && null)}>
      {options.map((option, position) => <span key={option.key} className="reasoning-segment"
        data-filled={position <= index || undefined} data-current={position === index || undefined} />).reverse()}
    </div>
    <div className="reasoning-labels">{[...options].reverse().map(option => <button type="button" key={option.key}
      ref={option.key === selectedKey ? selectedLabel : undefined} disabled={disabled} aria-pressed={option.key === options[index]?.key}
      data-selected={option.key === options[index]?.key || undefined}
      onClick={() => commit(options.indexOf(option))}>
      {option.label}
    </button>)}</div>
  </div>;
}

export function DiscreteLevelPicker({
  options,
  selectedKey,
  active,
  label,
  title,
  sliderLabel,
  sliderKey,
  disabled,
  onSelect
}: {
  options: DiscreteLevelOption[];
  selectedKey: string;
  active: boolean;
  label: string;
  title?: string | undefined;
  sliderLabel?: string | undefined;
  sliderKey?: string | undefined;
  disabled?: boolean | undefined;
  onSelect: (key: string) => void;
}) {
  useLocale();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const isDisabled = Boolean(disabled || options.length === 0);
  useEffect(() => {
    if (options.length === 0) setOpen(false);
  }, [options.length]);
  useEffect(() => {
    if (!open && !isDisabled && restoreFocus.current) {
      restoreFocus.current = false;
      if (document.activeElement === document.body) trigger.current?.focus({ preventScroll: true });
    }
  }, [open, isDisabled]);
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild><button ref={trigger} type="button" className="chip reasoning-trigger" disabled={isDisabled}
      data-active={active || undefined}
      aria-label={label} title={title ?? label}>
      <Lightbulb size={18} />
    </button></Popover.Trigger>
    <Popover.Portal><Popover.Content className="reasoning-popover" side="top" sideOffset={10} collisionPadding={12}
      inert={!open ? true : undefined} aria-hidden={!open || undefined}
      onOpenAutoFocus={event => {
        if (window.matchMedia("(pointer: coarse)").matches) event.preventDefault();
      }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        const activeEl = document.activeElement;
        if (activeEl && activeEl !== document.body && activeEl !== trigger.current && !(event.target instanceof Element && event.target.contains(activeEl))) return;
        restoreFocus.current = Boolean(trigger.current?.disabled);
        if (!restoreFocus.current) trigger.current?.focus({ preventScroll: true });
      }}><PopoverLayer open={open} onClose={() => setOpen(false)} />
      {options.length > 0 ? <DiscreteLevelSlider
        key={sliderKey ?? JSON.stringify(options)}
        options={options}
        selectedKey={selectedKey}
        sliderLabel={sliderLabel ?? t("ConnectionsView.reasoning_levels")}
        disabled={isDisabled}
        onSelect={onSelect}
      /> : null}
    </Popover.Content></Popover.Portal>
  </Popover.Root>;
}

export function ReasoningPicker(props: ReasoningControlProps) {
  useLocale();
  const state = reasoningControl(props);
  const active = state.current.mode === "effort" && state.current.value !== "none";
  const label = t("ReasoningPicker.reasoning_effort", { value1: state.label });
  return <DiscreteLevelPicker
    options={state.options}
    selectedKey={state.key}
    active={active}
    label={label}
    title={label}
    sliderLabel={t("ConnectionsView.reasoning_levels")}
    sliderKey={JSON.stringify([props.model?.id, state.options])}
    disabled={props.disabled}
    onSelect={(key) => props.onChange(reasoningFromKey(key))}
  />;
}
