import fs from 'node:fs';
import { app } from 'electron';
import Database from 'better-sqlite3-multiple-ciphers';
import { SHARED_NOTES_AND_TAGS_SQL, SHARED_SCHEMA_SQL } from './shared-schema';
import { removeNonMembersShared } from '../sync/engine';

// Returns true if version string `a` is >= `b` (simple semver comparison).
// Strips leading `v` and any pre-release/build suffix before parsing so that
// strings like `v0.2.0` or `0.2.0-beta.1` don't produce NaN in Number().
function semverGte(a: string, b: string): boolean {
  const clean = (v: string) => v.replace(/^v/, '').replace(/[-+].*$/, '');
  const pa = clean(a).split('.').map(Number);
  const pb = clean(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) > (pb[i] ?? 0)) return true;
    if ((pa[i] ?? 0) < (pb[i] ?? 0)) return false;
  }
  return true;
}

// Bump this whenever you add a new migration block in runSharedMigrations,
// and update SHARED_SCHEMA_SQL to include the change for new files.
const SHARED_DB_VERSION = 3;

// The oldest app version that may open the shared files this build writes.
// Older versions refuse the file and ask to be updated.
const SHARED_MIN_APP_VERSION = '0.2.8';

const connections = new Map<string, Database.Database>();

function openRaw(filePath: string, keyHex: string): Database.Database {
  const db = new Database(filePath);
  db.pragma(`cipher='sqlcipher'`);
  db.pragma('cipher_page_size=4096');
  db.pragma('kdf_iter=256000');
  db.pragma('cipher_hmac_algorithm=HMAC_SHA512');
  db.pragma('cipher_kdf_algorithm=PBKDF2_HMAC_SHA512');
  db.pragma(`key="x'${keyHex}'"`);
  try {
    db.pragma('user_version');
  } catch {
    db.close();
    throw new Error('Cannot open shared project file — wrong key or corrupted file.');
  }
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = DELETE');
  db.pragma('busy_timeout = 5000');
  db.pragma('secure_delete = ON'); // overwrite deleted rows rather than leave them in free pages
  runSharedMigrations(db);

  // Version check runs AFTER migrations by design: an old client skips migration
  // blocks it doesn't know about (user_version is already high enough), so no
  // harm is done before we get here. The new client that ran the migration is
  // the one responsible for setting min_app_version inside that block.
  // Check that this client is new enough to open the shared DB.
  const metaRow = db.prepare(
    `SELECT value FROM shared_meta WHERE key = 'min_app_version'`
  ).get() as { value: string } | undefined;
  // This build meets the requirement it writes itself, even before a release bumps its version.
  if (metaRow && metaRow.value !== SHARED_MIN_APP_VERSION) {
    const current = app.getVersion();
    if (!semverGte(current, metaRow.value)) {
      db.close();
      throw new Error(
        `This shared project requires Sourcerer v${metaRow.value} or later. Please update the app.`
      );
    }
  }

  return db;
}

/**
 * Applies any pending schema migrations to an existing shared DB.
 * Uses user_version as the migration counter, mirroring the local DB pattern.
 *
 * POLICY: all future shared schema migrations MUST be backwards-compatible.
 * Only add nullable columns or columns with defaults — never NOT NULL without
 * a default. This ensures older clients can still open the DB; they will
 * silently ignore columns they don't know about rather than hard-failing.
 * When a migration requires a minimum app version, upsert `min_app_version`
 * into shared_meta inside that migration block so older clients get a clear
 * error on open rather than silent data corruption.
 *
 * To add a migration:
 *   1. Increment the version check and add the block below.
 *   2. Update shared-schema.ts so brand-new shared DBs already include the change.
 *   3. If the migration requires a newer client, upsert min_app_version.
 */
function runSharedMigrations(db: Database.Database): void {
  const version = db.pragma('user_version', { simple: true }) as number;
  if (version < 1) {
    db.pragma('user_version = 1');
  }
  if (version < 2) {
    // Editable interactions (local DB_VERSION 2): add updated_at so edits can be
    // resolved LWW like contacts/memberships. Nullable-with-default per the policy
    // above — older clients omitting the column in their INSERTs still work.
    const cols = db.prepare('PRAGMA table_info(interaction_log_entries)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'updated_at')) {
      db.exec('ALTER TABLE interaction_log_entries ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0');
      db.exec('UPDATE interaction_log_entries SET updated_at = created_at');
    }
    db.pragma('user_version = 2');
  }
  if (version < 3) {
    // Contact notes and tags are private, and a contact taken out of the project
    // doesn't stay in its file. Clear what earlier versions left there. This drops
    // the column and table, an exception to the policy above, so that no version
    // can write them back; min_app_version tells older ones why.
    // If the cloud provider brings back an older copy of the file, it still has
    // the old user_version, so this runs on it again.
    db.transaction(() => {
      const cols = db.prepare('PRAGMA table_info(contacts)').all() as { name: string }[];
      if (cols.some((c) => c.name === 'notes')) db.exec('ALTER TABLE contacts DROP COLUMN notes');
      db.exec('DROP TABLE IF EXISTS contact_tags');
      db.exec("DELETE FROM sync_tombstones WHERE table_name = 'contact_tags'");
      removeNonMembersShared(db);
      // Their shareable counterparts.
      db.exec(SHARED_NOTES_AND_TAGS_SQL);
      requireAppVersion(db, SHARED_MIN_APP_VERSION);
      db.pragma('user_version = 3');
    })();
    // Rewrite the file so nothing cleared above, or deleted before, lingers in free pages.
    db.exec('VACUUM');
  }
}

/** Raises the file's min_app_version to `version`; never lowers it. */
function requireAppVersion(db: Database.Database, version: string): void {
  const current = db.prepare("SELECT value FROM shared_meta WHERE key = 'min_app_version'").pluck().get() as string | undefined;
  if (current !== undefined && semverGte(current, version)) return;
  db.prepare("INSERT OR REPLACE INTO shared_meta (key, value) VALUES ('min_app_version', ?)").run(version);
}

export function createSharedDb(
  filePath: string,
  keyHex: string,
  projectId: string,
): Database.Database {
  // Remove any pre-existing file so we always start with a fresh database.
  // (openRaw's user_version validation is for opening existing files; a new
  // random key will never match whatever encryption an existing file has.)
  try { fs.unlinkSync(filePath); } catch { /* file doesn't exist — fine */ }
  const db = new Database(filePath);
  try {
    db.pragma(`cipher='sqlcipher'`);
    db.pragma('cipher_page_size=4096');
    db.pragma('kdf_iter=256000');
    db.pragma('cipher_hmac_algorithm=HMAC_SHA512');
    db.pragma('cipher_kdf_algorithm=PBKDF2_HMAC_SHA512');
    db.pragma(`key="x'${keyHex}'"`);
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    db.pragma('secure_delete = ON');
    db.exec(SHARED_SCHEMA_SQL); // db.exec is better-sqlite3, not child_process
    db.pragma(`user_version = ${SHARED_DB_VERSION}`);
    // Record the creating client's version so older clients get a clear error
    // if a future migration ever requires a minimum app version.
    db.prepare(
      `INSERT OR REPLACE INTO shared_meta (key, value) VALUES ('created_by_version', ?)`
    ).run(app.getVersion());
    requireAppVersion(db, SHARED_MIN_APP_VERSION);
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }
  connections.set(projectId, db);
  return db;
}

export function openSharedDb(
  filePath: string,
  keyHex: string,
  projectId: string,
): Database.Database {
  const existing = connections.get(projectId);
  if (existing) return existing;
  const db = openRaw(filePath, keyHex);
  connections.set(projectId, db);
  return db;
}

/**
 * Opens a shared project file without caching the connection, for one-off reads
 * such as merging a cloud provider's conflicted copy. Throws when the key does
 * not decrypt the file. The caller closes the connection.
 */
export function openSharedDbFile(filePath: string, keyHex: string): Database.Database {
  return openRaw(filePath, keyHex);
}

export function getSharedDb(projectId: string): Database.Database | undefined {
  return connections.get(projectId);
}

export function closeSharedDb(projectId: string): void {
  const db = connections.get(projectId);
  if (db) {
    try {
      db.close();
    } catch {
      // ignore
    }
    connections.delete(projectId);
  }
}

export function rekeySharedDb(projectId: string, filePath: string, oldKeyHex: string, newKeyHex: string): void {
  let db = connections.get(projectId);
  if (!db) {
    db = openRaw(filePath, oldKeyHex);
  }
  try {
    db.pragma(`rekey="x'${newKeyHex}'"`);
  } finally {
    try { db.close(); } catch { /* ignore */ }
    connections.delete(projectId);
  }
}

export function closeAllSharedDbs(): void {
  for (const [projectId, db] of connections) {
    try {
      db.close();
    } catch {
      // ignore
    }
    connections.delete(projectId);
  }
}
