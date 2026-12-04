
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
  getLastSyncedAt,
} from "../db/localDb";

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
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  const prevOnlineRef = useRef<boolean | null>(null);

  // Pending write count
  useEffect(() => {
    const refresh = async () => {
      const writes = await getAllPendingWrites();
      setPendingCount(writes.length);
    };

    refresh();
    const timer = setInterval(refresh, 5000);

    return () => clearInterval(timer);
  }, []);

  // Last successful sync
  useEffect(() => {
    getLastSyncedAt().then(val => setLastSyncedAt(val));
  }, []);

  // Real-time listeners only when authenticated and online
  useEffect(() => {
    if (isOnline && isAuthenticated) {
      startRealtimeListeners();
    } else {
      stopRealtimeListeners();
    }

    return () => stopRealtimeListeners();
  }, [isOnline, isAuthenticated]);

  // Auto-flush when connection returns
  useEffect(() => {
    const wasOffline = prevOnlineRef.current === false;
    prevOnlineRef.current = isOnline;

    if (isOnline && wasOffline && isAuthenticated) {
      void flush();
    }

    async function flush() {
      try {
        setIsSyncing(true);
        setLastError(null);

        const { flushed, failed } = await flushPendingWrites();

        if (failed > 0) {
          setLastError(`${failed} write(s) failed to sync — will retry.`);
        }

        if (flushed > 0) {
          const ts = new Date().toISOString();
          setLastSyncedAt(ts);
        }

        const writes = await getAllPendingWrites();
        setPendingCount(writes.length);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        setLastError(msg);
      } finally {
        setIsSyncing(false);
      }
    }
  }, [isOnline, isAuthenticated]);

  // Initial pull after authentication is ready
  useEffect(() => {
    if (!isOnline || !isAuthenticated) return;

    let cancelled = false;

    const initialPull = async () => {
      try {
        setIsSyncing(true);
        setLastError(null);

        await pullFromFirebase();

        if (!cancelled) {
          setLastSyncedAt(new Date().toISOString());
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
  }, [isOnline, isAuthenticated]);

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
      await pullFromFirebase();

      const { flushed, failed } = await flushPendingWrites();

      if (failed > 0) {
        setLastError(`${failed} write(s) failed to sync — will retry.`);
      }

      if (flushed > 0) {
        setLastSyncedAt(new Date().toISOString());
      }

      const writes = await getAllPendingWrites();
      setPendingCount(writes.length);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setLastError(msg);
    } finally {
      setIsSyncing(false);
    }
  }, [isOnline, isAuthenticated]);

  return {
    isOnline,
    isSyncing,
    pendingCount,
    lastSyncedAt,
    lastError,
    manualSync,
  };
}
