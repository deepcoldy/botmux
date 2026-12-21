import { describe, it, expect } from 'vitest';
import { identityRefusalLines } from '../src/cli/identity-refusal-guidance.js';
import { CurrentExecutionIdentityError, resolveCurrentExecutionIdentity } from '../src/cli/current-execution.js';

describe('identityRefusalLines', () => {
  it('treats a peer scan budget timeout as transient and explicitly avoids re-authorization', () => {
    const lines = identityRefusalLines('lark-cli', 'current_execution_unverified', 'peer_scan_timeout');
    const generic = identityRefusalLines('lark-cli', 'current_execution_unverified', 'unspecified');
    const persistent = identityRefusalLines('lark-cli', 'current_execution_unverified', 'peer_unresolved');
    expect(lines[0]).toBe('botmux: current_execution_unverified [reason=peer_scan_timeout]');
    expect(lines).toHaveLength(3);
    expect(lines.slice(1)).not.toEqual(generic.slice(1));
    expect(lines.slice(1)).not.toEqual(persistent.slice(1));
    expect(lines.join('\n')).not.toMatch(/\/login|auth request|OAuth/i);
    expect(lines.join('\n')).not.toMatch(/pid|fd|proc|load|负载|\d+ms/i);
  });

  it('embeds the platform credentials URL for platform re-authorization reasons', () => {
    const url = 'https://platform.example.test/credentials';
    const regionLines = identityRefusalLines(
      'bytedcli',
      'current_execution_unverified',
      'bytecloud_region_authorization_required',
      { authorizeUrl: url },
    );
    expect(regionLines[0]).toBe('botmux: current_execution_unverified [reason=bytecloud_region_authorization_required]');
    expect(regionLines[2]).toContain(`平台凭据页（${url}）`);

    const codebaseLines = identityRefusalLines(
      'bytedcli',
      'current_execution_unverified',
      'codebase_grant_authorization_required',
      { authorizeUrl: url },
    );
    expect(codebaseLines[2]).toContain(`平台凭据页（${url}）`);
  });

  it('renders dollar-pattern characters in the URL literally', () => {
    // String replacement treats `$&`/`$'` as substitution patterns; a URL path
    // containing them must survive unchanged.
    const weirdUrl = 'https://platform.example.test/cred$&';
    const lines = identityRefusalLines(
      'bytedcli',
      'current_execution_unverified',
      'bytecloud_region_authorization_required',
      { authorizeUrl: weirdUrl },
    );
    expect(lines[2]).toContain(`平台凭据页（${weirdUrl}）`);
    expect(lines[2]).not.toContain('平台凭据页平台凭据页');
  });

  it('keeps the original wording when no authorizeUrl is provided or for unrelated reasons', () => {
    const withoutUrl = identityRefusalLines(
      'bytedcli',
      'current_execution_unverified',
      'bytecloud_region_authorization_required',
    );
    // Behavior: with no URL the guidance must not embed any link; pin the stable
    // code/reason lines, not the exact Chinese sentence wording.
    expect(withoutUrl[0]).toBe('botmux: current_execution_unverified [reason=bytecloud_region_authorization_required]');
    expect(withoutUrl[2]).toContain('平台凭据页');
    expect(withoutUrl[2]).not.toMatch(/https?:\/\//);

    const unrelated = identityRefusalLines(
      'bytedcli',
      'current_execution_unverified',
      'lineage_unproven',
      { authorizeUrl: 'https://platform.example.test/credentials' },
    );
    expect(unrelated.join('\n')).not.toContain('https://platform.example.test/credentials');
  });
});

describe('resolveCurrentExecutionIdentity authorizeUrl filtering', () => {
  function fakeFetch(body: Record<string, unknown>, status = 403): typeof fetch {
    return (async () => new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  }

  it('surfaces a generic http(s) authorizeUrl for regional and codebase re-authorization refusals', async () => {
    for (const reason of ['bytecloud_region_authorization_required', 'codebase_grant_authorization_required'] as const) {
      await expect(resolveCurrentExecutionIdentity({
        ipcPort: 12345,
        sessionId: 'sess-1',
        larkAppId: 'cli_a1',
        tool: 'bytedcli',
        fetchImpl: fakeFetch({ reason, authorizeUrl: 'https://platform.example.test/credentials' }),
      })).rejects.toMatchObject({
        name: 'CurrentExecutionIdentityError',
        code: 'current_execution_unverified',
        reason,
        authorizeUrl: 'https://platform.example.test/credentials',
      });
    }
  });

  it('ignores unsafe authorizeUrl values and authorizeUrl on unrelated reasons', async () => {
    for (const [reason, authorizeUrl] of [
      ['bytecloud_region_authorization_required', 'https://platform.example.test/credentials?token=abc'],
      ['bytecloud_region_authorization_required', 'https://platform.example.test/credentials#hash'],
      ['bytecloud_region_authorization_required', 'https://user:pass@platform.example.test/credentials'],
      ['bytecloud_region_authorization_required', 'javascript:alert(1)'],
      ['lineage_unproven', 'https://platform.example.test/credentials'],
    ] as const) {
      let caught: unknown;
      try {
        await resolveCurrentExecutionIdentity({
          ipcPort: 12345,
          sessionId: 'sess-1',
          larkAppId: 'cli_a1',
          tool: 'bytedcli',
          fetchImpl: fakeFetch({ reason, authorizeUrl }),
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CurrentExecutionIdentityError);
      expect((caught as CurrentExecutionIdentityError).authorizeUrl).toBeUndefined();
    }
  });
});
