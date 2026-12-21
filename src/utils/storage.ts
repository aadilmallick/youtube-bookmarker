/**********************************************
 *                                           *
 *            Typing                          *
 *                                           *
 **********************************************/

interface LocalStorage {}

export interface Timestamp {
  timestamp: string;
  description: string;
}

export interface Video {
  id: string;
  title: string;
  timestamps: Timestamp[];
}

interface SyncStorage {
  options?: {};
  videos?: Video[];
  videosRevision?: number;
}

export type SyncStorageKeys = (keyof SyncStorage)[];
export type LocalStorageKeys = (keyof LocalStorage)[];

export const defaultSyncOptions: Required<Pick<SyncStorage, "options" | "videos">> = {
  options: {
    gistId: "",
    gistToken: "",
  },
  videos: [],
};

const VIDEOS_LOCK_NAME = "youtube-bookmarker:videos-write";
const BOOKMARK_MUTATION_MESSAGE = "BOOKMARK_MUTATION";

export type BookmarkMutation =
  | {
      kind: "addTimestamp";
      timestamp: Timestamp;
      videoId: Video["id"];
      videoTitle: Video["title"];
    }
  | {
      kind: "deleteTimestamp";
      timestamp: string;
      videoId: Video["id"];
    }
  | {
      kind: "deleteVideo";
      videoId: Video["id"];
    }
  | {
      kind: "editDescription";
      videoId: Video["id"];
      timestamp: Timestamp;
    }
  | {
      kind: "replaceBookmarks";
      videos: Video[];
    };

let fallbackLockQueue: Promise<unknown> = Promise.resolve();

function isExtensionOrigin(): boolean {
  return (
    typeof location !== "undefined" &&
    location.protocol === "chrome-extension:"
  );
}

function shouldForwardToBackground(): boolean {
  return (
    !isExtensionOrigin() &&
    typeof chrome !== "undefined" &&
    Boolean(chrome.runtime?.sendMessage)
  );
}

async function withVideosLock<T>(fn: () => Promise<T>): Promise<T> {
  if (
    typeof navigator !== "undefined" &&
    navigator.locks &&
    typeof navigator.locks.request === "function"
  ) {
    return navigator.locks.request(VIDEOS_LOCK_NAME, fn);
  }
  const next = fallbackLockQueue.then(fn, fn);
  fallbackLockQueue = next.catch(() => {});
  return next;
}

function storageSetRaw(obj: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(obj, () => {
      if (chrome.runtime?.lastError) {
        console.error(chrome.runtime.lastError);
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve();
    });
  });
}

function readVideosStateUnlocked(): Promise<{
  videos: Video[];
  revision: number;
}> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(
      ["videos", "videosRevision"],
      (result: SyncStorage) => {
        if (chrome.runtime?.lastError) {
          console.error(chrome.runtime.lastError);
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        const videos = Array.isArray(result?.videos) ? result.videos : [];
        const revision =
          typeof result?.videosRevision === "number" &&
          Number.isSafeInteger(result.videosRevision) &&
          result.videosRevision >= 0
            ? result.videosRevision
            : 0;
        resolve({ videos, revision });
      }
    );
  });
}

function forwardBookmarkMutation(mutation: BookmarkMutation): Promise<void> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(
      { type: BOOKMARK_MUTATION_MESSAGE, payload: { mutation } },
      (response?: { ok?: boolean; error?: string }) => {
        if (chrome.runtime?.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!response?.ok) {
          reject(
            new Error(response?.error || "Failed to persist bookmark update.")
          );
          return;
        }
        resolve();
      }
    );
  });
}

async function applyBookmarkMutationLocked(
  mutation: BookmarkMutation
): Promise<void> {
  return withVideosLock(async () => {
    const { videos, revision } = await readVideosStateUnlocked();

    if (mutation.kind === "replaceBookmarks") {
      await storageSetRaw({
        videos: mutation.videos,
        videosRevision: revision + 1,
      });
      return;
    }

    if (mutation.kind === "addTimestamp") {
      if (mutation.videoId.length < 4) throw new Error("videoId is required");
      const video = videos.find((v) => v.id === mutation.videoId);
      if (video) {
        if (!isTimestampUnique(mutation.timestamp, video)) {
          return;
        }
        video.timestamps.push(mutation.timestamp);
        await storageSetRaw({ videos, videosRevision: revision + 1 });
      } else {
        await storageSetRaw({
          videos: [
            ...videos,
            {
              id: mutation.videoId,
              timestamps: [mutation.timestamp],
              title: mutation.videoTitle,
            },
          ],
          videosRevision: revision + 1,
        });
      }
      return;
    }

    if (mutation.kind === "deleteTimestamp") {
      if (mutation.videoId.length < 4) throw new Error("videoId is required");
      const vidIndex = videos.findIndex((v) => v.id === mutation.videoId);
      const video = videos[vidIndex];
      if (!video) throw new Error("video not found");
      video.timestamps = video.timestamps.filter(
        (bookmark) => bookmark.timestamp !== mutation.timestamp
      );
      videos[vidIndex] = video;
      await storageSetRaw({ videos, videosRevision: revision + 1 });
      return;
    }

    if (mutation.kind === "deleteVideo") {
      await storageSetRaw({
        videos: videos.filter((v) => v.id !== mutation.videoId),
        videosRevision: revision + 1,
      });
      return;
    }

    if (mutation.kind === "editDescription") {
      const vidIndex = videos.findIndex((v) => v.id === mutation.videoId);
      const video = videos[vidIndex];
      if (!video) throw new Error("video not found");
      const timestampIndex = video.timestamps.findIndex(
        (bookmark) => bookmark.timestamp === mutation.timestamp.timestamp
      );
      if (timestampIndex === -1) throw new Error("timestamp not found");
      video.timestamps[timestampIndex].description =
        mutation.timestamp.description;
      videos[vidIndex] = video;
      await storageSetRaw({ videos, videosRevision: revision + 1 });
    }
  });
}

export async function executeBookmarkMutation(
  mutation: BookmarkMutation
): Promise<void> {
  return applyBookmarkMutationLocked(mutation);
}

async function runBookmarkMutation(mutation: BookmarkMutation): Promise<void> {
  if (shouldForwardToBackground()) {
    return forwardBookmarkMutation(mutation);
  }
  return applyBookmarkMutationLocked(mutation);
}

/**********************************************
 *                                           *
 *            Setting data                        *
 *                                           *
 **********************************************/

export async function storeSync(obj: SyncStorage): Promise<void> {
  if (obj.videos !== undefined) {
    const { videos, ...rest } = obj;
    if (Object.keys(rest).length > 0) {
      await storageSetRaw(rest as Record<string, unknown>);
    }
    await runBookmarkMutation({ kind: "replaceBookmarks", videos });
    return;
  }
  await storageSetRaw(obj as Record<string, unknown>);
}

function storeLocal(obj: LocalStorage): Promise<void> {
  return storageSetRaw(obj as Record<string, unknown>);
}

export async function getBookmarksSnapshot(): Promise<{
  videos: Video[];
  revision: number;
}> {
  return withVideosLock(() => readVideosStateUnlocked());
}

export async function replaceBookmarksSync(videos: Video[]): Promise<void> {
  return runBookmarkMutation({ kind: "replaceBookmarks", videos });
}

/**
 * Conditionally replace the entire bookmarks library only if no other write
 * landed since expectedRevision was read. Returns false when a concurrent local
 * write occurred so callers can abort without overwriting newer local data.
 */
export async function replaceBookmarksIfUnchanged(
  videos: Video[],
  expectedRevision: number,
  expectedJson?: string
): Promise<boolean> {
  return withVideosLock(async () => {
    const { videos: currentVideos, revision } = await readVideosStateUnlocked();
    if (revision !== expectedRevision) {
      return false;
    }
    if (
      expectedRevision === 0 &&
      expectedJson !== undefined &&
      JSON.stringify(currentVideos) !== expectedJson
    ) {
      return false;
    }
    await storageSetRaw({
      videos,
      videosRevision: revision + 1,
    });
    return true;
  });
}

// delete the specified timestamp by seeing where they match
// any video that has the same timestring as the timestamp, delete that timestamp
export async function deleteTimestampSync(
  timestamp: string,
  videoId: Video["id"]
) {
  if (videoId.length < 4) throw new Error("videoId is required");
  await runBookmarkMutation({ kind: "deleteTimestamp", timestamp, videoId });
}

export async function deleteVideoSync(videoId: Video["id"]) {
  await runBookmarkMutation({ kind: "deleteVideo", videoId });
}

export async function editDescriptionSync(
  videoId: Video["id"],
  timestamp: Timestamp
) {
  await runBookmarkMutation({ kind: "editDescription", videoId, timestamp });
}

function isTimestampUnique(timestamp: Timestamp, video: Video) {
  for (let bookmark of video.timestamps) {
    if (bookmark.timestamp === timestamp.timestamp) {
      return false;
    }
  }
  return true;
}

// export async function addBookmarkSync(bookmark: Video) {
//   await getVideoSync(bookmark.id);
// }
export async function addTimestampSync(
  timestamp: Timestamp,
  videoId: Video["id"],
  videoTitle: Video["title"]
) {
  if (videoId.length < 4) throw new Error("videoId is required");
  await runBookmarkMutation({
    kind: "addTimestamp",
    timestamp,
    videoId,
    videoTitle,
  });
}

export async function getSyncBookmarks(): Promise<Video[]> {
  const keys: SyncStorageKeys = ["videos"];
  const { videos } = await getSync(keys);
  return videos || [];
}

export async function getVideoSync(id: Video["id"]): Promise<Video | null> {
  const keys: SyncStorageKeys = ["videos"];
  const { videos } = await getSync(keys);
  return videos?.filter((video) => video.id === id)[0] || null;
}

function getLocal(keys: LocalStorageKeys): Promise<LocalStorage> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, (result: LocalStorage) => {
      if (chrome.runtime?.lastError) {
        console.error(chrome.runtime.lastError);
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(result);
    });
  });
}

export function getSync(keys: SyncStorageKeys): Promise<SyncStorage> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, (result: SyncStorage) => {
      if (chrome.runtime?.lastError) {
        console.error(chrome.runtime.lastError);
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(result || defaultSyncOptions);
    });
  });
}

/**
 *
 * @returns Promise<void>
 * @description Clears all data from local storage
 */
export function clearAllStorage(): Promise<void> {
  return withVideosLock(
    () =>
      new Promise((resolve, reject) => {
        chrome.storage.local.clear(() => {
          if (chrome.runtime?.lastError) {
            console.error(chrome.runtime.lastError);
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve();
        });
      })
  );
}

function clearLocal(keys: LocalStorageKeys): Promise<void> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.remove(keys, () => {
      if (chrome.runtime?.lastError) {
        console.error(chrome.runtime.lastError);
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve();
    });
  });
}
