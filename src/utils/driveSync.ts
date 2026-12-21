import {
  AuthRequiredError,
  DRIVE_FILE_SCOPE,
  createDriveSync,
  type DriveSession,
  type DriveSyncEngine,
  type Schema,
  type StorageAdapter,
  type SyncStatus,
} from "drive-sync-protocol";
import { Video, getSyncBookmarks, storeSync } from "./storage";

declare const __GOOGLE_CLIENT_ID__: string | undefined;
declare const __GOOGLE_PICKER_API_KEY__: string | undefined;

export const GOOGLE_CLIENT_ID: string =
  typeof __GOOGLE_CLIENT_ID__ !== "undefined" ? __GOOGLE_CLIENT_ID__.trim() : "";

export const GOOGLE_PICKER_API_KEY: string =
  typeof __GOOGLE_PICKER_API_KEY__ !== "undefined"
    ? __GOOGLE_PICKER_API_KEY__.trim()
    : "";

const DRIVE_META_STORAGE_KEY = "driveSyncMeta";
const SESSION_CACHE_PREFIX = "driveSyncSession:";

interface CachedToken {
  accessToken: string;
  expiresAt: number;
  accountId: string;
  scope: string;
}

const memoryTokenCache = new Map<string, CachedToken>();

/**
 * Strict synchronous schema validating Video[] for both incoming and outgoing Drive snapshots
 * as well as JSON imports.
 */
export function parseBookmarksPayload(input: unknown): Video[] {
  if (!Array.isArray(input)) {
    throw new Error("Invalid bookmarks format: expected a JSON array of videos.");
  }

  return input.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Invalid video entry at index ${idx}.`);
    }

    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || record.id.trim().length < 4) {
      throw new Error(`Invalid video id at index ${idx}.`);
    }
    if (typeof record.title !== "string") {
      throw new Error(`Invalid video title at index ${idx}.`);
    }
    if (!Array.isArray(record.timestamps)) {
      throw new Error(`Invalid timestamps list for video "${record.id}".`);
    }

    const timestamps = record.timestamps.map((ts, tsIdx) => {
      if (!ts || typeof ts !== "object" || Array.isArray(ts)) {
        throw new Error(
          `Invalid timestamp entry at index ${tsIdx} for video "${record.id}".`
        );
      }
      const tsRec = ts as Record<string, unknown>;
      if (typeof tsRec.timestamp !== "string" || !tsRec.timestamp.trim()) {
        throw new Error(
          `Invalid timestamp string at index ${tsIdx} for video "${record.id}".`
        );
      }
      if (typeof tsRec.description !== "string") {
        throw new Error(
          `Invalid timestamp description at index ${tsIdx} for video "${record.id}".`
        );
      }
      return {
        timestamp: tsRec.timestamp,
        description: tsRec.description,
      };
    });

    return {
      id: record.id,
      title: record.title,
      timestamps,
    };
  });
}

export const bookmarksSchema: Schema<Video[]> = {
  parse: parseBookmarksPayload,
};

/**
 * Storage adapter bridging chrome.storage.local bookmarks and drive-sync-protocol metadata
 * so Options and Side Panel share the same local bookmarks and Drive Sync state.
 */
export function createChromeBookmarksAdapter(): StorageAdapter<Video[]> {
  return {
    async exportState() {
      const videos = await getSyncBookmarks();
      return { data: parseBookmarksPayload(videos) };
    },
    async importState(payload) {
      const validated = parseBookmarksPayload(payload.data);
      await storeSync({ videos: validated });
    },
    async getMeta(key: string): Promise<string | null> {
      return new Promise((resolve) => {
        if (typeof chrome === "undefined" || !chrome.storage?.local) {
          resolve(localStorage.getItem(`${DRIVE_META_STORAGE_KEY}:${key}`));
          return;
        }
        chrome.storage.local.get([DRIVE_META_STORAGE_KEY], (result) => {
          const map = (result?.[DRIVE_META_STORAGE_KEY] || {}) as Record<
            string,
            string
          >;
          resolve(typeof map[key] === "string" ? map[key] : null);
        });
      });
    },
    async setMeta(key: string, value: string): Promise<void> {
      return new Promise((resolve, reject) => {
        if (typeof chrome === "undefined" || !chrome.storage?.local) {
          localStorage.setItem(`${DRIVE_META_STORAGE_KEY}:${key}`, value);
          resolve();
          return;
        }
        chrome.storage.local.get([DRIVE_META_STORAGE_KEY], (result) => {
          const map = {
            ...((result?.[DRIVE_META_STORAGE_KEY] || {}) as Record<
              string,
              string
            >),
            [key]: value,
          };
          chrome.storage.local.set({ [DRIVE_META_STORAGE_KEY]: map }, () => {
            if (chrome.runtime?.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
              return;
            }
            resolve();
          });
        });
      });
    },
  };
}

async function readSessionToken(cacheKey: string): Promise<CachedToken | null> {
  const mem = memoryTokenCache.get(cacheKey);
  if (mem) return mem;

  if (typeof chrome !== "undefined" && chrome.storage?.session) {
    return new Promise((resolve) => {
      chrome.storage.session.get([cacheKey], (result) => {
        const entry = result?.[cacheKey] as CachedToken | undefined;
        if (entry?.accessToken) {
          memoryTokenCache.set(cacheKey, entry);
          resolve(entry);
        } else {
          resolve(null);
        }
      });
    });
  }
  return null;
}

async function writeSessionToken(
  cacheKey: string,
  entry: CachedToken
): Promise<void> {
  memoryTokenCache.set(cacheKey, entry);
  if (typeof chrome !== "undefined" && chrome.storage?.session) {
    await new Promise<void>((resolve) => {
      chrome.storage.session.set({ [cacheKey]: entry }, () => resolve());
    });
  }
}

async function clearSessionTokens(clientId: string): Promise<string[]> {
  const tokens: string[] = [];
  const prefix = `${SESSION_CACHE_PREFIX}${clientId}:`;

  for (const [k, v] of memoryTokenCache.entries()) {
    if (k.startsWith(prefix)) {
      tokens.push(v.accessToken);
      memoryTokenCache.delete(k);
    }
  }

  if (typeof chrome !== "undefined" && chrome.storage?.session) {
    await new Promise<void>((resolve) => {
      chrome.storage.session.get(null, (all) => {
        const keysToRemove = Object.keys(all || {}).filter((k) =>
          k.startsWith(prefix)
        );
        for (const k of keysToRemove) {
          const val = all[k] as CachedToken | undefined;
          if (val?.accessToken && !tokens.includes(val.accessToken)) {
            tokens.push(val.accessToken);
          }
        }
        if (keysToRemove.length === 0) {
          resolve();
          return;
        }
        chrome.storage.session.remove(keysToRemove, () => resolve());
      });
    });
  }

  return tokens;
}

function generateOAuthState(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function fetchDriveAccountId(accessToken: string): Promise<string> {
  const res = await fetch(
    "https://www.googleapis.com/drive/v3/about?fields=user(permissionId,emailAddress)",
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
    }
  );
  if (!res.ok) {
    throw new Error(
      `Could not verify Google Drive account (${res.status} ${res.statusText}).`
    );
  }
  const data = await res.json();
  if (!data?.user?.permissionId) {
    throw new Error("Could not verify Google Drive account ID.");
  }
  return String(data.user.permissionId);
}

export function getExtensionRedirectUrl(): string {
  if (typeof chrome !== "undefined" && chrome.identity?.getRedirectURL) {
    return chrome.identity.getRedirectURL();
  }
  return "";
}

export function isChromeIdentityAvailable(): boolean {
  return (
    typeof chrome !== "undefined" &&
    Boolean(chrome.identity?.launchWebAuthFlow) &&
    Boolean(chrome.identity?.getRedirectURL)
  );
}

/**
 * MV3-compliant DriveSession powered by chrome.identity.launchWebAuthFlow.
 * Avoids injecting remote Google Identity scripts (which Chrome MV3 CSP forbids).
 */
export function createChromeExtensionAuth(clientId: string): DriveSession {
  const trimmedClientId = clientId.trim();

  return {
    clientId: trimmedClientId,
    async token(scope, interactive, expectedAccount, rejectedExpiry) {
      if (!trimmedClientId) {
        throw new Error(
          "Google OAuth Client ID is not configured. Add GOOGLE_CLIENT_ID to .env (or GitHub secrets) and rebuild."
        );
      }

      const cacheKey = `${SESSION_CACHE_PREFIX}${trimmedClientId}:${scope}`;
      const cached = await readSessionToken(cacheKey);

      if (
        cached &&
        cached.expiresAt > Date.now() + 60_000 &&
        cached.expiresAt !== rejectedExpiry &&
        (!expectedAccount || cached.accountId === expectedAccount)
      ) {
        return {
          accessToken: cached.accessToken,
          expiresAt: cached.expiresAt,
          accountId: cached.accountId,
        };
      }

      if (!interactive) {
        throw new AuthRequiredError();
      }

      if (!isChromeIdentityAvailable()) {
        throw new Error(
          "Chrome identity API is unavailable. Reload the extension and ensure the identity permission is granted."
        );
      }

      const redirectUri = chrome.identity.getRedirectURL();
      const state = generateOAuthState();
      const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      authUrl.searchParams.set("client_id", trimmedClientId);
      authUrl.searchParams.set("response_type", "token");
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("scope", scope);
      authUrl.searchParams.set("state", state);
      authUrl.searchParams.set("include_granted_scopes", "false");
      authUrl.searchParams.set(
        "prompt",
        scope === DRIVE_FILE_SCOPE ? "select_account" : "consent"
      );

      const responseUrl = await new Promise<string>((resolve, reject) => {
        chrome.identity.launchWebAuthFlow(
          { url: authUrl.toString(), interactive: true },
          (callbackUrl) => {
            if (chrome.runtime?.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
              return;
            }
            if (!callbackUrl) {
              reject(new Error("Google sign-in was cancelled."));
              return;
            }
            resolve(callbackUrl);
          }
        );
      });

      const hash = new URL(responseUrl).hash.replace(/^#/, "");
      const params = new URLSearchParams(hash);
      const error = params.get("error");
      if (error) {
        throw new Error(`Google authorization failed: ${error}`);
      }
      if (params.get("state") !== state) {
        throw new Error("OAuth state mismatch. Please try connecting again.");
      }

      const accessToken = params.get("access_token");
      const expiresIn = Number(params.get("expires_in") ?? "3600");
      const grantedScopes = (params.get("scope") || "").split(/\s+/);

      if (!accessToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
        throw new Error("Google did not return a valid access token.");
      }
      if (params.get("scope") && !grantedScopes.includes(scope)) {
        throw new Error(
          "Required Google Drive permission was not granted. Please accept Drive access to sync."
        );
      }

      const accountId = await fetchDriveAccountId(accessToken);
      if (expectedAccount && accountId !== expectedAccount) {
        throw new Error(
          "Signed in with a different Google account than expected. Please choose the matching account."
        );
      }

      const expiresAt = Date.now() + expiresIn * 1000;
      const entry: CachedToken = { accessToken, expiresAt, accountId, scope };
      await writeSessionToken(cacheKey, entry);

      return { accessToken, expiresAt, accountId };
    },

    async disconnect(revoke = false) {
      if (!trimmedClientId) return;
      const tokens = await clearSessionTokens(trimmedClientId);
      if (revoke) {
        await Promise.allSettled(
          tokens.map((t) =>
            fetch(
              `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(t)}`,
              { method: "POST" }
            )
          )
        );
      }
    },
  };
}

export function createBookmarksDriveEngine(options?: {
  canAutoSync?: () => boolean;
  onStatusChange?: (status: SyncStatus) => void;
}): DriveSyncEngine<Video[]> {
  const clientId = GOOGLE_CLIENT_ID;
  const pickerApiKey = GOOGLE_PICKER_API_KEY || undefined;
  // Always use the Chrome extension session so drive-sync-protocol never tries to inject
  // remote accounts.google.com/gsi/client scripts (blocked by MV3 extension CSP).
  const session = createChromeExtensionAuth(clientId);

  return createDriveSync<Video[]>({
    appName: "YouTube Bookmarker",
    folderName: "YouTube Bookmarker Backups",
    clientId,
    pickerApiKey,
    session,
    adapter: createChromeBookmarksAdapter(),
    schema: bookmarksSchema,
    // MV3 extension pages cannot spawn blob: workers
    useWorker: false,
    canAutoSync: options?.canAutoSync,
    onStatusChange: options?.onStatusChange,
  });
}
