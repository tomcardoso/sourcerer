import { ipcMain, BrowserWindow, net } from 'electron';
import { v4 as uuidv4 } from 'uuid';
import fs from 'fs/promises';
import type Database from 'better-sqlite3-multiple-ciphers';
import { getDatabase, isDatabaseOpen } from '../database';
import { normalizeEmail, normalizePhone, sanitizeOtherLabel, validateEmail, validateUrl } from '../sanitize';
import { broadcastRemindersChanged } from './reminders';
import { checkOutreachReminders, clearRefusedOutreachReminders } from '../sync/outreach-checker';
import { safeScreenshotPath } from './screenshots';
import type {
  ContactListItem,
  ContactDetail,
  CreateContactInput,
  UpdateContactInput,
  AddContactDetailInput,
  AddContactDetailResult,
  UpdateContactNotesInput,
  UpdateMembershipInput,
  UpdateSharedNotesInput,
  SharedTagInput,
  ContactEmail,
  ContactPhone,
  ContactLink,
  ContactHandle,
  ContactProject,
  ContactLinkInput,
  ContactHandleInput,
  ProjectContactRow,
  InteractionLogEntry,
  ContactLogEntry,
  ScratchpadDraft,
  StatusOption,
  PriorityOption,
  User,
} from '@shared/types';
import { loadDedupContacts, findDuplicatePairs, mergeContacts as mergeContactsDb, loadDismissedPairs, dismissPair } from '../dedup';
import { writeContactRemoval, writeTombstone } from '../sync/engine';
import type { DuplicatePair } from '@shared/types';

let cachedPairs: DuplicatePair[] = [];
let dedupScanTimer: ReturnType<typeof setTimeout> | null = null;

type Db = ReturnType<typeof getDatabase>;
let _stmtDb: Db | null = null;
const _stmtCache = new Map<string, Database.Statement<unknown[]>>();

function stmt(db: Db, sql: string): Database.Statement<unknown[]> {
  if (_stmtDb !== db) { _stmtCache.clear(); _stmtDb = db; }
  let s = _stmtCache.get(sql);
  if (!s) { s = db.prepare(sql); _stmtCache.set(sql, s); }
  return s;
}

export async function triggerWaybackSave(contactId: string, url: string): Promise<void> {
  console.log(`[wayback] Requesting archive for ${url}`);
  const broadcast = (status: 'pending' | 'failed') => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send('contacts:wayback-status', { contactId, url, status });
    }
  };

  broadcast('pending');
  try {
    // Require Archive.org S3 credentials — SPN2 rejects unauthenticated requests
    const { archive_access_key: accessKey, archive_secret_key: secretKey } = getDatabase()
      .prepare('SELECT archive_access_key, archive_secret_key FROM users WHERE id = 1')
      .get() as { archive_access_key: string | null; archive_secret_key: string | null };
    if (!accessKey || !secretKey) {
      console.warn('[wayback] Skipping: no Archive.org API keys configured in Settings.');
      broadcast('failed');
      return;
    }

    // SPN2 API: POST capture request, returns { job_id }
    const submitRes = await net.fetch('https://web.archive.org/save', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': `LOW ${accessKey}:${secretKey}`,
        'User-Agent': 'Sourcerer/1.0',
      },
      body: `url=${encodeURIComponent(url)}`,
    });
    if (!submitRes.ok) {
      console.warn(`[wayback] Capture request failed with HTTP ${submitRes.status} for ${url}`);
      broadcast('failed');
      return;
    }
    const { job_id } = await submitRes.json() as { job_id?: string };
    if (!job_id) {
      console.warn(`[wayback] No job_id in response for ${url}`);
      broadcast('failed');
      return;
    }
    console.log(`[wayback] Job started: ${job_id}`);

    // Poll /save/status/<job_id> until success, error, or timeout (~2.5 min)
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5000));
      const statusRes = await net.fetch(`https://web.archive.org/save/status/${job_id}`, {
        headers: {
          'Accept': 'application/json',
          'Authorization': `LOW ${accessKey}:${secretKey}`,
          'User-Agent': 'Sourcerer/1.0',
        },
      });
      const rawBody = await statusRes.text();
      if (!statusRes.ok) { console.warn(`[wayback] Poll ${attempt + 1}: HTTP ${statusRes.status}`); continue; }
      let data: { status?: string; timestamp?: string; original_url?: string; message?: string };
      try { data = JSON.parse(rawBody); } catch { console.warn(`[wayback] Poll ${attempt + 1}: non-JSON response`); continue; }
      console.log(`[wayback] Poll ${attempt + 1}: status=${data.status}`);
      if (data.status === 'success' && data.timestamp && data.original_url) {
        const waybackUrl = `https://web.archive.org/web/${data.timestamp}/${data.original_url}`;
        if (isDatabaseOpen()) {
          getDatabase()
            .prepare("UPDATE contact_links SET wayback_url = ? WHERE contact_id = ? AND type = 'website' AND url = ?")
            .run(waybackUrl, contactId, url);
          console.log(`[wayback] Saved snapshot for ${url} → ${waybackUrl}`);
          for (const win of BrowserWindow.getAllWindows()) {
            win.webContents.send('contacts:wayback-updated', contactId);
          }
        }
        return;
      }
      if (data.status === 'error') {
        console.warn(`[wayback] Capture error for ${url}: ${data.message ?? 'unknown'}`);
        broadcast('failed');
        return;
      }
      // status === 'pending' — keep polling
    }
    console.warn(`[wayback] Timed out waiting for archive of ${url}`);
    broadcast('failed');
  } catch (err) {
    console.error(`[wayback] Failed to archive ${url}:`, err);
    broadcast('failed');
  }
}

export function runDedupScan(): void {
  if (dedupScanTimer) clearTimeout(dedupScanTimer);
  dedupScanTimer = setTimeout(() => {
    dedupScanTimer = null;
    try {
      const db = getDatabase();
      const contacts = loadDedupContacts(db);
      const dismissed = loadDismissedPairs(db);
      cachedPairs = findDuplicatePairs(contacts, dismissed);
      const count = cachedPairs.length;
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send('contacts:duplicates-updated', count);
      }
    } catch {
      // DB not open yet — scan will run on next contact change
    }
  }, 500);
}

export function broadcastContactsChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('contacts:changed');
  }
}

const HANDLE_TYPES = new Set<string>(['signal', 'whatsapp', 'telegram', 'other']);
const LINK_TYPES = new Set<string>(['linkedin', 'x', 'instagram', 'facebook', 'website', 'other']);

export function registerContactHandlers(): void {
  ipcMain.handle('contacts:list', (): ContactListItem[] => {
    const db = getDatabase();
    const rows = stmt(db,
        `SELECT c.id, c.name, c.organization, c.title, c.notes, c.created_at,
                EXISTS(SELECT 1 FROM contact_emails WHERE contact_id = c.id) AS has_email,
                EXISTS(SELECT 1 FROM contact_phones WHERE contact_id = c.id) AS has_phone,
                (SELECT GROUP_CONCAT(email, ' ') FROM contact_emails WHERE contact_id = c.id) AS emails_raw,
                (SELECT GROUP_CONCAT(phone, ' ') FROM contact_phones WHERE contact_id = c.id) AS phones_raw,
                (SELECT MIN(ile.created_at)
                 FROM interaction_log_entries ile
                 WHERE ile.contact_id = c.id) AS date_first_contacted,
                (SELECT MAX(ile.created_at)
                 FROM interaction_log_entries ile
                 WHERE ile.contact_id = c.id) AS date_last_contacted,
                (SELECT json_group_array(json_object('id', pid, 'name', pname))
                 FROM (SELECT pm.project_id AS pid, p.name AS pname
                       FROM project_memberships pm JOIN projects p ON p.id = pm.project_id
                       WHERE pm.contact_id = c.id
                       ORDER BY p.name COLLATE NOCASE ASC)) AS projects_raw,
                (SELECT GROUP_CONCAT(tag, '\x1f') FROM (SELECT tag FROM contact_tags WHERE contact_id = c.id ORDER BY created_at)) AS tags_raw
         FROM contacts c
         ORDER BY c.name COLLATE NOCASE ASC`,
      )
      .all() as Array<{
      id: string;
      name: string;
      organization: string | null;
      title: string | null;
      notes: string | null;
      created_at: number;
      has_email: 0 | 1;
      has_phone: 0 | 1;
      emails_raw: string | null;
      phones_raw: string | null;
      date_first_contacted: number | null;
      date_last_contacted: number | null;
      projects_raw: string | null;
      tags_raw: string | null;
    }>;

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      organization: row.organization,
      title: row.title,
      notes: row.notes,
      created_at: row.created_at,
      has_email: row.has_email,
      has_phone: row.has_phone,
      emails_raw: row.emails_raw,
      phones_raw: row.phones_raw,
      date_first_contacted: row.date_first_contacted,
      date_last_contacted: row.date_last_contacted,
      projects: row.projects_raw
        ? (JSON.parse(row.projects_raw) as { id: string; name: string }[])
        : [],
      tags: row.tags_raw ? row.tags_raw.split('\x1f') : [],
    }));
  });

  ipcMain.handle('contacts:get', (_, id: string): ContactDetail => {
    const db = getDatabase();
    const contact = stmt(db, 'SELECT id, name, organization, title, dob, notes, default_membership_id, created_at, updated_at FROM contacts WHERE id = ?')
      .get(id) as {
      id: string;
      name: string;
      organization: string | null;
      title: string | null;
      dob: string | null;
      notes: string | null;
      default_membership_id: string | null;
      created_at: number;
      updated_at: number;
    } | undefined;
    if (!contact) throw new Error(`Contact not found: ${id}`);
    const emails = stmt(db, 'SELECT id, email, label, sort_order FROM contact_emails WHERE contact_id = ? ORDER BY sort_order')
      .all(id) as ContactEmail[];
    const phones = stmt(db, 'SELECT id, phone, label, sort_order FROM contact_phones WHERE contact_id = ? ORDER BY sort_order')
      .all(id) as ContactPhone[];
    const links = stmt(db, 'SELECT id, type, label, url, wayback_url, sort_order FROM contact_links WHERE contact_id = ? ORDER BY sort_order')
      .all(id) as ContactLink[];
    const handles = stmt(db, 'SELECT id, type, handle, sort_order FROM contact_handles WHERE contact_id = ? ORDER BY sort_order')
      .all(id) as ContactHandle[];
    const projects = stmt(db,
      `SELECT p.id, p.name, p.is_shared, pm.id AS membership_id, pm.status, pm.priority,
              pm.theme, pm.first_outreach_at, pm.reporter_name, pm.reporter_email,
              pm.outreach_reminders_enabled, pm.reporter_conflict,
              NULLIF(sn.body, '') AS shared_notes, sn.reporter_name AS shared_notes_by, sn.updated_at AS shared_notes_at,
              (SELECT MIN(ile.created_at) FROM interaction_log_entries ile
               JOIN interaction_projects ip ON ip.interaction_id = ile.id
               WHERE ip.membership_id = pm.id) AS first_log_at,
              (SELECT MAX(ile.created_at) FROM interaction_log_entries ile
               JOIN interaction_projects ip ON ip.interaction_id = ile.id
               WHERE ip.membership_id = pm.id) AS date_last_contacted
       FROM project_memberships pm
       JOIN projects p ON p.id = pm.project_id
       LEFT JOIN membership_shared_notes sn ON sn.membership_id = pm.id
       WHERE pm.contact_id = ?
       ORDER BY p.name ASC`,
    ).all(id) as Omit<ContactProject, 'reporters' | 'shared_tags'>[];

    const membershipIds = projects.map((p) => p.membership_id);
    const allReporters = membershipIds.length
      ? (db
          .prepare(
            `SELECT membership_id, reporter_email AS email, reporter_name AS name
             FROM membership_reporters WHERE membership_id IN (${membershipIds.map(() => '?').join(',')})`,
          )
          .all(...membershipIds) as Array<{ membership_id: string; email: string; name: string }>)
      : [];

    const projectsWithReporters: ContactProject[] = projects.map((p) => ({
      ...p,
      reporters: allReporters.filter((r) => r.membership_id === p.membership_id),
      shared_tags: stmt(db, 'SELECT tag FROM membership_shared_tags WHERE membership_id = ? ORDER BY created_at, tag')
        .all(p.membership_id).map((r) => (r as { tag: string }).tag),
    }));

    const tags = (stmt(db, 'SELECT tag FROM contact_tags WHERE contact_id = ? ORDER BY created_at')
      .all(id) as { tag: string }[]).map((r) => r.tag);

    return { ...contact, emails, phones, links, handles, projects: projectsWithReporters, tags } as ContactDetail;
  });

  ipcMain.handle('contacts:create', (_, data: CreateContactInput): ContactListItem => {
    const db = getDatabase();
    const id = uuidv4();
    const now = Math.floor(Date.now() / 1000);
    const { phone_country, wayback_enabled } = stmt(db, 'SELECT phone_country, wayback_enabled FROM users WHERE id = 1').get() as { phone_country: string; wayback_enabled: number };

    const insert = db.transaction(() => {
      db.prepare(
        'INSERT INTO contacts (id, name, organization, title, dob, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(id, data.name.trim(), data.organization?.trim() || null, data.title?.trim() || null, /^\d{4}-\d{2}-\d{2}$/.test(data.dob?.trim() ?? '') ? data.dob!.trim() : null, data.notes?.trim() || null, now, now);

      const emails = (data.emails ?? [])
        .map((e) => ({ email: normalizeEmail(e.email), label: e.label?.trim() || null }))
        .filter((e) => e.email && validateEmail(e.email));
      emails.forEach((e, i) => {
        db.prepare(
          'INSERT INTO contact_emails (id, contact_id, email, label, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(uuidv4(), id, e.email, e.label, i, now);
      });

      const phones = (data.phones ?? [])
        .filter((p) => p.phone.trim())
        .map((p) => ({ phone: normalizePhone(p.phone, phone_country), label: p.label?.trim() || null }))
        .filter((p): p is { phone: string; label: string | null } => p.phone !== null);
      phones.forEach((p, i) => {
        db.prepare(
          'INSERT INTO contact_phones (id, contact_id, phone, label, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(uuidv4(), id, p.phone, p.label, i, now);
      });

      const links = (data.links ?? []).filter((l) => l.url.trim() && validateUrl(l.url));
      links.forEach((link, i) => {
        db.prepare(
          'INSERT INTO contact_links (id, contact_id, type, label, url, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(uuidv4(), id, link.type, link.label ?? null, link.url.trim(), i, now);
      });

      const handles = (data.handles ?? []).filter((h) => h.handle.trim() && h.type.trim());
      handles.forEach((h, i) => {
        db.prepare(
          'INSERT INTO contact_handles (id, contact_id, type, handle, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(uuidv4(), id, h.type.trim(), h.handle.trim(), i, now);
      });
    });

    insert();
    runDedupScan();

    if (wayback_enabled) {
      const websiteLinks = (data.links ?? []).filter((l) => l.type === 'website' && l.url.trim() && validateUrl(l.url));
      for (const link of websiteLinks) {
        triggerWaybackSave(id, link.url.trim()).catch(() => {});
      }
    }

    const row = db.prepare(
      `SELECT c.id, c.name, c.organization, c.title, c.notes, c.created_at,
              EXISTS(SELECT 1 FROM contact_emails WHERE contact_id = c.id) AS has_email,
              EXISTS(SELECT 1 FROM contact_phones WHERE contact_id = c.id) AS has_phone,
              (SELECT GROUP_CONCAT(email, ' ') FROM contact_emails WHERE contact_id = c.id) AS emails_raw,
              (SELECT GROUP_CONCAT(phone, ' ') FROM contact_phones WHERE contact_id = c.id) AS phones_raw
       FROM contacts c WHERE c.id = ?`,
    ).get(id) as { id: string; name: string; organization: string | null; title: string | null; notes: string | null; created_at: number; has_email: 0|1; has_phone: 0|1; emails_raw: string|null; phones_raw: string|null };
    return { ...row, date_first_contacted: null, date_last_contacted: null, projects: [], tags: [] };
  });

  ipcMain.handle('contacts:delete', async (_, id: string): Promise<void> => {
    const db = getDatabase();
    const now = Math.floor(Date.now() / 1000);
    const screenshotPaths = (
      db.prepare('SELECT file_path FROM contact_screenshots WHERE contact_id = ?').all(id) as { file_path: string }[]
    ).map((r) => r.file_path);
    // Removal + delete are one transaction so shared-project sync always sees the
    // contact leave its shared projects. contact_screenshots rows cascade with the contact.
    db.transaction(() => {
      writeContactRemoval(db, id, now);
      db.prepare('DELETE FROM contacts WHERE id = ?').run(id);
    })();
    for (const filePath of screenshotPaths) {
      await fs.unlink(safeScreenshotPath(filePath)).catch((err) => {
        if (err.code !== 'ENOENT') console.error('Failed to delete screenshot file for contact', id, err);
      });
    }
    runDedupScan();
    broadcastContactsChanged();
  });

  ipcMain.handle(
    'memberships:add',
    (_, { contactId, projectId }: { contactId: string; projectId: string }): void => {
      const db = getDatabase();
      const user = db.prepare('SELECT * FROM users WHERE id = 1').get() as User;
      const defaultStatus = db
        .prepare('SELECT label FROM status_options ORDER BY sort_order LIMIT 1')
        .get() as { label: string } | undefined;
      const membershipId = uuidv4();
      const now = Math.floor(Date.now() / 1000);
      db.transaction(() => {
        const result = db.prepare(
          `INSERT OR IGNORE INTO project_memberships
           (id, contact_id, project_id, reporter_email, reporter_name, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(membershipId, contactId, projectId, user.email, `${user.first_name} ${user.last_name}`, defaultStatus?.label ?? null, now, now);
        if (result.changes > 0) {
          db.prepare('UPDATE contacts SET default_membership_id = ? WHERE id = ? AND default_membership_id IS NULL').run(membershipId, contactId);
        }
      })();
      broadcastContactsChanged();
    },
  );

  ipcMain.handle(
    'memberships:remove',
    (_, { contactId, projectId }: { contactId: string; projectId: string }): void => {
      const db = getDatabase();
      // Read + conditional clear + delete are in a single transaction to close
      // the TOCTOU window where another write could change default_membership_id
      // between the read and the conditional update (fixes #189).
      const now = Math.floor(Date.now() / 1000);
      db.transaction(() => {
        const membership = db
          .prepare('SELECT id FROM project_memberships WHERE contact_id = ? AND project_id = ?')
          .get(contactId, projectId) as { id: string } | undefined;
        if (membership) {
          writeTombstone(db, 'project_memberships', membership.id, now);
          db.prepare("DELETE FROM sync_pushed WHERE table_name = 'project_memberships' AND row_id = ?").run(membership.id);
        }
        db.prepare('DELETE FROM project_memberships WHERE contact_id = ? AND project_id = ?').run(contactId, projectId);
        if (membership) {
          db.prepare(
            'UPDATE contacts SET default_membership_id = NULL WHERE id = ? AND default_membership_id = ?',
          ).run(contactId, membership.id);
        }
      })();
      broadcastContactsChanged();
    },
  );

  ipcMain.handle(
    'contacts:set-default-project',
    (_, { contactId, membershipId }: { contactId: string; membershipId: string | null }): void => {
      const db = getDatabase();
      if (membershipId !== null) {
        const valid = db
          .prepare('SELECT 1 FROM project_memberships WHERE id = ? AND contact_id = ?')
          .get(membershipId, contactId);
        if (!valid) return;
      }
      db.prepare('UPDATE contacts SET default_membership_id = ? WHERE id = ?').run(membershipId, contactId);
      broadcastContactsChanged();
    },
  );

  ipcMain.handle('contacts:list-for-project', (_, projectId: string): ProjectContactRow[] => {
    const db = getDatabase();
    const rows = stmt(db,
      `SELECT c.id, c.name, c.organization, c.notes,
              (SELECT NULLIF(body, '') FROM membership_shared_notes WHERE membership_id = pm.id) AS shared_notes,
              pm.id AS membership_id, pm.created_at AS membership_created_at,
              pm.reporter_name, pm.reporter_email,
              pm.theme, pm.priority, pm.status,
              EXISTS(SELECT 1 FROM contact_emails WHERE contact_id = c.id) AS has_email,
              EXISTS(SELECT 1 FROM contact_phones WHERE contact_id = c.id) AS has_phone,
              (SELECT GROUP_CONCAT(email, ' ') FROM contact_emails WHERE contact_id = c.id) AS emails_raw,
              (SELECT GROUP_CONCAT(phone, ' ') FROM contact_phones WHERE contact_id = c.id) AS phones_raw,
              (SELECT MIN(ile.created_at) FROM interaction_log_entries ile JOIN interaction_projects ip ON ip.interaction_id = ile.id WHERE ip.membership_id = pm.id) AS date_first_contacted,
              (SELECT MAX(ile.created_at) FROM interaction_log_entries ile JOIN interaction_projects ip ON ip.interaction_id = ile.id WHERE ip.membership_id = pm.id) AS date_last_contacted,
              (SELECT GROUP_CONCAT(tag, '\x1f') FROM (SELECT tag FROM contact_tags WHERE contact_id = c.id ORDER BY created_at)) AS tags_raw,
              (SELECT GROUP_CONCAT(tag, '\x1f') FROM (SELECT tag FROM membership_shared_tags WHERE membership_id = pm.id ORDER BY created_at, tag)) AS shared_tags_raw
       FROM project_memberships pm
       JOIN contacts c ON c.id = pm.contact_id
       WHERE pm.project_id = ?
       ORDER BY c.name COLLATE NOCASE ASC`,
    ).all(projectId) as Array<Omit<ProjectContactRow, 'tags'> & { tags_raw: string | null; shared_tags_raw: string | null }>;
    const split = (raw: string | null) => (raw ? raw.split('\x1f') : []);
    // The project's table lists and filters by both kinds together: shared tags, then your own.
    return rows.map((r) => ({ ...r, tags: [...new Set([...split(r.shared_tags_raw), ...split(r.tags_raw)])] }));
  });

  ipcMain.handle('contacts:update', (_, data: UpdateContactInput): void => {
    const db = getDatabase();
    const now = Math.floor(Date.now() / 1000);
    const { phone_country, wayback_enabled } = stmt(db, 'SELECT phone_country, wayback_enabled FROM users WHERE id = 1').get() as { phone_country: string; wayback_enabled: number };

    // All pre-read snapshots (created_at timestamps, wayback URLs) and writes are
    // inside a single transaction to eliminate the TOCTOU window between the reads
    // and the subsequent DELETE + re-INSERT (fixes #218).
    let existingWaybacks = new Map<string, string | null>();
    const run = db.transaction(() => {
      // Preserve existing website Wayback URLs before re-insert
      const existingWebsites = stmt(db, "SELECT url, wayback_url FROM contact_links WHERE contact_id = ? AND type = 'website'")
        .all(data.id) as { url: string; wayback_url: string | null }[];
      existingWaybacks = new Map(existingWebsites.map((r) => [r.url, r.wayback_url]));

      // Snapshot created_at values and row IDs keyed by normalised value so they survive the re-insert.
      // Row IDs are used to write tombstones for sub-table rows that get deleted on sync.
      const existingEmailRows = stmt(db, 'SELECT id, email, created_at FROM contact_emails WHERE contact_id = ?').all(data.id) as { id: string; email: string; created_at: number }[];
      const existingEmailCreatedAt = new Map(existingEmailRows.map((r) => [r.email, r.created_at]));
      const existingEmailIdMap = new Map(existingEmailRows.map((r) => [r.email, r.id]));

      const existingPhoneRows = stmt(db, 'SELECT id, phone, created_at FROM contact_phones WHERE contact_id = ?').all(data.id) as { id: string; phone: string; created_at: number }[];
      const existingPhoneCreatedAt = new Map(existingPhoneRows.map((r) => [r.phone, r.created_at]));
      const existingPhoneIdMap = new Map(existingPhoneRows.map((r) => [r.phone, r.id]));

      const existingLinkRows = stmt(db, 'SELECT id, url, created_at FROM contact_links WHERE contact_id = ?').all(data.id) as { id: string; url: string; created_at: number }[];
      const existingLinkCreatedAt = new Map(existingLinkRows.map((r) => [r.url.trim(), r.created_at]));
      const existingLinkIdMap = new Map(existingLinkRows.map((r) => [r.url.trim(), r.id]));

      const existingHandleRows = stmt(db, 'SELECT id, type, handle, created_at FROM contact_handles WHERE contact_id = ?')
        .all(data.id) as { id: string; type: string; handle: string; created_at: number }[];
      const existingHandleCreatedAt = new Map(existingHandleRows.map((r) => [`${r.type}:${r.handle}`, r.created_at]));
      const existingHandleIdMap = new Map(existingHandleRows.map((r) => [`${r.type}:${r.handle}`, r.id]));

      const tombstone = stmt(db, 'INSERT INTO sync_tombstones (table_name, row_id, deleted_at) VALUES (?, ?, ?) ON CONFLICT(table_name, row_id) DO UPDATE SET deleted_at = MAX(deleted_at, excluded.deleted_at)');

      stmt(db,
        'UPDATE contacts SET name = ?, organization = ?, title = ?, dob = ?, notes = ?, updated_at = ? WHERE id = ?',
      ).run(data.name.trim(), data.organization?.trim() || null, data.title?.trim() || null, /^\d{4}-\d{2}-\d{2}$/.test(data.dob?.trim() ?? '') ? data.dob!.trim() : null, data.notes?.trim() || null, now, data.id);

      stmt(db, 'DELETE FROM contact_emails WHERE contact_id = ?').run(data.id);
      const emails = (data.emails ?? [])
        .map((e) => ({ email: normalizeEmail(e.email), label: e.label?.trim() || null }))
        .filter((e) => e.email && validateEmail(e.email));
      emails.forEach((e, i) => {
        stmt(db,
          'INSERT INTO contact_emails (id, contact_id, email, label, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(uuidv4(), data.id, e.email, e.label, i, existingEmailCreatedAt.get(e.email) ?? now);
      });
      const keptEmails = new Set(emails.map((e) => e.email));
      for (const [email, id] of existingEmailIdMap) {
        if (!keptEmails.has(email)) tombstone.run('contact_emails', id, now);
      }

      stmt(db, 'DELETE FROM contact_phones WHERE contact_id = ?').run(data.id);
      const phones = (data.phones ?? [])
        .filter((p) => p.phone.trim())
        .map((p) => ({ phone: normalizePhone(p.phone, phone_country), label: p.label?.trim() || null }))
        .filter((p): p is { phone: string; label: string | null } => p.phone !== null);
      phones.forEach((p, i) => {
        stmt(db,
          'INSERT INTO contact_phones (id, contact_id, phone, label, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(uuidv4(), data.id, p.phone, p.label, i, existingPhoneCreatedAt.get(p.phone) ?? now);
      });
      const keptPhones = new Set(phones.map((p) => p.phone));
      for (const [phone, id] of existingPhoneIdMap) {
        if (!keptPhones.has(phone)) tombstone.run('contact_phones', id, now);
      }

      stmt(db, 'DELETE FROM contact_links WHERE contact_id = ?').run(data.id);
      const links = (data.links ?? []).filter((l: ContactLinkInput) => l.url.trim() && validateUrl(l.url));
      links.forEach((link: ContactLinkInput, i: number) => {
        stmt(db,
          'INSERT INTO contact_links (id, contact_id, type, label, url, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(uuidv4(), data.id, link.type, link.label ?? null, link.url.trim(), i, existingLinkCreatedAt.get(link.url.trim()) ?? now);
      });
      const keptLinks = new Set(links.map((l: ContactLinkInput) => l.url.trim()));
      for (const [url, id] of existingLinkIdMap) {
        if (!keptLinks.has(url)) tombstone.run('contact_links', id, now);
      }

      stmt(db, 'DELETE FROM contact_handles WHERE contact_id = ?').run(data.id);
      const handles = (data.handles ?? []).filter((h: ContactHandleInput) => h.handle.trim() && h.type.trim());
      handles.forEach((h: ContactHandleInput, i: number) => {
        stmt(db,
          'INSERT INTO contact_handles (id, contact_id, type, handle, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(uuidv4(), data.id, h.type.trim(), h.handle.trim(), i, existingHandleCreatedAt.get(`${h.type.trim()}:${h.handle.trim()}`) ?? now);
      });
      const keptHandles = new Set(handles.map((h: ContactHandleInput) => `${h.type.trim()}:${h.handle.trim()}`));
      for (const [key, id] of existingHandleIdMap) {
        if (!keptHandles.has(key)) tombstone.run('contact_handles', id, now);
      }

      // Restore wayback_urls for previously saved website links
      for (const [url, waybackUrl] of existingWaybacks) {
        if (waybackUrl) {
          stmt(db,
            "UPDATE contact_links SET wayback_url = ? WHERE contact_id = ? AND type = 'website' AND url = ?"
          ).run(waybackUrl, data.id, url);
        }
      }
    });
    run();
    runDedupScan();

    if (wayback_enabled) {
      const newWebsiteUrls = (data.links ?? [])
        .filter((l) => l.type === 'website' && l.url.trim() && validateUrl(l.url) && !existingWaybacks.has(l.url.trim()))
        .map((l) => l.url.trim());
      for (const url of newWebsiteUrls) {
        triggerWaybackSave(data.id, url).catch(() => {});
      }
    }
    broadcastContactsChanged();
  });

  // Saves only the notes, for the contact panel's in-place notes editor. contacts:update rewrites
  // every email, phone, link and handle from what it's sent, so it can't be used for one field.
  ipcMain.handle('contacts:update-notes', (_, { contactId, notes }: UpdateContactNotesInput): void => {
    if (typeof notes !== 'string') throw new Error('notes must be a string');
    // updated_at is left alone: it decides whose version of the shared details wins
    // when projects sync, and notes are private.
    const { changes } = stmt(getDatabase(), 'UPDATE contacts SET notes = ? WHERE id = ?')
      .run(notes.trim() || null, contactId);
    if (changes === 0) throw new Error('Contact not found');
    broadcastContactsChanged();
  });

  // Adds one email, phone number, messaging handle or link to a contact, from the contact panel's
  // "Add detail" row. Values are cleaned up and checked as contacts:update does, and one the
  // contact already has is refused rather than silently dropped.
  ipcMain.handle('contacts:add-detail', (_, data: AddContactDetailInput): AddContactDetailResult => {
    const db = getDatabase();
    if (!stmt(db, 'SELECT 1 FROM contacts WHERE id = ?').get(data.contactId)) return { ok: false, reason: 'not_found' };
    const { phone_country, wayback_enabled } = stmt(db, 'SELECT phone_country, wayback_enabled FROM users WHERE id = 1').get() as { phone_country: string; wayback_enabled: number };
    const now = Math.floor(Date.now() / 1000);
    const raw = typeof data.value === 'string' ? data.value.trim() : '';
    const rawLabel = 'label' in data ? data.label : undefined;
    const label = (typeof rawLabel === 'string' ? rawLabel.trim() : '') || null;
    const nextSort = (table: string): number =>
      ((stmt(db, `SELECT MAX(sort_order) AS m FROM ${table} WHERE contact_id = ?`).get(data.contactId) as { m: number | null }).m ?? -1) + 1;

    let insert: () => void;
    let archiveUrl: string | null = null;
    if (data.kind === 'email') {
      if (!validateEmail(raw)) return { ok: false, reason: 'invalid' };
      const email = normalizeEmail(raw);
      if (stmt(db, 'SELECT 1 FROM contact_emails WHERE contact_id = ? AND email = ?').get(data.contactId, email)) return { ok: false, reason: 'duplicate' };
      insert = () => stmt(db, 'INSERT INTO contact_emails (id, contact_id, email, label, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uuidv4(), data.contactId, email, label, nextSort('contact_emails'), now);
    } else if (data.kind === 'phone') {
      const phone = normalizePhone(raw, phone_country);
      if (!phone) return { ok: false, reason: 'invalid' };
      if (stmt(db, 'SELECT 1 FROM contact_phones WHERE contact_id = ? AND phone = ?').get(data.contactId, phone)) return { ok: false, reason: 'duplicate' };
      insert = () => stmt(db, 'INSERT INTO contact_phones (id, contact_id, phone, label, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uuidv4(), data.contactId, phone, label, nextSort('contact_phones'), now);
    } else if (data.kind === 'handle') {
      if (!raw || !HANDLE_TYPES.has(data.handleType)) return { ok: false, reason: 'invalid' };
      if (stmt(db, 'SELECT 1 FROM contact_handles WHERE contact_id = ? AND type = ? AND handle = ?').get(data.contactId, data.handleType, raw)) return { ok: false, reason: 'duplicate' };
      insert = () => stmt(db, 'INSERT INTO contact_handles (id, contact_id, type, handle, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uuidv4(), data.contactId, data.handleType, raw, nextSort('contact_handles'), now);
    } else if (data.kind === 'link') {
      if (!LINK_TYPES.has(data.linkType) || !validateUrl(raw)) return { ok: false, reason: 'invalid' };
      // One URL per contact whatever its type, as the table's unique index has it.
      if (stmt(db, 'SELECT 1 FROM contact_links WHERE contact_id = ? AND url = ?').get(data.contactId, raw)) return { ok: false, reason: 'duplicate' };
      insert = () => stmt(db, 'INSERT INTO contact_links (id, contact_id, type, label, url, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(uuidv4(), data.contactId, data.linkType, data.linkType === 'other' ? (sanitizeOtherLabel(rawLabel ?? '') || null) : null, raw, nextSort('contact_links'), now);
      if (data.linkType === 'website') archiveUrl = raw;
    } else {
      return { ok: false, reason: 'invalid' };
    }

    db.transaction(() => {
      insert();
      stmt(db, 'UPDATE contacts SET updated_at = ? WHERE id = ?').run(now, data.contactId);
    })();

    if (data.kind === 'email' || data.kind === 'phone') runDedupScan();
    if (archiveUrl && wayback_enabled) triggerWaybackSave(data.contactId, archiveUrl).catch(() => {});
    broadcastContactsChanged();
    return { ok: true };
  });

  ipcMain.handle('memberships:update', (_, data: UpdateMembershipInput): void => {
    const now = Math.floor(Date.now() / 1000);
    const db = getDatabase();
    const current = db
      .prepare('SELECT reporter_email, outreach_reminders_enabled FROM project_memberships WHERE id = ?')
      .get(data.membershipId) as { reporter_email: string; outreach_reminders_enabled: 0 | 1 } | undefined;

    const newEnabled = data.outreachRemindersEnabled !== undefined
      ? data.outreachRemindersEnabled
      : (current?.outreach_reminders_enabled ?? 1);

    const reporterChanging = data.reporterEmail !== undefined
      && data.reporterEmail !== current?.reporter_email
      && validateEmail(data.reporterEmail);

    db.transaction(() => {
      db.prepare(
        `UPDATE project_memberships
         SET status = ?, priority = ?, theme = ?,
             outreach_reminders_enabled = ?,
             reporter_email = COALESCE(?, reporter_email),
             reporter_name  = COALESCE(?, reporter_name),
             reporter_assigned_at = CASE WHEN ? THEN ? ELSE reporter_assigned_at END,
             reporter_conflict = CASE WHEN ? OR ? THEN 0 ELSE reporter_conflict END,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        data.status ?? null,
        data.priority ?? null,
        data.theme ?? null,
        newEnabled,
        (data.reporterEmail && validateEmail(data.reporterEmail)) ? data.reporterEmail : null,
        data.reporterName ?? null,
        reporterChanging ? 1 : 0, now,
        reporterChanging ? 1 : 0, data.clearConflict ? 1 : 0,
        now,
        data.membershipId,
      );

      if (newEnabled === 0) {
        db.prepare(
          `DELETE FROM reminders WHERE membership_id = ? AND is_auto_outreach = 1`,
        ).run(data.membershipId);
      }
    })();

    const clearedRefused = clearRefusedOutreachReminders();
    if (newEnabled === 0 || clearedRefused) broadcastRemindersChanged();
    broadcastContactsChanged();
  });

  ipcMain.handle(
    'memberships:bulk-update',
    (_, { membershipIds, status, priority }: { membershipIds: string[]; status?: string | null; priority?: string | null }): void => {
      if (!membershipIds.length) return;
      if (membershipIds.length > 5000) throw new Error('Too many membership IDs');
      const db = getDatabase();
      const now = Math.floor(Date.now() / 1000);
      db.transaction(() => {
        if (status !== undefined) {
          const stmt = db.prepare('UPDATE project_memberships SET status = ?, updated_at = ? WHERE id = ?');
          for (const id of membershipIds) stmt.run(status ?? null, now, id);
        }
        if (priority !== undefined) {
          const stmt = db.prepare('UPDATE project_memberships SET priority = ?, updated_at = ? WHERE id = ?');
          for (const id of membershipIds) stmt.run(priority ?? null, now, id);
        }
      })();
      if (clearRefusedOutreachReminders()) broadcastRemindersChanged();
      broadcastContactsChanged();
    },
  );

  ipcMain.handle(
    'memberships:set-reporters',
    (_, { membershipId, reporters }: { membershipId: string; reporters: Array<{ email: string; name: string }> }): void => {
      if (reporters.length > 500) throw new Error('Too many reporters');
      const db = getDatabase();
      const deleteReporters = db.prepare('DELETE FROM membership_reporters WHERE membership_id = ?');
      const insertReporter = db.prepare(
        'INSERT OR IGNORE INTO membership_reporters (id, membership_id, reporter_email, reporter_name) VALUES (?, ?, ?, ?)',
      );
      db.transaction(() => {
        deleteReporters.run(membershipId);
        for (const r of reporters) {
          if (!validateEmail(r.email)) continue;
          insertReporter.run(uuidv4(), membershipId, r.email, r.name);
        }
      })();
    },
  );

  ipcMain.handle('interaction-log:list', (_, membershipId: string): InteractionLogEntry[] => {
    return getDatabase()
      .prepare(
        `SELECT ile.id, ile.contact_id, ile.reporter_email, ile.reporter_name, ile.body, ile.created_at
         FROM interaction_log_entries ile
         JOIN interaction_projects ip ON ip.interaction_id = ile.id
         WHERE ip.membership_id = ?
         ORDER BY ile.created_at ASC`,
      )
      .all(membershipId) as InteractionLogEntry[];
  });

  ipcMain.handle(
    'interaction-log:add',
    (_, { membershipId, body, createdAt, extraMembershipIds }: { membershipId: string; body: string; createdAt?: number; extraMembershipIds?: string[] }): InteractionLogEntry => {
      if (!body.trim()) throw new Error('body is required');
      const db = getDatabase();
      const user = db.prepare('SELECT * FROM users WHERE id = 1').get() as User;
      const membership = db
        .prepare('SELECT contact_id FROM project_memberships WHERE id = ?')
        .get(membershipId) as { contact_id: string } | undefined;
      if (!membership) throw new Error('Membership not found');
      const id = uuidv4();
      const ts = createdAt ?? Math.floor(Date.now() / 1000);
      const maxTs = Math.floor(Date.now() / 1000) + 3600;
      if (!Number.isFinite(ts) || ts <= 0 || ts > maxTs) throw new Error('invalid created_at');
      const reporterName = `${user.first_name} ${user.last_name}`;
      const validMid = db.prepare('SELECT 1 FROM project_memberships WHERE id = ? AND contact_id = ?');
      const insertProject = db.prepare('INSERT OR IGNORE INTO interaction_projects (interaction_id, membership_id) VALUES (?, ?)');
      const clearReminder = db.prepare('DELETE FROM reminders WHERE membership_id = ? AND is_auto_outreach = 1');
      const allMids = [membershipId];
      // Log insert and reminder clear are in a single transaction so a crash
      // between the two steps cannot leave an orphaned log entry with stale
      // reminders still in place (fixes #186).
      db.transaction(() => {
        db.prepare(
          'INSERT INTO interaction_log_entries (id, contact_id, reporter_email, reporter_name, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(id, membership.contact_id, user.email, reporterName, body.trim(), ts, ts);
        insertProject.run(id, membershipId);
        for (const mid of extraMembershipIds ?? []) {
          if (mid !== membershipId && validMid.get(mid, membership.contact_id)) {
            insertProject.run(id, mid);
            allMids.push(mid);
          }
        }
        // Clear reminders only for validated memberships to avoid clearing
        // reminders on unrelated memberships passed via IPC input.
        for (const mid of allMids) clearReminder.run(mid);
      })();
      broadcastRemindersChanged();
      broadcastContactsChanged();
      return {
        id,
        contact_id: membership.contact_id,
        reporter_email: user.email,
        reporter_name: reporterName,
        body: body.trim(),
        created_at: ts,
      };
    },
  );

  ipcMain.handle('interaction-log:list-for-contact', (_, contactId: string): ContactLogEntry[] => {
    return getDatabase()
      .prepare(
        `SELECT ile.id, ile.contact_id, ile.reporter_email, ile.reporter_name, ile.body, ile.created_at,
                (SELECT p.name FROM interaction_projects ip
                 JOIN project_memberships pm ON pm.id = ip.membership_id
                 JOIN projects p ON p.id = pm.project_id
                 WHERE ip.interaction_id = ile.id ORDER BY p.name LIMIT 1) AS project_name
         FROM interaction_log_entries ile
         WHERE ile.contact_id = ?
         ORDER BY ile.created_at ASC`,
      )
      .all(contactId) as ContactLogEntry[];
  });

  ipcMain.handle(
    'interaction-log:add-global',
    (_, { contactId, body, createdAt, membershipIds }: { contactId: string; body: string; createdAt?: number; membershipIds?: string[] }): ContactLogEntry => {
      if (!body.trim()) throw new Error('body is required');
      const db = getDatabase();
      const user = db.prepare('SELECT * FROM users WHERE id = 1').get() as User;
      const id = uuidv4();
      const ts = createdAt ?? Math.floor(Date.now() / 1000);
      const maxTs = Math.floor(Date.now() / 1000) + 3600;
      if (!Number.isFinite(ts) || ts <= 0 || ts > maxTs) throw new Error('invalid created_at');
      const reporterName = `${user.first_name} ${user.last_name}`;
      const insertEntry = db.prepare(
        'INSERT INTO interaction_log_entries (id, contact_id, reporter_email, reporter_name, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      const insertProject = db.prepare(
        'INSERT OR IGNORE INTO interaction_projects (interaction_id, membership_id) VALUES (?, ?)',
      );
      const validMidGlobal = db.prepare('SELECT 1 FROM project_memberships WHERE id = ? AND contact_id = ?');
      const clearReminder = db.prepare('DELETE FROM reminders WHERE membership_id = ? AND is_auto_outreach = 1');
      db.transaction(() => {
        insertEntry.run(id, contactId, user.email, reporterName, body.trim(), ts, ts);
        const validatedMids: string[] = [];
        for (const mid of membershipIds ?? []) {
          if (validMidGlobal.get(mid, contactId)) {
            insertProject.run(id, mid);
            validatedMids.push(mid);
          }
        }
        // Clear reminders only for validated memberships to avoid clearing
        // reminders on unrelated memberships passed via IPC input.
        for (const mid of validatedMids) clearReminder.run(mid);
      })();
      const firstProject = (membershipIds ?? []).length > 0
        ? (db.prepare('SELECT p.name FROM project_memberships pm JOIN projects p ON p.id = pm.project_id WHERE pm.id = ? AND pm.contact_id = ?').get(membershipIds![0], contactId) as { name: string } | undefined)?.name ?? null
        : null;
      broadcastRemindersChanged();
      broadcastContactsChanged();
      return {
        id,
        contact_id: contactId,
        reporter_email: user.email,
        reporter_name: reporterName,
        body: body.trim(),
        created_at: ts,
        project_name: firstProject,
      };
    },
  );

  ipcMain.handle(
    'interaction-log:update',
    (_, { id, body, createdAt }: { id: string; body: string; createdAt?: number }): InteractionLogEntry => {
      if (!body.trim()) throw new Error('body is required');
      const db = getDatabase();
      const existing = db.prepare('SELECT * FROM interaction_log_entries WHERE id = ?').get(id) as
        | { id: string; contact_id: string; reporter_email: string; reporter_name: string; body: string; created_at: number }
        | undefined;
      if (!existing) throw new Error('Interaction not found');
      const ts = createdAt ?? existing.created_at;
      const maxTs = Math.floor(Date.now() / 1000) + 3600;
      if (!Number.isFinite(ts) || ts <= 0 || ts > maxTs) throw new Error('invalid created_at');
      const now = Math.floor(Date.now() / 1000);
      db.prepare('UPDATE interaction_log_entries SET body = ?, created_at = ?, updated_at = ? WHERE id = ?')
        .run(body.trim(), ts, now, id);
      checkOutreachReminders();
      broadcastRemindersChanged();
      broadcastContactsChanged();
      return {
        id,
        contact_id: existing.contact_id,
        reporter_email: existing.reporter_email,
        reporter_name: existing.reporter_name,
        body: body.trim(),
        created_at: ts,
      };
    },
  );

  ipcMain.handle('interaction-log:delete', (_, interactionId: string): void => {
    const db = getDatabase();
    // Collect affected memberships and delete in one transaction to close the
    // TOCTOU window between the SELECT and DELETE.
    const now = Math.floor(Date.now() / 1000);
    const membershipIds = db.transaction(() => {
      const ids = (
        db.prepare('SELECT membership_id FROM interaction_projects WHERE interaction_id = ?').all(interactionId) as Array<{ membership_id: string }>
      ).map((r) => r.membership_id);
      writeTombstone(db, 'interaction_log_entries', interactionId, now);
      db.prepare("DELETE FROM sync_pushed WHERE table_name = 'interaction_log_entries' AND row_id = ?").run(interactionId);
      db.prepare('DELETE FROM interaction_log_entries WHERE id = ?').run(interactionId);
      return ids;
    })();
    // Re-run outreach checker so reminders are recreated if this was the last log.
    checkOutreachReminders();
    broadcastContactsChanged();
    if (membershipIds.length > 0) broadcastRemindersChanged();
  });

  ipcMain.handle('contacts:add-tag', (_, { contactId, tag }: { contactId: string; tag: string }): void => {
    const normalized = tag.trim().toLowerCase();
    if (!normalized || normalized.length > 50) return;
    // Tags are private, so adding one doesn't count as a change to the contact's shared details.
    getDatabase()
      .prepare('INSERT OR IGNORE INTO contact_tags (id, contact_id, tag, created_at) VALUES (?, ?, ?, ?)')
      .run(uuidv4(), contactId, normalized, Math.floor(Date.now() / 1000));
    broadcastContactsChanged();
  });

  ipcMain.handle('contacts:remove-tag', (_, { contactId, tag }: { contactId: string; tag: string }): void => {
    const normalized = tag.trim().toLowerCase();
    getDatabase().prepare('DELETE FROM contact_tags WHERE contact_id = ? AND tag = ?').run(contactId, normalized);
    broadcastContactsChanged();
  });

  // Notes and tags that the reporters on a shared project see. Kept per project membership.
  ipcMain.handle('memberships:update-shared-notes', (_, { membershipId, notes }: UpdateSharedNotesInput): void => {
    if (typeof notes !== 'string') throw new Error('notes must be a string');
    const db = getDatabase();
    const user = db.prepare('SELECT first_name, last_name FROM users WHERE id = 1').get() as Pick<User, 'first_name' | 'last_name'>;
    // Emptied notes are kept as a blank row, so that clearing them reaches everyone. updated_at always
    // moves past what's there, even if that came from a computer whose clock is ahead.
    db.prepare(
      `INSERT INTO membership_shared_notes (membership_id, body, reporter_name, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(membership_id) DO UPDATE SET body = excluded.body, reporter_name = excluded.reporter_name,
         updated_at = MAX(excluded.updated_at, updated_at + 1)`,
    ).run(membershipId, notes.trim(), `${user.first_name} ${user.last_name}`.trim(), Math.floor(Date.now() / 1000));
    broadcastContactsChanged();
  });

  ipcMain.handle('memberships:add-shared-tag', (_, { membershipId, tag }: SharedTagInput): void => {
    const normalized = tag.trim().toLowerCase();
    if (!normalized || normalized.length > 50) return;
    getDatabase()
      .prepare('INSERT OR IGNORE INTO membership_shared_tags (id, membership_id, tag, created_at) VALUES (?, ?, ?, ?)')
      .run(uuidv4(), membershipId, normalized, Math.floor(Date.now() / 1000));
    broadcastContactsChanged();
  });

  ipcMain.handle('memberships:remove-shared-tag', (_, { membershipId, tag }: SharedTagInput): void => {
    const db = getDatabase();
    db.transaction(() => {
      const row = db.prepare('SELECT id, created_at FROM membership_shared_tags WHERE membership_id = ? AND tag = ?')
        .get(membershipId, tag.trim().toLowerCase()) as { id: string; created_at: number } | undefined;
      if (!row) return;
      db.prepare('DELETE FROM membership_shared_tags WHERE id = ?').run(row.id);
      writeTombstone(db, 'membership_shared_tags', row.id, Math.max(Math.floor(Date.now() / 1000), row.created_at));
    })();
    broadcastContactsChanged();
  });

  // Suggestions for either kind of tag.
  ipcMain.handle('contacts:list-all-tags', (): string[] => {
    return (getDatabase().prepare('SELECT tag FROM contact_tags UNION SELECT tag FROM membership_shared_tags ORDER BY tag').all() as { tag: string }[]).map((r) => r.tag);
  });

  ipcMain.handle('contacts:count', (): number => {
    const row = getDatabase().prepare('SELECT COUNT(*) as n FROM contacts').get() as { n: number };
    return row.n;
  });

  ipcMain.handle('contacts:interaction-count', (_, contactId: string): number => {
    const row = getDatabase().prepare(
      'SELECT COUNT(*) as n FROM interaction_log_entries WHERE contact_id = ?',
    ).get(contactId) as { n: number };
    return row.n;
  });

  ipcMain.handle('contacts:validate-phone', (_, raw: string): boolean => {
    const { phone_country } = getDatabase().prepare('SELECT phone_country FROM users WHERE id = 1').get() as { phone_country: string };
    return normalizePhone(raw.trim(), phone_country) !== null;
  });

  ipcMain.handle(
    'scratchpad:list',
    (_, { contactId, projectId }: { contactId: string; projectId: string }): ScratchpadDraft[] => {
      return getDatabase()
        .prepare(
          'SELECT * FROM message_scratchpad_drafts WHERE contact_id = ? AND project_id = ? ORDER BY created_at ASC',
        )
        .all(contactId, projectId) as ScratchpadDraft[];
    },
  );

  ipcMain.handle(
    'scratchpad:save',
    (
      _,
      data: { id?: string; contactId: string; projectId: string; label: string; body: string },
    ): ScratchpadDraft => {
      if (data.label.length > 500) throw new Error('label too long');
      if (data.body.length > 100_000) throw new Error('body too long');
      const db = getDatabase();
      const now = Math.floor(Date.now() / 1000);
      if (data.id) {
        db.prepare(
          'UPDATE message_scratchpad_drafts SET label = ?, body = ?, updated_at = ? WHERE id = ?',
        ).run(data.label, data.body, now, data.id);
        return db
          .prepare('SELECT * FROM message_scratchpad_drafts WHERE id = ?')
          .get(data.id) as ScratchpadDraft;
      } else {
        const id = uuidv4();
        db.prepare(
          'INSERT INTO message_scratchpad_drafts (id, contact_id, project_id, label, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(id, data.contactId, data.projectId, data.label, data.body, now, now);
        return {
          id,
          contact_id: data.contactId,
          project_id: data.projectId,
          label: data.label,
          body: data.body,
          created_at: now,
          updated_at: now,
        };
      }
    },
  );

  ipcMain.handle('scratchpad:delete', (_, id: string): void => {
    getDatabase().prepare('DELETE FROM message_scratchpad_drafts WHERE id = ?').run(id);
  });

  ipcMain.handle('status-options:list', (): StatusOption[] => {
    const db = getDatabase();
    return stmt(db, 'SELECT * FROM status_options ORDER BY sort_order ASC').all() as StatusOption[];
  });

  ipcMain.handle('priority-options:list', (): PriorityOption[] => {
    const db = getDatabase();
    return stmt(db, 'SELECT * FROM priority_options ORDER BY sort_order ASC').all() as PriorityOption[];
  });

  ipcMain.handle(
    'contacts:check-collision',
    (
      _,
      { emails, phones, excludeId }: { emails: string[]; phones: string[]; excludeId?: string },
    ): { email: Record<string, string>; phone: Record<string, string> } => {
      if (emails.length > 100 || phones.length > 100) throw new Error('Too many entries');
      const db = getDatabase();
      const { phone_country } = db.prepare('SELECT phone_country FROM users WHERE id = 1').get() as { phone_country: string };
      const result: { email: Record<string, string>; phone: Record<string, string> } = {
        email: {},
        phone: {},
      };

      const stmtEmailWithExclude = db.prepare(
        `SELECT c.name FROM contact_emails ce JOIN contacts c ON c.id = ce.contact_id
         WHERE ce.email = ? AND ce.contact_id != ? LIMIT 1`,
      );
      const stmtEmail = db.prepare(
        `SELECT c.name FROM contact_emails ce JOIN contacts c ON c.id = ce.contact_id
         WHERE ce.email = ? LIMIT 1`,
      );
      const stmtPhoneWithExclude = db.prepare(
        `SELECT c.name FROM contact_phones cp JOIN contacts c ON c.id = cp.contact_id
         WHERE cp.phone = ? AND cp.contact_id != ? LIMIT 1`,
      );
      const stmtPhone = db.prepare(
        `SELECT c.name FROM contact_phones cp JOIN contacts c ON c.id = cp.contact_id
         WHERE cp.phone = ? LIMIT 1`,
      );

      for (const rawEmail of emails.filter(Boolean)) {
        const email = normalizeEmail(rawEmail);
        const row = excludeId
          ? (stmtEmailWithExclude.get(email, excludeId) as { name: string } | undefined)
          : (stmtEmail.get(email) as { name: string } | undefined);
        if (row) result.email[rawEmail] = row.name;
      }

      for (const rawPhone of phones.filter(Boolean)) {
        const phone = normalizePhone(rawPhone, phone_country);
        if (!phone) continue;
        const row = excludeId
          ? (stmtPhoneWithExclude.get(phone, excludeId) as { name: string } | undefined)
          : (stmtPhone.get(phone) as { name: string } | undefined);
        if (row) result.phone[rawPhone] = row.name;
      }

      return result;
    },
  );

  ipcMain.handle('contacts:get-duplicates', (): DuplicatePair[] => {
    return cachedPairs;
  });

  ipcMain.handle(
    'contacts:merge',
    (_, { winnerId, loserId, strategy }: { winnerId: string; loserId: string; strategy: 'keep' | 'merge' | 'skip' }): void => {
      if (winnerId === loserId) throw new Error('winnerId and loserId must be different');
      if (!['keep', 'merge', 'skip'].includes(strategy)) throw new Error('Invalid strategy');
      const db = getDatabase();
      const winnerExists = db.prepare('SELECT 1 FROM contacts WHERE id = ?').get(winnerId);
      const loserExists = db.prepare('SELECT 1 FROM contacts WHERE id = ?').get(loserId);
      if (!winnerExists || !loserExists) throw new Error('Contact not found');
      if (strategy === 'skip') {
        dismissPair(db, winnerId, loserId);
      } else {
        mergeContactsDb(db, winnerId, loserId, strategy);
      }
      setImmediate(runDedupScan);
      broadcastContactsChanged();
    },
  );
}
