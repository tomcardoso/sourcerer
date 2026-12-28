import { ipcMain } from 'electron';
import Database from 'better-sqlite3-multiple-ciphers';
import { getDatabase } from '../database';
import type { SearchResult } from '@shared/types';

export function performSearch(query: string, db: Database.Database): SearchResult[] {
  if (!query.trim()) return [];

  const escaped = query.trim().replace(/[%_\\]/g, '\\$&');
  const pattern = `%${escaped}%`;

  // Quote each whitespace-delimited token so FTS operators/punctuation in user
  // input are treated as literals, then append * for prefix matching.
  const ftsQuery = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => `"${t.replace(/"/g, '')}"*`)
    .join(' ');

  // Contacts — FTS5 primary path; falls back to LIKE if the table doesn't
  // exist (old DB) or if the user typed an FTS syntax error.
  let contacts: Array<{ id: string; name: string; organization: string | null }> = [];
  try {
    const ftsContacts = db
      .prepare(
        `SELECT c.id, c.name, c.organization
         FROM contacts_fts f
         JOIN contacts c ON c.rowid = f.rowid
         WHERE contacts_fts MATCH ?
         ORDER BY f.rank
         LIMIT 15`,
      )
      .all(ftsQuery) as typeof contacts;

    // Email/phone searches for contacts not matched by FTS
    const emailContacts = db
      .prepare(
        `SELECT DISTINCT c.id, c.name, c.organization
         FROM contact_emails ce
         JOIN contacts c ON c.id = ce.contact_id
         WHERE ce.email LIKE ? ESCAPE '\\'`,
      )
      .all(pattern) as typeof contacts;

    const phoneContacts = db
      .prepare(
        `SELECT DISTINCT c.id, c.name, c.organization
         FROM contact_phones cp
         JOIN contacts c ON c.id = cp.contact_id
         WHERE cp.phone LIKE ? ESCAPE '\\'`,
      )
      .all(pattern) as typeof contacts;

    const sharedNoteContacts = db
      .prepare(
        `SELECT DISTINCT c.id, c.name, c.organization
         FROM membership_shared_notes sn
         JOIN project_memberships pm ON pm.id = sn.membership_id
         JOIN contacts c ON c.id = pm.contact_id
         WHERE sn.body LIKE ? ESCAPE '\\'`,
      )
      .all(pattern) as typeof contacts;

    // Merge: preserve FTS rank order, append email-only, phone-only then shared-note hits
    const seen = new Set(ftsContacts.map((c) => c.id));
    contacts = [...ftsContacts];
    for (const c of [...emailContacts, ...phoneContacts, ...sharedNoteContacts]) {
      if (!seen.has(c.id)) { contacts.push(c); seen.add(c.id); }
    }
    if (contacts.length > 15) contacts = contacts.slice(0, 15);
  } catch (e) {
    if (e instanceof Error && (/fts5: syntax error/i.test(e.message) || /no such table/i.test(e.message))) {
      contacts = db
        .prepare(
          `SELECT DISTINCT c.id, c.name, c.organization
           FROM contacts c
           LEFT JOIN contact_emails ce ON ce.contact_id = c.id
           LEFT JOIN contact_phones cp ON cp.contact_id = c.id
           WHERE c.name LIKE ? ESCAPE '\\' OR c.organization LIKE ? ESCAPE '\\' OR c.title LIKE ? ESCAPE '\\'
              OR c.notes LIKE ? ESCAPE '\\' OR ce.email LIKE ? ESCAPE '\\' OR cp.phone LIKE ? ESCAPE '\\'
           ORDER BY c.name COLLATE NOCASE
           LIMIT 15`,
        )
        .all(pattern, pattern, pattern, pattern, pattern, pattern) as typeof contacts;
    } else {
      throw e;
    }
  }

  const projects = db
    .prepare(
      `SELECT id, name FROM projects WHERE name LIKE ? ESCAPE '\\'
       ORDER BY name COLLATE NOCASE LIMIT 5`,
    )
    .all(pattern) as Array<{ id: string; name: string }>;

  let logResults: Array<{
    entry_id: string;
    contact_id: string;
    contact_name: string;
    project_name: string;
    excerpt: string;
  }> = [];
  try {
    logResults = db
      .prepare(
        `SELECT e.id AS entry_id, c.id AS contact_id, c.name AS contact_name,
                (SELECT p.name FROM interaction_projects ip
                 JOIN project_memberships pm ON pm.id = ip.membership_id
                 JOIN projects p ON p.id = pm.project_id
                 WHERE ip.interaction_id = e.id
                 LIMIT 1) AS project_name,
                snippet(interaction_log_fts, 0, '[[', ']]', '...', 20) AS excerpt
         FROM interaction_log_fts fts
         JOIN interaction_log_entries e ON e.rowid = fts.rowid
         JOIN contacts c ON c.id = e.contact_id
         WHERE fts.body MATCH ?
         ORDER BY fts.rank, e.created_at DESC
         LIMIT 5`,
      )
      .all(ftsQuery) as typeof logResults;
  } catch (e) {
    // Only swallow FTS query syntax errors; rethrow anything else
    // (e.g. table corruption whose message might also contain "fts5:").
    if (e instanceof Error && /fts5: syntax error/i.test(e.message)) {
      // FTS log results are simply omitted — contacts and projects still return
      // their results computed above.
    } else {
      throw e;
    }
  }

  return [
    ...contacts.map((c) => ({
      type: 'contact' as const,
      id: c.id,
      name: c.name,
      subtitle: c.organization,
    })),
    ...projects.map((p) => ({
      type: 'project' as const,
      id: p.id,
      name: p.name,
      subtitle: null,
    })),
    ...logResults.map((l) => ({
      type: 'log' as const,
      id: l.entry_id,
      name: l.contact_name,
      subtitle: l.project_name,
      excerpt: l.excerpt,
      contactId: l.contact_id,
    })),
  ];
}

export function registerSearchHandlers(): void {
  ipcMain.handle('search:global', (_e, query: string): SearchResult[] =>
    performSearch(query, getDatabase()),
  );
}
