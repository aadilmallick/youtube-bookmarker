import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./sidepanel.scss";
import { ToastContainer, toast } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";
import {
  Video,
  Timestamp,
  getSyncBookmarks,
  addTimestampSync,
  deleteTimestampSync,
  deleteVideoSync,
  editDescriptionSync,
} from "../utils/storage";
import {
  convertSecondsToTimestamp,
  convertTimestampToSeconds,
} from "../contentScript/lib";
import {
  FaTrash,
  FaEdit,
  FaPlus,
  FaTimes,
  FaExternalLinkAlt,
  FaSearch,
  FaCog,
  FaBookmark,
} from "react-icons/fa";

type ConfirmTarget =
  | { kind: "video"; videoId: string; title: string }
  | { kind: "timestamp"; videoId: string; title: string; timestamp: string };

const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;

/**
 * Parse a YouTube video ID from standard watch, youtu.be, shorts, live, embed URLs,
 * protocol-less URLs, or a bare 11-character video ID.
 */
function parseVideoId(urlOrId: string): string {
  const trimmed = urlOrId.trim();
  if (!trimmed) return "";

  if (VIDEO_ID_REGEX.test(trimmed)) {
    return trimmed;
  }

  const normalized = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  try {
    const url = new URL(normalized);
    const host = url.hostname.replace(/^www\./i, "").toLowerCase();

    if (host === "youtu.be") {
      const seg = url.pathname.split("/").filter(Boolean)[0];
      if (seg && VIDEO_ID_REGEX.test(seg)) return seg;
    }

    if (host === "youtube.com" || host.endsWith(".youtube.com")) {
      const v = url.searchParams.get("v");
      if (v && VIDEO_ID_REGEX.test(v)) return v;

      const parts = url.pathname.split("/").filter(Boolean);
      if (
        parts.length >= 2 &&
        ["shorts", "embed", "live", "v"].includes(parts[0]) &&
        VIDEO_ID_REGEX.test(parts[1])
      ) {
        return parts[1];
      }
    }
  } catch {
    // Fall through to regex fallback
  }

  const regExp =
    /(?:youtu\.be\/|youtube\.com\/(?:watch\?.*?v=|embed\/|shorts\/|live\/|v\/))([a-zA-Z0-9_-]{11})/;
  const match = trimmed.match(regExp);
  return match ? match[1] : "";
}

/**
 * Validate and normalize a user-entered timestamp (MM:SS or HH:MM:SS) to HH:MM:SS
 * using convertSecondsToTimestamp from contentScript/lib.
 */
function formatTimestamp(timeStr: string): string {
  const cleaned = timeStr.trim();
  const match = cleaned.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/);
  if (!match) return "";

  const hours = match[1] ? parseInt(match[1], 10) : 0;
  const minutes = parseInt(match[2], 10);
  const seconds = parseInt(match[3], 10);

  if (minutes >= 60 || seconds >= 60) return "";

  const totalSeconds = hours * 3600 + minutes * 60 + seconds;
  if (totalSeconds < 86400) {
    return convertSecondsToTimestamp(totalSeconds);
  }

  const pad = (num: number) => String(num).padStart(2, "0");
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

/**
 * Safely parse a stored timestamp (HH:MM:SS or MM:SS) to seconds using lib.ts.
 */
function safeTimestampToSeconds(timestampStr: string): number {
  const parts = timestampStr.trim().split(":");
  if (parts.length === 3) {
    const secs = convertTimestampToSeconds(timestampStr.trim());
    return Number.isFinite(secs) ? secs : 0;
  }
  if (parts.length === 2) {
    const secs = convertTimestampToSeconds(`00:${timestampStr.trim()}`);
    return Number.isFinite(secs) ? secs : 0;
  }
  const num = Number(parts[0]);
  return Number.isFinite(num) ? num : 0;
}

/**
 * Light-dismiss fallback for browsers without native <dialog closedby="any"> support.
 */
function attachClosedByFallback(dialog: HTMLDialogElement) {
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
    if (pressedOutside && isOutside(e)) {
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

const SidePanel: React.FC = () => {
  const [videos, setVideos] = useState<Video[]>([]);
  const [initialLoading, setInitialLoading] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [showAddForm, setShowAddForm] = useState<boolean>(false);
  const [expandedVideos, setExpandedVideos] = useState<{
    [key: string]: boolean;
  }>({});

  // Current active YouTube tab info (if available)
  const [activeTabInfo, setActiveTabInfo] = useState<{
    videoId: string;
    url: string;
    title: string;
  } | null>(null);

  // Add Bookmark form state
  const [videoUrl, setVideoUrl] = useState<string>("");
  const [customTitle, setCustomTitle] = useState<string>("");
  const [timestamp, setTimestamp] = useState<string>("");
  const [description, setDescription] = useState<string>("");
  const [formErrors, setFormErrors] = useState<{
    videoUrl?: string;
    timestamp?: string;
  }>({});

  const videoUrlInputRef = useRef<HTMLInputElement>(null);
  const timestampInputRef = useRef<HTMLInputElement>(null);

  // Edit Dialog State
  const [editingTimestamp, setEditingTimestamp] = useState<{
    videoId: string;
    videoTitle: string;
    timestamp: Timestamp;
  } | null>(null);
  const [editDescription, setEditDescription] = useState<string>("");
  const editDialogRef = useRef<HTMLDialogElement>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);

  // Delete Confirmation Dialog State
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(
    null
  );
  const confirmDialogRef = useRef<HTMLDialogElement>(null);
  const confirmCancelBtnRef = useRef<HTMLButtonElement>(null);

  const loadVideos = async (isInitial = false) => {
    try {
      if (isInitial) setInitialLoading(true);
      const bookmarks = await getSyncBookmarks();
      setVideos(bookmarks);
    } catch (e: any) {
      toast.error("Failed to load bookmarks: " + e.message);
    } finally {
      if (isInitial) setInitialLoading(false);
    }
  };

  const refreshActiveTabInfo = async () => {
    if (typeof chrome === "undefined" || !chrome.tabs?.query) return;
    try {
      const tabs = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      const tab = tabs[0];
      if (tab?.url) {
        const id = parseVideoId(tab.url);
        if (id) {
          const cleanTitle = (tab.title || "")
            .replace(/\s*-\s*YouTube\s*$/i, "")
            .trim();
          setActiveTabInfo({
            videoId: id,
            url: tab.url,
            title: cleanTitle || `YouTube Video (${id})`,
          });
          return;
        }
      }
      setActiveTabInfo(null);
    } catch {
      setActiveTabInfo(null);
    }
  };

  useEffect(() => {
    loadVideos(true);
    refreshActiveTabInfo();

    const handleStorageChange = (
      changes: { [key: string]: chrome.storage.StorageChange },
      areaName: string
    ) => {
      if (areaName === "local" && changes.videos) {
        setVideos(changes.videos.newValue || []);
      }
    };

    const handleTabChange = () => {
      refreshActiveTabInfo();
    };

    if (typeof chrome !== "undefined") {
      if (chrome.storage?.onChanged) {
        chrome.storage.onChanged.addListener(handleStorageChange);
      }
      if (chrome.tabs?.onActivated) {
        chrome.tabs.onActivated.addListener(handleTabChange);
      }
      if (chrome.tabs?.onUpdated) {
        chrome.tabs.onUpdated.addListener(handleTabChange);
      }
    }

    return () => {
      if (typeof chrome !== "undefined") {
        if (chrome.storage?.onChanged) {
          chrome.storage.onChanged.removeListener(handleStorageChange);
        }
        if (chrome.tabs?.onActivated) {
          chrome.tabs.onActivated.removeListener(handleTabChange);
        }
        if (chrome.tabs?.onUpdated) {
          chrome.tabs.onUpdated.removeListener(handleTabChange);
        }
      }
    };
  }, []);

  // Open/close native Edit <dialog>
  useEffect(() => {
    const dialog = editDialogRef.current;
    if (!dialog) return;

    const detachFallback = attachClosedByFallback(dialog);

    if (editingTimestamp) {
      if (!dialog.open) {
        dialog.showModal();
      }
      requestAnimationFrame(() => {
        editTextareaRef.current?.focus();
      });
    } else if (dialog.open) {
      dialog.close();
    }

    return detachFallback;
  }, [editingTimestamp]);

  // Open/close native Confirm Delete <dialog>
  useEffect(() => {
    const dialog = confirmDialogRef.current;
    if (!dialog) return;

    const detachFallback = attachClosedByFallback(dialog);

    if (confirmTarget) {
      if (!dialog.open) {
        dialog.showModal();
      }
      requestAnimationFrame(() => {
        // Focus safe action (Cancel) on destructive confirmations
        confirmCancelBtnRef.current?.focus();
      });
    } else if (dialog.open) {
      dialog.close();
    }

    return detachFallback;
  }, [confirmTarget]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredVideos = useMemo(() => {
    if (!normalizedQuery) return videos;
    return videos.filter((video) => {
      if (video.title.toLowerCase().includes(normalizedQuery)) return true;
      return video.timestamps.some(
        (ts) =>
          ts.description.toLowerCase().includes(normalizedQuery) ||
          ts.timestamp.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [videos, normalizedQuery]);

  const totalBookmarksCount = useMemo(
    () => videos.reduce((sum, v) => sum + v.timestamps.length, 0),
    [videos]
  );

  const allExpanded =
    filteredVideos.length > 0 &&
    filteredVideos.every((v) => Boolean(expandedVideos[v.id]));

  const toggleAllVideos = () => {
    const nextOpen = !allExpanded;
    setExpandedVideos((prev) => {
      const updated = { ...prev };
      for (const v of filteredVideos) {
        updated[v.id] = nextOpen;
      }
      return updated;
    });
  };

  const resetAddForm = () => {
    setVideoUrl("");
    setCustomTitle("");
    setTimestamp("");
    setDescription("");
    setFormErrors({});
  };

  const closeAddForm = () => {
    setShowAddForm(false);
    setFormErrors({});
  };

  const openAddFormForVideo = (videoId: string) => {
    setVideoUrl(videoId);
    setCustomTitle("");
    setTimestamp("");
    setDescription("");
    setFormErrors({});
    setShowAddForm(true);
    requestAnimationFrame(() => {
      timestampInputRef.current?.focus();
    });
  };

  const handleUseCurrentTab = () => {
    if (!activeTabInfo) return;
    setVideoUrl(activeTabInfo.url);
    setCustomTitle(activeTabInfo.title);
    setFormErrors((prev) => ({ ...prev, videoUrl: undefined }));
    timestampInputRef.current?.focus();
  };

  const handleAddBookmark = async (e: React.FormEvent) => {
    e.preventDefault();

    const id = parseVideoId(videoUrl);
    const formattedTs = formatTimestamp(timestamp);
    const nextErrors: { videoUrl?: string; timestamp?: string } = {};

    if (!id) {
      nextErrors.videoUrl =
        "Enter a valid YouTube URL (watch, youtu.be, shorts) or 11-character video ID.";
    }

    if (!formattedTs) {
      nextErrors.timestamp = "Use MM:SS or HH:MM:SS format (e.g., 01:23 or 1:05:40).";
    }

    if (nextErrors.videoUrl || nextErrors.timestamp) {
      setFormErrors(nextErrors);
      if (nextErrors.videoUrl) {
        videoUrlInputRef.current?.focus();
      } else if (nextErrors.timestamp) {
        timestampInputRef.current?.focus();
      }
      return;
    }

    const existingVideo = videos.find((v) => v.id === id);
    if (
      existingVideo &&
      existingVideo.timestamps.some((ts) => ts.timestamp === formattedTs)
    ) {
      const dupMsg = `A bookmark at ${formattedTs} already exists for this video.`;
      setFormErrors({ timestamp: dupMsg });
      toast.warn(dupMsg);
      timestampInputRef.current?.focus();
      return;
    }

    try {
      setSubmitting(true);
      const title =
        existingVideo?.title ||
        customTitle.trim() ||
        (activeTabInfo?.videoId === id ? activeTabInfo.title : "") ||
        `YouTube Video (${id})`;

      await addTimestampSync(
        {
          timestamp: formattedTs,
          description: description.trim(),
        },
        id,
        title
      );

      toast.success("Bookmark added!");
      resetAddForm();
      setShowAddForm(false);
      setExpandedVideos((prev) => ({ ...prev, [id]: true }));
      await loadVideos(false);
    } catch (err: any) {
      toast.error("Failed to add bookmark: " + err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!confirmTarget) return;
    const target = confirmTarget;

    try {
      setSubmitting(true);
      if (target.kind === "video") {
        await deleteVideoSync(target.videoId);
        toast.success("Video bookmarks deleted.");
      } else {
        await deleteTimestampSync(target.timestamp, target.videoId);
        toast.success("Bookmark deleted.");
      }
      setConfirmTarget(null);
      await loadVideos(false);
    } catch (err: any) {
      toast.error("Failed to delete: " + err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const openEditModal = (video: Video, ts: Timestamp) => {
    setEditingTimestamp({
      videoId: video.id,
      videoTitle: video.title,
      timestamp: ts,
    });
    setEditDescription(ts.description);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingTimestamp) return;

    try {
      setSubmitting(true);
      await editDescriptionSync(editingTimestamp.videoId, {
        timestamp: editingTimestamp.timestamp.timestamp,
        description: editDescription.trim(),
      });
      toast.success("Description updated!");
      setEditingTimestamp(null);
      await loadVideos(false);
    } catch (err: any) {
      toast.error("Failed to update description: " + err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handlePlayTimestamp = (videoId: string, timestampStr: string) => {
    const seconds = Math.max(0, Math.floor(safeTimestampToSeconds(timestampStr)));
    const url = `https://www.youtube.com/watch?v=${videoId}&t=${seconds}s`;

    if (typeof chrome !== "undefined" && chrome.tabs?.create) {
      chrome.tabs.create({ url });
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };

  const handleOpenOptions = () => {
    if (typeof chrome !== "undefined" && chrome.runtime?.openOptionsPage) {
      chrome.runtime.openOptionsPage();
    }
  };

  return (
    <div className="sidepanel-container">
      <header className="sidepanel-header">
        <div className="header-brand">
          <FaBookmark className="brand-icon" aria-hidden="true" />
          <h1>YouTube Bookmarks</h1>
        </div>
        <button
          type="button"
          className="icon-btn header-options-btn"
          aria-label="Open sync and import options"
          onClick={handleOpenOptions}
        >
          <FaCog aria-hidden="true" />
        </button>
      </header>

      <main className="sidepanel-main">
        <button
          type="button"
          className={`add-bookmark-toggle ${showAddForm ? "is-open" : ""}`}
          aria-expanded={showAddForm}
          aria-controls="add-bookmark-form"
          onClick={() => {
            if (showAddForm) {
              closeAddForm();
            } else {
              setShowAddForm(true);
              refreshActiveTabInfo();
            }
          }}
        >
          {showAddForm ? (
            <>
              <FaTimes aria-hidden="true" />
              <span>Close Add Form</span>
            </>
          ) : (
            <>
              <FaPlus aria-hidden="true" />
              <span>Add Manual Bookmark</span>
            </>
          )}
        </button>

        {showAddForm && (
          <form
            id="add-bookmark-form"
            className="add-bookmark-form"
            aria-labelledby="add-form-title"
            onSubmit={handleAddBookmark}
            noValidate
          >
            <div className="form-header">
              <h2 id="add-form-title">New Bookmark</h2>
              {activeTabInfo && (
                <button
                  type="button"
                  className="use-tab-btn"
                  onClick={handleUseCurrentTab}
                >
                  Use current video
                </button>
              )}
            </div>

            <div className="form-group">
              <label htmlFor="videoUrl">
                YouTube URL or Video ID <span aria-hidden="true">*</span>
              </label>
              <input
                ref={videoUrlInputRef}
                id="videoUrl"
                name="videoUrl"
                type="text"
                placeholder="dQw4w9WgXcQ or youtube.com/watch?v=..."
                value={videoUrl}
                onChange={(e) => {
                  setVideoUrl(e.target.value);
                  if (formErrors.videoUrl) {
                    setFormErrors((prev) => ({ ...prev, videoUrl: undefined }));
                  }
                }}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                aria-invalid={formErrors.videoUrl ? "true" : undefined}
                aria-describedby={
                  formErrors.videoUrl ? "videoUrl-error" : undefined
                }
              />
              {formErrors.videoUrl && (
                <p id="videoUrl-error" className="field-error" role="alert">
                  {formErrors.videoUrl}
                </p>
              )}
            </div>

            <div className="form-group">
              <label htmlFor="timestamp">
                Timestamp <span aria-hidden="true">*</span>
              </label>
              <span id="timestamp-hint" className="field-hint">
                Format: MM:SS or HH:MM:SS (e.g., 01:23)
              </span>
              <input
                ref={timestampInputRef}
                id="timestamp"
                name="timestamp"
                type="text"
                inputMode="numeric"
                placeholder="01:23"
                value={timestamp}
                onChange={(e) => {
                  setTimestamp(e.target.value);
                  if (formErrors.timestamp) {
                    setFormErrors((prev) => ({
                      ...prev,
                      timestamp: undefined,
                    }));
                  }
                }}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                aria-invalid={formErrors.timestamp ? "true" : undefined}
                aria-describedby={
                  formErrors.timestamp
                    ? "timestamp-hint timestamp-error"
                    : "timestamp-hint"
                }
              />
              {formErrors.timestamp && (
                <p id="timestamp-error" className="field-error" role="alert">
                  {formErrors.timestamp}
                </p>
              )}
            </div>

            <div className="form-group">
              <label htmlFor="description">Description</label>
              <textarea
                id="description"
                name="description"
                rows={3}
                placeholder="What happens at this timestamp?"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <div className="form-actions">
              <button
                type="submit"
                className="btn-primary"
                disabled={submitting}
              >
                {submitting ? "Saving..." : "Save"}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={closeAddForm}
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        <search className="search-section">
          <label htmlFor="bookmark-search" className="visually-hidden">
            Search saved videos and bookmark descriptions
          </label>
          <div className="search-input-wrapper">
            <FaSearch className="search-icon" aria-hidden="true" />
            <input
              id="bookmark-search"
              type="search"
              className="search-bar"
              placeholder="Search videos or notes..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
            />
            {searchQuery && (
              <button
                type="button"
                className="search-clear-btn"
                aria-label="Clear search"
                onClick={() => setSearchQuery("")}
              >
                <FaTimes aria-hidden="true" />
              </button>
            )}
          </div>
        </search>

        {!initialLoading && videos.length > 0 && (
          <div className="list-toolbar">
            <span className="list-stats">
              {normalizedQuery
                ? `${filteredVideos.length} of ${videos.length} videos`
                : `${videos.length} ${videos.length === 1 ? "video" : "videos"} · ${totalBookmarksCount} ${totalBookmarksCount === 1 ? "bookmark" : "bookmarks"}`}
            </span>
            {filteredVideos.length > 1 && (
              <button
                type="button"
                className="toggle-all-btn"
                aria-expanded={allExpanded}
                onClick={toggleAllVideos}
              >
                {allExpanded ? "Collapse all" : "Expand all"}
              </button>
            )}
          </div>
        )}

        {initialLoading ? (
          <div className="loading-state" role="status">
            Loading bookmarks...
          </div>
        ) : videos.length === 0 ? (
          <div className="empty-state">
            <p className="empty-title">No bookmarks yet</p>
            <p className="empty-subtitle">
              Press <kbd>Ctrl+B</kbd> while watching YouTube or add one manually
              above.
            </p>
            <a
              className="btn-primary empty-link"
              href="https://www.youtube.com"
              target="_blank"
              rel="noopener noreferrer"
            >
              Go to YouTube
            </a>
          </div>
        ) : filteredVideos.length === 0 ? (
          <div className="empty-state">
            <p className="empty-title">No matching bookmarks</p>
            <p className="empty-subtitle">
              No videos or notes matched &ldquo;{searchQuery.trim()}&rdquo;.
            </p>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setSearchQuery("")}
            >
              Clear search
            </button>
          </div>
        ) : (
          <ul className="video-list" role="list">
            {filteredVideos.map((video) => {
              const isOpen = Boolean(expandedVideos[video.id]);
              const sortedTimestamps = [...video.timestamps].sort(
                (a, b) =>
                  safeTimestampToSeconds(a.timestamp) -
                  safeTimestampToSeconds(b.timestamp)
              );

              return (
                <li key={video.id} className="video-card-item">
                  <details
                    className="video-card"
                    open={isOpen}
                    onToggle={(e) => {
                      const nextOpen = (e.currentTarget as HTMLDetailsElement)
                        .open;
                      setExpandedVideos((prev) =>
                        prev[video.id] === nextOpen
                          ? prev
                          : { ...prev, [video.id]: nextOpen }
                      );
                    }}
                  >
                    <summary className="video-card-summary">
                      <span className="video-title" title={video.title}>
                        {video.title}
                      </span>
                      <span
                        className="bookmark-count"
                        aria-label={`${video.timestamps.length} ${video.timestamps.length === 1 ? "bookmark" : "bookmarks"}`}
                      >
                        {video.timestamps.length}
                      </span>
                    </summary>

                    <div className="timestamps-panel">
                      {sortedTimestamps.length === 0 ? (
                        <div className="empty-timestamps">
                          <p>No timestamps saved for this video.</p>
                          <button
                            type="button"
                            className="quick-add-btn"
                            onClick={() => openAddFormForVideo(video.id)}
                          >
                            <FaPlus aria-hidden="true" /> Add timestamp
                          </button>
                        </div>
                      ) : (
                        <ul className="timestamps-list" role="list">
                          {sortedTimestamps.map((ts) => (
                            <li key={ts.timestamp} className="timestamp-item">
                              <div className="timestamp-content">
                                <button
                                  type="button"
                                  className="timestamp-link"
                                  aria-label={`Open ${video.title} at ${ts.timestamp} in a new tab`}
                                  onClick={() =>
                                    handlePlayTimestamp(video.id, ts.timestamp)
                                  }
                                >
                                  <span>{ts.timestamp}</span>
                                  <FaExternalLinkAlt
                                    className="ext-link-icon"
                                    aria-hidden="true"
                                  />
                                </button>
                                <p
                                  className="timestamp-desc"
                                  title={ts.description || undefined}
                                >
                                  {ts.description ? (
                                    ts.description
                                  ) : (
                                    <span className="new-timestamp-span">
                                      No description
                                    </span>
                                  )}
                                </p>
                              </div>
                              <div className="timestamp-actions">
                                <button
                                  type="button"
                                  className="icon-btn edit-ts-btn"
                                  aria-label={`Edit description for ${ts.timestamp}`}
                                  onClick={() => openEditModal(video, ts)}
                                >
                                  <FaEdit aria-hidden="true" />
                                </button>
                                <button
                                  type="button"
                                  className="icon-btn delete-ts-btn"
                                  aria-label={`Delete bookmark at ${ts.timestamp}`}
                                  onClick={() =>
                                    setConfirmTarget({
                                      kind: "timestamp",
                                      videoId: video.id,
                                      title: video.title,
                                      timestamp: ts.timestamp,
                                    })
                                  }
                                >
                                  <FaTrash aria-hidden="true" />
                                </button>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </details>

                  <button
                    type="button"
                    className="icon-btn delete-video-btn"
                    aria-label={`Delete all bookmarks for ${video.title}`}
                    onClick={() =>
                      setConfirmTarget({
                        kind: "video",
                        videoId: video.id,
                        title: video.title,
                      })
                    }
                  >
                    <FaTrash aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </main>

      {/* Native Edit Description Modal Dialog */}
      <dialog
        ref={editDialogRef}
        className="sp-dialog edit-modal"
        aria-labelledby="edit-dialog-title"
        {...({ closedby: "any" } as any)}
        onClose={() => {
          if (editDialogRef.current) {
            editDialogRef.current.returnValue = "";
          }
          setEditingTimestamp(null);
        }}
      >
        {editingTimestamp && (
          <form className="dialog-body" onSubmit={handleSaveEdit}>
            <div className="dialog-header">
              <h1 id="edit-dialog-title">Edit Bookmark</h1>
              <button
                type="button"
                className="icon-btn dialog-close-btn"
                aria-label="Close edit dialog"
                onClick={() => setEditingTimestamp(null)}
              >
                <FaTimes aria-hidden="true" />
              </button>
            </div>
            <p className="dialog-meta">
              <span className="dialog-timestamp-pill">
                {editingTimestamp.timestamp.timestamp}
              </span>
              <span className="dialog-video-name">
                {editingTimestamp.videoTitle}
              </span>
            </p>
            <div className="form-group">
              <label htmlFor="edit-description-input">Description</label>
              <textarea
                ref={editTextareaRef}
                id="edit-description-input"
                name="editDescription"
                rows={4}
                value={editDescription}
                onChange={(e) => setEditDescription(e.target.value)}
                placeholder="Write a note for this timestamp..."
              />
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setEditingTimestamp(null)}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={submitting}
              >
                {submitting ? "Saving..." : "Save Changes"}
              </button>
            </div>
          </form>
        )}
      </dialog>

      {/* Native Destructive Confirmation Modal Dialog */}
      <dialog
        ref={confirmDialogRef}
        className="sp-dialog confirm-modal"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-desc"
        {...({ closedby: "any" } as any)}
        onClose={() => {
          if (confirmDialogRef.current) {
            confirmDialogRef.current.returnValue = "";
          }
          setConfirmTarget(null);
        }}
      >
        {confirmTarget && (
          <div className="dialog-body">
            <div className="dialog-header">
              <h1 id="confirm-dialog-title">
                {confirmTarget.kind === "video"
                  ? "Delete Video Bookmarks?"
                  : "Delete Bookmark?"}
              </h1>
              <button
                type="button"
                className="icon-btn dialog-close-btn"
                aria-label="Close confirmation dialog"
                onClick={() => setConfirmTarget(null)}
              >
                <FaTimes aria-hidden="true" />
              </button>
            </div>
            <p id="confirm-dialog-desc" className="confirm-message">
              {confirmTarget.kind === "video"
                ? `Remove all saved bookmarks for "${confirmTarget.title}"? This action cannot be undone.`
                : `Remove the bookmark at ${confirmTarget.timestamp} from "${confirmTarget.title}"?`}
            </p>
            <div className="modal-actions">
              <button
                ref={confirmCancelBtnRef}
                type="button"
                className="btn-secondary"
                onClick={() => setConfirmTarget(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-danger"
                disabled={submitting}
                onClick={handleConfirmDelete}
              >
                {submitting ? "Deleting..." : "Delete"}
              </button>
            </div>
          </div>
        )}
      </dialog>

      <ToastContainer
        theme="dark"
        position="bottom-center"
        autoClose={2500}
        limit={2}
        hideProgressBar={false}
        newestOnTop
        closeOnClick
        pauseOnFocusLoss={false}
        className="sidepanel-toast-container"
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
root.render(<SidePanel />);
