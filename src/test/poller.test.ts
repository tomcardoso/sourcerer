import { describe, it, expect, afterEach, vi } from 'vitest';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3-multiple-ciphers';
import { v4 as uuidv4 } from 'uuid';
import { createTestDb, insertContact } from './vitest.setup';

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => ''), getVersion: vi.fn(() => '0.0.0-test') },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  Notification: vi.fn(function (this: { show: ReturnType<typeof vi.fn> }) {
    this.show = vi.fn();
  }),
}));

// syncOne reads "this machine's" database through getDatabase(); each test
// points it at the simulated client whose turn it is.
let currentLocal: Database.Database | null = null;
vi.mock('../main/database', () => ({
  getDatabase: () => {
    if (!currentLocal) throw new Error('no client selected');
    return currentLocal;
  },
  isDatabaseOpen: () => currentLocal !== null,
}));

import { syncOne, conflictCopyNames, mergeConflictCopies } from '../main/sync/poller';
import { createSharedDb, closeAllSharedDbs } from '../main/database/shared-db';

const dirs: string[] = [];
afterEach(() => {
  closeAllSharedDbs();
  currentLocal = null;
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
  dirs.length = 0;
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'sourcerer-conflict-'));
  dirs.push(d);
  return d;
}

/** A reporter's machine: a local vault holding the shared project. */
function joinClient(projectId: string, filePath: string, key: Buffer): Database.Database {
  const db = createTestDb();
  db.prepare(
    `INSERT INTO projects (id, name, description, is_shared, shared_db_path, shared_db_key, created_at)
     VALUES (?, 'Harbour Desk', NULL, 1, ?, ?, ?)`,
  ).run(projectId, filePath, key, Math.floor(Date.now() / 1000));
  return db;
}

function addMember(db: Database.Database, projectId: string, name: string): string {
  const contactId = insertContact(db, name);
  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `INSERT INTO project_memberships (id, contact_id, project_id, reporter_email, reporter_name, created_at, updated_at)
     VALUES (?, ?, ?, 'r@newsroom.ca', 'Reporter', ?, ?)`,
  ).run(uuidv4(), contactId, projectId, now, now);
  return contactId;
}

function syncAs(client: Database.Database, projectId: string, filePath: string, key: Buffer): void {
  currentLocal = client;
  const result = syncOne(projectId, filePath, key);
  expect(result.error).toBeUndefined();
  expect(result.success).toBe(true);
}

function contactNames(db: Database.Database): string[] {
  return (db.prepare('SELECT name FROM contacts ORDER BY name').all() as { name: string }[]).map((r) => r.name);
}

/** Reads the shared file the way a third client joining now would see it. */
function sharedFileNames(projectId: string, filePath: string, key: Buffer): string[] {
  const reader = joinClient(projectId, filePath, key);
  syncAs(reader, projectId, filePath, key);
  return contactNames(reader);
}

// PBKDF2 with 256,000 iterations runs on every open of the encrypted file, and
// these tests open it a dozen times.
describe('conflicted copies of a shared project file (#493)', { timeout: 60_000 }, () => {
  it("keeps the other client's changes when the winning client finds the copy first", () => {
    const dir = tempDir();
    const filePath = join(dir, 'harbour-desk.sourcerer');
    const key = randomBytes(32);
    const projectId = uuidv4();
    createSharedDb(filePath, key.toString('hex'), projectId);
    closeAllSharedDbs();

    const alex = joinClient(projectId, filePath, key);
    const sam = joinClient(projectId, filePath, key);
    addMember(alex, projectId, 'Cordelia Fenwick');
    addMember(sam, projectId, 'Percival Amsel');

    // Both save within one upload window. Sam's write reaches the file first…
    const beforeEither = join(dir, 'before.tmp');
    copyFileSync(filePath, beforeEither);
    syncAs(sam, projectId, filePath, key);
    // …but the provider keeps Alex's version and sets Sam's aside as a
    // conflicted copy, as Dropbox does.
    const copyPath = join(dir, "harbour-desk (Sam Okoye's conflicted copy 2026-12-14).sourcerer");
    renameSync(filePath, copyPath);
    renameSync(beforeEither, filePath);
    syncAs(alex, projectId, filePath, key);

    // Alex's sync found the copy and dealt with it, so Sam never sees it.
    expect(existsSync(copyPath)).toBe(false);
    syncAs(sam, projectId, filePath, key);
    syncAs(alex, projectId, filePath, key);

    expect(sharedFileNames(projectId, filePath, key)).toEqual(['Cordelia Fenwick', 'Percival Amsel']);
    expect(contactNames(alex)).toEqual(['Cordelia Fenwick', 'Percival Amsel']);
    expect(contactNames(sam)).toEqual(['Cordelia Fenwick', 'Percival Amsel']);
  });

  it('keeps the losing client its own changes when it finds the copy itself', () => {
    const dir = tempDir();
    const filePath = join(dir, 'harbour-desk.sourcerer');
    const key = randomBytes(32);
    const projectId = uuidv4();
    createSharedDb(filePath, key.toString('hex'), projectId);
    closeAllSharedDbs();

    const alex = joinClient(projectId, filePath, key);
    const sam = joinClient(projectId, filePath, key);
    addMember(alex, projectId, 'Cordelia Fenwick');
    addMember(sam, projectId, 'Percival Amsel');

    const beforeEither = join(dir, 'before.tmp');
    copyFileSync(filePath, beforeEither);
    syncAs(sam, projectId, filePath, key);
    // OneDrive's naming this time: the losing device's name is appended.
    const copyPath = join(dir, 'harbour-desk-SAMS-LAPTOP.sourcerer');
    renameSync(filePath, copyPath);
    renameSync(beforeEither, filePath);
    // The copy hasn't reached Alex's machine yet when Alex syncs…
    const heldBack = join(tempDir(), 'held-back');
    renameSync(copyPath, heldBack);
    syncAs(alex, projectId, filePath, key);
    renameSync(heldBack, copyPath);
    // …so Sam's machine is the one that finds it.
    syncAs(sam, projectId, filePath, key);
    expect(existsSync(copyPath)).toBe(false);
    syncAs(alex, projectId, filePath, key);

    expect(sharedFileNames(projectId, filePath, key)).toEqual(['Cordelia Fenwick', 'Percival Amsel']);
    expect(contactNames(alex)).toEqual(['Cordelia Fenwick', 'Percival Amsel']);
  });

  it('leaves a file alone when it does not open with the project key', () => {
    const dir = tempDir();
    const filePath = join(dir, 'harbour-desk.sourcerer');
    const key = randomBytes(32);
    const projectId = uuidv4();
    createSharedDb(filePath, key.toString('hex'), projectId);
    closeAllSharedDbs();
    // Another project's file whose name happens to look like a OneDrive copy,
    // and a file that isn't a database at all.
    const otherProject = join(dir, 'harbour-desk-2.sourcerer');
    createSharedDb(otherProject, randomBytes(32).toString('hex'), uuidv4());
    closeAllSharedDbs();
    const junk = join(dir, 'harbour-desk 2.sourcerer');
    writeFileSync(junk, 'not a database');

    const alex = joinClient(projectId, filePath, key);
    addMember(alex, projectId, 'Cordelia Fenwick');
    syncAs(alex, projectId, filePath, key);
    const pushed = alex.prepare('SELECT COUNT(*) AS n FROM sync_pushed WHERE project_id = ?').get(projectId) as { n: number };

    expect(mergeConflictCopies(alex, projectId, filePath, key.toString('hex'))).toEqual([]);
    syncAs(alex, projectId, filePath, key);
    expect(existsSync(otherProject)).toBe(true);
    expect(existsSync(junk)).toBe(true);
    // Nothing was merged, so nothing was marked to be pushed again.
    expect(alex.prepare('SELECT COUNT(*) AS n FROM sync_pushed WHERE project_id = ?').get(projectId)).toEqual(pushed);
    expect(readdirSync(dir).sort()).toEqual(['harbour-desk 2.sourcerer', 'harbour-desk-2.sourcerer', 'harbour-desk.sourcerer']);
  });
});

describe('conflictCopyNames', () => {
  const shared = 'harbour-desk.sourcerer';

  it('matches the names Dropbox, OneDrive and iCloud Drive give a conflicted copy', () => {
    expect(
      conflictCopyNames(shared, [
        "harbour-desk (Sam Okoye's conflicted copy 2026-12-14).sourcerer",
        "harbour-desk (Sam's MacBook Pro's Conflicted Copy 2026-12-14).sourcerer",
        'harbour-desk-SAMS-LAPTOP.sourcerer',
        'harbour-desk 2.sourcerer',
      ]),
    ).toHaveLength(4);
  });

  it('ignores the shared file itself and files of other shapes', () => {
    expect(
      conflictCopyNames(shared, [
        'harbour-desk.sourcerer',
        'harbour-desk.sourcerer.icloud',
        'harbour-desk copy.sourcerer',
        'harbour-desk (conflicted copy).db',
        'other-desk 2.sourcerer',
        'notes.txt',
      ]),
    ).toEqual([]);
  });
});
