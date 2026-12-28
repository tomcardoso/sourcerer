/**
 * CONSISTENCY MODEL — read this before changing sync behaviour.
 *
 * Shared projects sync through a SQLite file sitting in a cloud-synced folder
 * (Dropbox, OneDrive, iCloud Drive, …). There is no server and no coordination
 * point, which is the right tradeoff for a no-server, end-to-end-encrypted
 * tool — but it caps what this engine can guarantee. The actual contract is:
 *
 *   Eventually consistent, PROVIDED collaborators don't write within the same
 *   cloud-sync upload window. Conflict resolution is last-write-wins by
 *   wall-clock timestamp at second granularity.
 *
 * The assumptions behind that, none of which this engine can enforce:
 *
 *   1. The substrate replicates whole files and FORKS on concurrent writes —
 *      it never merges. Two people writing inside one upload window produce a
 *      provider-level "conflicted copy" sitting next to the real file, and the
 *      losing side's writes are not in the file this engine later reads.
 *      The poller merges conflicted copies it can find back in before
 *      deleting them (mergeConflictCopies, #493), but only copies that
 *      reach this machine as files, and only by the LWW rules below.
 *   2. LWW compares wall-clock timestamps from DIFFERENT machines. A client
 *      with a skewed clock resolves conflicts "backwards" — its stale write
 *      beats a genuinely newer one. Second granularity also means ties are
 *      possible and resolved arbitrarily.
 *   3. The engine sees whatever the provider last finished downloading. It
 *      cannot distinguish "no remote changes" from "provider is paused,
 *      offline, or mid-upload".
 *
 * These are properties of the substrate, not bugs to be fixed here. #445 may
 * change how well the engine approximates the model; the limits above survive
 * that work. Anything relying on stronger guarantees — atomic cross-client
 * operations, read-your-writes across machines, ordered delivery — cannot be
 * built on this foundation without a coordination point that doesn't exist.
 *
 * WHAT BELONGS TO WHOM. Each reporter owns the contact records in their own
 * vault; a shared project holds a copy of the ones that are in it. So:
 *   - A sync for one project may add to or update a contact, but never deletes
 *     one, and never touches its memberships or log entries in other projects.
 *     When a collaborator deletes or merges away a contact, that arrives as the
 *     contact leaving this project.
 *   - The shared file holds only contacts that are in the project. Taking one
 *     out removes its details and log entries from the file too.
 *   - Contact details (emails, phones, links, handles) do follow a contact
 *     through every shared project it is in.
 *
 * Deliberately NOT shared, and should stay that way:
 *   - A contact's notes and tags. The shared schema has nowhere to put them.
 *     What reporters choose to share instead (membership_shared_notes and
 *     membership_shared_tags) belongs to the membership, so it stays within
 *     one project.
 *   - Alert-mention read state (`seen`/`dismissed`): per-user, because the
 *     unseen badge drives *your* attention, not the team's (#448).
 */

import { v4 as uuidv4 } from 'uuid';
import Database from 'better-sqlite3-multiple-ciphers';

const TOMBSTONE_TTL_SECONDS = 90 * 24 * 3600;


export interface SyncResult {
  success: boolean;
  error?: string;
}

/**
 * Bidirectional sync between local and shared DBs for a single project.
 *
 * Replication state:
 *   - Push tracking lives in the local sync_pushed table, keyed by
 *     (project_id, table_name, row_id). A row is pushed when it has no entry
 *     for this project, or when its updated_at is newer than pushed_at.
 *   - Deletions propagate through sync_tombstones. Sub-table rows
 *     (emails/phones/links/handles) are filtered during the union merge;
 *     project_memberships and interaction_log_entries tombstones are applied
 *     directly, but only to rows that belong to the project being synced.
 *     Conflict rule: an edit with updated_at > deleted_at beats the tombstone
 *     (the row survives and the tombstone is dropped); otherwise the delete
 *     wins, including ties.
 *   - There are no contact tombstones: deleting a contact writes one for each of
 *     its shared memberships. Versions before 0.2.8 did write them, and any still
 *     around are read as removals from the project (see pullTombstones).
 *
 * Pull strategy:
 *   - Contacts (only those with a membership in the shared file) + their
 *     sub-tables (emails/phones/links/alert_rss): LWW by contact.updated_at. When shared contact is newer, replace the contact row
 *     AND all its sub-tables.
 *   - project_memberships, interaction_log_entries: LWW by updated_at.
 *   - membership_shared_notes: LWW by its own updated_at, apart from the
 *     membership's, so a status change can't undo someone's note.
 *     membership_shared_tags: union, less tombstoned ones.
 *   - contact_alert_mentions: append-only — full-table scan with INSERT OR
 *     IGNORE. No watermarks: rows arrive in the shared file in sync order, not
 *     timestamp order (an offline client can upload old rows long after newer
 *     ones exist locally), so any timestamp cutoff can skip rows permanently.
 *     interaction_log_entries used to live in this bucket too (creation order
 *     only, never edited) — the offline-client full-scan pull still applies to
 *     it via the LWW path above (any entry not yet known locally is pulled
 *     unconditionally, regardless of its updated_at), so #430 still holds.
 *
 * Push strategy:
 *   - Contacts / memberships / interaction log entries: push when sync_pushed
 *     has no fresh record for this project (row.updated_at > pushed_at);
 *     contacts additionally replace sub-tables wholesale.
 *   - contact_alert_mentions: push rows with no sync_pushed record for this project.
 */
export function syncProject(
  localDb: Database.Database,
  sharedDb: Database.Database,
  projectId: string,
): SyncResult {
  // better-sqlite3 does not allow nesting transactions from two different
  // database connections — attempting to do so throws "cannot start a transaction
  // within a transaction".  Structure the sync as four sequential phases instead:
  //   1. Read everything needed from both DBs (outside any transaction).
  //   2. Write pull results to localDb in one transaction.
  //   3. Write push results to sharedDb in one transaction.
  //   4. Stamp localDb push records (sync_pushed) in a final local transaction.
  // (fixes #224)
  try {
    const now = Math.floor(Date.now() / 1000);

    // Phase 2: pull from shared → local
    localDb.transaction(() => {
      pullTombstones(localDb, sharedDb, projectId);
      const tombstones = loadTombstones(localDb, sharedDb);
      applyTombstonesLocal(localDb, projectId, tombstones);
      pullContacts(localDb, sharedDb, tombstones);
      pullMemberships(localDb, sharedDb, projectId, now, tombstones);
      pullInteractionLogEntries(localDb, sharedDb, projectId, now, tombstones);
      pullSharedNotesAndTags(localDb, sharedDb, projectId, tombstones);
      pullAppendOnly(localDb, sharedDb, projectId);
    })();

    // Phase 3: push from local → shared (pure sharedDb writes; sync_pushed stamps deferred to phase 4)
    let pushedContactIds: string[];
    let pushedMembershipIds: string[];
    let pushedMentionIds: string[];
    let pushedLogEntryIds: string[];

    // Reload — the pull phase can add tombstones from shared and drop ones that
    // lost to a newer edit.
    const tombstones = loadTombstones(localDb, sharedDb);

    sharedDb.transaction(() => {
      pushTombstones(localDb, sharedDb, now);
      applyTombstonesShared(sharedDb, tombstones);
      removeNonMembersShared(sharedDb);
      const contacts = pushContacts(localDb, sharedDb, projectId);
      pushedContactIds = contacts.pushed;
      pushedMembershipIds = pushMemberships(localDb, sharedDb, projectId);
      pushSharedNotesAndTags(localDb, sharedDb, projectId);
      pushedLogEntryIds = pushInteractionLogEntries(localDb, sharedDb, projectId, contacts);
      pushedMentionIds = pushAppendOnly(localDb, sharedDb, projectId, contacts);
    })();

    // Phase 4: record push state for all successfully-pushed rows, plus project metadata.
    // Runs after sharedDb.transaction() commits so records only apply when the push succeeded.
    const stampPushed = localDb.prepare(
      'INSERT OR REPLACE INTO sync_pushed (project_id, table_name, row_id, pushed_at) VALUES (?, ?, ?, ?)',
    );
    localDb.transaction(() => {
      for (const id of pushedContactIds!) stampPushed.run(projectId, 'contacts', id, now);
      for (const id of pushedMembershipIds!) stampPushed.run(projectId, 'project_memberships', id, now);
      for (const id of pushedMentionIds!) stampPushed.run(projectId, 'contact_alert_mentions', id, now);
      for (const id of pushedLogEntryIds!) stampPushed.run(projectId, 'interaction_log_entries', id, now);
      localDb.prepare('UPDATE projects SET shared_pending_writes = 0, last_synced_at = ? WHERE id = ?').run(now, projectId);
      localDb.prepare('DELETE FROM sync_tombstones WHERE deleted_at < ?').run(now - TOMBSTONE_TTL_SECONDS);
    })();

    return { success: true };
  } catch (err) {
    try {
      localDb.prepare('UPDATE projects SET shared_pending_writes = 1 WHERE id = ?').run(projectId);
    } catch {
      // ignore secondary failure
    }
    return { success: false, error: String(err) };
  }
}

// ---------------------------------------------------------------------------
// Tombstone helpers
// ---------------------------------------------------------------------------

// table_name → (row_id → deleted_at)
type TombstoneMap = Map<string, Map<string, number>>;

// Tombstones for a contact's details. Details follow the contact through every
// shared project it is in, so these apply wherever the contact goes.
const DETAIL_TABLES = ['contact_emails', 'contact_phones', 'contact_links', 'contact_handles'];

// Everything a client may write into a shared file's sync_tombstones.
const SHARED_TOMBSTONE_TABLES = [...DETAIL_TABLES, 'project_memberships', 'membership_shared_tags', 'interaction_log_entries'];

type TombstoneRow = { table_name: string; row_id: string; deleted_at: number };

const readTombstones = (db: Database.Database): TombstoneRow[] =>
  db.prepare('SELECT table_name, row_id, deleted_at FROM sync_tombstones').all() as TombstoneRow[];

/**
 * Records the shared file's deletions locally, keeping only those this project
 * is entitled to make. The local table is not per project, so a deletion that
 * concerns only this one must not be stored in a form that reaches the others:
 *   - Contact details: stored as they are.
 *   - Memberships: stored, unless the row is in another of this vault's projects.
 *   - Contacts (written by versions before 0.2.8): turned into the removal of
 *     the contact's membership here. Same for ones left in the local table by
 *     those versions, so a deletion made before updating still goes through.
 *   - Log entries: not stored here; applyTombstonesLocal decides.
 */
function pullTombstones(local: Database.Database, shared: Database.Database, projectId: string): void {
  const localMembership = local.prepare('SELECT project_id FROM project_memberships WHERE id = ?');
  const contactDeletes = new Map<string, number>();
  const sharedRows = readTombstones(shared);

  for (const r of sharedRows) {
    // A shared tag's tombstone only ever acts on this project (pullSharedNotesAndTags).
    if (DETAIL_TABLES.includes(r.table_name) || r.table_name === 'membership_shared_tags') {
      writeTombstone(local, r.table_name, r.row_id, r.deleted_at);
    } else if (r.table_name === 'project_memberships') {
      const row = localMembership.get(r.row_id) as { project_id: string } | undefined;
      if (!row || row.project_id === projectId) writeTombstone(local, r.table_name, r.row_id, r.deleted_at);
    }
  }

  for (const r of [...sharedRows, ...readTombstones(local)]) {
    if (r.table_name !== 'contacts') continue;
    contactDeletes.set(r.row_id, Math.max(r.deleted_at, contactDeletes.get(r.row_id) ?? 0));
  }
  if (contactDeletes.size === 0) return;

  type MembershipRow = { id: string; updated_at: number } | undefined;
  const localMember = local.prepare('SELECT id, updated_at FROM project_memberships WHERE contact_id = ? AND project_id = ?');
  const sharedMember = shared.prepare('SELECT id, updated_at FROM project_memberships WHERE contact_id = ?');
  const markMembershipDirty = local.prepare("DELETE FROM sync_pushed WHERE project_id = ? AND table_name = 'project_memberships' AND row_id = ?");
  for (const [contactId, deletedAt] of contactDeletes) {
    const lm = localMember.get(contactId, projectId) as MembershipRow;
    const sm = sharedMember.get(contactId) as MembershipRow;
    for (const m of [lm, sm]) {
      if (m && tombstoneWins(deletedAt, m.updated_at)) writeTombstone(local, 'project_memberships', m.id, deletedAt);
    }
    // The membership was edited after the contact was deleted, so it stays; the
    // deletion took it out of the shared file, so it has to be sent again.
    if (lm && !sm && !tombstoneWins(deletedAt, lm.updated_at)) markMembershipDirty.run(projectId, lm.id);
  }
}

function pushTombstones(local: Database.Database, shared: Database.Database, now: number): void {
  for (const r of readTombstones(local)) {
    if (SHARED_TOMBSTONE_TABLES.includes(r.table_name)) writeTombstone(shared, r.table_name, r.row_id, r.deleted_at);
  }
  shared.prepare('DELETE FROM sync_tombstones WHERE deleted_at < ?').run(now - TOMBSTONE_TTL_SECONDS);
}

/** The local tombstones, plus the shared file's own for log entries. */
function loadTombstones(local: Database.Database, shared: Database.Database): TombstoneMap {
  const map: TombstoneMap = new Map();
  const add = ({ table_name, row_id, deleted_at }: TombstoneRow) => {
    let m = map.get(table_name);
    if (!m) { m = new Map<string, number>(); map.set(table_name, m); }
    m.set(row_id, Math.max(deleted_at, m.get(row_id) ?? 0));
  };
  readTombstones(local).forEach(add);
  readTombstones(shared).filter((r) => r.table_name === 'interaction_log_entries').forEach(add);
  return map;
}

/**
 * Applies active tombstones to this project's rows, and no others. Mutates the
 * passed map when a tombstone loses to a newer edit so later pull steps see
 * the same view as the database.
 */
function applyTombstonesLocal(local: Database.Database, projectId: string, tombstones: TombstoneMap): void {
  const dropTombstone = local.prepare('DELETE FROM sync_tombstones WHERE table_name = ? AND row_id = ?');
  const dropPushRecords = local.prepare('DELETE FROM sync_pushed WHERE table_name = ? AND row_id = ?');

  // The contact leaves the project. The contact itself, and what was logged
  // with it, stay in this vault.
  const getMembership = local.prepare('SELECT updated_at FROM project_memberships WHERE id = ? AND project_id = ?');
  const deleteMembership = local.prepare('DELETE FROM project_memberships WHERE id = ?');
  for (const [id, deletedAt] of tombstones.get('project_memberships') ?? []) {
    const row = getMembership.get(id, projectId) as { updated_at: number } | undefined;
    if (!row) continue;
    if (row.updated_at > deletedAt) {
      // Edit is newer than the delete — the row survives everywhere.
      dropTombstone.run('project_memberships', id);
      tombstones.get('project_memberships')!.delete(id);
    } else {
      deleteMembership.run(id);
      dropPushRecords.run('project_memberships', id);
    }
  }

  // A log entry filed only under this project is deleted. One that is also
  // filed under another project just stops being filed under this one.
  const getEntry = local.prepare(`
    SELECT ile.updated_at, SUM(pm.project_id = ?) AS here, SUM(pm.project_id != ?) AS elsewhere
    FROM interaction_log_entries ile
    JOIN interaction_projects ip ON ip.interaction_id = ile.id
    JOIN project_memberships pm ON pm.id = ip.membership_id
    WHERE ile.id = ? GROUP BY ile.id`);
  const unfileEntry = local.prepare(`
    DELETE FROM interaction_projects WHERE interaction_id = ?
      AND membership_id IN (SELECT id FROM project_memberships WHERE project_id = ?)`);
  const deleteEntry = local.prepare('DELETE FROM interaction_log_entries WHERE id = ?');
  for (const [id, deletedAt] of tombstones.get('interaction_log_entries') ?? []) {
    const row = getEntry.get(projectId, projectId, id) as { updated_at: number; here: number; elsewhere: number } | undefined;
    if (!row || row.here === 0) continue;
    if (row.updated_at > deletedAt) {
      dropTombstone.run('interaction_log_entries', id);
      tombstones.get('interaction_log_entries')!.delete(id);
    } else if (row.elsewhere > 0) {
      unfileEntry.run(id, projectId);
    } else {
      deleteEntry.run(id);
      dropPushRecords.run('interaction_log_entries', id);
      writeTombstone(local, 'interaction_log_entries', id, deletedAt);
    }
  }
}

/**
 * Deletes shared rows covered by an active tombstone. When the shared row
 * is newer than the tombstone the row is left in place — the pull side resolves
 * that case by dropping the tombstone and re-pulling the row.
 */
function applyTombstonesShared(shared: Database.Database, tombstones: TombstoneMap): void {
  for (const [table, changedAt] of [
    ['project_memberships', 'updated_at'], ['membership_shared_tags', 'created_at'], ['interaction_log_entries', 'updated_at'],
  ] as const) {
    const del = shared.prepare(`DELETE FROM "${table}" WHERE id = ? AND ${changedAt} <= ?`);
    for (const [rowId, deletedAt] of tombstones.get(table) ?? []) del.run(rowId, deletedAt);
  }
}

/**
 * Removes contacts that are not in the project, with everything that hangs off
 * them, and log entries no longer filed under any membership. Contacts and their
 * memberships are always pushed in one transaction, so one without the other
 * means it was taken out of the project. Also run when an older shared file is
 * upgraded (shared-db.ts).
 */
export function removeNonMembersShared(shared: Database.Database): void {
  shared.prepare('DELETE FROM contacts WHERE id NOT IN (SELECT contact_id FROM project_memberships)').run();
  shared.prepare('DELETE FROM interaction_log_entries WHERE id NOT IN (SELECT interaction_id FROM interaction_projects)').run();
}

// Returns true when the tombstone should suppress a row with the given
// updated_at (delete wins on ties). Mutating cleanup happens at the call sites.
function tombstoneWins(deletedAt: number | undefined, updatedAt: number): boolean {
  return deletedAt !== undefined && deletedAt >= updatedAt;
}

// ---------------------------------------------------------------------------
// Pull helpers
// ---------------------------------------------------------------------------

// Rename a local contact's primary key from fromId to toId, remapping every FK table.
// Used when a shared contact is discovered to match a local contact that was created
// under a different UUID — adopting the shared UUID eliminates the push-side duplicate.
function adoptSharedUuid(local: Database.Database, fromId: string, toId: string): void {
  const c = local.prepare('SELECT * FROM contacts WHERE id = ?').get(fromId) as {
    name: string; organization: string | null; title: string | null; dob: string | null;
    notes: string | null; default_membership_id: string | null; created_at: number; updated_at: number;
  };
  local
    .prepare(
      'INSERT INTO contacts (id, name, organization, title, dob, notes, default_membership_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(toId, c.name, c.organization, c.title ?? null, c.dob ?? null, c.notes, c.default_membership_id ?? null, c.created_at, c.updated_at);
  // Remap every table with a FK pointing at contacts — derived at runtime so new tables are never missed.
  const allTableNames = (local.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
  for (const table of allTableNames) {
    if (table === 'dedup_dismissed_pairs') continue; // handled below
    const fks = local.prepare(`PRAGMA foreign_key_list("${table}")`).all() as { from: string; table: string }[];
    for (const fk of fks.filter((f) => f.table === 'contacts')) {
      local.prepare(`UPDATE "${table}" SET "${fk.from}" = ? WHERE "${fk.from}" = ?`).run(toId, fromId);
    }
  }
  // dedup_dismissed_pairs has two separate contact FK columns — remap before delete
  const dedupRows = local
    .prepare('SELECT contact_a_id, contact_b_id, dismissed_at FROM dedup_dismissed_pairs WHERE contact_a_id = ? OR contact_b_id = ?')
    .all(fromId, fromId) as { contact_a_id: string; contact_b_id: string; dismissed_at: number }[];
  for (const row of dedupRows) {
    const rawA = row.contact_a_id === fromId ? toId : row.contact_a_id;
    const rawB = row.contact_b_id === fromId ? toId : row.contact_b_id;
    local.prepare('DELETE FROM dedup_dismissed_pairs WHERE contact_a_id = ? AND contact_b_id = ?').run(row.contact_a_id, row.contact_b_id);
    if (rawA === rawB) continue; // self-pair after remap — discard
    const [a, b] = rawA < rawB ? [rawA, rawB] : [rawB, rawA];
    local.prepare('INSERT OR IGNORE INTO dedup_dismissed_pairs (contact_a_id, contact_b_id, dismissed_at) VALUES (?, ?, ?)').run(a, b, row.dismissed_at);
  }
  // Push records for the abandoned UUID are meaningless; the adopted UUID's
  // records are cleared by the caller so the merged contact re-pushes everywhere.
  local.prepare("DELETE FROM sync_pushed WHERE table_name = 'contacts' AND row_id = ?").run(fromId);
  local.prepare('DELETE FROM contacts WHERE id = ?').run(fromId);
}

function pullContacts(local: Database.Database, shared: Database.Database, tombstones: TombstoneMap): void {
  // Only contacts that are in the project: one without a membership was removed from it.
  const sharedContacts = shared.prepare(
    `SELECT c.id, c.name, c.organization, c.title, c.dob, c.created_at, c.updated_at,
            pm.id AS membership_id, pm.updated_at AS membership_updated_at
     FROM contacts c JOIN project_memberships pm ON pm.contact_id = c.id`,
  ).all() as {
    id: string;
    name: string;
    organization: string | null;
    title: string | null;
    dob: string | null;
    created_at: number;
    updated_at: number;
    membership_id: string;
    membership_updated_at: number;
  }[];

  const localMap = new Map<string, number>(
    (local.prepare('SELECT id, updated_at FROM contacts').all() as { id: string; updated_at: number }[])
      .map((r) => [r.id, r.updated_at]),
  );

  const membershipTombstones = tombstones.get('project_memberships') ?? new Map<string, number>();
  // Clearing a contact's push records marks it dirty for every project, so the
  // merged union propagates everywhere (this replaces the old synced_at = 0 trick).
  const markDirty = local.prepare("DELETE FROM sync_pushed WHERE table_name = 'contacts' AND row_id = ?");

  // Identity indexes: email/phone → Set of local contact_ids.
  // Using a Set per key so that if two local contacts share an identifier, both are
  // collected into candidateIds — keeping the candidateIds.size === 1 guard accurate.
  const localEmailToId = new Map<string, Set<string>>();
  for (const { email, contact_id } of local.prepare('SELECT email, contact_id FROM contact_emails').all() as { email: string; contact_id: string }[]) {
    const s = localEmailToId.get(email) ?? new Set<string>();
    s.add(contact_id);
    localEmailToId.set(email, s);
  }
  const localPhoneToId = new Map<string, Set<string>>();
  for (const { phone, contact_id } of local.prepare('SELECT phone, contact_id FROM contact_phones').all() as { phone: string; contact_id: string }[]) {
    const s = localPhoneToId.get(phone) ?? new Set<string>();
    s.add(contact_id);
    localPhoneToId.set(phone, s);
  }

  // Guard against two shared contacts both matching the same local contact.
  const adoptedIds = new Set<string>();

  for (const sc of sharedContacts) {
    // Taken out of the project: don't bring it back (pullMemberships applies the same test).
    if (tombstoneWins(membershipTombstones.get(sc.membership_id), sc.membership_updated_at)) continue;

    const localUpdatedAt = localMap.get(sc.id);

    if (localUpdatedAt !== undefined) {
      // Contact already exists by ID — normal LWW path
      if (sc.updated_at > localUpdatedAt) {
        local
          .prepare(
            `INSERT INTO contacts (id, name, organization, title, dob, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name, organization = excluded.organization,
               title = excluded.title, dob = excluded.dob,
               updated_at = excluded.updated_at`,
          )
          .run(sc.id, sc.name, sc.organization, sc.title ?? null, sc.dob ?? null, sc.created_at, sc.updated_at);

        mergeSubTablesFromShared(local, shared, sc.id, tombstones);
        markDirty.run(sc.id);
      }
    } else {
      // No local contact with this UUID — check for an identity match by email/phone
      const sharedEmails = shared
        .prepare('SELECT email FROM contact_emails WHERE contact_id = ?')
        .all(sc.id) as { email: string }[];
      const sharedPhones = shared
        .prepare('SELECT phone FROM contact_phones WHERE contact_id = ?')
        .all(sc.id) as { phone: string }[];

      // Collect all candidate local IDs matching any shared email/phone, plus a
      // separate set for email matches only. Phone numbers aren't personal identifiers
      // (office landline, family phone), so a phone-only match must never trigger
      // adoption on its own — but it still counts toward the ambiguity check below,
      // so a phone match against a *different* contact than the email match still
      // blocks adoption instead of being silently dropped.
      const candidateIds = new Set<string>();
      const emailMatchedIds = new Set<string>();
      for (const { email } of sharedEmails) {
        const found = localEmailToId.get(email);
        if (found) for (const id of found) {
          candidateIds.add(id);
          emailMatchedIds.add(id);
        }
      }
      for (const { phone } of sharedPhones) {
        const found = localPhoneToId.get(phone);
        if (found) for (const id of found) candidateIds.add(id);
      }
      // Only adopt when signals converge on exactly one local contact AND that
      // contact was matched by email (a phone-only match is never sufficient).
      const soleCandidate = candidateIds.size === 1 ? [...candidateIds][0] : undefined;
      const matchedLocalId = soleCandidate && emailMatchedIds.has(soleCandidate) ? soleCandidate : undefined;

      if (matchedLocalId && !adoptedIds.has(matchedLocalId)) {
        // Adopt the shared UUID so both sides agree on one primary key.
        // This prevents pushContacts from inserting a second contact row in the shared DB.
        adoptSharedUuid(local, matchedLocalId, sc.id);
        // Store both: the old local UUID (guards stale identity-index entries) and
        // the new shared UUID (guards updated identity-index entries after adoption).
        adoptedIds.add(matchedLocalId);
        adoptedIds.add(sc.id);

        const matchedUpdatedAt = localMap.get(matchedLocalId) ?? 0;
        if (sc.updated_at > matchedUpdatedAt) {
          local
            .prepare(
              `UPDATE contacts SET name = ?, organization = ?, title = ?, dob = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(sc.name, sc.organization, sc.title ?? null, sc.dob ?? null, sc.updated_at, sc.id);
        }
        mergeSubTablesFromShared(local, shared, sc.id, tombstones);
        markDirty.run(sc.id);
      } else {
        // Genuinely new contact (or ambiguous multi-match / already-adopted local contact)
        local
          .prepare(
            `INSERT INTO contacts (id, name, organization, title, dob, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name, organization = excluded.organization,
               title = excluded.title, dob = excluded.dob,
               updated_at = excluded.updated_at`,
          )
          .run(sc.id, sc.name, sc.organization, sc.title ?? null, sc.dob ?? null, sc.created_at, sc.updated_at);

        mergeSubTablesFromShared(local, shared, sc.id, tombstones);
        markDirty.run(sc.id);
      }

      // Keep identity indexes current so later iterations in this sync see updated state
      for (const { email } of (local.prepare('SELECT email FROM contact_emails WHERE contact_id = ?').all(sc.id) as { email: string }[])) {
        const s = localEmailToId.get(email) ?? new Set<string>();
        s.add(sc.id);
        localEmailToId.set(email, s);
      }
      for (const { phone } of (local.prepare('SELECT phone FROM contact_phones WHERE contact_id = ?').all(sc.id) as { phone: string }[])) {
        const s = localPhoneToId.get(phone) ?? new Set<string>();
        s.add(sc.id);
        localPhoneToId.set(phone, s);
      }
    }
  }
}

function mergeSubTablesFromShared(
  local: Database.Database,
  shared: Database.Database,
  contactId: string,
  tombstones: TombstoneMap,
): void {
  // Sub-table merge strategy: union of shared rows + local-only rows (rows that
  // exist locally but not in shared). Local-only rows whose IDs appear in the local
  // tombstone table are excluded so that explicit deletions propagate across clients.
  //
  // ── Emails ────────────────────────────────────────────────────────────────
  // Stored emails are already normalised (lowercased, trimmed) — compare directly.
  const sharedEmails = shared
    .prepare('SELECT * FROM contact_emails WHERE contact_id = ? ORDER BY sort_order')
    .all(contactId) as { id: string; email: string; label: string | null; sort_order: number; created_at: number }[];
  const localEmails = local
    .prepare('SELECT * FROM contact_emails WHERE contact_id = ? ORDER BY sort_order')
    .all(contactId) as { id: string; email: string; label: string | null; sort_order: number; created_at: number }[];

  const emailTombstones = tombstones.get('contact_emails') ?? new Map<string, number>();
  const filteredSharedEmails = sharedEmails.filter((e) => !emailTombstones.has(e.id));
  const sharedEmailValues = new Set(filteredSharedEmails.map((e) => e.email));
  const localOnlyEmails = localEmails.filter((e) => !sharedEmailValues.has(e.email) && !emailTombstones.has(e.id));

  // Merge and sort by insertion time so rows appear in the order they were added.
  const mergedEmails = [...filteredSharedEmails, ...localOnlyEmails].sort((a, b) => a.created_at - b.created_at);

  local.prepare('DELETE FROM contact_emails WHERE contact_id = ?').run(contactId);
  mergedEmails.forEach((e, i) => {
    local
      .prepare('INSERT INTO contact_emails (id, contact_id, email, label, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(e.id, contactId, e.email, e.label, i, e.created_at);
  });

  // ── Phones ────────────────────────────────────────────────────────────────
  // Stored phones are already normalised on save — compare stored values directly.
  const sharedPhones = shared
    .prepare('SELECT * FROM contact_phones WHERE contact_id = ? ORDER BY sort_order')
    .all(contactId) as { id: string; phone: string; label: string | null; sort_order: number; created_at: number }[];
  const localPhones = local
    .prepare('SELECT * FROM contact_phones WHERE contact_id = ? ORDER BY sort_order')
    .all(contactId) as { id: string; phone: string; label: string | null; sort_order: number; created_at: number }[];

  const phoneTombstones = tombstones.get('contact_phones') ?? new Map<string, number>();
  const filteredSharedPhones = sharedPhones.filter((p) => !phoneTombstones.has(p.id));
  const sharedPhoneValues = new Set(filteredSharedPhones.map((p) => p.phone));
  const localOnlyPhones = localPhones.filter((p) => !sharedPhoneValues.has(p.phone) && !phoneTombstones.has(p.id));

  const mergedPhones = [...filteredSharedPhones, ...localOnlyPhones].sort((a, b) => a.created_at - b.created_at);

  local.prepare('DELETE FROM contact_phones WHERE contact_id = ?').run(contactId);
  mergedPhones.forEach((p, i) => {
    local
      .prepare('INSERT INTO contact_phones (id, contact_id, phone, label, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(p.id, contactId, p.phone, p.label, i, p.created_at);
  });

  // ── Links ─────────────────────────────────────────────────────────────────
  // wayback_url is local-only — snapshot it before DELETE and restore after.
  const sharedLinks = shared
    .prepare('SELECT * FROM contact_links WHERE contact_id = ? ORDER BY sort_order')
    .all(contactId) as { id: string; type: string; label: string | null; url: string; sort_order: number; created_at: number }[];
  const localLinks = local
    .prepare('SELECT id, type, label, url, wayback_url, sort_order, created_at FROM contact_links WHERE contact_id = ? ORDER BY sort_order')
    .all(contactId) as { id: string; type: string; label: string | null; url: string; wayback_url: string | null; sort_order: number; created_at: number }[];

  const localWaybacks = new Map(localLinks.filter((l) => l.wayback_url).map((l) => [l.url.trim(), l.wayback_url]));
  const linkTombstones = tombstones.get('contact_links') ?? new Map<string, number>();
  const filteredSharedLinks = sharedLinks.filter((l) => !linkTombstones.has(l.id));
  const sharedUrlValues = new Set(filteredSharedLinks.map((l) => l.url.trim()));
  const localOnlyLinks = localLinks.filter((l) => !sharedUrlValues.has(l.url.trim()) && !linkTombstones.has(l.id));

  // Build merged set: shared rows (with wayback_url restored) + local-only rows, sorted by created_at.
  const mergedLinks = [
    ...filteredSharedLinks.map((l) => ({ ...l, wayback_url: localWaybacks.get(l.url.trim()) ?? null })),
    ...localOnlyLinks,
  ].sort((a, b) => a.created_at - b.created_at);

  local.prepare('DELETE FROM contact_links WHERE contact_id = ?').run(contactId);
  mergedLinks.forEach((l, i) => {
    local
      .prepare('INSERT INTO contact_links (id, contact_id, type, label, url, wayback_url, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(l.id, contactId, l.type, l.label, l.url, l.wayback_url, i, l.created_at);
  });

  // ── Handles ───────────────────────────────────────────────────────────────
  const sharedHandles = shared
    .prepare('SELECT * FROM contact_handles WHERE contact_id = ? ORDER BY sort_order')
    .all(contactId) as { id: string; type: string; handle: string; sort_order: number; created_at: number }[];
  const localHandles = local
    .prepare('SELECT * FROM contact_handles WHERE contact_id = ? ORDER BY sort_order')
    .all(contactId) as { id: string; type: string; handle: string; sort_order: number; created_at: number }[];

  const handleTombstones = tombstones.get('contact_handles') ?? new Map<string, number>();
  const filteredSharedHandles = sharedHandles.filter((h) => !handleTombstones.has(h.id));
  const sharedHandleKeys = new Set(filteredSharedHandles.map((h) => `${h.type}:${h.handle}`));
  const localOnlyHandles = localHandles.filter((h) => !sharedHandleKeys.has(`${h.type}:${h.handle}`) && !handleTombstones.has(h.id));

  const mergedHandles = [...filteredSharedHandles, ...localOnlyHandles].sort((a, b) => a.created_at - b.created_at);

  local.prepare('DELETE FROM contact_handles WHERE contact_id = ?').run(contactId);
  mergedHandles.forEach((h, i) => {
    local
      .prepare('INSERT INTO contact_handles (id, contact_id, type, handle, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(h.id, contactId, h.type, h.handle, i, h.created_at);
  });

  // ── Alert RSS ──────────────────────────────────────────────────────────────
  // Same additive union strategy as emails/phones/links/handles: preserve local-only
  // RSS feeds that haven't been pushed to shared yet.
  const sharedRss = shared
    .prepare('SELECT * FROM contact_alert_rss WHERE contact_id = ?')
    .all(contactId) as { id: string; rss_url: string; last_polled_at: number | null; is_invalid: number }[];
  const localRss = local
    .prepare('SELECT * FROM contact_alert_rss WHERE contact_id = ?')
    .all(contactId) as { id: string; rss_url: string; last_polled_at: number | null; is_invalid: number }[];

  const sharedRssUrls = new Set(sharedRss.map((r) => r.rss_url));
  const localOnlyRss = localRss.filter((r) => !sharedRssUrls.has(r.rss_url));
  const mergedRss = [...sharedRss, ...localOnlyRss];

  local.prepare('DELETE FROM contact_alert_rss WHERE contact_id = ?').run(contactId);
  for (const rss of mergedRss) {
    local
      .prepare(
        'INSERT INTO contact_alert_rss (id, contact_id, rss_url, last_polled_at, is_invalid) VALUES (?, ?, ?, ?, ?)',
      )
      .run(rss.id, contactId, rss.rss_url, rss.last_polled_at, rss.is_invalid);
  }
}

function pullMemberships(
  local: Database.Database,
  shared: Database.Database,
  projectId: string,
  now: number,
  tombstones: TombstoneMap,
): void {
  const CONFLICT_WINDOW_SECS = 24 * 3600;

  // The shared file is a single-project file — project_memberships has no
  // project_id column; all rows belong to the one project.
  const sharedMemberships = shared.prepare('SELECT id, contact_id, reporter_email, reporter_name, theme, priority, status, first_outreach_at, created_at, updated_at FROM project_memberships').all() as {
    id: string;
    contact_id: string;
    reporter_email: string;
    reporter_name: string;
    theme: string | null;
    priority: string | null;
    status: string | null;
    first_outreach_at: number | null;
    created_at: number;
    updated_at: number;
  }[];

  const localMembershipMap = new Map<string, { updated_at: number; reporter_email: string; reporter_assigned_at: number | null }>(
    (local.prepare('SELECT id, updated_at, reporter_email, reporter_assigned_at FROM project_memberships WHERE project_id = ?').all(projectId) as { id: string; updated_at: number; reporter_email: string; reporter_assigned_at: number | null }[])
      .map((r) => [r.id, r]),
  );

  const existingReporterEmails = new Set<string>(
    (local.prepare('SELECT email FROM project_reporters WHERE project_id = ?').all(projectId) as { email: string }[])
      .map((r) => r.email),
  );

  const membershipTombstones = tombstones.get('project_memberships') ?? new Map<string, number>();
  const dropTombstone = local.prepare("DELETE FROM sync_tombstones WHERE table_name = 'project_memberships' AND row_id = ?");
  // Pulled memberships are stamped as pushed so they don't echo straight back.
  const stampPushed = local.prepare(
    "INSERT OR REPLACE INTO sync_pushed (project_id, table_name, row_id, pushed_at) VALUES (?, 'project_memberships', ?, ?)",
  );

  for (const sm of sharedMemberships) {
    // Membership deleted locally (or on another client): tombstone wins unless
    // the shared membership was edited after the delete.
    const deletedAt = membershipTombstones.get(sm.id);
    if (deletedAt !== undefined) {
      if (tombstoneWins(deletedAt, sm.updated_at)) continue;
      dropTombstone.run(sm.id);
      membershipTombstones.delete(sm.id);
    }
    // Skip rather than violate the FK if the contact isn't here.
    if (!local.prepare('SELECT 1 FROM contacts WHERE id = ?').get(sm.contact_id)) continue;

    const lm = localMembershipMap.get(sm.id);

    if (!lm || sm.updated_at > lm.updated_at) {
      // Guard: if there's already a membership for this (contact, project) under a different id
      // (can happen when adoptSharedUuid renamed a local contact to the shared UUID), save its
      // children, delete it, then INSERT sm.id so the re-attach below satisfies FK constraints.
      const conflicting = local
        .prepare('SELECT id FROM project_memberships WHERE contact_id = ? AND project_id = ? AND id != ?')
        .get(sm.contact_id, projectId, sm.id) as { id: string } | undefined;

      type MemberReporter = { id: string; reporter_email: string; reporter_name: string };
      type SavedReminder = { id: string; contact_id: string; project_id: string; due_date: number; note: string | null; is_auto_outreach: number; created_at: number; completed_at: number | null; last_notified_at: number | null };
      let savedLogEntryIds: string[] = [];
      let savedReporters: MemberReporter[] = [];
      let savedReminders: SavedReminder[] = [];
      let savedNote: SharedNoteRow | undefined;
      let savedTags: SharedTagRow[] = [];

      if (conflicting) {
        // Read children before the CASCADE delete removes them.
        // Log entries themselves survive (contact_id FK); only interaction_projects rows are cascade-deleted.
        savedLogEntryIds = (local.prepare('SELECT interaction_id FROM interaction_projects WHERE membership_id = ?').all(conflicting.id) as { interaction_id: string }[]).map((r) => r.interaction_id);
        savedReporters = local.prepare('SELECT id, reporter_email, reporter_name FROM membership_reporters WHERE membership_id = ?').all(conflicting.id) as MemberReporter[];
        savedReminders = local.prepare('SELECT id, contact_id, project_id, due_date, note, is_auto_outreach, created_at, completed_at, last_notified_at FROM reminders WHERE membership_id = ?').all(conflicting.id) as SavedReminder[];
        savedNote = local.prepare('SELECT * FROM membership_shared_notes WHERE membership_id = ?').get(conflicting.id) as SharedNoteRow | undefined;
        savedTags = local.prepare('SELECT * FROM membership_shared_tags WHERE membership_id = ?').all(conflicting.id) as SharedTagRow[];
        local.prepare('DELETE FROM project_memberships WHERE id = ?').run(conflicting.id);
      }

      const reporterChanging = lm && lm.reporter_email !== sm.reporter_email;
      const recentlyAssigned = lm?.reporter_assigned_at && (now - lm.reporter_assigned_at) < CONFLICT_WINDOW_SECS;
      const hasConflict = reporterChanging && recentlyAssigned ? 1 : 0;

      local
        .prepare(
          `INSERT INTO project_memberships
             (id, contact_id, project_id, reporter_email, reporter_name, theme, priority,
              status, first_outreach_at, created_at, updated_at, reporter_conflict)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             reporter_email = excluded.reporter_email, reporter_name = excluded.reporter_name,
             theme = excluded.theme, priority = excluded.priority, status = excluded.status,
             first_outreach_at = excluded.first_outreach_at,
             updated_at = excluded.updated_at,
             reporter_conflict = CASE WHEN excluded.reporter_conflict = 1 THEN 1 ELSE reporter_conflict END`,
        )
        .run(
          sm.id,
          sm.contact_id,
          projectId,
          sm.reporter_email,
          sm.reporter_name,
          sm.theme,
          sm.priority,
          sm.status,
          sm.first_outreach_at,
          sm.created_at,
          sm.updated_at,
          hasConflict,
        );
      stampPushed.run(projectId, sm.id, now);

      // Re-attach children that were cascade-deleted with conflicting membership
      if (conflicting) {
        for (const entryId of savedLogEntryIds) {
          local.prepare('INSERT OR IGNORE INTO interaction_projects (interaction_id, membership_id) VALUES (?, ?)').run(entryId, sm.id);
        }
        for (const mr of savedReporters) {
          local.prepare('INSERT OR IGNORE INTO membership_reporters (id, membership_id, reporter_email, reporter_name) VALUES (?, ?, ?, ?)').run(mr.id, sm.id, mr.reporter_email, mr.reporter_name);
        }
        if (savedNote) saveNoteIfNewer(local, { ...savedNote, membership_id: sm.id });
        for (const t of savedTags) {
          local.prepare('INSERT OR IGNORE INTO membership_shared_tags (id, membership_id, tag, created_at) VALUES (?, ?, ?, ?)').run(t.id, sm.id, t.tag, t.created_at);
        }
        for (const r of savedReminders) {
          local.prepare('INSERT OR IGNORE INTO reminders (id, contact_id, project_id, membership_id, due_date, note, is_auto_outreach, created_at, completed_at, last_notified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(r.id, r.contact_id, r.project_id, sm.id, r.due_date, r.note, r.is_auto_outreach, r.created_at, r.completed_at, r.last_notified_at);
        }
      }
    }

    if (!existingReporterEmails.has(sm.reporter_email)) {
      local
        .prepare(
          'INSERT OR IGNORE INTO project_reporters (id, project_id, name, email, is_self) VALUES (?, ?, ?, ?, 0)',
        )
        .run(uuidv4(), projectId, sm.reporter_name, sm.reporter_email);
      existingReporterEmails.add(sm.reporter_email);
    }
  }
}

interface SharedNoteRow { membership_id: string; body: string; reporter_name: string; updated_at: number }
interface SharedTagRow { id: string; membership_id: string; tag: string; created_at: number }

function saveNoteIfNewer(db: Database.Database, n: SharedNoteRow): void {
  db.prepare(
    `INSERT INTO membership_shared_notes (membership_id, body, reporter_name, updated_at)
     VALUES (@membership_id, @body, @reporter_name, @updated_at)
     ON CONFLICT(membership_id) DO UPDATE SET
       body = excluded.body, reporter_name = excluded.reporter_name, updated_at = excluded.updated_at
     WHERE excluded.updated_at > updated_at`,
  ).run(n);
}

function pullSharedNotesAndTags(
  local: Database.Database,
  shared: Database.Database,
  projectId: string,
  tombstones: TombstoneMap,
): void {
  const inProject = new Set(
    local.prepare('SELECT id FROM project_memberships WHERE project_id = ?').pluck().all(projectId) as string[],
  );
  for (const n of shared.prepare('SELECT * FROM membership_shared_notes').all() as SharedNoteRow[]) {
    if (inProject.has(n.membership_id)) saveNoteIfNewer(local, n);
  }

  const deleted = tombstones.get('membership_shared_tags') ?? new Map<string, number>();
  const getTag = local.prepare('SELECT * FROM membership_shared_tags WHERE id = ?');
  const deleteTag = local.prepare('DELETE FROM membership_shared_tags WHERE id = ?');
  for (const id of deleted.keys()) {
    const t = getTag.get(id) as SharedTagRow | undefined;
    if (t && inProject.has(t.membership_id)) deleteTag.run(id);
  }
  // When two reporters add the same tag, both end up with the shared file's id for it,
  // so either of them can remove it.
  const saveTag = local.prepare(
    `INSERT INTO membership_shared_tags (id, membership_id, tag, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT DO UPDATE SET id = excluded.id, created_at = excluded.created_at`,
  );
  for (const t of shared.prepare('SELECT * FROM membership_shared_tags').all() as SharedTagRow[]) {
    if (!inProject.has(t.membership_id) || deleted.has(t.id)) continue;
    saveTag.run(t.id, t.membership_id, t.tag, t.created_at);
  }
}

function pushSharedNotesAndTags(local: Database.Database, shared: Database.Database, projectId: string): void {
  const inShared = new Set(shared.prepare('SELECT id FROM project_memberships').pluck().all() as string[]);
  const rows = <T extends { membership_id: string }>(table: string) => (local
    .prepare(`SELECT t.* FROM "${table}" t JOIN project_memberships pm ON pm.id = t.membership_id WHERE pm.project_id = ?`)
    .all(projectId) as T[]).filter((r) => inShared.has(r.membership_id));

  for (const n of rows<SharedNoteRow>('membership_shared_notes')) saveNoteIfNewer(shared, n);
  const addTag = shared.prepare('INSERT OR IGNORE INTO membership_shared_tags (id, membership_id, tag, created_at) VALUES (?, ?, ?, ?)');
  for (const t of rows<SharedTagRow>('membership_shared_tags')) addTag.run(t.id, t.membership_id, t.tag, t.created_at);
}

function pullAppendOnly(
  local: Database.Database,
  shared: Database.Database,
  projectId: string,
): void {
  // Full-table scan with INSERT OR IGNORE — no watermarks. Rows land in the
  // shared file in sync order, not timestamp order (an offline client can
  // upload old rows long after newer ones exist locally), so any timestamp
  // cutoff can skip rows permanently. The scan is O(shared rows) per sync,
  // which is fine at this application's scale.

  // Only import mentions for contacts that are in this project.
  const localContactIds = memberContactIds(local, projectId);

  // Rows we pulled are stamped as pushed for this project so they don't echo
  // straight back on the next push. Stamp only on actual insert (changes > 0):
  // rows we already had keep whatever push state they carry.
  const stampMention = local.prepare(
    "INSERT OR REPLACE INTO sync_pushed (project_id, table_name, row_id, pushed_at) VALUES (?, 'contact_alert_mentions', ?, ?)",
  );
  const now = Math.floor(Date.now() / 1000);

  for (const sm of shared.prepare('SELECT * FROM contact_alert_mentions').all() as {
    id: string;
    contact_id: string;
    headline: string;
    source_url: string;
    published_at: number | null;
    fetched_at: number;
    guid: string;
  }[]) {
    if (!localContactIds.has(sm.contact_id)) continue;
    // seen/dismissed are per-user read state (issue #448) — never synced, so
    // pulled mentions always land locally as unseen regardless of the shared
    // row's state.
    const { changes } = local
      .prepare(
        `INSERT OR IGNORE INTO contact_alert_mentions
           (id, contact_id, headline, source_url, published_at, fetched_at, guid)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(sm.id, sm.contact_id, sm.headline, sm.source_url, sm.published_at, sm.fetched_at, sm.guid);
    if (changes > 0) stampMention.run(projectId, sm.id, now);
  }
}

/**
 * Pulls interaction_log_entries LWW by updated_at, mirroring pullMemberships.
 * Entries are no longer immutable (editing added updated_at) — this replaces
 * the old full-scan INSERT OR IGNORE pull. The full-scan property that makes
 * an offline client's old rows unskippable (#430) still holds: any entry not
 * yet known locally (localUpdatedAt === undefined) is pulled unconditionally,
 * regardless of its updated_at or how it compares to other rows.
 */
function pullInteractionLogEntries(
  local: Database.Database,
  shared: Database.Database,
  projectId: string,
  now: number,
  tombstones: TombstoneMap,
): void {
  const localContactIds = memberContactIds(local, projectId);

  const sharedEntries = shared
    .prepare('SELECT id, contact_id, reporter_email, reporter_name, body, created_at, updated_at FROM interaction_log_entries')
    .all() as {
    id: string; contact_id: string; reporter_email: string; reporter_name: string;
    body: string; created_at: number; updated_at: number;
  }[];

  const localMap = new Map<string, number>(
    (local.prepare('SELECT id, updated_at FROM interaction_log_entries').all() as { id: string; updated_at: number }[])
      .map((r) => [r.id, r.updated_at]),
  );

  const logTombstones = tombstones.get('interaction_log_entries') ?? new Map<string, number>();
  const dropTombstone = local.prepare("DELETE FROM sync_tombstones WHERE table_name = 'interaction_log_entries' AND row_id = ?");
  const stampPushed = local.prepare(
    "INSERT OR REPLACE INTO sync_pushed (project_id, table_name, row_id, pushed_at) VALUES (?, 'interaction_log_entries', ?, ?)",
  );

  const moveEntry = local.prepare(
    `UPDATE interaction_log_entries SET contact_id = ? WHERE id = ? AND contact_id != ?
       AND NOT EXISTS (
         SELECT 1 FROM interaction_projects ip JOIN project_memberships pm ON pm.id = ip.membership_id
         WHERE ip.interaction_id = interaction_log_entries.id AND pm.project_id != ?)`,
  );

  for (const se of sharedEntries) {
    if (!localContactIds.has(se.contact_id)) continue;

    // Deletion vs edit: the tombstone wins unless the shared row was edited
    // after the delete, in which case the edit revives the entry.
    const deletedAt = logTombstones.get(se.id);
    if (deletedAt !== undefined) {
      if (tombstoneWins(deletedAt, se.updated_at)) continue;
      dropTombstone.run(se.id);
      logTombstones.delete(se.id);
    }

    const localUpdatedAt = localMap.get(se.id);
    if (localUpdatedAt === undefined || se.updated_at > localUpdatedAt) {
      local
        .prepare(
          `INSERT INTO interaction_log_entries (id, contact_id, reporter_email, reporter_name, body, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             body = excluded.body, created_at = excluded.created_at, updated_at = excluded.updated_at`,
        )
        .run(se.id, se.contact_id, se.reporter_email, se.reporter_name, se.body, se.created_at, se.updated_at);
      // A collaborator merged two contacts, so the entry is now with the other
      // one. Leave it where it is if it's also filed under another project.
      moveEntry.run(se.contact_id, se.id, se.contact_id, projectId);
      stampPushed.run(projectId, se.id, now);
    }
  }

  // interaction_projects associations: still additive-only (a link is never
  // removed except via cascading delete of its interaction or membership), so
  // keep the simple guarded full-scan INSERT OR IGNORE.
  // Guard both FK targets: the entry may have been skipped above (non-member
  // contact or tombstoned) and the membership may be tombstoned/absent locally.
  const insertIp = local.prepare(
    `INSERT OR IGNORE INTO interaction_projects (interaction_id, membership_id)
     SELECT ?, ?
     WHERE EXISTS (SELECT 1 FROM interaction_log_entries WHERE id = ?)
       AND EXISTS (SELECT 1 FROM project_memberships WHERE id = ? AND project_id = ?)`,
  );
  for (const sip of shared.prepare('SELECT interaction_id, membership_id FROM interaction_projects').all() as {
    interaction_id: string;
    membership_id: string;
  }[]) {
    insertIp.run(sip.interaction_id, sip.membership_id, sip.interaction_id, sip.membership_id, projectId);
  }
}

// ---------------------------------------------------------------------------
// Push helpers
// ---------------------------------------------------------------------------

interface PushedContacts {
  pushed: string[];
  /** Contacts the shared file didn't have before this push, e.g. added back
   *  after being removed. Their log entries and mentions went with them, so
   *  those are sent again whatever the push records say. */
  added: Set<string>;
  /** Every member contact now in the shared file. */
  present: Set<string>;
}

function pushContacts(local: Database.Database, shared: Database.Database, projectId: string): PushedContacts {
  const result: PushedContacts = { pushed: [], added: new Set(), present: new Set() };
  const pushedAt = local
    .prepare('SELECT pushed_at FROM sync_pushed WHERE project_id = ? AND table_name = ? AND row_id = ?')
    .pluck();
  const inShared = shared.prepare('SELECT 1 FROM contacts WHERE id = ?');
  const members = local
    .prepare('SELECT id, contact_id, updated_at FROM project_memberships WHERE project_id = ?')
    .all(projectId) as { id: string; contact_id: string; updated_at: number }[];

  for (const { id: membershipId, contact_id: contactId, updated_at: membershipUpdatedAt } of members) {
    const lc = local.prepare('SELECT id, name, organization, title, dob, created_at, updated_at FROM contacts WHERE id = ?').get(contactId) as
      | {
          id: string;
          name: string;
          organization: string | null;
          title: string | null;
          dob: string | null;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!lc) continue;

    const isNew = !inShared.get(contactId);
    if (isNew) {
      // Never put a contact in the file without its membership.
      const sentAt = pushedAt.get(projectId, 'project_memberships', membershipId) as number | undefined;
      if (sentAt !== undefined && membershipUpdatedAt <= sentAt) continue;
      result.added.add(contactId);
    }
    result.present.add(contactId);

    const sentAt = pushedAt.get(projectId, 'contacts', contactId) as number | undefined;
    if (isNew || sentAt === undefined || lc.updated_at > sentAt) {
      shared
        .prepare(
          `INSERT INTO contacts (id, name, organization, title, dob, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name, organization = excluded.organization,
             title = excluded.title, dob = excluded.dob,
             updated_at = excluded.updated_at`,
        )
        .run(lc.id, lc.name, lc.organization, lc.title, lc.dob ?? null, lc.created_at, lc.updated_at);

      pushSubTablesToShared(local, shared, contactId);
      result.pushed.push(contactId);
    }
  }
  return result;
}

function pushSubTablesToShared(
  local: Database.Database,
  shared: Database.Database,
  contactId: string,
): void {
  shared.prepare('DELETE FROM contact_emails WHERE contact_id = ?').run(contactId);
  for (const e of local
    .prepare('SELECT * FROM contact_emails WHERE contact_id = ? ORDER BY sort_order')
    .all(contactId) as { id: string; email: string; label: string | null; sort_order: number; created_at: number }[]) {
    shared
      .prepare(
        'INSERT INTO contact_emails (id, contact_id, email, label, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(e.id, contactId, e.email, e.label, e.sort_order, e.created_at);
  }

  shared.prepare('DELETE FROM contact_phones WHERE contact_id = ?').run(contactId);
  for (const p of local
    .prepare('SELECT * FROM contact_phones WHERE contact_id = ? ORDER BY sort_order')
    .all(contactId) as { id: string; phone: string; label: string | null; sort_order: number; created_at: number }[]) {
    shared
      .prepare(
        'INSERT INTO contact_phones (id, contact_id, phone, label, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(p.id, contactId, p.phone, p.label, p.sort_order, p.created_at);
  }

  shared.prepare('DELETE FROM contact_links WHERE contact_id = ?').run(contactId);
  for (const l of local
    .prepare('SELECT * FROM contact_links WHERE contact_id = ? ORDER BY sort_order')
    .all(contactId) as {
    id: string;
    type: string;
    label: string | null;
    url: string;
    sort_order: number;
    created_at: number;
  }[]) {
    shared
      .prepare(
        'INSERT INTO contact_links (id, contact_id, type, label, url, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(l.id, contactId, l.type, l.label, l.url, l.sort_order, l.created_at);
  }

  shared.prepare('DELETE FROM contact_handles WHERE contact_id = ?').run(contactId);
  for (const h of local
    .prepare('SELECT * FROM contact_handles WHERE contact_id = ? ORDER BY sort_order')
    .all(contactId) as { id: string; type: string; handle: string; sort_order: number; created_at: number }[]) {
    shared
      .prepare(
        'INSERT INTO contact_handles (id, contact_id, type, handle, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(h.id, contactId, h.type, h.handle, h.sort_order, h.created_at);
  }

  shared.prepare('DELETE FROM contact_alert_rss WHERE contact_id = ?').run(contactId);
  const rssFeeds = local
    .prepare('SELECT * FROM contact_alert_rss WHERE contact_id = ?')
    .all(contactId) as { id: string; rss_url: string; last_polled_at: number | null; is_invalid: number }[];
  for (const rss of rssFeeds) {
    shared
      .prepare(
        'INSERT INTO contact_alert_rss (id, contact_id, rss_url, last_polled_at, is_invalid) VALUES (?, ?, ?, ?, ?)',
      )
      .run(rss.id, contactId, rss.rss_url, rss.last_polled_at, rss.is_invalid);
  }
}

function pushMemberships(
  local: Database.Database,
  shared: Database.Database,
  projectId: string,
): string[] {
  const pushed: string[] = [];
  const getPushRecord = local.prepare(
    "SELECT pushed_at FROM sync_pushed WHERE project_id = ? AND table_name = 'project_memberships' AND row_id = ?",
  );
  const memberships = local
    .prepare('SELECT * FROM project_memberships WHERE project_id = ?')
    .all(projectId) as {
    id: string;
    contact_id: string;
    reporter_email: string;
    reporter_name: string;
    theme: string | null;
    priority: string | null;
    status: string | null;
    first_outreach_at: number | null;
    created_at: number;
    updated_at: number;
  }[];

  for (const m of memberships) {
    const rec = getPushRecord.get(projectId, m.id) as { pushed_at: number } | undefined;
    if (!rec || m.updated_at > rec.pushed_at) {
      shared
        .prepare(
          `INSERT INTO project_memberships
             (id, contact_id, reporter_email, reporter_name, theme, priority, status,
              first_outreach_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             reporter_email = excluded.reporter_email, reporter_name = excluded.reporter_name,
             theme = excluded.theme, priority = excluded.priority, status = excluded.status,
             first_outreach_at = excluded.first_outreach_at, updated_at = excluded.updated_at`,
        )
        .run(
          m.id,
          m.contact_id,
          m.reporter_email,
          m.reporter_name,
          m.theme,
          m.priority,
          m.status,
          m.first_outreach_at,
          m.created_at,
          m.updated_at,
        );
      pushed.push(m.id);
    }
  }
  return pushed;
}

function pushAppendOnly(
  local: Database.Database,
  shared: Database.Database,
  projectId: string,
  contacts: PushedContacts,
): string[] {
  const contactIds = [...contacts.present];
  // SQLite's SQLITE_LIMIT_VARIABLE_NUMBER defaults to 999. Chunk large ID lists
  // to stay safely below that limit.
  const CHUNK = 500;

  const mentionIds: string[] = [];
  if (contactIds.length > 0) {
    // Alert mentions: rows with no push record for this project.
    for (let i = 0; i < contactIds.length; i += CHUNK) {
      const chunk = contactIds.slice(i, i + CHUNK);
      const cPlaceholders = chunk.map(() => '?').join(',');
      for (const m of local
        .prepare(
          `SELECT m.* FROM contact_alert_mentions m
           WHERE m.contact_id IN (${cPlaceholders})
             AND (m.contact_id IN (SELECT value FROM json_each(?)) OR NOT EXISTS (
               SELECT 1 FROM sync_pushed sp
               WHERE sp.project_id = ? AND sp.table_name = 'contact_alert_mentions' AND sp.row_id = m.id
             ))`,
        )
        .all(...chunk, JSON.stringify([...contacts.added]), projectId) as {
        id: string;
        contact_id: string;
        headline: string;
        source_url: string;
        published_at: number | null;
        fetched_at: number;
        guid: string;
      }[]) {
        // seen/dismissed are per-user read state (issue #448) — never pushed, so
        // the shared row always lands as unseen regardless of the local state.
        shared
          .prepare(
            `INSERT OR IGNORE INTO contact_alert_mentions
               (id, contact_id, headline, source_url, published_at, fetched_at, guid)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(m.id, m.contact_id, m.headline, m.source_url, m.published_at, m.fetched_at, m.guid);
        mentionIds.push(m.id);
      }
    }
  }

  return mentionIds;
}

/**
 * Pushes interaction_log_entries LWW by updated_at, mirroring pushMemberships.
 * Entries linked to this project's memberships are pushed when they have no
 * push record for this project, or their updated_at has advanced past it.
 */
function pushInteractionLogEntries(
  local: Database.Database,
  shared: Database.Database,
  projectId: string,
  contacts: PushedContacts,
): string[] {
  const membershipIds = (local
    .prepare('SELECT id, contact_id FROM project_memberships WHERE project_id = ?')
    .all(projectId) as { id: string; contact_id: string }[])
    .filter((m) => contacts.present.has(m.contact_id))
    .map((m) => m.id);
  const membershipIdSet = new Set(membershipIds);
  const CHUNK = 500;
  const logEntryIds: string[] = [];

  if (membershipIds.length === 0) return logEntryIds;

  const getPushRecord = local.prepare(
    "SELECT pushed_at FROM sync_pushed WHERE project_id = ? AND table_name = 'interaction_log_entries' AND row_id = ?",
  );
  const seenEntryIds = new Set<string>();
  for (let i = 0; i < membershipIds.length; i += CHUNK) {
    const chunk = membershipIds.slice(i, i + CHUNK);
    const mPlaceholders = chunk.map(() => '?').join(',');
    for (const e of local
      .prepare(
        // contact_id comes from the membership: after a merge elsewhere, an entry kept with
        // its old contact locally still belongs to the project's contact in the shared file.
        `SELECT DISTINCT ile.id, pm.contact_id, ile.reporter_email, ile.reporter_name, ile.body, ile.created_at, ile.updated_at
         FROM interaction_log_entries ile
         JOIN interaction_projects ip ON ip.interaction_id = ile.id
         JOIN project_memberships pm ON pm.id = ip.membership_id
         WHERE ip.membership_id IN (${mPlaceholders})`,
      )
      .all(...chunk) as {
      id: string;
      contact_id: string;
      reporter_email: string;
      reporter_name: string;
      body: string;
      created_at: number;
      updated_at: number;
    }[]) {
      // seenEntryIds prevents double-processing entries that appear across multiple
      // membership chunks. The interaction_projects loop below fetches all rows for
      // e.id (not just the current chunk), so the first encounter pushes everything
      // valid — later encounters are safe to skip entirely.
      if (seenEntryIds.has(e.id)) continue;
      seenEntryIds.add(e.id);

      const rec = getPushRecord.get(projectId, e.id) as { pushed_at: number } | undefined;
      if (rec && e.updated_at <= rec.pushed_at && !contacts.added.has(e.contact_id)) continue;

      shared
        .prepare(
          `INSERT INTO interaction_log_entries (id, contact_id, reporter_email, reporter_name, body, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET contact_id = excluded.contact_id,
             body = excluded.body, created_at = excluded.created_at, updated_at = excluded.updated_at`,
        )
        .run(e.id, e.contact_id, e.reporter_email, e.reporter_name, e.body, e.created_at, e.updated_at);
      // Only push interaction_projects rows referencing this project's memberships.
      // Rows pointing at other projects' memberships don't exist in this shared DB
      // and would cause FK violations.
      for (const ip of local
        .prepare('SELECT interaction_id, membership_id FROM interaction_projects WHERE interaction_id = ?')
        .all(e.id) as { interaction_id: string; membership_id: string }[]) {
        if (!membershipIdSet.has(ip.membership_id)) continue;
        shared
          .prepare('INSERT OR IGNORE INTO interaction_projects (interaction_id, membership_id) VALUES (?, ?)')
          .run(ip.interaction_id, ip.membership_id);
      }
      logEntryIds.push(e.id);
    }
  }

  return logEntryIds;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function memberContactIds(local: Database.Database, projectId: string): Set<string> {
  return new Set(
    local.prepare('SELECT contact_id FROM project_memberships WHERE project_id = ?').pluck().all(projectId) as string[],
  );
}

/** Writes a deletion tombstone. Callers must run this inside the same
 *  transaction as the DELETE itself so the two can never diverge. */
export function writeTombstone(db: Database.Database, tableName: string, rowId: string, deletedAt: number): void {
  db.prepare(
    `INSERT INTO sync_tombstones (table_name, row_id, deleted_at) VALUES (?, ?, ?)
     ON CONFLICT(table_name, row_id) DO UPDATE SET deleted_at = excluded.deleted_at
     WHERE excluded.deleted_at > deleted_at`,
  ).run(tableName, rowId, deletedAt);
}

/**
 * Records that a contact is leaving every shared project it's in, so that sync
 * takes it out of those shared files. Call before deleting the contact, in the
 * same transaction. Collaborators keep their own record of the contact.
 */
export function writeContactRemoval(db: Database.Database, contactId: string, deletedAt: number): void {
  const memberships = db.prepare(
    `SELECT pm.id FROM project_memberships pm JOIN projects p ON p.id = pm.project_id
     WHERE pm.contact_id = ? AND p.is_shared = 1`,
  ).pluck().all(contactId) as string[];
  for (const id of memberships) {
    writeTombstone(db, 'project_memberships', id, deletedAt);
    db.prepare("DELETE FROM sync_pushed WHERE table_name = 'project_memberships' AND row_id = ?").run(id);
  }
  db.prepare("DELETE FROM sync_pushed WHERE table_name = 'contacts' AND row_id = ?").run(contactId);
}
