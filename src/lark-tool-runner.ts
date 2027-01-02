import { execFileSync, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { hostLarkDocumentCommand, larkDocumentTarget, normalizeLarkDocumentRequest, LARK_DOCUMENT_INPUT_LIMIT, LARK_DOCUMENT_FILE_LIMIT } from './core/lark-document-command.js';
import { readLarkToolBinding, parseLarkToolInvocation, larkToolChildEnv, larkToolPassthroughEnv, LARK_TOOL_ROUTE, larkToolPrompt } from './core/lark-tool-binding.js';
import { LARK_DOCUMENT_CLIENT_TIMEOUT_MS } from './core/lark-document-budget.js';
import { larkToolExecutionArgs } from './core/lark-tool-command.js';
import {
  createLarkToolLoopbackTransport,
  LARK_TOOL_LOOPBACK_HELPER_ARGV,
  runLarkToolLoopbackHelper,
  type LarkToolLoopbackTransport,
} from './core/lark-tool-loopback-transport.js';
import { isHeadlessSessionChatId } from './core/types.js';
import { GRANT_ROUTE_CLIENT_TIMEOUT_MS } from './platform/credential-grant-budget.js';
import {
  CurrentExecutionIdentityError,
  IDENTITY_REFUSAL_REASONS,
  type IdentityRefusalReason,
} from './cli/current-execution.js';
import { identityRefusalLines } from './cli/identity-refusal-guidance.js';
import { findOnlineDaemon, parseDaemonIpcPort } from './utils/daemon-discovery.js';
import { LARK_TOOL_PROXY_PORTS_ENV, parseLarkToolProxyPorts, startLarkToolProxy, type LarkToolProxyRequest, type LarkToolProxyResponse } from './core/lark-tool-proxy.js';

const isLarkAppId = (value: string): boolean => /^cli_[A-Za-z0-9]{4,64}$/.test(value);

/** `（<name>）` of the user this machine's own lark-cli is logged in as, or nothing when it does not say. Run here, in the caller's own environment, like the call itself. */
function machineUserSuffix(realBinary: string): string {
  try {
    const out = execFileSync(realBinary, ['auth', 'status', '--json'], {
      env: larkToolPassthroughEnv(process.env), encoding: 'utf8', timeout: 5_000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const status = JSON.parse(out) as { userName?: unknown; identities?: { user?: { userName?: unknown; name?: unknown } } };
    const value = status.userName ?? status.identities?.user?.userName ?? status.identities?.user?.name;
    const name = typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, 64) : '';
    return name ? `（${name}）` : '';
  } catch { return ''; }
}

async function mainWithTransport(transport: LarkToolLoopbackTransport): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === '__lark-tool-runner') argv.shift();
  if (argv[0] !== '--binding' || !argv[1] || argv[2] !== '--') throw new Error('Invalid managed lark-cli invocation');
  const binding = readLarkToolBinding(argv[1]);
  const invocation = parseLarkToolInvocation(argv.slice(3), binding, command => execFileSync(
    binding.realBinary, [...command, '--help'], {
      env: larkToolChildEnv(process.env, binding), encoding: 'utf8',
      timeout: 5_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    },
  ));
  const isPassthrough = Boolean(invocation.passthroughProfile);
  if (isPassthrough && !invocation.offline && process.env.BOTMUX_AS) {
    throw new Error('BOTMUX_AS cannot be used with --profile: that call runs with the profile\'s own login, not as a person of the turn');
  }
  let identity: { mode: 'bot' | 'user'; credential: string; appId?: string; brand?: 'feishu' | 'lark' } | undefined;
  let native = false;
  let hostedForward: ((request: LarkToolProxyRequest) => Promise<LarkToolProxyResponse>) | undefined;
  let ownerReadForward: ((request: LarkToolProxyRequest) => Promise<LarkToolProxyResponse>) | undefined;
  let ownerReadBrand: 'feishu' | 'lark' | undefined;
  let ownerDocumentEditForward: ((request: LarkToolProxyRequest) => Promise<LarkToolProxyResponse>) | undefined;
  let ownerDocumentEditBrand: 'feishu' | 'lark' | undefined;
  if (!invocation.offline) {
    const port = parseDaemonIpcPort(findOnlineDaemon(binding.appId, binding.dataDir)?.ipcPort)
      ?? binding.ipcPort ?? Number(process.env.BOTMUX_DAEMON_IPC_PORT);
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) throw new Error('The bound bot daemon is unavailable');
    // An explicit BOTMUX_AS names the turn speaker and takes the ordinary
    // user-credential path; the Owner read-only delegation marker is mutually
    // exclusive with `as` in the daemon's request validation.
    const explicitActor = Boolean(process.env.BOTMUX_AS);
    const ownerReadOnly = invocation.mode === 'user' && !isPassthrough && invocation.risk === 'read' && !explicitActor;
    const ownerDocumentEditTarget = invocation.mode === 'user' && !isPassthrough && invocation.risk === 'write'
      && invocation.command.join(' ') === 'docs +update' && !explicitActor ? larkDocumentTarget(invocation) : undefined;
    const payload = JSON.stringify({ mode: invocation.mode, ...(isPassthrough ? { policyOnly: true } : {}),
      ...(invocation.mode === 'user' && explicitActor ? { as: process.env.BOTMUX_AS } : {}),
      ...(ownerReadOnly ? { ownerReadOnly: true } : {}) });
    // `--as user` can run a platform credential grant inside this request.
    const request = async (body: string, timeoutMs = GRANT_ROUTE_CLIENT_TIMEOUT_MS) => {
      const response = await transport.request({
        url: `http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(binding.sessionId)}/${LARK_TOOL_ROUTE}`,
        method: 'POST', headers: { 'content-type': 'application/json', 'x-botmux-lark-session': binding.accessKey },
        body, timeoutMs,
      });
      const result = JSON.parse(response.body) as { ok?: boolean; policyOnly?: boolean; appId?: string; mode?: string;
        credentialType?: string; credential?: string; native?: boolean; error?: string; code?: string;
        issuer?: string; actingAs?: string; brand?: string; userName?: string;
        hosted?: boolean; botResponse?: LarkToolProxyResponse; reason?: string;
        ownerReadDelegated?: boolean; ownerReadResponse?: LarkToolProxyResponse;
        ownerDocumentEditDelegated?: boolean; ownerDocumentEditResponse?: LarkToolProxyResponse;
        documentId?: string; operations?: string[];
        documentDelivery?: boolean; documentDeliveryRequired?: boolean; documentIdentity?: string; result?: Record<string, unknown> };
      if (response.status < 200 || response.status >= 300 || result.ok !== true) {
        const code = result.error ?? result.code ?? 'lark_tool_identity_unavailable';
        const reason = typeof result.reason === 'string'
          && (IDENTITY_REFUSAL_REASONS as readonly string[]).includes(result.reason)
          ? result.reason as IdentityRefusalReason : undefined;
        if (reason) throw new CurrentExecutionIdentityError(code, reason);
        if (body === payload && ownerReadOnly && invocation.sawAs && !process.env.BOTMUX_AS && response.status === 403
          && result.reason === undefined && code === 'The current requesting user could not be verified') {
          throw new Error(`${code}\nbotmux: 会话无法核验请求人，本次 --as user 只读查询未执行，并非飞书拒绝访问该资源。`
            + '\nbotmux: 仅当已确认本次读取获授权、目标在本机器人可读的群或文档内且不要求用户身份时，可用 --as bot 重试同一读取。'
            + '授权不明或遇安全拦截请停止；写操作不得换身份。');
        }
        throw new Error(code);
      }
      return result;
    };
    let result;
    if (ownerDocumentEditTarget) {
      try {
        result = await request(JSON.stringify({ mode: 'user', ownerDocumentEditOnly: true,
          ownerDocumentEditDocumentId: ownerDocumentEditTarget }));
      } catch (error) {
        // Only the generic "no edit grant available" refusal may reuse the
        // ordinary identity path. A native-lark worker refusal is an explicit
        // Owner-delegation boundary: the daemon rejects before comparing the
        // grant document, and retrying with the plain request would switch to
        // the machine login (a different, unbound identity) and could edit a
        // document outside the grant. Keep the explicit failure (exit 77).
        if (error instanceof Error && error.message === 'owner_document_edit_unavailable') result = await request(payload);
        else throw error;
      }
    } else {
      result = await request(payload);
    }
    const command = invocation.command.join(' '), target = larkDocumentTarget(invocation);
    if (isPassthrough && command === 'docs +create' && (result.documentDelivery === true || result.documentDeliveryRequired === true)) throw new Error('document_delivery_foreign_profile_unsupported');
    const canonicalCreate = /^lark-cli docs \+create(?:\s|$)/.test(invocation.usage);
    if (canonicalCreate && command !== 'docs +create' && (result.documentDelivery === true || result.documentDeliveryRequired === true)) throw new Error('document_delivery_unsupported_create_alias');
    const documentCandidate = command === 'docs +create' || !!target;
    if (!isPassthrough && documentCandidate && (result.documentDelivery === true || result.documentDeliveryRequired === true)) {
      // Classify a target before imposing delivery-only restrictions. When the
      // policy is eligible but this execution cannot be attested (macOS, degraded
      // peer proof), policyOnly reports documentIdentity=user; such unregistered
      // documents must keep their ordinary identity path instead of failing the
      // whole command. Only a proven managed classification takes over.
      const policy = target ? await request(JSON.stringify({ mode: 'bot', policyOnly: true, documentId: target })) : undefined;
      const managed = command === 'docs +create'
        ? result.documentDelivery === true
        : policy?.documentIdentity === 'bot';
      if (managed) {
        if (process.env.BOTMUX_AS) throw new Error('BOTMUX_AS cannot select the document owner; delivery uses the authenticated requester of this turn');
        if (command === 'docs +create' && result.documentDelivery !== true) throw new Error('document_delivery_current_execution_unverified');
        if (policy && policy.documentDelivery !== true) throw new Error('document_delivery_policy_changed');
        if (hostLarkDocumentCommand(command)) {
          const readBytes = async (path: string, limit: number) => {
            const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
            try { const stat = await file.stat(); if (!stat.isFile() || stat.size > limit) throw new Error('document_delivery_input_limit');
              const bytes = await file.readFile(); if (bytes.length > limit) throw new Error('document_delivery_input_limit'); return bytes;
            } finally { await file.close(); }
          };
          const documentRequest = await normalizeLarkDocumentRequest(invocation, {
            readText: async path => (await readBytes(path, LARK_DOCUMENT_INPUT_LIMIT)).toString('utf8'),
            readFile: async path => ({ name: basename(path).replace(/[^A-Za-z0-9_.-]/g, '_').slice(-200) || 'attachment', base64: (await readBytes(path, LARK_DOCUMENT_FILE_LIMIT)).toString('base64') }),
            readStdin: () => new Promise<string>((resolve, reject) => {
              const chunks: Buffer[] = []; let size = 0;
              const timer = setTimeout(() => finish(new Error('document_delivery_stdin_timeout')), 10_000);
              const data = (chunk: Buffer) => { size += chunk.length; if (size > LARK_DOCUMENT_INPUT_LIMIT) finish(new Error('document_delivery_input_limit')); else chunks.push(chunk); };
              const end = () => finish(); const error = () => finish(new Error('document_delivery_stdin_failed'));
              const finish = (err?: Error) => { clearTimeout(timer); process.stdin.off('data', data); process.stdin.off('end', end); process.stdin.off('error', error);
                if (err) reject(err); else resolve(Buffer.concat(chunks).toString('utf8')); };
              process.stdin.on('data', data); process.stdin.once('end', end); process.stdin.once('error', error); process.stdin.resume();
            }),
          });
          const delivery = await request(JSON.stringify({ mode: 'bot', documentRequest }), LARK_DOCUMENT_CLIENT_TIMEOUT_MS);
          if (!delivery.result || typeof delivery.result !== 'object') throw new Error('document_delivery_invalid_result');
          process.stdout.write(`${JSON.stringify(delivery.result)}\n`);
          const deliveryStatus = (delivery.result.document_delivery as { status?: string } | undefined)?.status;
          if (delivery.result.ok === false || deliveryStatus && deliveryStatus !== 'verified') {
            process.stderr.write(`botmux: document_delivery_${deliveryStatus ?? 'native_failed'}; preserve the returned document_id and resume using docs +fetch --doc <document_id> --as bot. Do not rerun +create in a later turn.\n`);
            process.exitCode = 77;
          }
          return;
        }
        const resourceCommands = ['docs +whiteboard-update', 'whiteboard +update', 'whiteboard +query', 'whiteboard +export',
          'docs +media-download', 'docs +media-preview', 'docs +resource-download', 'docs +resource-delete'];
        if (!resourceCommands.includes(command)) throw new Error('document_delivery_unsupported_tracked_operation');
        invocation.mode = 'bot';
        result = await request(JSON.stringify({ mode: 'bot', documentId: target }));
      }
    }
    const ownerDocumentEditDelegated = result.ownerDocumentEditDelegated === true;
    if (ownerDocumentEditDelegated) {
      if (isPassthrough || invocation.mode !== 'user' || invocation.risk !== 'write'
        || invocation.command.join(' ') !== 'docs +update' || process.env.BOTMUX_AS
        || !ownerDocumentEditTarget || result.mode !== 'user'
        || result.documentId !== ownerDocumentEditTarget
        || !Array.isArray(result.operations) || !result.operations.includes('docs +update')
        || typeof result.appId !== 'string' || !isLarkAppId(result.appId)
        || (result.brand !== undefined && !['feishu', 'lark'].includes(result.brand))) {
        throw new Error('The Owner document edit delegation does not match this invocation');
      }
      ownerDocumentEditBrand = (result.brand as 'feishu' | 'lark' | undefined) ?? binding.brand;
      ownerDocumentEditForward = async ownerDocumentEditRequest => {
        const forwarded = await request(JSON.stringify({ mode: 'user', ownerDocumentEditRequest }), 125_000);
        if (forwarded.ownerDocumentEditDelegated !== true || !forwarded.ownerDocumentEditResponse) {
          throw new Error('The Owner document edit proxy response does not match this invocation');
        }
        return forwarded.ownerDocumentEditResponse;
      };
      identity = { mode: 'user', credential: '', appId: result.appId, brand: ownerDocumentEditBrand };
      process.stderr.write('botmux: --as user 使用 Owner 已授权身份编辑指定文档\n');
    }
    const ownerReadDelegated = !ownerDocumentEditDelegated && result.ownerReadDelegated === true;
    if (ownerReadDelegated) {
      if (isPassthrough || invocation.mode !== 'user' || invocation.risk !== 'read' || process.env.BOTMUX_AS) {
        throw new Error('Owner read delegation is only available for read-only --as user calls');
      }
      if (result.mode !== 'user' || typeof result.appId !== 'string' || !isLarkAppId(result.appId)
        || (result.brand !== undefined && !['feishu', 'lark'].includes(result.brand))) {
        throw new Error('The Owner read identity does not match this invocation');
      }
      ownerReadBrand = (result.brand as 'feishu' | 'lark' | undefined) ?? binding.brand;
      ownerReadForward = async ownerReadRequest => {
        const forwarded = await request(JSON.stringify({ mode: 'user', ownerReadRequest }), 125_000);
        if (forwarded.ownerReadDelegated !== true || !forwarded.ownerReadResponse) {
          throw new Error('The Owner read proxy response does not match this invocation');
        }
        return forwarded.ownerReadResponse;
      };
      identity = { mode: 'user', credential: '', appId: result.appId, brand: ownerReadBrand };
      process.stderr.write('botmux: --as user 使用 Owner 已授权身份只读代读\n');
    }
    // The daemon says `native` when this bot leaves `--as user` to the machine's own lark-cli login.
    native = invocation.mode === 'user' && !ownerReadDelegated && !ownerDocumentEditDelegated && result.native === true;
    let machine = false;
    if (native && !isPassthrough && process.platform === 'linux') {
      result = await request(JSON.stringify({ mode: 'user', machineCredential: true }));
      if (result.issuer !== 'machine' || result.native === true || !['feishu', 'lark'].includes(result.brand ?? '')) {
        throw new Error('The lark-cli machine identity does not match this invocation');
      }
      native = false; machine = true;
    }
    if (native || machine) {
      const name = typeof result.userName === 'string' ? result.userName.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, 64) : '';
      const suffix = machine ? (name ? `（${name}）` : '') : machineUserSuffix(binding.realBinary);
      process.stderr.write(`botmux: --as user 使用本机 lark-cli 登录${suffix}\n`);
    }
    if (isPassthrough && result.policyOnly !== true) throw new Error('The lark-cli policy check did not complete');
    if (!native && !isPassthrough && !ownerReadDelegated && !ownerDocumentEditDelegated) {
      if (invocation.mode === 'bot' && result.hosted === true) {
        if (result.appId !== binding.appId || result.mode !== 'bot' || result.credential !== undefined) throw new Error('The lark-cli identity does not match this invocation');
        hostedForward = async botRequest => {
          const forwarded = await request(JSON.stringify({ mode: 'bot', botRequest }), 125_000);
          if (forwarded.appId !== binding.appId || forwarded.mode !== 'bot' || forwarded.hosted !== true || !forwarded.botResponse) {
            throw new Error('The hosted lark-cli response does not match this invocation');
          }
          return forwarded.botResponse;
        };
      } else {
        const credentialType = invocation.mode === 'bot' ? 'tenant_access_token' : 'user_access_token';
        // A user grant issued by the botmux platform belongs to the platform's own
        // application; the daemon says so explicitly. Bot calls and every other user
        // grant stay pinned to the bound application.
        const externalUser = invocation.mode === 'user' && (result.issuer === 'platform' || machine)
          && typeof result.appId === 'string' && isLarkAppId(result.appId);
        if ((externalUser ? false : result.appId !== binding.appId) || result.mode !== invocation.mode
          || result.credentialType !== credentialType || typeof result.credential !== 'string' || !result.credential) {
          throw new Error('The lark-cli identity does not match this invocation');
        }
        identity = { mode: invocation.mode, credential: result.credential, ...(externalUser ? { appId: result.appId } : {}),
          ...(machine ? { brand: result.brand as 'feishu' | 'lark' } : {}) };
        // No person started this turn: the daemon used the bot owner's own grant.
        if (invocation.mode === 'user' && result.actingAs === 'owner') {
          process.stderr.write('botmux: 本轮没有真人发起，--as user 使用 bot 主人的飞书授权\n');
        }
      }
    }
  }
  if (invocation.showHelp) {
    process.stderr.write(`botmux: ${larkToolPrompt(binding.appId, process.env.LANG?.startsWith('zh') ? 'zh' : 'en', isHeadlessSessionChatId(process.env.BOTMUX_CHAT_ID ?? ''), binding.userNative === true)}\n`);
  }
  const args = larkToolExecutionArgs(invocation);
  const childEnv = isPassthrough || native
    ? larkToolPassthroughEnv(process.env)
    : larkToolChildEnv(process.env, binding, identity);
  const proxyPorts = parseLarkToolProxyPorts(process.env[LARK_TOOL_PROXY_PORTS_ENV]);
  const hostedProxy = hostedForward ? await startLarkToolProxy({ brand: binding.brand, forward: hostedForward, ports: proxyPorts })
    : ownerReadForward ? await startLarkToolProxy({ brand: ownerReadBrand ?? binding.brand, forward: ownerReadForward,
      ports: proxyPorts, tokenEnv: 'user' })
    : ownerDocumentEditForward ? await startLarkToolProxy({ brand: ownerDocumentEditBrand ?? binding.brand,
      forward: ownerDocumentEditForward, ports: proxyPorts, tokenEnv: 'user' }) : undefined;
  Object.assign(childEnv, hostedProxy?.env);
  try {
    const child = spawn(binding.realBinary, args, {
      env: childEnv, cwd: process.cwd(), stdio: 'inherit',
    });
    const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
    const onTerm = () => forward('SIGTERM');
    const onInt = () => forward('SIGINT');
    process.on('SIGTERM', onTerm); process.on('SIGINT', onInt);
    await new Promise<void>(resolve => {
      child.once('error', () => { process.stderr.write('botmux: lark-cli is unavailable; the command was not executed.\n'); process.exitCode = 127; resolve(); });
      child.once('close', (code, signal) => {
        process.removeListener('SIGTERM', onTerm); process.removeListener('SIGINT', onInt);
        process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143); resolve();
      });
    });
  } finally { await hostedProxy?.close(); }
}

async function main(): Promise<void> {
  const transport = createLarkToolLoopbackTransport({ useHelper: process.platform === 'linux' });
  try {
    await mainWithTransport(transport);
  } finally {
    await transport.close();
  }
}

const entryArgs = process.argv.slice(2);
const helperMode = entryArgs[0] === LARK_TOOL_LOOPBACK_HELPER_ARGV
  || (entryArgs[0] === '__lark-tool-runner' && entryArgs[1] === LARK_TOOL_LOOPBACK_HELPER_ARGV);
if (helperMode) {
  await runLarkToolLoopbackHelper();
} else {
  await main().catch(error => {
    const lines = error instanceof CurrentExecutionIdentityError
      ? identityRefusalLines('lark-cli', error.code, error.reason)
      : [`botmux: ${error instanceof Error ? error.message : 'lark_tool_identity_unavailable'}`];
    process.stderr.write(`${lines.join('\n')}\n`);
    process.exitCode = 77;
  });
}
