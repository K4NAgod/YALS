import { useEffect, useRef } from 'react';

// usePolling runs `fn` immediately and then every `intervalMs` while the page is
// visible. Polling pauses in background tabs (no wasted requests) and resumes —
// with an immediate refresh — when the tab becomes visible again. The latest
// `fn` is always used without restarting the timer.
// Pass immediate=false when the caller already fetches on its own when its
// inputs change, to avoid a duplicate request on mount.
export function usePolling(fn: () => void, intervalMs: number, enabled = true, immediate = true) {
  const fnRef = useRef(fn);
  useEffect(() => {
    fnRef.current = fn;
  }, [fn]);

  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setInterval> | null = null;

    const start = (runNow: boolean) => {
      if (timer !== null) return;
      if (runNow) fnRef.current();
      timer = setInterval(() => fnRef.current(), intervalMs);
    };
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = () => {
      // Coming back to the tab: refresh right away, the data may be stale.
      if (document.visibilityState === 'visible') start(true);
      else stop();
    };

    if (document.visibilityState === 'visible') start(immediate);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [intervalMs, enabled, immediate]);
}
