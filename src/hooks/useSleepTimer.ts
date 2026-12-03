import { useEffect, useCallback, useSyncExternalStore } from 'react';
import { SleepTimerState } from '../types/music';
import { audioEngine } from '../services/audioEngine';

const IDLE_SLEEP_TIMER_STATE: SleepTimerState = {
  isActive: false,
  totalDurationMinutes: 0,
  endTime: null,
  remainingSeconds: 0,
  isFading: false,
};

type Listener = () => void;

class SleepTimerStore {
  private state: SleepTimerState = IDLE_SLEEP_TIMER_STATE;
  private listeners = new Set<Listener>();
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private onEndCallbacks = new Set<() => void>();

  getSnapshot = (): SleepTimerState => {
    return this.state;
  };

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  registerOnEnd(callback?: () => void): () => void {
    if (!callback) return () => {};
    this.onEndCallbacks.add(callback);
    return () => {
      this.onEndCallbacks.delete(callback);
    };
  }

  private emit() {
    this.listeners.forEach((listener) => {
      try {
        listener();
      } catch {
        // ignore listener errors
      }
    });
  }

  private stopTicker() {
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  private ensureTicker() {
    if (this.intervalId !== null) return;
    this.intervalId = setInterval(() => {
      this.tick();
    }, 1000);
  }

  tick(now: number = Date.now()) {
    const currentEnd = this.state.endTime;
    if (!this.state.isActive || !currentEnd) {
      this.stopTicker();
      return;
    }

    const diffSecs = Math.max(0, Math.round((currentEnd - now) / 1000));

    if (diffSecs === 0) {
      audioEngine.pause();
      audioEngine.resetFadeMultiplier();
      this.stopTicker();
      this.state = IDLE_SLEEP_TIMER_STATE;
      this.emit();
      this.onEndCallbacks.forEach((cb) => {
        try {
          cb();
        } catch {
          // ignore
        }
      });
      return;
    }

    if (diffSecs <= 30) {
      const fadeRatio = Math.max(0, diffSecs / 30);
      audioEngine.setFadeMultiplier(fadeRatio);
      if (this.state.remainingSeconds !== diffSecs || !this.state.isFading) {
        this.state = {
          ...this.state,
          remainingSeconds: diffSecs,
          isFading: true,
        };
        this.emit();
      }
      return;
    }

    if (this.state.remainingSeconds !== diffSecs || this.state.isFading) {
      this.state = {
        ...this.state,
        remainingSeconds: diffSecs,
        isFading: false,
      };
      this.emit();
    }
  }

  start = (minutes: number) => {
    if (minutes <= 0) return;
    const now = Date.now();
    const durationMs = minutes * 60 * 1000;
    const end = now + durationMs;
    const totalSecs = Math.round(durationMs / 1000);

    audioEngine.resetFadeMultiplier();
    this.state = {
      isActive: true,
      totalDurationMinutes: minutes,
      endTime: end,
      remainingSeconds: totalSecs,
      isFading: false,
    };
    this.ensureTicker();
    this.emit();
  };

  cancel = () => {
    audioEngine.resetFadeMultiplier();
    this.stopTicker();
    if (!this.state.isActive && this.state.remainingSeconds === 0) return;
    this.state = IDLE_SLEEP_TIMER_STATE;
    this.emit();
  };

  extend = (additionalMinutes = 5) => {
    if (!this.state.isActive || !this.state.endTime) return;
    const newEndTime = this.state.endTime + additionalMinutes * 60 * 1000;
    const remaining = Math.max(0, Math.round((newEndTime - Date.now()) / 1000));

    if (remaining > 30) {
      audioEngine.resetFadeMultiplier();
    }

    this.state = {
      ...this.state,
      totalDurationMinutes: this.state.totalDurationMinutes + additionalMinutes,
      endTime: newEndTime,
      remainingSeconds: remaining,
      isFading: remaining <= 30,
    };
    this.ensureTicker();
    this.emit();
  };
}

export const sleepTimerStore = new SleepTimerStore();

export const startSleepTimer = sleepTimerStore.start;
export const cancelSleepTimer = sleepTimerStore.cancel;
export const extendSleepTimer = sleepTimerStore.extend;

export function useSleepTimerState(): SleepTimerState {
  return useSyncExternalStore(
    sleepTimerStore.subscribe,
    sleepTimerStore.getSnapshot,
    sleepTimerStore.getSnapshot
  );
}

/**
 * Isolated sleep timer hook backed by module-level sleepTimerStore.
 * Components needing controls without 1Hz re-renders can call
 * startSleepTimer / cancelSleepTimer / extendSleepTimer directly, while
 * countdown UI subscribes via useSleepTimerState().
 */
export function useSleepTimer(onTimerEnd?: () => void) {
  const timerState = useSleepTimerState();

  useEffect(() => {
    return sleepTimerStore.registerOnEnd(onTimerEnd);
  }, [onTimerEnd]);

  const startTimer = useCallback((minutes: number) => {
    sleepTimerStore.start(minutes);
  }, []);

  const cancelTimer = useCallback(() => {
    sleepTimerStore.cancel();
  }, []);

  const extendTimer = useCallback((additionalMinutes = 5) => {
    sleepTimerStore.extend(additionalMinutes);
  }, []);

  return {
    timerState,
    startTimer,
    cancelTimer,
    extendTimer,
  };
}
