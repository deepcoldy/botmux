import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { snapshotBytedcliRuntimeTrees } from './bytedcli-runtime-integrity.js';
import { bytedcliMinimalEnv, BytedcliBrokerError, type BytedcliTrustedCli } from './bytedcli-broker-process.js';
import { isolateBytedcliInvocation } from './bytedcli-isolated-process.js';
import type { BytedcliHostApiRunner } from './bytedcli-skill-api-transport.js';
import { parseBytedcliUpstreamDiagnostics, type BytedcliUpstreamDiagnostics } from '../cli/bytedcli-exec-protocol.js';
import { extractTextDiagnostics } from './bytedcli-diagnostic-text.js';
export function discoverSkillMcpRuntime(packageRoot: string | undefined, node: string): BytedcliTrustedCli | undefined {
  if (!packageRoot) return undefined;
  try {
    if (!isAbsolute(packageRoot) || !isAbsolute(node)) return undefined;
    const root = realpathSync(packageRoot), executable = realpathSync(node), entry = join(root, 'dist/index.js');
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    if (manifest.name !== '@byted/mcp-proxy' || manifest.version !== '1.3.21' || manifest.bin?.['mcp-proxy'] !== 'dist/index.js') return undefined;
    const frozen = snapshotBytedcliRuntimeTrees(entry, root, executable);
    return Object.freeze({ executable, prefixArgs: Object.freeze([entry]), path: dirname(executable), version: '0.199.0',
      protectedPaths: frozen.protectedPaths, stillCurrent: frozen.stillCurrent });
  } catch { return undefined; }
}
/** Fixed one-tool JSON-RPC protocol. The pinned proxy may discover its fixed server tools at startup; no caller-selected tools, downloads, profile/cookie
 * lookup, inherited env or general MCP execution. Reuses executor ownership. */
export function createSkillMcpRunner(runtime: BytedcliTrustedCli | undefined, network: Readonly<NodeJS.ProcessEnv>): BytedcliHostApiRunner {
  return async input => {
    if (!runtime || !runtime.stillCurrent() || !input.requestRoot || !input.home || !input.cwd) throw new BytedcliBrokerError('executor_unavailable');
    let server:string,tool:string;
    try{const target=new URL(input.descriptor.url);server=target.hostname;tool=target.pathname.slice(1);
      if(target.protocol!=='mcp:'||target.username||target.password||target.search||target.hash||!server||!tool
        ||!/^[A-Za-z0-9_.-]{1,256}$/.test(server)||!/^[A-Za-z0-9_-]{1,128}$/.test(tool))throw new Error('invalid_mcp_target');
    }catch{throw new BytedcliBrokerError('unsupported_operation');}
    if (input.lease.realm && input.lease.realm !== 'bytecloud') throw new BytedcliBrokerError('unsupported_operation');
    const invocation = isolateBytedcliInvocation({ executable: runtime.executable, argv: runtime.prefixArgs!, cwd: input.cwd,
      env: { ...bytedcliMinimalEnv(input.home, input.cwd, runtime.path, network), USER_JWT_TOKEN: input.lease.jwt,
        MCP_SERVER_PSM: server, MCP_GATEWAY_REGION: 'CN',
        MCP_SERVER_TOOL_ALLOW_LIST: tool, MCP_REQUEST_TIMEOUT_MS: '20000', LOG_LEVEL: 'info' },
      signal: input.signal, timeoutMs: 30000, outputLimitBytes: input.outputLimitBytes }, runtime, input.requestRoot);
    return new Promise((resolve, reject) => {
      const child = spawn(invocation.executable, [...invocation.argv], { cwd: invocation.cwd, env: { ...invocation.env }, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let buffered = '', stderr = '', size = 0, initialized = false, failure: Error | undefined, result: unknown;
      const metadata: Record<string, unknown> = {};
      const add = (key: keyof BytedcliUpstreamDiagnostics, value: unknown) => {
        if (typeof value === 'string' && [input.lease.jwt,encodeURIComponent(input.lease.jwt),Buffer.from(input.lease.jwt).toString('base64')].some(secret => secret && value.includes(secret))) return;
        try { Object.assign(metadata,parseBytedcliUpstreamDiagnostics({[key]:value})); } catch { /* Untrusted metadata is omitted. */ }
      };
      const readDiagnostics = (text: string) => {
        // Streaming + bounded tail inside the scanner: dense match fields must
        // not materialize a full match array or scan an unbounded JSON-RPC text.
        const extracted = extractTextDiagnostics(text);
        if (extracted.logId) add('logId', extracted.logId);
        if (extracted.httpStatus !== undefined) add('httpStatus', extracted.httpStatus);
        if (extracted.transportCode) add('transportCode', extracted.transportCode);
      };
      const kill = () => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* reaped */ } child.stdin.destroy(); };
      const fail = (error: Error) => { failure ??= error; kill(); };
      const abort = () => fail(new BytedcliBrokerError('cancelled'));
      input.signal.addEventListener('abort', abort, { once: true }); if (input.signal.aborted) abort();
      const timer = setTimeout(() => fail(new BytedcliBrokerError('timeout')), 30000);
      const send = (body: unknown) => child.stdin.write(JSON.stringify(body) + '\n');
      child.once('spawn', () => send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'botmux-managed-oncall', version: '1' } } }));
      const collect = (chunk: Buffer) => { size += chunk.length; if (size > input.outputLimitBytes || !input.reserveOutput(chunk.length)) fail(new BytedcliBrokerError('output_limit')); };
      child.stderr.on('data', (chunk: Buffer) => {
        collect(chunk);
        // Bounded tail handles chunk-split metadata; never return raw logs.
        stderr = (stderr + chunk.toString('utf8')).slice(-64 * 1024); readDiagnostics(stderr);
      });
      child.stdout.on('data', (chunk: Buffer) => {
        collect(chunk); if (failure) return; buffered += chunk.toString('utf8');
        for (;;) {
          const end = buffered.indexOf('\n'); if (end < 0) break;
          const line = buffered.slice(0, end); buffered = buffered.slice(end + 1);
          let message: any; try { message = JSON.parse(line); } catch { fail(new BytedcliBrokerError('upstream_failed')); break; }
          if (message.error) {
            const code=message.error.code;
            if(typeof code==='string' || Number.isSafeInteger(code))add('businessCode',String(code));
            if(typeof message.error.message==='string')readDiagnostics(message.error.message);
            const data=message.error.data;
            add('logId',data?.logId ?? data?.log_id); add('httpStatus',data?.httpStatus);
            fail(new BytedcliBrokerError('upstream_failed')); break;
          }
          if (message.id === 1 && !initialized) {
            initialized = true;
            if (!runtime.stillCurrent()) { fail(new BytedcliBrokerError('executor_unavailable')); break; }
            // Initialization diagnostics belong to initialization requests,
            // not to a later tool failure with no captured request identifier.
            for (const key of Object.keys(metadata)) delete metadata[key]; stderr = '';
            send({ jsonrpc: '2.0', method: 'notifications/initialized' }); input.onDispatch();
            send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: input.descriptor.body } });
          } else if (message.id === 2 && initialized) {
            if (message.result?.isError) {
              for(const item of Array.isArray(message.result.content) ? message.result.content : [])
                if(item?.type==='text' && typeof item.text==='string')readDiagnostics(item.text);
              fail(new BytedcliBrokerError('upstream_failed')); break;
            }
            result = message.result; kill();
          }
        }
      });
      child.once('error', () => fail(new BytedcliBrokerError('executor_unavailable')));
      child.stdin.on('error', () => fail(new BytedcliBrokerError('upstream_failed')));
      child.once('close', (code) => {
        clearTimeout(timer); input.signal.removeEventListener('abort', abort);
        if (failure || result === undefined || !runtime.stillCurrent()) {
          add('stage',initialized ? 'retrieval' : 'proxy_initialize');
          if(code !== null)add('proxyExitCode',code);
          reject(new BytedcliBrokerError(failure instanceof BytedcliBrokerError ? failure.code : 'upstream_failed',parseBytedcliUpstreamDiagnostics(metadata)));
        }
        else resolve({ stdout: Buffer.from(JSON.stringify({ status: 'success', data: result }) + '\n'), stderr: Buffer.alloc(0), exitCode: 0 });
      });
    });
  };
}
