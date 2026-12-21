import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DriveSyncModal } from "drive-sync-protocol/react";
import type { SyncStatus } from "drive-sync-protocol";
import { FaGoogleDrive, FaSyncAlt, FaExclamationTriangle } from "react-icons/fa";
import {
  DRIVE_APP_NAME,
  FolderUnavailableError,
  GOOGLE_CLIENT_ID,
  type InterruptedFirstBackupInfo,
  createBookmarksDriveEngine,
  getExtensionRedirectUrl,
  inspectInterruptedFirstBackup,
  repairInterruptedFirstBackup,
  subscribeRemoteDisconnect,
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
  const [repairCandidate, setRepairCandidate] =
    useState<InterruptedFirstBackupInfo | null>(null);
  const [repairing, setRepairing] = useState(false);
  const repairDialogRef = useRef<HTMLDialogElement>(null);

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

  // Enforce Disconnect across all open extension views (Options and Side Panel)
  // even if localStorage's session marker was already absent.
  useEffect(() => {
    return subscribeRemoteDisconnect(GOOGLE_CLIENT_ID, () => {
      engine.disconnect(false, true);
      setRepairCandidate(null);
      setStatus("idle");
      const sessionKey =
        "__drive_sync__:target:" +
        JSON.stringify([engine.clientId, engine.appName]) +
        ":session";
      try {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: sessionKey,
            newValue: null,
          })
        );
      } catch {
        // Ignore if StorageEvent construction is unsupported
      }
    });
  }, [engine]);

  // Open/close native repair confirmation dialog above <DriveSyncModal>
  useEffect(() => {
    const dialog = repairDialogRef.current;
    if (!dialog) return;
    if (repairCandidate) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [repairCandidate]);

  const handleClose = useCallback(() => {
    if (variant === "modal") {
      controlledClose?.();
    } else {
      setInternalOpen(false);
    }
  }, [variant, controlledClose]);

  const handleSyncComplete = useCallback(() => {
    setLastError(null);
    setRepairCandidate(null);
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

      if (
        err instanceof FolderUnavailableError &&
        engine.isAuthenticated() &&
        !engine.selectedFolderId
      ) {
        inspectInterruptedFirstBackup(engine)
          .then((info) => {
            if (info) {
              setRepairCandidate(info);
            }
          })
          .catch(() => {
            // Keep the standard FolderUnavailableError guidance if inspection fails
          });
      }
    },
    [engine, onError]
  );

  const handleConfirmRepair = async () => {
    if (!repairCandidate || repairing) return;
    setRepairing(true);
    try {
      await repairInterruptedFirstBackup(repairCandidate, engine);
      setRepairCandidate(null);
      handleSyncComplete();
      handleClose();
    } catch (err: unknown) {
      const message =
        err instanceof Error
          ? err.message
          : "Failed to repair interrupted first backup.";
      setLastError(message);
      onError?.(message);
      setRepairCandidate(null);
    } finally {
      setRepairing(false);
    }
  };

  const redirectUrl = useMemo(() => getExtensionRedirectUrl(), []);
  const isConfigured = Boolean(GOOGLE_CLIENT_ID);

  const repairDialog = (
    <dialog
      ref={repairDialogRef}
      className="drive-repair-dialog"
      aria-labelledby="drive-repair-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!repairing) setRepairCandidate(null);
      }}
      style={{
        maxWidth: "420px",
        width: "calc(100vw - 32px)",
        padding: "20px",
        borderRadius: "14px",
        border: "1px solid rgba(255,255,255,0.14)",
        background: "#1c1f26",
        color: "#f1f3f5",
        boxShadow: "0 20px 60px rgba(0,0,0,0.55)",
      }}
    >
      {repairCandidate && (
        <div>
          <h3
            id="drive-repair-title"
            style={{ margin: "0 0 8px", fontSize: "16px", fontWeight: 700 }}
          >
            Repair interrupted first backup?
          </h3>
          <p
            style={{
              margin: "0 0 12px",
              fontSize: "13px",
              lineHeight: 1.5,
              color: "#c5cbd6",
            }}
          >
            Your Drive folder <strong>{repairCandidate.folderName}</strong> has{" "}
            {repairCandidate.archives.length} uncommitted archive{" "}
            {repairCandidate.archives.length === 1 ? "file" : "files"} without a{" "}
            <code>manifest.json</code>, likely from an interrupted initial
            upload. Your local bookmarks are intact.
          </p>
          <p
            style={{
              margin: "0 0 16px",
              fontSize: "12px",
              lineHeight: 1.45,
              color: "#9aa3b2",
            }}
          >
            Continuing moves the uncommitted{" "}
            {repairCandidate.archives.length === 1 ? "archive" : "archives"} to
            Google Drive Trash (still recoverable there) and uploads a clean
            Version 1 backup from this browser.
          </p>
          <div
            style={{
              display: "flex",
              justifyContent: "flex-end",
              gap: "8px",
              flexWrap: "wrap",
            }}
          >
            <button
              type="button"
              className="btn-secondary"
              disabled={repairing}
              onClick={() => setRepairCandidate(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={repairing}
              onClick={handleConfirmRepair}
            >
              {repairing
                ? "Repairing & uploading…"
                : "Move to Trash & Retry Backup"}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );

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
          appName={DRIVE_APP_NAME}
          defaultClientId={GOOGLE_CLIENT_ID || undefined}
          onSyncComplete={handleSyncComplete}
          onError={handleError}
        />
        {repairDialog}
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
              Set <code>GOOGLE_CLIENT_ID</code> in <code>.env</code> or GitHub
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
        appName={DRIVE_APP_NAME}
        defaultClientId={GOOGLE_CLIENT_ID || undefined}
        onSyncComplete={handleSyncComplete}
        onError={handleError}
      />
      {repairDialog}
    </div>
  );
};

export default DriveSyncWidget;
