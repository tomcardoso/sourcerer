import { describe, it, expect, afterEach, vi } from 'vitest';
import { randomBytes } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { app } from 'electron';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3-multiple-ciphers';
import { SHARED_SCHEMA_SQL } from '../main/database/shared-schema';
import { createSharedDb, openSharedDb, closeSharedDb, rekeySharedDb, getSharedDb, closeAllSharedDbs } from '../main/database/shared-db';

vi.mock('electron', () => ({
  app: { getVersion: vi.fn(() => '0.0.0-test') },
}));

const tmpDirs: string[] = [];

afterEach(() => {
  closeAllSharedDbs();
  tmpDirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
  tmpDirs.length = 0;
});

function makeTempDb(keyHex: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'sourcerer-rekey-'));
  tmpDirs.push(dir);
  const filePath = join(dir, 'shared.sourcerer');
  const db = new Database(filePath);
  db.pragma(`cipher='sqlcipher'`);
  db.pragma(`key="x'${keyHex}'"`);
  db.pragma('foreign_keys = ON');
  db.exec(SHARED_SCHEMA_SQL);
  db.pragma('user_version = 1');
  db.close();
  return filePath;
}

function tryOpen(filePath: string, keyHex: string): void {
  const db = new Database(filePath);
  db.pragma(`cipher='sqlcipher'`);
  db.pragma(`key="x'${keyHex}'"`);
  try {
    db.pragma('user_version'); // forces actual decryption
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

// Rekeying re-encrypts every page and re-runs the PBKDF2-HMAC-SHA512 KDF, which
// is genuinely slow — ~3s for this file on Windows CI runners even before other
// suites compete for the same cores. The 5s default is not enough headroom there.
describe('rekeySharedDb', { timeout: 30_000 }, () => {
  it('re-encrypts the file so the new key opens it and the old key does not', () => {
    const oldKeyHex = randomBytes(32).toString('hex');
    const newKeyHex = randomBytes(32).toString('hex');
    const filePath = makeTempDb(oldKeyHex);

    rekeySharedDb('proj-1', filePath, oldKeyHex, newKeyHex);

    expect(() => tryOpen(filePath, oldKeyHex)).toThrow();
    expect(() => tryOpen(filePath, newKeyHex)).not.toThrow();
  });

  it('evicts the connection from the cache after rekeying', () => {
    const oldKeyHex = randomBytes(32).toString('hex');
    const newKeyHex = randomBytes(32).toString('hex');
    const filePath = makeTempDb(oldKeyHex);

    rekeySharedDb('proj-2', filePath, oldKeyHex, newKeyHex);

    expect(getSharedDb('proj-2')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// createSharedDb / openSharedDb round-trip with pinned SQLCipher pragmas
// ---------------------------------------------------------------------------

describe('createSharedDb / openSharedDb', () => {
  function makeTempPath(): string {
    const dir = mkdtempSync(join(tmpdir(), 'sourcerer-shared-'));
    tmpDirs.push(dir);
    return join(dir, 'shared.sourcerer');
  }

  it('file created by createSharedDb can be re-opened by openSharedDb', () => {
    const keyHex = randomBytes(32).toString('hex');
    const filePath = makeTempPath();

    createSharedDb(filePath, keyHex, 'rt-1');
    closeSharedDb('rt-1');

    const db = openSharedDb(filePath, keyHex, 'rt-1');
    expect(() => db.pragma('user_version')).not.toThrow();
  });

  it('openSharedDb rejects a wrong key on a pinned-pragma DB', () => {
    const keyHex = randomBytes(32).toString('hex');
    const wrongKeyHex = randomBytes(32).toString('hex');
    const filePath = makeTempPath();

    createSharedDb(filePath, keyHex, 'rt-2');
    closeSharedDb('rt-2');

    expect(() => openSharedDb(filePath, wrongKeyHex, 'rt-3')).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Opening a file written by an earlier version
// ---------------------------------------------------------------------------

describe('shared file upgrade', { timeout: 30_000 }, () => {
  const keyHex = randomBytes(32).toString('hex');

  /** A version 2 file, as 0.2.7 wrote it: one contact in the project and one taken out of it. */
  function makeVersion2File(): string {
    const filePath = makeTempDb(keyHex);
    const db = new Database(filePath);
    db.pragma(`cipher='sqlcipher'`);
    db.pragma(`key="x'${keyHex}'"`);
    db.exec(`
      ALTER TABLE contacts ADD COLUMN notes TEXT;
      CREATE TABLE contact_tags (id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        tag TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT 0, UNIQUE(contact_id, tag));
      CREATE INDEX idx_shared_contact_tags_contact_id ON contact_tags(contact_id);
      DROP TABLE membership_shared_notes;
      DROP TABLE membership_shared_tags;
      INSERT INTO contacts (id, name, notes, created_at, updated_at) VALUES ('in', 'Member', 'a private note', 1, 1), ('out', 'Former member', 'another', 1, 1);
      INSERT INTO contact_tags (id, contact_id, tag) VALUES ('t', 'in', 'private');
      INSERT INTO contact_emails (id, contact_id, email) VALUES ('e1', 'in', 'in@example.com'), ('e2', 'out', 'out@example.com');
      INSERT INTO project_memberships (id, contact_id, reporter_email, reporter_name, created_at, updated_at) VALUES ('m', 'in', 'r@r.com', 'R', 1, 1);
      INSERT INTO interaction_log_entries (id, contact_id, reporter_email, reporter_name, body, created_at, updated_at)
        VALUES ('l1', 'in', 'r@r.com', 'R', 'kept', 1, 1), ('l2', 'out', 'r@r.com', 'R', 'gone', 1, 1);
      INSERT INTO interaction_projects VALUES ('l1', 'm');
      INSERT INTO sync_tombstones VALUES ('contact_tags', 't0', 1);
      PRAGMA user_version = 2;
    `);
    db.close();
    return filePath;
  }

  it('clears notes, tags and anything about contacts no longer in the project, and keeps the rest', () => {
    const db = openSharedDb(makeVersion2File(), keyHex, 'up-1');
    expect(db.prepare('SELECT * FROM contacts').all()).toEqual([
      { id: 'in', name: 'Member', organization: null, title: null, dob: null, created_at: 1, updated_at: 1 },
    ]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'contact_tags'").get()).toBeUndefined();
    expect(db.prepare('SELECT email FROM contact_emails').pluck().all()).toEqual(['in@example.com']);
    expect(db.prepare('SELECT body FROM interaction_log_entries').pluck().all()).toEqual(['kept']);
    expect(db.prepare('SELECT COUNT(*) FROM sync_tombstones').pluck().get()).toBe(0);
    expect(db.pragma('freelist_count', { simple: true })).toBe(0);
  });

  it('gives an upgraded file the same tables as a new one', () => {
    const tables = (db: Database.Database) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all() as string[])
      .map((t) => [t, (db.pragma(`table_info(${t})`) as { name: string }[]).map((c) => c.name)]);
    const upgraded = openSharedDb(makeVersion2File(), keyHex, 'up-2');
    const fresh = createSharedDb(join(tmpDirs[tmpDirs.length - 1], 'fresh.sourcerer'), keyHex, 'up-3');
    expect(tables(upgraded)).toEqual(tables(fresh));
    expect(upgraded.pragma('user_version', { simple: true })).toBe(fresh.pragma('user_version', { simple: true }));
  });

  it.each(['upgraded', 'new'])('asks for 0.2.8 or later to open an %s file', (kind) => {
    const filePath = makeVersion2File();
    const db = kind === 'new' ? createSharedDb(filePath, keyHex, 'up-4') : openSharedDb(filePath, keyHex, 'up-4');
    expect(db.prepare("SELECT value FROM shared_meta WHERE key = 'min_app_version'").pluck().get()).toBe('0.2.8');
  });

  it('refuses a file that needs a later version than this one, and never lowers the requirement', () => {
    const filePath = makeVersion2File();
    const raw = new Database(filePath);
    raw.pragma(`cipher='sqlcipher'`);
    raw.pragma(`key="x'${keyHex}'"`);
    raw.exec("INSERT INTO shared_meta VALUES ('min_app_version', '9.1.0')");
    raw.close();

    vi.mocked(app.getVersion).mockReturnValue('9.0.9');
    expect(() => openSharedDb(filePath, keyHex, 'up-5')).toThrow('requires Sourcerer v9.1.0 or later');
    vi.mocked(app.getVersion).mockReturnValue('9.1.0');
    expect(() => openSharedDb(filePath, keyHex, 'up-5')).not.toThrow();
    vi.mocked(app.getVersion).mockReturnValue('0.0.0-test');
  });
});
