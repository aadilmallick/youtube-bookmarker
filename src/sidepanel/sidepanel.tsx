import React, {
  Component,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
import { MessageTypes } from "../utils/messages";
import {
  FaTrash,
  FaPlus,
  FaTimes,
  FaExternalLinkAlt,
  FaSearch,
  FaCog,
  FaBookmark,
  FaCopy,
  FaCheck,
  FaTable,
  FaGoogleDrive,
  FaClock,
} from "react-icons/fa";
import BookmarkRow from "../components/BookmarkRow";
import MarkdownEditor, {
  type MarkdownEditorTab,
} from "../components/MarkdownEditor";
import { copyTextToClipboard } from "../utils/clipboard";

const LazyDriveSyncWidget = lazy(
  () => import("../components/DriveSyncWidget")
);

class DriveSyncErrorBoundary extends Component<
  { children: React.ReactNode; onReset: () => void },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="drive-fallback-banner" role="alert">
          <span>Google Drive sync failed to load. Local bookmarks are unaffected.</span>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              this.setState({ hasError: false });
              this.props.onReset();
            }}
          >
            Dismiss
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

type SidePanelTab = "current" | "all";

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

function normalizeDescription(raw: string): string {
  return raw.trim() ? raw.trimEnd() : "";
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
  const [activeTab, setActiveTab] = useState<SidePanelTab>("current");
  const [videos, setVideos] = useState<Video[]>([]);
  const [initialLoading, setInitialLoading] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [showAddForm, setShowAddForm] = useState<boolean>(false);
  const [expandedVideos, setExpandedVideos] = useState<{
    [key: string]: boolean;
  }>({});

  // Lazy-loaded Google Drive Sync modal state
  const [driveSyncMounted, setDriveSyncMounted] = useState<boolean>(false);
  const [driveSyncOpen, setDriveSyncOpen] = useState<boolean>(false);

  // Current active YouTube tab info (if available)
  const [activeTabInfo, setActiveTabInfo] = useState<{
    tabId: number;
    videoId: string;
    url: string;
    title: string;
  } | null>(null);
  const latestVideoIdRef = useRef<string | null>(null);
  latestVideoIdRef.current = activeTabInfo?.videoId ?? null;

  // Current Video quick-add draft state, keyed by videoId so a draft for video A
  // can never be rendered or saved against video B.
  const [currentDraft, setCurrentDraft] = useState<{
    videoId: string;
    timestamp: string;
    description: string;
    error: string | null;
  } | null>(null);
  const currentTsInputRef = useRef<HTMLInputElement>(null);
  const tabCurrentRef = useRef<HTMLButtonElement>(null);
  const tabAllRef = useRef<HTMLButtonElement>(null);

  const activeVideoId = activeTabInfo?.videoId ?? null;
  const matchingDraft =
    activeVideoId && currentDraft?.videoId === activeVideoId
      ? currentDraft
      : null;
  const currentTimestamp = matchingDraft?.timestamp ?? "";
  const currentDescription = matchingDraft?.description ?? "";
  const currentFormError = matchingDraft?.error ?? null;

  const updateCurrentDraft = useCallback(
    (
      targetVideoId: string,
      updater: (prev: {
        timestamp: string;
        description: string;
        error: string | null;
      }) => {
        timestamp: string;
        description: string;
        error: string | null;
      }
    ) => {
      setCurrentDraft((prev) => {
        const base =
          prev && prev.videoId === targetVideoId
            ? {
                timestamp: prev.timestamp,
                description: prev.description,
                error: prev.error,
              }
            : { timestamp: "", description: "", error: null };
        return { videoId: targetVideoId, ...updater(base) };
      });
    },
    []
  );

  // All Videos manual add form state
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

  // Edit Bottom Sheet State
  const [editingTimestamp, setEditingTimestamp] = useState<{
    videoId: string;
    videoTitle: string;
    timestamp: Timestamp;
  } | null>(null);
  const [renderedEditTarget, setRenderedEditTarget] = useState<{
    videoId: string;
    videoTitle: string;
    timestamp: Timestamp;
  } | null>(null);
  const [editDescription, setEditDescription] = useState<string>("");
  const [editError, setEditError] = useState<string | null>(null);
  const [editTab, setEditTab] = useState<MarkdownEditorTab>("write");
  const [currentDescTab, setCurrentDescTab] =
    useState<MarkdownEditorTab>("write");
  const [addDescTab, setAddDescTab] = useState<MarkdownEditorTab>("write");
  const [editCopyState, setEditCopyState] = useState<"idle" | "copied">("idle");
  const [editCopyAnnouncement, setEditCopyAnnouncement] = useState<string>("");
  const editCopyTimerRef = useRef<number | null>(null);
  const editCopySeqRef = useRef<number>(0);
  const editDialogRef = useRef<HTMLDialogElement>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    return () => {
      if (editCopyTimerRef.current !== null) {
        window.clearTimeout(editCopyTimerRef.current);
      }
    };
  }, []);

  // Delete Confirmation Dialog State
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(
    null
  );
  const confirmDialogRef = useRef<HTMLDialogElement>(null);
  const confirmCancelBtnRef = useRef<HTMLButtonElement>(null);

  const loadVideos = useCallback(async (isInitial = false) => {
    try {
      if (isInitial) setInitialLoading(true);
      const bookmarks = await getSyncBookmarks();
      setVideos(bookmarks);
    } catch (e: any) {
      toast.error("Failed to load bookmarks: " + e.message);
    } finally {
      if (isInitial) setInitialLoading(false);
    }
  }, []);

  const refreshActiveTabInfo = useCallback(async () => {
    if (typeof chrome === "undefined" || !chrome.tabs?.query) return;
    try {
      const tabs = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      const tab = tabs[0];
      if (tab?.id !== undefined && tab.url) {
        const id = parseVideoId(tab.url);
        if (id) {
          const cleanTitle = (tab.title || "")
            .replace(/\s*-\s*YouTube\s*$/i, "")
            .trim();
          setActiveTabInfo({
            tabId: tab.id,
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
  }, []);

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
  }, [loadVideos, refreshActiveTabInfo]);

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
        confirmCancelBtnRef.current?.focus();
      });
    } else if (dialog.open) {
      dialog.close();
    }

    return detachFallback;
  }, [confirmTarget]);

  const currentVideo = useMemo(() => {
    if (!activeTabInfo) return null;
    return videos.find((v) => v.id === activeTabInfo.videoId) || null;
  }, [videos, activeTabInfo]);

  const currentVideoSortedTimestamps = useMemo(() => {
    if (!currentVideo) return [];
    return [...currentVideo.timestamps].sort(
      (a, b) =>
        safeTimestampToSeconds(a.timestamp) -
        safeTimestampToSeconds(b.timestamp)
    );
  }, [currentVideo]);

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
    setAddDescTab("write");
    setFormErrors({});
  };

  const closeAddForm = () => {
    setShowAddForm(false);
    setFormErrors({});
  };

  const openAddFormForVideo = (videoId: string) => {
    setActiveTab("all");
    setVideoUrl(videoId);
    setCustomTitle("");
    setTimestamp("");
    setDescription("");
    setAddDescTab("write");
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

  /**
   * Read the current playback time from the active YouTube tab's <video> element,
   * preserving and verifying the video identity across tab switches and SPA navigations.
   */
  const handleCaptureCurrentTime = async () => {
    if (
      !activeTabInfo ||
      typeof chrome === "undefined" ||
      !chrome.scripting?.executeScript
    ) {
      toast.warn("Open a YouTube video tab to capture its current time.");
      return;
    }

    const targetTabId = activeTabInfo.tabId;
    const targetVideoId = activeTabInfo.videoId;

    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: targetTabId },
        func: () => {
          const videoEl = document.querySelector(
            "video.video-stream, video"
          ) as HTMLVideoElement | null;
          if (!videoEl || !Number.isFinite(videoEl.currentTime)) return null;
          return {
            seconds: Math.floor(videoEl.currentTime),
            href: window.location.href,
          };
        },
      });
      const captured = results?.[0]?.result as
        | { seconds: number; href: string }
        | null
        | undefined;
      if (!captured || typeof captured.seconds !== "number" || captured.seconds < 0) {
        toast.warn("Could not read playback time from the YouTube player.");
        return;
      }

      // Verify the page that supplied the playback time still matches the selected video
      const capturedVideoId =
        typeof captured.href === "string" ? parseVideoId(captured.href) : "";
      if (
        capturedVideoId !== targetVideoId ||
        latestVideoIdRef.current !== targetVideoId
      ) {
        refreshActiveTabInfo();
        return;
      }

      // Also confirm the active browser tab did not switch or navigate while capture ran
      if (chrome.tabs?.query) {
        try {
          const tabs = await chrome.tabs.query({
            active: true,
            currentWindow: true,
          });
          const liveTab = tabs[0];
          const liveVideoId = liveTab?.url ? parseVideoId(liveTab.url) : "";
          if (
            liveTab?.id !== targetTabId ||
            liveVideoId !== targetVideoId ||
            latestVideoIdRef.current !== targetVideoId
          ) {
            refreshActiveTabInfo();
            return;
          }
        } catch {
          // If tab query fails, fall back to the already-verified capturedVideoId + ref check
        }
      }

      const formatted =
        captured.seconds >= 3600
          ? `${Math.floor(captured.seconds / 3600)}:${String(Math.floor((captured.seconds % 3600) / 60)).padStart(2, "0")}:${String(captured.seconds % 60).padStart(2, "0")}`
          : convertSecondsToTimestamp(captured.seconds);

      updateCurrentDraft(targetVideoId, (prev) => ({
        ...prev,
        timestamp: formatted,
        error: null,
      }));
    } catch {
      toast.warn("Unable to read player time. You can still type MM:SS manually.");
    }
  };

  /**
   * Add a bookmark directly to the active YouTube video from the Current Video tab.
   */
  const handleAddCurrentVideoBookmark = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeTabInfo) return;

    const targetVideoId = activeTabInfo.videoId;
    const targetTitle = currentVideo?.title || activeTabInfo.title;
    const draftForTarget =
      currentDraft?.videoId === targetVideoId ? currentDraft : null;
    const tsInput = draftForTarget?.timestamp ?? "";
    const descInput = draftForTarget?.description ?? "";

    const formattedTs = formatTimestamp(tsInput);
    if (!formattedTs) {
      updateCurrentDraft(targetVideoId, (prev) => ({
        ...prev,
        error: "Use MM:SS or HH:MM:SS format (e.g., 01:23 or 1:05:40).",
      }));
      currentTsInputRef.current?.focus();
      return;
    }

    if (
      currentVideo &&
      currentVideo.id === targetVideoId &&
      currentVideo.timestamps.some((ts) => ts.timestamp === formattedTs)
    ) {
      const dupMsg = `A bookmark at ${formattedTs} already exists for this video.`;
      updateCurrentDraft(targetVideoId, (prev) => ({
        ...prev,
        error: dupMsg,
      }));
      toast.warn(dupMsg);
      currentTsInputRef.current?.focus();
      return;
    }

    try {
      setSubmitting(true);
      await addTimestampSync(
        {
          timestamp: formattedTs,
          description: normalizeDescription(descInput),
        },
        targetVideoId,
        targetTitle
      );
      toast.success("Bookmark added to current video!");
      setCurrentDescTab("write");
      setCurrentDraft((prev) =>
        prev?.videoId === targetVideoId &&
        prev.timestamp === tsInput &&
        prev.description === descInput
          ? null
          : prev
      );
      await loadVideos(false);
    } catch (err: any) {
      toast.error("Failed to add bookmark: " + err.message);
    } finally {
      setSubmitting(false);
    }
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
      nextErrors.timestamp =
        "Use MM:SS or HH:MM:SS format (e.g., 01:23 or 1:05:40).";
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
          description: normalizeDescription(description),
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

  const announceEditCopy = (msg: string) => {
    editCopySeqRef.current += 1;
    setEditCopyAnnouncement(editCopySeqRef.current % 2 === 1 ? msg : `${msg}\u00A0`);
  };

  const openEditModal = (video: Video, ts: Timestamp) => {
    const target = {
      videoId: video.id,
      videoTitle: video.title,
      timestamp: ts,
    };
    setEditingTimestamp(target);
    setRenderedEditTarget(target);
    setEditDescription(ts.description);
    setEditError(null);
    setEditTab("write");
    setEditCopyState("idle");
    setEditCopyAnnouncement("");
  };

  const closeEditSheet = () => {
    setEditingTimestamp(null);
    setEditError(null);
    setEditCopyState("idle");
    setEditCopyAnnouncement("");
  };

  const saveEdit = async () => {
    if (!editingTimestamp || submitting) return;

    try {
      setSubmitting(true);
      setEditError(null);
      await editDescriptionSync(editingTimestamp.videoId, {
        timestamp: editingTimestamp.timestamp.timestamp,
        description: normalizeDescription(editDescription),
      });
      toast.success("Description updated!");
      closeEditSheet();
      await loadVideos(false);
    } catch (err: any) {
      setEditError(
        "Failed to update description: " + (err?.message || "Unknown error")
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    await saveEdit();
  };

  const handleCopyEditDescription = async () => {
    if (!editDescription.trim()) return;
    try {
      await copyTextToClipboard(editDescription);
      if (editCopyTimerRef.current !== null) {
        window.clearTimeout(editCopyTimerRef.current);
      }
      setEditError(null);
      setEditCopyState("copied");
      announceEditCopy("Copied markdown description.");
      editCopyTimerRef.current = window.setTimeout(() => {
        setEditCopyState("idle");
        editCopyTimerRef.current = null;
      }, 1800);
    } catch {
      setEditError("Failed to copy description.");
      announceEditCopy("Failed to copy description.");
    }
  };

  // Clear stale draft state when switching to another video or non-YouTube tab
  useEffect(() => {
    setCurrentDraft((prev) =>
      prev && prev.videoId === activeVideoId ? prev : null
    );
  }, [activeVideoId]);

  const handleSeekCurrentVideo = async (
    videoId: string,
    timestampStr: string
  ) => {
    const seconds = Math.max(0, Math.floor(safeTimestampToSeconds(timestampStr)));
    if (typeof chrome === "undefined" || !chrome.tabs?.query) {
      handlePlayTimestamp(videoId, timestampStr);
      return;
    }

    try {
      const tabs = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      const tab = tabs[0];
      const liveVideoId = tab?.url ? parseVideoId(tab.url) : "";
      if (tab?.id === undefined || liveVideoId !== videoId) {
        refreshActiveTabInfo();
        handlePlayTimestamp(videoId, timestampStr);
        return;
      }

      await chrome.tabs.sendMessage(tab.id, {
        type: MessageTypes.SEEK_TO_TIME,
        payload: { time: seconds },
      });
    } catch {
      handlePlayTimestamp(videoId, timestampStr);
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

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(videos, null, 2));
      toast.success("Copied all bookmarks as JSON!");
    } catch (err: any) {
      toast.error("Failed to copy JSON: " + (err?.message || "Clipboard denied"));
    }
  };

  const handleOpenDriveSync = () => {
    setDriveSyncMounted(true);
    setDriveSyncOpen(true);
  };

  const handleOpenOptions = () => {
    if (typeof chrome !== "undefined" && chrome.runtime?.openOptionsPage) {
      chrome.runtime.openOptionsPage();
    }
  };

  const canAutoSync = useCallback(
    () => !editingTimestamp && !showAddForm && !submitting,
    [editingTimestamp, showAddForm, submitting]
  );

  const handleDriveSyncComplete = useCallback(() => {
    loadVideos(false);
    toast.success("Google Drive sync complete!");
  }, [loadVideos]);

  const handleDriveSyncError = useCallback((message: string) => {
    toast.error(message);
  }, []);

  const activateTab = (nextTab: SidePanelTab, focusTab = false) => {
    setActiveTab(nextTab);
    if (nextTab === "current") {
      refreshActiveTabInfo();
      if (focusTab) tabCurrentRef.current?.focus();
    } else if (focusTab) {
      tabAllRef.current?.focus();
    }
  };

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      activateTab(activeTab === "current" ? "all" : "current", true);
    } else if (e.key === "Home") {
      e.preventDefault();
      activateTab("current", true);
    } else if (e.key === "End") {
      e.preventDefault();
      activateTab("all", true);
    }
  };

  return (
    <div className="sidepanel-container">
      <div className="sidepanel-top">
        <header className="sidepanel-header">
          <div className="header-brand">
            <FaBookmark className="brand-icon" aria-hidden="true" />
            <h1>YouTube Bookmarks</h1>
          </div>
          <button
            type="button"
            className="icon-btn header-options-btn"
            aria-label="Open sync and import options"
            title="Sync & Options"
            onClick={handleOpenOptions}
          >
            <FaCog aria-hidden="true" />
          </button>
        </header>

        {/* Two-Tab Navigation */}
        <div
          className="sidepanel-tabs"
          role="tablist"
          aria-label="Bookmark views"
        >
          <button
            ref={tabCurrentRef}
            type="button"
            role="tab"
            id="tab-current"
            aria-selected={activeTab === "current"}
            aria-controls="panel-current"
            tabIndex={activeTab === "current" ? 0 : -1}
            className={`tab-btn ${activeTab === "current" ? "is-active" : ""}`}
            onClick={() => activateTab("current")}
            onKeyDown={handleTabKeyDown}
          >
            <span>Current Video</span>
            {activeTabInfo && (
              <span className="tab-badge">
                {currentVideo?.timestamps.length ?? 0}
              </span>
            )}
          </button>
          <button
            ref={tabAllRef}
            type="button"
            role="tab"
            id="tab-all"
            aria-selected={activeTab === "all"}
            aria-controls="panel-all"
            tabIndex={activeTab === "all" ? 0 : -1}
            className={`tab-btn ${activeTab === "all" ? "is-active" : ""}`}
            onClick={() => activateTab("all")}
            onKeyDown={handleTabKeyDown}
          >
            <span>All Videos</span>
            <span className="tab-badge">{videos.length}</span>
          </button>
        </div>
      </div>

      {/* Scrollable Main Content with bottom padding above fixed footer */}
      <main className="sidepanel-main">
        {activeTab === "current" ? (
          <section
            id="panel-current"
            role="tabpanel"
            aria-labelledby="tab-current"
            className="tab-panel"
          >
            {!activeTabInfo ? (
              <div className="empty-state">
                <p className="empty-title">No YouTube video active</p>
                <p className="empty-subtitle">
                  Open any YouTube video tab to quickly add and jump to
                  timestamps here.
                </p>
                <div className="empty-actions">
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => setActiveTab("all")}
                  >
                    Browse All Videos
                  </button>
                  <a
                    className="btn-secondary"
                    href="https://www.youtube.com"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Open YouTube
                  </a>
                </div>
              </div>
            ) : (
              <>
                <div className="current-video-banner">
                  <span className="current-video-label">Now watching</span>
                  <h2
                    className="current-video-title"
                    title={currentVideo?.title || activeTabInfo.title}
                  >
                    {currentVideo?.title || activeTabInfo.title}
                  </h2>
                </div>

                {/* Direct Bookmark Form for Current Video */}
                <form
                  className="add-bookmark-form current-add-form"
                  aria-labelledby="current-add-title"
                  onSubmit={handleAddCurrentVideoBookmark}
                  noValidate
                >
                  <div className="form-header">
                    <h3 id="current-add-title">Add to Current Video</h3>
                    <button
                      type="button"
                      className="use-tab-btn"
                      onClick={handleCaptureCurrentTime}
                    >
                      <FaClock aria-hidden="true" />
                      <span>Use current time</span>
                    </button>
                  </div>

                  <div className="form-group">
                    <label htmlFor="currentTimestamp">
                      Timestamp <span aria-hidden="true">*</span>
                    </label>
                    <input
                      ref={currentTsInputRef}
                      id="currentTimestamp"
                      name="currentTimestamp"
                      type="text"
                      inputMode="numeric"
                      placeholder="MM:SS or HH:MM:SS (e.g., 01:23)"
                      value={currentTimestamp}
                      onChange={(e) => {
                        const value = e.target.value;
                        updateCurrentDraft(activeTabInfo.videoId, (prev) => ({
                          ...prev,
                          timestamp: value,
                          error: null,
                        }));
                      }}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      required
                      aria-invalid={currentFormError ? "true" : undefined}
                      aria-describedby={
                        currentFormError ? "currentTimestamp-error" : undefined
                      }
                    />
                    {currentFormError && (
                      <p
                        id="currentTimestamp-error"
                        className="field-error"
                        role="alert"
                      >
                        {currentFormError}
                      </p>
                    )}
                  </div>

                  <div className="form-group">
                    <label htmlFor="currentDescription">Description</label>
                    <MarkdownEditor
                      id="currentDescription"
                      name="currentDescription"
                      rows={3}
                      placeholder="Write a note (supports Markdown)..."
                      value={currentDescription}
                      activeTab={currentDescTab}
                      onTabChange={setCurrentDescTab}
                      compactPreview
                      onChange={(value) => {
                        updateCurrentDraft(activeTabInfo.videoId, (prev) => ({
                          ...prev,
                          description: value,
                        }));
                      }}
                    />
                  </div>

                  <button
                    type="submit"
                    className="btn-primary current-submit-btn"
                    disabled={submitting}
                  >
                    <FaPlus aria-hidden="true" />
                    <span>
                      {submitting ? "Saving..." : "Add Bookmark"}
                    </span>
                  </button>
                </form>

                {/* Current Video Timestamps List */}
                <div className="current-timestamps-section">
                  <div className="list-toolbar">
                    <span className="list-stats">
                      {currentVideoSortedTimestamps.length}{" "}
                      {currentVideoSortedTimestamps.length === 1
                        ? "bookmark"
                        : "bookmarks"}{" "}
                      on this video
                    </span>
                  </div>

                  {currentVideoSortedTimestamps.length === 0 ? (
                    <div className="empty-state compact">
                      <p className="empty-title">No timestamps yet</p>
                      <p className="empty-subtitle">
                        Use the form above or press <kbd>Ctrl+B</kbd> on the
                        video player.
                      </p>
                    </div>
                  ) : (
                    <ul
                      className="timestamps-list standalone-timestamps"
                      role="list"
                    >
                      {currentVideoSortedTimestamps.map((ts) => (
                        <BookmarkRow
                          key={`${activeTabInfo.videoId}:${ts.timestamp}`}
                          timestamp={ts}
                          videoTitle={
                            currentVideo?.title || activeTabInfo.title
                          }
                          actionKind="seek"
                          onActivateTimestamp={() =>
                            handleSeekCurrentVideo(
                              activeTabInfo.videoId,
                              ts.timestamp
                            )
                          }
                          onEdit={() =>
                            currentVideo && openEditModal(currentVideo, ts)
                          }
                          onDelete={() =>
                            setConfirmTarget({
                              kind: "timestamp",
                              videoId: activeTabInfo.videoId,
                              title:
                                currentVideo?.title || activeTabInfo.title,
                              timestamp: ts.timestamp,
                            })
                          }
                        />
                      ))}
                    </ul>
                  )}
                </div>
              </>
            )}
          </section>
        ) : (
          <section
            id="panel-all"
            role="tabpanel"
            aria-labelledby="tab-all"
            className="tab-panel"
          >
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
                        setFormErrors((prev) => ({
                          ...prev,
                          videoUrl: undefined,
                        }));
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
                    <p
                      id="timestamp-error"
                      className="field-error"
                      role="alert"
                    >
                      {formErrors.timestamp}
                    </p>
                  )}
                </div>

                <div className="form-group">
                  <label htmlFor="description">Description</label>
                  <MarkdownEditor
                    id="description"
                    name="description"
                    rows={3}
                    placeholder="What happens at this timestamp? (supports Markdown)"
                    value={description}
                    activeTab={addDescTab}
                    onTabChange={setAddDescTab}
                    compactPreview
                    onChange={setDescription}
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
                  Press <kbd>Ctrl+B</kbd> while watching YouTube or add one
                  manually above.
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
                          const nextOpen = (
                            e.currentTarget as HTMLDetailsElement
                          ).open;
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
                                <BookmarkRow
                                  key={`${video.id}:${ts.timestamp}`}
                                  timestamp={ts}
                                  videoTitle={video.title}
                                  actionKind="open"
                                  onActivateTimestamp={() =>
                                    handlePlayTimestamp(video.id, ts.timestamp)
                                  }
                                  onEdit={() => openEditModal(video, ts)}
                                  onDelete={() =>
                                    setConfirmTarget({
                                      kind: "timestamp",
                                      videoId: video.id,
                                      title: video.title,
                                      timestamp: ts.timestamp,
                                    })
                                  }
                                />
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
          </section>
        )}
      </main>

      {/* Fixed Bottom Utilities Bar */}
      <footer className="sidepanel-footer" aria-label="Bookmark utilities">
        <button
          type="button"
          className="footer-action-btn copy-json-btn"
          onClick={handleCopyJson}
          title="Copy all bookmarks as JSON"
        >
          <FaCopy aria-hidden="true" />
          <span>Copy JSON</span>
        </button>

        <a
          className="footer-action-btn table-link-btn"
          href="https://ytbookmarkertable.netlify.app/"
          target="_blank"
          rel="noopener noreferrer"
          title="Open Bookmarks Table viewer"
        >
          <FaTable aria-hidden="true" />
          <span>Table</span>
          <FaExternalLinkAlt className="footer-ext-icon" aria-hidden="true" />
        </a>

        <button
          type="button"
          className="footer-action-btn drive-sync-btn"
          onClick={handleOpenDriveSync}
          title="Sync bookmarks with Google Drive"
        >
          <FaGoogleDrive aria-hidden="true" />
          <span>Drive Sync</span>
        </button>
      </footer>

      {/* Lazy-loaded Google Drive Sync Modal */}
      {driveSyncMounted && (
        <DriveSyncErrorBoundary onReset={() => setDriveSyncOpen(false)}>
          <Suspense
            fallback={
              <div className="drive-loading-pill" role="status">
                Loading Google Drive Sync…
              </div>
            }
          >
            <LazyDriveSyncWidget
              variant="modal"
              isOpen={driveSyncOpen}
              onClose={() => setDriveSyncOpen(false)}
              canAutoSync={canAutoSync}
              onSyncComplete={handleDriveSyncComplete}
              onError={handleDriveSyncError}
            />
          </Suspense>
        </DriveSyncErrorBoundary>
      )}

      {/* Native Full-Width Bottom Sheet for Markdown Description Editing & Preview */}
      <dialog
        ref={editDialogRef}
        className="sp-bottom-sheet"
        aria-labelledby="edit-dialog-title"
        {...({ closedby: "any" } as any)}
        onClose={() => {
          if (editDialogRef.current) {
            editDialogRef.current.returnValue = "";
          }
          closeEditSheet();
        }}
      >
        {(editingTimestamp ?? renderedEditTarget) && (
          <form className="bottom-sheet-form" onSubmit={handleSaveEdit}>
            <div className="bottom-sheet-handle" aria-hidden="true" />
            <div className="bottom-sheet-header">
              <div className="bottom-sheet-title-wrap">
                <h1 id="edit-dialog-title">Edit Bookmark</h1>
                <div className="dialog-meta">
                  <span className="dialog-timestamp-pill">
                    {(editingTimestamp ?? renderedEditTarget)!.timestamp.timestamp}
                  </span>
                  <span className="dialog-video-name">
                    {(editingTimestamp ?? renderedEditTarget)!.videoTitle}
                  </span>
                </div>
              </div>
              <div className="bottom-sheet-header-actions">
                <button
                  type="button"
                  className="icon-btn copy-ts-btn"
                  disabled={!editDescription.trim()}
                  data-copied={editCopyState === "copied" ? "" : undefined}
                  aria-label="Copy markdown description"
                  title="Copy markdown description"
                  onClick={handleCopyEditDescription}
                >
                  {editCopyState === "copied" ? (
                    <FaCheck aria-hidden="true" />
                  ) : (
                    <FaCopy aria-hidden="true" />
                  )}
                </button>
                <span
                  className="visually-hidden"
                  role="status"
                  aria-live="polite"
                >
                  {editCopyAnnouncement}
                </span>
                <button
                  type="button"
                  className="icon-btn dialog-close-btn"
                  aria-label="Close edit sheet"
                  onClick={closeEditSheet}
                >
                  <FaTimes aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="bottom-sheet-body">
              {editError && (
                <p className="bottom-sheet-error" role="alert">
                  {editError}
                </p>
              )}
              <MarkdownEditor
                id="edit-description-input"
                name="editDescription"
                value={editDescription}
                onChange={(val) => {
                  setEditDescription(val);
                  if (editError) setEditError(null);
                }}
                activeTab={editTab}
                onTabChange={setEditTab}
                textareaRef={editTextareaRef}
                fillHeight
                ariaLabel="Bookmark description in Markdown"
                placeholder="Write notes using Markdown (# heading, **bold**, lists, `code`, tables, links)..."
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                    e.preventDefault();
                    void saveEdit();
                  }
                }}
              />
            </div>

            <div className="bottom-sheet-footer">
              <button
                type="button"
                className="btn-secondary"
                onClick={closeEditSheet}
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
