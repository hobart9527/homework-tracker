"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Per-item pacing band (SCEN-VERB-01): each item targets the 20–30 second
 * window. The timer counts down from the band top and expires at zero; the
 * elapsed wall-clock time is recorded per item and reported for the
 * completion payload (`timeSpentMs`) and the process feedback.
 */
export const PACING_BAND_SECONDS = 30;

export const PACING_MIN_SECONDS = 20;
export const PACING_MAX_SECONDS = 30;

export type PacingTimer = {
  /** Seconds remaining in the band; 0 once expired. */
  secondsLeft: number;
  /** True once the band has elapsed. */
  expired: boolean;
  /** Milliseconds elapsed since the item started. */
  elapsedMs: number;
  /** Stop the clock (on answer/skip) and snapshot the spent time. */
  stop: () => number;
};

/**
 * Drives the countdown with a 250ms tick. The text updates stay; there is no
 * animated progress arc to disable, so `prefers-reduced-motion` needs no
 * special handling here — but the visual consumer must not add non-essential
 * animation on top (see PrepVerbalDrill).
 *
 * The `resetKey` (the item's ref id) restarts the clock whenever the item
 * changes: elapsed, expired, and the cached stop value all reset, so each
 * item starts at the band top and `stop()` returns that item's own fresh
 * elapsed time — never the previous item's.
 */
export function usePacingTimer(running: boolean, resetKey?: string): PacingTimer {
  const [secondsLeft, setSecondsLeft] = useState(PACING_BAND_SECONDS);
  const [expired, setExpired] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const startedAtRef = useRef<number | null>(null);
  const stoppedMsRef = useRef<number | null>(null);

  useEffect(() => {
    if (!running) return;
    startedAtRef.current = Date.now();
    stoppedMsRef.current = null;

    const tick = () => {
      if (startedAtRef.current == null) return;
      const elapsed = Date.now() - startedAtRef.current;
      setElapsedMs(elapsed);
      const left = Math.max(0, PACING_BAND_SECONDS - Math.floor(elapsed / 1000));
      setSecondsLeft(left);
      if (left === 0) {
        setExpired(true);
      }
    };

    tick();
    const interval = window.setInterval(tick, 250);
    return () => window.clearInterval(interval);
  }, [running]);

  // Item identity change: reset the clock even while still running. The
  // running effect above only re-runs when `running` flips, so the reset has
  // to restart the interval here as well.
  useEffect(() => {
    if (resetKey === undefined) return;
    setSecondsLeft(PACING_BAND_SECONDS);
    setExpired(false);
    setElapsedMs(0);
    stoppedMsRef.current = null;
    if (!running) {
      startedAtRef.current = null;
      return;
    }
    startedAtRef.current = Date.now();

    const tick = () => {
      if (startedAtRef.current == null) return;
      const elapsed = Date.now() - startedAtRef.current;
      setElapsedMs(elapsed);
      const left = Math.max(0, PACING_BAND_SECONDS - Math.floor(elapsed / 1000));
      setSecondsLeft(left);
      if (left === 0) {
        setExpired(true);
      }
    };

    tick();
    const interval = window.setInterval(tick, 250);
    return () => window.clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  const stop = useCallback(() => {
    if (stoppedMsRef.current != null) return stoppedMsRef.current;
    const base =
      startedAtRef.current != null ? Date.now() - startedAtRef.current : 0;
    const stopped = Math.max(0, Math.round(base));
    stoppedMsRef.current = stopped;
    setElapsedMs(stopped);
    setSecondsLeft(
      Math.max(0, PACING_BAND_SECONDS - Math.floor(stopped / 1000))
    );
    return stopped;
  }, []);

  return { secondsLeft, expired, elapsedMs, stop };
}
