import { useEffect, useRef, useState } from 'react';
import { useMutation } from '../hooks/useMutation';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges';
import { linkifyText } from '../utils/linkify';
import Button from '../shell/Button';
import './NotesSection.css';

const IS_MAC = navigator.userAgent.includes('Mac');

interface Props {
  /** What the notes are on; a different one starts out of edit mode. */
  subjectId: string;
  heading: 'Notes' | 'Shared notes';
  /** Names the notes when asking about unsaved changes. */
  unsavedLabel: string;
  notes: string | null;
  /** Who can see them. */
  hint?: string;
  save: (notes: string) => Promise<void>;
  onSaved: () => void;
}

/**
 * Notes on a contact, editable where they're shown, without opening the full edit form. Shown even
 * when there are no notes yet, so there's something to click to start them. Used for the reporter's
 * own notes, and for the ones shared with a project.
 */
export default function NotesSection({ subjectId, heading, unsavedLabel, notes, hint, save: saveNotes, onSaved }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  // What was just saved, shown until the refreshed contact arrives, so the old notes don't flash back.
  const [justSaved, setJustSaved] = useState<string | null>(null);
  useEffect(() => { setJustSaved(null); }, [notes, subjectId]);
  const shown = justSaved ?? notes;
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Another contact in the same panel starts out of edit mode.
  useEffect(() => { setEditing(false); }, [subjectId]);

  useEffect(() => {
    if (!editing) return;
    const ta = textareaRef.current;
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }, [editing]);

  const { execute: save, isPending: saving, error } = useMutation(async () => {
    await saveNotes(draft);
    setJustSaved(draft.trim() || null);
    setEditing(false);
    onSaved();
    return true;
  });

  const dirty = editing && draft.trim() !== (notes ?? '').trim();
  useUnsavedChanges(dirty ? {
    label: unsavedLabel,
    save: async () => (await save()) === true,
  } : null);

  function start() {
    setDraft(shown ?? '');
    setEditing(true);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (!saving) save();
    } else if (e.key === 'Escape') {
      // Tells the drawer this Escape is handled, so it doesn't close too.
      e.preventDefault();
      setEditing(false);
    }
  }

  return (
    <div className="detail-section notes-section">
      <div className="detail-section-label notes-section-label">
        <span>{heading}</span>
        {!editing && (
          <Button variant="ghost" className="notes-edit-btn" onClick={start} aria-label={`Edit ${heading.toLowerCase()}`}>
            Edit
          </Button>
        )}
      </div>
      {hint && <p className="detail-section-hint">{hint}</p>}

      {editing ? (
        <>
          <textarea
            ref={textareaRef}
            className="form-textarea notes-section-input"
            aria-label={heading}
            rows={6}
            value={draft}
            disabled={saving}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className="notes-section-actions">
            <Button variant="primary" size="sm" onClick={() => save()} disabled={saving}>Save</Button>
            <Button variant="secondary" size="sm" onClick={() => setEditing(false)} disabled={saving}>Cancel</Button>
            <span className="notes-section-keys">{IS_MAC ? '⌘' : 'Ctrl+'}↵ save · Esc cancel</span>
          </div>
          {error && <div className="notes-section-error">Couldn’t save the notes. Try again.</div>}
        </>
      ) : shown ? (
        <p className="detail-notes">{linkifyText(shown)}</p>
      ) : (
        <button type="button" className="notes-section-empty" onClick={start}>Add {heading.toLowerCase()}…</button>
      )}
    </div>
  );
}
