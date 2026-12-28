import { ipcMain, app, dialog, BrowserWindow, shell } from 'electron';
import { promises as fs } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import Database from 'better-sqlite3-multiple-ciphers';
import { getDatabase, closeDatabase, getKeyHex, fillScreenshotKeys, updateActiveKeyHex, setActivePassword, snapshotDatabase } from '../database';
import { getPaths, deriveKey, getVaultBundlePath, writeVaultConfig, clearVaultConfig, detectSyncProvider } from '../utils';
import { autoLock } from '../auto-lock';
import { clearTrace } from '../diagnostics/trace';
import { setRssPollIntervalHours } from '../sync/poller';
import { validateEmail } from '@shared/validation';
import type { ThemeMode, User } from '@shared/types';

const VALID_THEMES = new Set<ThemeMode>(['light', 'dark', 'system']);

const SAFE_USER_SQL = `
  SELECT id, first_name, last_name, email, created_at, idle_timeout_seconds,
         phone_country, outreach_reminders_enabled, outreach_require_interaction,
         staleness_enabled, staleness_threshold_days, alert_notifications_enabled,
         reminder_notifications_enabled, rss_poll_interval_hours, wayback_enabled,
         CASE WHEN archive_access_key IS NOT NULL AND archive_secret_key IS NOT NULL THEN 1 ELSE 0 END AS wayback_keys_configured,
         auto_backup_enabled, auto_backup_dest_path, auto_backup_max_count, theme
  FROM users WHERE id = 1`;

export function getSafeUser(db: Database.Database): User {
  return db.prepare(SAFE_USER_SQL).get() as User;
}

export function registerSettingsHandlers(): void {
  ipcMain.handle(
    'users:update',
    (_, data: { firstName: string; lastName: string; email: string }): User => {
      const db = getDatabase();
      const newEmail = data.email.trim();
      if (!validateEmail(newEmail)) throw new Error('Invalid email address');
      const newName = `${data.firstName.trim()} ${data.lastName.trim()}`;
      const current = db
        .prepare('SELECT email, first_name, last_name FROM users WHERE id = 1')
        .get() as { email: string; first_name: string; last_name: string };
      const oldEmail = current.email;
      const oldName = `${current.first_name} ${current.last_name}`;

      db.transaction(() => {
        db.prepare('UPDATE users SET first_name = ?, last_name = ?, email = ? WHERE id = 1').run(
          data.firstName.trim(),
          data.lastName.trim(),
          newEmail,
        );

        const now = Math.floor(Date.now() / 1000);

        if (newEmail !== oldEmail) {
          db.prepare('UPDATE project_reporters    SET email          = ?        WHERE email          = ?').run(newEmail, oldEmail);
          db.prepare('UPDATE project_memberships  SET reporter_email = ?, updated_at = ? WHERE reporter_email = ?').run(newEmail, now, oldEmail);
          db.prepare('UPDATE membership_reporters SET reporter_email = ?        WHERE reporter_email = ?').run(newEmail, oldEmail);
          db.prepare('UPDATE interaction_log_entries SET reporter_email = ? WHERE reporter_email = ?').run(newEmail, oldEmail);
        }

        if (newName !== oldName) {
          db.prepare('UPDATE project_reporters   SET name          = ?                    WHERE name          = ? AND is_self = 1').run(newName, oldName);
          db.prepare('UPDATE project_memberships SET reporter_name = ?, updated_at = ?   WHERE reporter_name = ? AND reporter_email = ?').run(newName, now, oldName, newEmail);
        }
      })();

      return getSafeUser(db);
    },
  );

  ipcMain.handle('settings:get-idle-timeout', (): number => {
    const row = getDatabase()
      .prepare('SELECT idle_timeout_seconds FROM users WHERE id = 1')
      .get() as { idle_timeout_seconds: number };
    return row.idle_timeout_seconds;
  });

  ipcMain.handle('settings:set-idle-timeout', (_, seconds: number): void => {
    const clamped = seconds === 0 ? 0 : Math.min(Math.max(60, seconds), 86400);
    getDatabase()
      .prepare('UPDATE users SET idle_timeout_seconds = ? WHERE id = 1')
      .run(clamped);
    const ms = clamped === 0 ? Number.MAX_SAFE_INTEGER : clamped * 1000;
    autoLock.setIdleThreshold(ms);
  });

  ipcMain.handle('settings:set-staleness-enabled', (_, enabled: boolean): User => {
    const db = getDatabase();
    db.prepare('UPDATE users SET staleness_enabled = ? WHERE id = 1').run(enabled ? 1 : 0);
    return getSafeUser(db);
  });

  ipcMain.handle('settings:set-staleness-threshold', (_, days: number): User => {
    const db = getDatabase();
    db.prepare('UPDATE users SET staleness_threshold_days = ? WHERE id = 1').run(Math.min(Math.max(1, days), 3650));
    return getSafeUser(db);
  });

  ipcMain.handle('settings:set-outreach-reminders-enabled', (_, enabled: boolean): User => {
    const db = getDatabase();
    db.prepare('UPDATE users SET outreach_reminders_enabled = ? WHERE id = 1').run(enabled ? 1 : 0);
    return getSafeUser(db);
  });

  ipcMain.handle('settings:set-outreach-require-interaction', (_, required: boolean): User => {
    const db = getDatabase();
    db.prepare('UPDATE users SET outreach_require_interaction = ? WHERE id = 1').run(required ? 1 : 0);
    return getSafeUser(db);
  });

  ipcMain.handle('settings:set-rss-poll-interval', (_, hours: number): User => {
    const db = getDatabase();
    const clamped = Math.max(1, Math.floor(hours));
    db.prepare('UPDATE users SET rss_poll_interval_hours = ? WHERE id = 1').run(clamped);
    setRssPollIntervalHours(clamped);
    return getSafeUser(db);
  });

  ipcMain.handle(
    'priority-options:set-interval',
    (_, { id, days }: { id: string; days: number | null }): void => {
      getDatabase()
        .prepare('UPDATE priority_options SET outreach_interval_days = ? WHERE id = ?')
        .run(days ?? null, id);
    },
  );

  ipcMain.handle('settings:set-alert-notifications-enabled', (_, enabled: boolean): User => {
    const db = getDatabase();
    db.prepare('UPDATE users SET alert_notifications_enabled = ? WHERE id = 1').run(enabled ? 1 : 0);
    return getSafeUser(db);
  });

  ipcMain.handle('settings:set-reminder-notifications-enabled', (_, enabled: boolean): User => {
    const db = getDatabase();
    db.prepare('UPDATE users SET reminder_notifications_enabled = ? WHERE id = 1').run(enabled ? 1 : 0);
    return getSafeUser(db);
  });

  ipcMain.handle('settings:set-phone-country', (_, country: string): User => {
    const db = getDatabase();
    db.prepare('UPDATE users SET phone_country = ? WHERE id = 1').run(country);
    return getSafeUser(db);
  });

  ipcMain.handle('settings:set-wayback-enabled', (_, enabled: boolean): User => {
    const db = getDatabase();
    db.prepare('UPDATE users SET wayback_enabled = ? WHERE id = 1').run(enabled ? 1 : 0);
    return getSafeUser(db);
  });

  ipcMain.handle('settings:set-archive-keys', (_, { accessKey, secretKey }: { accessKey: string; secretKey: string }): User => {
    if (typeof accessKey !== 'string' || typeof secretKey !== 'string') {
      throw new Error('Invalid archive key payload');
    }
    const db = getDatabase();
    db.prepare('UPDATE users SET archive_access_key = ?, archive_secret_key = ? WHERE id = 1')
      .run(accessKey.trim() || null, secretKey.trim() || null);
    return getSafeUser(db);
  });

  ipcMain.handle(
    'settings:change-password',
    async (_, { currentPassword, newPassword }: { currentPassword: string; newPassword: string }): Promise<{ success: boolean; error?: string }> => {
      const { saltPath } = getPaths();
      try {
        // Verify the current password by comparing derived key against the active in-memory key
        const salt = await fs.readFile(saltPath);
        const currentKeyHex = await deriveKey(currentPassword, salt);
        if (!crypto.timingSafeEqual(Buffer.from(currentKeyHex, 'hex'), Buffer.from(getKeyHex(), 'hex'))) {
          return { success: false, error: 'Current password is incorrect.' };
        }

        // Derive new key with a fresh salt
        const newSalt = crypto.randomBytes(32);
        const newKeyHex = await deriveKey(newPassword, newSalt);

        // Write the new salt to a temp path first so that if the process crashes
        // between rekey and rename, unlock.ts can detect and recover the pending salt.
        const saltTmpPath = saltPath + '.tmp';
        await fs.writeFile(saltTmpPath, newSalt, { mode: 0o600 });

        // Rekey the active database connection in-place.
        // Any screenshot without a key of its own needs the current one recorded first.
        const db = getDatabase();
        fillScreenshotKeys(db, currentKeyHex);
        db.pragma(`rekey="x'${newKeyHex}'"`);

        // Update the in-memory key and password so password checks and auto-backups keep working
        updateActiveKeyHex(newKeyHex);
        setActivePassword(newPassword);

        // Atomic rename completes the operation; if this fails the .tmp file
        // serves as a recovery signal on the next unlock attempt.
        await fs.rename(saltTmpPath, saltPath);

        return { success: true };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : 'An unexpected error occurred.' };
      }
    },
  );

  ipcMain.handle('settings:get-calendar-url', (): string => {
    const db = getDatabase();
    const { calendar_token } = db.prepare('SELECT calendar_token FROM users WHERE id = 1').get() as { calendar_token: string };
    return `http://localhost:27371/calendar/reminders.ics?token=${calendar_token}`;
  });

  ipcMain.handle('settings:regenerate-calendar-token', (): User => {
    const db = getDatabase();
    const token = uuidv4();
    db.prepare('UPDATE users SET calendar_token = ? WHERE id = 1').run(token);
    return getSafeUser(db);
  });

  ipcMain.handle('settings:get-vault-path', (): string => {
    return getVaultBundlePath() ?? app.getPath('userData');
  });

  ipcMain.handle('settings:reveal-vault', (): void => {
    const bundlePath = getVaultBundlePath();
    if (bundlePath) {
      shell.showItemInFolder(bundlePath);
    } else {
      shell.openPath(app.getPath('userData'));
    }
  });

  ipcMain.handle('settings:move-vault', async (event): Promise<{ success: boolean; error?: string; newPath?: string }> => {
    const result = await dialog.showSaveDialog({
      title: 'Move vault',
      message: 'Choose where to move your Sourcerer vault',
      defaultPath: path.join(app.getPath('documents'), 'Vault'),
      buttonLabel: 'Move vault here',
      filters: [{ name: 'Sourcerer Vault', extensions: ['sourcerer'] }],
    });
    if (result.canceled || !result.filePath) return { success: false };
    const newBundlePath = result.filePath.toLowerCase().endsWith('.sourcerer')
      ? result.filePath
      : result.filePath + '.sourcerer';

    const provider = detectSyncProvider(newBundlePath);
    if (provider) {
      const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const msgOpts = {
        type: 'warning' as const,
        title: 'Cloud sync detected',
        message: `This location is inside ${provider}.`,
        detail: 'Sourcerer can store your vault here, but opening it on more than one device at the same time may corrupt your data.',
        buttons: ['Continue', 'Choose different location'],
        defaultId: 0,
        cancelId: 1,
      };
      const { response } = await (win ? dialog.showMessageBox(win, msgOpts) : dialog.showMessageBox(msgOpts));
      if (response === 1) return { success: false };
    }

    const oldBundlePath = getVaultBundlePath();
    const { dbPath, saltPath, screenshotsPath } = getPaths();

    const newNorm = newBundlePath.replace(/\\/g, '/');
    const oldNorm = (oldBundlePath ?? '').replace(/\\/g, '/');
    if (oldNorm && newNorm === oldNorm) return { success: false, error: 'The vault is already at that location.' };

    const destHasVault = await fs
      .access(path.join(newBundlePath, 'db.sqlite'))
      .then(() => true)
      .catch(() => false);
    if (destHasVault) {
      return { success: false, error: 'That location already contains a vault.' };
    }

    try {
      await fs.mkdir(newBundlePath, { recursive: true });

      // Snapshot via VACUUM INTO rather than copying the live file: a plain
      // copy can catch the DB mid-write (e.g. a hot rollback journal) and
      // capture a torn database. VACUUM INTO goes through the open connection
      // and always produces a consistent, still-encrypted copy.
      snapshotDatabase(path.join(newBundlePath, 'db.sqlite'));
      await fs.cp(saltPath, path.join(newBundlePath, 'salt'), { force: true });

      // Copy screenshots directory if it exists
      const screenshotsDest = path.join(newBundlePath, 'screenshots');
      await fs.cp(screenshotsPath, screenshotsDest, { recursive: true, force: true }).catch(() => {});

      writeVaultConfig(newBundlePath);

      // Lock only after everything succeeded so the user isn't locked out on failure
      autoLock.lock();
      closeDatabase();

      // Clean up old vault location — non-fatal if this fails
      try {
        if (oldBundlePath) {
          if (!newNorm.startsWith(oldNorm + '/')) {
            await fs.rm(oldBundlePath, { recursive: true, force: true });
          }
        } else {
          await fs.unlink(dbPath).catch(() => {});
          await fs.unlink(saltPath).catch(() => {});
          await fs.rm(screenshotsPath, { recursive: true, force: true }).catch(() => {});
        }
      } catch { /* move succeeded; cleanup failure is non-fatal */ }

      return { success: true, newPath: newBundlePath };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Move failed.';
      const friendly = (err as NodeJS.ErrnoException).code === 'EACCES'
        ? "Permission denied — you don't have write access to that location."
        : msg;
      return { success: false, error: friendly };
    }
  });

  ipcMain.handle('settings:panic-wipe', async (): Promise<void> => {
    const { dbPath, saltPath, screenshotsPath } = getPaths();

    closeDatabase();

    // Overwrite sensitive files before unlinking so the data is not trivially
    // recoverable from unallocated sectors.
    async function secureDelete(filePath: string): Promise<void> {
      try {
        const stat = await fs.stat(filePath);
        const fh = await fs.open(filePath, 'r+');
        try {
          await fh.write(crypto.randomBytes(stat.size), 0, stat.size, 0);
          await fh.datasync();
        } finally {
          await fh.close();
        }
      } catch { /* file may not exist */ }
      await fs.unlink(filePath).catch(() => {});
    }

    await secureDelete(dbPath);
    await secureDelete(saltPath);

    // Remove encrypted screenshots
    await fs.rm(screenshotsPath, { recursive: true, force: true }).catch(() => {});

    // Remove the vault bundle directory itself if one was configured
    const bundlePath = getVaultBundlePath();
    if (bundlePath) await fs.rm(bundlePath, { recursive: true, force: true }).catch(() => {});

    clearVaultConfig();
    // The diagnostics trace holds no vault content, but it does record when the
    // app was used, so it goes too.
    clearTrace();
    app.quit();
  });

  ipcMain.handle('settings:get-auto-backup', (): { enabled: boolean; destPath: string | null; maxCount: number } => {
    const row = getDatabase()
      .prepare('SELECT auto_backup_enabled, auto_backup_dest_path, auto_backup_max_count FROM users WHERE id = 1')
      .get() as { auto_backup_enabled: number; auto_backup_dest_path: string | null; auto_backup_max_count: number } | undefined;
    return {
      enabled: (row?.auto_backup_enabled ?? 0) !== 0,
      destPath: row?.auto_backup_dest_path ?? null,
      maxCount: row?.auto_backup_max_count ?? 10,
    };
  });

  ipcMain.handle(
    'settings:set-auto-backup',
    (_, data: { enabled?: boolean; destPath?: string | null; maxCount?: number }): void => {
      const db = getDatabase();
      db.transaction(() => {
        if (data.enabled !== undefined) {
          db.prepare('UPDATE users SET auto_backup_enabled = ? WHERE id = 1').run(data.enabled ? 1 : 0);
        }
        if (data.destPath !== undefined) {
          db.prepare('UPDATE users SET auto_backup_dest_path = ? WHERE id = 1').run(data.destPath ?? null);
        }
        if (data.maxCount !== undefined) {
          db.prepare('UPDATE users SET auto_backup_max_count = ? WHERE id = 1').run(Math.max(1, data.maxCount));
        }
      })();
    },
  );

  ipcMain.handle('settings:choose-backup-folder', async (): Promise<string | null> => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: 'Choose backup folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    return canceled || filePaths.length === 0 ? null : filePaths[0];
  });

  ipcMain.handle('settings:get-theme', (): ThemeMode => {
    const row = getDatabase()
      .prepare('SELECT theme FROM users WHERE id = 1')
      .get() as { theme: ThemeMode } | undefined;
    return row?.theme ?? 'light';
  });

  ipcMain.handle('settings:set-theme', (_, mode: ThemeMode): User => {
    if (!VALID_THEMES.has(mode)) throw new Error(`Invalid theme: ${mode}`);
    const db = getDatabase();
    db.prepare('UPDATE users SET theme = ? WHERE id = 1').run(mode);
    return getSafeUser(db);
  });
}
