import './helpers/require-fenced-data-dir.js';
import { describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { handleLocalHostedRevertDirectRoute } from '../src/dashboard/hosted-enrollment-route.js';

const APP_ID = 'cli_routerevert';
const SECRET = 'route-revert-secret-canary';
const PATH = `/api/bots/${APP_ID}/revert-direct`;

async function call(options: {
  body?: unknown;
  rawBody?: string;
  hostAdmin?: boolean;
  csrfValid?: () => boolean;
  revert?: ReturnType<typeof vi.fn>;
  path?: string;
  method?: string;
} = {}) {
  const req = Readable.from([options.rawBody ?? JSON.stringify(options.body ?? { appSecret: SECRET })]) as IncomingMessage;
  req.method = options.method ?? 'POST';
  req.headers = { 'content-type': 'application/json' };
  const response = { status: 0, body: '', headers: {} as Record<string, unknown> };
  const res = {
    writeHead(status: number, headers: Record<string, unknown>) {
      response.status = status;
      response.headers = headers;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) response.body += String(chunk);
      return this;
    },
  } as unknown as ServerResponse;
  const revert = options.revert ?? vi.fn(async () => ({
    ok: true, appId: APP_ID, transportMode: 'direct', restarted: true, platformUnbindConfirmed: true,
  }));
  const handled = await handleLocalHostedRevertDirectRoute(req, res, new URL(options.path ?? PATH, 'http://localhost'), {
    hostAdmin: options.hostAdmin ?? true,
    csrfValid: options.csrfValid ?? (() => true),
    revert,
  });
  return { handled, response, revert };
}

describe('local hosted revert-direct route', () => {
  it('binds the route appId to the request and never reflects the secret in a success response', async () => {
    const { handled, response, revert } = await call({ body: { appSecret: SECRET, forceLocal: true } });
    expect(handled).toBe(true);
    expect(response.status).toBe(200);
    expect(revert).toHaveBeenCalledWith({ appId: APP_ID, appSecret: SECRET, forceLocal: true });
    expect(JSON.parse(response.body)).toEqual({
      ok: true, appId: APP_ID, transportMode: 'direct', restarted: true, platformUnbindConfirmed: true,
    });
    expect(response.body).not.toContain(SECRET);
  });

  it('requires host admin and CSRF before parsing or calling the service', async () => {
    const csrfValid = vi.fn(() => { throw new Error('must not run'); });
    const denied = await call({ hostAdmin: false, csrfValid });
    expect(denied.response.status).toBe(403);
    expect(denied.response.body).toContain('hosted_revert_admin_required');
    expect(csrfValid).not.toHaveBeenCalled();
    expect(denied.revert).not.toHaveBeenCalled();

    const csrfDenied = await call({
      csrfValid: () => false,
    });
    // The shared Dashboard CSRF gate writes the actual denial; this fixture only
    // proves the revert service stays unreachable when that gate rejects.
    expect(csrfDenied.revert).not.toHaveBeenCalled();
    expect(csrfDenied.response.status).toBe(0);
  });

  it('maps an unexpected service failure without leaking secret-bearing error text', async () => {
    const revert = vi.fn(async () => { throw new Error(`private failure ${SECRET}`); });
    const { response } = await call({ revert });
    expect(response.status).toBe(500);
    expect(JSON.parse(response.body)).toEqual({ ok: false, error: 'hosted_revert_failed' });
    expect(response.body).not.toContain(SECRET);
  });

  it.each([
    { name: 'blank secret', body: { appSecret: '   ' } },
    { name: 'non-boolean forceLocal', body: { appSecret: SECRET, forceLocal: 'true' } },
    { name: 'unknown field', body: { appSecret: SECRET, unexpected: true } },
    { name: 'mismatched body appId', body: { appId: 'cli_other', appSecret: SECRET } },
  ])('rejects $name before invoking the service', async ({ body }) => {
    const { response, revert } = await call({ body });
    expect(response.status).toBe(400);
    expect(JSON.parse(response.body).error).toBe('invalid_enrollment_request');
    expect(response.body).not.toContain(SECRET);
    expect(revert).not.toHaveBeenCalled();
  });

  it('does not claim unrelated bot API paths', async () => {
    const { handled, revert } = await call({ path: `/api/bots/${APP_ID}/settings` });
    expect(handled).toBe(false);
    expect(revert).not.toHaveBeenCalled();
  });
});
