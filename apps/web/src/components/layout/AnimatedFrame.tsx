import { Component, createRef, type ReactNode } from "react";

interface Props { reading?: boolean; left: number; right: number; sidebarCollapsed: boolean; inspectorOpen: boolean; children: ReactNode; sidebarDuration?: number; inspectorDuration?: number }
interface Snapshot { positions: Map<Element, DOMRect>; exits: Array<{ element: HTMLElement; before: DOMRect }>; mainDuration: number }
const REGIONS = ".workspace-sidebar, .workspace-main, .inspector-panel";

/** Capture geometry and departing content before React applies the final layout. */
export class AnimatedFrame extends Component<Props, Record<string, never>, Snapshot | null> {
  private readonly frame = createRef<HTMLDivElement>();
  private animations: Animation[] = [];
  private ghosts: HTMLElement[] = [];
  private duration(element: Element, mainDuration: number) {
    return element.matches(".workspace-sidebar") ? this.props.sidebarDuration ?? 140
      : element.matches(".inspector-panel") ? this.props.inspectorDuration ?? 200 : mainDuration;
  }
  private stop() {
    for (const animation of this.animations) animation.cancel();
    for (const ghost of this.ghosts) ghost.remove();
    this.animations = []; this.ghosts = [];
  }
  override getSnapshotBeforeUpdate(previous: Props): Snapshot | null {
    if (previous.reading !== this.props.reading) return null;
    const mainDuration = Math.max(previous.sidebarCollapsed !== this.props.sidebarCollapsed ? this.props.sidebarDuration ?? 140 : 0,
      previous.inspectorOpen !== this.props.inspectorOpen ? this.props.inspectorDuration ?? 200 : 0);
    if (!mainDuration || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
    const positions = new Map([...this.frame.current!.children].filter(element => element.matches(REGIONS)).map(element => [element, element.getBoundingClientRect()]));
    const exits: Snapshot["exits"] = [];
    for (const [element, before] of positions) {
      if (this.duration(element, mainDuration) > 0 && ((element.matches(".workspace-sidebar") && this.props.left < previous.left)
        || (element.matches(".inspector-panel") && this.props.right < previous.right))) {
        const ghost = element.cloneNode(true) as HTMLElement;
        ghost.querySelectorAll("[id]").forEach(node => node.removeAttribute("id"));
        ghost.querySelectorAll(".modal-backdrop").forEach(node => node.remove());
        const embedded = element.querySelectorAll("iframe, video, audio");
        ghost.querySelectorAll("iframe, video, audio").forEach((node, index) => {
          const bounds = embedded[index]!.getBoundingClientRect(), placeholder = document.createElement("div");
          Object.assign(placeholder.style, { width: `${bounds.width}px`, height: `${bounds.height}px` });
          node.replaceWith(placeholder);
        });
        ghost.removeAttribute("id"); ghost.inert = true; ghost.setAttribute("aria-hidden", "true");
        Object.assign(ghost.style, { position: "fixed", top: `${before.top}px`, left: `${before.left}px`, width: `${before.width}px`, height: `${before.height}px`, pointerEvents: "none", zIndex: "4" });
        exits.push({ element: ghost, before });
      }
    }
    return { positions, exits, mainDuration };
  }
  override componentDidUpdate(previous: Props, _state: Record<string, never>, snapshot: Snapshot | null) {
    if (!snapshot) {
      if (previous.left !== this.props.left || previous.right !== this.props.right || previous.sidebarDuration !== this.props.sidebarDuration || previous.inspectorDuration !== this.props.inspectorDuration) this.stop();
      return;
    }
    this.stop();
    for (const element of [...this.frame.current!.children].filter(element => element.matches(REGIONS))) {
      const before = snapshot.positions.get(element), after = element.getBoundingClientRect();
      const duration = this.duration(element, snapshot.mainDuration);
      if (!duration || typeof element.animate !== "function") continue;
      const timing = { duration, easing: "cubic-bezier(.2,.7,.2,1)" };
      const offset = before ? before.left - after.left : 0;
      if (offset) this.animations.push(element.animate([{ transform: `translateX(${offset}px)` }, { transform: "translateX(0)" }], timing));
      if (element.matches(".workspace-sidebar, .inspector-panel") && after.width > (before?.width ?? 0)) {
        const delta = after.width - (before?.width ?? 0);
        const startClip = element.matches(".inspector-panel") ? `inset(0 0 0 ${delta}px)` : `inset(0 ${delta}px 0 0)`;
        this.animations.push(element.animate([{ clipPath: startClip, opacity: before ? 1 : 0 }, { clipPath: "inset(0 0 0 0)", opacity: 1 }], timing));
      }
    }
    for (const { element, before } of snapshot.exits) {
      if (typeof element.animate !== "function") continue;
      document.body.append(element); this.ghosts.push(element);
      const isInspector = element.matches(".inspector-panel");
      const remaining = isInspector ? this.props.right : this.props.left;
      const clipped = Math.max(0, before.width - remaining);
      const endClip = isInspector ? `inset(0 0 0 ${clipped}px)` : `inset(0 ${clipped}px 0 0)`;
      const timing = { duration: this.duration(element, snapshot.mainDuration), easing: "cubic-bezier(.2,.7,.2,1)" };
      const animation = element.animate([{ clipPath: "inset(0 0 0 0)", opacity: 1 }, { clipPath: endClip, opacity: 0 }], timing);
      this.animations.push(animation);
      void animation.finished.then(() => element.remove(), () => element.remove());
    }
  }
  override componentWillUnmount() { this.stop(); }
  override render() {
    const { left, right, sidebarCollapsed, inspectorOpen, children } = this.props;
    return <div ref={this.frame} className="app-frame" data-reading={this.props.reading || undefined}
      style={{ gridTemplateColumns: `${left}px minmax(0, 1fr) ${right}px` }}
      data-sidebar-collapsed={sidebarCollapsed || undefined} data-inspector-open={inspectorOpen || undefined}>{children}</div>;
  }
}
