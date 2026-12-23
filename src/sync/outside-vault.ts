import type { LocalSyncState, PendingTransaction } from "./types";

/**
 * Whether `path` is a file opened from outside the vault. Obsidian on desktop
 * gives those the path `file:` plus their absolute path and sends the same
 * events for them as for notes. They exist on one computer only, and the vault
 * adapter reads, writes and deletes the real file behind such a path, so they
 * must never be synced.
 */
export function isOutsideVault(path: string): boolean {
  return path.startsWith("file:");
}

/**
 * `state` without files from outside the vault. Versions up to 0.1.18 recorded
 * them, which left syncs stuck on devices where the path can't be created.
 */
export function withoutOutsideFiles(state: LocalSyncState): LocalSyncState {
  return {
    ...state,
    trackedFiles: insideOnly(state.trackedFiles),
    dirtyEntries: insideOnly(state.dirtyEntries),
    pendingTransaction: state.pendingTransaction && cleanTransaction(state.pendingTransaction),
    ...(state.deferredPaths && { deferredPaths: state.deferredPaths.filter(isInside) }),
    ...(state.conflicts && { conflicts: state.conflicts.filter((conflict) => isInside(conflict.path)) }),
  };
}

function cleanTransaction(transaction: PendingTransaction): PendingTransaction {
  return {
    ...transaction,
    materializeOperations: transaction.materializeOperations.filter((operation) => isInside(operation.path)),
    nextTrackedFiles: insideOnly(transaction.nextTrackedFiles),
    acknowledgedDirtyPaths: transaction.acknowledgedDirtyPaths.filter(isInside),
    conflictPaths: transaction.conflictPaths.filter(isInside),
    ...(transaction.conflicts && {
      conflicts: transaction.conflicts.filter((conflict) => isInside(conflict.path)),
    }),
  };
}

function isInside(path: string): boolean {
  return !isOutsideVault(path);
}

function insideOnly<T>(entries: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(entries).filter(([path]) => isInside(path)));
}
