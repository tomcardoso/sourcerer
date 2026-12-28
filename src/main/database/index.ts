import { unlinkSync } from 'fs';
import Database from 'better-sqlite3-multiple-ciphers';
import { is } from '@electron-toolkit/utils';
import { LOCAL_SCHEMA_PRAGMAS_SQL, LOCAL_SCHEMA_DDL_SQL } from './schema';
import { seedDefaults } from './seeds';
import { seedDevData } from './dev-seeds';

let activeDb: Database.Database | null = null;
let activeKeyHex: string | null = null;
let activePassword: string | null = null;

/** Apply the SQLCipher 4 pinning pragmas + key to a freshly-opened Database.
 *  Must be called before any other pragma or query. */
export function applyCipherPragmas(db: Database.Database, keyHex: string): void {
  db.pragma(`cipher='sqlcipher'`);
  db.pragma('cipher_page_size=4096');
  db.pragma('kdf_iter=256000');
  db.pragma('cipher_hmac_algorithm=HMAC_SHA512');
  db.pragma('cipher_kdf_algorithm=PBKDF2_HMAC_SHA512');
  db.pragma(`key="x'${keyHex}'"`);
}

/** Thrown when SQLCipher rejects the key: the password is wrong (or the file is
 *  not a Sourcerer database at all — the two can't be told apart). Every other
 *  failure while opening keeps its own error, so the unlock screen never reports
 *  a broken install or a failed migration as a wrong password. */
export class WrongKeyError extends Error {
  constructor() {
    super('Incorrect password or corrupted database.');
    this.name = 'WrongKeyError';
  }
}

/** A migration failed after the key was accepted. `original` is the error the migration threw. */
export class MigrationError extends Error {
  constructor(readonly original: unknown) {
    super('The database could not be updated to the current version.');
    this.name = 'MigrationError';
  }
}

export function isWrongKeyError(err: unknown): err is WrongKeyError {
  return err instanceof WrongKeyError;
}

function openRaw(dbPath: string, keyHex: string): Database.Database {
  // Can throw before any key is checked, e.g. when the native module was built
  // for a different Node/Electron version (ERR_DLOPEN_FAILED) — let it propagate.
  const db = new Database(dbPath);
  try {
    applyCipherPragmas(db, keyHex);
  } catch (err) {
    db.close();
    throw err;
  }

  // Verify the key: a wrong key makes the first read fail with SQLITE_NOTADB
  // ("file is not a database"). Anything else (busy, I/O error) is not a key problem.
  try {
    db.pragma('user_version');
  } catch (err) {
    db.close();
    if ((err as { code?: unknown })?.code === 'SQLITE_NOTADB') throw new WrongKeyError();
    throw err;
  }

  // Must be set per-connection — not persisted in the file
  db.pragma('foreign_keys = ON');

  return db;
}

/** First-launch only: open + run schema + seed defaults + set active connection. */
export function initDatabase(dbPath: string, keyHex: string): Database.Database {
  const db = openRaw(dbPath, keyHex);
  // PRAGMAs (foreign_keys, journal_mode) cannot run inside a transaction;
  // run them first, then wrap DDL + seed + version stamp atomically so a
  // first-launch failure always leaves the file closed and deleted (fixes #201).
  try {
    db.exec(LOCAL_SCHEMA_PRAGMAS_SQL);
    db.transaction(() => {
      db.exec(LOCAL_SCHEMA_DDL_SQL);
      seedDefaults(db);
      db.pragma(`user_version = ${DB_VERSION}`);
    })();
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    try { unlinkSync(dbPath); } catch { /* ignore */ }
    throw err;
  }
  activeDb = db;
  activeKeyHex = keyHex;
  return db;
}

/** Called once per unlock after the user row is guaranteed to exist. */
export function maybeRunDevSeeds(db: Database.Database): void {
  if (!is.dev) return;
  const u = db.prepare('SELECT first_name, last_name, email, dev_seeded FROM users WHERE id = 1').get() as
    | { first_name: string; last_name: string; email: string; dev_seeded: number }
    | undefined;
  if (!u || u.dev_seeded) return;
  seedDevData(db, u.email, `${u.first_name} ${u.last_name}`.trim());
}

/** Subsequent unlocks: open existing encrypted DB + set active connection. */
export function unlockDatabase(dbPath: string, keyHex: string): Database.Database {
  const db = openRaw(dbPath, keyHex);
  try {
    runMigrations(db);
    fillScreenshotKeys(db, keyHex);
  } catch (err) {
    db.close();
    throw new MigrationError(err);
  }
  activeDb = db;
  activeKeyHex = keyHex;
  return db;
}

export function getDatabase(): Database.Database {
  if (!activeDb) throw new Error('Database is not open.');
  return activeDb;
}

export function getKeyHex(): string {
  if (!activeKeyHex) throw new Error('Database is not open.');
  return activeKeyHex;
}

/** Each screenshot file is encrypted with its own key, stored on its row, so a
 *  password change never touches the files. Older versions encrypted them with
 *  the database key and stored none. This records that key on those rows, which
 *  must happen before the password next changes: the old key can't be derived
 *  afterwards. Runs on every unlock, not once as a migration, because an older
 *  version sharing the vault can still add rows without a key. */
export function fillScreenshotKeys(db: Database.Database, keyHex: string): void {
  db.prepare('UPDATE contact_screenshots SET key = ? WHERE key IS NULL').run(keyHex);
}

export function updateActiveKeyHex(newKeyHex: string): void {
  activeKeyHex = newKeyHex;
}

export function getPassword(): string {
  if (!activePassword) throw new Error('Database is not open.');
  return activePassword;
}

export function setActivePassword(password: string): void {
  activePassword = password;
}

export function closeDatabase(): void {
  if (activeDb) {
    activeDb.close();
    activeDb = null;
    activeKeyHex = null;
    activePassword = null;
  }
}

export function isDatabaseOpen(): boolean {
  return activeDb !== null;
}

/** Writes a consistent snapshot of the active database to destPath via VACUUM INTO.
 *  destPath must not already exist. Still fully encrypted with the active key. */
export function snapshotDatabase(destPath: string): void {
  getDatabase().prepare('VACUUM INTO ?').run(destPath);
}

// Increment when adding a new migration block below.
// Exported for test instrumentation only.
export const DB_VERSION = 4;

/**
 * Runs schema migrations against an existing database using user_version as
 * the migration counter. Each numbered block is applied exactly once.
 * New databases skip all migrations because initDatabase stamps user_version
 * to DB_VERSION immediately after running the full schema SQL.
 *
 * To add a migration:
 *   1. Increment DB_VERSION.
 *   2. Add an `if (version < N) { ... db.pragma('user_version = N'); }` block below.
 *   3. Update schema.ts so brand-new databases already include the change.
 */
/** Exported for test instrumentation only; callers should use unlockDatabase. */
export function runMigrations(db: Database.Database): void {
  const version = db.pragma('user_version', { simple: true }) as number;
  if (version >= DB_VERSION) return;

  if (version < 2) {
    db.transaction(() => {
      // Historically, schema.ts additions (e.g. sync_tombstones/sync_pushed, added
      // after this table) were never retroactively applied to existing databases —
      // this block only ever stamped user_version, so a DB created before some
      // table/index/trigger was added to schema.ts would silently never get it.
      // That broke any code path writing a tombstone (including
      // interaction-log:delete) on old databases with "no such table:
      // sync_tombstones". All schema.ts statements are CREATE ... IF NOT EXISTS,
      // so re-running the full DDL here is safe on a populated database.
      db.exec(LOCAL_SCHEMA_DDL_SQL);

      // Backfill FTS5 content for indexes that may have just been created for the
      // first time above — CREATE VIRTUAL TABLE IF NOT EXISTS makes an empty index,
      // it doesn't retroactively index pre-existing rows.
      db.exec('INSERT OR IGNORE INTO interaction_log_fts(rowid, body) SELECT rowid, body FROM interaction_log_entries');
      db.exec('INSERT OR IGNORE INTO contacts_fts(rowid, name, organization, title, notes) SELECT rowid, name, organization, title, notes FROM contacts');

      // interaction_log_entries gained updated_at so edits can be resolved LWW
      // like contacts/memberships. CREATE TABLE IF NOT EXISTS above can't add a
      // column to an already-existing table, so do it explicitly.
      const cols = db.prepare('PRAGMA table_info(interaction_log_entries)').all() as { name: string }[];
      if (!cols.some((c) => c.name === 'updated_at')) {
        db.exec('ALTER TABLE interaction_log_entries ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0');
        db.exec('UPDATE interaction_log_entries SET updated_at = created_at');
      }

      db.pragma('user_version = 2');
    })();
  }

  if (version < 3) {
    db.transaction(() => {
      // Databases coming from version < 2 may have just had the table created
      // with this column by the DDL above.
      const cols = db.prepare('PRAGMA table_info(contact_screenshots)').all() as { name: string }[];
      if (!cols.some((c) => c.name === 'key')) {
        db.exec('ALTER TABLE contact_screenshots ADD COLUMN key TEXT');
      }
      db.pragma('user_version = 3');
    })();
  }

  if (version < 4) {
    db.transaction(() => {
      // Adds membership_shared_notes and membership_shared_tags.
      db.exec(LOCAL_SCHEMA_DDL_SQL);
      db.pragma('user_version = 4');
    })();
  }
}

