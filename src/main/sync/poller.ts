import { copyFileSync, mkdtempSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BrowserWindow } from 'electron';
import Database from 'better-sqlite3-multiple-ciphers';
import { getDatabase, isDatabaseOpen } from '../database';
import { openSharedDb, openSharedDbFile, closeSharedDb } from '../database/shared-db';
import { syncProject } from './engine';
import { pollAllRss } from './rss-poller';
import { checkOutreachReminders } from './outreach-checker';
import { checkReminders } from './reminder-checker';

const DEFAULT_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes

let pollTimer: ReturnType<typeof setInterval> | null = null;
let rssPollIntervalMs = 6 * 60 * 60 * 1000; // default 6 hours
let lastRssPollAt = 0;
let isPolling = false;
const syncingProjects = new Set<string>();

export function setRssPollIntervalHours(hours: number): void {
  rssPollIntervalMs = Math.max(1, hours) * 60 * 60 * 1000;
}

export interface SyncStatusEvent {
  projectId: string;
  success: boolean;
  lastSyncAt: number;
  pendingWrites: number;
  error?: string;
}

export function startPoller(): void {
  if (pollTimer) return;
  // Load RSS interval from DB
  if (isDatabaseOpen()) {
    const row = getDatabase()
      .prepare('SELECT rss_poll_interval_hours FROM users WHERE id = 1')
      .get() as { rss_poll_interval_hours: number } | undefined;
    rssPollIntervalMs = Math.max(1, row?.rss_poll_interval_hours ?? 6) * 60 * 60 * 1000;
  }
  lastRssPollAt = 0; // ensure RSS runs on first tick
  pollTimer = setInterval(pollAll, DEFAULT_INTERVAL_MS);
}

export function stopPoller(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

export function pollAll(): void {
  if (!isDatabaseOpen()) return;
  if (isPolling) return;
  isPolling = true;

  let rssStarted = false;
  try {
    const localDb = getDatabase();
    const projects = localDb
      .prepare(`SELECT id, shared_db_path, shared_db_key FROM projects WHERE is_shared = 1`)
      .all() as { id: string; shared_db_path: string | null; shared_db_key: Buffer | null }[];

    for (const project of projects) {
      if (!project.shared_db_path || !project.shared_db_key) continue;
      syncOne(project.id, project.shared_db_path, project.shared_db_key);
    }

    checkOutreachReminders();
    checkReminders();

    const now = Date.now();
    if (now - lastRssPollAt >= rssPollIntervalMs) {
      lastRssPollAt = now;
      rssStarted = true;
      // Keep isPolling true until the async RSS fetch finishes so a slow fetch
      // cannot overlap with the next interval tick.
      pollAllRss().catch(() => {}).finally(() => { isPolling = false; });
    }
  } finally {
    if (!rssStarted) isPolling = false;
  }
}

export function syncOne(projectId: string, filePath: string, keyBytes: Buffer): SyncStatusEvent {
  if (syncingProjects.has(projectId)) {
    return { projectId, success: false, lastSyncAt: Math.floor(Date.now() / 1000), pendingWrites: 0, error: 'sync already in progress' };
  }
  const localDb = getDatabase();
  const keyHex = keyBytes.toString('hex');
  const now = Math.floor(Date.now() / 1000);

  syncingProjects.add(projectId);
  let result: SyncStatusEvent;

  try {
    // Fold any conflicted copies into this machine's data first, so the sync
    // below writes their changes into the shared file (#493).
    const mergedCopies = mergeConflictCopies(localDb, projectId, filePath, keyHex);

    const sharedDb = openSharedDb(filePath, keyHex, projectId);
    const syncResult = syncProject(localDb, sharedDb, projectId);
    // Close after each sync so the file handle is released and Dropbox/OneDrive
    // can detect the change and upload it promptly.
    closeSharedDb(projectId);
    // Only now are the copies' changes in the shared file. If this sync failed,
    // keep the copies and merge them again next time (merging is idempotent).
    if (syncResult.success) {
      for (const copy of mergedCopies) {
        try { unlinkSync(copy); } catch { /* best-effort; merged again next sync */ }
      }
    }

    const project = localDb
      .prepare('SELECT shared_pending_writes FROM projects WHERE id = ?')
      .get(projectId) as { shared_pending_writes: number } | undefined;

    result = {
      projectId,
      success: syncResult.success,
      lastSyncAt: now,
      pendingWrites: project?.shared_pending_writes ?? 0,
      error: syncResult.error,
    };
  } catch (err) {
    try {
      localDb
        .prepare('UPDATE projects SET shared_pending_writes = 1 WHERE id = ?')
        .run(projectId);
    } catch {
      // ignore
    }
    // Close cached connection so next attempt re-opens fresh
    closeSharedDb(projectId);

    result = {
      projectId,
      success: false,
      lastSyncAt: now,
      pendingWrites: 1,
      error: String(err),
    };
  } finally {
    syncingProjects.delete(projectId);
  }

  emitSyncStatus(result);
  return result;
}

/**
 * Names of the files in `names` that are shaped like a cloud provider's
 * conflicted copy of `sharedFileName`. The name alone is not proof: a file only
 * counts as a copy once it opens with the project's key (mergeConflictCopies).
 *
 *   Dropbox:   "story (Sam's conflicted copy 2026-12-14).sourcerer"
 *              (help.dropbox.com/organize/conflicted-copy: name, "conflicted
 *              copy" and date are added; the exact layout is not documented)
 *   OneDrive:  "story-SAMS-LAPTOP.sourcerer", the device name appended with a
 *              hyphen (learn.microsoft.com, "Resolve sync issues in OneDrive")
 *   iCloud:    "story 2.sourcerer", a number appended (Apple TN2336, for a
 *              new-file conflict; edits to an existing file keep losing
 *              versions out of sight instead of as a second file)
 */
export function conflictCopyNames(sharedFileName: string, names: string[]): string[] {
  const ext = path.extname(sharedFileName);
  const base = path.basename(sharedFileName, ext);
  return names.filter((name) => {
    if (name === sharedFileName || !name.startsWith(base) || !name.endsWith(ext)) return false;
    const suffix = name.slice(base.length, name.length - ext.length);
    return (
      /conflicted copy/i.test(suffix) || // Dropbox
      /^-[A-Za-z0-9-]+$/.test(suffix) || // OneDrive
      /^ \d+$/.test(suffix) // iCloud Drive
    );
  });
}

// Files that matched by name but did not open with the project's key, keyed by
// path → "mtime:size", so an unrelated file (another project whose name shares
// a prefix, say) is not re-tried with the slow key derivation on every sync.
const notACopy = new Map<string, string>();

/**
 * Pulls every conflicted copy of the shared file into the local database, then
 * marks all of this project's local rows to be pushed again. Returns the paths
 * of the copies that were merged, for the caller to delete once its sync has
 * written them into the shared file.
 *
 * A conflicted copy usually holds the OTHER client's losing write, so deleting
 * it without merging (as before #493) lost that client's changes whenever this
 * client found the copy first. The merge reuses syncProject against a
 * temporary copy of the file, so it follows the same rules as any sync: last
 * write wins per row, tombstones apply, and the provider's copy is never written.
 * A file that does not open with the project's key is left alone.
 */
export function mergeConflictCopies(
  localDb: Database.Database,
  projectId: string,
  filePath: string,
  keyHex: string,
): string[] {
  const dir = path.dirname(filePath);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }

  const merged: string[] = [];
  for (const name of conflictCopyNames(path.basename(filePath), names)) {
    const copyPath = path.join(dir, name);
    let stamp: string;
    try {
      const st = statSync(copyPath);
      if (!st.isFile()) continue;
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      continue;
    }
    if (notACopy.get(copyPath) === stamp) continue;

    const tmpDir = mkdtempSync(path.join(tmpdir(), 'sourcerer-conflict-'));
    try {
      const tmpPath = path.join(tmpDir, 'copy.sourcerer');
      copyFileSync(copyPath, tmpPath);
      let copyDb: Database.Database;
      try {
        copyDb = openSharedDbFile(tmpPath, keyHex);
      } catch {
        notACopy.set(copyPath, stamp);
        continue;
      }
      try {
        if (syncProject(localDb, copyDb, projectId).success) merged.push(copyPath);
      } finally {
        copyDb.close();
      }
    } catch {
      // Unreadable (still downloading, locked): leave it for the next sync.
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (merged.length > 0) {
    // Pulled rows are stamped as pushed (so a normal sync doesn't echo them),
    // but the copy's rows are exactly the ones missing from the shared file.
    // Clear every push record for the project so the next sync re-pushes it
    // all; every push path is an idempotent upsert.
    localDb.prepare('DELETE FROM sync_pushed WHERE project_id = ?').run(projectId);
  }
  return merged;
}

function emitSyncStatus(event: SyncStatusEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('sync:status', event);
  }
}
