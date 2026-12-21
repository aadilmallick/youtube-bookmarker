import React, { useCallback, useMemo, useState } from "react";
import { DriveSyncModal } from "drive-sync-protocol/react";
import type { SyncStatus } from "drive-sync-protocol";
import { FaGoogleDrive, FaSyncAlt, FaExclamationTriangle } from "react-icons/fa";
import {
  GOOGLE_CLIENT_ID,
  createBookmarksDriveEngine,
  getExtensionRedirectUrl,
} from "../utils/driveSync";

export interface DriveSyncWidgetProps {
  /**
   * "card" renders the full Options page card with trigger + status + modal.
   * "modal" renders only the DriveSyncModal controlled by isOpen/onClose (ideal for lazy loading in Side Panel).
   */
  variant?: "card" | "modal";
  isOpen?: boolean;
  onClose?: () => void;
  canAutoSync?: () => boolean;
  onSyncComplete?: () => void;
  onError?: (message: string) => void;
}

const STATUS_LABELS: Record<SyncStatus, string> = {
  idle: "Ready",
  authenticating: "Connecting…",
  checking: "Checking Drive…",
  hashing: "Hashing bookmarks…",
  uploading: "Uploading snapshot…",
  downloading: "Downloading snapshot…",
  conflict: "Conflict needs decision",
  error: "Sync error",
};

const DriveSyncWidget: React.FC<DriveSyncWidgetProps> = ({
  variant = "card",
  isOpen: controlledOpen,
  onClose: controlledClose,
  canAutoSync,
  onSyncComplete,
  onError,
}) => {
  const [internalOpen, setInternalOpen] = useState(false);
  const [status, setStatus] = useState<SyncStatus>("idle");
  const [lastError, setLastError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);

  const isOpen = variant === "modal" ? Boolean(controlledOpen) : internalOpen;

  const engine = useMemo(
    () =>
      createBookmarksDriveEngine({
        canAutoSync,
        onStatusChange: (nextStatus) => {
          setStatus(nextStatus);
          if (nextStatus !== "error") {
            setLastError(null);
          }
        },
      }),
    [canAutoSync]
  );

  const handleClose = useCallback(() => {
    if (variant === "modal") {
      controlledClose?.();
    } else {
      setInternalOpen(false);
    }
  }, [variant, controlledClose]);

  const handleSyncComplete = useCallback(() => {
    setLastError(null);
    setLastSyncedAt(new Date().toLocaleTimeString());
    onSyncComplete?.();
  }, [onSyncComplete]);

  const handleError = useCallback(
    (err: unknown) => {
      const message =
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "Google Drive sync encountered an error.";
      setLastError(message);
      onError?.(message);
    },
    [onError]
  );

  const redirectUrl = useMemo(() => getExtensionRedirectUrl(), []);
  const isConfigured = Boolean(GOOGLE_CLIENT_ID);

  if (variant === "modal") {
    return (
      <div
        className="drive-sync-host"
        style={{ ["--drive-sync-color" as any]: "rgb(141, 85, 193)" }}
      >
        <DriveSyncModal
          engine={engine}
          isOpen={isOpen}
          onClose={handleClose}
          appName="YouTube Bookmarker"
          defaultClientId={GOOGLE_CLIENT_ID || undefined}
          onSyncComplete={handleSyncComplete}
          onError={handleError}
        />
      </div>
    );
  }

  return (
    <div
      className="drive-sync-card"
      style={{ ["--drive-sync-color" as any]: "rgb(141, 85, 193)" }}
    >
      <div className="drive-sync-card-header">
        <div className="drive-sync-title-row">
          <FaGoogleDrive className="drive-icon" aria-hidden="true" />
          <div>
            <h2>Google Drive Sync</h2>
            <p className="drive-sync-subtitle">
              Versioned snapshots, conflict detection, and one-click manual sync
              stored privately in your own Google Drive.
            </p>
          </div>
        </div>
        <span className="badge-recommended">Recommended</span>
      </div>

      <div className="drive-sync-status-row" role="status" aria-live="polite">
        <span className={`status-pill status-${status}`}>
          {STATUS_LABELS[status]}
        </span>
        {lastSyncedAt && (
          <span className="status-meta">Last synced at {lastSyncedAt}</span>
        )}
      </div>

      {!isConfigured && (
        <div className="drive-config-warning" role="note">
          <FaExclamationTriangle aria-hidden="true" />
          <div>
            <strong>Google OAuth Client ID not configured in this build.</strong>
            <p>
              Set <code>GOOGLE_CLIENT_ID</code> (and optionally{" "}
              <code>GOOGLE_PICKER_API_KEY</code>) in <code>.env</code> or GitHub
              Actions secrets and rebuild.
              {redirectUrl && (
                <>
                  {" "}
                  Authorized redirect URI for this build:{" "}
                  <code>{redirectUrl}</code>
                </>
              )}
            </p>
          </div>
        </div>
      )}

      {lastError && (
        <p className="drive-sync-error" role="alert">
          {lastError}
        </p>
      )}

      <div className="drive-sync-details">
        <p>
          <strong>What syncs:</strong> All saved YouTube videos, timestamps, and
          descriptions.
        </p>
        <p>
          <strong>Stays local:</strong> Legacy GitHub Gist tokens and browser
          session state.
        </p>
      </div>

      <div className="drive-sync-actions">
        <button
          type="button"
          className="btn-primary drive-open-btn"
          onClick={() => setInternalOpen(true)}
        >
          <FaSyncAlt aria-hidden="true" />
          <span>Open Google Drive Sync</span>
        </button>
      </div>

      <DriveSyncModal
        engine={engine}
        isOpen={isOpen}
        onClose={handleClose}
        appName="YouTube Bookmarker"
        defaultClientId={GOOGLE_CLIENT_ID || undefined}
        onSyncComplete={handleSyncComplete}
        onError={handleError}
      />
    </div>
  );
};

export default DriveSyncWidget;
