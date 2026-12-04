
import { SyncStatus } from "../hooks/useSyncStatus";

interface Props {
  sync: SyncStatus;
}

function formatTime(iso: string | null): string {
  if (!iso) return "Never";

  const d = new Date(iso);

  return d.toLocaleTimeString("en-PH", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function SyncBanner({ sync }: Props) {
  if (!sync) return null;

  const {
    isOnline,
    isSyncing,
    pendingCount,
    lastSyncedAt,
    lastError,
    manualSync,
  } = sync;

  const bgColor = isOnline ? "#F5F8F2" : "#FFF0E8";
  const borderColor = isOnline ? "#D8E5D0" : "#C0622A";
  const textColor = isOnline ? "#3B6B28" : "#C0622A";

  return (
    <div
      style={{
        background: bgColor,
        borderBottom: `1px solid ${borderColor}`,
        padding: "7px 16px",
        display: "flex",
        alignItems: "center",
        gap: 10,
        flexWrap: "wrap",
        position: "sticky",
        top: 0,
        zIndex: 100,
      }}
    >
      {/* Connection status */}
      <span
        style={{
          fontSize: 12,
          fontWeight: 700,
          color: textColor,
        }}
      >
        {isOnline ? "🟢 Online" : "🔴 Offline mode"}
      </span>

      {/* Pending writes */}
      {pendingCount > 0 && (
        <span
          style={{
            fontSize: 11,
            color: textColor,
            background: borderColor + "22",
            border: `1px solid ${borderColor}`,
            borderRadius: 5,
            padding: "2px 8px",
            fontWeight: 600,
          }}
        >
          {pendingCount} change{pendingCount > 1 ? "s" : ""} pending sync
        </span>
      )}

      {/* Syncing status */}
      {isSyncing && (
        <span
          style={{
            fontSize: 11,
            color: textColor,
            fontStyle: "italic",
          }}
        >
          ⏳ Syncing...
        </span>
      )}

      {/* Error message */}
      {lastError && (
        <span
          style={{
            fontSize: 11,
            color: "#C0622A",
            flex: 1,
          }}
        >
          ⚠ {lastError}
        </span>
      )}

      {/* Last synced */}
      <span
        style={{
          fontSize: 10,
          color: "#A09080",
          marginLeft: "auto",
        }}
      >
        Last synced: {formatTime(lastSyncedAt)}
      </span>

      {/* Always visible manual sync button */}
      <button
        type="button"
        onClick={() => void manualSync()}
        disabled={isSyncing || !isOnline}
        style={{
          padding: "6px 14px",
          background:
            isSyncing || !isOnline ? "#E0D0C0" : "#C0622A",
          border: "none",
          borderRadius: 6,
          color:
            isSyncing || !isOnline ? "#A09080" : "#FFFFFF",
          fontFamily: "'Barlow Condensed', sans-serif",
          fontWeight: 800,
          fontSize: 12,
          cursor:
            isSyncing || !isOnline ? "not-allowed" : "pointer",
          letterSpacing: "0.5px",
        }}
      >
        {isSyncing ? "Syncing..." : "↻ Sync Now"}
      </button>
    </div>
  );
}
