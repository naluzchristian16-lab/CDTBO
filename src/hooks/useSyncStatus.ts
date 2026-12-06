
import { useEffect, useRef, useState, useCallback } from "react";
import { useOnlineStatus } from "./useOnlineStatus";

import {
  pullFromFirebase,
  flushPendingWrites,
  startRealtimeListeners,
  stopRealtimeListeners,
} from "../db/syncEngine";

import {
  getAllPendingWrites,
  getAllPendingShiftSales,
  getLastSyncedAt,
  setLastSyncedAt,
} from "../db/localDb";

// Shift sales waiting to be recorded count as "unsynced" too.
async function countUnsynced(): Promise<number> {
  const [writes, sales] = await Promise.all([
    getAllPendingWrites(),
    getAllPendingShiftSales(),
  ]);
  return writes.length + sales.length;
}

export interface SyncStatus {
  isOnline: boolean;
  isSyncing: boolean;
  pendingCount: number;
  lastSyncedAt: string | null;
  lastError: string | null;
  manualSync: () => Promise<void>;
}

export function useSyncStatus(isAuthenticated: boolean): SyncStatus {
  const isOnline = useOnlineStatus();

  const [isSyncing, setIsSyncing] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [lastSyncedAt, setLastSyncedAtState] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  const prevOnlineRef = useRef<boolean | null>(null);

  const refreshPendingCount = useCallback(async () => {
    setPendingCount(await countUnsynced());
  }, []);

  const updateSyncTime = useCallback(async () => {
    const now = new Date().toISOString();

    await setLastSyncedAt(now);
    setLastSyncedAtState(now);
  }, []);

  // Initial local status
  useEffect(() => {
    let active = true;

    const loadStatus = async () => {
      try {
        const [unsynced, savedTime] = await Promise.all([
          countUnsynced(),
          getLastSyncedAt(),
        ]);

        if (active) {
          setPendingCount(unsynced);
          setLastSyncedAtState(savedTime);
        }
      } catch (err) {
        console.error("[SyncStatus] Failed to load status:", err);
      }
    };

    void loadStatus();

    return () => {
      active = false;
    };
  }, []);

  // Refresh pending count periodically
  useEffect(() => {
    const timer = setInterval(() => {
      void refreshPendingCount();
    }, 3000);

    return () => clearInterval(timer);
  }, [refreshPendingCount]);

  // Realtime listeners
  useEffect(() => {
    if (isOnline && isAuthenticated) {
      startRealtimeListeners();
    } else {
      stopRealtimeListeners();
    }

    return () => stopRealtimeListeners();
  }, [isOnline, isAuthenticated]);

  // Auto flush when connection returns
  useEffect(() => {
    const wasOffline = prevOnlineRef.current === false;
    prevOnlineRef.current = isOnline;

    if (isOnline && wasOffline && isAuthenticated) {
      void autoFlush();
    }

    async function autoFlush() {
      try {
        setIsSyncing(true);
        setLastError(null);

        const { failed } = await flushPendingWrites();

        if (failed > 0) {
          setLastError(`${failed} write(s) failed to sync — will retry.`);
        } else {
          await updateSyncTime();
        }

        await refreshPendingCount();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        setLastError(msg);
      } finally {
        setIsSyncing(false);
      }
    }
  }, [isOnline, isAuthenticated, refreshPendingCount, updateSyncTime]);

  // Initial pull after authentication
  useEffect(() => {
    if (!isOnline || !isAuthenticated) return;

    let cancelled = false;

    const initialPull = async () => {
      try {
        setIsSyncing(true);
        setLastError(null);

        // Send anything left over from an earlier offline session FIRST.
        // (Previously the queue was only flushed when the connection came back
        // during a session, so data queued before closing the app stayed
        // unsynced after the next start.)
        await flushPendingWrites();

        await pullFromFirebase();

        if (!cancelled) {
          await updateSyncTime();
          await refreshPendingCount();
        }
      } catch (err: unknown) {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : String(err);
          setLastError(msg);
        }
      } finally {
        if (!cancelled) {
          setIsSyncing(false);
        }
      }
    };

    void initialPull();

    return () => {
      cancelled = true;
    };
  }, [isOnline, isAuthenticated, refreshPendingCount, updateSyncTime]);

  // Retry the queue every 15 s while online. A write that failed because the
  // WiFi dropped for a moment is otherwise never retried until the next
  // reconnect event.
  useEffect(() => {
    if (!isOnline || !isAuthenticated) return;

    const timer = setInterval(() => {
      void (async () => {
        try {
          if ((await countUnsynced()) === 0) return;

          const { failed } = await flushPendingWrites();

          setLastError(
            failed > 0 ? `${failed} write(s) failed to sync — will retry.` : null
          );

          await refreshPendingCount();
        } catch (err: unknown) {
          console.error("[SyncStatus] Retry flush failed:", err);
        }
      })();
    }, 15_000);

    return () => clearInterval(timer);
  }, [isOnline, isAuthenticated, refreshPendingCount]);

  // Manual sync
  const manualSync = useCallback(async () => {
    if (!isOnline) {
      setLastError("You're offline — connect to a network first.");
      return;
    }

    if (!isAuthenticated) {
      setLastError("Please sign in before syncing.");
      return;
    }

    setIsSyncing(true);
    setLastError(null);

    try {
      const { failed } = await flushPendingWrites();

      await pullFromFirebase();

      if (failed > 0) {
        setLastError(`${failed} write(s) failed to sync — will retry.`);
      } else {
        await updateSyncTime();
      }

      await refreshPendingCount();

    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setLastError(msg);
    } finally {
      setIsSyncing(false);
    }
  }, [
    isOnline,
    isAuthenticated,
    refreshPendingCount,
    updateSyncTime,
  ]);

  return {
    isOnline,
    isSyncing,
    pendingCount,
    lastSyncedAt,
    lastError,
    manualSync,
  };
}
