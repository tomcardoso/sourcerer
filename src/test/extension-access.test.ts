import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent, request as httpRequest, type Server } from 'http';
import type { AddressInfo } from 'net';
import { ExtensionAccess, REQUEST_TTL_MS } from '../main/extension-access';

const sent: Array<[string, unknown]> = [];
vi.mock('electron', async (original) => ({
  ...(await original<object>()),
  app: { getVersion: () => '0.0.0', focus: () => {} },
  BrowserWindow: {
    getAllWindows: () => [{ show() {}, focus() {}, webContents: { send: (channel: string, arg: unknown) => sent.push([channel, arg]) } }],
  },
}));

describe('ExtensionAccess', () => {
  const requester = {};
  const other = {};

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('gives a coded request its token once, and only to the holder of its secret', () => {
    const access = new ExtensionAccess();
    const { id, code, secret } = access.request({ withCode: true, connection: requester })!;
    expect(code).toMatch(/^\d{6}$/);
    expect(access.collect({ secret, connection: other })).toEqual({ status: 'pending' });

    access.approve(id);
    expect(access.collect({ secret: null, connection: requester })).toEqual({ status: 'pending' });
    expect(access.collect({ secret: 'wrong', connection: requester })).toEqual({ status: 'denied' });

    const result = access.collect({ secret, connection: other });
    expect(result.status).toBe('approved');
    expect(access.isAuthorized((result as { token: string }).token)).toBe(true);
    expect(access.collect({ secret, connection: requester })).toEqual({ status: 'denied' });
  });

  it('gives a request without a code its token only on the same connection', () => {
    const access = new ExtensionAccess();
    const { id, code, secret } = access.request({ withCode: false, connection: requester })!;
    expect([code, secret]).toEqual([null, null]);
    access.approve(id);
    expect(access.collect({ secret: null, connection: other })).toEqual({ status: 'pending' });
    expect(access.collect({ secret: null, connection: requester }).status).toBe('approved');
    expect(access.collect({ secret: null, connection: requester })).toEqual({ status: 'pending' });
  });

  it('refuses a second request while one is open, and ignores answers to any other', () => {
    const access = new ExtensionAccess();
    const { id, secret } = access.request({ withCode: true, connection: requester })!;
    expect(access.request({ withCode: true, connection: other })).toBeNull();
    access.approve('another request');
    access.deny('another request');
    expect(access.collect({ secret, connection: requester })).toEqual({ status: 'pending' });
    access.deny(id);
    expect(access.collect({ secret, connection: requester })).toEqual({ status: 'denied' });
    expect(access.request({ withCode: true, connection: other })).not.toBeNull();
  });

  it('keeps the current session until another request is approved and collected', () => {
    const access = new ExtensionAccess();
    const connect = () => {
      const { id, secret } = access.request({ withCode: true, connection: requester })!;
      access.approve(id);
      return (access.collect({ secret, connection: requester }) as { token: string }).token;
    };
    const first = connect();
    access.deny(access.request({ withCode: true, connection: other })!.id);
    expect(access.isAuthorized(first)).toBe(true);
    const second = connect();
    expect(access.isAuthorized(first)).toBe(false);
    expect(access.isAuthorized(second)).toBe(true);
    access.clear();
    expect(access.isAuthorized(second)).toBe(false);
  });

  it('closes a request that expires, is cut off or is cleared', () => {
    const closed: string[] = [];
    const access = new ExtensionAccess((id) => closed.push(id));

    const expired = access.request({ withCode: true, connection: requester })!;
    vi.advanceTimersByTime(REQUEST_TTL_MS - 1);
    access.approve(expired.id); // starts the wait for the token to be collected
    vi.advanceTimersByTime(REQUEST_TTL_MS - 1);
    expect(closed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(access.collect({ secret: expired.secret, connection: requester })).toEqual({ status: 'denied' });

    const coded = access.request({ withCode: true, connection: requester })!;
    access.connectionClosed(requester); // a coded request doesn't depend on its connection
    access.clear();
    const legacy = access.request({ withCode: false, connection: requester })!;
    access.connectionClosed(other);
    access.connectionClosed(requester);
    expect(closed).toEqual([expired.id, coded.id, legacy.id]);
  });
});

describe('extension routes', () => {
  let server: Server;
  let approve: (id: string) => void;
  let clear: () => void;
  const agents: Agent[] = [];

  beforeEach(async () => {
    sent.length = 0;
    const http = await import('../main/http-server');
    approve = http.approveExtensionAccess;
    clear = http.clearExtensionSession;
    server = http.createHttpServer();
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  });

  afterEach(async () => {
    clear();
    for (const agent of agents.splice(0)) agent.destroy();
    await new Promise((done) => server.close(done));
  });

  /** A program with one connection of its own, which it keeps open between calls. */
  function client() {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    agents.push(agent);
    return (method: string, path: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; body: Record<string, string> }>((done, fail) => {
        const { port } = server.address() as AddressInfo;
        const req = httpRequest({ host: '127.0.0.1', port, method, path, headers, agent }, (res) => {
          let raw = '';
          res.on('data', (chunk) => { raw += chunk; });
          res.on('end', () => done({ status: res.statusCode!, body: raw ? JSON.parse(raw) : {} }));
        });
        req.on('error', fail);
        req.end();
      });
  }

  const promptId = () => (sent.find(([channel]) => channel === 'extension:access-request')![1] as { id: string }).id;

  it('connects extension 1.2.0 with a code', async () => {
    const extension = client();
    const { status, body } = await extension('POST', '/request-access?v=2');
    expect(status).toBe(202);
    expect(sent).toEqual([['extension:access-request', { id: promptId(), code: body.code }]]);
    expect((await client()('POST', '/request-access?v=2')).status).toBe(409);

    approve(promptId());
    expect((await client()('GET', '/access-status')).body).toEqual({ status: 'pending' });
    const { token } = (await client()('GET', '/access-status', { 'X-Sourcerer-Request': body.secret })).body;
    // No vault is open here, so an accepted token gets as far as "locked".
    expect((await extension('GET', '/contacts', { 'X-Sourcerer-Token': token })).body).toEqual({ error: 'locked' });
    expect((await extension('GET', '/contacts', { 'X-Sourcerer-Token': 'wrong' })).status).toBe(401);
  });

  it('connects extension 1.1.x on the connection that asked', async () => {
    const extension = client();
    expect((await extension('POST', '/request-access')).body).toEqual({});
    approve(promptId());
    expect((await client()('GET', '/access-status')).body).toEqual({ status: 'pending' });
    expect((await extension('GET', '/access-status')).body.status).toBe('approved');
  });

  it('withdraws the prompt when the connection that asked goes away', async () => {
    await client()('POST', '/request-access');
    agents[0].destroy();
    await vi.waitFor(() => expect(sent.at(-1)).toEqual(['extension:access-request-closed', promptId()]));
  });

  it('refuses websites and other host names', async () => {
    const call = client();
    expect((await call('POST', '/request-access', { Origin: 'https://example.com' })).status).toBe(403);
    expect((await call('GET', '/status', { Host: 'example.com' })).status).toBe(403);
    expect(sent).toEqual([]);
    const { port } = server.address() as AddressInfo;
    expect((await call('GET', '/status', { Host: `localhost:${port}` })).status).toBe(200);
    expect((await call('POST', '/request-access', { Origin: 'chrome-extension://abc' })).status).toBe(202);
  });
});
