import {
  AuthRequiredError,
  ConcurrentWriteError,
  DRIVE_FILE_SCOPE,
  DriveManifestSchema,
  DriveRestClient,
  FolderUnavailableError,
  MAX_MANIFEST,
  PersonalFolderMissingError,
  SnapshotUnavailableError,
  SyncConflictError,
  WriteAccessError,
  createDriveSync,
  packSnapshot,
  unpackSnapshot,
  parseDriveFolderId,
  sha256Hex,
  type ConflictContext,
  type ConflictResolution,
  type DriveManifest,
  type DriveSession,
  type DriveSyncEngine,
  type Schema,
  type SnapshotHistoryEntry,
  type StorageAdapter,
  type SyncStatus,
} from "drive-sync-protocol";
import {
  Video,
  getBookmarksSnapshot,
  replaceBookmarksIfUnchanged,
} from "./storage";

export {
  AuthRequiredError,
  ConcurrentWriteError,
  FolderUnavailableError,
  PersonalFolderMissingError,
  SnapshotUnavailableError,
  SyncConflictError,
  WriteAccessError,
  parseDriveFolderId,
  type ConflictContext,
  type ConflictResolution,
  type DriveManifest,
  type SnapshotHistoryEntry,
};

declare const __GOOGLE_CLIENT_ID__: string | undefined;
declare const __GOOGLE_PICKER_API_KEY__: string | undefined;

export const GOOGLE_CLIENT_ID: string =
  typeof __GOOGLE_CLIENT_ID__ !== "undefined" ? __GOOGLE_CLIENT_ID__.trim() : "";

export const GOOGLE_PICKER_API_KEY: string =
  typeof __GOOGLE_PICKER_API_KEY__ !== "undefined"
    ? __GOOGLE_PICKER_API_KEY__.trim()
    : "";

export const DRIVE_APP_NAME = "YouTube Bookmarker";
export const DRIVE_FOLDER_NAME = "YouTube Bookmarker Backups";

const DRIVE_META_STORAGE_KEY = "driveSyncMeta";
const SESSION_CACHE_PREFIX = "driveSyncSession:";
const SESSION_ACTIVE_PREFIX = "driveSyncActiveSession:";
const SESSION_DISCONNECT_PREFIX = "driveSyncDisconnect:";

interface CachedToken {
  accessToken: string;
  expiresAt: number;
  accountId: string;
  scope: string;
  sessionId: string;
}

const memoryTokenCache = new Map<string, CachedToken>();
const memoryActiveSessions = new Map<string, string>();
const localDisconnectNonces = new Set<string>();
const remoteDisconnectListeners = new Map<string, Set<() => void>>();

let sessionChangeListenerRegistered = false;

function ensureSessionStorageListener(): void {
  if (
    sessionChangeListenerRegistered ||
    typeof chrome === "undefined" ||
    !chrome.storage?.onChanged
  ) {
    return;
  }
  sessionChangeListenerRegistered = true;

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "session") return;

    for (const [key, change] of Object.entries(changes)) {
      if (key.startsWith(SESSION_CACHE_PREFIX)) {
        const next = change.newValue as CachedToken | undefined;
        if (next?.accessToken && next?.sessionId) {
          memoryTokenCache.set(key, next);
        } else {
          memoryTokenCache.delete(key);
        }
        continue;
      }

      if (key.startsWith(SESSION_ACTIVE_PREFIX)) {
        const clientId = key.slice(SESSION_ACTIVE_PREFIX.length);
        if (typeof change.newValue === "string" && change.newValue) {
          memoryActiveSessions.set(clientId, change.newValue);
        } else {
          memoryActiveSessions.delete(clientId);
        }
        continue;
      }

      if (key.startsWith(SESSION_DISCONNECT_PREFIX)) {
        const clientId = key.slice(SESSION_DISCONNECT_PREFIX.length);
        const nonce = change.newValue;
        if (typeof nonce === "string" && nonce) {
          if (localDisconnectNonces.has(nonce)) {
            localDisconnectNonces.delete(nonce);
            continue;
          }
          // Evict all in-memory tokens and active session state for this client immediately
          const prefix = `${SESSION_CACHE_PREFIX}${clientId}:`;
          for (const k of Array.from(memoryTokenCache.keys())) {
            if (k.startsWith(prefix)) {
              memoryTokenCache.delete(k);
            }
          }
          memoryActiveSessions.delete(clientId);

          const listeners = remoteDisconnectListeners.get(clientId);
          if (listeners) {
            for (const cb of Array.from(listeners)) {
              try {
                cb();
              } catch {
                // Ignore listener errors
              }
            }
          }
        }
      }
    }
  });
}

/**
 * Subscribe to Disconnect events initiated in another extension page (e.g. Options vs Side Panel).
 */
export function subscribeRemoteDisconnect(
  clientId: string,
  callback: () => void
): () => void {
  const trimmed = clientId.trim();
  if (!trimmed) return () => {};
  ensureSessionStorageListener();
  let set = remoteDisconnectListeners.get(trimmed);
  if (!set) {
    set = new Set();
    remoteDisconnectListeners.set(trimmed, set);
  }
  set.add(callback);
  return () => {
    set?.delete(callback);
    if (set && set.size === 0) {
      remoteDisconnectListeners.delete(trimmed);
    }
  };
}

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
 * Uses the shared videos write lock and revision CAS to prevent silent overwrites
 * between Drive restore and concurrent local bookmark edits/imports.
 */
export function createChromeBookmarksAdapter(): StorageAdapter<Video[]> {
  let lastExportedRevision: number | null = null;
  let lastExportedJson: string | undefined;

  return {
    async exportState() {
      const { videos, revision } = await getBookmarksSnapshot();
      const validated = parseBookmarksPayload(videos);
      lastExportedRevision = revision;
      lastExportedJson = JSON.stringify(videos);
      return { data: validated };
    },
    async importState(payload) {
      const validated = parseBookmarksPayload(payload.data);
      if (lastExportedRevision === null) {
        throw new ConcurrentWriteError(
          "Local bookmarks state could not be verified before restore. Retry the restore."
        );
      }
      const expectedRevision = lastExportedRevision;
      const expectedJson = lastExportedJson;
      const committed = await replaceBookmarksIfUnchanged(
        validated,
        expectedRevision,
        expectedJson
      );
      if (!committed) {
        throw new ConcurrentWriteError(
          "Local bookmarks changed while restoring from Drive. Review changes and retry the restore."
        );
      }
      lastExportedRevision = expectedRevision + 1;
      lastExportedJson = JSON.stringify(validated);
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

async function readSessionState(
  clientId: string,
  cacheKey: string
): Promise<{ entry: CachedToken | null; activeSessionId: string | null }> {
  ensureSessionStorageListener();
  const activeKey = `${SESSION_ACTIVE_PREFIX}${clientId}`;

  if (typeof chrome !== "undefined" && chrome.storage?.session) {
    return new Promise((resolve) => {
      chrome.storage.session.get([cacheKey, activeKey], (result) => {
        const rawEntry = result?.[cacheKey] as CachedToken | undefined;
        const activeSessionId =
          typeof result?.[activeKey] === "string" && result[activeKey]
            ? (result[activeKey] as string)
            : null;

        if (activeSessionId) {
          memoryActiveSessions.set(clientId, activeSessionId);
        } else {
          memoryActiveSessions.delete(clientId);
        }

        if (rawEntry?.accessToken && rawEntry?.sessionId) {
          memoryTokenCache.set(cacheKey, rawEntry);
          resolve({ entry: rawEntry, activeSessionId });
        } else {
          memoryTokenCache.delete(cacheKey);
          resolve({ entry: null, activeSessionId });
        }
      });
    });
  }

  return {
    entry: memoryTokenCache.get(cacheKey) ?? null,
    activeSessionId: memoryActiveSessions.get(clientId) ?? null,
  };
}

async function writeSessionToken(
  clientId: string,
  cacheKey: string,
  entry: CachedToken
): Promise<void> {
  ensureSessionStorageListener();
  const activeKey = `${SESSION_ACTIVE_PREFIX}${clientId}`;
  memoryTokenCache.set(cacheKey, entry);
  memoryActiveSessions.set(clientId, entry.sessionId);

  if (typeof chrome !== "undefined" && chrome.storage?.session) {
    await new Promise<void>((resolve) => {
      chrome.storage.session.set(
        {
          [cacheKey]: entry,
          [activeKey]: entry.sessionId,
        },
        () => resolve()
      );
    });
  }
}

async function clearSessionTokens(clientId: string): Promise<string[]> {
  ensureSessionStorageListener();
  const tokens: string[] = [];
  const prefix = `${SESSION_CACHE_PREFIX}${clientId}:`;
  const activeKey = `${SESSION_ACTIVE_PREFIX}${clientId}`;
  const disconnectKey = `${SESSION_DISCONNECT_PREFIX}${clientId}`;

  for (const [k, v] of Array.from(memoryTokenCache.entries())) {
    if (k.startsWith(prefix)) {
      tokens.push(v.accessToken);
      memoryTokenCache.delete(k);
    }
  }
  memoryActiveSessions.delete(clientId);

  if (typeof chrome !== "undefined" && chrome.storage?.session) {
    const nonce =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random()}`;
    localDisconnectNonces.add(nonce);

    await new Promise<void>((resolve) => {
      chrome.storage.session.get(null, (all) => {
        const keysToRemove = Object.keys(all || {}).filter(
          (k) => k.startsWith(prefix) || k === activeKey
        );
        for (const k of keysToRemove) {
          if (k.startsWith(prefix)) {
            const val = all[k] as CachedToken | undefined;
            if (val?.accessToken && !tokens.includes(val.accessToken)) {
              tokens.push(val.accessToken);
            }
          }
        }
        const finish = () => {
          // Always write a fresh disconnect nonce so peer extension pages receive
          // a storage.onChanged event even if tokens/markers were already absent.
          chrome.storage.session.set({ [disconnectKey]: nonce }, () =>
            resolve()
          );
        };
        if (keysToRemove.length === 0) {
          finish();
          return;
        }
        chrome.storage.session.remove(keysToRemove, finish);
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
 * Avoids injecting remote Google Identity scripts (which Chrome MV3 CSP forbids)
 * and validates shared session state across extension pages on every Drive call.
 */
export function createChromeExtensionAuth(clientId: string): DriveSession {
  const trimmedClientId = clientId.trim();
  let boundSessionId: string | null = null;
  let boundCacheKey: string | null = null;

  ensureSessionStorageListener();

  return {
    clientId: trimmedClientId,

    async validate() {
      if (!trimmedClientId || !boundSessionId || !boundCacheKey) {
        boundSessionId = null;
        boundCacheKey = null;
        throw new AuthRequiredError();
      }
      const { entry, activeSessionId } = await readSessionState(
        trimmedClientId,
        boundCacheKey
      );
      if (
        !entry ||
        !activeSessionId ||
        activeSessionId !== boundSessionId ||
        entry.sessionId !== boundSessionId ||
        entry.expiresAt <= Date.now() + 60_000
      ) {
        boundSessionId = null;
        boundCacheKey = null;
        throw new AuthRequiredError();
      }
    },

    async token(scope, interactive, expectedAccount, rejectedExpiry) {
      if (!trimmedClientId) {
        throw new Error(
          "Google OAuth Client ID is not configured. Add GOOGLE_CLIENT_ID to .env (or GitHub secrets) and rebuild."
        );
      }

      const cacheKey = `${SESSION_CACHE_PREFIX}${trimmedClientId}:${scope}`;
      const { entry: cached, activeSessionId } = await readSessionState(
        trimmedClientId,
        cacheKey
      );

      if (
        cached &&
        activeSessionId &&
        cached.sessionId === activeSessionId &&
        cached.expiresAt > Date.now() + 60_000 &&
        cached.expiresAt !== rejectedExpiry &&
        (!expectedAccount || cached.accountId === expectedAccount)
      ) {
        boundSessionId = cached.sessionId;
        boundCacheKey = cacheKey;
        return {
          accessToken: cached.accessToken,
          expiresAt: cached.expiresAt,
          accountId: cached.accountId,
        };
      }

      if (!interactive) {
        boundSessionId = null;
        boundCacheKey = null;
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
      const sessionId =
        activeSessionId ||
        (typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random()}`);
      const entry: CachedToken = {
        accessToken,
        expiresAt,
        accountId,
        scope,
        sessionId,
      };
      await writeSessionToken(trimmedClientId, cacheKey, entry);
      boundSessionId = sessionId;
      boundCacheKey = cacheKey;

      return { accessToken, expiresAt, accountId };
    },

    async disconnect(revoke = false) {
      boundSessionId = null;
      boundCacheKey = null;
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

export interface InterruptedFirstBackupInfo {
  folderId: string;
  folderName: string;
  archives: Array<{
    id: string;
    name: string;
  }>;
}

async function hasCompletedLocalBaseForFolder(
  folderId: string
): Promise<boolean> {
  const adapter = createChromeBookmarksAdapter();
  const metaKey =
    "__drive_sync__:" +
    JSON.stringify([GOOGLE_CLIENT_ID, DRIVE_APP_NAME, DRIVE_FOLDER_NAME]);
  const raw = await adapter.getMeta?.(metaKey);
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { folderId?: string; rev?: number };
    return (
      parsed.folderId === folderId &&
      typeof parsed.rev === "number" &&
      parsed.rev >= 1
    );
  } catch {
    return false;
  }
}

async function hasTrashedManifestInFolder(
  accessToken: string,
  folderId: string
): Promise<boolean> {
  const escapedId = folderId.replace(/[\\']/g, "\\$&");
  const q = `name = 'manifest.json' and '${escapedId}' in parents and trashed = true`;
  const params = new URLSearchParams({
    q,
    spaces: "drive",
    fields: "files(id)",
    pageSize: "1",
  });
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
    }
  );
  if (!res.ok) {
    // Fail safe: if we cannot check Drive Trash, do not assume no manifest ever existed.
    return true;
  }
  const data = (await res.json()) as { files?: Array<{ id: string }> };
  return Array.isArray(data.files) && data.files.length > 0;
}

async function getActiveSessionAccessToken(): Promise<string | null> {
  if (!GOOGLE_CLIENT_ID) return null;
  const cacheKey = `${SESSION_CACHE_PREFIX}${GOOGLE_CLIENT_ID}:${DRIVE_FILE_SCOPE}`;
  const { entry, activeSessionId } = await readSessionState(
    GOOGLE_CLIENT_ID,
    cacheKey
  );
  if (
    !entry ||
    !activeSessionId ||
    entry.sessionId !== activeSessionId ||
    entry.expiresAt <= Date.now() + 60_000
  ) {
    return null;
  }
  return entry.accessToken;
}

/**
 * Inspect whether a FolderUnavailableError on the personal backup folder was caused by
 * an interrupted initial backup (uncommitted snapshot ZIP uploaded before manifest.json
 * was ever created) rather than a deleted manifest.json.
 */
export async function inspectInterruptedFirstBackup(
  engine: DriveSyncEngine<Video[]>
): Promise<InterruptedFirstBackupInfo | null> {
  if (!engine.isAuthenticated() || engine.selectedFolderId) return null;
  const accessToken = await getActiveSessionAccessToken();
  if (!accessToken) return null;

  const client = new DriveRestClient(async () => accessToken);
  const folder = await client.findPersonalFolder(DRIVE_FOLDER_NAME);
  if (!folder) return null;

  // Must have no active manifest.json
  const manifest = await client.findFileInFolder(folder.id, "manifest.json");
  if (manifest) return null;

  // If this device already completed a revision in this folder, manifest was deleted later
  if (await hasCompletedLocalBaseForFolder(folder.id)) return null;

  // If a manifest.json exists in Drive Trash, user should restore it instead
  if (await hasTrashedManifestInFolder(accessToken, folder.id)) return null;

  const escapedId = folder.id.replace(/[\\']/g, "\\$&");
  const archives: Array<{ id: string; name: string }> = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({
      q: `'${escapedId}' in parents and mimeType = 'application/zip' and trashed = false`,
      spaces: "drive",
      fields: "nextPageToken,incompleteSearch,files(id,name,appProperties)",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const listRes = await fetch(
      `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: "no-store",
      }
    );
    if (!listRes.ok) return null;
    const listData = (await listRes.json()) as {
      nextPageToken?: string;
      incompleteSearch?: boolean;
      files?: Array<{
        id: string;
        name: string;
        appProperties?: Record<string, string>;
      }>;
    };
    if (listData.incompleteSearch || !Array.isArray(listData.files)) {
      return null;
    }
    for (const file of listData.files) {
      if (
        file.appProperties?.driveSyncV1 ||
        /^snapshot-.*-rev\d+\.zip$/.test(file.name)
      ) {
        archives.push({ id: file.id, name: file.name });
      }
    }
    pageToken = listData.nextPageToken;
  } while (pageToken);

  if (archives.length === 0) return null;

  return {
    folderId: folder.id,
    folderName: folder.name || DRIVE_FOLDER_NAME,
    archives,
  };
}

/**
 * Explicit user-confirmed repair for an interrupted first backup:
 * moves uncommitted snapshot ZIP(s) to Drive Trash (preserving bytes for manual recovery
 * without misidentifying them as a committed head) and creates a clean initial backup.
 */
export async function repairInterruptedFirstBackup(
  info: InterruptedFirstBackupInfo,
  engine: DriveSyncEngine<Video[]>
): Promise<void> {
  const accessToken = await getActiveSessionAccessToken();
  if (!accessToken) {
    throw new AuthRequiredError();
  }

  const client = new DriveRestClient(async () => accessToken);

  // Re-verify manifest.json is still absent (neither active nor trashed) before touching files
  const activeManifest = await client.findFileInFolder(
    info.folderId,
    "manifest.json"
  );
  if (activeManifest) {
    throw new Error(
      "A manifest.json now exists in this folder. Refresh Drive Sync instead."
    );
  }
  if (await hasTrashedManifestInFolder(accessToken, info.folderId)) {
    throw new Error(
      "A trashed manifest.json was found in Drive Trash. Restore it there instead of starting over."
    );
  }

  // Move only the identified uncommitted archive ZIPs to Drive Trash (recoverable, non-destructive)
  for (const archive of info.archives) {
    const fileId = encodeURIComponent(archive.id);
    const metaRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}?fields=parents,mimeType,name,appProperties`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: "no-store",
      }
    );
    if (!metaRes.ok) {
      if (metaRes.status === 404) continue;
      throw new Error(
        `Could not verify uncommitted archive (${metaRes.status}).`
      );
    }
    const meta = (await metaRes.json()) as {
      parents?: string[];
      mimeType?: string;
      name?: string;
      appProperties?: Record<string, string>;
    };
    const looksLikeSnapshot =
      Boolean(meta.appProperties?.driveSyncV1) ||
      Boolean(meta.name && /^snapshot-.*-rev\d+\.zip$/.test(meta.name));
    if (
      !meta.parents?.includes(info.folderId) ||
      meta.mimeType !== "application/zip" ||
      !looksLikeSnapshot
    ) {
      continue;
    }
    const trashRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ trashed: true }),
      }
    );
    if (!trashRes.ok) {
      throw new Error(
        `Failed to move uncommitted archive to Drive Trash (${trashRes.status}).`
      );
    }
  }

  // Now that the personal folder has no ambiguous uncommitted ZIPs, create a valid rev 1 backup
  await engine.push();
}

export const DRIVE_PREFS_STORAGE_KEY = "driveSyncPrefs";
export const DEFAULT_MAX_BACKUPS = 10;
export const MIN_MAX_BACKUPS = 1;
export const MAX_MAX_BACKUPS = 100;
export const DEFAULT_AUTO_SYNC_INTERVAL_MIN = 15;
export const MIN_AUTO_SYNC_INTERVAL_MIN = 5;
export const MAX_AUTO_SYNC_INTERVAL_MIN = 300;

export interface DriveSyncPrefs {
  maxBackups: number;
  overwriteLatest: boolean;
  linkedFolderId: string | null;
  linkedFolderName: string | null;
  autoSyncEnabled: boolean;
  autoSyncIntervalMin: number;
}

export const DEFAULT_DRIVE_SYNC_PREFS: DriveSyncPrefs = {
  maxBackups: DEFAULT_MAX_BACKUPS,
  overwriteLatest: false,
  linkedFolderId: null,
  linkedFolderName: null,
  autoSyncEnabled: false,
  autoSyncIntervalMin: DEFAULT_AUTO_SYNC_INTERVAL_MIN,
};

function clampInt(
  value: unknown,
  min: number,
  max: number,
  fallback: number
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const truncated = Math.trunc(value);
  return Math.max(min, Math.min(max, truncated));
}

export function normalizeDriveSyncPrefs(raw: unknown): DriveSyncPrefs {
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  return {
    maxBackups: clampInt(
      obj.maxBackups,
      MIN_MAX_BACKUPS,
      MAX_MAX_BACKUPS,
      DEFAULT_MAX_BACKUPS
    ),
    overwriteLatest: obj.overwriteLatest === true,
    linkedFolderId:
      typeof obj.linkedFolderId === "string" && obj.linkedFolderId.trim()
        ? obj.linkedFolderId.trim()
        : null,
    linkedFolderName:
      typeof obj.linkedFolderName === "string" && obj.linkedFolderName.trim()
        ? obj.linkedFolderName.trim()
        : null,
    autoSyncEnabled: obj.autoSyncEnabled === true,
    autoSyncIntervalMin: clampInt(
      obj.autoSyncIntervalMin,
      MIN_AUTO_SYNC_INTERVAL_MIN,
      MAX_AUTO_SYNC_INTERVAL_MIN,
      DEFAULT_AUTO_SYNC_INTERVAL_MIN
    ),
  };
}

let fallbackDriveSyncLockQueue: Promise<unknown> = Promise.resolve();

async function withDriveSyncLock<T>(
  lockName: string,
  fn: () => Promise<T>
): Promise<T> {
  if (
    typeof navigator !== "undefined" &&
    navigator.locks &&
    typeof navigator.locks.request === "function"
  ) {
    return navigator.locks.request(lockName, fn);
  }
  const next = fallbackDriveSyncLockQueue.then(fn, fn);
  fallbackDriveSyncLockQueue = next.catch(() => {});
  return next;
}

export async function getDriveSyncPrefs(): Promise<DriveSyncPrefs> {
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    return new Promise((resolve) => {
      chrome.storage.local.get([DRIVE_PREFS_STORAGE_KEY], (result) => {
        if (chrome.runtime?.lastError) {
          resolve({ ...DEFAULT_DRIVE_SYNC_PREFS });
          return;
        }
        resolve(normalizeDriveSyncPrefs(result?.[DRIVE_PREFS_STORAGE_KEY]));
      });
    });
  }
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(DRIVE_PREFS_STORAGE_KEY)
        : null;
    return normalizeDriveSyncPrefs(raw ? JSON.parse(raw) : null);
  } catch {
    return { ...DEFAULT_DRIVE_SYNC_PREFS };
  }
}

export async function saveDriveSyncPrefs(
  patch: Partial<DriveSyncPrefs>
): Promise<DriveSyncPrefs> {
  return withDriveSyncLock("youtube-bookmarker:drive-sync-prefs", async () => {
    const current = await getDriveSyncPrefs();
    const next = normalizeDriveSyncPrefs({ ...current, ...patch });

    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      await new Promise<void>((resolve, reject) => {
        chrome.storage.local.set({ [DRIVE_PREFS_STORAGE_KEY]: next }, () => {
          if (chrome.runtime?.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve();
        });
      });
    } else if (typeof localStorage !== "undefined") {
      localStorage.setItem(DRIVE_PREFS_STORAGE_KEY, JSON.stringify(next));
    }

    return next;
  });
}

export function subscribeDriveSyncPrefs(
  callback: (prefs: DriveSyncPrefs) => void
): () => void {
  if (typeof chrome === "undefined" || !chrome.storage?.onChanged) {
    return () => {};
  }
  const listener = (
    changes: { [key: string]: chrome.storage.StorageChange },
    areaName: string
  ) => {
    if (areaName === "local" && changes[DRIVE_PREFS_STORAGE_KEY]) {
      callback(normalizeDriveSyncPrefs(changes[DRIVE_PREFS_STORAGE_KEY].newValue));
    }
  };
  chrome.storage.onChanged.addListener(listener);
  return () => {
    chrome.storage.onChanged.removeListener(listener);
  };
}

export async function hasActiveDriveSession(): Promise<boolean> {
  return (await getActiveSessionAccessToken()) !== null;
}

export type DriveRemoteState = Awaited<
  ReturnType<DriveSyncEngine<Video[]>["fetchManifest"]>
>;

interface LocalDriveBaseline {
  historical?: boolean;
  personalId?: string;
  accountId?: string;
  folderId: string;
  fileId: string;
  rev: number;
  checksum: string;
  local: string;
  deviceId: string;
}

function getDriveMetaKey(engine: {
  clientId: string;
  appName: string;
}): string {
  return (
    "__drive_sync__:" +
    JSON.stringify([engine.clientId, engine.appName, DRIVE_FOLDER_NAME])
  );
}

/**
 * Build the updated manifest and evicted list when replacing the latest snapshot.
 * The new head supersedes history[0], and any entries beyond maxBackups are evicted.
 */
export function buildOverwriteManifestPlan(params: {
  manifest: DriveManifest;
  newHead: SnapshotHistoryEntry;
  maxBackups: number;
}): { nextManifest: DriveManifest; evicted: SnapshotHistoryEntry[] } {
  const { manifest, newHead, maxBackups } = params;
  const clampedLimit = clampInt(
    maxBackups,
    MIN_MAX_BACKUPS,
    MAX_MAX_BACKUPS,
    DEFAULT_MAX_BACKUPS
  );
  const replacedHead = manifest.history[0];
  const combined = [newHead, ...manifest.history.slice(1)];
  const keptHistory = combined.slice(0, clampedLimit);
  const evicted = [
    ...(replacedHead ? [replacedHead] : []),
    ...combined.slice(clampedLimit),
  ];
  const isV2 = manifest.protocolVersion === "2.0";

  const nextManifest = DriveManifestSchema.parse({
    ...manifest,
    protocolVersion: isV2 ? "2.0" : "1.0",
    ...(isV2 ? { blobs: {} } : {}),
    rev: newHead.rev,
    updatedAt: newHead.createdAt,
    deviceId: newHead.deviceId,
    latestSnapshotId: newHead.fileId,
    checksum: newHead.checksum,
    history: keptHistory,
  });

  return { nextManifest, evicted };
}

/**
 * Build the updated manifest and evicted list when deleting one or more older
 * (non-latest) backup entries from history.
 */
export function buildPrunedManifestPlan(params: {
  manifest: DriveManifest;
  removeFileIds: Set<string>;
}): { nextManifest: DriveManifest; evicted: SnapshotHistoryEntry[] } {
  const { manifest, removeFileIds } = params;
  const latestId = manifest.latestSnapshotId ?? manifest.history[0]?.fileId;
  if (latestId && removeFileIds.has(latestId)) {
    throw new Error(
      "Cannot delete the latest version; use Overwrite latest to replace it."
    );
  }

  const keptHistory: SnapshotHistoryEntry[] = [];
  const evicted: SnapshotHistoryEntry[] = [];
  for (const entry of manifest.history) {
    if (removeFileIds.has(entry.fileId)) {
      evicted.push(entry);
    } else {
      keptHistory.push(entry);
    }
  }

  const nextManifest = DriveManifestSchema.parse({
    ...manifest,
    history: keptHistory,
  });

  return { nextManifest, evicted };
}

export interface DriveMutationClientLike {
  findFileInFolder(
    folderId: string,
    fileName: string
  ): Promise<{ id: string; mimeType?: string } | null>;
  readJson<T>(
    id: string
  ): Promise<{ data: T; etag: string | null; hash: string }>;
  uploadFile(params: {
    folderId: string;
    fileName: string;
    mimeType: string;
    content: string | Uint8Array;
    existingFileId?: string;
    etag?: string | null;
    snapshotHash?: string;
  }): Promise<{ id: string; name: string; sha256Checksum?: string }>;
  trashSnapshot(folderId: string, entry: SnapshotHistoryEntry): Promise<void>;
  downloadBinary(id: string, limit?: number): Promise<Uint8Array>;
  checkSnapshot?(parent: string, id: string): Promise<void>;
}

export interface OverwriteDriveDeps {
  getAccessToken?: () => Promise<string | null>;
  createClient?: (
    getToken: () => Promise<string>,
    onUnauthorized?: () => void
  ) => DriveMutationClientLike;
  getMeta?: (key: string) => Promise<string | null>;
  setMeta?: (key: string, value: string) => Promise<void>;
  exportBookmarks?: () => Promise<Video[]>;
  exportBookmarksSnapshot?: () => Promise<{
    videos: Video[];
    revision: number;
    json: string;
  }>;
  importBookmarksIfUnchanged?: (
    videos: Video[],
    expectedRevision: number,
    expectedJson?: string
  ) => Promise<boolean>;
  withLock?: <T>(lockName: string, fn: () => Promise<T>) => Promise<T>;
  now?: () => Date;
}

export interface OverwriteBackupOptions {
  engine: DriveSyncEngine<Video[]>;
  maxBackups: number;
  expectedFolderId?: string;
  auto?: boolean;
  force?: boolean;
  onConflict?: (
    context: ConflictContext
  ) => ConflictResolution | Promise<ConflictResolution>;
  onStatusChange?: (status: SyncStatus) => void;
  onCleanupError?: (error: unknown, fileId: string) => void;
  _deps?: OverwriteDriveDeps;
}

export interface OverwriteBackupResult {
  manifest: DriveManifest;
  unchanged?: boolean;
  cancelled?: boolean;
  restoredRemote?: boolean;
  replacedRev: number | null;
  trashedCount: number;
  cleanupErrors: number;
}

function generateDeviceId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `device-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function triggerZipDownload(blob: Blob, filename: string): void {
  if (typeof document === "undefined" || typeof URL?.createObjectURL !== "function") {
    return;
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}

function parseBaseline(raw: string | null): LocalDriveBaseline | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<LocalDriveBaseline>;
    if (
      typeof parsed?.folderId === "string" &&
      typeof parsed?.rev === "number" &&
      typeof parsed?.fileId === "string" &&
      typeof parsed?.checksum === "string" &&
      typeof parsed?.local === "string"
    ) {
      return {
        historical: parsed.historical,
        personalId: parsed.personalId,
        accountId: parsed.accountId,
        folderId: parsed.folderId,
        fileId: parsed.fileId,
        rev: parsed.rev,
        checksum: parsed.checksum,
        local: parsed.local,
        deviceId:
          typeof parsed.deviceId === "string" && parsed.deviceId
            ? parsed.deviceId
            : generateDeviceId(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function verifyAndPatchManifest(params: {
  client: DriveMutationClientLike;
  folderId: string;
  manifestFileId: string;
  expectedManifestHash?: string;
  nextManifest: DriveManifest;
}): Promise<void> {
  const { client, folderId, manifestFileId, expectedManifestHash, nextManifest } =
    params;
  const content = JSON.stringify(nextManifest);
  if (new TextEncoder().encode(content).length > MAX_MANIFEST) {
    throw new Error("Manifest too large");
  }

  const currentFile = await client.findFileInFolder(folderId, "manifest.json");
  if (!currentFile || currentFile.id !== manifestFileId) {
    throw new ConcurrentWriteError(
      "Remote manifest changed during sync. Refresh and retry."
    );
  }
  if (currentFile.mimeType && currentFile.mimeType !== "application/json") {
    throw new Error("Unexpected manifest file type");
  }

  const currentRead = await client.readJson<unknown>(currentFile.id);
  if (expectedManifestHash && currentRead.hash !== expectedManifestHash) {
    throw new ConcurrentWriteError(
      "Remote manifest changed during sync. Refresh and retry."
    );
  }

  const saved = await client.uploadFile({
    folderId,
    fileName: "manifest.json",
    mimeType: "application/json",
    content,
    existingFileId: manifestFileId,
    etag: currentRead.etag,
  });

  const readBackFile = await client.findFileInFolder(folderId, "manifest.json");
  if (!readBackFile || readBackFile.id !== saved.id || saved.id !== manifestFileId) {
    throw new ConcurrentWriteError();
  }
  const readBack = await client.readJson<unknown>(readBackFile.id);
  const parsedReadBack = DriveManifestSchema.parse(readBack.data);
  if (JSON.stringify(parsedReadBack) !== JSON.stringify(nextManifest)) {
    throw new ConcurrentWriteError();
  }
}

async function trashEvictedSnapshots(
  client: DriveMutationClientLike,
  folderId: string,
  evicted: SnapshotHistoryEntry[],
  onCleanupError?: (error: unknown, fileId: string) => void
): Promise<{ trashedCount: number; cleanupErrors: number }> {
  let trashedCount = 0;
  let cleanupErrors = 0;
  for (const old of evicted) {
    try {
      await client.trashSnapshot(folderId, old);
      trashedCount += 1;
    } catch (err) {
      cleanupErrors += 1;
      onCleanupError?.(err, old.fileId);
    }
  }
  return { trashedCount, cleanupErrors };
}

function createLiveDriveClient(params: {
  engine: DriveSyncEngine<Video[]>;
  getAccessToken: () => Promise<string | null>;
  createClient?: (
    getToken: () => Promise<string>,
    onUnauthorized?: () => void
  ) => DriveMutationClientLike;
}): { client: DriveMutationClientLike; getLiveAccessToken: () => Promise<string> } {
  const { engine, getAccessToken, createClient } = params;
  const expectedAccountId = engine.accountId;

  const getLiveAccessToken = async (): Promise<string> => {
    if (!engine.isAuthenticated()) {
      throw new AuthRequiredError();
    }
    const token = await getAccessToken();
    if (!token) {
      throw new AuthRequiredError();
    }
    if (expectedAccountId && engine.accountId !== expectedAccountId) {
      throw new AuthRequiredError();
    }
    return token;
  };

  const onUnauthorized = () => {
    void engine.disconnect(false);
  };

  const client = createClient
    ? createClient(getLiveAccessToken, onUnauthorized)
    : new DriveRestClient(getLiveAccessToken, onUnauthorized);

  return { client, getLiveAccessToken };
}

/**
 * Upload a new deterministic snapshot ZIP, atomically patch manifest.json so it replaces
 * the previous latest version (and trims history to maxBackups), verify the manifest read-back,
 * update local baseline metadata, and only then move replaced/evicted ZIP(s) to Drive Trash.
 * Never deletes the current snapshot before the replacement is committed and verified.
 */
export async function overwriteLatestBackup(
  options: OverwriteBackupOptions
): Promise<OverwriteBackupResult> {
  const {
    engine,
    maxBackups,
    expectedFolderId,
    auto = false,
    force = false,
    onConflict,
    onStatusChange,
    onCleanupError,
    _deps,
  } = options;

  const adapter = createChromeBookmarksAdapter();
  const getAccessToken = _deps?.getAccessToken ?? getActiveSessionAccessToken;
  const getMeta =
    _deps?.getMeta ?? ((key: string) => adapter.getMeta!(key));
  const setMeta =
    _deps?.setMeta ?? ((key: string, value: string) => adapter.setMeta!(key, value));
  const exportSnapshot =
    _deps?.exportBookmarksSnapshot ??
    (_deps?.exportBookmarks
      ? async () => {
          const videos = parseBookmarksPayload(await _deps.exportBookmarks!());
          return { videos, revision: 0, json: JSON.stringify(videos) };
        }
      : async () => {
          const { videos, revision } = await getBookmarksSnapshot();
          return {
            videos: parseBookmarksPayload(videos),
            revision,
            json: JSON.stringify(videos),
          };
        });
  const importIfUnchanged =
    _deps?.importBookmarksIfUnchanged ?? replaceBookmarksIfUnchanged;
  const lockFn = _deps?.withLock ?? withDriveSyncLock;
  const nowFn = _deps?.now ?? (() => new Date());
  const metaKey = getDriveMetaKey(engine);

  type LockOutcome =
    | { delegate: "push" }
    | { delegate: "none"; result: OverwriteBackupResult };

  const outcome: LockOutcome = await lockFn(metaKey, async () => {
    try {
      const { client, getLiveAccessToken } = createLiveDriveClient({
        engine,
        getAccessToken,
        createClient: _deps?.createClient,
      });
      await getLiveAccessToken();

      onStatusChange?.("checking");
      const base = parseBaseline(await getMeta(metaKey));
      const deviceId = base?.deviceId ?? generateDeviceId();
      const remote = await engine.fetchManifest();
      const { manifest, folderId, manifestFileId } = remote;

      if (expectedFolderId && folderId !== expectedFolderId) {
        throw new Error(
          "Drive folder changed. Check the destination before syncing."
        );
      }

      if (!auto && !remote.canWrite) {
        throw new WriteAccessError(remote.writeError);
      }

      if (!manifestFileId || manifest.history.length === 0) {
        // Delegate creating Version 1 to DriveSyncEngine outside this lock to avoid deadlock.
        return { delegate: "push" };
      }

      const head = manifest.history[0];
      if (!force && remote.unavailable[head.fileId]) {
        throw new SnapshotUnavailableError(
          `Latest version unavailable. ${remote.unavailable[head.fileId]}. Restore it in Drive Trash, choose an older version or make a new backup.`
        );
      }

      onStatusChange?.("hashing");
      const initialSnapshot = await exportSnapshot();
      const data = parseBookmarksPayload(initialSnapshot.videos);
      const bytes = packSnapshot({ data });
      const localChecksum = await sha256Hex(bytes);

      const sameFolder =
        base?.folderId === folderId &&
        (!base.accountId || base.accountId === engine.accountId);
      const sameHead = Boolean(
        sameFolder &&
          base &&
          base.rev === manifest.rev &&
          base.fileId === head.fileId &&
          base.checksum === manifest.checksum
      );

      const saveBaseline = async (
        entry: SnapshotHistoryEntry,
        baselineLocalChecksum = localChecksum
      ) => {
        const nextBaseline: LocalDriveBaseline = {
          historical: false,
          personalId: !engine.selectedFolderId ? folderId : base?.personalId,
          accountId: engine.accountId,
          folderId,
          fileId: entry.fileId,
          rev: entry.rev,
          checksum: entry.checksum,
          local: baselineLocalChecksum,
          deviceId,
        };
        await setMeta(metaKey, JSON.stringify(nextBaseline));
      };

      const restoreHeadInLock = async (): Promise<LockOutcome> => {
        onStatusChange?.("downloading");
        if (engine.selectedFolderId && client.checkSnapshot) {
          await client.checkSnapshot(folderId, head.fileId);
        }
        const stored = await client.downloadBinary(head.fileId, head.sizeBytes);
        if (stored.length !== head.sizeBytes) {
          throw new Error("Downloaded snapshot size mismatch.");
        }
        if ((await sha256Hex(stored)) !== head.checksum) {
          throw new Error("Downloaded snapshot checksum mismatch.");
        }
        const unpacked = unpackSnapshot<unknown>(stored);
        const validatedRemote = parseBookmarksPayload(unpacked.data);

        const currentManifestFile = await client.findFileInFolder(
          folderId,
          "manifest.json"
        );
        if (!currentManifestFile || currentManifestFile.id !== manifestFileId) {
          throw new ConcurrentWriteError(
            "Remote manifest changed during restore. Refresh and retry."
          );
        }
        const currentManifestRead = await client.readJson<unknown>(
          currentManifestFile.id
        );
        if (
          remote.manifestHash &&
          currentManifestRead.hash !== remote.manifestHash
        ) {
          throw new ConcurrentWriteError(
            "Remote manifest changed during restore. Refresh and retry."
          );
        }

        const recheckedSnapshot = await exportSnapshot();
        const recheckedData = parseBookmarksPayload(recheckedSnapshot.videos);
        const recheckedChecksum = await sha256Hex(
          packSnapshot({ data: recheckedData })
        );
        if (
          recheckedChecksum !== localChecksum ||
          recheckedSnapshot.revision !== initialSnapshot.revision
        ) {
          throw new ConcurrentWriteError(
            "Local bookmarks changed during download. Retry the restore."
          );
        }

        const committed = await importIfUnchanged(
          validatedRemote,
          initialSnapshot.revision,
          initialSnapshot.json
        );
        if (!committed) {
          throw new ConcurrentWriteError(
            "Local bookmarks changed during download. Retry the restore."
          );
        }

        const normalizedChecksum = await sha256Hex(
          packSnapshot({ data: validatedRemote })
        );
        await saveBaseline(head, normalizedChecksum);
        onStatusChange?.("idle");
        return {
          delegate: "none",
          result: {
            manifest,
            restoredRemote: true,
            replacedRev: null,
            trashedCount: 0,
            cleanupErrors: 0,
          },
        };
      };

      if (
        !force &&
        (localChecksum === head.checksum ||
          (sameHead && base?.local === localChecksum))
      ) {
        await saveBaseline(head);
        onStatusChange?.("idle");
        return {
          delegate: "none",
          result: {
            manifest,
            unchanged: true,
            replacedRev: null,
            trashedCount: 0,
            cleanupErrors: 0,
          },
        };
      }

      if (!force && !sameHead) {
        const clean = Boolean(
          auto &&
            sameFolder &&
            base &&
            !base.historical &&
            base.local === localChecksum &&
            manifest.rev > base.rev
        );
        if (clean) {
          return await restoreHeadInLock();
        }

        onStatusChange?.("conflict");
        const context: ConflictContext = {
          writeError: remote.writeError,
          localRev: base?.rev ?? 0,
          remoteManifest: structuredClone(manifest),
          downloadBoth: async () => ({
            local: new Blob([bytes as Uint8Array<ArrayBuffer>], {
              type: "application/zip",
            }),
            remote: await engine.downloadSnapshot(head.fileId),
          }),
        };

        const choice = await onConflict?.(context);
        if (choice === "abort") {
          onStatusChange?.("idle");
          return {
            delegate: "none",
            result: {
              manifest,
              cancelled: true,
              replacedRev: null,
              trashedCount: 0,
              cleanupErrors: 0,
            },
          };
        }
        if (choice === "download-both") {
          const both = await context.downloadBoth();
          triggerZipDownload(both.local, "local.zip");
          triggerZipDownload(both.remote, "remote.zip");
          onStatusChange?.("idle");
          return {
            delegate: "none",
            result: {
              manifest,
              cancelled: true,
              replacedRev: null,
              trashedCount: 0,
              cleanupErrors: 0,
            },
          };
        }
        if (choice === "use-remote") {
          return await restoreHeadInLock();
        }
        if (choice !== "use-local") {
          throw new SyncConflictError(context);
        }

        // Confirm local bookmarks did not change while user reviewed conflict.
        const recheckedSnapshot = await exportSnapshot();
        const rechecked = parseBookmarksPayload(recheckedSnapshot.videos);
        const recheckedChecksum = await sha256Hex(
          packSnapshot({ data: rechecked })
        );
        if (
          recheckedChecksum !== localChecksum ||
          recheckedSnapshot.revision !== initialSnapshot.revision
        ) {
          throw new ConcurrentWriteError(
            "Local bookmarks changed while reviewing the conflict. Retry the backup."
          );
        }
      }

      if (!remote.canWrite) {
        throw new WriteAccessError(remote.writeError);
      }

      onStatusChange?.("uploading");
      const rev = manifest.rev + 1;
      const createdAt = nowFn().toISOString();
      const fileName = `snapshot-${createdAt.replace(/[:.]/g, "-")}-rev${rev}.zip`;

      // Step 1: Upload replacement ZIP FIRST before touching manifest or old ZIPs.
      const uploaded = await client.uploadFile({
        folderId,
        fileName,
        mimeType: "application/zip",
        content: bytes,
        snapshotHash: localChecksum,
      });
      if (uploaded.sha256Checksum && uploaded.sha256Checksum !== localChecksum) {
        throw new Error("Uploaded snapshot checksum mismatch");
      }

      const isV2 = manifest.protocolVersion === "2.0";
      const newHead: SnapshotHistoryEntry = {
        fileId: uploaded.id,
        fileName,
        rev,
        createdAt,
        deviceId,
        checksum: localChecksum,
        sizeBytes: bytes.length,
        ...(isV2 ? { blobs: {} } : {}),
      };

      const { nextManifest, evicted } = buildOverwriteManifestPlan({
        manifest,
        newHead,
        maxBackups,
      });

      // Step 2: Re-verify manifest hash/ID, conditionally PATCH manifest, and read back to confirm.
      await verifyAndPatchManifest({
        client,
        folderId,
        manifestFileId,
        expectedManifestHash: remote.manifestHash,
        nextManifest,
      });

      // Step 3: Advance local baseline only after manifest commit & read-back succeed.
      await saveBaseline(newHead);

      // Step 4: Move replaced/evicted ZIP(s) to Drive Trash best-effort.
      const { trashedCount, cleanupErrors } = await trashEvictedSnapshots(
        client,
        folderId,
        evicted,
        onCleanupError
      );

      onStatusChange?.("idle");
      return {
        delegate: "none",
        result: {
          manifest: nextManifest,
          replacedRev: head.rev,
          trashedCount,
          cleanupErrors,
        },
      };
    } catch (err) {
      onStatusChange?.(err instanceof SyncConflictError ? "conflict" : "error");
      throw err;
    }
  });

  if (outcome.delegate === "push") {
    const manifest = await engine.push(force, onConflict);
    return {
      manifest,
      replacedRev: null,
      trashedCount: 0,
      cleanupErrors: 0,
    };
  }
  return outcome.result;
}

/**
 * Remove one or more non-latest versions from manifest.json, verify read-back,
 * and move their ZIP files to Drive Trash.
 */
export async function deleteDriveBackupVersions(options: {
  engine: DriveSyncEngine<Video[]>;
  fileIds: string[];
  onStatusChange?: (status: SyncStatus) => void;
  onCleanupError?: (error: unknown, fileId: string) => void;
  _deps?: OverwriteDriveDeps;
}): Promise<{
  manifest: DriveManifest;
  trashedCount: number;
  cleanupErrors: number;
}> {
  const { engine, fileIds, onStatusChange, onCleanupError, _deps } = options;
  const getAccessToken = _deps?.getAccessToken ?? getActiveSessionAccessToken;
  const lockFn = _deps?.withLock ?? withDriveSyncLock;
  const metaKey = getDriveMetaKey(engine);

  return lockFn(metaKey, async () => {
    try {
      const { client, getLiveAccessToken } = createLiveDriveClient({
        engine,
        getAccessToken,
        createClient: _deps?.createClient,
      });
      await getLiveAccessToken();

      onStatusChange?.("checking");
      const remote = await engine.fetchManifest();
      if (!remote.canWrite) {
        throw new WriteAccessError(remote.writeError);
      }
      if (!remote.manifestFileId) {
        return { manifest: remote.manifest, trashedCount: 0, cleanupErrors: 0 };
      }

      const { nextManifest, evicted } = buildPrunedManifestPlan({
        manifest: remote.manifest,
        removeFileIds: new Set(fileIds),
      });
      if (evicted.length === 0) {
        onStatusChange?.("idle");
        return { manifest: remote.manifest, trashedCount: 0, cleanupErrors: 0 };
      }

      onStatusChange?.("uploading");
      await verifyAndPatchManifest({
        client,
        folderId: remote.folderId,
        manifestFileId: remote.manifestFileId,
        expectedManifestHash: remote.manifestHash,
        nextManifest,
      });

      const { trashedCount, cleanupErrors } = await trashEvictedSnapshots(
        client,
        remote.folderId,
        evicted,
        onCleanupError
      );

      onStatusChange?.("idle");
      return { manifest: nextManifest, trashedCount, cleanupErrors };
    } catch (err) {
      onStatusChange?.("error");
      throw err;
    }
  });
}

export function createBookmarksDriveEngine(options?: {
  maxBackups?: number;
  canAutoSync?: () => boolean;
  onStatusChange?: (status: SyncStatus) => void;
}): DriveSyncEngine<Video[]> {
  const clientId = GOOGLE_CLIENT_ID;
  const maxBackups = normalizeDriveSyncPrefs({
    maxBackups: options?.maxBackups,
  }).maxBackups;
  // Always use the Chrome extension session so drive-sync-protocol never tries to inject
  // remote accounts.google.com/gsi/client scripts (blocked by MV3 extension CSP).
  const session = createChromeExtensionAuth(clientId);

  return createDriveSync<Video[]>({
    appName: DRIVE_APP_NAME,
    folderName: DRIVE_FOLDER_NAME,
    clientId,
    maxBackups,
    // Deliberately omit pickerApiKey in MV3 extension builds: drive-sync-protocol's
    // Google Picker loader injects https://apis.google.com/js/api.js, which Chrome MV3 CSP forbids.
    // Users still have full personal-folder sync and manual Drive folder URL/ID linking.
    session,
    adapter: createChromeBookmarksAdapter(),
    schema: bookmarksSchema,
    // MV3 extension pages cannot spawn blob: workers
    useWorker: false,
    canAutoSync: options?.canAutoSync,
    onStatusChange: options?.onStatusChange,
  });
}
