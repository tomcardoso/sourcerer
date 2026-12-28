// Who owns what in a shared project: each reporter keeps their own record of a contact, and the
// project holds a shared copy. Two reporters, each with a vault, work through the app's real
// handlers and sync through one shared file.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3-multiple-ciphers';
import { v4 as uuidv4 } from 'uuid';
import { createTestDb, insertContact, insertProject } from './vitest.setup';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  net: { fetch: vi.fn() },
  app: { getPath: vi.fn(() => '/tmp') },
}));

let current: Database.Database;
vi.mock('../main/database', () => ({ getDatabase: () => current, isDatabaseOpen: () => true }));
vi.mock('../main/sync/outreach-checker');

import { ipcMain } from 'electron';
import { registerContactHandlers } from '../main/ipc/contacts';
import { SHARED_SCHEMA_SQL } from '../main/database/shared-schema';
import { syncProject, writeTombstone } from '../main/sync/engine';
import { performSearch } from '../main/ipc/search';
import type { ContactDetail, ProjectContactRow } from '../shared/types';

const handlers = new Map<string, (...args: unknown[]) => unknown>();

/** One reporter: their vault, and their copy of the shared project. */
class Reporter {
  db = createTestDb();
  shared = this.project('Shared', 1);

  project(name: string, isShared = 0): string {
    const id = insertProject(this.db, name);
    this.db.prepare('UPDATE projects SET is_shared = ? WHERE id = ?').run(isShared, id);
    return id;
  }

  /** Calls an app handler on this reporter's vault, a minute after the last thing that happened. */
  do<T>(channel: string, payload: unknown): T {
    tick();
    current = this.db;
    return handlers.get(channel)!({}, payload) as T;
  }

  sync(file = sharedFile, projectId = this.shared): void {
    tick();
    expect(syncProject(this.db, file, projectId)).toEqual({ success: true });
  }

  add(contactId: string, projectId = this.shared): string {
    this.do('memberships:add', { contactId, projectId });
    return this.membership(contactId, projectId)!;
  }

  membership(contactId: string, projectId = this.shared): string | undefined {
    return this.db.prepare('SELECT id FROM project_memberships WHERE contact_id = ? AND project_id = ?').pluck().get(contactId, projectId) as string | undefined;
  }

  log(membershipId: string, body: string, extraMembershipIds: string[] = []): string {
    return this.do<{ id: string }>('interaction-log:add', { membershipId, body, extraMembershipIds }).id;
  }

  /** What's logged under one of this reporter's projects. */
  logged(projectId = this.shared): string[] {
    return this.db.prepare(
      `SELECT ile.body FROM interaction_log_entries ile JOIN interaction_projects ip ON ip.interaction_id = ile.id
       JOIN project_memberships pm ON pm.id = ip.membership_id WHERE pm.project_id = ? ORDER BY ile.body`,
    ).pluck().all(projectId) as string[];
  }

  names(projectId?: string): string[] {
    return (projectId
      ? this.db.prepare('SELECT c.name FROM contacts c JOIN project_memberships pm ON pm.contact_id = c.id WHERE pm.project_id = ? ORDER BY c.name').pluck().all(projectId)
      : this.db.prepare('SELECT name FROM contacts ORDER BY name').pluck().all()) as string[];
  }

  /** What this reporter sees shared about a contact in the project. */
  sharedAbout(contactId: string, projectId = this.shared) {
    const { projects } = this.do<ContactDetail>('contacts:get', contactId);
    const p = projects.find((x) => x.id === projectId)!;
    return { notes: p.shared_notes, by: p.shared_notes_by, tags: p.shared_tags };
  }

  shareNotes(contactId: string, notes: string, projectId = this.shared): void {
    this.do('memberships:update-shared-notes', { membershipId: this.membership(contactId, projectId), notes });
  }

  shareTag(contactId: string, tag: string, projectId = this.shared): void {
    this.do('memberships:add-shared-tag', { membershipId: this.membership(contactId, projectId), tag });
  }

  contact(id: string) {
    return this.db.prepare('SELECT * FROM contacts WHERE id = ?').get(id) as { name: string; notes: string | null } | undefined;
  }
}

function newSharedFile(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(SHARED_SCHEMA_SQL);
  return db;
}

/** Everything in a shared file, as text. */
function contentsOf(file: Database.Database): string {
  const tables = file.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
  return JSON.stringify(tables.map((t) => file.prepare(`SELECT * FROM "${t}"`).all()));
}

let now: number;
const tick = () => { now += 60_000; vi.setSystemTime(now); };

let sharedFile: Database.Database;
let alex: Reporter;
let sam: Reporter;

beforeEach(() => {
  now = new Date('2026-06-01T12:00:00Z').getTime();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setImmediate'] });
  vi.setSystemTime(now);
  handlers.clear();
  vi.mocked(ipcMain.handle).mockImplementation((channel: string, fn) => {
    handlers.set(channel, fn as (...args: unknown[]) => unknown);
    return ipcMain;
  });
  registerContactHandlers();
  sharedFile = newSharedFile();
  alex = new Reporter();
  sam = new Reporter();
});
afterEach(() => { vi.useRealTimers(); });

/** A contact of Alex's in the shared project, that Sam also has in a private project of their own. */
function sharedContactSamAlsoUses() {
  const id = insertContact(alex.db, 'Wren Halloway', { emails: ['wren@example.com'], notes: 'alex-private' });
  alex.log(alex.add(id), 'shared call');
  alex.sync();
  sam.sync();
  const privateProject = sam.project('Private');
  sam.do('contacts:update-notes', { contactId: id, notes: 'sam-private' });
  sam.log(sam.add(id, privateProject), 'private call');
  sam.sync();
  return { id, privateProject };
}

function expectSamsPrivateWorkIntact(id: string, privateProject: string) {
  expect(sam.contact(id)?.notes).toBe('sam-private');
  expect(sam.names(privateProject)).toEqual(['Wren Halloway']);
  expect(sam.logged(privateProject)).toEqual(['private call']);
}

describe('notes and tags', () => {
  it('never reach the shared file, or a collaborator', () => {
    const id = insertContact(alex.db, 'Wren Halloway', { notes: 'secret-note' });
    alex.add(id);
    alex.do('contacts:add-tag', { contactId: id, tag: 'secret-tag' });
    alex.sync();
    alex.do('contacts:remove-tag', { contactId: id, tag: 'secret-tag' });
    alex.do('contacts:add-tag', { contactId: id, tag: 'secret-tag-2' });
    alex.sync();
    sam.sync();

    expect(contentsOf(sharedFile)).toContain('Wren Halloway');
    expect(contentsOf(sharedFile)).not.toContain('secret');
    expect(sam.contact(id)).toMatchObject({ name: 'Wren Halloway', notes: null });
    expect(sam.db.prepare('SELECT COUNT(*) FROM contact_tags').pluck().get()).toBe(0);
  });

  it("are untouched by a collaborator's edit to the contact", () => {
    const { id } = sharedContactSamAlsoUses();
    sam.do('contacts:add-tag', { contactId: id, tag: 'mine' });
    alex.do('contacts:update', { id, name: 'Wren Halloway-Birch', emails: [], phones: [], links: [], handles: [], notes: 'alex again' });
    alex.sync();
    sam.sync();
    expect(sam.contact(id)).toMatchObject({ name: 'Wren Halloway-Birch', notes: 'sam-private' });
    expect(sam.db.prepare('SELECT tag FROM contact_tags').pluck().all()).toEqual(['mine']);
  });

  it('are kept when the contact turns out to be one the reporter already has', () => {
    const mine = insertContact(sam.db, 'W. Halloway', { emails: ['wren@example.com'], notes: 'sam-private' });
    sam.do('contacts:add-tag', { contactId: mine, tag: 'mine' });
    const id = insertContact(alex.db, 'Wren Halloway', { emails: ['wren@example.com'], notes: 'alex-private' });
    alex.add(id);
    alex.db.prepare('UPDATE contacts SET updated_at = ? WHERE id = ?').run(now / 1000 + 600, id);
    alex.sync();
    sam.sync();
    expect(sam.names()).toEqual(['Wren Halloway']);
    expect(sam.contact(id)?.notes).toBe('sam-private');
    expect(sam.db.prepare('SELECT tag FROM contact_tags WHERE contact_id = ?').pluck().all(id)).toEqual(['mine']);
  });
});

describe('shared notes and tags', () => {
  it('reach collaborators, who can change them', () => {
    const { id } = sharedContactSamAlsoUses();
    sam.db.prepare("UPDATE users SET first_name = 'Sam', last_name = 'Okoye'").run();
    alex.shareNotes(id, 'Call after 5.');
    alex.shareTag(id, 'Ferry ');
    alex.sync();
    sam.sync();
    expect(sam.sharedAbout(id)).toMatchObject({ notes: 'Call after 5.', tags: ['ferry'] });

    sam.shareNotes(id, 'Call before 9.');
    sam.shareTag(id, 'dredging');
    sam.do('memberships:remove-shared-tag', { membershipId: sam.membership(id), tag: 'ferry' });
    sam.sync();
    alex.sync();
    expect(alex.sharedAbout(id)).toEqual({ notes: 'Call before 9.', by: 'Sam Okoye', tags: ['dredging'] });

    alex.shareNotes(id, '  ');
    alex.sync();
    sam.sync();
    expect(sam.sharedAbout(id).notes).toBeNull();
    expect(sam.contact(id)?.notes).toBe('sam-private');
  });

  it('stay within one project, even for a contact in two shared ones', () => {
    const { id } = sharedContactSamAlsoUses();
    const other = newSharedFile();
    const second = sam.project('Second', 1);
    sam.add(id, second);
    sam.shareNotes(id, 'for-the-desk');
    sam.shareTag(id, 'desk-tag');
    sam.sync();
    sam.sync(other, second);
    expect(contentsOf(sharedFile)).toContain('for-the-desk');
    expect(contentsOf(other)).toContain('Wren Halloway');
    expect(contentsOf(other)).not.toMatch(/for-the-desk|desk-tag/);
    expect(sam.sharedAbout(id, second)).toMatchObject({ notes: null, tags: [] });
  });

  it("aren't lost to a status change made at the same time", () => {
    const { id } = sharedContactSamAlsoUses();
    alex.shareNotes(id, 'Call after 5.');
    sam.do('memberships:update', { membershipId: sam.membership(id), status: 'In dialogue', priority: null, theme: null });
    alex.sync();
    sam.sync();
    alex.sync();
    for (const r of [alex, sam]) {
      expect(r.sharedAbout(id).notes).toBe('Call after 5.');
      expect(r.db.prepare('SELECT status FROM project_memberships WHERE id = ?').pluck().get(r.membership(id))).toBe('In dialogue');
    }
  });

  it('settle on one tag when both add the same, which either can then remove', () => {
    const { id } = sharedContactSamAlsoUses();
    alex.shareTag(id, 'ferry');
    sam.shareTag(id, 'ferry');
    alex.sync();
    sam.sync();
    sam.do('memberships:remove-shared-tag', { membershipId: sam.membership(id), tag: 'ferry' });
    sam.sync();
    alex.sync();
    sam.sync();
    expect(alex.sharedAbout(id).tags).toEqual([]);
    expect(sam.sharedAbout(id).tags).toEqual([]);

    sam.shareTag(id, 'ferry');
    sam.sync();
    alex.sync();
    expect(alex.sharedAbout(id).tags).toEqual(['ferry']);
  });

  it('leave the shared file with the contact', () => {
    const { id } = sharedContactSamAlsoUses();
    alex.shareNotes(id, 'for-the-desk');
    alex.shareTag(id, 'desk-tag');
    alex.sync();
    alex.do('memberships:remove', { contactId: id, projectId: alex.shared });
    alex.sync();
    expect(contentsOf(sharedFile)).not.toMatch(/for-the-desk|desk-tag/);
  });

  it.each([false, true])('survive a merge (both contacts in the project: %s)', (both) => {
    const { id } = sharedContactSamAlsoUses();
    alex.shareNotes(id, 'about one');
    alex.shareTag(id, 'ferry');
    const keep = insertContact(alex.db, 'W. Halloway');
    if (both) {
      alex.add(keep);
      alex.shareNotes(keep, 'about the other');
      alex.shareTag(keep, 'ferry');
      alex.shareTag(keep, 'dredging');
    }
    alex.sync();
    sam.sync();
    alex.do('contacts:merge', { winnerId: keep, loserId: id, strategy: 'keep' });
    alex.sync();
    sam.sync();
    alex.sync();
    for (const r of [alex, sam]) {
      expect(r.sharedAbout(keep).notes).toBe(both ? 'about the other\n\nabout one' : 'about one');
      expect(r.sharedAbout(keep).tags).toEqual(both ? ['ferry', 'dredging'] : ['ferry']);
    }
  });

  it("show in the project's contact list and in search", () => {
    const { id } = sharedContactSamAlsoUses();
    sam.shareNotes(id, 'Knows the harbourmaster');
    sam.shareTag(id, 'ferry');
    sam.do('contacts:add-tag', { contactId: id, tag: 'mine' });
    sam.do('contacts:add-tag', { contactId: id, tag: 'ferry' });
    const [row] = sam.do<ProjectContactRow[]>('contacts:list-for-project', sam.shared);
    expect(row).toMatchObject({ shared_notes: 'Knows the harbourmaster', tags: ['ferry', 'mine'] });
    expect(performSearch('harbourmaster', sam.db).map((r) => r.id)).toEqual([id]);
    expect(sam.do<string[]>('contacts:list-all-tags', undefined)).toEqual(['ferry', 'mine']);
  });
});

describe('a collaborator deletes a contact', () => {
  it('takes it out of the shared project only', async () => {
    const { id, privateProject } = sharedContactSamAlsoUses();
    await alex.do('contacts:delete', id);
    alex.sync();
    sam.sync();
    alex.sync();

    expect(alex.names()).toEqual([]);
    expect(sam.names(sam.shared)).toEqual([]);
    expectSamsPrivateWorkIntact(id, privateProject);
    // What Sam had already received stays in Sam's own record.
    expect(sam.db.prepare('SELECT body FROM interaction_log_entries ORDER BY body').pluck().all()).toEqual(['private call', 'shared call']);
  });

  it('leaves it in another shared project', async () => {
    const { id } = sharedContactSamAlsoUses();
    const other = newSharedFile();
    const kim = new Reporter();
    const second = sam.project('Second', 1);
    sam.log(sam.add(id, second), 'second call');
    sam.sync(other, second);
    kim.sync(other);

    await alex.do('contacts:delete', id);
    alex.sync();
    sam.sync();
    sam.sync(other, second);
    kim.sync(other);
    expect(sam.names(second)).toEqual(['Wren Halloway']);
    expect(kim.names(kim.shared)).toEqual(['Wren Halloway']);
    expect(kim.logged()).toEqual(['second call']);
  });

  it("can't reach a contact that was never in the project", () => {
    const id = insertContact(sam.db, 'Unrelated');
    const other = newSharedFile();
    const second = sam.project('Second', 1);
    const membership = sam.add(id, second);
    writeTombstone(sharedFile, 'contacts', id, now / 1000 + 900);
    writeTombstone(sharedFile, 'project_memberships', membership, now / 1000 + 900);
    const entry = sam.log(membership, 'private');
    writeTombstone(sharedFile, 'interaction_log_entries', entry, now / 1000 + 900);
    sam.sync();
    sam.sync(other, second);
    expect(sam.names()).toEqual(['Unrelated']);
    expect(sam.membership(id, second)).toBe(membership);
    expect(sam.logged(second)).toEqual(['private']);
  });

  it("can put it back, and everything filed in the project after that is shared again", async () => {
    const { id } = sharedContactSamAlsoUses();
    await alex.do('contacts:delete', id);
    alex.sync();
    sam.sync();
    sam.log(sam.add(id), 'back in');
    sam.sync();
    alex.sync();
    expect(alex.names(alex.shared)).toEqual(['Wren Halloway']);
    expect(alex.logged()).toEqual(['back in']);
    expect(alex.contact(id)?.notes).toBeNull();
  });

  it('sends the contact and its log again if a later change to it in the project wins', async () => {
    const { id } = sharedContactSamAlsoUses();
    await alex.do('contacts:delete', id);
    sam.do('memberships:update', { membershipId: sam.membership(id), status: 'In dialogue', priority: null, theme: null });
    alex.sync();
    sam.sync();
    alex.sync();
    expect(sam.names(sam.shared)).toEqual(['Wren Halloway']);
    expect(alex.names(alex.shared)).toEqual(['Wren Halloway']);
    expect(alex.logged()).toEqual(['shared call']);
  });
});

describe('a deletion made by a version before 0.2.8', () => {
  /** What 0.2.7 did to the shared file when a contact was deleted. */
  function deleteAsBefore(id: string) {
    tick();
    writeTombstone(sharedFile, 'contacts', id, now / 1000);
    sharedFile.prepare('DELETE FROM contacts WHERE id = ?').run(id);
  }

  it('takes the contact out of the shared project only', () => {
    const { id, privateProject } = sharedContactSamAlsoUses();
    deleteAsBefore(id);
    sam.sync();
    expect(sam.names(sam.shared)).toEqual([]);
    expectSamsPrivateWorkIntact(id, privateProject);
    // Alex, who also still has it, converges on the same.
    alex.sync();
    expect(alex.names(alex.shared)).toEqual([]);
    expect(alex.names()).toEqual(['Wren Halloway']);
  });

  it("doesn't undo a later change to the contact in the project", () => {
    const { id } = sharedContactSamAlsoUses();
    deleteAsBefore(id);
    sam.do('memberships:update', { membershipId: sam.membership(id), status: 'In dialogue', priority: null, theme: null });
    // Already recorded as sent, as when the status had synced before the deletion arrived.
    sam.db.prepare('UPDATE sync_pushed SET pushed_at = ?').run(now / 1000 + 30);
    sam.sync();
    expect(sam.names(sam.shared)).toEqual(['Wren Halloway']);
    expect(sharedFile.prepare('SELECT status FROM project_memberships').pluck().all()).toEqual(['In dialogue']);
    expect(sharedFile.prepare('SELECT body FROM interaction_log_entries').pluck().all()).toEqual(['shared call']);
  });

  it('still goes through when it was made here but not yet synced', () => {
    const { id } = sharedContactSamAlsoUses();
    tick();
    writeTombstone(alex.db, 'contacts', id, now / 1000);
    alex.db.prepare('DELETE FROM contacts WHERE id = ?').run(id);
    alex.sync();
    sam.sync();
    expect(alex.names()).toEqual([]);
    expect(sam.names(sam.shared)).toEqual([]);
    expect(sam.names()).toEqual(['Wren Halloway']);
    expect(sharedFile.prepare("SELECT COUNT(*) FROM sync_tombstones WHERE table_name = 'contacts'").pluck().get()).toBe(0);
  });
});

describe('a collaborator merges two contacts', () => {
  it("replaces the merged-away one in the project and leaves the reporter's own record", () => {
    const { id, privateProject } = sharedContactSamAlsoUses();
    const keep = insertContact(alex.db, 'W. Halloway');
    alex.do('contacts:merge', { winnerId: keep, loserId: id, strategy: 'keep' });
    alex.sync();
    sam.sync();
    alex.sync();

    expect(alex.names()).toEqual(['W. Halloway']);
    expect(alex.logged()).toEqual(['shared call']);
    expect(sam.names(sam.shared)).toEqual(['W. Halloway']);
    expect(sam.logged()).toEqual(['shared call']);
    expect(sam.db.prepare("SELECT contact_id FROM interaction_log_entries WHERE body = 'shared call'").pluck().get()).toBe(keep);
    expectSamsPrivateWorkIntact(id, privateProject);
  });

  it("folds into the reporter's own record when the email addresses match", () => {
    const { id, privateProject } = sharedContactSamAlsoUses();
    const keep = insertContact(alex.db, 'Wren Halloway');
    alex.do('contacts:merge', { winnerId: keep, loserId: id, strategy: 'merge' });
    alex.sync();
    sam.sync();

    expect(sam.names()).toEqual(['Wren Halloway']);
    expect(sam.names(sam.shared)).toEqual(['Wren Halloway']);
    expect(sam.logged()).toEqual(['shared call']);
    expectSamsPrivateWorkIntact(keep, privateProject);
  });

  it('works when both contacts are in the project', () => {
    const { id, privateProject } = sharedContactSamAlsoUses();
    const keep = insertContact(alex.db, 'W. Halloway');
    alex.log(alex.add(keep), 'other call');
    alex.sync();
    sam.sync();
    alex.do('contacts:merge', { winnerId: keep, loserId: id, strategy: 'merge' });
    alex.sync();
    sam.sync();
    alex.sync();

    for (const r of [alex, sam]) {
      expect(r.names(r.shared)).toEqual(['Wren Halloway']);
      expect(r.logged()).toEqual(['other call', 'shared call']);
    }
    expectSamsPrivateWorkIntact(id, privateProject);
  });

  it('keeps an entry with its contact when it is also filed under a private project, and can still sync edits to it', () => {
    const { id, privateProject } = sharedContactSamAlsoUses();
    const entry = sam.log(sam.membership(id)!, 'both', [sam.membership(id, privateProject)!]);
    sam.sync();
    alex.sync();
    const keep = insertContact(alex.db, 'W. Halloway');
    alex.do('contacts:merge', { winnerId: keep, loserId: id, strategy: 'keep' });
    alex.sync();
    sam.sync();
    expect(sam.db.prepare('SELECT contact_id FROM interaction_log_entries WHERE id = ?').pluck().get(entry)).toBe(id);
    sam.do('interaction-log:update', { id: entry, body: 'both, corrected' });
    sam.sync();
    alex.sync();
    expect(alex.logged()).toEqual(['both, corrected', 'shared call']);
    expect(sam.logged(privateProject)).toEqual(['both, corrected', 'private call']);
  });
});

describe('a contact removed from a shared project', () => {
  it('leaves the shared file, so someone who joins later never receives it', () => {
    const { id } = sharedContactSamAlsoUses();
    alex.do('memberships:remove', { contactId: id, projectId: alex.shared });
    alex.sync();

    const contents = contentsOf(sharedFile);
    for (const text of ['Wren', 'wren@example.com', 'shared call', id]) expect(contents).not.toContain(text);
    const kim = new Reporter();
    kim.sync();
    expect(kim.names()).toEqual([]);
    expect(alex.contact(id)?.notes).toBe('alex-private');
  });

  it("isn't put back by a collaborator who edits it before hearing of the removal", () => {
    const { id } = sharedContactSamAlsoUses();
    alex.do('memberships:remove', { contactId: id, projectId: alex.shared });
    alex.sync();
    sam.do('contacts:add-detail', { contactId: id, kind: 'email', value: 'new@example.com' });
    sam.sync();
    expect(contentsOf(sharedFile)).not.toContain('example.com');
  });

  it('can be added again, before or after the removal has synced', () => {
    const { id } = sharedContactSamAlsoUses();
    alex.db.prepare('INSERT INTO contact_alert_mentions (id, contact_id, headline, source_url, fetched_at, guid) VALUES (?, ?, ?, ?, ?, ?)')
      .run(uuidv4(), id, 'In the news', 'https://example.com', now / 1000, 'g');
    alex.sync();
    alex.do('memberships:remove', { contactId: id, projectId: alex.shared });
    alex.log(alex.add(id), 'again');
    alex.sync();
    sam.sync();
    expect(sam.names(sam.shared)).toEqual(['Wren Halloway']);
    expect(sam.logged()).toEqual(['again']);
    expect(sharedFile.prepare('SELECT headline FROM contact_alert_mentions').pluck().all()).toEqual(['In the news']);
    expect(contentsOf(sharedFile)).not.toContain('shared call');
  });
});

describe('a collaborator deletes a log entry', () => {
  it('takes it out of the shared project, and leaves it where else it is filed', () => {
    const { id, privateProject } = sharedContactSamAlsoUses();
    const both = sam.log(sam.membership(id)!, 'both', [sam.membership(id, privateProject)!]);
    sam.sync();
    alex.sync();
    alex.do('interaction-log:delete', both);
    alex.sync();
    sam.sync();
    alex.sync();
    expect(alex.logged()).toEqual(['shared call']);
    expect(sam.logged()).toEqual(['shared call']);
    expect(sam.logged(privateProject)).toEqual(['both', 'private call']);
  });
});

describe('contact details', () => {
  it('still follow a contact from one shared project to another, including when removed', () => {
    const { id } = sharedContactSamAlsoUses();
    const other = newSharedFile();
    const kim = new Reporter();
    const second = sam.project('Second', 1);
    sam.add(id, second);
    sam.sync(other, second);
    kim.sync(other);
    const everyone = () => { alex.sync(); sam.sync(); sam.sync(other, second); kim.sync(other); };

    alex.do('contacts:add-detail', { contactId: id, kind: 'email', value: 'second@example.com' });
    everyone();
    const emails = () => kim.db.prepare('SELECT email FROM contact_emails ORDER BY email').pluck().all();
    expect(emails()).toEqual(['second@example.com', 'wren@example.com']);

    alex.do('contacts:update', { id, name: 'Wren Halloway', emails: [{ email: 'second@example.com' }], phones: [], links: [], handles: [] });
    everyone();
    everyone();
    expect(emails()).toEqual(['second@example.com']);
  });
});

it('a sync with nothing new leaves the shared file untouched, even after deletions', async () => {
  const { id } = sharedContactSamAlsoUses();
  await alex.do('contacts:delete', id);
  alex.sync();
  sam.sync();
  const before = sharedFile.prepare('SELECT total_changes()').pluck().get();
  alex.sync();
  sam.sync();
  expect(sharedFile.prepare('SELECT total_changes()').pluck().get()).toBe(before);
});
