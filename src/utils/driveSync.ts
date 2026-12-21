import {
  AuthRequiredError,
  ConcurrentWriteError,
  DRIVE_FILE_SCOPE,
  DriveRestClient,
  FolderUnavailableError,
  createDriveSync,
  type DriveSession,
  type DriveSyncEngine,
  type Schema,
  type StorageAdapter,
  type SyncStatus,
} from "drive-sync-protocol";
import {
  Video,
  getBookmarksSnapshot,
  replaceBookmarksIfUnchanged,
} from "./storage";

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

export { FolderUnavailableError };

export function createBookmarksDriveEngine(options?: {
  canAutoSync?: () => boolean;
  onStatusChange?: (status: SyncStatus) => void;
}): DriveSyncEngine<Video[]> {
  const clientId = GOOGLE_CLIENT_ID;
  // Always use the Chrome extension session so drive-sync-protocol never tries to inject
  // remote accounts.google.com/gsi/client scripts (blocked by MV3 extension CSP).
  const session = createChromeExtensionAuth(clientId);

  return createDriveSync<Video[]>({
    appName: DRIVE_APP_NAME,
    folderName: DRIVE_FOLDER_NAME,
    clientId,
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
