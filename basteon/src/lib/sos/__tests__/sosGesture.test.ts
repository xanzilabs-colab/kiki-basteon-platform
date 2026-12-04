import { describe, expect, it } from "vitest";
import { gestureReducer, medicalBubbleCenter, medicalBubblePosition, sosHoldProgress, type GestureEvent, type GestureState } from "../sosGesture";

const origin = { x: 10, y: 10 };
const bubble = { x: 150, y: 10 };
const reduce = (events: GestureEvent[]) => events.reduce(gestureReducer, { phase: "idle" } as GestureState);

describe("SOS gesture state machine", () => {
  it("places the Medical target to the right of a centered Android navigation button", () => {
    const position = medicalBubblePosition(
      { left: 168, right: 222, top: 780, bottom: 834, width: 54, height: 54 },
      { width: 390, height: 844 },
    );

    expect(position.left).toBeGreaterThanOrEqual(222);
    expect(position.left + 124).toBeLessThanOrEqual(378);
  });

  it("does not trigger SOS from a quick tap", () => {
    expect(reduce([{ kind: "down", pos: origin, at: 0 }, { kind: "up", pos: origin, bubble: null }]))
      .toEqual({ phase: "idle" });
  });

  it("does not trigger SOS from a hold shorter than two seconds", () => {
    expect(reduce([{ kind: "down", pos: origin, at: 0 }, { kind: "holdTimer" }, { kind: "up", pos: origin, bubble }]))
      .toEqual({ phase: "idle" });
  });

  it("activates SOS after a stationary two-second hold", () => {
    expect(reduce([
      { kind: "down", pos: origin, at: 0 },
      { kind: "holdTimer" },
      { kind: "sosHoldTimer" },
    ])).toEqual({ phase: "done", type: "sos", via: "hold_sos" });
  });

  it("fills the SOS hold indicator from zero to complete over exactly two seconds", () => {
    expect(sosHoldProgress(-100)).toBe(0);
    expect(sosHoldProgress(0)).toBe(0);
    expect(sosHoldProgress(1_000)).toBe(0.5);
    expect(sosHoldProgress(2_000)).toBe(1);
    expect(sosHoldProgress(2_500)).toBe(1);
  });

  it("enters the visible hold state while the SOS button remains pressed", () => {
    expect(reduce([{ kind: "down", pos: origin, at: 0 }, { kind: "holdTimer" }]))
      .toEqual({ phase: "holding", start: origin, pos: origin, armed: false });
  });

  it("selects Medical when release lands inside the bubble", () => {
    expect(reduce([{ kind: "down", pos: origin, at: 0 }, { kind: "holdTimer" }, { kind: "move", pos: bubble, bubble }, { kind: "up", pos: bubble, bubble }]))
      .toEqual({ phase: "done", type: "medical", via: "hold_slide" });
  });

  it("selects Medical for a held right swipe even if release misses the bubble center", () => {
    const start = { x: 100, y: 120 };
    const end = { x: 156, y: 126 };
    const distantBubble = { x: 250, y: 120 };

    expect(reduce([
      { kind: "down", pos: start, at: 0 },
      { kind: "holdTimer" },
      { kind: "move", pos: end, bubble: distantBubble },
      { kind: "up", pos: end, bubble: distantBubble },
    ])).toEqual({ phase: "done", type: "medical", via: "hold_slide" });
  });

  it("does not trigger SOS when the user slides left", () => {
    const start = { x: 100, y: 120 };
    const end = { x: 40, y: 120 };

    expect(reduce([
      { kind: "down", pos: start, at: 0 },
      { kind: "holdTimer" },
      { kind: "move", pos: end, bubble: null },
      { kind: "up", pos: end, bubble: null },
    ])).toEqual({ phase: "idle" });
  });

  it("does not let the SOS hold timer override an armed Medical swipe", () => {
    expect(reduce([
      { kind: "down", pos: origin, at: 0 },
      { kind: "holdTimer" },
      { kind: "move", pos: bubble, bubble },
      { kind: "sosHoldTimer" },
    ])).toEqual({ phase: "holding", start: origin, pos: bubble, armed: true });
  });

  it("recognizes a fast right swipe before the Medical bubble has rendered", () => {
    const anchor = { left: 0, right: 54, top: 780, bottom: 834, width: 54, height: 54 };
    const start = { x: 27, y: 807 };
    const target = medicalBubbleCenter(anchor, { width: 390, height: 844 });

    expect(reduce([
      { kind: "down", pos: start, at: 0 },
      { kind: "move", pos: target, bubble: target },
      { kind: "up", pos: target, bubble: target },
    ])).toEqual({ phase: "done", type: "medical", via: "hold_slide" });
  });

  it("promotes a quick drag beyond the tap slop to a hold", () => {
    expect(reduce([{ kind: "down", pos: origin, at: 0 }, { kind: "move", pos: bubble, bubble }, { kind: "up", pos: bubble, bubble }]))
      .toEqual({ phase: "done", type: "medical", via: "hold_slide" });
  });

  it("cancels a pointer that leaves while pressing", () => {
    expect(reduce([{ kind: "down", pos: origin, at: 0 }, { kind: "cancel" }])).toEqual({ phase: "idle" });
  });

  it("cancels pointer interruption without triggering either SOS flow", () => {
    expect(reduce([{ kind: "down", pos: origin, at: 0 }, { kind: "cancel" }]))
      .toEqual({ phase: "idle" });
    expect(reduce([{ kind: "down", pos: origin, at: 0 }, { kind: "holdTimer" }, { kind: "cancel" }]))
      .toEqual({ phase: "idle" });
    expect(reduce([{ kind: "down", pos: origin, at: 0 }, { kind: "holdTimer" }, { kind: "move", pos: bubble, bubble }, { kind: "cancel" }]))
      .toEqual({ phase: "idle" });
  });

  it("resets completed gestures to idle", () => {
    expect(reduce([{ kind: "down", pos: origin, at: 0 }, { kind: "up", pos: origin, bubble: null }, { kind: "reset" }]))
      .toEqual({ phase: "idle" });
  });
});