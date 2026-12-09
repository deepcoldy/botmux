import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LarkDocumentDeadline } from '../src/core/lark-document-budget.js';
import { executeHostLarkDocument, transferLarkDocumentOwner, verifyLarkDocumentOwner } from '../src/core/lark-document-executor.js';
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lark-host-executor-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs(); vi.useRealTimers(); });
const metadata = `case "$*" in
  --help) printf '%s\n' 'Usage:' '  lark-cli [command]' 'Available Commands:' '  docs commands' 'Flags:' '  -h, --help   help'; exit 0;;
  'docs --help') printf '%s\n' 'Usage:' '  lark-cli docs [command]' 'Available Commands:' '  +create command' 'Flags:' '  -h, --help   help'; exit 0;;
  'docs +create --help') printf '%s\n' 'Usage:' '  lark-cli docs +create [flags]' 'Flags:' '      --as string   identity' '      --content string   content' '      --title string   title' '      --dry-run   preview' '  -h, --help   help'; exit 0;;
esac
`;
describe('host native document execution', () => {
  it('uses a fresh config, fixed Bot token and literal request content without inherited user credentials', async () => {
    const binary = join(dir, 'native-cli');
    writeFileSync(binary, '#!/bin/sh\n' + metadata + 'if test "$2" = "--help"; then exit 0; fi\nif test "$LARKSUITE_CLI_USER_ACCESS_TOKEN" != ""; then exit 2; fi\nif test "$FEISHU_USER_ACCESS_TOKEN" != ""; then exit 3; fi\nif test "$LARKSUITE_CLI_TENANT_ACCESS_TOKEN" != "bot-token"; then exit 4; fi\nif test "$LARKSUITE_CLI_CONFIG_DIR" = "caller-config"; then exit 5; fi\ncase "$4" in @/*) exit 6;; esac\ncat "${4#@}"\n');
    chmodSync(binary, 0o700);
    vi.stubEnv('LARKSUITE_CLI_USER_ACCESS_TOKEN', 'user-secret'); vi.stubEnv('FEISHU_USER_ACCESS_TOKEN', 'user-secret'); vi.stubEnv('LARKSUITE_CLI_CONFIG_DIR', 'caller-config');
    const result = await executeHostLarkDocument({ command: 'docs +create', requestId: 'req', options: { content: '{"data":{"document":{"document_id":"doc_native"}}}' } }, {
      appId: 'cli_target', brand: 'feishu', token: 'bot-token', binary,
    });
    expect(result).toMatchObject({ data: { document: { document_id: 'doc_native' } } });
  });
  it('preserves document id but reports a nonzero native partial creation as failure', async () => {
    const binary = join(dir, 'native-cli');
    writeFileSync(binary, '#!/bin/sh\n' + metadata + 'printf \'%s\\n\' \'{"ok":true,"data":{"document":{"document_id":"doc_partial"}}}\'\nexit 9\n'); chmodSync(binary, 0o700);
    const result = await executeHostLarkDocument({ command: 'docs +create', requestId: 'req', options: { title: 'R' } }, { appId: 'cli_target', brand: 'feishu', token: 'bot-token', binary });
    expect(result).toMatchObject({ ok: false, native_exit_code: 9, data: { document: { document_id: 'doc_partial' } } });
  });
  it('rejects supplied host paths before spawning', async () => {
    await expect(executeHostLarkDocument({ command: 'docs +create', requestId: 'req', options: { content: '<img path="@/etc/passwd"/>' } }, {
      appId: 'cli_target', brand: 'feishu', token: 'bot-token', binary: '/does-not-exist',
    })).rejects.toThrow('local_resource');
  });
  it('enforces output limits and kills its child on timeout', async () => {
    const binary = join(dir, 'native-cli'); writeFileSync(binary, '#!/bin/sh\n' + metadata + 'exec sleep 30\n'); chmodSync(binary, 0o700);
    await expect(executeHostLarkDocument({ command: 'docs +create', requestId: 'req', options: { title: 'Title' } }, {
      appId: 'cli_target', brand: 'feishu', token: 'bot-token', binary, timeoutMs: 30,
    })).rejects.toThrow('timeout');
  });
  it('decodes a multibyte title whose bytes are split across stdout chunks', async () => {
    // 报 = E6 8A A5; split after its first two bytes so a per-chunk UTF-8
    // decode would insert U+FFFD and corrupt the persisted title.
    const binary = join(dir, 'native-cli-utf8');
    const script = [
      `printf '%s' '{"data":{"document":{"document_id":"doc_utf8","title":"'`,
      `printf '\\346\\212'`,
      'sleep 0.1',
      `printf '\\245\\345\\221\\212'`,
      `printf '%s' '"}}}'`,
    ].join('\n');
    writeFileSync(binary, '#!/bin/sh\n' + metadata + script + '\n'); chmodSync(binary, 0o700);
    const result = await executeHostLarkDocument({ command: 'docs +create', requestId: 'req', options: { title: '报告' } }, {
      appId: 'cli_target', brand: 'feishu', token: 'bot-token', binary,
    });
    expect((result as any).data.document.title).toBe('报告');
  });
});
describe('owner transfer API protocol', () => {
  it('keeps old Bot edit and verifies exact returned document and owner ids', async () => {
    let payload: any;
    const client: any = { drive: { permissionMember: { transferOwner: async (p: any) => { payload = p; return { code: 0 }; }, auth: async () => ({ code: 0, data: { auth_result: true } }) }, meta: { batchQuery: async () => ({ code: 0, data: { metas: [{ doc_token: 'doc_id', owner_id: 'ou_target' }] } }) } } };
    const recipient = { memberType: 'openid' as const, memberId: 'ou_target', openId: 'ou_target', source: 'requester' as const };
    await transferLarkDocumentOwner(client, 'doc_id', recipient);
    expect(payload).toMatchObject({ data: { member_type: 'openid', member_id: 'ou_target' }, params: { type: 'docx', remove_old_owner: false, old_owner_perm: 'edit' }, path: { token: 'doc_id' } });
    expect(await verifyLarkDocumentOwner(client, 'doc_id', recipient)).toBe(true);
    client.drive.meta.batchQuery = async () => ({ code: 0, data: { metas: [{ doc_token: 'wrong_doc', owner_id: 'ou_target' }] } });
    expect(await verifyLarkDocumentOwner(client, 'doc_id', recipient)).toBe(false);
  });  it('retires owner verification before late metadata can start another API call', async () => {
    vi.useFakeTimers(); const deadline = new LarkDocumentDeadline(100);
    const auth = vi.fn(async () => ({ code: 0, data: { auth_result: true } }));
    const client: any = { drive: { permissionMember: { auth }, meta: { batchQuery: async () => {
      await new Promise(r => setTimeout(r, 200)); return { code: 0, data: { metas: [{ doc_token: 'doc_id', owner_id: 'ou_target' }] } };
    } } } };
    const operation = verifyLarkDocumentOwner(client, 'doc_id', { memberType: 'openid', memberId: 'ou_target', openId: 'ou_target', source: 'requester' }, deadline.signal);
    // Attach a normal rejection observer before advancing time. Unlike bun's
    // expect(pending).rejects this does not block fake timers, and unlike a late
    // try/catch it cannot produce an unhandled rejection in vitest.
    const observed = operation.catch(caught => caught as unknown);
    await vi.advanceTimersByTimeAsync(101);
    const error = await observed;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('timed_out');
    await vi.advanceTimersByTimeAsync(200);
    expect(auth).not.toHaveBeenCalled(); deadline.dispose();
  });

});
