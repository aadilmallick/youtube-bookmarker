import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./options.scss";
import { ToastContainer, toast } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";
import {
  Video,
  getSync,
  storeSync,
  defaultSyncOptions,
  getSyncBookmarks,
} from "../utils/storage";
import { uploadToGist, downloadFromGist } from "../utils/gistSync";
import { parseBookmarksPayload } from "../utils/driveSync";
import DriveSyncWidget from "../components/DriveSyncWidget";
import {
  FaBookmark,
  FaCopy,
  FaDownload,
  FaUpload,
  FaFileImport,
  FaGithub,
  FaExternalLinkAlt,
  FaExclamationTriangle,
  FaTimes,
  FaSave,
} from "react-icons/fa";

interface SyncOptions {
  gistId: string;
  gistToken: string;
}

type ConfirmAction =
  | { kind: "gist-upload" }
  | { kind: "gist-download" }
  | { kind: "json-import"; videos: Video[]; fileName: string };

const GIST_FILENAME = "youtube-bookmarks.json";

const App: React.FC = () => {
  const [gistId, setGistId] = useState("");
  const [gistToken, setGistToken] = useState("");
  const [loading, setLoading] = useState(false);
  const [bookmarkSummary, setBookmarkSummary] = useState<{
    videos: number;
    timestamps: number;
  }>({ videos: 0, timestamps: 0 });
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);

  const confirmDialogRef = useRef<HTMLDialogElement>(null);
  const confirmCancelBtnRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const refreshBookmarkCounts = useCallback(async () => {
    try {
      const videos = await getSyncBookmarks();
      const timestamps = videos.reduce((sum, v) => sum + v.timestamps.length, 0);
      setBookmarkSummary({ videos: videos.length, timestamps });
    } catch {
      // Ignore count fetch error
    }
  }, []);

  useEffect(() => {
    getSync(["options"]).then((data) => {
      const opts = (data.options || defaultSyncOptions.options) as SyncOptions;
      setGistId(opts.gistId || "");
      setGistToken(opts.gistToken || "");
    });
    refreshBookmarkCounts();

    const handleStorageChange = (
      changes: { [key: string]: chrome.storage.StorageChange },
      areaName: string
    ) => {
      if (areaName === "local" && changes.videos) {
        refreshBookmarkCounts();
      }
    };

    if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
      chrome.storage.onChanged.addListener(handleStorageChange);
      return () => chrome.storage.onChanged.removeListener(handleStorageChange);
    }
  }, [refreshBookmarkCounts]);

  useEffect(() => {
    const dialog = confirmDialogRef.current;
    if (!dialog) return;

    if (confirmAction) {
      if (!dialog.open) dialog.showModal();
      requestAnimationFrame(() => confirmCancelBtnRef.current?.focus());
    } else if (dialog.open) {
      dialog.close();
    }
  }, [confirmAction]);

  const saveGistOptions = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      await storeSync({ options: { gistId: gistId.trim(), gistToken: gistToken.trim() } });
      toast.success("GitHub Gist options saved.");
    } catch (err: any) {
      toast.error("Failed to save options: " + err.message);
    } finally {
      setLoading(false);
    }
  };

  const executeGistUpload = async () => {
    setLoading(true);
    try {
      if (!gistId.trim() || !gistToken.trim()) {
        throw new Error("Gist ID and GitHub Access Token are required.");
      }
      const videos = await getSyncBookmarks();
      await uploadToGist({
        gistId: gistId.trim(),
        filename: GIST_FILENAME,
        content: JSON.stringify(videos, null, 2),
        token: gistToken.trim(),
      });
      toast.success("Bookmarks uploaded to GitHub Gist.");
    } catch (err: any) {
      toast.error("Upload failed: " + err.message);
    } finally {
      setLoading(false);
    }
  };

  const executeGistDownload = async () => {
    setLoading(true);
    try {
      if (!gistId.trim() || !gistToken.trim()) {
        throw new Error("Gist ID and GitHub Access Token are required.");
      }
      const content = await downloadFromGist({
        gistId: gistId.trim(),
        filename: GIST_FILENAME,
        token: gistToken.trim(),
      });
      const parsed = parseBookmarksPayload(JSON.parse(content));
      await storeSync({ videos: parsed });
      await refreshBookmarkCounts();
      toast.success("Bookmarks downloaded from GitHub Gist.");
    } catch (err: any) {
      toast.error("Download failed: " + err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleCopyJson = async () => {
    try {
      const videos = await getSyncBookmarks();
      await navigator.clipboard.writeText(JSON.stringify(videos, null, 2));
      toast.success("Copied all bookmarks as JSON!");
    } catch (err: any) {
      toast.error("Copy failed: " + err.message);
    }
  };

  const handleDownloadJson = async () => {
    try {
      const videos = await getSyncBookmarks();
      const blob = new Blob([JSON.stringify(videos, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "youtube-bookmarks.json";
      a.click();
      URL.revokeObjectURL(url);
      toast.success("Downloaded youtube-bookmarks.json");
    } catch (err: any) {
      toast.error("Export failed: " + err.message);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const text = event.target?.result as string;
        const parsed = parseBookmarksPayload(JSON.parse(text));
        setConfirmAction({
          kind: "json-import",
          videos: parsed,
          fileName: file.name,
        });
      } catch (err: any) {
        toast.error("Import failed: " + err.message);
      } finally {
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    };
    reader.onerror = () => {
      toast.error("Failed to read JSON file.");
      if (fileInputRef.current) fileInputRef.current.value = "";
    };
    reader.readAsText(file);
  };

  const handleConfirmAction = async () => {
    if (!confirmAction) return;
    const action = confirmAction;
    setConfirmAction(null);

    if (action.kind === "gist-upload") {
      await executeGistUpload();
    } else if (action.kind === "gist-download") {
      await executeGistDownload();
    } else if (action.kind === "json-import") {
      setLoading(true);
      try {
        await storeSync({ videos: action.videos });
        await refreshBookmarkCounts();
        toast.success(
          `Imported ${action.videos.length} videos from ${action.fileName}!`
        );
      } catch (err: any) {
        toast.error("Import failed: " + err.message);
      } finally {
        setLoading(false);
      }
    }
  };

  const handleDriveSyncComplete = useCallback(() => {
    refreshBookmarkCounts();
    toast.success("Google Drive sync complete!");
  }, [refreshBookmarkCounts]);

  const handleDriveSyncError = useCallback((message: string) => {
    toast.error(message);
  }, []);

  return (
    <div className="options-page">
      <header className="options-header">
        <div className="options-brand">
          <FaBookmark className="brand-icon" aria-hidden="true" />
          <div>
            <h1>YouTube Bookmarker Options</h1>
            <p className="options-subtitle">
              {bookmarkSummary.videos}{" "}
              {bookmarkSummary.videos === 1 ? "video" : "videos"} ·{" "}
              {bookmarkSummary.timestamps}{" "}
              {bookmarkSummary.timestamps === 1 ? "bookmark" : "bookmarks"} saved
              locally
            </p>
          </div>
        </div>
        <a
          className="btn-secondary table-ext-link"
          href="https://ytbookmarkertable.netlify.app/"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span>Bookmarks Table</span>
          <FaExternalLinkAlt aria-hidden="true" />
        </a>
      </header>

      <main className="options-main">
        {/* Primary: Google Drive Sync Widget */}
        <section aria-label="Google Drive Sync">
          <DriveSyncWidget
            variant="card"
            onSyncComplete={handleDriveSyncComplete}
            onError={handleDriveSyncError}
          />
        </section>

        {/* Local JSON Backup & Import */}
        <section className="options-card" aria-labelledby="json-section-title">
          <div className="card-header">
            <div className="card-title-row">
              <FaFileImport className="section-icon" aria-hidden="true" />
              <div>
                <h2 id="json-section-title">JSON Export &amp; Import</h2>
                <p className="card-subtitle">
                  Keep an offline JSON backup or migrate bookmarks manually.
                </p>
              </div>
            </div>
          </div>

          <div className="json-actions-row">
            <button
              type="button"
              className="btn-secondary"
              onClick={handleCopyJson}
              disabled={loading}
            >
              <FaCopy aria-hidden="true" />
              <span>Copy JSON</span>
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={handleDownloadJson}
              disabled={loading}
            >
              <FaDownload aria-hidden="true" />
              <span>Download JSON</span>
            </button>
          </div>

          <div className="import-dropzone">
            <label htmlFor="json-import-input" className="import-label">
              Import bookmarks from a <code>.json</code> file (replaces current
              local bookmarks after confirmation)
            </label>
            <input
              ref={fileInputRef}
              id="json-import-input"
              type="file"
              accept="application/json,.json"
              onChange={handleFileChange}
              disabled={loading}
            />
          </div>
        </section>

        {/* Deprecated: Legacy GitHub Gist Sync */}
        <section
          className="options-card deprecated-card"
          aria-labelledby="gist-section-title"
        >
          <div className="card-header">
            <div className="card-title-row">
              <FaGithub className="section-icon muted-icon" aria-hidden="true" />
              <div>
                <h2 id="gist-section-title">GitHub Gist Sync</h2>
                <p className="card-subtitle">
                  Legacy manual sync using a GitHub Gist and personal access
                  token.
                </p>
              </div>
            </div>
            <span className="badge-deprecated">Deprecated</span>
          </div>

          <div className="deprecation-notice" role="note">
            <FaExclamationTriangle aria-hidden="true" />
            <p>
              <strong>GitHub Gist syncing is deprecated.</strong> Google Drive
              Sync above is much better — it supports versioned snapshot
              history, conflict detection, and one-click sign-in without
              managing manual GitHub Personal Access Tokens. GitHub Gist sync
              remains available below only for existing users migrating their
              bookmarks.
            </p>
          </div>

          <details className="legacy-gist-details">
            <summary>Show legacy GitHub Gist configuration</summary>
            <div className="legacy-gist-body">
              <ol className="gist-steps">
                <li>
                  Create a GitHub Gist with the exact filename{" "}
                  <code>youtube-bookmarks.json</code> and copy its Gist ID.
                </li>
                <li>
                  Create a GitHub personal access token with <code>gist</code>{" "}
                  scope.
                </li>
                <li>
                  Enter both values below, click <strong>Save Options</strong>,
                  then use <strong>Upload Sync</strong> or{" "}
                  <strong>Download Sync</strong>.
                </li>
              </ol>

              <form className="gist-form" onSubmit={saveGistOptions}>
                <div className="form-group">
                  <label htmlFor="gistId">Gist ID</label>
                  <input
                    id="gistId"
                    name="gistId"
                    type="text"
                    value={gistId}
                    onChange={(e) => setGistId(e.target.value)}
                    placeholder="e.g., 4b9c8d7e6f5a..."
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    disabled={loading}
                  />
                </div>

                <div className="form-group">
                  <label htmlFor="gistToken">GitHub Access Token</label>
                  <input
                    id="gistToken"
                    name="gistToken"
                    type="password"
                    value={gistToken}
                    onChange={(e) => setGistToken(e.target.value)}
                    placeholder="ghp_..."
                    disabled={loading}
                  />
                </div>

                <div className="gist-actions">
                  <button
                    type="submit"
                    className="btn-secondary"
                    disabled={loading}
                  >
                    <FaSave aria-hidden="true" />
                    <span>Save Options</span>
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={loading}
                    onClick={() => setConfirmAction({ kind: "gist-upload" })}
                  >
                    <FaUpload aria-hidden="true" />
                    <span>Upload Sync</span>
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={loading}
                    onClick={() => setConfirmAction({ kind: "gist-download" })}
                  >
                    <FaDownload aria-hidden="true" />
                    <span>Download Sync</span>
                  </button>
                </div>
              </form>
            </div>
          </details>
        </section>
      </main>

      {/* Native Confirmation Modal Dialog */}
      <dialog
        ref={confirmDialogRef}
        className="sp-dialog"
        aria-labelledby="options-confirm-title"
        aria-describedby="options-confirm-desc"
        {...({ closedby: "any" } as any)}
        onClose={() => {
          if (confirmDialogRef.current) confirmDialogRef.current.returnValue = "";
          setConfirmAction(null);
        }}
      >
        {confirmAction && (
          <div className="dialog-body">
            <div className="dialog-header">
              <h1 id="options-confirm-title">
                {confirmAction.kind === "gist-upload"
                  ? "Overwrite Remote Gist?"
                  : confirmAction.kind === "gist-download"
                    ? "Overwrite Local Bookmarks?"
                    : "Import Bookmarks from JSON?"}
              </h1>
              <button
                type="button"
                className="icon-btn"
                aria-label="Close confirmation dialog"
                onClick={() => setConfirmAction(null)}
              >
                <FaTimes aria-hidden="true" />
              </button>
            </div>
            <p id="options-confirm-desc" className="confirm-message">
              {confirmAction.kind === "gist-upload"
                ? "Uploading will overwrite the existing youtube-bookmarks.json contents in your GitHub Gist."
                : confirmAction.kind === "gist-download"
                  ? "Downloading from GitHub Gist will replace all bookmarks currently stored locally."
                  : `Import ${confirmAction.videos.length} videos from "${confirmAction.fileName}"? This will replace your current local bookmarks.`}
            </p>
            <div className="modal-actions">
              <button
                ref={confirmCancelBtnRef}
                type="button"
                className="btn-secondary"
                onClick={() => setConfirmAction(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={loading}
                onClick={handleConfirmAction}
              >
                Confirm
              </button>
            </div>
          </div>
        )}
      </dialog>

      <ToastContainer
        theme="dark"
        position="bottom-right"
        autoClose={2800}
        limit={2}
      />
    </div>
  );
};

const existingRoot = document.getElementById("root");
const container = existingRoot || document.createElement("div");
if (!existingRoot) {
  document.body.appendChild(container);
}
const root = createRoot(container);
root.render(<App />);
