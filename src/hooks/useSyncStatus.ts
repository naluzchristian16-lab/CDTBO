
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
  setLastSyncedAt,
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
  const [lastSyncedAt, setLastSyncedAtState] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  const prevOnlineRef = useRef<boolean | null>(null);

  const refreshPendingCount = useCallback(async () => {
    const writes = await getAllPendingWrites();
    setPendingCount(writes.length);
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
        const [writes, savedTime] = await Promise.all([
          getAllPendingWrites(),
          getLastSyncedAt(),
        ]);

        if (active) {
          setPendingCount(writes.length);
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

        const { flushed, failed } = await flushPendingWrites();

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
