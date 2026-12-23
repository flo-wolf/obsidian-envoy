import { normalizePath } from "obsidian";
import type Logger from "../logger";
import { calculateGitBlobId as blobId } from "./conflict-resolver";
import { finishSync } from "./finish-sync";
import { isOutsideVault } from "./outside-vault";
import type { StateStore } from "./state-store";
import type { DirtyEntry, MaterializeOperation, PendingTransaction, SkippedFile, TrackedFile } from "./types";

/** A blob id no file has. */
const UNKNOWN_VERSION = "0".repeat(40);

/** The temporary files write() renames into place. */
const TEMP_FILE_RE = /\.envoy-[a-z0-9]+\.tmp$/;

interface MaterializerVault {
  configDir: string;
  adapter: {
    exists(path: string): Promise<boolean>;
    readBinary(path: string): Promise<ArrayBuffer>;
    mkdir(path: string): Promise<void>;
    writeBinary(path: string, data: ArrayBuffer): Promise<void>;
    remove(path: string): Promise<void>;
    list(path: string): Promise<{ files: string[]; folders: string[] }>;
    rmdir(path: string, recursive: boolean): Promise<void>;
    rename?(path: string, newPath: string): Promise<void>;
  };
}

interface MaterializerJournal {
  suppress<T>(operation: () => Promise<T>, matches?: (path: string) => boolean): Promise<T>;
}

export interface LocalMaterializerOptions {
  vault: MaterializerVault;
  stateStore: Pick<StateStore, "load" | "update">;
  journal: MaterializerJournal;
  pluginId?: string;
  now?: () => number;
  logger?: Pick<Logger, "warn">;
}

export class LocalMaterializer {
  private readonly pluginId: string;
  private readonly now: () => number;

  constructor(private options: LocalMaterializerOptions) {
    this.pluginId = options.pluginId ?? "envoy";
    this.now = options.now ?? Date.now;
  }

  /**
   * Writes a sync's changes to the vault. A file that isn't the version the sync
   * was planned with was edited since: it's left alone and returned, so the next
   * sync can merge the edit.
   */
  async apply(operations: MaterializeOperation[]): Promise<SkippedFile[]> {
    const skipped: SkippedFile[] = [];
    const applied: MaterializeOperation[] = [];
    const paths = new Set(operations.map((operation) => normalizePath(operation.path)));
    // Only the sync's own writes go unrecorded; other notes may be edited meanwhile.
    const isOwnWrite = (path: string) => paths.has(path) || TEMP_FILE_RE.test(path);

    await this.options.journal.suppress(async () => {
      for (const operation of operations) {
        await this.assertMaterializable(operation.path);
        const local = await this.localVersion(operation.path);
        const target = operation.type === "write" ? await blobId(operationBytes(operation)) : null;
        if (local.blobId === target) {
          applied.push(operation);
          continue;
        }
        if (
          operation.expectedBlobId !== undefined &&
          local.blobId !== operation.expectedBlobId &&
          !isUnfinishedWrite(local.bytes, operation)
        ) {
          skipped.push({
            entry: this.dirtyEntry(operation.path, local.blobId),
            baseBlobId: operation.expectedBlobId,
            baseContentBase64: operation.expectedContentBase64,
          });
          continue;
        }
        if (operation.type === "write") {
          await this.write(operation);
        } else {
          await this.delete(operation.path);
        }
        applied.push(operation);
      }
      await this.pruneEmptyParents(applied);
    }, isOwnWrite);
    return skipped;
  }

  /** The files among `paths` that differ from the version `trackedFiles` has for them. */
  async changedSince(paths: string[], trackedFiles: Record<string, TrackedFile>): Promise<DirtyEntry[]> {
    const changed: DirtyEntry[] = [];
    for (const path of new Set(paths.map((entry) => normalizePath(entry)))) {
      const local = await this.localVersion(path);
      if (local.blobId !== (trackedFiles[path]?.blobId ?? null)) {
        changed.push(this.dirtyEntry(path, local.blobId));
      }
    }
    return changed;
  }

  async recoverPendingTransaction(): Promise<boolean> {
    const data = await this.options.stateStore.load();
    const pending = data.state.pendingTransaction;
    if (pending === null) {
      return false;
    }

    const operations = await this.withExpectedVersions(pending, data.state.trackedFiles);
    const skipped = await this.apply(operations);
    const changed = await this.changedSince(syncedPaths(pending, skipped), pending.nextTrackedFiles);
    await this.options.stateStore.update((nextData) => {
      const transaction = nextData.state.pendingTransaction;
      if (transaction === null) {
        return;
      }

      finishSync(nextData.state, {
        commitSha: transaction.committedSha,
        nextTrackedFiles: transaction.nextTrackedFiles,
        acknowledgedDirtyPaths: transaction.acknowledgedDirtyPaths,
        hasConflicts: transaction.conflictPaths.length > 0,
        conflicts: transaction.conflicts ?? [],
        deferredPaths: nextData.state.deferredPaths ?? [],
        skipped,
        changed,
        now: this.now(),
      });
    });

    return true;
  }

  /**
   * Versions up to 0.1.20 didn't store which local version a sync was planned
   * with. For those, only a file that is still the last synced version, or whose
   * content is safe in one of the sync's conflict copies, may be replaced. A file
   * with local changes of unknown age is skipped with a base GitLab doesn't have,
   * so the next sync keeps both versions instead of merging on a wrong one.
   */
  private async withExpectedVersions(
    pending: PendingTransaction,
    trackedFiles: Record<string, TrackedFile>,
  ): Promise<MaterializeOperation[]> {
    const copies = new Set<string>();
    for (const operation of pending.materializeOperations) {
      if (operation.type === "write" && pending.conflictPaths.includes(operation.path)) {
        copies.add(await blobId(operationBytes(operation)));
      }
    }
    const operations: MaterializeOperation[] = [];
    for (const operation of pending.materializeOperations) {
      if (operation.expectedBlobId !== undefined) {
        operations.push(operation);
        continue;
      }
      const local = (await this.localVersion(operation.path)).blobId;
      const isSafe = local !== null && copies.has(local);
      const synced = trackedFiles[normalizePath(operation.path)]?.blobId ?? null;
      const wasChanged = pending.acknowledgedDirtyPaths.includes(operation.path);
      const expected = isSafe ? local : wasChanged && local !== synced ? UNKNOWN_VERSION : synced;
      operations.push({ ...operation, expectedBlobId: expected });
    }
    return operations;
  }

  private async localVersion(path: string): Promise<{ bytes: Uint8Array | null; blobId: string | null }> {
    const normalized = normalizePath(path);
    if (!(await this.options.vault.adapter.exists(normalized))) {
      return { bytes: null, blobId: null };
    }
    const bytes = new Uint8Array(await this.options.vault.adapter.readBinary(normalized));
    return { bytes, blobId: await blobId(bytes) };
  }

  private dirtyEntry(path: string, localBlobId: string | null): DirtyEntry {
    return {
      path: normalizePath(path),
      operation: localBlobId === null ? "delete" : "upsert",
      recordedAt: this.now(),
    };
  }

  private async write(operation: MaterializeOperation): Promise<void> {
    const path = normalizePath(operation.path);
    const bytes = operationBytes(operation).buffer as ArrayBuffer;
    await this.ensureParentFolders(path);

    if (this.options.vault.adapter.rename === undefined) {
      await this.options.vault.adapter.writeBinary(path, bytes);
      return;
    }

    const tempPath = this.tempSiblingPath(path);
    await this.options.vault.adapter.writeBinary(tempPath, bytes);

    try {
      await this.options.vault.adapter.rename(tempPath, path);
    } catch {
      await this.options.vault.adapter.writeBinary(path, bytes);
      await this.removeIfExists(tempPath);
    }
  }

  private async delete(path: string): Promise<void> {
    const normalized = normalizePath(path);
    if (!(await this.options.vault.adapter.exists(normalized))) {
      return;
    }
    await this.options.vault.adapter.remove(normalized);
  }

  /**
   * Git cannot represent an empty directory, so a remote deletion that removes
   * the last file in a folder would otherwise leave that folder behind forever.
   * Only ancestors of just-deleted paths can have become empty, so the sweep
   * stays proportional to the number of deletions instead of the vault size.
   */
  private async pruneEmptyParents(operations: MaterializeOperation[]): Promise<void> {
    const candidates = new Set<string>();
    for (const operation of operations) {
      if (operation.type !== "delete") {
        continue;
      }
      for (
        let directory = parentPath(normalizePath(operation.path));
        directory !== "";
        directory = parentPath(directory)
      ) {
        candidates.add(directory);
      }
    }

    // Deepest first, so `a/b/c` is gone by the time `a/b` is inspected.
    const ordered = [...candidates].sort((left, right) => depth(right) - depth(left));
    for (const directory of ordered) {
      if (this.isPruneProtected(directory)) {
        continue;
      }
      try {
        const listed = await this.options.vault.adapter.list(directory);
        if (listed.files.length > 0 || listed.folders.length > 0) {
          continue;
        }
        // Recursive, because the adapter forwards the flag to `fs.rm`, which
        // rejects every directory with EISDIR when it is false. The `list`
        // check above is what makes this safe, and it does report hidden
        // entries, so nothing can be sitting here unseen.
        await this.options.vault.adapter.rmdir(directory, true);
      } catch (error) {
        // Best effort. The commit already landed remotely, so a failed cleanup
        // must never abort materialization.
        await this.options.logger?.warn("Failed to prune empty folder", {
          path: directory,
          message: errorMessage(error),
        });
      }
    }
  }

  private isPruneProtected(path: string): boolean {
    if (this.isHardExcluded(path)) {
      return true;
    }
    const configDir = normalizePath(this.options.vault.configDir);
    return path === configDir || configDir.startsWith(`${path}/`);
  }

  private async ensureParentFolders(path: string): Promise<void> {
    const parts = normalizePath(path).split("/");
    parts.pop();

    let current = "";
    for (const part of parts) {
      current = current === "" ? part : `${current}/${part}`;
      if (!(await this.options.vault.adapter.exists(current))) {
        await this.options.vault.adapter.mkdir(current);
      }
    }
  }

  private async removeIfExists(path: string): Promise<void> {
    if (await this.options.vault.adapter.exists(path)) {
      await this.options.vault.adapter.remove(path);
    }
  }

  private async assertMaterializable(path: string): Promise<void> {
    const normalized = normalizePath(path);
    if (this.isHardExcluded(normalized)) {
      throw new Error(`Cannot materialize hard-excluded path: ${normalized}`);
    }
  }

  private isHardExcluded(path: string): boolean {
    const configDir = normalizePath(this.options.vault.configDir);
    const runtimeDir = `${configDir}/plugins/${this.pluginId}/`;
    return (
      isOutsideVault(path) ||
      path === ".git" ||
      path.startsWith(".git/") ||
      path === `${configDir}/envoy.log` ||
      isMetadataPath(path) ||
      path === `${configDir}/plugins/${this.pluginId}` ||
      path.startsWith(runtimeDir)
    );
  }

  private tempSiblingPath(path: string): string {
    const normalized = normalizePath(path);
    const slash = normalized.lastIndexOf("/");
    const directory = slash === -1 ? "" : `${normalized.slice(0, slash + 1)}`;
    const fileName = slash === -1 ? normalized : normalized.slice(slash + 1);
    return `${directory}.${fileName}.envoy-${this.now().toString(36)}.tmp`;
  }
}

/** The paths a finished sync settled: uploaded or written, but not skipped. */
export function syncedPaths(
  sync: Pick<PendingTransaction, "materializeOperations" | "acknowledgedDirtyPaths">,
  skipped: SkippedFile[],
): string[] {
  const skippedPaths = new Set(skipped.map(({ entry }) => entry.path));
  return [...sync.acknowledgedDirtyPaths, ...sync.materializeOperations.map((operation) => operation.path)]
    .map((path) => normalizePath(path))
    .filter((path) => !skippedPaths.has(path));
}

function operationBytes(operation: MaterializeOperation): Uint8Array {
  if (operation.contentBase64 === undefined) {
    throw new Error(`Write operation for ${operation.path} is missing contentBase64`);
  }
  return new Uint8Array(decodeBase64(operation.contentBase64));
}

/**
 * Whether the file is only the beginning of what the operation writes, as when
 * the app was closed in the middle of writing it. Nothing in it can get lost.
 */
function isUnfinishedWrite(local: Uint8Array | null, operation: MaterializeOperation): boolean {
  if (local === null || operation.type !== "write") {
    return false;
  }
  const target = operationBytes(operation);
  return local.byteLength < target.byteLength && local.every((byte, index) => byte === target[index]);
}

function parentPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function depth(path: string): number {
  return path.split("/").length;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function decodeBase64(contentBase64: string): ArrayBuffer {
  const binary = atob(contentBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

function isMetadataPath(path: string): boolean {
  return path.endsWith("github-sync-metadata.json") ||
    path.endsWith("gitlab-sync-metadata.json");
}
