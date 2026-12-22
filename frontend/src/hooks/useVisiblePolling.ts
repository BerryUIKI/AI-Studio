import { useEffect, useRef } from 'react';

/**
 * Run a poll only while the page is visible and never overlap in-flight calls.
 * Returning from a hidden state triggers an immediate refresh so displayed
 * status does not stay stale until the next interval.
 */
export function useVisiblePolling(task: () => void | Promise<void>, intervalMs: number) {
  const taskRef = useRef(task);
  taskRef.current = task;

  useEffect(() => {
    let running = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    const poll = async () => {
      if (running || (typeof document !== 'undefined' && document.hidden)) return;
      running = true;
      try {
        await taskRef.current();
      } finally {
        running = false;
      }
    };

    const start = () => {
      if (timer) return;
      timer = setInterval(() => { void poll(); }, intervalMs);
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        void poll();
        start();
      }
    };

    void poll();
    if (!(typeof document !== 'undefined' && document.hidden)) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [intervalMs]);
}
