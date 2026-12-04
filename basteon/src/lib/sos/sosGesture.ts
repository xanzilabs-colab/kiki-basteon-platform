export type SosType = "sos" | "medical";
export type SosVia = "tap" | "hold_slide" | "hold_sos";

export const HOLD_MS = 300;
export const SOS_HOLD_MS = 2_000;
export const TAP_SLOP_PX = 12;
export const ARM_RADIUS_PX = 64;
export const MEDICAL_BUBBLE_SIZE_PX = 124;
export const MEDICAL_BUBBLE_GAP_PX = 20;
export const MEDICAL_SWIPE_MIN_PX = 48;

export function sosHoldProgress(elapsedMs: number): number {
  return Math.min(1, Math.max(0, elapsedMs / SOS_HOLD_MS));
}

export type Point = { x: number; y: number };
export type GestureAnchor = Pick<DOMRect, "left" | "right" | "top" | "bottom" | "width" | "height">;

export function medicalBubblePosition(anchor: GestureAnchor, viewport: { width: number; height: number }) {
  const maxLeft = Math.max(12, viewport.width - MEDICAL_BUBBLE_SIZE_PX - 12);

  return {
    left: Math.min(maxLeft, Math.max(12, anchor.right + MEDICAL_BUBBLE_GAP_PX)),
    top: Math.min(
      Math.max(12, anchor.top + (anchor.height - MEDICAL_BUBBLE_SIZE_PX) / 2),
      Math.max(12, viewport.height - MEDICAL_BUBBLE_SIZE_PX - 12),
    ),
  };
}

export function medicalBubbleCenter(anchor: GestureAnchor, viewport: { width: number; height: number }): Point {
  const { left, top } = medicalBubblePosition(anchor, viewport);
  const halfSize = MEDICAL_BUBBLE_SIZE_PX / 2;
  return { x: left + halfSize, y: top + halfSize };
}

export type GestureState =
  | { phase: "idle" }
  | { phase: "pressing"; start: Point; at: number }
  | { phase: "holding"; start: Point; pos: Point; armed: boolean }
  | { phase: "done"; type: SosType; via: SosVia };

export type GestureEvent =
  | { kind: "down"; pos: Point; at: number }
  | { kind: "holdTimer" }
  | { kind: "sosHoldTimer" }
  | { kind: "move"; pos: Point; bubble: Point | null }
  | { kind: "up"; pos: Point; bubble: Point | null }
  | { kind: "cancel" }
  | { kind: "reset" };

const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
export const isArmed = (pos: Point, bubble: Point | null) =>
  !!bubble && dist(pos, bubble) <= ARM_RADIUS_PX;

export const isMedicalSlide = (start: Point, pos: Point, bubble: Point | null) =>
  isArmed(pos, bubble) ||
  (pos.x - start.x >= MEDICAL_SWIPE_MIN_PX && Math.abs(pos.y - start.y) <= ARM_RADIUS_PX);

export function gestureReducer(s: GestureState, e: GestureEvent): GestureState {
  switch (e.kind) {
    case "reset":
      return { phase: "idle" };

    case "down":
      return s.phase === "idle" ? { phase: "pressing", start: e.pos, at: e.at } : s;

    case "holdTimer":
      return s.phase === "pressing"
        ? { phase: "holding", start: s.start, pos: s.start, armed: false }
        : s;

    case "sosHoldTimer":
      return s.phase === "holding" && !s.armed
        ? { phase: "done", type: "sos", via: "hold_sos" }
        : s;

    case "move":
      if (s.phase === "pressing") {
        return dist(s.start, e.pos) > TAP_SLOP_PX
          ? { phase: "holding", start: s.start, pos: e.pos, armed: isMedicalSlide(s.start, e.pos, e.bubble) }
          : s;
      }
      if (s.phase === "holding") return { ...s, pos: e.pos, armed: isMedicalSlide(s.start, e.pos, e.bubble) };
      return s;

    case "up":
      if (s.phase === "pressing") return { phase: "idle" };
      if (s.phase === "holding") {
        return isMedicalSlide(s.start, e.pos, e.bubble)
          ? { phase: "done", type: "medical", via: "hold_slide" }
          : { phase: "idle" };
      }
      return s;

    case "cancel":
      return { phase: "idle" };

    default:
      return s;
  }
}

export const typeSourceFor = (via: SosVia): "tap" | "hold_slide" =>
  via === "hold_slide" ? "hold_slide" : "tap";