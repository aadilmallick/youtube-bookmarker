import React, { useRef, useState } from "react";
import MarkdownRenderer from "./MarkdownRenderer";

export type MarkdownEditorTab = "write" | "preview";

export interface MarkdownEditorProps {
  id: string;
  name?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  rows?: number;
  disabled?: boolean;
  fillHeight?: boolean;
  textareaRef?: React.RefObject<HTMLTextAreaElement>;
  activeTab?: MarkdownEditorTab;
  onTabChange?: (tab: MarkdownEditorTab) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  ariaLabel?: string;
  compactPreview?: boolean;
}

export const MarkdownEditor: React.FC<MarkdownEditorProps> = ({
  id,
  name,
  value,
  onChange,
  placeholder = "Supports Markdown (headings, lists, code, links, tables)...",
  rows = 3,
  disabled = false,
  fillHeight = false,
  textareaRef,
  activeTab,
  onTabChange,
  onKeyDown,
  ariaLabel,
  compactPreview = false,
}) => {
  const [internalTab, setInternalTab] = useState<MarkdownEditorTab>("write");
  const writeTabRef = useRef<HTMLButtonElement>(null);
  const previewTabRef = useRef<HTMLButtonElement>(null);
  const fallbackTextareaRef = useRef<HTMLTextAreaElement>(null);

  const tab = activeTab ?? internalTab;
  const resolvedTextareaRef = textareaRef ?? fallbackTextareaRef;

  const setTab = (next: MarkdownEditorTab, focusTab = false) => {
    if (activeTab === undefined) {
      setInternalTab(next);
    }
    onTabChange?.(next);
    if (focusTab) {
      if (next === "write") {
        writeTabRef.current?.focus();
      } else {
        previewTabRef.current?.focus();
      }
    }
  };

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      setTab(tab === "write" ? "preview" : "write", true);
    } else if (e.key === "Home") {
      e.preventDefault();
      setTab("write", true);
    } else if (e.key === "End") {
      e.preventDefault();
      setTab("preview", true);
    }
  };

  const writeTabId = `${id}-tab-write`;
  const previewTabId = `${id}-tab-preview`;
  const writePanelId = `${id}-panel-write`;
  const previewPanelId = `${id}-panel-preview`;

  return (
    <div className={`md-editor ${fillHeight ? "is-fill" : ""}`}>
      <div
        className="md-editor-tabs"
        role="tablist"
        aria-label="Description editor mode"
      >
        <button
          ref={writeTabRef}
          type="button"
          role="tab"
          id={writeTabId}
          aria-selected={tab === "write"}
          aria-controls={writePanelId}
          tabIndex={tab === "write" ? 0 : -1}
          className="md-editor-tab"
          onClick={() => setTab("write")}
          onKeyDown={handleTabKeyDown}
        >
          Markdown
        </button>
        <button
          ref={previewTabRef}
          type="button"
          role="tab"
          id={previewTabId}
          aria-selected={tab === "preview"}
          aria-controls={previewPanelId}
          tabIndex={tab === "preview" ? 0 : -1}
          className="md-editor-tab"
          onClick={() => setTab("preview")}
          onKeyDown={handleTabKeyDown}
        >
          Preview
        </button>
      </div>

      <div
        id={writePanelId}
        role="tabpanel"
        aria-labelledby={writeTabId}
        hidden={tab !== "write"}
        className="md-editor-panel"
      >
        <textarea
          ref={resolvedTextareaRef}
          id={id}
          name={name}
          rows={rows}
          className="md-editor-textarea"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          disabled={disabled}
          aria-label={ariaLabel}
        />
      </div>

      <div
        id={previewPanelId}
        role="tabpanel"
        aria-labelledby={previewTabId}
        hidden={tab !== "preview"}
        className="md-editor-panel"
      >
        <div
          className="md-editor-preview"
          tabIndex={tab === "preview" ? 0 : undefined}
        >
          {value.trim() ? (
            <MarkdownRenderer content={value} compact={compactPreview} />
          ) : (
            <p className="md-editor-empty">Nothing to preview yet.</p>
          )}
        </div>
      </div>
    </div>
  );
};

export default MarkdownEditor;
