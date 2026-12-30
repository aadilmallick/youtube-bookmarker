import React, { useMemo } from "react";
import Markdown, {
  sanitizer as defaultSanitizer,
  type MarkdownToJSX,
} from "markdown-to-jsx/react";
import "./markdown.scss";

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=]+$/i;

/**
 * Sanitize URLs for Markdown links and images. Delegates to markdown-to-jsx's built-in
 * sanitizer first, then restricts schemes so javascript:, vbscript:, and SVG/HTML data: URLs
 * can never reach rendered DOM attributes.
 */
export function sanitizeMarkdownUrl(
  value: string,
  tag: string,
  attribute: string
): string | null {
  const sanitized = defaultSanitizer(value, tag, attribute);
  if (sanitized === null) return null;

  const trimmed = sanitized.trim();
  if (!trimmed) return null;

  // Relative paths and in-page anchors are safe.
  if (trimmed.startsWith("/") || trimmed.startsWith("#") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    return trimmed;
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    return trimmed;
  }
  if (tag === "a" && attribute === "href" && lower.startsWith("mailto:")) {
    return trimmed;
  }
  if (tag === "img" && attribute === "src" && SAFE_DATA_IMAGE_RE.test(trimmed)) {
    return trimmed;
  }

  // Drop bare schemes like javascript:, vbscript:, data:text/html, data:image/svg+xml, etc.
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return null;
  }

  return trimmed;
}

const SafeMarkdownLink: React.FC<
  React.AnchorHTMLAttributes<HTMLAnchorElement>
> = ({ href, children, ...rest }) => {
  if (!href) {
    return <span>{children}</span>;
  }
  const isExternal = /^https?:\/\//i.test(href);
  if (isExternal) {
    return (
      <a
        {...rest}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
      >
        {children}
      </a>
    );
  }
  return (
    <a {...rest} href={href}>
      {children}
    </a>
  );
};

const SafeMarkdownInput: React.FC<
  React.InputHTMLAttributes<HTMLInputElement>
> = ({ type, checked }) => {
  if (type !== "checkbox") {
    return null;
  }
  return (
    <input
      type="checkbox"
      checked={Boolean(checked)}
      disabled
      readOnly
      tabIndex={-1}
    />
  );
};

const SafeMarkdownImage: React.FC<
  React.ImgHTMLAttributes<HTMLImageElement>
> = ({ src, alt, title, width, height }) => {
  if (!src) return null;
  return (
    <img
      src={src}
      alt={alt ?? ""}
      title={title}
      width={width}
      height={height}
      loading="lazy"
    />
  );
};

export interface MarkdownRendererProps {
  content: string;
  compact?: boolean;
  className?: string;
}

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = ({
  content,
  compact = false,
  className,
}) => {
  const options = useMemo<MarkdownToJSX.Options>(
    () => ({
      disableParsingRawHTML: true,
      forceBlock: true,
      sanitizer: sanitizeMarkdownUrl,
      wrapper: React.Fragment,
      overrides: {
        a: { component: SafeMarkdownLink },
        input: { component: SafeMarkdownInput },
        img: { component: SafeMarkdownImage },
      },
    }),
    []
  );

  const classes = [
    "markdown-body",
    "gh-dark",
    compact ? "is-compact" : "",
    className || "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={classes}>
      <Markdown options={options}>{content}</Markdown>
    </div>
  );
};

export default MarkdownRenderer;
