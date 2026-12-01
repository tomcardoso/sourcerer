import { validateEmail } from '@shared/validation';
export { validateEmail as isValidEmail, validateUrl as isValidUrl, isGoogleAlertUrl } from '@shared/validation';

// Allowed phone chars: digits, +, -, (, ), ., whitespace, # for US extensions,
// and "ext"/"x" as an extension prefix. Strip any trailing extension first so
// lone letters like 't' or 'ex' inside the number body are still caught.
export function hasDisallowedPhoneChars(raw: string): boolean {
  const stripped = raw.replace(/\s*(?:ext\.?\s*|x)\d+$/i, '');
  return /[^0-9+\-(). \t#]/.test(stripped);
}

// Strip separators so spacing variants of the same number compare equal.
export function normalizePhoneForComparison(raw: string): string {
  return raw.trim().replace(/[\s\-().]/g, '');
}

export const OTHER_LABEL_MAX = 40;

export function sanitizeOtherLabel(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, ' ')            // collapse whitespace runs
    // eslint-disable-next-line no-control-regex -- intentionally stripping control characters
    .replace(/[\x00-\x1f\x7f]/g, '')
    .slice(0, OTHER_LABEL_MAX);
}

// Returns the set of keys that appear more than once in the input array.
// Empty strings are ignored.
export function findDuplicates(keys: string[]): Set<string> {
  const seen = new Map<string, number>();
  for (const k of keys) {
    if (!k) continue;
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  const dupes = new Set<string>();
  for (const [k, count] of seen) if (count > 1) dupes.add(k);
  return dupes;
}

const SOCIAL_HOSTS: Array<[RegExp, string]> = [
  [/(^|\.)linkedin\.com$/, 'link-linkedin'],
  [/(^|\.)(x|twitter)\.com$/, 'link-x'],
  [/(^|\.)instagram\.com$/, 'link-instagram'],
  [/(^|\.)(facebook|fb)\.com$/, 'link-facebook'],
];

/**
 * Guesses what a value typed or pasted into the contact panel's "Add detail" row is, to preselect
 * its type there (ids as in QuickAddDetail's DETAIL_TYPES). Only a guess: the type stays on
 * screen to check and change, and a value it can't place (a username, say) is left alone.
 */
export function suggestDetailType(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  if (validateEmail(v)) return 'email';
  const host = v.match(/^(?:https?:\/\/)?([^/?#\s:]+)(?:[:/?#]|$)/i)?.[1]?.toLowerCase();
  const looksLikeUrl = /^https?:\/\//i.test(v) || /^www\./i.test(v);
  if (host && host.includes('.')) {
    for (const [re, id] of SOCIAL_HOSTS) if (re.test(host)) return id;
  }
  if (looksLikeUrl) return 'link-website';
  if (/^\+?[\d\s().-]+$/.test(v) && v.replace(/\D/g, '').length >= 7) return 'phone';
  return null;
}
