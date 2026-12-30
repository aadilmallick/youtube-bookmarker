function legacyCopy(text: string): boolean {
  if (typeof document === "undefined") return false;
  const previousFocus =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
  let host: Element = document.body;
  const ancestorDialog = previousFocus?.closest("dialog");
  if (ancestorDialog) {
    host = ancestorDialog;
  } else {
    try {
      host = document.querySelector("dialog[open]:modal") ?? document.body;
    } catch {
      host = document.body;
    }
  }
  host.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } finally {
    field.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}

/**
 * Copy text using the Async Clipboard API, falling back to execCommand('copy')
 * only if the Clipboard API is unavailable or rejects.
 */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to legacyCopy
    }
  }
  if (!legacyCopy(text)) {
    throw new Error("Copy failed");
  }
}
