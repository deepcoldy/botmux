import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as confirmModal from '../src/dashboard/web/confirm-modal.js';
import { ApiTokensSection, apiTokenCurlExample, type UiApiTokenRecord } from '../src/dashboard/web/api-tokens-section.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const activeRenderers: TestRenderer.ReactTestRenderer[] = [];

function mount(element: React.ReactElement): TestRenderer.ReactTestRenderer {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(element);
  });
  activeRenderers.push(renderer);
  return renderer;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  for (const r of activeRenderers.splice(0)) act(() => r.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ApiTokensSection UI', () => {
  it('renders owner-only notice when GET /api/tokens returns 403', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ok: false, error: 'host_admin_required' }, 403)));
    const renderer = mount(React.createElement(ApiTokensSection));
    await flushMicrotasks();

    expect(renderer.root.findAllByProps({ 'data-api-tokens-owner-only': '' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-action': 'create-api-token' })).toHaveLength(0);
  });

  it('chooses a curl example allowed by the new token scopes', () => {
    const token = 'bmx_tok_fixture_secret';
    expect(apiTokenCurlExample('https://dash.example', token, ['trigger', 'status:read']))
      .toContain('"https://dash.example/api/bots"');
    expect(apiTokenCurlExample('https://dash.example', token, ['sessions:read']))
      .toContain('"https://dash.example/api/sessions"');
    for (const scope of ['trigger', 'trigger:host'] as const) {
      const example = apiTokenCurlExample('https://dash.example', token, [scope]);
      expect(example).toContain('"https://dash.example/api/sessions/SESSION_ID/trigger-result"');
      expect(example).toContain(`Authorization: Bearer ${token}`);
    }
    expect(apiTokenCurlExample('https://dash.example', token, [])).toBeNull();
  });

  it('creates a scoped token with CSRF header, reveals secret once, and revokes via confirm', async () => {
    vi.stubGlobal('document', {
      querySelector: (selector: string) =>
        selector === 'meta[name="botmux-csrf"]'
          ? { getAttribute: () => 'csrf-test-ticket' }
          : null,
    });

    const records: UiApiTokenRecord[] = [];
    const requests: Array<{ method: string; url: string; headers: Record<string, string>; body?: any }> = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      requests.push({ method, url, headers, body: parsedBody });

      if (method === 'GET' && url === '/api/tokens') {
        return jsonResponse({ ok: true, tokens: [...records] });
      }
      if (method === 'POST' && url === '/api/tokens') {
        const rec: UiApiTokenRecord = {
          id: 'tok_0123456789abcdef',
          name: parsedBody.name,
          tokenHint: 'secret',
          scopes: parsedBody.scopes,
          createdAt: 1_750_000_000_000,
          expiresAt: 1_765_552_000_000,
          revokedAt: null,
          status: 'active',
        };
        records.unshift(rec);
        return jsonResponse({
          ok: true,
          token: 'bmx_tok_0123456789abcdef_one_time_plaintext_secret',
          record: rec,
        }, 201);
      }
      if (method === 'DELETE' && url === '/api/tokens/tok_0123456789abcdef') {
        records[0] = { ...records[0], status: 'revoked', revokedAt: 1_750_000_005_000 };
        return jsonResponse({ ok: true, found: true, revoked: true, alreadyRevoked: false, id: records[0].id });
      }
      return jsonResponse({ ok: false, error: 'unexpected' }, 404);
    }));

    const confirmSpy = vi.spyOn(confirmModal, 'confirm').mockResolvedValue(true);

    const renderer = mount(React.createElement(ApiTokensSection));
    await flushMicrotasks();

    // Initially empty state.
    expect(renderer.root.findAllByProps({ 'data-api-tokens-empty': '' })).toHaveLength(1);

    // Open create modal, fill name, select 180d TTL, and submit.
    const openBtn = renderer.root.findByProps({ 'data-action': 'create-api-token' });
    act(() => { openBtn.props.onClick(); });

    const nameInput = renderer.root.findByProps({ 'data-input': 'api-token-name' });
    act(() => { nameInput.props.onChange({ currentTarget: { value: 'relay-bot' } }); });

    const ttlSelect = renderer.root.findByProps({ 'data-input': 'api-token-ttl' });
    act(() => { ttlSelect.props.onChange({ currentTarget: { value: '180d' } }); });

    const form = renderer.root.findByType('form');
    await act(async () => {
      form.props.onSubmit({ preventDefault() {} });
      await Promise.resolve();
      await Promise.resolve();
    });

    // POST /api/tokens sent with x-botmux-csrf and selected payload.
    const postReq = requests.find(r => r.method === 'POST' && r.url === '/api/tokens');
    expect(postReq).toBeDefined();
    expect(postReq!.headers['x-botmux-csrf']).toBe('csrf-test-ticket');
    expect(postReq!.body).toEqual({
      name: 'relay-bot',
      scopes: ['status:read', 'trigger'],
      ttl: '180d',
    });

    // One-time secret banner is visible and row appears in table.
    const secretNode = renderer.root.findByProps({ 'data-api-token-secret': '' });
    expect(secretNode.children.join('')).toBe('bmx_tok_0123456789abcdef_one_time_plaintext_secret');
    expect(renderer.root.findAllByProps({ 'data-api-token-row': 'tok_0123456789abcdef' })).toHaveLength(1);

    // Revoke token -> confirms via modal -> sends DELETE with CSRF -> dismisses banner & updates status.
    const revokeBtn = renderer.root.findByProps({ 'data-action': 'revoke-api-token' });
    await act(async () => {
      revokeBtn.props.onClick();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const delReq = requests.find(r => r.method === 'DELETE');
    expect(delReq?.url).toBe('/api/tokens/tok_0123456789abcdef');
    expect(delReq?.headers['x-botmux-csrf']).toBe('csrf-test-ticket');
    expect(renderer.root.findAllByProps({ 'data-api-token-created': '' })).toHaveLength(0);
    const row = renderer.root.findByProps({ 'data-api-token-row': 'tok_0123456789abcdef' });
    expect(row.props['data-api-token-status']).toBe('revoked');
  });

  it('maps 503 token_store_unavailable and revocation_sync_unavailable to localized guidance and supports retry sync', async () => {
    vi.stubGlobal('document', {
      querySelector: (selector: string) =>
        selector === 'meta[name="botmux-csrf"]'
          ? { getAttribute: () => 'csrf-test-ticket' }
          : null,
    });

    const record: UiApiTokenRecord = {
      id: 'tok_abcdef0123456789',
      name: 'cluster-ci',
      tokenHint: 'secret',
      scopes: ['status:read'],
      createdAt: 1_750_000_000_000,
      expiresAt: null,
      revokedAt: null,
      status: 'active',
    };
    let deleteAttempts = 0;
    let listOutage = true;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url === '/api/tokens') {
        if (listOutage) {
          return jsonResponse({ ok: false, error: 'token_store_unavailable', message: 'provider timeout' }, 503);
        }
        return jsonResponse({ ok: true, tokens: [{ ...record }] });
      }
      if (method === 'DELETE' && url === `/api/tokens/${record.id}`) {
        deleteAttempts += 1;
        if (deleteAttempts === 1) {
          record.status = 'revoked';
          record.revokedAt = 1_750_000_010_000;
          return jsonResponse({ ok: false, error: 'revocation_sync_unavailable', id: record.id }, 503);
        }
        return jsonResponse({ ok: true, found: true, revoked: true, alreadyRevoked: true, id: record.id });
      }
      return jsonResponse({ ok: false, error: 'unexpected' }, 404);
    }));

    const confirmSpy = vi.spyOn(confirmModal, 'confirm').mockResolvedValue(true);

    const renderer = mount(React.createElement(ApiTokensSection));
    await flushMicrotasks();

    // 503 token_store_unavailable on initial GET renders friendly localized copy instead of raw error code.
    const loadErr = renderer.root.findByProps({ 'data-api-tokens-error': '' });
    expect(loadErr.children.join('')).not.toBe('token_store_unavailable');
    expect(loadErr.children.join('')).toContain('重试');

    // Refresh succeeds and renders token row.
    listOutage = false;
    const refreshBtn = renderer.root.findByProps({ 'data-action': 'refresh-api-tokens' });
    await act(async () => {
      refreshBtn.props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(renderer.root.findAllByProps({ 'data-api-token-row': record.id })).toHaveLength(1);

    // First DELETE fails with 503 revocation_sync_unavailable -> shows localized retry guidance and Retry Sync button.
    const revokeBtn = renderer.root.findByProps({ 'data-action': 'revoke-api-token' });
    await act(async () => {
      revokeBtn.props.onClick();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const syncErr = renderer.root.findByProps({ 'data-api-tokens-error': '' });
    expect(syncErr.children.join('')).not.toBe('revocation_sync_unavailable');
    expect(syncErr.children.join('')).toContain('重试同步');

    // Clicking "Retry sync" retries DELETE without re-prompting confirmation modal and clears pending state.
    const retryBtn = renderer.root.findByProps({ 'data-action': 'retry-revoke-sync' });
    expect(retryBtn.props.disabled).toBe(false);
    await act(async () => {
      retryBtn.props.onClick();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(deleteAttempts).toBe(2);
    expect(renderer.root.findAllByProps({ 'data-action': 'retry-revoke-sync' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'data-api-tokens-error': '' })).toHaveLength(0);
  });
});
