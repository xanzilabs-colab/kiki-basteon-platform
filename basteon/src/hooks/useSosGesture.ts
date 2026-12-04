"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, TouchEvent as ReactTouchEvent } from "react";
import { gestureReducer, HOLD_MS, SOS_HOLD_MS, sosHoldProgress as getSosHoldProgress, TAP_SLOP_PX, medicalBubbleCenter, type Point, type SosType, type SosVia, typeSourceFor } from "@/lib/sos/sosGesture";

type Selection = (type: SosType, source: ReturnType<typeof typeSourceFor>) => void;

export function useSosGesture(onSelect: Selection) {
  const [state, dispatch] = useReducer(gestureReducer, { phase: "idle" });
  const [holdProgress, setHoldProgress] = useState(0);
  const [sosHoldEligible, setSosHoldEligible] = useState(false);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const anchorRef = useRef<DOMRect | null>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number | null>(null);
  const sosHoldTimer = useRef<number | null>(null);
  const holdProgressFrame = useRef<number | null>(null);
  const pointerId = useRef<number | null>(null);
  const touchId = useRef<number | null>(null);
  const startPos = useRef<Point | null>(null);
  const lastPointerActivationAt = useRef(0);
  const handledDone = useRef(false);
  const selectRef = useRef(onSelect);
  selectRef.current = onSelect;

  const bubbleCenter = useCallback((): Point | null => {
    const rect = bubbleRef.current?.getBoundingClientRect();
    if (rect) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    const activeAnchor = anchorRef.current;
    if (!activeAnchor) return null;
    return medicalBubbleCenter(activeAnchor, { width: window.innerWidth, height: window.innerHeight });
  }, []);

  const clearTimer = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    if (sosHoldTimer.current !== null) window.clearTimeout(sosHoldTimer.current);
    sosHoldTimer.current = null;
    if (holdProgressFrame.current !== null) window.cancelAnimationFrame(holdProgressFrame.current);
    holdProgressFrame.current = null;
  }, []);

  const begin = useCallback((pos: Point, rect: DOMRect) => {
    lastPointerActivationAt.current = Date.now();
    startPos.current = pos;
    setHoldProgress(0);
    setSosHoldEligible(true);
    anchorRef.current = rect;
    setAnchor(rect);
    dispatch({ kind: "down", pos, at: Date.now() });
    clearTimer();
    const updateHoldProgress = () => {
      const progress = getSosHoldProgress(Date.now() - lastPointerActivationAt.current);
      setHoldProgress(progress);
      if (progress < 1) holdProgressFrame.current = window.requestAnimationFrame(updateHoldProgress);
      else holdProgressFrame.current = null;
    };
    holdProgressFrame.current = window.requestAnimationFrame(updateHoldProgress);
    timer.current = window.setTimeout(() => dispatch({ kind: "holdTimer" }), HOLD_MS);
    sosHoldTimer.current = window.setTimeout(() => dispatch({ kind: "sosHoldTimer" }), SOS_HOLD_MS);
  }, [clearTimer]);

  useEffect(() => {
    const cancelSosHoldOnMovement = (pos: Point) => {
      if (startPos.current && Math.hypot(pos.x - startPos.current.x, pos.y - startPos.current.y) > TAP_SLOP_PX) {
        if (sosHoldTimer.current !== null) window.clearTimeout(sosHoldTimer.current);
        sosHoldTimer.current = null;
        if (holdProgressFrame.current !== null) window.cancelAnimationFrame(holdProgressFrame.current);
        holdProgressFrame.current = null;
        setHoldProgress(0);
        setSosHoldEligible(false);
      }
    };
    const onPointerMove = (event: PointerEvent) => {
      if (pointerId.current !== event.pointerId) return;
      cancelSosHoldOnMovement({ x: event.clientX, y: event.clientY });
      dispatch({ kind: "move", pos: { x: event.clientX, y: event.clientY }, bubble: bubbleCenter() });
    };
    const onPointerUp = (event: PointerEvent) => {
      if (pointerId.current !== event.pointerId) return;
      pointerId.current = null;
      touchId.current = null;
      clearTimer();
      setHoldProgress(0);
      setSosHoldEligible(false);
      startPos.current = null;
      dispatch({ kind: "up", pos: { x: event.clientX, y: event.clientY }, bubble: bubbleCenter() });
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (pointerId.current !== event.pointerId) return;
      pointerId.current = null;
      if (touchId.current !== null) return;
      clearTimer();
      setHoldProgress(0);
      setSosHoldEligible(false);
      startPos.current = null;
      anchorRef.current = null;
      dispatch({ kind: "cancel" });
    };
    const onTouchMove = (event: TouchEvent) => {
      const touch = Array.from(event.touches).find((item) => item.identifier === touchId.current);
      if (!touch || pointerId.current !== null) return;
      event.preventDefault();
      cancelSosHoldOnMovement({ x: touch.clientX, y: touch.clientY });
      dispatch({
        kind: "move",
        pos: { x: touch.clientX, y: touch.clientY },
        bubble: bubbleCenter(),
      });
    };
    const onTouchEnd = (event: TouchEvent) => {
      const touch = Array.from(event.changedTouches).find((item) => item.identifier === touchId.current);
      if (!touch) return;
      touchId.current = null;
      if (pointerId.current !== null) return;
      clearTimer();
      setHoldProgress(0);
      setSosHoldEligible(false);
      startPos.current = null;
      dispatch({
        kind: "up",
        pos: { x: touch.clientX, y: touch.clientY },
        bubble: bubbleCenter(),
      });
    };
    const onTouchCancel = (event: TouchEvent) => {
      if (!Array.from(event.changedTouches).some((item) => item.identifier === touchId.current)) return;
      touchId.current = null;
      if (pointerId.current !== null) return;
      clearTimer();
      setHoldProgress(0);
      setSosHoldEligible(false);
      startPos.current = null;
      anchorRef.current = null;
      dispatch({ kind: "cancel" });
    };
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerCancel, true);
    window.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
    window.addEventListener("touchend", onTouchEnd, true);
    window.addEventListener("touchcancel", onTouchCancel, true);
    return () => {
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerCancel, true);
      window.removeEventListener("touchmove", onTouchMove, true);
      window.removeEventListener("touchend", onTouchEnd, true);
      window.removeEventListener("touchcancel", onTouchCancel, true);
    };
  }, [bubbleCenter, clearTimer]);

  const onPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (state.phase !== "idle") return;
    event.preventDefault();
    pointerId.current = event.pointerId;
    begin({ x: event.clientX, y: event.clientY }, event.currentTarget.getBoundingClientRect());
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Window-level pointer listeners keep the gesture working if capture is unavailable.
    }
  };

  const onTouchStart = (event: ReactTouchEvent<HTMLButtonElement>) => {
    if (!event.changedTouches.length) return;
    const touch = event.changedTouches[0];
    if (pointerId.current !== null) {
      touchId.current = touch.identifier;
      return;
    }
    if (state.phase !== "idle") return;
    event.preventDefault();
    touchId.current = touch.identifier;
    begin({ x: touch.clientX, y: touch.clientY }, event.currentTarget.getBoundingClientRect());
  };

  useEffect(() => () => clearTimer(), [clearTimer]);

  useEffect(() => {
    if (state.phase !== "done" || handledDone.current) return;
    handledDone.current = true;
    try {
      if (typeof navigator !== "undefined" && "vibrate" in navigator) navigator.vibrate([30, 40, 30]);
    } catch {
      // Haptics are best-effort.
    }
    selectRef.current(state.type, typeSourceFor(state.via));
    dispatch({ kind: "reset" });
    pointerId.current = null;
    touchId.current = null;
    startPos.current = null;
    anchorRef.current = null;
    setHoldProgress(0);
    setSosHoldEligible(false);
    clearTimer();
    setAnchor(null);
    handledDone.current = false;
  }, [state, clearTimer]);

  return {
    state,
    holdProgress,
    sosHoldEligible,
    anchor,
    bubbleRef,
    isPointerActivationRecent: () => Date.now() - lastPointerActivationAt.current < 1_000,
    buttonProps: { onPointerDown, onTouchStart },
    onContextMenu: (event: React.MouseEvent<HTMLButtonElement>) => event.preventDefault(),
  };
}