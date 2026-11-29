import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { Popover } from "radix-ui";
import { Info } from "lucide-react";

/**
 * Interactive description reveal:
 * - Pointer devices (desktop): hover or keyboard focus reveals the frosted tooltip.
 * - Touch devices (mobile): tap the label text to toggle; tap outside or press Escape to close.
 */
export function InfoHint({
  text,
  children,
  className,
  as = "span",
  htmlFor,
  side = "top",
  align = "start",
  showIcon = true
}: {
  text: string;
  children: ReactNode;
  className?: string;
  as?: "span" | "label";
  htmlFor?: string | undefined;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  showIcon?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<number | null>(null);
  const contentId = useId();

  const clearCloseTimer = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };

  const scheduleClose = () => {
    clearCloseTimer();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setOpen(false);
    }, 120);
  };

  useEffect(() => () => clearCloseTimer(), []);

  const onPointerEnter = (event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    clearCloseTimer();
    setOpen(true);
  };

  const onPointerLeave = (event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    scheduleClose();
  };

  const onClick = (event: MouseEvent) => {
    // Prevent toggling an enclosing <label>'s switch/checkbox when tapping the label text for its description.
    event.preventDefault();
    event.stopPropagation();
    clearCloseTimer();
    setOpen((current) => !current);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      clearCloseTimer();
      setOpen((current) => !current);
    }
  };

  const triggerClass = className ? `info-hint-trigger ${className}` : "info-hint-trigger";
  const triggerBody = (
    <>
      <span className="info-hint-label">{children}</span>
      {showIcon ? <Info size={13} className="info-hint-icon" aria-hidden="true" /> : null}
    </>
  );

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        {as === "label" ? (
          <label
            htmlFor={htmlFor}
            tabIndex={0}
            className={triggerClass}
            aria-describedby={open ? contentId : undefined}
            onPointerEnter={onPointerEnter}
            onPointerLeave={onPointerLeave}
            onFocus={() => {
              clearCloseTimer();
              setOpen(true);
            }}
            onBlur={scheduleClose}
            onClick={onClick}
            onKeyDown={onKeyDown}
          >
            {triggerBody}
          </label>
        ) : (
          <span
            role="button"
            tabIndex={0}
            className={triggerClass}
            aria-describedby={open ? contentId : undefined}
            onPointerEnter={onPointerEnter}
            onPointerLeave={onPointerLeave}
            onFocus={() => {
              clearCloseTimer();
              setOpen(true);
            }}
            onBlur={scheduleClose}
            onClick={onClick}
            onKeyDown={onKeyDown}
          >
            {triggerBody}
          </span>
        )}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          id={contentId}
          role="tooltip"
          className="info-hint-popover"
          side={side}
          align={align}
          sideOffset={6}
          collisionPadding={12}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onPointerEnter={onPointerEnter}
          onPointerLeave={onPointerLeave}
        >
          {text}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
