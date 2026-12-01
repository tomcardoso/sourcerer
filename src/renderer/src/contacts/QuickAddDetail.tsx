import { useEffect, useRef, useState } from 'react';
import type { AddContactDetailInput, ContactDetail as ContactDetailType, ContactHandleType, ContactLinkInput } from '@shared/types';
import Button from '../shell/Button';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges';
import {
  isValidEmail,
  isValidUrl,
  hasDisallowedPhoneChars,
  normalizePhoneForComparison,
  sanitizeOtherLabel,
  suggestDetailType,
} from './contactValidation';
import { HANDLE_META } from './handleMeta';
import { SOCIAL_META } from './contactConstants';
import './AddContactModal.css';
import './QuickAddDetail.css';

type Kind = AddContactDetailInput['kind'];

interface DetailType {
  id: string;
  label: string;
  group: 'Contact' | 'Messaging' | 'Links';
  kind: Kind;
  handleType?: ContactHandleType;
  linkType?: ContactLinkInput['type'];
  /** Whether it takes a label, as it does in the full edit form. */
  hasLabel: boolean;
  placeholder: string;
}

const DETAIL_TYPES: DetailType[] = [
  { id: 'email', label: 'Email', group: 'Contact', kind: 'email', hasLabel: true, placeholder: 'email@example.com' },
  { id: 'phone', label: 'Phone', group: 'Contact', kind: 'phone', hasLabel: true, placeholder: '+1 555 000 0000' },
  ...(['signal', 'whatsapp', 'telegram', 'other'] as const).map((t): DetailType => ({
    id: `handle-${t}`, label: t === 'other' ? 'Other messaging' : HANDLE_META[t].label, group: 'Messaging',
    kind: 'handle', handleType: t, hasLabel: false, placeholder: HANDLE_META[t].placeholder,
  })),
  ...(['linkedin', 'x', 'instagram', 'facebook', 'other'] as const).map((t): DetailType => ({
    id: `link-${t}`, label: SOCIAL_META[t].label, group: 'Links',
    kind: 'link', linkType: t, hasLabel: t === 'other', placeholder: SOCIAL_META[t].placeholder,
  })),
  { id: 'link-website', label: 'Website', group: 'Links', kind: 'link', linkType: 'website', hasLabel: false, placeholder: 'https://…' },
];
const GROUPS = ['Contact', 'Messaging', 'Links'] as const;
const typeById = (id: string): DetailType => DETAIL_TYPES.find((t) => t.id === id) ?? DETAIL_TYPES[0];

const SUGGESTION_TEXT: Record<string, string> = {
  email: 'Looks like an email address.',
  phone: 'Looks like a phone number. If it’s for Signal or WhatsApp, change the type.',
  'link-linkedin': 'Looks like a LinkedIn link.',
  'link-x': 'Looks like an X / Twitter link.',
  'link-instagram': 'Looks like an Instagram link.',
  'link-facebook': 'Looks like a Facebook link.',
  'link-website': 'Looks like a website.',
};

const FORMAT_WARNING: Partial<Record<Kind, string>> = {
  email: '⚠ Invalid email address',
  phone: '⚠ Invalid phone number',
  link: '⚠ Invalid URL',
};

/** The result of checking a value with the main process, kept while the value and type stay put. */
interface Check {
  value: string;
  typeId: string;
  format: string | null;
  /** The name of another contact that already has this email or number. */
  collision: string | null;
}

interface Props {
  contact: ContactDetailType;
  onAdded: () => void;
}

/**
 * "+ Add detail": adds one email, phone number, messaging handle or link to a contact without
 * opening the full edit form. Checks values as that form does, and stays open for the next one.
 */
export default function QuickAddDetail({ contact, onAdded }: Props) {
  const [open, setOpen] = useState(false);
  const [typeId, setTypeId] = useState('email');
  const [typeTouched, setTypeTouched] = useState(false);
  const [value, setValue] = useState('');
  const [label, setLabel] = useState('');
  const [check, setCheck] = useState<Check | null>(null);
  const [serverDuplicate, setServerDuplicate] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const valueRef = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => { if (open) valueRef.current?.focus(); }, [open]);

  const type = typeById(typeId);
  const trimmed = value.trim();
  const suggestion = suggestDetailType(value);
  const showSuggestion = !typeTouched && suggestion !== null && suggestion === typeId;
  const current = check && check.value === trimmed && check.typeId === typeId ? check : null;

  // Warnings, in the order the full form shows them: format first, then "already added" (on this
  // contact), then "already on" (another contact), which doesn't stop the add.
  const liveFormat = type.kind === 'phone' && trimmed && hasDisallowedPhoneChars(trimmed)
    ? '⚠ Phone contains invalid characters'
    : null;
  const formatWarning = liveFormat ?? current?.format ?? null;
  const duplicate = !formatWarning && trimmed !== '' && (isOnContact(contact, type, trimmed) || serverDuplicate === `${typeId}:${trimmed}`);
  const collision = !formatWarning && !duplicate ? current?.collision ?? null : null;

  async function runCheck(v: string, t: DetailType): Promise<Check> {
    let format: string | null = null;
    let collisionName: string | null = null;
    if (t.kind === 'email') {
      if (!isValidEmail(v)) format = FORMAT_WARNING.email!;
      else {
        const r = await window.sourcerer.checkCollision({ emails: [v], phones: [], excludeId: contact.id });
        collisionName = r.email[v] ?? null;
      }
    } else if (t.kind === 'phone') {
      if (hasDisallowedPhoneChars(v)) format = '⚠ Phone contains invalid characters';
      else {
        const [valid, r] = await Promise.all([
          window.sourcerer.validatePhone(v),
          window.sourcerer.checkCollision({ emails: [], phones: [v], excludeId: contact.id }),
        ]);
        if (!valid) format = FORMAT_WARNING.phone!;
        else collisionName = r.phone[v] ?? null;
      }
    } else if (t.kind === 'link') {
      if (!isValidUrl(v)) format = FORMAT_WARNING.link!;
    }
    const result = { value: v, typeId: t.id, format, collision: collisionName };
    if (mounted.current) setCheck(result);
    return result;
  }

  function onBlurValue() {
    if (trimmed && !current) runCheck(trimmed, type).catch(() => {});
  }

  /**
   * Adds the typed detail. Resolves to true once it's saved. From the unsaved-changes prompt
   * (`fromPrompt`), a warning about another contact doesn't stop it: the reporter asked to save.
   */
  async function add(fromPrompt = false): Promise<boolean> {
    const v = value.trim();
    if (!v || busy || liveFormat || duplicate) return false;
    const t = type;
    setBusy(true);
    setError(null);
    try {
      // A warning about another contact that hasn't been shown yet stops the first press, so it's seen.
      const collisionShown = current?.collision ?? null;
      const result = current ?? await runCheck(v, t);
      if (result.format) return false;
      if (result.collision && !collisionShown && !fromPrompt) return false;

      const cleanLabel = !t.hasLabel ? '' : t.linkType === 'other' ? sanitizeOtherLabel(label) : label.trim();
      const base = { contactId: contact.id, value: v };
      const input: AddContactDetailInput =
        t.kind === 'handle' ? { ...base, kind: 'handle', handleType: t.handleType! }
        : t.kind === 'link' ? { ...base, kind: 'link', linkType: t.linkType!, ...(cleanLabel ? { label: cleanLabel } : {}) }
        : { ...base, kind: t.kind, ...(cleanLabel ? { label: cleanLabel } : {}) };
      const res = await window.sourcerer.addContactDetail(input);
      if (!mounted.current) return res.ok;
      if (!res.ok) {
        if (res.reason === 'duplicate') setServerDuplicate(`${t.id}:${v}`);
        else if (res.reason === 'invalid') setCheck({ value: v, typeId: t.id, format: FORMAT_WARNING[t.kind] ?? '⚠ Can’t be empty', collision: null });
        else setError('Couldn’t add it. This contact may have been deleted.');
        return false;
      }
      setValue('');
      setLabel('');
      setCheck(null);
      setServerDuplicate(null);
      setTypeTouched(false);
      onAdded();
      valueRef.current?.focus();
      return true;
    } catch {
      if (mounted.current) setError('Couldn’t add it. Try again.');
      return false;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  function close() {
    setOpen(false);
    setValue('');
    setLabel('');
    setCheck(null);
    setServerDuplicate(null);
    setError(null);
    setTypeTouched(false);
  }

  useUnsavedChanges(open && trimmed ? {
    label: `A detail you were adding to ${contact.name}`,
    save: () => add(true),
  } : null);

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      add();
    } else if (e.key === 'Escape') {
      // Tells the drawer this Escape is handled, so it doesn't close too.
      e.preventDefault();
      close();
    }
  }

  if (!open) {
    return (
      <div className="qa-detail-closed">
        <Button variant="ghost" onClick={() => setOpen(true)}>+ Add detail</Button>
      </div>
    );
  }

  return (
    <div className="qa-detail" role="group" aria-label="Add detail">
      <div className="qa-detail-row">
        <select
          className="form-input qa-detail-type"
          aria-label="Type"
          value={typeId}
          onChange={(e) => { setTypeId(e.target.value); setTypeTouched(true); setError(null); }}
        >
          {GROUPS.map((g) => (
            <optgroup key={g} label={g}>
              {DETAIL_TYPES.filter((t) => t.group === g).map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </optgroup>
          ))}
        </select>
        <input
          ref={valueRef}
          className="form-input qa-detail-value"
          aria-label="Value"
          placeholder={type.placeholder}
          value={value}
          onChange={(e) => {
            const v = e.target.value;
            setValue(v);
            setError(null);
            const s = suggestDetailType(v);
            if (s && !typeTouched) setTypeId(s);
          }}
          onBlur={onBlurValue}
          onKeyDown={onKeyDown}
        />
        {type.hasLabel && (
          <input
            className="form-input qa-detail-label"
            aria-label="Label"
            placeholder="label"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={onKeyDown}
          />
        )}
      </div>

      {showSuggestion && !formatWarning && !duplicate && <div className="qa-detail-hint">{SUGGESTION_TEXT[typeId]}</div>}
      {formatWarning && <div className="ac-collision-warn">{formatWarning}</div>}
      {duplicate && <div className="ac-collision-warn">⚠ Already added</div>}
      {collision && (
        <div className="ac-collision-warn">
          Already on: <span>{collision}</span> · Add again to add it anyway
        </div>
      )}
      {error && <div className="ac-collision-warn">{error}</div>}

      <div className="qa-detail-actions">
        {/* Keeping focus in the value field means a click doesn't start the blur check, which could
            otherwise finish before the click and let it skip the "Already on" warning. */}
        <Button variant="primary" size="sm" onMouseDown={(e) => e.preventDefault()} onClick={() => add()} disabled={busy || !trimmed || !!formatWarning || duplicate}>Add</Button>
        <Button variant="secondary" size="sm" onClick={close} disabled={busy}>Done</Button>
        <span className="qa-detail-keys">↵ adds · form stays open</span>
      </div>
    </div>
  );
}

/** Whether the contact already has this value, compared as the full edit form compares them. */
function isOnContact(contact: ContactDetailType, t: DetailType, v: string): boolean {
  switch (t.kind) {
    case 'email':
      return contact.emails.some((e) => e.email.toLowerCase() === v.toLowerCase());
    case 'phone': {
      const key = normalizePhoneForComparison(v);
      return contact.phones.some((p) => normalizePhoneForComparison(p.phone) === key);
    }
    case 'handle':
      return contact.handles.some((h) => h.type === t.handleType && h.handle === v);
    case 'link':
      return contact.links.some((l) => l.url.trim() === v);
  }
}
