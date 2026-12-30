import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SyncStatus } from "drive-sync-protocol";
import {
  FaGoogleDrive,
  FaSyncAlt,
  FaExclamationTriangle,
  FaTimes,
  FaExternalLinkAlt,
  FaTrash,
} from "react-icons/fa";
import "./driveSyncModal.scss";
import {
  type ConflictContext,
  type ConflictResolution,
  DEFAULT_AUTO_SYNC_INTERVAL_MIN,
  DEFAULT_DRIVE_SYNC_PREFS,
  type DriveRemoteState,
  type DriveSyncPrefs,
  FolderUnavailableError,
  GOOGLE_CLIENT_ID,
  type InterruptedFirstBackupInfo,
  MAX_AUTO_SYNC_INTERVAL_MIN,
  MAX_MAX_BACKUPS,
  MIN_AUTO_SYNC_INTERVAL_MIN,
  MIN_MAX_BACKUPS,
  PersonalFolderMissingError,
  type SnapshotHistoryEntry,
  SnapshotUnavailableError,
  WriteAccessError,
  AuthRequiredError,
  createBookmarksDriveEngine,
  deleteDriveBackupVersions,
  getDriveSyncPrefs,
  getExtensionRedirectUrl,
  hasActiveDriveSession,
  inspectInterruptedFirstBackup,
  overwriteLatestBackup,
  repairInterruptedFirstBackup,
  saveDriveSyncPrefs,
  subscribeDriveSyncPrefs,
  subscribeRemoteDisconnect,
} from "../utils/driveSync";

export interface DriveSyncWidgetProps {
  /**
   * "card" renders the full Options page card with quick version settings + trigger + modal.
   * "modal" renders only the Drive Sync modal controlled by isOpen/onClose (lazy-loaded in Side Panel).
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

const MAX_VERSION_PRESETS = [1, 2, 3, 5, 10] as const;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function attachClosedByFallback(
  dialog: HTMLDialogElement,
  canClose: () => boolean
): () => void {
  if ("closedBy" in HTMLDialogElement.prototype) {
    return () => {};
  }

  const isOutside = (e: PointerEvent) => {
    const rect = dialog.getBoundingClientRect();
    return (
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom
    );
  };

  let pressedOutside = false;
  const onPointerDown = (e: PointerEvent) => {
    pressedOutside = isOutside(e);
  };
  const onPointerUp = (e: PointerEvent) => {
    if (pressedOutside && isOutside(e) && canClose()) {
      dialog.close();
    }
    pressedOutside = false;
  };

  dialog.addEventListener("pointerdown", onPointerDown);
  dialog.addEventListener("pointerup", onPointerUp);
  return () => {
    dialog.removeEventListener("pointerdown", onPointerDown);
    dialog.removeEventListener("pointerup", onPointerUp);
  };
}

interface InlinePromptOption {
  label: string;
  value: string;
  tone?: "primary" | "secondary" | "danger";
}

interface InlinePrompt {
  title: string;
  description: string;
  options: InlinePromptOption[];
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return fallback;
}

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
  const [prefs, setPrefs] = useState<DriveSyncPrefs>(DEFAULT_DRIVE_SYNC_PREFS);
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [maxBackupsDraft, setMaxBackupsDraft] = useState<string>(
    String(DEFAULT_DRIVE_SYNC_PREFS.maxBackups)
  );
  const [intervalDraft, setIntervalDraft] = useState<string>(
    String(DEFAULT_AUTO_SYNC_INTERVAL_MIN)
  );
  const [connected, setConnected] = useState(false);
  const [remote, setRemote] = useState<DriveRemoteState | null>(null);
  const [boundEngine, setBoundEngine] = useState<ReturnType<
    typeof createBookmarksDriveEngine
  > | null>(null);
  const [boundFolderId, setBoundFolderId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; isError: boolean } | null>(
    null
  );
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [showFolderForm, setShowFolderForm] = useState(false);
  const [folderInput, setFolderInput] = useState("");
  const [showReplacePersonal, setShowReplacePersonal] = useState(false);
  const [autoSyncPaused, setAutoSyncPaused] = useState<string>("");
  const [prompt, setPrompt] = useState<InlinePrompt | null>(null);

  const isOpen = variant === "modal" ? Boolean(controlledOpen) : internalOpen;

  const dialogRef = useRef<HTMLDialogElement>(null);
  const promptResolverRef = useRef<((value: string) => void) | null>(null);
  const autoTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const lastAttemptedBindRef = useRef<{
    engine: ReturnType<typeof createBookmarksDriveEngine>;
    folderId: string | null;
  } | null>(null);
  const prefsRef = useRef<DriveSyncPrefs>(prefs);
  prefsRef.current = prefs;
  const maxBackupsDraftRef = useRef(maxBackupsDraft);
  maxBackupsDraftRef.current = maxBackupsDraft;
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const remoteRef = useRef(remote);
  remoteRef.current = remote;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const canAutoSyncRef = useRef(canAutoSync);
  canAutoSyncRef.current = canAutoSync;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      promptResolverRef.current?.("cancel");
      promptResolverRef.current = null;
      if (autoTimerRef.current !== null) {
        window.clearTimeout(autoTimerRef.current);
      }
    };
  }, []);

  // Load and live-subscribe to shared Drive sync preferences across Options & Side Panel
  useEffect(() => {
    let active = true;
    getDriveSyncPrefs()
      .then((loaded) => {
        if (!active) return;
        setPrefs(loaded);
        setMaxBackupsDraft(String(loaded.maxBackups));
        setIntervalDraft(String(loaded.autoSyncIntervalMin));
      })
      .finally(() => {
        if (active) {
          setPrefsLoaded(true);
        }
      });
    const unsubscribe = subscribeDriveSyncPrefs((next) => {
      setPrefs(next);
      setMaxBackupsDraft(String(next.maxBackups));
      setIntervalDraft(String(next.autoSyncIntervalMin));
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const handleStatusChange = useCallback((nextStatus: SyncStatus) => {
    if (!mountedRef.current) return;
    setStatus(nextStatus);
    if (nextStatus !== "error") {
      setLastError(null);
    }
  }, []);

  const stableCanAutoSync = useCallback(
    () => (canAutoSyncRef.current ? canAutoSyncRef.current() : true),
    []
  );

  const engine = useMemo(
    () =>
      createBookmarksDriveEngine({
        maxBackups: prefs.maxBackups,
        canAutoSync: stableCanAutoSync,
        onStatusChange: handleStatusChange,
      }),
    [prefs.maxBackups, handleStatusChange, stableCanAutoSync]
  );

  const engineRef = useRef(engine);
  engineRef.current = engine;

  const destinationReady =
    connected &&
    Boolean(remote) &&
    boundEngine === engine &&
    boundFolderId === prefs.linkedFolderId;
  const destinationReadyRef = useRef(destinationReady);
  destinationReadyRef.current = destinationReady;

  const updatePrefs = useCallback(
    async (patch: Partial<DriveSyncPrefs>) => {
      try {
        const saved = await saveDriveSyncPrefs(patch);
        if (!mountedRef.current) return saved;
        setPrefs(saved);
        setMaxBackupsDraft(String(saved.maxBackups));
        setIntervalDraft(String(saved.autoSyncIntervalMin));
        return saved;
      } catch (err) {
        const msg = getErrorMessage(err, "Failed to save Drive sync settings.");
        setMessage({ text: msg, isError: true });
        setLastError(msg);
        onError?.(msg);
        return null;
      }
    },
    [onError]
  );

  const askInline = useCallback(
    (nextPrompt: InlinePrompt): Promise<string> => {
      if (!mountedRef.current || !isOpenRef.current) {
        return Promise.resolve("cancel");
      }
      if (promptResolverRef.current) {
        promptResolverRef.current("cancel");
        promptResolverRef.current = null;
      }
      setPrompt(nextPrompt);
      return new Promise((resolve) => {
        promptResolverRef.current = (value: string) => {
          promptResolverRef.current = null;
          if (mountedRef.current) {
            setPrompt(null);
          }
          resolve(value);
        };
      });
    },
    []
  );

  const resolvePrompt = useCallback((value: string) => {
    promptResolverRef.current?.(value);
  }, []);

  const handleClose = useCallback(() => {
    isOpenRef.current = false;
    if (promptResolverRef.current) {
      promptResolverRef.current("cancel");
      promptResolverRef.current = null;
    }
    setPrompt(null);
    if (variant === "modal") {
      controlledClose?.();
    } else {
      setInternalOpen(false);
    }
  }, [variant, controlledClose]);

  const handleSyncComplete = useCallback(
    (successText?: string, silent = false) => {
      setLastError(null);
      setShowReplacePersonal(false);
      setLastSyncedAt(new Date().toLocaleTimeString());
      if (successText && !silent) {
        setMessage({ text: successText, isError: false });
      }
      if (!silent) {
        onSyncComplete?.();
      }
    },
    [onSyncComplete]
  );

  const runTask = useCallback(
    async (fn: () => Promise<void>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setMessage(null);
      try {
        await fn();
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = getErrorMessage(
          err,
          "Google Drive sync encountered an error."
        );

        if (err instanceof AuthRequiredError || !engineRef.current.isAuthenticated()) {
          if (err instanceof AuthRequiredError) {
            void engineRef.current.disconnect(false);
          }
          setConnected(false);
          setRemote(null);
          setBoundEngine(null);
          setBoundFolderId(null);
          lastAttemptedBindRef.current = null;
        }
        if (err instanceof PersonalFolderMissingError && !engineRef.current.selectedFolderId) {
          setShowReplacePersonal(true);
        }
        if (err instanceof WriteAccessError) {
          setRemote((prev) =>
            prev ? { ...prev, canWrite: false, writeError: err.message } : prev
          );
        }
        if (err instanceof FolderUnavailableError) {
          setShowFolderForm(true);
          setFolderInput(
            engineRef.current.selectedFolderId ?? prefsRef.current.linkedFolderId ?? ""
          );
          if (
            engineRef.current.isAuthenticated() &&
            !engineRef.current.selectedFolderId
          ) {
            inspectInterruptedFirstBackup(engineRef.current)
              .then(async (info: InterruptedFirstBackupInfo | null) => {
                if (!info || !mountedRef.current || !isOpenRef.current) return;
                const choice = await askInline({
                  title: "Repair interrupted first backup?",
                  description: `Your Drive folder "${info.folderName}" has ${info.archives.length} uncommitted archive ${info.archives.length === 1 ? "file" : "files"} without a manifest.json, likely from an interrupted initial upload. Continuing moves ${info.archives.length === 1 ? "it" : "them"} to Drive Trash (still recoverable there) and uploads a clean Version 1 backup.`,
                  options: [
                    { label: "Cancel", value: "cancel", tone: "secondary" },
                    {
                      label: "Move to Trash & Retry Backup",
                      value: "repair",
                      tone: "primary",
                    },
                  ],
                });
                if (choice !== "repair" || !mountedRef.current) return;
                await runTask(async () => {
                  const activeEngine = engineRef.current;
                  await repairInterruptedFirstBackup(info, activeEngine);
                  const nextRemote = await activeEngine.fetchManifest();
                  if (!mountedRef.current) return;
                  setRemote(nextRemote);
                  setBoundEngine(activeEngine);
                  setBoundFolderId(prefsRef.current.linkedFolderId);
                  handleSyncComplete(
                    `Created clean backup Version ${nextRemote.manifest.rev}.`
                  );
                });
              })
              .catch(() => {
                // Keep standard FolderUnavailableError guidance if inspection fails.
              });
          }
        }
        if (err instanceof SnapshotUnavailableError && engineRef.current.isAuthenticated()) {
          engineRef.current
            .fetchManifest()
            .then((nextRemote) => {
              if (mountedRef.current) setRemote(nextRemote);
            })
            .catch(() => {});
        }

        setMessage({ text: msg, isError: true });
        setLastError(msg);
        onError?.(msg);
      } finally {
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    },
    [askInline, handleSyncComplete, onError]
  );

  const loadRemoteForEngine = useCallback(
    async (targetEngine = engineRef.current) => {
      const savedFolderId = prefsRef.current.linkedFolderId;
      let nextRemote: DriveRemoteState;
      if (savedFolderId) {
        try {
          nextRemote = await targetEngine.selectFolder(savedFolderId);
        } catch (err) {
          setShowFolderForm(true);
          setFolderInput(savedFolderId);
          throw err;
        }
      } else if (targetEngine.selectedFolderId) {
        nextRemote = await targetEngine.selectFolder(undefined);
      } else {
        nextRemote = await targetEngine.fetchManifest();
      }
      if (!mountedRef.current) return nextRemote;
      setRemote(nextRemote);
      setBoundEngine(targetEngine);
      setBoundFolderId(savedFolderId);
      setShowReplacePersonal(false);
      return nextRemote;
    },
    []
  );

  // Enforce Disconnect across all open extension views (Options and Side Panel)
  useEffect(() => {
    return subscribeRemoteDisconnect(GOOGLE_CLIENT_ID, () => {
      engineRef.current.disconnect(false, true);
      setConnected(false);
      setRemote(null);
      setBoundEngine(null);
      setBoundFolderId(null);
      lastAttemptedBindRef.current = null;
      setPrompt(null);
      promptResolverRef.current?.("cancel");
      promptResolverRef.current = null;
      setStatus("idle");
      setMessage(null);
    });
  }, []);

  // Reset failed bind memo when modal closes so reopening retries cleanly
  useEffect(() => {
    if (!isOpen && !destinationReadyRef.current) {
      lastAttemptedBindRef.current = null;
    }
  }, [isOpen]);

  // Silently rebind cached chrome.storage.session token and linked folder once prefs are loaded
  useEffect(() => {
    if (!prefsLoaded || busy) return;
    let cancelled = false;
    const targetFolderId = prefs.linkedFolderId;
    const alreadyAttempted =
      lastAttemptedBindRef.current?.engine === engine &&
      lastAttemptedBindRef.current?.folderId === targetFolderId;

    const syncSession = async () => {
      if (!isOpen && !connectedRef.current) return;
      if (engine.isAuthenticated()) {
        setConnected(true);
        const needsBind =
          boundEngine !== engine ||
          boundFolderId !== targetFolderId ||
          (isOpen && !remoteRef.current);
        if (needsBind && !alreadyAttempted) {
          lastAttemptedBindRef.current = { engine, folderId: targetFolderId };
          runTask(async () => {
            await loadRemoteForEngine(engine);
          });
        }
        return;
      }
      const active = await hasActiveDriveSession();
      if (cancelled || !active) {
        if (!cancelled && !engine.isAuthenticated()) {
          setConnected(false);
          setRemote(null);
          setBoundEngine(null);
          setBoundFolderId(null);
          lastAttemptedBindRef.current = null;
        }
        return;
      }
      if (busyRef.current || alreadyAttempted) return;
      lastAttemptedBindRef.current = { engine, folderId: targetFolderId };
      runTask(async () => {
        await engine.connect(false);
        if (!mountedRef.current || engineRef.current !== engine) return;
        setConnected(true);
        await loadRemoteForEngine(engine);
      });
    };
    syncSession();
    return () => {
      cancelled = true;
    };
  }, [
    prefsLoaded,
    engine,
    isOpen,
    prefs.linkedFolderId,
    busy,
    boundEngine,
    boundFolderId,
    loadRemoteForEngine,
    runTask,
  ]);

  // Open/close native modal <dialog>
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const detachFallback = attachClosedByFallback(
      dialog,
      () => !busyRef.current && !promptResolverRef.current
    );
    if (isOpen) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else {
      if (promptResolverRef.current) {
        promptResolverRef.current("cancel");
        promptResolverRef.current = null;
      }
      setPrompt(null);
      if (dialog.open) {
        dialog.close();
      }
    }

    return detachFallback;
  }, [isOpen]);

  const chooseConflict = useCallback(
    async (context: ConflictContext): Promise<ConflictResolution> => {
      if (remoteRef.current) {
        setRemote({
          ...remoteRef.current,
          canWrite: !context.writeError,
          writeError: context.writeError,
        });
      }
      const canWrite = !context.writeError;
      const options: InlinePromptOption[] = [
        { label: "Cancel", value: "abort", tone: "secondary" },
      ];
      if (canWrite) {
        options.push({
          label: "Keep local",
          value: "use-local",
          tone: "primary",
        });
      }
      if (context.remoteManifest.rev > 0) {
        options.push(
          { label: "Use Drive", value: "use-remote", tone: "secondary" },
          {
            label: "Download both",
            value: "download-both",
            tone: "secondary",
          }
        );
      }

      const detail =
        `Your last sync was Version ${context.localRev}. Drive is at Version ${context.remoteManifest.rev}. ` +
        (canWrite
          ? "Keeping local publishes your current bookmarks to Drive. "
          : `${context.writeError} `) +
        "Using Drive replaces local bookmarks.";

      const answer = await askInline({
        title: "Choose which version to keep",
        description: detail,
        options,
      });

      if (
        answer === "use-local" ||
        answer === "use-remote" ||
        answer === "download-both"
      ) {
        return answer;
      }
      return "abort";
    },
    [askInline]
  );

  const head = remote?.manifest.history[0] ?? null;
  const headIssue =
    head && remote?.unavailable ? remote.unavailable[head.fileId] : undefined;

  const handleConnect = () => {
    runTask(async () => {
      await engine.connect(true);
      setConnected(true);
      setAutoSyncPaused("");
      lastAttemptedBindRef.current = {
        engine,
        folderId: prefsRef.current.linkedFolderId,
      };
      const nextRemote = await loadRemoteForEngine(engine);
      setMessage({
        text: `Connected to ${nextRemote.folderName}.`,
        isError: false,
      });
    });
  };

  const handleDisconnect = () => {
    runTask(async () => {
      if (autoTimerRef.current !== null) {
        window.clearTimeout(autoTimerRef.current);
        autoTimerRef.current = null;
      }
      await engine.disconnect(false);
      setConnected(false);
      setRemote(null);
      setBoundEngine(null);
      setBoundFolderId(null);
      lastAttemptedBindRef.current = null;
      setShowFolderForm(false);
      setShowReplacePersonal(false);
      setPrompt(null);
      setMessage({
        text: "Disconnected. Your local bookmarks are unchanged.",
        isError: false,
      });
    });
  };

  const handleRefresh = () => {
    runTask(async () => {
      lastAttemptedBindRef.current = {
        engine,
        folderId: prefsRef.current.linkedFolderId,
      };
      const nextRemote = await loadRemoteForEngine(engine);
      setMessage({
        text: `Refreshed (${nextRemote.manifest.history.length} saved ${nextRemote.manifest.history.length === 1 ? "version" : "versions"}).`,
        isError: false,
      });
    });
  };

  const handleOpenFolder = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = folderInput.trim();
    if (!trimmed) return;
    runTask(async () => {
      const prevFolderId = engine.selectedFolderId;
      const nextRemote = await engine.selectFolder(trimmed);
      const saved = await updatePrefs({
        linkedFolderId: engine.selectedFolderId ?? nextRemote.folderId,
        linkedFolderName: nextRemote.folderName,
      });
      if (!saved) {
        await engine.selectFolder(prevFolderId).catch(() => {});
        return;
      }
      setRemote(nextRemote);
      setBoundEngine(engine);
      setBoundFolderId(saved.linkedFolderId);
      lastAttemptedBindRef.current = { engine, folderId: saved.linkedFolderId };
      setShowFolderForm(false);
      setShowReplacePersonal(false);
      setAutoSyncPaused("");
      setMessage({
        text: `Switched to "${nextRemote.folderName}". Local bookmarks are unchanged.`,
        isError: false,
      });
    });
  };

  const handleUseMyDrive = () => {
    runTask(async () => {
      const prevFolderId = engine.selectedFolderId;
      const nextRemote = await engine.selectFolder(undefined);
      const saved = await updatePrefs({
        linkedFolderId: null,
        linkedFolderName: null,
      });
      if (!saved) {
        await engine.selectFolder(prevFolderId).catch(() => {});
        return;
      }
      setRemote(nextRemote);
      setBoundEngine(engine);
      setBoundFolderId(null);
      lastAttemptedBindRef.current = { engine, folderId: null };
      setShowFolderForm(false);
      setShowReplacePersonal(false);
      setAutoSyncPaused("");
      setMessage({
        text: `Switched to My Drive folder "${nextRemote.folderName}".`,
        isError: false,
      });
    });
  };

  const handleReplaceMissingPersonalFolder = () => {
    runTask(async () => {
      const choice = await askInline({
        title: "Start a new personal backup folder?",
        description:
          "Restore the original folder from Drive Trash if possible. Continuing uploads your local bookmarks to a new folder with separate history.",
        options: [
          { label: "Cancel", value: "cancel", tone: "secondary" },
          {
            label: "Create & back up",
            value: "create",
            tone: "primary",
          },
        ],
      });
      if (choice !== "create") return;
      const hadLinkedFolder = prefsRef.current.linkedFolderId !== null;
      await engine.replaceMissingPersonalFolder();
      const saved = hadLinkedFolder
        ? await updatePrefs({ linkedFolderId: null, linkedFolderName: null })
        : null;
      const nextRemote = await engine.fetchManifest();
      setRemote(nextRemote);
      setBoundEngine(engine);
      if (!hadLinkedFolder || saved) {
        setBoundFolderId(null);
        lastAttemptedBindRef.current = { engine, folderId: null };
      } else {
        return;
      }
      setShowReplacePersonal(false);
      setShowFolderForm(false);
      handleSyncComplete("New personal backup folder created.");
    });
  };

  const executeBackupOrSync = useCallback(
    async (mode: "sync" | "backup", isScheduled = false) => {
      const currentRemote = remoteRef.current;
      const prevRev = currentRemote?.manifest.rev ?? 0;
      const currentPrefs = prefsRef.current;
      const currentHead = currentRemote?.manifest.history[0] ?? null;
      const currentHeadIssue =
        currentHead && currentRemote?.unavailable
          ? currentRemote.unavailable[currentHead.fileId]
          : undefined;
      let cancelled = false;
      const conflictHandler = isScheduled
        ? undefined
        : async (context: ConflictContext) => {
            const decision = await chooseConflict(context);
            cancelled = decision === "abort" || decision === "download-both";
            return decision;
          };

      let effectiveMaxBackups = currentPrefs.maxBackups;
      let activeEngine = engine;
      if (!isScheduled) {
        const trimmedDraft = maxBackupsDraftRef.current.trim();
        if (trimmedDraft) {
          const parsedDraft = Number(trimmedDraft);
          if (Number.isFinite(parsedDraft)) {
            const clampedDraft = Math.max(
              MIN_MAX_BACKUPS,
              Math.min(MAX_MAX_BACKUPS, Math.trunc(parsedDraft))
            );
            effectiveMaxBackups = clampedDraft;
            if (clampedDraft !== currentPrefs.maxBackups) {
              const saved = await updatePrefs({ maxBackups: clampedDraft });
              if (!saved) return;
              if (!currentPrefs.overwriteLatest) {
                activeEngine = createBookmarksDriveEngine({
                  maxBackups: clampedDraft,
                  canAutoSync: stableCanAutoSync,
                  onStatusChange: handleStatusChange,
                });
                await activeEngine.connect(false);
                if (saved.linkedFolderId) {
                  await activeEngine.selectFolder(saved.linkedFolderId);
                }
              }
            }
          }
        }
      }

      if (
        mode === "backup" &&
        !isScheduled &&
        currentHeadIssue &&
        currentRemote?.manifest.latestSnapshotId
      ) {
        const decision = await askInline({
          title: "Make a replacement backup?",
          description:
            "The latest Drive version is unavailable. Continuing publishes your current local bookmarks as a new version.",
          options: [
            { label: "Cancel", value: "cancel", tone: "secondary" },
            { label: "Back up local data", value: "replace", tone: "primary" },
          ],
        });
        if (decision !== "replace") return;
        await activeEngine.repairLatest(
          currentRemote.folderId,
          currentRemote.manifest.latestSnapshotId
        );
        const refreshed = await activeEngine.fetchManifest();
        setRemote(refreshed);
        setAutoSyncPaused("");
        handleSyncComplete(
          `Created replacement Version ${refreshed.manifest.rev}.`
        );
        return;
      }

      if (currentPrefs.overwriteLatest) {
        const result = await overwriteLatestBackup({
          engine: activeEngine,
          maxBackups: effectiveMaxBackups,
          expectedFolderId: isScheduled ? currentRemote?.folderId : undefined,
          auto: mode === "sync",
          onConflict: conflictHandler,
          onStatusChange: handleStatusChange,
        });
        if (result.cancelled || cancelled) {
          setMessage({ text: "Both versions were kept.", isError: false });
          return;
        }
        const refreshed = await activeEngine.fetchManifest();
        setRemote(refreshed);
        setAutoSyncPaused("");
        if (result.unchanged) {
          handleSyncComplete(
            `Drive is already up to date (Version ${result.manifest.rev}).`,
            isScheduled
          );
        } else if (result.restoredRemote) {
          handleSyncComplete(
            `Restored newer Version ${result.manifest.rev} from Drive.`
          );
        } else if (result.replacedRev === null) {
          handleSyncComplete(
            `Created backup Version ${result.manifest.rev}.`
          );
        } else {
          const trashNote =
            result.cleanupErrors > 0
              ? `; replaced Version ${result.replacedRev} (${result.cleanupErrors} cleanup ${result.cleanupErrors === 1 ? "error" : "errors"})`
              : `; replaced Version ${result.replacedRev} (moved to Drive Trash)`;
          handleSyncComplete(
            `Overwrote latest backup (now Version ${result.manifest.rev}${trashNote}).`
          );
        }
        return;
      }

      const manifest =
        mode === "sync"
          ? isScheduled && currentRemote
            ? await activeEngine.syncScheduled(currentRemote.folderId)
            : await activeEngine.sync(conflictHandler)
          : await activeEngine.push(false, conflictHandler);

      if (cancelled) {
        setMessage({ text: "Both versions were kept.", isError: false });
        return;
      }
      const refreshed = await activeEngine.fetchManifest();
      setRemote(refreshed);
      setAutoSyncPaused("");
      const unchanged = prevRev === manifest.rev;
      handleSyncComplete(
        unchanged
          ? `Drive is up to date (Version ${manifest.rev}).`
          : `Synced Version ${manifest.rev}.`,
        isScheduled && unchanged
      );
    },
    [
      askInline,
      chooseConflict,
      engine,
      handleStatusChange,
      handleSyncComplete,
      stableCanAutoSync,
      updatePrefs,
    ]
  );

  const handleRestore = (entry: SnapshotHistoryEntry) => {
    runTask(async () => {
      const choice = await askInline({
        title: `Restore Version ${entry.rev}?`,
        description:
          "This replaces your local bookmarks, including unsynced changes. Your Drive history stays intact.",
        options: [
          { label: "Cancel", value: "cancel", tone: "secondary" },
          {
            label: "Replace local data",
            value: "restore",
            tone: "primary",
          },
        ],
      });
      if (choice !== "restore") return;
      await engine.pull(entry.fileId);
      const refreshed = await engine.fetchManifest();
      setRemote(refreshed);
      if (entry.rev !== refreshed.manifest.rev) {
        setAutoSyncPaused(
          "Paused after historical restore. Use Sync now when ready."
        );
      } else {
        setAutoSyncPaused("");
      }
      handleSyncComplete(`Restored Version ${entry.rev} to this browser.`);
    });
  };

  const handleDeleteVersion = (entry: SnapshotHistoryEntry) => {
    runTask(async () => {
      const choice = await askInline({
        title: `Delete Version ${entry.rev}?`,
        description: `Removes Version ${entry.rev} from Drive history and moves its backup ZIP to Google Drive Trash.`,
        options: [
          { label: "Cancel", value: "cancel", tone: "secondary" },
          { label: "Move to Trash", value: "delete", tone: "danger" },
        ],
      });
      if (choice !== "delete") return;
      const result = await deleteDriveBackupVersions({
        engine,
        fileIds: [entry.fileId],
        onStatusChange: handleStatusChange,
      });
      const refreshed = await engine.fetchManifest();
      setRemote(refreshed);
      const msg =
        result.cleanupErrors > 0
          ? `Removed Version ${entry.rev} from history (${result.cleanupErrors} trash error).`
          : result.trashedCount === 0
            ? `Version ${entry.rev} was already removed from history.`
            : `Moved Version ${entry.rev} to Drive Trash.`;
      setMessage({ text: msg, isError: false });
    });
  };

  const handleTrimExcess = () => {
    const history = remoteRef.current?.manifest.history ?? [];
    const targetMax = prefsRef.current.maxBackups;
    const toRemove = history.slice(targetMax);
    if (toRemove.length === 0) return;

    runTask(async () => {
      const choice = await askInline({
        title: `Trim history to ${targetMax} ${targetMax === 1 ? "version" : "versions"}?`,
        description: `Removes ${toRemove.length} older ${toRemove.length === 1 ? "version" : "versions"} from history and moves ${toRemove.length === 1 ? "its ZIP" : "their ZIPs"} to Google Drive Trash. Your latest Version ${history[0].rev} stays intact.`,
        options: [
          { label: "Cancel", value: "cancel", tone: "secondary" },
          {
            label: `Trim ${toRemove.length} older`,
            value: "trim",
            tone: "danger",
          },
        ],
      });
      if (choice !== "trim") return;
      const result = await deleteDriveBackupVersions({
        engine,
        fileIds: toRemove.map((e) => e.fileId),
        onStatusChange: handleStatusChange,
      });
      const refreshed = await engine.fetchManifest();
      setRemote(refreshed);
      const msg =
        result.cleanupErrors > 0
          ? `Trimmed history to ${targetMax} (${result.cleanupErrors} cleanup ${result.cleanupErrors === 1 ? "error" : "errors"}).`
          : result.trashedCount === 0
            ? `History is already within ${targetMax} ${targetMax === 1 ? "version" : "versions"}.`
            : `Trimmed history to ${targetMax} (moved ${result.trashedCount} older ${result.trashedCount === 1 ? "version" : "versions"} to Drive Trash).`;
      setMessage({ text: msg, isError: false });
    });
  };

  // Optional scheduled auto-sync inside the widget when connected
  useEffect(() => {
    if (autoTimerRef.current !== null) {
      window.clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
    if (
      !destinationReady ||
      !prefs.autoSyncEnabled ||
      Boolean(autoSyncPaused) ||
      Boolean(headIssue)
    ) {
      return;
    }

    let disposed = false;
    const delayMs = prefs.autoSyncIntervalMin * 60_000;
    const scheduleNext = (ms: number) => {
      if (disposed) return;
      autoTimerRef.current = window.setTimeout(async () => {
        autoTimerRef.current = null;
        if (
          disposed ||
          !mountedRef.current ||
          !destinationReadyRef.current ||
          !connectedRef.current ||
          !prefsRef.current.autoSyncEnabled ||
          !remoteRef.current
        ) {
          return;
        }
        if (
          busyRef.current ||
          document.hidden ||
          !navigator.onLine ||
          !engineRef.current.canAutoSync
        ) {
          scheduleNext(30_000);
          return;
        }
        busyRef.current = true;
        setBusy(true);
        let succeeded = false;
        try {
          await executeBackupOrSync("sync", true);
          succeeded = true;
        } catch (err) {
          const msg = getErrorMessage(err, "Scheduled auto-sync paused.");
          if (err instanceof AuthRequiredError || !engineRef.current.isAuthenticated()) {
            if (err instanceof AuthRequiredError) {
              void engineRef.current.disconnect(false);
            }
            if (mountedRef.current) {
              setConnected(false);
              setRemote(null);
              setBoundEngine(null);
              setBoundFolderId(null);
              lastAttemptedBindRef.current = null;
            }
          }
          if (mountedRef.current) {
            setAutoSyncPaused("Paused. Review changes with Sync now.");
            setMessage({ text: msg, isError: true });
            setLastError(msg);
          }
          onError?.(msg);
        } finally {
          busyRef.current = false;
          if (mountedRef.current) {
            setBusy(false);
          }
          if (
            succeeded &&
            !disposed &&
            mountedRef.current &&
            destinationReadyRef.current &&
            connectedRef.current &&
            prefsRef.current.autoSyncEnabled &&
            remoteRef.current
          ) {
            const latestHead = remoteRef.current.manifest.history[0];
            const latestHeadIssue = latestHead
              ? remoteRef.current.unavailable?.[latestHead.fileId]
              : undefined;
            if (!latestHeadIssue) {
              scheduleNext(delayMs);
            }
          }
        }
      }, ms);
    };

    scheduleNext(delayMs);
    return () => {
      disposed = true;
      if (autoTimerRef.current !== null) {
        window.clearTimeout(autoTimerRef.current);
        autoTimerRef.current = null;
      }
    };
  }, [
    destinationReady,
    prefs.autoSyncEnabled,
    prefs.autoSyncIntervalMin,
    autoSyncPaused,
    headIssue,
    executeBackupOrSync,
    onError,
  ]);

  const commitMaxBackups = useCallback(
    (rawValue: string) => {
      if (!rawValue.trim()) {
        setMaxBackupsDraft(String(prefsRef.current.maxBackups));
        return;
      }
      const parsed = Number(rawValue);
      if (!Number.isFinite(parsed)) {
        setMaxBackupsDraft(String(prefsRef.current.maxBackups));
        return;
      }
      const clamped = Math.max(
        MIN_MAX_BACKUPS,
        Math.min(MAX_MAX_BACKUPS, Math.trunc(parsed))
      );
      setMaxBackupsDraft(String(clamped));
      if (clamped !== prefsRef.current.maxBackups) {
        updatePrefs({ maxBackups: clamped });
      }
    },
    [updatePrefs]
  );

  const commitInterval = useCallback(
    (rawValue: string) => {
      if (!rawValue.trim()) {
        setIntervalDraft(String(prefsRef.current.autoSyncIntervalMin));
        return;
      }
      const parsed = Number(rawValue);
      if (!Number.isFinite(parsed)) {
        setIntervalDraft(String(prefsRef.current.autoSyncIntervalMin));
        return;
      }
      const clamped = Math.max(
        MIN_AUTO_SYNC_INTERVAL_MIN,
        Math.min(MAX_AUTO_SYNC_INTERVAL_MIN, Math.trunc(parsed))
      );
      setIntervalDraft(String(clamped));
      if (clamped !== prefsRef.current.autoSyncIntervalMin) {
        updatePrefs({ autoSyncIntervalMin: clamped });
      }
    },
    [updatePrefs]
  );

  const redirectUrl = useMemo(() => getExtensionRedirectUrl(), []);
  const isConfigured = Boolean(GOOGLE_CLIENT_ID);
  const history = remote?.manifest.history ?? [];
  const excessCount = Math.max(0, history.length - prefs.maxBackups);
  const isBusyStatus =
    status !== "idle" && status !== "error" && status !== "conflict";

  const statusPillClass = !connected
    ? ""
    : status === "error"
      ? "is-error"
      : status === "conflict"
        ? "is-conflict"
        : isBusyStatus
          ? "is-busy"
          : "is-connected";

  const statusPillLabel = !connected
    ? "Disconnected"
    : status === "idle"
      ? "Connected"
      : STATUS_LABELS[status];

  const backupButtonLabel = headIssue
    ? "New backup"
    : prefs.overwriteLatest && history.length > 0
      ? "Overwrite latest"
      : "Back up";

  const renderVersionSettingsControls = (idPrefix: string) => (
    <>
      <label className="drive-toggle-row" htmlFor={`${idPrefix}-overwrite`}>
        <input
          id={`${idPrefix}-overwrite`}
          type="checkbox"
          checked={prefs.overwriteLatest}
          disabled={busy}
          onChange={(e) => updatePrefs({ overwriteLatest: e.target.checked })}
        />
        <span className="drive-toggle-copy">
          <strong>Overwrite most recent version</strong>
          <small>
            {prefs.overwriteLatest
              ? "Replaces your latest Drive backup instead of piling up versions. Older versions stay intact."
              : `Each backup adds a new version, keeping up to ${prefs.maxBackups} ${prefs.maxBackups === 1 ? "version" : "versions"}.`}
          </small>
        </span>
      </label>

      <div className="drive-max-versions-block">
        <div className="drive-max-versions-header">
          <label htmlFor={`${idPrefix}-max-versions`}>
            Max versions to keep
          </label>
        </div>
        <div className="drive-max-versions-controls">
          <div
            className="drive-preset-pills"
            role="group"
            aria-label="Quick version limit presets"
          >
            {MAX_VERSION_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                className={`drive-preset-pill ${prefs.maxBackups === preset ? "is-active" : ""}`}
                aria-pressed={prefs.maxBackups === preset}
                disabled={busy}
                onClick={() => {
                  setMaxBackupsDraft(String(preset));
                  updatePrefs({ maxBackups: preset });
                }}
              >
                {preset}
              </button>
            ))}
          </div>
          <input
            id={`${idPrefix}-max-versions`}
            type="number"
            className="drive-number-input"
            min={MIN_MAX_BACKUPS}
            max={MAX_MAX_BACKUPS}
            step={1}
            value={maxBackupsDraft}
            disabled={busy}
            aria-label="Custom maximum backup versions"
            onChange={(e) => setMaxBackupsDraft(e.target.value)}
            onBlur={(e) => commitMaxBackups(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitMaxBackups(e.currentTarget.value);
              }
            }}
          />
        </div>
      </div>
    </>
  );

  const modal = (
    <dialog
      ref={dialogRef}
      className="drive-sync-dialog"
      aria-labelledby="drive-modal-title"
      {...({ closedby: "any" } as any)}
      onCancel={(e) => {
        if (promptResolverRef.current) {
          e.preventDefault();
          resolvePrompt("cancel");
          return;
        }
        if (busy) {
          e.preventDefault();
        }
      }}
      onClose={() => {
        if (dialogRef.current) {
          dialogRef.current.returnValue = "";
        }
        handleClose();
      }}
    >
      <div className="drive-modal-header">
        <div className="drive-modal-title-group">
          <FaGoogleDrive className="drive-modal-icon" aria-hidden="true" />
          <h1 id="drive-modal-title">Google Drive Sync</h1>
        </div>
        <div className="drive-modal-header-right">
          <span
            className={`drive-modal-status-pill ${statusPillClass}`}
            role="status"
            aria-live="polite"
          >
            {statusPillLabel}
          </span>
          <button
            type="button"
            className="icon-btn"
            aria-label="Close Google Drive sync dialog"
            onClick={() => handleClose()}
          >
            <FaTimes aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="drive-modal-body">
        {!isConfigured && (
          <div className="drive-config-warning" role="note">
            <FaExclamationTriangle aria-hidden="true" />
            <div>
              <strong>
                Google OAuth Client ID not configured in this build.
              </strong>
              <p>
                Set <code>GOOGLE_CLIENT_ID</code> in <code>.env</code> or GitHub
                Actions secrets and rebuild.
                {redirectUrl && (
                  <>
                    {" "}
                    Redirect URI: <code>{redirectUrl}</code>
                  </>
                )}
              </p>
            </div>
          </div>
        )}

        {!connected ? (
          <>
            <div className="drive-signedout-box">
              <p>
                Back up your YouTube bookmarks privately in your own Google
                Drive. Connecting checks for existing backups before changing
                anything.
              </p>
              <button
                type="button"
                className="btn-primary"
                disabled={busy}
                onClick={handleConnect}
              >
                <FaGoogleDrive aria-hidden="true" />
                <span>{busy ? "Connecting…" : "Connect Google Drive"}</span>
              </button>
            </div>

            <div className="drive-panel drive-settings-panel">
              <span className="drive-settings-heading">Backup Preferences</span>
              {renderVersionSettingsControls(`${variant}-signedout`)}
            </div>
          </>
        ) : (
          <>
            {/* Destination panel */}
            <div className="drive-panel">
              <div className="drive-dest-row">
                <div className="drive-dest-meta">
                  {engine.accountEmail && (
                    <span className="drive-account-email">
                      {engine.accountEmail}
                    </span>
                  )}
                  <span className="drive-access-label">
                    {remote
                      ? `${engine.selectedFolderId ? "Linked folder" : "My Drive"} · ${remote.canWrite ? "Read and write" : "Read only"}`
                      : "Loading Drive folder…"}
                  </span>
                  {remote && (
                    <a
                      className="drive-folder-link"
                      href={`https://drive.google.com/drive/folders/${encodeURIComponent(remote.folderId)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <span>{remote.folderName}</span>
                      <FaExternalLinkAlt aria-hidden="true" />
                    </a>
                  )}
                </div>
                <button
                  type="button"
                  className="drive-text-btn"
                  disabled={busy}
                  onClick={() => {
                    setShowFolderForm((prev) => {
                      const next = !prev;
                      if (next) {
                        setFolderInput(
                          engine.selectedFolderId ?? prefs.linkedFolderId ?? ""
                        );
                      }
                      return next;
                    });
                  }}
                >
                  {showFolderForm ? "Cancel" : "Change folder"}
                </button>
              </div>

              {showFolderForm && (
                <form className="drive-folder-form" onSubmit={handleOpenFolder}>
                  <label htmlFor={`${variant}-folder-input`}>
                    Shared AppSync folder URL or ID
                  </label>
                  <input
                    id={`${variant}-folder-input`}
                    type="text"
                    value={folderInput}
                    onChange={(e) => setFolderInput(e.target.value)}
                    placeholder="https://drive.google.com/drive/folders/…"
                    autoComplete="off"
                    required
                    disabled={busy}
                  />
                  <span className="drive-folder-hint">
                    Switching loads history only. Sync continues using the same
                    local bookmarks.
                  </span>
                  <div className="drive-folder-actions">
                    <button
                      type="submit"
                      className="btn-primary"
                      disabled={busy}
                    >
                      Open folder
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={busy}
                      onClick={handleUseMyDrive}
                    >
                      Use My Drive
                    </button>
                  </div>
                  {showReplacePersonal && (
                    <button
                      type="button"
                      className="drive-text-btn"
                      disabled={busy}
                      onClick={handleReplaceMissingPersonalFolder}
                    >
                      Create a new personal backup folder
                    </button>
                  )}
                </form>
              )}
            </div>

            {/* Backup Version Settings */}
            <div className="drive-panel drive-settings-panel">
              <span className="drive-settings-heading">
                Version Retention &amp; Overwrite
              </span>
              {renderVersionSettingsControls(`${variant}-modal`)}

              {excessCount > 0 && remote?.canWrite && (
                <div className="drive-trim-banner" role="note">
                  <span>
                    Drive currently has <strong>{history.length}</strong>{" "}
                    versions (limit is {prefs.maxBackups}).
                  </span>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy || !destinationReady}
                    onClick={handleTrimExcess}
                  >
                    Trim to {prefs.maxBackups} now
                  </button>
                </div>
              )}

              <div className="drive-autosync-row">
                <label
                  className="drive-autosync-check"
                  htmlFor={`${variant}-autosync`}
                >
                  <input
                    id={`${variant}-autosync`}
                    type="checkbox"
                    checked={prefs.autoSyncEnabled}
                    disabled={busy || !destinationReady}
                    onChange={(e) => {
                      setAutoSyncPaused("");
                      updatePrefs({ autoSyncEnabled: e.target.checked });
                    }}
                  />
                  <span>Auto-sync</span>
                </label>
                <label
                  className="drive-autosync-interval"
                  htmlFor={`${variant}-autosync-interval`}
                >
                  <span>Every</span>
                  <input
                    id={`${variant}-autosync-interval`}
                    type="number"
                    className="drive-number-input"
                    min={MIN_AUTO_SYNC_INTERVAL_MIN}
                    max={MAX_AUTO_SYNC_INTERVAL_MIN}
                    step={1}
                    value={intervalDraft}
                    disabled={busy || !destinationReady}
                    aria-label="Auto-sync interval in minutes"
                    onChange={(e) => setIntervalDraft(e.target.value)}
                    onBlur={(e) => commitInterval(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitInterval(e.currentTarget.value);
                      }
                    }}
                  />
                  <span>min</span>
                </label>
              </div>
              <span className="drive-autosync-note">
                {autoSyncPaused
                  ? autoSyncPaused
                  : prefs.autoSyncEnabled
                    ? `Checks every ${prefs.autoSyncIntervalMin} min while this view is open and idle.`
                    : "Manual sync by default. Enable auto-sync to check every 5–300 minutes."}
              </span>
            </div>

            {/* Primary Actions */}
            <div className="drive-action-buttons">
              <button
                type="button"
                className="btn-primary"
                disabled={busy || !destinationReady || Boolean(headIssue)}
                onClick={() => runTask(() => executeBackupOrSync("sync"))}
              >
                Sync now
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || !destinationReady || !remote?.canWrite}
                onClick={() => runTask(() => executeBackupOrSync("backup"))}
              >
                {backupButtonLabel}
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || !destinationReady || !head || Boolean(headIssue)}
                onClick={() => head && handleRestore(head)}
              >
                Restore
              </button>
            </div>
          </>
        )}

        {(remote?.writeError || headIssue) && (
          <div className="drive-modal-warning" role="status">
            {[
              remote?.writeError,
              headIssue
                ? `Latest version unavailable: ${headIssue}. Check Drive Trash or restore an older version below.`
                : "",
            ]
              .filter(Boolean)
              .join(" ")}
          </div>
        )}

        {message && (
          <p
            className={`drive-modal-message ${message.isError ? "is-error" : ""}`}
            role={message.isError ? "alert" : "status"}
            aria-live="polite"
          >
            {message.text}
          </p>
        )}

        {prompt && (
          <div className="drive-inline-prompt" role="region" aria-label={prompt.title}>
            <h2>{prompt.title}</h2>
            <p>{prompt.description}</p>
            <div className="drive-inline-prompt-actions">
              {prompt.options.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={
                    opt.tone === "primary"
                      ? "btn-primary"
                      : opt.tone === "danger"
                        ? "btn-danger"
                        : "btn-secondary"
                  }
                  onClick={() => resolvePrompt(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {connected && (
          <section className="drive-history-section" aria-label="Version history">
            <div className="drive-history-header">
              <h2>
                Version history ({history.length} / max {prefs.maxBackups})
              </h2>
              <button
                type="button"
                className="drive-text-btn"
                disabled={busy}
                onClick={handleRefresh}
              >
                Refresh
              </button>
            </div>

            {history.length === 0 ? (
              <p className="drive-history-empty">
                No backups yet. Choose Back up to save Version 1.
              </p>
            ) : (
              <ul className="drive-history-list" role="list">
                {history.map((entry, idx) => {
                  const isLatest = idx === 0;
                  const issue = remote?.unavailable[entry.fileId];
                  return (
                    <li key={entry.fileId} className="drive-history-item">
                      <div className="drive-history-meta">
                        <div className="drive-history-title-row">
                          <strong>Version {entry.rev}</strong>
                          {isLatest && (
                            <span className="drive-latest-badge">Latest</span>
                          )}
                        </div>
                        <small className={issue ? "drive-history-unavailable" : undefined}>
                          {new Date(entry.createdAt).toLocaleString(undefined, {
                            dateStyle: "medium",
                            timeStyle: "short",
                          })}{" "}
                          · {formatBytes(entry.sizeBytes)} ZIP
                          {issue ? ` · ${issue}` : ""}
                        </small>
                      </div>
                      <div className="drive-history-item-actions">
                        <button
                          type="button"
                          className="btn-secondary drive-restore-btn"
                          disabled={busy || !destinationReady || Boolean(issue)}
                          aria-label={`Restore version ${entry.rev}`}
                          onClick={() => handleRestore(entry)}
                        >
                          {issue ? "Unavailable" : "Restore"}
                        </button>
                        {!isLatest && remote?.canWrite && (
                          <button
                            type="button"
                            className="icon-btn drive-delete-ver-btn"
                            disabled={busy || !destinationReady}
                            aria-label={`Move version ${entry.rev} to Drive Trash`}
                            title={`Move Version ${entry.rev} to Drive Trash`}
                            onClick={() => handleDeleteVersion(entry)}
                          >
                            <FaTrash aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}
      </div>

      <div className="drive-modal-footer">
        {connected ? (
          <button
            type="button"
            className="drive-text-btn"
            disabled={busy}
            onClick={handleDisconnect}
          >
            Disconnect
          </button>
        ) : (
          <span>{APP_PRIVACY_NOTE}</span>
        )}
        <span>{connected ? APP_PRIVACY_NOTE : "Uses drive.file scope"}</span>
      </div>
    </dialog>
  );

  if (variant === "modal") {
    return modal;
  }

  return (
    <div className="drive-sync-card">
      <div className="drive-sync-card-header">
        <div className="drive-sync-title-row">
          <FaGoogleDrive className="drive-icon" aria-hidden="true" />
          <div>
            <h2>Google Drive Sync</h2>
            <p className="drive-sync-subtitle">
              Choose how many versions to keep or overwrite your latest snapshot
              privately in your own Google Drive.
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

      <div className="drive-card-settings">
        <span className="drive-settings-heading">Backup Version Settings</span>
        {renderVersionSettingsControls("options-card")}
      </div>

      <div className="drive-sync-details">
        <p>
          <strong>What syncs:</strong> All saved YouTube videos, timestamps, and
          Markdown descriptions.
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

      {modal}
    </div>
  );
};

const APP_PRIVACY_NOTE = "Session token stays in browser memory";

export default DriveSyncWidget;
