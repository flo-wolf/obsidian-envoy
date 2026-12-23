import { normalizePath } from "obsidian";
import type { ConflictRecord, DirtyEntry, LocalSyncState, SkippedFile, TrackedFile } from "./types";

export interface FinishedSync {
  commitSha: string;
  nextTrackedFiles: Record<string, TrackedFile>;
  acknowledgedDirtyPaths: string[];
  hasConflicts: boolean;
  conflicts: ConflictRecord[];
  /** Notes whose remote change waits for a later sync. */
  deferredPaths: string[];
  /** Files left alone because they were edited after the sync was planned. */
  skipped: SkippedFile[];
  /** Files edited since the version this sync recorded for them. */
  changed: DirtyEntry[];
  now: number;
}

/** Records a sync whose changes have been applied to the vault. */
export function finishSync(state: LocalSyncState, sync: FinishedSync): void {
  const trackedFiles = Object.fromEntries(
    Object.entries(sync.nextTrackedFiles).map(([path, file]) => [path, { ...file }]),
  );
  // A skipped file keeps the version this sync was planned with as its base and
  // waits as "deferred", so the next sync merges the edit with the remote change.
  // With the new version as its base, the edit would look like it undid that
  // change; with the last synced one, earlier local changes would count twice.
  const mergeBases = { ...state.mergeBases };
  for (const { entry, baseBlobId, baseContentBase64 } of sync.skipped) {
    if (baseBlobId === null) {
      delete trackedFiles[entry.path];
      continue;
    }
    trackedFiles[entry.path] = { blobId: baseBlobId, mode: "100644", size: 0 };
    if (baseContentBase64 !== undefined) {
      mergeBases[baseBlobId] = baseContentBase64;
    }
  }

  for (const path of sync.acknowledgedDirtyPaths) {
    delete state.dirtyEntries[normalizePath(path)];
  }
  for (const entry of [...sync.changed, ...sync.skipped.map((file) => file.entry)]) {
    state.dirtyEntries[entry.path] = entry;
  }

  state.lastSyncedCommitSha = sync.commitSha;
  state.trackedFiles = trackedFiles;
  const usedBlobs = new Set(Object.values(trackedFiles).map((file) => file.blobId));
  state.mergeBases = Object.fromEntries(Object.entries(mergeBases).filter(([blobId]) => usedBlobs.has(blobId)));
  state.pendingTransaction = null;
  state.deferredPaths = [...new Set([...sync.deferredPaths, ...sync.skipped.map(({ entry }) => entry.path)])];
  state.conflicts = [...(state.conflicts ?? []), ...sync.conflicts];
  state.lastSyncAt = sync.now;
  state.lastSyncResult = sync.hasConflicts ? "conflict" : "success";
}
