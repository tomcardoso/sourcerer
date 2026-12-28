import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import type { UnlockResult } from '@shared/types';

// Runs the real handlers for password change, unlock, backup, restore and moving
// the vault against a real encrypted vault on disk, checking that saved
// screenshots still open. Only Electron and the background services are stubbed.
const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  dir: '',
  dialogPath: '',
  pending: null as Buffer | null,
}));

vi.mock('electron', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../test/__mocks__/electron.ts');
  return {
    ...actual,
    app: { getPath: () => h.dir, getVersion: () => '0.0.0', isPackaged: true },
    ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => h.handlers.set(channel, fn) },
    BrowserWindow: { fromWebContents: () => null, getFocusedWindow: () => null, getAllWindows: () => [] },
    dialog: {
      showSaveDialog: async () => ({ canceled: false, filePath: h.dialogPath }),
      showOpenDialog: async () => ({ canceled: false, filePaths: [h.dialogPath] }),
    },
  };
});
vi.mock('../main/http-server', () => ({
  consumePendingScreenshot: () => h.pending && { buf: h.pending, tabUrl: null },
  clearExtensionSession: () => {},
}));
vi.mock('../main/sync/poller', () => ({ startPoller: () => {}, stopPoller: () => {}, setRssPollIntervalHours: () => {} }));
vi.mock('../main/auto-backup-timer', () => ({ startAutoBackupTimer: () => {}, stopAutoBackupTimer: () => {} }));
vi.mock('../main/sync/outreach-checker', () => ({ checkOutreachReminders: () => {}, clearOutreachNotificationCache: () => {} }));
vi.mock('../main/sync/reminder-checker', () => ({ checkReminders: () => {}, clearReminderNotificationCache: () => {} }));
vi.mock('../main/ipc/contacts', () => ({ runDedupScan: () => {} }));

import { closeDatabase, getDatabase, getKeyHex, initDatabase, setActivePassword, DB_VERSION } from '../main/database';
import { deriveKey, getPaths } from '../main/utils';
import { registerScreenshotHandlers } from '../main/ipc/screenshots';
import { registerSettingsHandlers } from '../main/ipc/settings';
import { registerBackupHandlers } from '../main/ipc/backup';
import { registerUnlockHandlers } from '../main/ipc/unlock';

registerScreenshotHandlers();
registerSettingsHandlers();
registerBackupHandlers();
registerUnlockHandlers();

type Result = { success: boolean; error?: string };
const invoke = <T = Result>(channel: string, arg?: unknown): Promise<T> =>
  Promise.resolve(h.handlers.get(channel)!({ sender: {} }, arg) as T);

const OLD = 'coral fence orbit lamp';
const NEW = 'harbour lantern quiet moss';
const CONTACT = 'contact-1';
const png = (text: string): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(text)]);

const changePassword = (from: string, to: string) =>
  invoke('settings:change-password', { currentPassword: from, newPassword: to });

async function unlock(password: string): Promise<UnlockResult> {
  closeDatabase();
  return invoke<UnlockResult>('unlock:attempt', password);
}

/** Saves a screenshot as the app does now. Returns its id. */
async function capture(image: Buffer): Promise<string> {
  h.pending = image;
  const before = new Set(ids());
  expect(await invoke('screenshots:assign', { tempId: 't', contactId: CONTACT })).toEqual({ success: true });
  return ids().find((id) => !before.has(id))!;
}

function ids(): string[] {
  return (getDatabase().prepare('SELECT id FROM contact_screenshots').all() as { id: string }[]).map((r) => r.id);
}

/** Saves a screenshot as versions up to 0.2.7 did: encrypted with the database key, which isn't recorded. */
function captureAsOldVersion(id: string, image: Buffer): void {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(getKeyHex(), 'hex'), iv);
  const enc = Buffer.concat([cipher.update(image), cipher.final()]);
  const { screenshotsPath } = getPaths();
  fs.mkdirSync(screenshotsPath, { recursive: true });
  fs.writeFileSync(path.join(screenshotsPath, `${id}.enc`), Buffer.concat([cipher.getAuthTag(), enc]));
  getDatabase()
    .prepare('INSERT INTO contact_screenshots (id, contact_id, file_path, iv, captured_at) VALUES (?, ?, ?, ?, 0)')
    .run(id, CONTACT, `${id}.enc`, iv.toString('hex'));
}

/** Puts the open vault's schema back to what 0.2.7 left on disk. */
function downgradeSchema(): void {
  getDatabase().exec('ALTER TABLE contact_screenshots DROP COLUMN key');
  getDatabase().pragma('user_version = 2');
}

async function expectReadable(id: string, image: Buffer): Promise<void> {
  expect(await invoke('screenshots:load', id)).toEqual({ data: `data:image/png;base64,${image.toString('base64')}` });
}

// Real Argon2 and SQLCipher, so each test takes a few seconds on slow CI machines.
describe('screenshots stay readable', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    h.dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sourcerer-screenshots-'));
    const { dbPath, saltPath } = getPaths();
    const salt = crypto.randomBytes(32);
    fs.writeFileSync(saltPath, salt);
    const db = initDatabase(dbPath, await deriveKey(OLD, salt));
    setActivePassword(OLD);
    db.prepare(
      `INSERT INTO users (id, first_name, last_name, email, created_at, calendar_token)
       VALUES (1, 'Test', 'Reporter', 'r@r.com', 0, 'token')`,
    ).run();
    db.prepare('INSERT INTO contacts (id, name, created_at, updated_at) VALUES (?, ?, 0, 0)').run(CONTACT, 'Source');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    closeDatabase();
    await fsp.rm(h.dir, { recursive: true, force: true });
  });

  it('after a password change, at once and after unlocking again', async () => {
    const image = png('new');
    const id = await capture(image);
    await expectReadable(id, image);

    expect(await changePassword(OLD, NEW)).toEqual({ success: true });
    await expectReadable(id, image);

    expect(await unlock(OLD)).toMatchObject({ success: false, reason: 'wrong-password' });
    expect(await unlock(NEW)).toEqual({ success: true });
    await expectReadable(id, image);

    h.dialogPath = path.join(h.dir, 'saved.png');
    expect(await invoke('screenshots:save', id)).toEqual({ success: true });
    expect(fs.readFileSync(h.dialogPath).equals(image)).toBe(true);
  });

  it('each with its own key, none of them the database key', async () => {
    await capture(png('one'));
    await capture(png('two'));
    const keys = (getDatabase().prepare('SELECT key FROM contact_screenshots').all() as { key: string }[]).map((r) => r.key);
    expect(new Set([...keys, getKeyHex()]).size).toBe(3);
    keys.forEach((k) => expect(k).toMatch(/^[0-9a-f]{64}$/));
  });

  it('when a vault from an older version is upgraded, then changes password twice', async () => {
    const image = png('legacy');
    downgradeSchema();
    captureAsOldVersion('legacy', image);
    const file = path.join(getPaths().screenshotsPath, 'legacy.enc');
    const bytes = fs.readFileSync(file);

    expect(await unlock(OLD)).toEqual({ success: true });
    expect(getDatabase().pragma('user_version', { simple: true })).toBe(DB_VERSION);
    await expectReadable('legacy', image);

    expect(await changePassword(OLD, NEW)).toEqual({ success: true });
    expect(await changePassword(NEW, 'third password entirely')).toEqual({ success: true });
    expect(await unlock('third password entirely')).toEqual({ success: true });
    await expectReadable('legacy', image);
    // The upgrade never rewrites the file, so there is nothing for an interruption to damage.
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
  });

  it('when an older version added one after the upgrade', async () => {
    const [atUnlock, whileOpen] = [png('at unlock'), png('while open')];
    captureAsOldVersion('at-unlock', atUnlock);
    expect(await unlock(OLD)).toEqual({ success: true });
    await expectReadable('at-unlock', atUnlock);

    captureAsOldVersion('while-open', whileOpen);
    expect(await changePassword(OLD, NEW)).toEqual({ success: true });
    await expectReadable('at-unlock', atUnlock);
    await expectReadable('while-open', whileOpen);
  });

  it('when a password change is interrupted before the new salt is in place', async () => {
    const [older, newer] = [png('older'), png('newer')];
    captureAsOldVersion('older', older);
    const id = await capture(newer);

    // The database already uses the new key at this point; stopping here is a crash.
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('crash'));
    expect(await changePassword(OLD, NEW)).toMatchObject({ success: false });
    expect(fs.existsSync(`${getPaths().saltPath}.tmp`)).toBe(true);

    expect(await unlock(NEW)).toEqual({ success: true });
    await expectReadable('older', older);
    await expectReadable(id, newer);
  });

  it('when a password change is interrupted before the database is re-encrypted', async () => {
    const image = png('older');
    captureAsOldVersion('older', image);
    const db = getDatabase();
    const pragma = db.pragma.bind(db);
    vi.spyOn(db, 'pragma').mockImplementation((source, options) => {
      if (source.startsWith('rekey')) throw new Error('crash');
      return pragma(source, options);
    });
    expect(await changePassword(OLD, NEW)).toMatchObject({ success: false });

    expect(await unlock(OLD)).toEqual({ success: true });
    await expectReadable('older', image);
    expect(await changePassword(OLD, NEW)).toEqual({ success: true });
    await expectReadable('older', image);
  });

  it('when a backup is restored after the password changed', async () => {
    const image = png('backed up');
    const id = await capture(image);
    h.dialogPath = path.join(h.dir, 'vault.sourcerer-backup');
    expect(await invoke('backup:export', { password: OLD })).toEqual({ success: true });
    await changePassword(OLD, NEW);
    const later = await capture(png('later'));

    expect(await invoke('backup:restore', { password: OLD })).toEqual({ success: true });
    expect(await unlock(OLD)).toEqual({ success: true });
    await expectReadable(id, image);
    expect(ids()).not.toContain(later);
  });

  it('when a backup made by an older version is restored, then the password changes', async () => {
    const image = png('old backup');
    downgradeSchema();
    captureAsOldVersion('legacy', image);
    h.dialogPath = path.join(h.dir, 'old.sourcerer-backup');
    expect(await invoke('backup:export', { password: OLD })).toEqual({ success: true });

    // What 0.2.7 did: the password changed and the screenshot was lost.
    expect(await unlock(OLD)).toEqual({ success: true });
    getDatabase().prepare('UPDATE contact_screenshots SET key = ?').run('00'.repeat(32));
    await changePassword(OLD, NEW);
    const lost = await invoke<{ error: string }>('screenshots:load', 'legacy');
    expect(lost.error).toContain("can't be decrypted");

    expect(await invoke('backup:restore', { password: OLD })).toEqual({ success: true });
    expect(await unlock(OLD)).toEqual({ success: true });
    await expectReadable('legacy', image);
    expect(await changePassword(OLD, NEW)).toEqual({ success: true });
    expect(await unlock(NEW)).toEqual({ success: true });
    await expectReadable('legacy', image);
  });

  it('when the vault moves after a password change', async () => {
    const [older, newer] = [png('older'), png('newer')];
    captureAsOldVersion('older', older);
    const id = await capture(newer);
    await changePassword(OLD, NEW);

    h.dialogPath = path.join(h.dir, 'Moved.sourcerer');
    expect(await invoke('settings:move-vault')).toMatchObject({ success: true });
    expect(getPaths().dbPath).toBe(path.join(h.dialogPath, 'db.sqlite'));
    expect(await unlock(NEW)).toEqual({ success: true });
    await expectReadable('older', older);
    await expectReadable(id, newer);
  });
});
