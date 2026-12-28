import { randomBytes, randomInt, timingSafeEqual } from 'crypto';
import type { ExtensionAccessRequest } from '@shared/types';

// Decides who holds access to the extension routes of the local HTTP server.
//
// An approval belongs to the request the reporter approved, and its session token is handed out
// once, to whoever made that request:
// - Extension 1.2.0 and later gets a secret in reply to its request and must present it to collect
//   the token. It shows the same code as the app's prompt, so the reporter can tell them apart.
// - Extension 1.1.x can't do either, so its token only goes to the network connection that made
//   the request. Browsers reuse that connection for the extension's polling, provided the server
//   closes the others (see `Connection: close` in http-server.ts).
//
// Only one request is open at a time. Later ones are refused rather than replacing it, so what the
// reporter approves is always what the prompt showed.

/** How long a request waits for an answer, and then how long its token waits to be collected. */
export const REQUEST_TTL_MS = 2 * 60 * 1000;

interface OpenRequest {
  id: string;
  code: string | null;
  secret: string | null;
  connection: object;
  approved: boolean;
  timer: ReturnType<typeof setTimeout>;
}

export type CollectResult = { status: 'pending' } | { status: 'denied' } | { status: 'approved'; token: string };

function matches(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export class ExtensionAccess {
  private open: OpenRequest | null = null;
  private token: string | null = null;

  /** `onClosed` is called when a request ends without the reporter answering it. */
  constructor(private readonly onClosed: (id: string) => void = () => {}) {}

  /** Opens a request, or returns null if one is already open. */
  request(opts: { withCode: boolean; connection: object }): (ExtensionAccessRequest & { secret: string | null }) | null {
    if (this.open) return null;
    const id = randomBytes(16).toString('hex');
    const code = opts.withCode ? String(randomInt(1_000_000)).padStart(6, '0') : null;
    const secret = opts.withCode ? randomBytes(32).toString('base64url') : null;
    this.open = { id, code, secret, connection: opts.connection, approved: false, timer: this.expire(id) };
    return { id, code, secret };
  }

  approve(id: string): void {
    if (!this.open || this.open.id !== id || this.open.approved) return;
    clearTimeout(this.open.timer);
    this.open.approved = true;
    this.open.timer = this.expire(id);
  }

  deny(id: string): void {
    if (this.open?.id === id) this.close();
  }

  /** Gives the requester its token, once. Anyone else learns nothing about the open request. */
  collect(by: { secret: string | null; connection: object }): CollectResult {
    const open = this.open;
    const isRequester = open !== null && (open.secret !== null
      ? by.secret !== null && matches(by.secret, open.secret)
      : by.secret === null && by.connection === open.connection);
    if (!isRequester) return { status: by.secret !== null ? 'denied' : 'pending' };
    if (!open.approved) return { status: 'pending' };
    this.close();
    this.token = randomBytes(32).toString('base64');
    return { status: 'approved', token: this.token };
  }

  /** A request tied to its connection can't be completed once that connection is gone. */
  connectionClosed(connection: object): void {
    if (this.open && this.open.secret === null && this.open.connection === connection) this.abandon(this.open.id);
  }

  isAuthorized(token: unknown): boolean {
    return this.token !== null && typeof token === 'string' && matches(token, this.token);
  }

  /** Ends the session and any open request, e.g. when the vault locks. */
  clear(): void {
    this.token = null;
    if (this.open) this.abandon(this.open.id);
  }

  private expire(id: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.abandon(id), REQUEST_TTL_MS);
    timer.unref();
    return timer;
  }

  private abandon(id: string): void {
    if (this.open?.id !== id) return;
    this.close();
    this.onClosed(id);
  }

  private close(): void {
    if (this.open) clearTimeout(this.open.timer);
    this.open = null;
  }
}
