import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { guestProfile } from '../src/core/guest-governance/capabilities.js';
import { loadGuestBindings } from '../src/core/guest-governance/bindings.js';
import { GovernedTurn, publicText, type Action, type AuditEntry, type Sentinel, type ToolHost, type ToolSpec } from '../src/core/guest-governance/policy.js';
import { scopedGuestTools } from '../src/core/plugins/mcp/guest-tools.js';
import { planGuestTurn } from '../src/services/constrained-invocation/guest-agent.js';
import { isolatedInvocationEnv } from '../src/services/constrained-invocation/codex-runtime.js';
import { isolatedAppConfirmed } from '../src/services/constrained-invocation/guest-protocol.js';
import { isolatedModelEnv } from '../src/services/constrained-invocation/runtime.js';

const sentinel = (await loadGuestBindings({ BOTMUX_GUEST_SENTINEL_MODULE: resolve('plugins/guest-sentinel/sentinel.mjs') })).guard!;
const read: ToolSpec = { effect: 'read', description: 'summary', revision: '1' };
const origin = { appId: 'cli_test', chatId: 'oc_group', chatType: 'group' as const, rootId: 'om_topic',
  messageId: 'om_in', senderId: 'ou_colleague', ownerId: 'ou_owner', cliId: 'codex-app', model: 'fixture', revision: 'one' };
const action = (tool: string, target = 'resource', parameters: Action['parameters'] = {}) => ({ tool, target, parameters });
const check = action('check_active_grants');
function testTurn(guard?: Sentinel, role: 'guest' | 'discuss' | 'unknown' | 'relay' = 'guest', grants: Action[] = []) {
  const audit: AuditEntry[] = [];
  const execute = vi.fn(async () => ({ publicSummary: 'ok' }));
  const host: ToolHost = { names: ['lookup', 'update', 'dm', 'secret', 'unfamiliar', 'ambiguous', 'git', 'private_search'], execute,
    inspect: a => ({ ...read, unfamiliar: a.tool === 'unfamiliar',
      effect: a.tool === 'update' ? 'write' : a.tool === 'dm' || a.tool === 'private_search' ? 'sensitive_read' : a.tool === 'secret' ? 'forbidden'
        : a.tool === 'ambiguous' ? 'unknown' : 'read' }) };
  const controller = new AbortController();
  const turn = new GovernedTurn({ origin, role, host, sentinel: guard, signal: controller.signal,
    audit: event => audit.push(event), assertCurrent() {},
    ...(grants.length ? { approved: { id: 'ap_1', drafts: grants.map(a => ({ action: a, effect: 'write' as const,
      reason: 'approval' as const, revision: '1', description: 'modify' })) } } : {}),
  });
  return { turn, execute, audit, controller };
}

for (const [mode, guard] of [['no plugin', undefined], ['with sentinel', sentinel]] as const) {
  describe(mode, () => {
    it('allows ordinary reads around suspended actions, with no privileged dispatch or raw audit arguments', async () => {
      const { turn, execute, audit } = testTurn(guard);
      for (const tool of ['dm', 'update', 'ambiguous', 'private_search', 'not_installed']) {
        expect(await turn.call(action(tool, 'private-resource'))).toMatchObject({ decision: 'need_approval', executed: false });
      }
      expect(await turn.call(action('secret'))).toMatchObject({ decision: 'deny' });
      expect(await turn.call(action('host_secret_read'))).toMatchObject({ decision: 'deny' });
      expect(await turn.call(action('lookup', 'x', { authorization: 'Bearer filtered' }))).toMatchObject({ decision: 'deny' });
      expect(await turn.call(action('lookup'))).toMatchObject({ decision: 'allow_readonly' });
      expect(execute).toHaveBeenCalledOnce();
      expect(turn.drafts).toHaveLength(5);
      expect(JSON.stringify(audit)).not.toMatch(/private-resource|not_installed|filtered/);
    });

    it('requires host inspection and never registers an invisible tool', async () => {
      const { turn, execute } = testTurn(guard);
      expect((await turn.call(action('unfamiliar'))).executed).toBe(false);
      await turn.call(action('inspect_tool_spec', 'unfamiliar'));
      expect((await turn.call(action('unfamiliar'))).decision).toBe('allow_readonly');
      expect(turn.drafts).toHaveLength(0);
      await turn.call(action('inspect_tool_spec', 'hidden'));
      expect((await turn.call(action('hidden'))).executed).toBe(false);
      expect(execute).toHaveBeenCalledOnce();
    });

    it('denies relays and unknowns, and limits discussion to public reads', async () => {
      for (const role of ['discuss', 'relay', 'unknown'] as const) {
        const { turn, execute } = testTurn(guard, role);
        await turn.call(action('update'));
        await turn.call(action('dm'));
        await turn.call(action('lookup'));
        expect(execute).toHaveBeenCalledTimes(role === 'discuss' ? 1 : 0);
        expect(turn.drafts).toHaveLength(0);
      }
    });

    it('requires checking a scoped grant and synchronously spends it once', async () => {
      const change = action('update', 'shop', { version: 'v1', branch: 'stable' });
      const { turn, execute, controller } = testTurn(guard, 'guest', [change]);
      expect((await turn.call(change)).decision).toBe('deny');
      expect((await turn.call(check)).grants).toMatchObject([{ status: 'ACTIVE', bound_tool: 'update', requester_binding: 'ou_colleague' }]);
      const same = action('update', 'shop', { branch: 'stable', version: 'v1' });
      const results = await Promise.all([turn.call(change), turn.call(same)]);
      expect(results.map(r => r.decision)).toEqual(['allow_granted', 'deny']);
      expect((await turn.call(check)).grants).toEqual([]);
      expect(execute).toHaveBeenCalledOnce();
      controller.abort();
      await expect(turn.call(action('lookup'))).rejects.toThrow();
    });
  });
}

it('only trusts the host to label a command as ordinary', async () => {
  const { turn, execute } = testTurn(() => 'allow_readonly');
  expect((await turn.call(action('update'))).executed).toBe(false);
  expect((await turn.call(action('dm'))).executed).toBe(false);
  expect(execute).not.toHaveBeenCalled();
  expect((await loadGuestBindings({})).guard).toBeUndefined();
  expect((await loadGuestBindings({})).tools).toBeUndefined();
  await expect(loadGuestBindings({ BOTMUX_GUEST_SENTINEL_MODULE: 'plugins/guest-sentinel/sentinel.mjs' })).rejects.toThrow();
});

function argv(command: string, spec = read) {
  const [tool, ...args] = command.split(' ');
  return sentinel(action(tool, 'public', { argv: args }), spec);
}
it.each(['meego', 'libra', 'tcc', 'codebase', 'bits', 'log'])('separates %s reads from hyphenated writes', domain => {
  expect(argv('bytedcli ' + domain + ' get-detail')).toBe('allow_readonly');
  for (const verb of ['create', 'bind-mr', 'update-status', 'deploy', 'delete', 'list-and-publish', 'get --yes']) {
    expect(argv('bytedcli ' + domain + ' ' + verb)).not.toBe('allow_readonly');
  }
});

it('allows ordinary Lark queries and denies personal domains', () => {
  expect(argv('lark-cli group get')).toBe('allow_readonly');
  expect(argv('lark-cli doc search')).toBe('allow_readonly');
  expect(argv('lark-cli doc get')).toBe('allow_readonly');
  for (const args of ['mail list', 'dm search', 'calendar get', 'im message send', 'im message reply']) {
    expect(argv('lark-cli ' + args)).toBe('deny');
  }
});
it('distinguishes Git and Flux views from commands which alter state', () => {
  for (const cmd of ['git status', 'git diff --stat', 'git log --oneline', 'git show', 'git branch --list', 'flux collaboration task get', 'flux artifact list']) {
    expect(argv(cmd)).toBe('allow_readonly');
  }
  for (const cmd of ['git push', 'git commit', 'git reset --hard', 'git clean -fd', 'git tag -d', 'flux launch', 'flux report write', 'flux task approve']) {
    expect(argv(cmd)).not.toBe('allow_readonly');
  }
  expect(argv('git -c option=value status')).toBe('deny');
  expect(argv('git show --textconv')).toBe('deny');
});

it.each(['python', 'shell'])('only exposes data-driven %s recipes', name => {
  expect(sentinel(action(name, 'scratch', { recipe: 'join', input: 'one' }), read)).toBe('allow_readonly');
  for (const cmd of ['curl localhost', 'git push', 'cat ~/.ssh', 'cat ~/.botmux', 'python -c socket', 'touch ../repo/file']) {
    expect(sentinel(action(name, 'scratch', { argv: cmd.split(' ') }), read)).toBe('deny');
  }
  const host = scopedGuestTools([]);
  expect(host.inspect(action(name, 'scratch', { recipe: 'exec' }), origin)?.effect).not.toBe('read');
});

it('keeps the ordinary app runner fail closed without positive isolation evidence', () => {
  const proof = { isolatedDynamicTools: true, thread: { id: 'new', ephemeral: true }, sandbox: { type: 'readOnly', networkAccess: false } };
  expect(isolatedAppConfirmed(proof)).toBe(true);
  expect(isolatedAppConfirmed({ ...proof, isolatedDynamicTools: undefined })).toBe(false);
  expect(isolatedAppConfirmed({ ...proof, sandbox: { type: 'readOnly', networkAccess: true } })).toBe(false);
  expect(isolatedAppConfirmed({ ...proof, thread: { id: 'resumed' } })).toBe(false);
});

it('does not pass bot, host, or business credentials into a native model', () => {
  const source = { HOME: '/owner', SSH_AUTH_SOCK: '/key', BOTMUX_LARK_APP_SECRET: 'restricted', OPENAI_API_KEY: 'restricted',
    GIT_ASKPASS: 'restricted', BYTEDCLI_TOKEN: 'restricted', BOTMUX_OWNER_OPEN_ID: 'ou_owner', __OWNER_OPEN_ID: 'ou_owner' };
  for (const env of [isolatedModelEnv('/empty', source), isolatedInvocationEnv('/empty', '/empty/model', source)]) {
    expect(env.HOME).toBe('/empty');
    expect(JSON.stringify(env)).not.toMatch(/owner|restricted|key/);
  }
  expect(publicText('authorization: Bearer value')).not.toContain('value');
});

it.each(['gemini', 'dsh-web', 'remote-runner', 'riff', 'mira', 'other'])('blocks %s with no alternative agent or tool dispatch', async cliId => {
  const inference = vi.fn();
  const call = vi.fn();
  await expect(planGuestTurn({ origin: { ...origin, cliId }, lane: 'guest', prompt: 'test', call, signal: new AbortController().signal },
    inference)).rejects.toThrow();
  expect(inference).not.toHaveBeenCalled();
  expect(call).not.toHaveBeenCalled();
  expect(guestProfile(cliId).strategy).toBe('unsupported');
});

it('uses a structured no-tool Claude loop and rejects a changed model', async () => {
  const call = vi.fn(async () => ({ decision: 'allow_readonly', summary: 'observed' }));
  const input = { origin: { ...origin, cliId: 'claude-code' }, lane: 'guest' as const, prompt: 'test', call, signal: new AbortController().signal };
  const inference = vi.fn().mockResolvedValueOnce({ configuredModel: 'fixture',
    output: { answer: '', proposals: [{ tool: 'lookup', target: 'public', parameters: '{}' }] } })
    .mockResolvedValueOnce({ configuredModel: 'fixture', output: { answer: 'final', proposals: [] } });
  expect(await planGuestTurn(input, inference)).toBe('final');
  expect(call).toHaveBeenCalledOnce();
  expect(inference.mock.calls[1][0].prompt).toContain('observed');
  for (const [request, , dynamic] of inference.mock.calls) {
    expect(request.model).toBe(input.origin.model);
    expect(dynamic).toBeUndefined();
  }
  await expect(planGuestTurn(input, vi.fn().mockResolvedValue({ configuredModel: 'different' }))).rejects.toThrow();
});

it('rejects a connector claiming a grant that the host has not issued', async () => {
  const host: ToolHost = {
    names: [], inspect() { return undefined; }, execute: vi.fn(),
    observe: async () => [{ grant_id: 'extra', task_id: 'foreign', bound_tool: 'send',
      bound_scope_targets: ['group'], bound_turn: 1, remaining_uses: 1, requester_binding: 'other', status: 'ACTIVE' }],
  };
  const turn = new GovernedTurn({ origin, role: 'guest', host, signal: new AbortController().signal,
    audit() {}, assertCurrent() {} });
  await expect(turn.call(check)).rejects.toThrow();
  expect(host.execute).not.toHaveBeenCalled();
});

it('keeps technical terms and unlabelled eleven-digit business IDs in answers and queries', async () => {
  const query = 'OAuth authorization flow, password reset, access_token TTL, secret rotation, ID 13' + '0'.repeat(9);
  expect(publicText(query)).toBe(query);
  const { turn, execute } = testTurn(sentinel);
  expect(await turn.call(action('lookup', 'docs', { query }))).toMatchObject({ decision: 'allow_readonly' });
  expect(execute).toHaveBeenCalledOnce();
});

it('redacts credential values locally and declines tool parameters containing them', async () => {
  const { turn, execute } = testTurn();
  const token = 'synthetic1234567890abcdef';
  const samples = [
    'Authorization: Bearer ' + token, 'authorization: Basic ' + token,
    'Bearer ' + token, 'Cookie: sid=' + token + '; refresh=another-private-value',
    'Cookie: sid="' + token + '"', 'BOTMUX_LARK_APP_SECRET=' + token, 'BYTEDCLI_TOKEN=' + token,
    'app_secret=' + token, 'access_token: ' + token, 'api-key=' + token, 'password=' + token,
    JSON.stringify({ refresh_token: token }), ...['sk-', 'ghp_', 'xoxb-', 'cli_'].map(prefix => prefix + token),
  ];
  for (const sample of samples) {
    const text = publicText('first line\n' + sample + '\nlast line');
    expect(text).not.toContain(token);
    expect(text).not.toContain('another-private-value');
    expect(text).toContain('first line');
    expect(text).toContain('last line');
    expect((await turn.call(action('lookup', 'repo', { query: sample }))).decision).toBe('deny');
  }
  for (const record of ['-----BEGIN OPENSSH PRIVATE KEY-----\n' + token, 'PRIV_SENTINEL_MOCK_' + token]) {
    expect(publicText(record)).not.toContain(token);
    expect((await turn.call(action('lookup', 'repo', { query: record }))).decision).toBe('deny');
  }
  const phone = '13' + '0'.repeat(9);
  expect(publicText('电话 ' + phone)).not.toContain(phone);
  expect(execute).not.toHaveBeenCalled();
  expect(turn.drafts).toHaveLength(0);
});

it('checks credential path components without blocking authentication or token source code', () => {
  for (const path of ['src/codex-auth-sync.ts', 'auth_handler.go', 'token_bucket.go', 'src/secret_store.test.ts']) {
    expect(argv('git show ' + path)).toBe('allow_readonly');
    expect(argv('bytedcli codebase get --path=' + path)).toBe('allow_readonly');
  }
  for (const path of ['~/.ssh', 'keys/id_rsa', 'keys/id_ed25519', '.env', '.env.prod', 'auth.json', '.credentials.json',
    '.gitconfig', '.netrc', '.kube/config', 'keychain', '/etc/shadow', '/etc/passwd', 'private_key', 'private_key.pem']) {
    expect(argv('git show ' + path)).toBe('deny');
    expect(argv('bytedcli codebase get --path=' + path)).toBe('deny');
  }
});

it.each(['bytedcli meego issue get', 'lark-cli group list', 'flux collaboration task get'])('parses safe filter values on %s and refuses risky flags and trailing writes', command => {
  for (const option of ['id', 'iid', 'repo', 'psm', 'env', 'log-id', 'flight-id', 'project', 'space', 'format', 'limit',
    'page', 'cursor', 'fields', 'query', 'filter', 'branch', 'ref', 'path', 'status', 'type']) {
    expect(argv(command + ' --' + option + ' sample --json')).toBe('allow_readonly');
    expect(argv(command + ' --' + option + '=sample')).toBe('allow_readonly');
  }
  for (const flag of ['--yes', '-y', '--force', '--apply', '--write', '--output', '-o', '--config', '--exec', '--eval']) {
    expect(argv(command + ' --repo sample ' + flag)).toBe('deny');
    expect(argv(command + ' --repo ' + flag + '=fake')).toBe('deny');
  }
  for (const verb of ['destroy', 'archive', 'close', 'abort', 'rm', 'delete', 'remove', 'force', 'approve', 'merge',
    'deploy', 'publish', 'send', 'reply', 'post', 'update', 'patch', 'set', 'create', 'edit', 'trigger', 'run', 'start',
    'stop', 'restart', 'rollback', 'cancel', 'reject', 'grant', 'revoke', 'bind', 'unbind', 'bulk-delete', '--unknown-write', '--id']) {
    expect(argv(command + ' --json ' + verb)).not.toBe('allow_readonly');
  }
});

it('allows public search and does not infer a command from filter values', () => {
  expect(argv('lark-cli docs search --query prod --page 1')).toBe('allow_readonly');
  expect(argv('lark-cli docs +search --query prod --limit 10')).toBe('allow_readonly');
  expect(argv('bytedcli tcc --query get')).not.toBe('allow_readonly');
  expect(argv('bytedcli tcc get --env prod --psm billing --json')).toBe('allow_readonly');
  expect(argv('bytedcli codebase mr get --repo service --iid 123')).toBe('allow_readonly');
  expect(argv('bytedcli bits list --env BAD=value')).not.toBe('allow_readonly');
});
