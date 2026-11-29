import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

const JUMP_SETTLE_FRAMES = 2;

export interface StickToBottom {
  ref: RefObject<HTMLDivElement | null>;
  /** True while the reader has scrolled away from the newest message. */
  detached: boolean;
  contentRef: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  /** Jump back to the newest message and re-arm auto-follow. */
  toBottom: (behavior?: ScrollBehavior) => void;
  /** Re-arm auto-follow without touching the scroll position yet. */
  reset: () => void;
  /** Schedule one layout pass after content and controls have rendered. */
  scheduleFollow: () => void;
}

/**
 * Keeps a scroller pinned to the newest content while the reader is at the
 * bottom, and stops fighting them the moment they scroll up — streaming tokens
 * must never yank the viewport away from something being read.
 */
export function useStickToBottom(
  deps: readonly unknown[], enabled: boolean,
  { initialFollowing = true, preservePosition = false, paused = false }: { initialFollowing?: boolean; preservePosition?: boolean; paused?: boolean } = {}
): StickToBottom {
  const ref = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const following = useRef(initialFollowing);
  const awaitingUpwardScroll = useRef(false);
  const dimensions = useRef({ height: 0, viewport: 0 });
  const smooth = useRef(false);
  const jumpFrames = useRef(0);
  const frame = useRef<number | null>(null);
  const previousScrollTop = useRef<number | null>(null);
  const [detached, setDetached] = useState(!initialFollowing);

  useLayoutEffect(() => {
    if (!paused) return;
    following.current = false;
    awaitingUpwardScroll.current = true;
    smooth.current = false;
    previousScrollTop.current = null;
    jumpFrames.current = 0;
    setDetached(true);
  }, [paused]);
  enabled = enabled && !paused;

  const reset = useCallback(() => {
    following.current = true;
    awaitingUpwardScroll.current = false;
    smooth.current = false;
    jumpFrames.current = 0;
    previousScrollTop.current = null;
    setDetached(false);
  }, []);

  const toBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const element = ref.current;
    following.current = true;
    awaitingUpwardScroll.current = false;
    setDetached(false);
    if (!element) return;
    smooth.current = behavior === "smooth";
    const height = element.scrollHeight;
    const viewport = element.clientHeight;
    const top = element.scrollTop;
    jumpFrames.current = 0;
    dimensions.current = { height, viewport };
    if (behavior === "smooth" && typeof element.scrollTo === "function") {
      previousScrollTop.current = top;
      element.scrollTo({ top: height, behavior });
    } else {
      const target = Math.max(0, height - viewport);
      jumpFrames.current = top !== target ? JUMP_SETTLE_FRAMES : 0;
      if (top !== target) element.scrollTop = target;
      previousScrollTop.current = target;
    }
  }, []);

  const syncLayout = useCallback(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    const viewport = element.clientHeight;
    if (!viewport) return;
    const height = element.scrollHeight;
    const top = element.scrollTop;
    const previous = dimensions.current;
    // A new chunk can arrive after the reader reaches the old bottom but before
    // the browser delivers their scroll event. Preserve that request to resume.
    const returnedToBottom = !awaitingUpwardScroll.current && previousScrollTop.current !== null &&
      top > previousScrollTop.current &&
      previous.height > previous.viewport && previous.viewport === viewport &&
      top >= previous.height - previous.viewport - 1;
    dimensions.current = { height, viewport };
    if (following.current || returnedToBottom) {
      if (!following.current) { following.current = true; setDetached(false); }
      smooth.current = false;
      const target = Math.max(0, height - viewport);
      if (top !== target) {
        // Rendering can briefly collapse and restore content before its queued
        // scroll event arrives. Settle layout jumps just like explicit jumps.
        jumpFrames.current = JUMP_SETTLE_FRAMES;
        element.scrollTop = target;
      }
      previousScrollTop.current = target;
    }
  }, [enabled]);

  const follow = useCallback(function follow() {
    if (!enabled || frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      syncLayout();
      if (jumpFrames.current > 0 && --jumpFrames.current > 0) follow();
    });
  }, [enabled, syncLayout]);

  const onScroll = useCallback(() => {
    const element = ref.current;
    if (!enabled || !element || !element.clientHeight) return;
    const previous = previousScrollTop.current;
    const resized = dimensions.current.height !== element.scrollHeight || dimensions.current.viewport !== element.clientHeight;
    const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight <= 1;
    const movedUp = previous !== null && element.scrollTop < previous;
    // Streaming can grow the content before a queued return-to-bottom scroll
    // event. Recognize the old bottom before overwriting its dimensions.
    const returnedToBottom = !awaitingUpwardScroll.current && previous !== null && element.scrollTop > previous &&
      dimensions.current.height > dimensions.current.viewport && dimensions.current.viewport === element.clientHeight &&
      element.scrollTop >= dimensions.current.height - dimensions.current.viewport - 1;
    previousScrollTop.current = element.scrollTop;
    dimensions.current = { height: element.scrollHeight, viewport: element.clientHeight };
    // A resize can emit a bottom scroll before the compositor applies the wheel.
    if (awaitingUpwardScroll.current) {
      if (!movedUp) return;
      awaitingUpwardScroll.current = false;
    }
    if (smooth.current && !(movedUp && !resized)) {
      if (atBottom) smooth.current = false;
      return;
    }
    smooth.current = false;
    if (returnedToBottom && !following.current) {
      following.current = true;
      setDetached(false);
    }
    // Compositor inertia can arrive even after scrollend. Settle an immediate
    // jump over two quiet frames; a new upward gesture still detaches at once.
    if (following.current && (resized || jumpFrames.current > 0 || (!atBottom && !movedUp))) {
      if (jumpFrames.current > 0) jumpFrames.current = JUMP_SETTLE_FRAMES;
      follow(); return;
    }
    const nextFollowing = !movedUp && atBottom;
    following.current = nextFollowing;
    setDetached(!nextFollowing);
  }, [enabled, follow]);

  useLayoutEffect(() => {
    follow();
    // The caller identifies content changes, including growth inside a capped scroll area.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ...deps]);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    element.dataset.stickScroll = "";
    if (preservePosition && !following.current && previousScrollTop.current !== null) {
      element.scrollTop = previousScrollTop.current;
    }
    dimensions.current = { height: element.scrollHeight, viewport: element.clientHeight };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(follow);
    observer?.observe(element);
    if (contentRef.current) observer?.observe(contentRef.current);
    const ownsInput = (event: Event) => event.target instanceof Element && event.target.closest("[data-stick-scroll]") === element;
    const pointerDown = (event: PointerEvent) => { if (ownsInput(event)) jumpFrames.current = 0; };
    const detach = () => {
      if (element.scrollHeight <= element.clientHeight) return;
      jumpFrames.current = 0;
      awaitingUpwardScroll.current = true;
      following.current = false;
      setDetached(true);
      if (smooth.current) {
        smooth.current = false;
        element.scrollTo({ top: element.scrollTop, behavior: "auto" });
      }
    };
    const wheel = (event: WheelEvent) => {
      if (!ownsInput(event)) return;
      if (event.deltaY < 0) detach();
      else if (event.deltaY > 0) awaitingUpwardScroll.current = false;
    };
    let touchStartY: number | undefined;
    let touchDetached = false;
    const touchStart = (event: TouchEvent) => {
      touchStartY = ownsInput(event) ? event.touches[0]?.clientY : undefined;
      touchDetached = false;
    };
    const touchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      if (touchStartY === undefined || y === undefined) return;
      if (!touchDetached && y - touchStartY > 6) {
        touchDetached = true;
        detach();
      } else if (y < touchStartY) {
        touchStartY = y;
        touchDetached = false;
      }
    };
    const viewportResize = () => {
      if (following.current) follow();
    };
    const key = (event: KeyboardEvent) => {
      if (!ownsInput(event) || (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]"))) return;
      if (["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey)) detach();
    };
    const scrollEnd = () => {
      if (!smooth.current) return;
      smooth.current = false;
      if (following.current) toBottom();
    };
    element.addEventListener("pointerdown", pointerDown, { passive: true });
    element.addEventListener("wheel", wheel, { passive: true });
    element.addEventListener("touchstart", touchStart, { passive: true });
    element.addEventListener("touchmove", touchMove, { passive: true });
    element.addEventListener("keydown", key);
    element.addEventListener("scrollend", scrollEnd);
    window.visualViewport?.addEventListener("resize", viewportResize);
    return () => {
      observer?.disconnect();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      jumpFrames.current = 0;
      delete element.dataset.stickScroll;
      element.removeEventListener("pointerdown", pointerDown);
      element.removeEventListener("wheel", wheel);
      element.removeEventListener("touchstart", touchStart);
      element.removeEventListener("touchmove", touchMove);
      element.removeEventListener("keydown", key);
      element.removeEventListener("scrollend", scrollEnd);
      window.visualViewport?.removeEventListener("resize", viewportResize);
    };
  }, [enabled, follow, preservePosition, toBottom]);

  useEffect(() => {
    if (!enabled) return;
    let anchor: Element | undefined;
    let anchorTop = 0;
    let wasFollowing = false;
    let anchoringFrame: number | null = null;
    let anchoringStyle: string | undefined;
    const restoreAnchoring = () => {
      anchoringFrame = null;
      if (ref.current && anchoringStyle !== undefined) ref.current.style.overflowAnchor = anchoringStyle;
      anchoringStyle = undefined;
    };
    const before = () => {
      const element = ref.current;
      if (!enabled || !element) return;
      if (anchoringFrame !== null) cancelAnimationFrame(anchoringFrame);
      anchoringStyle ??= element.style.overflowAnchor;
      // Native text-baseline anchoring can add another adjustment after our
      // paragraph offset is restored. Suppress it through the layout frames.
      element.style.overflowAnchor = "none";
      wasFollowing = following.current;
      const top = element.getBoundingClientRect().top;
      // Integer scroll positions can leave a subpixel sliver of the previous
      // paragraph visible. Anchor the paragraph being read, not that sliver.
      anchor = [...element.querySelectorAll(".msg-bubble, .markdown :is(p, li, h1, h2, h3, h4, pre, table), .process-reasoning > div, .reply-footer")].find((item) => item.getClientRects().length && item.getBoundingClientRect().bottom > top + 1);
      anchorTop = anchor?.getBoundingClientRect().top ?? 0;
    };
    const after = () => {
      const element = ref.current;
      if (!enabled || !element) return;
      const restorePosition = () => {
        if (wasFollowing) toBottom();
        else if (anchor?.isConnected) {
          element.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
          previousScrollTop.current = element.scrollTop;
        }
      };
      restorePosition();
      // Composer sizing and browser layout can settle after the typography
      // event. Keep the same paragraph offset through those layout frames.
      anchoringFrame = requestAnimationFrame(() => {
        restorePosition();
        anchoringFrame = requestAnimationFrame(() => {
          restorePosition();
          restoreAnchoring();
        });
      });
    };
    window.addEventListener("llm-chat:before-typography", before);
    window.addEventListener("llm-chat:after-typography", after);
    return () => {
      if (anchoringFrame !== null) cancelAnimationFrame(anchoringFrame);
      restoreAnchoring();
      window.removeEventListener("llm-chat:before-typography", before);
      window.removeEventListener("llm-chat:after-typography", after);
    };
  }, [enabled, toBottom]);

  return { ref, contentRef, detached, onScroll, toBottom, reset, scheduleFollow: follow };
}
