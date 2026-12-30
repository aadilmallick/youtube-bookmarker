import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  FaCheck,
  FaCopy,
  FaEdit,
  FaExternalLinkAlt,
  FaPlay,
  FaTrash,
} from "react-icons/fa";
import { toast } from "react-toastify";
import type { Timestamp } from "../utils/storage";
import { copyTextToClipboard } from "../utils/clipboard";
import MarkdownRenderer from "./MarkdownRenderer";

// Track the last live-region message across rows so VoiceOver still announces repeated copies.
let lastCopyAnnouncement = "";

const MAX_COLLAPSED_HEIGHT_PX = 180;

export interface BookmarkRowProps {
  timestamp: Timestamp;
  videoTitle: string;
  actionKind: "seek" | "open";
  onActivateTimestamp: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

export const BookmarkRow: React.FC<BookmarkRowProps> = ({
  timestamp,
  videoTitle,
  actionKind,
  onActivateTimestamp,
  onEdit,
  onDelete,
}) => {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle"
  );
  const [announcement, setAnnouncement] = useState("");
  const [isOverflowing, setIsOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const timerRef = useRef<number | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  const hasDescription = Boolean(timestamp.description.trim());

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (!hasDescription) {
      setIsOverflowing(false);
      setExpanded(false);
      return;
    }
    const el = contentRef.current;
    if (!el) return;

    const measure = () => {
      setIsOverflowing(el.scrollHeight > MAX_COLLAPSED_HEIGHT_PX + 4);
    };
    measure();

    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
  }, [timestamp.description, hasDescription]);

  const reportCopy = (ok: boolean) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    setCopyState(ok ? "copied" : "failed");
    let msg = ok ? "Copied" : "Copy failed";
    if (msg === lastCopyAnnouncement) {
      msg += "\u00A0";
    }
    lastCopyAnnouncement = msg;
    setAnnouncement("");
    requestAnimationFrame(() => setAnnouncement(msg));

    timerRef.current = window.setTimeout(() => {
      setCopyState("idle");
      setAnnouncement("");
      timerRef.current = null;
    }, 1800);
  };

  const handleCopyDescription = async () => {
    if (!hasDescription) return;
    try {
      await copyTextToClipboard(timestamp.description);
      reportCopy(true);
      toast.success("Copied markdown description!");
    } catch {
      reportCopy(false);
      toast.error("Failed to copy description.");
    }
  };

  return (
    <li className="timestamp-item">
      <div className="timestamp-row-header">
        <button
          type="button"
          className="timestamp-link"
          aria-label={
            actionKind === "seek"
              ? `Seek video to ${timestamp.timestamp}`
              : `Open ${videoTitle} at ${timestamp.timestamp} in a new tab`
          }
          onClick={onActivateTimestamp}
        >
          {actionKind === "seek" ? (
            <>
              <FaPlay className="ext-link-icon" aria-hidden="true" />
              <span>{timestamp.timestamp}</span>
            </>
          ) : (
            <>
              <span>{timestamp.timestamp}</span>
              <FaExternalLinkAlt className="ext-link-icon" aria-hidden="true" />
            </>
          )}
        </button>

        <div className="timestamp-actions">
          <span className="copy-control">
            <button
              type="button"
              className="icon-btn copy-ts-btn"
              disabled={!hasDescription}
              data-copied={copyState === "copied" ? "" : undefined}
              data-failed={copyState === "failed" ? "" : undefined}
              aria-label={
                hasDescription
                  ? `Copy markdown description for ${timestamp.timestamp}`
                  : `No description to copy for ${timestamp.timestamp}`
              }
              title={
                hasDescription
                  ? "Copy markdown description"
                  : "No description to copy"
              }
              onClick={handleCopyDescription}
            >
              {copyState === "copied" ? (
                <FaCheck aria-hidden="true" />
              ) : (
                <FaCopy aria-hidden="true" />
              )}
            </button>
            <span className="visually-hidden" role="status">
              {announcement}
            </span>
          </span>
          <button
            type="button"
            className="icon-btn edit-ts-btn"
            aria-label={`Edit description for ${timestamp.timestamp}`}
            title="Edit bookmark"
            onClick={onEdit}
          >
            <FaEdit aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-btn delete-ts-btn"
            aria-label={`Delete bookmark at ${timestamp.timestamp}`}
            title="Delete bookmark"
            onClick={onDelete}
          >
            <FaTrash aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="timestamp-desc-body">
        {hasDescription ? (
          <>
            <div
              ref={contentRef}
              className={`timestamp-md-container ${isOverflowing && !expanded ? "is-clamped" : ""}`}
            >
              <MarkdownRenderer content={timestamp.description} compact />
            </div>
            {isOverflowing && (
              <button
                type="button"
                className="timestamp-expand-btn"
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? "Show less" : "Show more"}
              </button>
            )}
          </>
        ) : (
          <p className="timestamp-empty-desc">No description</p>
        )}
      </div>
    </li>
  );
};

export default BookmarkRow;
