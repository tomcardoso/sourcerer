import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation } from '../hooks/useMutation';
import { useUnsavedChanges, guardUnsaved, useCurrentUnsavedScope } from '../hooks/useUnsavedChanges';
import { useListboxKeyboard } from '../hooks/useListboxKeyboard';
import { fmtDateFull, dateStrToUnix, logDateToUnix, toDayKey } from '../utils/fmtDate';
import { useClickOutside } from '../hooks/useClickOutside';
import { CalendarPicker } from '../views/CalendarPicker';
import Button from '../shell/Button';
import { LogRow, LogAllModal, fmtReminderDate, sortReminders, fmtLogDate } from './logShared';
import LogProjectPicker from './LogProjectPicker';
import NotesSection from './NotesSection';
import TagsSection from './TagsSection';
import './ContactDetail.css';
import type {
  ContactDetail as ContactDetailType,
  ContactProject,
  InteractionLogEntry,
  Reminder,
  ScratchpadDraft,
  StatusOption,
  PriorityOption,
} from '@shared/types';

interface Props {
  contact: ContactDetailType;
  statusOptions: StatusOption[];
  priorityOptions: PriorityOption[];
  onMembershipUpdated: () => void;
  currentUser?: { email: string; firstName: string; lastName: string; outreachRemindersEnabled: boolean } | null;
}



const LOG_PREVIEW = 3;

// Labels from the default status seed. No UI exists yet to rename statuses, so
// these strings are stable in practice. If custom statuses land, this constant
// should move to a shared location or status_options should gain a system_key column.
const NOT_CONTACTED = 'Not yet contacted';
const TRIGGER_STATUSES = [NOT_CONTACTED, 'Contacted, no reply'];

function LogSection({
  contactName,
  membership,
  allProjects,
  membershipStatus,
  statusOptions,
  onStatusChange,
  onEntryAdded,
}: {
  contactName: string;
  membership: ContactProject;
  allProjects: ContactProject[];
  membershipStatus: string;
  statusOptions: StatusOption[];
  onStatusChange: (value: string) => Promise<void>;
  onEntryAdded?: () => void;
}) {
  const [entries, setEntries] = useState<InteractionLogEntry[]>([]);
  const [text, setText] = useState('');
  const [logDate, setLogDate] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [adding, setAdding] = useState(false);
  const [selectedMembershipIds, setSelectedMembershipIds] = useState<string[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [showStatusPrompt, setShowStatusPrompt] = useState(false);
  const [promptStatus, setPromptStatus] = useState('');
  const [updatingStatus, setUpdatingStatus] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setEntries([]);
    setText('');
    setLogDate('');
    setAdding(false);
    setShowStatusPrompt(false);
    setSelectedMembershipIds([membership.membership_id]);
    window.sourcerer.listInteractionLog(membership.membership_id).then((entries) => {
      if (!cancelled) setEntries(entries);
    });
    return () => { cancelled = true; };
  }, [membership.membership_id]);

  async function handleDelete(id: string) {
    await window.sourcerer.deleteInteractionLogEntry(id);
    setEntries((prev) => prev.filter((e) => e.id !== id));
    onEntryAdded?.();
  }

  async function handleEdit(id: string, body: string, createdAt: number) {
    const updated = await window.sourcerer.updateInteractionLogEntry(id, body, createdAt);
    setEntries((prev) => prev.map((e) => (e.id === id ? updated : e)).sort((a, b) => a.created_at - b.created_at));
    onEntryAdded?.();
  }

  async function handleSubmit(): Promise<boolean> {
    const body = text.trim();
    if (!body || !logDate) return false;
    setSubmitting(true);
    try {
      const createdAt = logDateToUnix(logDate);
      const extras = selectedMembershipIds.filter((id) => id !== membership.membership_id);
      const entry = await window.sourcerer.addInteractionLogEntry(membership.membership_id, body, createdAt, extras);
      setEntries((prev) => [...prev, entry].sort((a, b) => a.created_at - b.created_at));
      setText('');
      setLogDate('');
      setSelectedMembershipIds([membership.membership_id]);
      setAdding(false);
      onEntryAdded?.();
      if (TRIGGER_STATUSES.includes(membershipStatus)) {
        // Suggest the next step along: the status that follows the current one in the list
        // ("Not yet contacted" → "Contacted, no reply" → "In dialogue").
        const options = promptOptions(membershipStatus);
        const currentOrder = statusOptions.find((s) => s.label === membershipStatus)?.sort_order ?? -Infinity;
        const suggested = options.find((s) => s.sort_order > currentOrder) ?? options[0];
        if (suggested) {
          setPromptStatus(suggested.label);
          setShowStatusPrompt(true);
        }
      }
      return true;
    } catch {
      return false;
    } finally {
      setSubmitting(false);
    }
  }

  useUnsavedChanges(adding && text.trim() ? {
    label: `New interaction log entry for ${membership.name}`,
    save: handleSubmit,
  } : null);

  // Once an interaction is logged, the source has been contacted, so "Not yet contacted" is no
  // longer an answer, and the current status isn't a change. Everything else is offered,
  // including "Contacted, no reply" (e.g. after logging an unanswered email).
  function promptOptions(current: string): StatusOption[] {
    return statusOptions.filter((s) => s.label !== NOT_CONTACTED && s.label !== current);
  }

  async function handleStatusUpdate() {
    setUpdatingStatus(true);
    try {
      await onStatusChange(promptStatus);
      setShowStatusPrompt(false);
    } catch {
      setShowStatusPrompt(false);
    } finally {
      setUpdatingStatus(false);
    }
  }

  const today = new Date().toISOString().slice(0, 10);
  const preview = [...entries].reverse().slice(0, LOG_PREVIEW);

  return (
    <div className="pt-section">
      <div className="pt-reminders-header">
        <span className="pt-reminders-label">Interaction Log</span>
        <div className="pt-log-header-actions">
          {entries.length > 0 && (
            <Button variant="ghost" onClick={() => setShowAll(true)}>
              View all ({entries.length})
            </Button>
          )}
          {!adding && (
            <Button variant="ghost" onClick={() => { setLogDate(today); setAdding(true); }}>
              + Add
            </Button>
          )}
        </div>
      </div>

      {entries.length === 0 && !adding && (
        <p className="pt-reminders-empty">No entries yet.</p>
      )}

      {preview.map((e) => <LogRow key={e.id} entry={e} onDelete={handleDelete} onEdit={handleEdit} />)}

      {showStatusPrompt && (
        <div className="pt-status-prompt">
          <span className="pt-status-prompt-label">Update status?</span>
          <select
            className="pt-status-prompt-select"
            value={promptStatus}
            onChange={(e) => setPromptStatus(e.target.value)}
          >
            {promptOptions(membershipStatus)
              .map((s) => (
                <option key={s.id} value={s.label}>{s.label}</option>
              ))}
          </select>
          <button
            className="pt-status-prompt-update"
            onClick={handleStatusUpdate}
            disabled={updatingStatus}
          >
            {updatingStatus ? 'Updating…' : 'Update'}
          </button>
          <button className="pt-status-prompt-dismiss" onClick={() => setShowStatusPrompt(false)}>
            Dismiss
          </button>
        </div>
      )}

      {adding && (
        <div className="pt-log-compose pt-log-compose--global">
          <div className="pt-log-date-row">
            <CalendarPicker
              label="Select date"
              value={logDate}
              onChange={setLogDate}
              showYear
              maxDate={today}
            />
          </div>
          <textarea
            className="pt-log-input"
            placeholder="Log an interaction…"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={3}
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim() && logDate && !submitting) handleSubmit();
            }}
          />
          <div className="pt-log-projects">
            <LogProjectPicker
              projects={allProjects}
              selectedIds={selectedMembershipIds}
              onChange={setSelectedMembershipIds}
              lockedIds={[membership.membership_id]}
            />
          </div>
          <div className="pt-reminder-form-actions">
            <button className="pt-log-submit" onClick={handleSubmit} disabled={!text.trim() || !logDate || submitting}>
              {submitting ? 'Saving…' : 'Log'}
            </button>
            <button className="pt-reminder-cancel" onClick={() => { setAdding(false); setText(''); setLogDate(''); setSelectedMembershipIds([membership.membership_id]); }}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {showAll && <LogAllModal title={`Interaction Log — ${contactName}`} entries={entries} onDelete={handleDelete} onEdit={handleEdit} onClose={() => setShowAll(false)} />}
    </div>
  );
}

function ScratchpadSection({
  membership,
  contactId,
}: {
  membership: ContactProject;
  contactId: string;
}) {
  const [drafts, setDrafts] = useState<ScratchpadDraft[]>([]);
  const [draftEdits, setDraftEdits] = useState<Record<string, { label: string; body: string }>>({});
  const [editingIds, setEditingIds] = useState<Set<string>>(new Set());
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setDrafts([]);
    setDraftEdits({});
    setEditingIds(new Set());
    window.sourcerer.listScratchpad(contactId, membership.id).then((drafts) => {
      if (!cancelled) setDrafts(drafts);
    });
    return () => { cancelled = true; };
  }, [membership.id, contactId]);

  function getEdit(draft: ScratchpadDraft) {
    return draftEdits[draft.id] ?? { label: draft.label, body: draft.body };
  }

  function setEdit(id: string, patch: Partial<{ label: string; body: string }>) {
    const draft = drafts.find((d) => d.id === id)!;
    setDraftEdits((prev) => {
      const current = prev[id] ?? { label: draft.label, body: draft.body };
      return { ...prev, [id]: { ...current, ...patch } };
    });
  }

  function startEditing(id: string) {
    setEditingIds((prev) => new Set([...prev, id]));
  }

  function stopEditing(id: string) {
    setEditingIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }

  async function handleSave(draft: ScratchpadDraft): Promise<boolean> {
    setSaveError(null);
    const edit = getEdit(draft);
    try {
      const saved = await window.sourcerer.saveScratchpad({
        id: draft.id,
        contactId,
        projectId: membership.id,
        label: edit.label,
        body: edit.body,
      });
      setDrafts((prev) => prev.map((d) => (d.id === saved.id ? saved : d)));
      setDraftEdits((prev) => {
        const next = { ...prev };
        delete next[draft.id];
        return next;
      });
      stopEditing(draft.id);
      return true;
    } catch {
      setSaveError('Failed to save draft. Please try again.');
      return false;
    }
  }

  // One entry per draft being edited whose label or text differs from what's saved.
  const changedDrafts = drafts.filter((d) => {
    if (!editingIds.has(d.id)) return false;
    const e = draftEdits[d.id];
    return !!e && (e.label !== d.label || e.body !== d.body);
  });
  useUnsavedChanges(changedDrafts.length > 0 ? {
    label: changedDrafts.length === 1
      ? `Draft “${getEdit(changedDrafts[0]).label || 'Draft'}”`
      : `${changedDrafts.length} drafts`,
    save: async () => {
      for (const d of changedDrafts) {
        if (!(await handleSave(d))) return false;
      }
      return true;
    },
  } : null);

  async function handleNewDraft() {
    const draft = await window.sourcerer.saveScratchpad({
      contactId,
      projectId: membership.id,
      label: 'Draft',
      body: '',
    });
    setDrafts((prev) => [...prev, draft]);
    setEditingIds((prev) => new Set([...prev, draft.id]));
  }

  function handleDiscard(id: string) {
    setDraftEdits((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    stopEditing(id);
  }

  async function handleDelete(id: string) {
    await window.sourcerer.deleteScratchpad(id);
    setDrafts((prev) => prev.filter((d) => d.id !== id));
  }

  return (
    <div className="pt-section">
      <div className="pt-reminders-header">
        <span className="pt-reminders-label">Message Scratchpad</span>
        <Button variant="ghost" onClick={handleNewDraft}>
          + Add
        </Button>
      </div>
      {saveError && <p className="pt-draft-error">{saveError}</p>}
      {drafts.length === 0 && <p className="pt-reminders-empty">No drafts yet.</p>}
      {drafts.map((draft) => {
        const editing = editingIds.has(draft.id);
        const edit = getEdit(draft);
        return (
          <div key={draft.id} className={`pt-draft${editing ? ' pt-draft--editing' : ''}`}>
            {editing ? (
              <>
                <div className="pt-draft-header">
                  <input
                    className="pt-draft-label"
                    value={edit.label}
                    onChange={(e) => setEdit(draft.id, { label: e.target.value })}
                    placeholder="Draft label"
                    autoFocus
                  />
                  <button className="pt-draft-delete" onClick={() => handleDelete(draft.id)} title="Delete draft">
                    ×
                  </button>
                </div>
                <textarea
                  className="pt-draft-body"
                  value={edit.body}
                  onChange={(e) => setEdit(draft.id, { body: e.target.value })}
                  placeholder="Write your draft message here…"
                  rows={5}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) handleSave(draft);
                  }}
                />
                <div className="pt-reminder-form-actions">
                  <button className="pt-log-submit" onClick={() => handleSave(draft)}>Save</button>
                  <button className="pt-reminder-cancel" onClick={() => handleDiscard(draft.id)}>Discard</button>
                </div>
              </>
            ) : (
              <>
                <div className="pt-draft-view-header">
                  <span className="pt-draft-view-label">{draft.label || 'Draft'}</span>
                  <div className="pt-draft-view-actions">
                    <Button variant="ghost" onClick={() => startEditing(draft.id)}>Edit</Button>
                    <button className="pt-draft-delete" onClick={() => handleDelete(draft.id)} title="Delete draft">
                      ×
                    </button>
                  </div>
                </div>
                {draft.body
                  ? (
                    <div className="pt-draft-view-body">
                      {draft.body.split('\n').map((line, i) => <p key={i}>{line}</p>)}
                    </div>
                  )
                  : <p className="pt-draft-view-body pt-draft-view-body--empty">No content yet.</p>
                }
                <p className="pt-draft-view-meta">Updated {fmtLogDate(draft.updated_at)}</p>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

function RemindersSection({
  contactId,
  projectId,
  refreshToken,
  outreachEnabled,
  contactOutreachEnabled,
}: {
  contactId: string;
  projectId: string;
  refreshToken: number;
  outreachEnabled: boolean;
  contactOutreachEnabled: boolean;
}) {
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [completing, setCompleting] = useState<Set<string>>(new Set());
  const [dueDate, setDueDate] = useState('');
  const [note, setNote] = useState('');
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDueDate, setEditDueDate] = useState('');
  const [editNote, setEditNote] = useState('');

  useEffect(() => {
    let cancelled = false;
    setReminders([]);
    setCompleting(new Set());
    setEditingId(null);
    window.sourcerer.listRemindersForContactProject(contactId, projectId).then((loaded) => {
      if (!cancelled) {
        setReminders(loaded);
        setCompleting(new Set(loaded.filter((r) => r.completed_at !== null).map((r) => r.id)));
      }
    });
    return () => { cancelled = true; };
  }, [contactId, projectId, refreshToken]);

  // A half-written reminder belongs to the project it was started in.
  useEffect(() => {
    setAdding(false);
    setDueDate('');
    setNote('');
  }, [contactId, projectId]);

  const { execute: doAdd, isPending: addingSaving } = useMutation(async () => {
    const ts = dateStrToUnix(dueDate);
    const r = await window.sourcerer.createReminder({
      contactId,
      projectId,
      dueDate: ts,
      note: note.trim(),
    });
    setReminders((prev) => [...prev, r].sort(sortReminders));
    setDueDate('');
    setNote('');
    setAdding(false);
    return true;
  });

  function handleAdd() {
    if (!dueDate || !note.trim() || addingSaving) return;
    doAdd();
  }

  function handleStartEdit(r: Reminder) {
    setEditDueDate(toDayKey(r.due_date));
    setEditNote(r.note ?? '');
    setEditingId(r.id);
    setAdding(false);
  }

  async function handleSaveEdit(id: string): Promise<boolean> {
    if (!editDueDate || !editNote.trim()) return false;
    const ts = dateStrToUnix(editDueDate);
    try {
      const updated = await window.sourcerer.updateReminder({ id, dueDate: ts, note: editNote.trim() });
      setReminders((prev) => prev.map((r) => (r.id === id ? updated : r)).sort(sortReminders));
      setEditingId(null);
      return true;
    } catch {
      // leave edit form open so the user can retry
      return false;
    }
  }

  useUnsavedChanges(adding && (note.trim() || dueDate) ? {
    label: 'New reminder',
    save: async () => {
      if (!dueDate || !note.trim() || addingSaving) return false;
      return (await doAdd()) === true;
    },
  } : null);

  const editingReminder = editingId ? reminders.find((r) => r.id === editingId) : undefined;
  useUnsavedChanges(editingReminder && (editNote !== (editingReminder.note ?? '') || editDueDate !== toDayKey(editingReminder.due_date)) ? {
    label: 'Edit to a reminder',
    save: () => handleSaveEdit(editingReminder.id),
  } : null);

  async function handleComplete(id: string) {
    setCompleting((prev) => new Set(prev).add(id));
    try {
      await window.sourcerer.completeReminder(id);
    } catch {
      setCompleting((prev) => { const next = new Set(prev); next.delete(id); return next; });
    }
  }

  async function handleUncomplete(id: string) {
    setCompleting((prev) => { const next = new Set(prev); next.delete(id); return next; });
    try {
      await window.sourcerer.uncompleteReminder(id);
    } catch {
      setCompleting((prev) => new Set(prev).add(id));
    }
  }

  async function handleDelete(id: string) {
    try {
      await window.sourcerer.deleteReminder(id);
    } catch {
      return;
    }
    setReminders((prev) => prev.filter((r) => r.id !== id));
    setEditingId(null);
  }

  const now = Math.floor(Date.now() / 1000);

  return (
    <div className="pt-section">
      <div className="pt-reminders-header">
        <span className="pt-reminders-label">Reminders</span>
        <Button variant="ghost" onClick={() => { if (!adding) { setDueDate(''); setNote(''); } setAdding((v) => !v); setEditingId(null); }}>
          {adding ? '× CANCEL' : '+ ADD'}
        </Button>
      </div>
      {reminders.length === 0 && !adding && (
        <p className="pt-reminders-empty">No reminders set.</p>
      )}
      {reminders.map((r) => {
        const overdue = r.due_date < now;
        if (r.is_auto_outreach === 1) {
          // Only show the auto-outreach overdue notice when global and per-contact reminders are both on
          if (!outreachEnabled || !contactOutreachEnabled) return null;
          return (
            <div key={r.id} className="pt-reminder-row pt-reminder-row--auto">
              <div className="pt-reminder-row-date pt-reminder-row-date--overdue">Outreach overdue</div>
              <div className="pt-reminder-row-note pt-reminder-row-hint">Log an interaction to clear this.</div>
            </div>
          );
        }
        const done = completing.has(r.id);
        if (editingId === r.id) {
          return (
            <div key={r.id} className="pt-reminder-form">
              <CalendarPicker
                label="Due date"
                value={editDueDate}
                onChange={setEditDueDate}
                showYear
              />
              <input
                className="pt-input"
                value={editNote}
                onChange={(e) => setEditNote(e.target.value)}
                placeholder="Note"
              />
              <div className="pt-reminder-form-actions">
                <button
                  className="pt-log-submit"
                  onClick={() => handleSaveEdit(r.id)}
                  disabled={!editDueDate || !editNote.trim()}
                >
                  Save
                </button>
                <button className="pt-reminder-cancel" onClick={() => setEditingId(null)}>
                  Cancel
                </button>
                <button className="pt-reminder-delete-btn" onClick={() => handleDelete(r.id)}>
                  Delete
                </button>
              </div>
            </div>
          );
        }
        return (
          <div key={r.id} className={`pt-reminder-row${overdue ? ' pt-reminder-row--overdue' : ''}${done ? ' pt-reminder-row--completing' : ''}`}>
            <div className={`pt-reminder-row-date${overdue && !done ? ' pt-reminder-row-date--overdue' : ''}`}>
              {fmtReminderDate(r.due_date, overdue, now)}
            </div>
            <div className="pt-reminder-row-note">{r.note || ''}</div>
            {!done && (
              <button className="pt-reminder-edit-btn" onClick={() => handleStartEdit(r)} title="Edit">
                Edit
              </button>
            )}
            <input
              type="checkbox"
              className="pt-reminder-check"
              checked={done}
              onChange={() => { if (done) handleUncomplete(r.id); else handleComplete(r.id); }}
              title={done ? 'Mark incomplete' : 'Mark complete'}
            />
          </div>
        );
      })}
      {adding && (
        <div className="pt-reminder-form">
          <CalendarPicker
            label="Due date"
            value={dueDate}
            onChange={setDueDate}
            showYear
          />
          <input
            className="pt-input"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Note"
          />
          <div className="pt-reminder-form-actions">
            <button className="pt-log-submit" onClick={handleAdd} disabled={!dueDate || !note.trim() || addingSaving}>
              Add
            </button>
            <button className="pt-reminder-cancel" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function ProjectTab({ contact, statusOptions, priorityOptions, onMembershipUpdated, currentUser }: Props) {
  const [selectedId, setSelectedId] = useState<string>(() => contact.projects[0]?.id ?? '');
  const [reminderRefresh, setReminderRefresh] = useState(0);

  useEffect(() => {
    setSelectedId(contact.projects[0]?.id ?? '');
  }, [contact.id]);

  const membership = contact.projects.find((p) => p.id === selectedId) ?? contact.projects[0];

  // Per-membership local overrides (optimistic updates for dropdowns)
  const [localStatus, setLocalStatus] = useState<string>(membership?.status ?? '');
  const [localPriority, setLocalPriority] = useState<string>(membership?.priority ?? '');
  const [localTheme, setLocalTheme] = useState<string>(membership?.theme ?? '');
  // The theme as last saved, so a typed-but-unsaved theme can be told apart.
  const [savedTheme, setSavedTheme] = useState<string>(membership?.theme ?? '');
  const unsavedScope = useCurrentUnsavedScope();
  const [localOutreachEnabled, setLocalOutreachEnabled] = useState<boolean>(
    membership?.outreach_reminders_enabled !== 0,
  );
  const [localReporters, setLocalReporters] = useState<Array<{ email: string; name: string }>>(
    membership?.reporters ?? [],
  );
  const [projectReporters, setProjectReporters] = useState<Array<{ email: string; name: string }>>([]);
  const [reporterQuery, setReporterQuery] = useState('');
  const [reporterDropdownOpen, setReporterDropdownOpen] = useState(false);
  const reporterWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!membership) return;
    setLocalStatus(membership.status ?? '');
    setLocalPriority(membership.priority ?? '');
    setLocalTheme(membership.theme ?? '');
    setSavedTheme(membership.theme ?? '');
    setLocalOutreachEnabled(membership.outreach_reminders_enabled !== 0);
    setLocalReporters(membership.reporters ?? []);
    setReporterQuery('');
    setReporterDropdownOpen(false);
  }, [membership?.membership_id]);

  useEffect(() => {
    if (!membership) return;
    let cancelled = false;
    window.sourcerer.listProjectReporters(membership.id).then((list) => {
      if (cancelled) return;
      if (list.length === 0 && currentUser) {
        setProjectReporters([{ email: currentUser.email, name: `${currentUser.firstName} ${currentUser.lastName}`.trim() }]);
      } else {
        setProjectReporters(list);
      }
    }).catch(console.error);
    return () => { cancelled = true; };
  }, [membership?.id, currentUser]);

  const handleCloseReporterDropdown = useCallback(() => {
    setReporterDropdownOpen(false);
    setReporterQuery('');
  }, []);
  useClickOutside(reporterWrapRef, handleCloseReporterDropdown, {
    isOpen: reporterDropdownOpen,
    escapeKey: false,
  });

  const filteredReporterOptions = projectReporters.filter(
    (r) =>
      !localReporters.some((lr) => lr.email === r.email) &&
      r.name.toLowerCase().includes(reporterQuery.toLowerCase()),
  );

  // The theme saves when its field loses focus, which usually happens before anything else;
  // this covers the cases where it doesn't (e.g. Escape closes the drawer while typing), saving
  // it the same way rather than asking.
  useUnsavedChanges(membership && localTheme !== savedTheme ? {
    label: `Theme for ${membership.name}`,
    saveWithoutAsking: true,
    save: async () => {
      try { await handleThemeBlur(localTheme); return true; } catch { return false; }
    },
  } : null);

  const listboxPt = useListboxKeyboard({
    isOpen: reporterDropdownOpen,
    optionCount: filteredReporterOptions.length,
    onSelect: (i) => addReporter(filteredReporterOptions[i]),
    onClose: () => { setReporterDropdownOpen(false); setReporterQuery(''); },
    onOpen: () => setReporterDropdownOpen(true),
  });

  if (!membership) return null;

  function membershipUpdate(overrides: {
    status?: string;
    priority?: string;
    theme?: string;
    outreachEnabled?: boolean;
  }) {
    const status = (overrides.status ?? localStatus) || null;
    const priority = (overrides.priority ?? localPriority) || null;
    const theme = (overrides.theme ?? localTheme) || null;
    const enabled = overrides.outreachEnabled !== undefined ? overrides.outreachEnabled : localOutreachEnabled;
    return window.sourcerer.updateMembership({
      membershipId: membership.membership_id,
      status,
      priority,
      theme,
      outreachRemindersEnabled: enabled ? 1 : 0,
    });
  }

  async function handleStatusChange(value: string) {
    setLocalStatus(value);
    await membershipUpdate({ status: value });
    onMembershipUpdated();
    setReminderRefresh((t) => t + 1);
  }

  async function handlePriorityChange(value: string) {
    setLocalPriority(value);
    const opt = priorityOptions.find((p) => p.label === value);
    const shouldDisable = !value || !opt?.outreach_interval_days;
    if (shouldDisable) {
      // Force toggle to ON (enabled) whenever priority has no interval
      setLocalOutreachEnabled(true);
      await membershipUpdate({ priority: value, outreachEnabled: true });
    } else {
      await membershipUpdate({ priority: value });
    }
    onMembershipUpdated();
    setReminderRefresh((t) => t + 1);
  }

  async function handleThemeBlur(value: string) {
    setLocalTheme(value);
    if (value === savedTheme) return;
    // Marked saved before the write finishes, so a click that blurred the field isn't
    // then held up by a prompt about the theme it is already saving.
    const previous = savedTheme;
    setSavedTheme(value);
    try {
      await membershipUpdate({ theme: value });
    } catch (err) {
      setSavedTheme(previous);
      throw err;
    }
    onMembershipUpdated();
  }

  async function handleOutreachEnabledChange(enabled: boolean) {
    setLocalOutreachEnabled(enabled);
    await membershipUpdate({ outreachEnabled: enabled });
    onMembershipUpdated();
    setReminderRefresh((t) => t + 1);
  }

  async function addReporter(r: { email: string; name: string }) {
    const next = [...localReporters, r];
    setLocalReporters(next);
    setReporterQuery('');
    listboxPt.resetActiveIndex();
    await window.sourcerer.setMembershipReporters(membership.membership_id, next);
    onMembershipUpdated();
  }

  async function removeReporter(email: string) {
    const next = localReporters.filter((r) => r.email !== email);
    setLocalReporters(next);
    await window.sourcerer.setMembershipReporters(membership.membership_id, next);
    onMembershipUpdated();
  }

  async function handleDismissConflict() {
    await window.sourcerer.updateMembership({
      membershipId: membership.membership_id,
      clearConflict: true,
    });
    onMembershipUpdated();
  }

  return (
    <div className="detail-body">
      {membership.reporter_conflict === 1 && (
        <div className="pt-conflict-banner">
          <div className="pt-conflict-banner-text">
            <strong>Assignment conflict:</strong> This source was recently assigned to a different reporter during sync.
            Currently assigned to <strong>{membership.reporter_name}</strong>. Review and reassign if needed.
          </div>
          <button className="pt-conflict-dismiss" onClick={handleDismissConflict} title="Dismiss">×</button>
        </div>
      )}

      {contact.projects.length > 1 && (
        <div className="pt-section">
          <div className="pt-section-label">Project</div>
          <select
            className="pt-project-select"
            value={selectedId}
            onChange={(e) => {
              const next = e.target.value;
              if (unsavedScope) guardUnsaved(unsavedScope, () => setSelectedId(next));
              else setSelectedId(next);
            }}
          >
            {contact.projects.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </div>
      )}

      {contact.projects.length === 1 && (
        <div className="pt-project-name-header">{membership.name}</div>
      )}

      <div className="pt-fields">
        <div className="pt-field">
          <label className="pt-label">Status</label>
          <select
            className="pt-select"
            value={localStatus}
            onChange={(e) => handleStatusChange(e.target.value)}
          >
            <option value="">— none —</option>
            {statusOptions.map((s) => (
              <option key={s.id} value={s.label}>{s.label}</option>
            ))}
          </select>
        </div>

        <div className="pt-field">
          <label className="pt-label">Priority</label>
          <select
            className="pt-select"
            value={localPriority}
            onChange={(e) => handlePriorityChange(e.target.value)}
          >
            <option value="">— none —</option>
            {priorityOptions.map((p) => (
              <option key={p.id} value={p.label}>{p.label}</option>
            ))}
          </select>
        </div>

        <div className="pt-field">
          <label className="pt-label">Theme</label>
          <input
            className="pt-input"
            value={localTheme}
            onChange={(e) => setLocalTheme(e.target.value)}
            onBlur={(e) => handleThemeBlur(e.target.value)}
            placeholder="e.g. accounting issues, police investigation…"
          />
        </div>

        <div className="pt-field">
          <label className="pt-label">Reporters</label>
          <div className="pt-reporter-select" ref={reporterWrapRef}>
            <div className="pt-reporter-chips" onClick={() => setReporterDropdownOpen(true)}>
              {localReporters.map((r) => (
                <span key={r.email} className="pt-reporter-chip">
                  {r.name}
                  <button
                    className="pt-reporter-chip-remove"
                    aria-label={`Remove ${r.name}`}
                    onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
                    onClick={(e) => { e.stopPropagation(); removeReporter(r.email); }}
                  >×</button>
                </span>
              ))}
              <input
                className="pt-reporter-search"
                role="combobox"
                aria-expanded={reporterDropdownOpen}
                aria-controls={listboxPt.listboxId}
                aria-activedescendant={listboxPt.activeIndex >= 0 ? listboxPt.getOptionId(listboxPt.activeIndex) : undefined}
                value={reporterQuery}
                onChange={(e) => { setReporterQuery(e.target.value); setReporterDropdownOpen(true); }}
                onFocus={() => setReporterDropdownOpen(true)}
                onKeyDown={(e) => {
                  if (e.key === 'Backspace' && reporterQuery === '' && localReporters.length > 0) {
                    removeReporter(localReporters[localReporters.length - 1].email);
                    return;
                  }
                  listboxPt.handleInputKeyDown(e);
                }}
                placeholder={localReporters.length === 0 ? 'Assign reporters…' : ''}
              />
            </div>
            {reporterDropdownOpen && filteredReporterOptions.length > 0 && (
              <div id={listboxPt.listboxId} className="pt-reporter-dropdown" role="listbox">
                {filteredReporterOptions.map((r, i) => (
                  <button
                    key={r.email}
                    id={listboxPt.getOptionId(i)}
                    role="option"
                    aria-selected={listboxPt.activeIndex === i}
                    className={`pt-reporter-option${listboxPt.activeIndex === i ? ' pt-reporter-option--active' : ''}`}
                    onMouseDown={(e) => { e.preventDefault(); addReporter(r); }}
                    onMouseEnter={() => listboxPt.setActiveIndex(i)}
                  >
                    {r.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="pt-field">
          <label className="pt-label">First outreach</label>
          <span className="pt-readonly-date">
            {fmtDateFull(membership.first_log_at ?? null)}
          </span>
        </div>

        <div className="pt-field">
          <label className="pt-label">Last contacted</label>
          <span className="pt-readonly-date">
            {fmtDateFull(membership.date_last_contacted ?? null)}
          </span>
        </div>

        <div className="pt-field">
          <label className="pt-label">Outreach reminder</label>
          <div className="pt-outreach-wrap">
            {(() => {
              const opt = localPriority ? priorityOptions.find((p) => p.label === localPriority) : undefined;
              const noReminders = !localPriority || !opt?.outreach_interval_days;
              const globallyDisabled = !(currentUser?.outreachRemindersEnabled ?? true);
              return (
              <div className={`pt-outreach-disable${noReminders || globallyDisabled ? ' pt-outreach-disable--no-priority' : ''}`}>
                <button
                  type="button"
                  className={`sv-toggle${localOutreachEnabled ? ' sv-toggle--on' : ''}`}
                  onClick={() => handleOutreachEnabledChange(!localOutreachEnabled)}
                  aria-pressed={localOutreachEnabled}
                  disabled={noReminders || globallyDisabled}
                >
                  <span className="sv-toggle-knob" />
                  <span className="sv-toggle-label">{localOutreachEnabled ? 'ON' : 'OFF'}</span>
                </button>
                {globallyDisabled
                  ? <span className="sv-toggle-text pt-outreach-no-priority">Outreach reminders are off globally</span>
                  : noReminders
                  ? <span className="sv-toggle-text pt-outreach-no-priority">
                      {!localPriority ? 'Set a priority to enable' : 'No interval set for this priority'}
                    </span>
                  : opt && (() => {
                    const days = opt.outreach_interval_days as number;
                    let interval: string;
                    if (days % 30 === 0) interval = `every ${days / 30} month${days / 30 > 1 ? 's' : ''}`;
                    else if (days % 7 === 0) interval = `every ${days / 7} week${days / 7 > 1 ? 's' : ''}`;
                    else interval = `every ${days} day${days > 1 ? 's' : ''}`;
                    return <span className="sv-toggle-text">{localPriority} · {interval}</span>;
                  })()}
              </div>
              );
            })()}
          </div>
        </div>
      </div>

      {/* Kept in view after a project stops being shared, if there's anything in them. */}
      {(membership.is_shared === 1 || membership.shared_notes || membership.shared_tags.length > 0) && (
        <>
          <NotesSection
            subjectId={membership.membership_id}
            heading="Shared notes"
            unsavedLabel={`Changes to ${contact.name}’s shared notes`}
            notes={membership.shared_notes}
            hint={`Everyone on ${membership.name} sees these.${membership.shared_notes && membership.shared_notes_by
              ? ` Last edited by ${membership.shared_notes_by}, ${fmtDateFull(membership.shared_notes_at)}.` : ''}`}
            save={(notes) => window.sourcerer.updateSharedNotes({ membershipId: membership.membership_id, notes })}
            onSaved={onMembershipUpdated}
          />
          <TagsSection
            subjectId={membership.membership_id}
            heading="Shared tags"
            tags={membership.shared_tags}
            hint={`Everyone on ${membership.name} sees these.`}
            add={(tag) => window.sourcerer.addSharedTag({ membershipId: membership.membership_id, tag })}
            remove={(tag) => window.sourcerer.removeSharedTag({ membershipId: membership.membership_id, tag })}
            onChanged={onMembershipUpdated}
          />
        </>
      )}

      <RemindersSection
        contactId={contact.id}
        projectId={membership.id}
        refreshToken={reminderRefresh}
        outreachEnabled={currentUser?.outreachRemindersEnabled ?? true}
        contactOutreachEnabled={localOutreachEnabled}
      />
      <LogSection
        contactName={contact.name}
        membership={membership}
        allProjects={contact.projects}
        membershipStatus={localStatus}
        statusOptions={statusOptions}
        onStatusChange={handleStatusChange}
        onEntryAdded={() => { onMembershipUpdated(); setReminderRefresh((t) => t + 1); }}
      />
      <ScratchpadSection membership={membership} contactId={contact.id} />
    </div>
  );
}
