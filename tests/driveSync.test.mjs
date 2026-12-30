import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const driveSync = require(path.resolve(process.env.TEST_BUILD_DIR || "/tmp/yb-test-build", "driveSync.cjs"));
const dsp = await import("drive-sync-protocol");

const {
  normalizeDriveSyncPrefs,
  DEFAULT_DRIVE_SYNC_PREFS,
  buildOverwriteManifestPlan,
  buildPrunedManifestPlan,
  overwriteLatestBackup,
  deleteDriveBackupVersions,
  ConcurrentWriteError,
} = driveSync;

const SAMPLE_VIDEOS = [
  {
    id: "dQw4w9WgXcQ",
    title: "Sample Video",
    timestamps: [{ timestamp: "00:01:23", description: "# Hello\n\n- note 1" }],
  },
];

const UPDATED_VIDEOS = [
  {
    id: "dQw4w9WgXcQ",
    title: "Sample Video",
    timestamps: [{ timestamp: "00:01:23", description: "# Updated\n\n- note 2" }],
  },
];

function makeHash(char) {
  return char.repeat(64);
}

function makeEntry(rev, fileId = `file_v${rev}`, checksumChar = String(rev % 10), extra = {}) {
  const createdAt = `2026-12-${String(10 + rev).padStart(2, "0")}T12:00:00.000Z`;
  return {
    fileId,
    fileName: `snapshot-${createdAt.replace(/[:.]/g, "-")}-rev${rev}.zip`,
    rev,
    createdAt,
    deviceId: "device-1",
    checksum: makeHash(checksumChar),
    sizeBytes: 120 + rev,
    ...extra,
  };
}

function makeManifest(entries, extra = {}) {
  const head = entries[0];
  return {
    protocolVersion: "1.0",
    appName: "YouTube Bookmarker",
    rev: head ? head.rev : 0,
    updatedAt: head ? head.createdAt : "2026-12-01T00:00:00.000Z",
    deviceId: head ? head.deviceId : "device-1",
    latestSnapshotId: head ? head.fileId : null,
    checksum: head ? head.checksum : null,
    history: entries,
    ...extra,
  };
}

describe("normalizeDriveSyncPrefs", () => {
  test("returns defaults for null/invalid input", () => {
    assert.deepEqual(normalizeDriveSyncPrefs(null), DEFAULT_DRIVE_SYNC_PREFS);
    assert.deepEqual(normalizeDriveSyncPrefs("bad"), DEFAULT_DRIVE_SYNC_PREFS);
    assert.deepEqual(normalizeDriveSyncPrefs([]), DEFAULT_DRIVE_SYNC_PREFS);
  });

  test("clamps maxBackups and autoSyncIntervalMin and coerces booleans", () => {
    assert.deepEqual(
      normalizeDriveSyncPrefs({
        maxBackups: 0,
        overwriteLatest: true,
        linkedFolderId: "  folder_123  ",
        linkedFolderName: "  Shared  ",
        autoSyncEnabled: true,
        autoSyncIntervalMin: 2,
      }),
      {
        maxBackups: 1,
        overwriteLatest: true,
        linkedFolderId: "folder_123",
        linkedFolderName: "Shared",
        autoSyncEnabled: true,
        autoSyncIntervalMin: 5,
      }
    );

    assert.equal(normalizeDriveSyncPrefs({ maxBackups: 999 }).maxBackups, 100);
    assert.equal(normalizeDriveSyncPrefs({ maxBackups: 3.9 }).maxBackups, 3);
    assert.equal(normalizeDriveSyncPrefs({ maxBackups: Number.NaN }).maxBackups, 10);
    assert.equal(normalizeDriveSyncPrefs({ autoSyncIntervalMin: 500 }).autoSyncIntervalMin, 300);
    assert.equal(normalizeDriveSyncPrefs({ overwriteLatest: 1 }).overwriteLatest, false);
    assert.equal(normalizeDriveSyncPrefs({ linkedFolderId: "   " }).linkedFolderId, null);
  });
});

describe("buildOverwriteManifestPlan", () => {
  test("replaces head [v3, v2, v1] with v4 under maxBackups 10", () => {
    const manifest = makeManifest([makeEntry(3), makeEntry(2), makeEntry(1)]);
    const newHead = makeEntry(4, "file_v4", "a");
    const plan = buildOverwriteManifestPlan({ manifest, newHead, maxBackups: 10 });

    assert.deepEqual(
      plan.nextManifest.history.map((e) => e.rev),
      [4, 2, 1]
    );
    assert.deepEqual(
      plan.evicted.map((e) => e.rev),
      [3]
    );
    assert.equal(plan.nextManifest.rev, 4);
    assert.equal(plan.nextManifest.latestSnapshotId, "file_v4");
    dsp.DriveManifestSchema.parse(plan.nextManifest);
  });

  test("handles maxBackups = 1 replacing sole head", () => {
    const manifest = makeManifest([makeEntry(1)]);
    const newHead = makeEntry(2, "file_v2", "b");
    const plan = buildOverwriteManifestPlan({ manifest, newHead, maxBackups: 1 });

    assert.deepEqual(
      plan.nextManifest.history.map((e) => e.rev),
      [2]
    );
    assert.deepEqual(
      plan.evicted.map((e) => e.rev),
      [1]
    );
    dsp.DriveManifestSchema.parse(plan.nextManifest);
  });

  test("evicts replaced head plus versions beyond maxBackups", () => {
    const manifest = makeManifest([
      makeEntry(5),
      makeEntry(4),
      makeEntry(3),
      makeEntry(2),
      makeEntry(1),
    ]);
    const newHead = makeEntry(6, "file_v6", "c");
    const plan = buildOverwriteManifestPlan({ manifest, newHead, maxBackups: 3 });

    assert.deepEqual(
      plan.nextManifest.history.map((e) => e.rev),
      [6, 4, 3]
    );
    assert.deepEqual(
      plan.evicted.map((e) => e.rev),
      [5, 2, 1]
    );
    dsp.DriveManifestSchema.parse(plan.nextManifest);
  });

  test("preserves protocolVersion 2.0 and empty blobs map", () => {
    const v2Head = makeEntry(2, "file_v2", "2", { blobs: {} });
    const v1 = makeEntry(1, "file_v1", "1");
    const manifest = makeManifest([v2Head, v1], {
      protocolVersion: "2.0",
      blobs: {},
    });
    const newHead = makeEntry(3, "file_v3", "d", { blobs: {} });
    const plan = buildOverwriteManifestPlan({ manifest, newHead, maxBackups: 5 });

    assert.equal(plan.nextManifest.protocolVersion, "2.0");
    assert.deepEqual(plan.nextManifest.blobs, {});
    dsp.DriveManifestSchema.parse(plan.nextManifest);
  });
});

describe("buildPrunedManifestPlan", () => {
  test("removes older versions and keeps latest valid", () => {
    const manifest = makeManifest([makeEntry(3), makeEntry(2), makeEntry(1)]);
    const plan = buildPrunedManifestPlan({
      manifest,
      removeFileIds: new Set(["file_v2", "file_v1"]),
    });

    assert.deepEqual(
      plan.nextManifest.history.map((e) => e.rev),
      [3]
    );
    assert.deepEqual(
      plan.evicted.map((e) => e.rev),
      [2, 1]
    );
    dsp.DriveManifestSchema.parse(plan.nextManifest);
  });

  test("rejects removing the latest snapshot", () => {
    const manifest = makeManifest([makeEntry(3), makeEntry(2)]);
    assert.throws(
      () =>
        buildPrunedManifestPlan({
          manifest,
          removeFileIds: new Set(["file_v3"]),
        }),
      /Cannot delete the latest version/i
    );
  });
});

describe("overwriteLatestBackup", () => {
  async function createHarness({
    initialVideos = SAMPLE_VIDEOS,
    currentVideos = UPDATED_VIDEOS,
    historyRevs = [3, 2, 1],
    baselineMatchesHead = true,
    patchShouldFail = false,
  } = {}) {
    const events = [];
    const oldBytes = dsp.packSnapshot({ data: initialVideos });
    const oldChecksum = await dsp.sha256Hex(oldBytes);

    const entries = historyRevs.map((rev, i) =>
      i === 0
        ? makeEntry(rev, `file_v${rev}`, "0", { checksum: oldChecksum, sizeBytes: oldBytes.length })
        : makeEntry(rev, `file_v${rev}`, String(rev))
    );
    let storedManifest = makeManifest(entries);
    let storedManifestHash = await dsp.sha256Hex(
      new TextEncoder().encode(JSON.stringify(storedManifest))
    );
    let storedEtag = '"etag-v1"';
    const metaStore = new Map();

    const engine = {
      clientId: "client-id",
      appName: "YouTube Bookmarker",
      selectedFolderId: undefined,
      accountId: "acct-1",
      isAuthenticated: () => true,
      async fetchManifest() {
        return {
          folderId: "folder-1",
          folderName: "YouTube Bookmarker Backups",
          canWrite: true,
          unavailable: {},
          manifestFileId: "manifest-file-1",
          etag: storedEtag,
          manifestHash: storedManifestHash,
          manifest: storedManifest,
        };
      },
      async downloadSnapshot() {
        return new Blob([oldBytes], { type: "application/zip" });
      },
      async push() {
        events.push("engine.push");
        return storedManifest;
      },
      async pull() {
        events.push("engine.pull");
      },
    };

    const metaKey =
      "__drive_sync__:" +
      JSON.stringify([engine.clientId, engine.appName, "YouTube Bookmarker Backups"]);

    if (baselineMatchesHead) {
      metaStore.set(
        metaKey,
        JSON.stringify({
          historical: false,
          personalId: "folder-1",
          accountId: "acct-1",
          folderId: "folder-1",
          fileId: entries[0].fileId,
          rev: entries[0].rev,
          checksum: entries[0].checksum,
          local: oldChecksum,
          deviceId: "device-1",
        })
      );
    }

    const client = {
      async findFileInFolder(_folderId, fileName) {
        events.push(`find:${fileName}`);
        return { id: "manifest-file-1", mimeType: "application/json" };
      },
      async readJson() {
        events.push("readJson:manifest");
        return {
          data: structuredClone(storedManifest),
          etag: storedEtag,
          hash: storedManifestHash,
        };
      },
      async uploadFile(params) {
        if (params.mimeType === "application/zip") {
          events.push("upload:zip");
          return {
            id: "file_v4",
            name: params.fileName,
            sha256Checksum: params.snapshotHash,
          };
        }
        events.push(`upload:manifest:${params.etag}`);
        if (patchShouldFail) {
          throw new ConcurrentWriteError("Precondition failed (412)");
        }
        storedManifest = JSON.parse(params.content);
        storedManifestHash = await dsp.sha256Hex(new TextEncoder().encode(params.content));
        storedEtag = '"etag-v2"';
        return { id: "manifest-file-1", name: "manifest.json" };
      },
      async trashSnapshot(_folderId, entry) {
        events.push(`trash:${entry.fileId}`);
      },
    };

    const _deps = {
      getAccessToken: async () => "token-123",
      createClient: () => client,
      getMeta: async (k) => metaStore.get(k) ?? null,
      setMeta: async (k, v) => {
        events.push("setMeta");
        metaStore.set(k, v);
      },
      exportBookmarks: async () => currentVideos,
      withLock: async (_name, fn) => fn(),
      now: () => new Date("2026-12-30T12:00:00.000Z"),
    };

    return { engine, events, metaStore, metaKey, _deps, getManifest: () => storedManifest };
  }

  test("uploads ZIP, verifies/patches manifest, updates baseline, and ONLY THEN trashes replaced head", async () => {
    const h = await createHarness();
    const res = await overwriteLatestBackup({
      engine: h.engine,
      maxBackups: 10,
      _deps: h._deps,
    });

    assert.equal(res.replacedRev, 3);
    assert.equal(res.trashedCount, 1);
    assert.equal(res.cleanupErrors, 0);
    assert.deepEqual(
      res.manifest.history.map((e) => e.rev),
      [4, 2, 1]
    );
    assert.deepEqual(h.events, [
      "upload:zip",
      "find:manifest.json",
      "readJson:manifest",
      'upload:manifest:"etag-v1"',
      "find:manifest.json",
      "readJson:manifest",
      "setMeta",
      "trash:file_v3",
    ]);
  });

  test("never calls trashSnapshot if manifest PATCH fails", async () => {
    const h = await createHarness({ patchShouldFail: true });
    await assert.rejects(
      () =>
        overwriteLatestBackup({
          engine: h.engine,
          maxBackups: 10,
          _deps: h._deps,
        }),
      ConcurrentWriteError
    );

    assert.equal(
      h.events.some((e) => e.startsWith("trash:")),
      false,
      "must never trash old snapshot when manifest commit fails"
    );
    assert.equal(
      h.events.includes("setMeta"),
      false,
      "must never advance local baseline when manifest commit fails"
    );
  });

  test("triggers onConflict when baseline diverges and abort makes zero writes", async () => {
    const h = await createHarness({ baselineMatchesHead: false });
    let conflictSeen = false;
    const res = await overwriteLatestBackup({
      engine: h.engine,
      maxBackups: 10,
      onConflict: async (ctx) => {
        conflictSeen = true;
        assert.equal(ctx.remoteManifest.rev, 3);
        return "abort";
      },
      _deps: h._deps,
    });

    assert.equal(conflictSeen, true);
    assert.equal(res.cancelled, true);
    assert.deepEqual(h.events, []);
  });

  test("returns unchanged with zero uploads when local bookmarks match head", async () => {
    const h = await createHarness({ currentVideos: SAMPLE_VIDEOS });
    const res = await overwriteLatestBackup({
      engine: h.engine,
      maxBackups: 10,
      _deps: h._deps,
    });

    assert.equal(res.unchanged, true);
    assert.deepEqual(h.events, ["setMeta"]);
  });

  test("deleteDriveBackupVersions removes older versions and trashes only after manifest verify", async () => {
    const h = await createHarness();
    const res = await deleteDriveBackupVersions({
      engine: h.engine,
      fileIds: ["file_v2", "file_v1"],
      _deps: h._deps,
    });

    assert.equal(res.trashedCount, 2);
    assert.deepEqual(
      res.manifest.history.map((e) => e.rev),
      [3]
    );
    assert.deepEqual(h.events, [
      "find:manifest.json",
      "readJson:manifest",
      'upload:manifest:"etag-v1"',
      "find:manifest.json",
      "readJson:manifest",
      "trash:file_v2",
      "trash:file_v1",
    ]);
  });

  test("uses canonical DriveSyncEngine metaKey even when a linked folder is selected", async () => {
    const h = await createHarness();
    h.engine.selectedFolderId = "linked-folder-999";
    const expectedCanonicalKey =
      '__drive_sync__:["client-id","YouTube Bookmarker","YouTube Bookmarker Backups"]';
    const seenKeys = [];
    h._deps.getMeta = async (k) => {
      seenKeys.push(`get:${k}`);
      return h.metaStore.get(k) ?? null;
    };
    h._deps.setMeta = async (k, v) => {
      seenKeys.push(`set:${k}`);
      h.metaStore.set(k, v);
    };

    const res = await overwriteLatestBackup({
      engine: h.engine,
      maxBackups: 10,
      _deps: h._deps,
    });

    assert.equal(res.replacedRev, 3);
    assert.deepEqual(seenKeys, [
      `get:${expectedCanonicalKey}`,
      `set:${expectedCanonicalKey}`,
    ]);
  });
});
