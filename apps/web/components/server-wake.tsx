"use client";

import { useEffect, useState, type ReactElement } from "react";
import { API_URL } from "../lib/api";

export const SERVER_WAKE_MESSAGE = "Waking the server, up to 60 seconds.";

/** Pings /health with a 4s timeout and retries with backoff while the host is asleep. */
export function useServerWake(): boolean {
  const [waking, setWaking] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let waitTimer = 0;

    async function attempt(tryNumber: number): Promise<void> {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 4_000);
      try {
        const response = await fetch(`${API_URL}/health`, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error(`health ${response.status}`);
        if (!cancelled) setWaking(false);
      } catch {
        if (cancelled) return;
        setWaking(true);
        const delay = Math.min(8_000, 1_000 * 2 ** tryNumber);
        waitTimer = window.setTimeout(() => {
          void attempt(tryNumber + 1);
        }, delay);
      } finally {
        window.clearTimeout(timeout);
      }
    }

    void attempt(0);
    return () => {
      cancelled = true;
      window.clearTimeout(waitTimer);
    };
  }, []);

  return waking;
}

export function ServerWakeBanner(): ReactElement | null {
  const waking = useServerWake();
  if (!waking) return null;
  return <p className="banner" role="status">{SERVER_WAKE_MESSAGE}</p>;
}
