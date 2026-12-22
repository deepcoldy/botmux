import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  ATOMCODE_MCP_SERVERS_ENV,
  buildAtomcodeDynamicMcpServersEnv,
  createAtomcodeAdapter,
  resolveAtomcodeAdditionalDirs,
  resolveAtomcodeDynamicMcpServers,
  resolveAtomcodeLaunchAdditionalDirs,
} from '../src/adapters/cli/atomcode.js';
import { resolveCommandEntry } from '../src/adapters/cli/registry.js';
import { prepareScratchSandboxDetailed, teardownScratchSession } from '../src/adapters/backend/scratch-sandbox.js';
import { buildBotmuxEnvAssignments } from '../src/adapters/backend/tmux-backend.js';
import { BOTMUX_INJECTED_ENV_KEYS } from '../src/utils/child-env.js';
import {
  AtomcodeAcpSession,
  normalizeAtomcodeAcpMcpServers,
} from '../src/services/atomcode-acp.js';
import type { DaemonToWorker } from '../src/types.js';
import { killProcessTree } from './helpers/process-tree.js';
import { spawnNodeTsScript, spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { envWithPrivateLegacyTmuxProbe } from './helpers/tmux-fence.js';
import { waitForJsonFile } from './helpers/wait-for-json-file.js';

/**
 * Remove a per-test temp tree. Scratch deny-mask directories are created with
 * mode 000 (`sandboxes/<session>/empty`); a non-root user cannot traverse
 * them for a recursive rm and Node's `rmSync({ force })` still raises EACCES.
 * Restore owner write/execute bits on every directory first. The final removal
 * error is intentionally not swallowed: a leaked temp tree is a test-hygiene
 * failure that must surface in afterEach.
 */
function removeTempTree(rootPath: string): void {
  const restorePermissions = (dir: string): void => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        try { chmodSync(full, 0o700); } catch { /* chmod itself best-effort */ }
        restorePermissions(full);
      } else if (!entry.isSymbolicLink()) {
        try { chmodSync(full, 0o600); } catch { /* chmod itself best-effort */ }
      }
    }
  };
  restorePermissions(rootPath);
  rmSync(rootPath, { recursive: true, force: true });
}

const FAKE_ATOMCODE_ACP_CAPTURE = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.ATOMCODE_TEST_LOG;
const mode = process.env.ATOMCODE_TEST_MODE ?? 'resume';
const log = (entry) => {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify(entry) + '\\n');
};
const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};

log({
  type: 'spawn',
  argv: process.argv.slice(2),
  hasMcpEnvVar: 'BOTMUX_ATOMCODE_MCP_SERVERS_JSON' in process.env,
  hasHttpTokenEnv: 'BOTMUX_MCP_GATEWAY_HTTP_TOKEN' in process.env,
  hasTokenEnv: 'BOTMUX_MCP_GATEWAY_TOKEN' in process.env,
  atomcodeHome: process.env.ATOMCODE_HOME ?? null,
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ type: 'rpc', method: msg.method, params: msg.params });

  const { id, method, params } = msg;
  if (method === 'initialize') {
    const sessionCapabilities = mode === 'load-only'
      ? { close: {}, additionalDirectories: {} }
      : mode === 'no-adddir'
        ? { resume: {}, close: {} }
        : { resume: {}, close: {}, additionalDirectories: {} };
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'atomcode', version: '5.2.9' },
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities,
        },
      },
    });
    return;
  }
  if (method === 'session/new') {
    send({
      id,
      result: {
        sessionId: 'acp-test-new-1',
        configOptions: [
          {
            id: 'mode',
            category: 'mode',
            currentValue: 'bypass',
            options: [{ value: 'build' }, { value: 'bypass' }],
          },
        ],
      },
    });
    return;
  }
  if (method === 'session/resume' || method === 'session/load') {
    send({
      id,
      result: {
        sessionId: params.sessionId,
        configOptions: [
          {
            id: 'mode',
            category: 'mode',
            currentValue: 'bypass',
            options: [{ value: 'build' }, { value: 'bypass' }],
          },
        ],
      },
    });
    return;
  }
  if (method === 'session/set_config_option') {
    send({ id, result: { configOptions: [] } });
    return;
  }
  if (method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'atomcode-ok' } },
      },
    });
    send({ id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (method === 'session/close') {
    send({ id, result: {} });
    return;
  }
});
`;

function frameAtomcodeMessage(content: string, turnId: string): string {
  const payload = Buffer.from(JSON.stringify({
    type: 'message',
    content,
    turnId,
  })).toString('base64');
  return `::botmux-atomcode:${payload}\r`;
}

function writeFakeAtomcodeBin(root: string, name = 'fake-atomcode-acp.mjs'): string {
  const fakeBin = join(root, name);
  const { command: tsCmd } = tsRunnerPrefix();
  writeFileSync(fakeBin, `#!${tsCmd}\n${FAKE_ATOMCODE_ACP_CAPTURE}`, { mode: 0o755 });
  chmodSync(fakeBin, 0o755);
  return fakeBin;
}

describe('AtomCode 5.2.9 native ACP parity: --add-dir & dynamic HTTP/stdio mcpServers', () => {
  let root: string;
  let home: string;
  let dataDir: string;
  let workDir: string;
  const children: Array<ChildProcess | ChildProcessWithoutNullStreams> = [];
  const servers: HttpServer[] = [];

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-atomcode-adddir-mcp-')));
    home = join(root, 'home');
    dataDir = join(root, 'atomcode-home');
    workDir = join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('ATOMCODE_HOME', '');
  });

  afterEach(async () => {
    for (const child of children.splice(0)) {
      await killProcessTree(child).catch(() => {});
    }
    for (const srv of servers.splice(0)) {
      await new Promise<void>(done => srv.close(() => done()));
    }
    // The real-worker scratch case mounts an overlay stack in the host mount
    // namespace; killProcessTree SIGKILLs the worker before its cleanup() runs.
    // Tear the stack down before rm so recursive deletion does not hit EBUSY on
    // mount points and the review/CI host is not left with leaked mounts.
    // No-op where mount primitives are unavailable (non-root runners):
    // prepareScratchSandbox returns null and no stack is created.
    try {
      teardownScratchSession('atom-scratch-1', join(root, '.botmux', 'data'));
    } catch { /* best-effort unmount; removeTempTree restores mask perms */ }
    removeTempTree(root);
    vi.unstubAllEnvs();
  });

  describe('resolveAtomcodeAdditionalDirs & resolveAtomcodeLaunchAdditionalDirs', () => {
    it('expands ~, canonicalizes, deduplicates, parses extraArgs, and excludes workingDir', () => {
      const repoA = join(home, 'projects', 'repo-a');
      const repoB = join(root, 'repo-b');
      const repoBSym = join(root, 'repo-b-link');
      const workSym = join(root, 'workspace-link');
      mkdirSync(repoA, { recursive: true });
      mkdirSync(repoB, { recursive: true });
      symlinkSync(repoB, repoBSym);
      symlinkSync(workDir, workSym);

      const resolved = resolveAtomcodeAdditionalDirs({
        additionalDirs: ['~/projects/repo-a/', repoBSym, workSym, workDir],
        extraArgs: ['--add-dir', repoB, `--add-dir=${repoA}`, '--ignored', '/not-a-dir'],
        workingDir: workDir,
        dataDir,
        nativeEnv: { HOME: home },
        requireExistingDirectory: true,
      });

      expect(resolved).toEqual([realpathSync(repoA), realpathSync(repoB)]);
    });

    it('rejects HOME, sensitive roots, OS roots, denyPaths, files, dangling symlinks, and symlink escapes', () => {
      const defaultAtomHome = join(home, '.atomcode');
      const botmuxHome = join(home, '.botmux');
      const deniedDir = join(root, 'secret-vault');
      const deniedSub = join(deniedDir, 'keys');
      const customSensitive = join(root, 'sensitive-root');
      const allowedDir = join(root, 'safe-extra');
      const plainFile = join(root, 'file.txt');
      const danglingLink = join(root, 'dangling-link');
      const escapeToAtomHome = join(root, 'escape-atom');
      const escapeToDenied = join(root, 'escape-denied');
      for (const d of [defaultAtomHome, botmuxHome, deniedSub, customSensitive, allowedDir]) {
        mkdirSync(d, { recursive: true });
      }
      writeFileSync(plainFile, 'hello');
      symlinkSync(join(root, 'does-not-exist'), danglingLink);
      symlinkSync(defaultAtomHome, escapeToAtomHome);
      symlinkSync(deniedDir, escapeToDenied);

      const resolved = resolveAtomcodeAdditionalDirs({
        additionalDirs: [
          '',
          '   ',
          'relative/dir',
          '~other/repo',
          '--flag-like',
          `${allowedDir}\n/evil`,
          '/',
          '/etc',
          '/tmp',
          '/var',
          '/proc/self',
          '/sys/kernel',
          '/dev/shm',
          '/run',
          home,
          root, // ancestor of home -> must be rejected
          defaultAtomHome,
          join(defaultAtomHome, 'sessions'),
          dataDir,
          botmuxHome,
          customSensitive,
          deniedDir,
          deniedSub,
          plainFile,
          danglingLink,
          escapeToAtomHome,
          escapeToDenied,
          join(root, 'nonexistent-dir'),
          allowedDir,
        ],
        workingDir: workDir,
        dataDir,
        nativeEnv: { HOME: home },
        sensitiveRoots: [customSensitive],
        denyPaths: [deniedDir],
        requireExistingDirectory: true,
      });

      expect(resolved).toEqual([realpathSync(allowedDir)]);
    });

    it('resolveAtomcodeLaunchAdditionalDirs honors sandboxPaths readWrite/readOnly/deny and stays empty in scratch mode', () => {
      const rwDir = join(root, 'extra-rw');
      const roDir = join(root, 'extra-ro');
      const deniedDir = join(root, 'extra-deny');
      for (const d of [rwDir, roDir, deniedDir]) mkdirSync(d, { recursive: true });

      const nonScratch = resolveAtomcodeLaunchAdditionalDirs({
        sandboxPaths: {
          readWrite: [rwDir, deniedDir, workDir],
          readOnly: [roDir, join(root, 'missing-ro')],
          deny: [deniedDir],
        },
        scratchRequested: false,
        home,
        workingDir: workDir,
        dataDir,
        nativeEnv: { HOME: home },
      });
      expect(nonScratch).toEqual([realpathSync(rwDir), realpathSync(roDir)]);

      const scratch = resolveAtomcodeLaunchAdditionalDirs({
        sandboxPaths: {
          readWrite: [rwDir],
          readOnly: [roDir],
        },
        scratchRequested: true,
        home,
        workingDir: workDir,
        dataDir,
        nativeEnv: { HOME: home },
      });
      expect(scratch).toEqual([]);
    });

    it('createAtomcodeAdapter().buildArgs forwards safe --add-dir flags and preserves ATOMCODE_HOME under readIsolation', () => {
      const extraA = join(root, 'extra-a');
      const extraB = join(root, 'extra-b');
      mkdirSync(extraA, { recursive: true });
      mkdirSync(extraB, { recursive: true });

      const adapter = createAtomcodeAdapter('/bin/true');
      const args = adapter.buildArgs({
        sessionId: 'sess-1',
        resume: false,
        workingDir: workDir,
        additionalDirs: [extraA, workDir, home, dataDir],
        extraArgs: ['--add-dir', extraB],
        readIsolation: true,
        baseEnv: { HOME: home },
        env: { ATOMCODE_HOME: dataDir },
        envUnset: ['ATOMCODE_HOME'],
      });

      const addDirs: string[] = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--add-dir') addDirs.push(args[i + 1]!);
      }
      expect(addDirs).toEqual([realpathSync(extraA), realpathSync(extraB)]);
      expect(args[args.indexOf('--data-dir') + 1]).toBe(realpathSync(dataDir));
    });
  });

  describe('normalizeAtomcodeAcpMcpServers & dynamic HTTP MCP gateway helpers', () => {
    it('normalizes http (and streamable-http aliases) and stdio servers from record or array', () => {
      const normalized = normalizeAtomcodeAcpMcpServers({
        botmux: {
          type: 'streamable-http',
          url: 'http://127.0.0.1:43210/mcp',
          headers: { Authorization: 'Bearer secret-token', 'X-Scope': 'session' },
        },
        localTool: {
          command: '/usr/local/bin/tool',
          args: ['--serve'],
          env: { MODE: 'acp' },
        },
      });

      expect(normalized).toEqual([
        {
          name: 'botmux',
          type: 'http',
          url: 'http://127.0.0.1:43210/mcp',
          headers: [
            { name: 'Authorization', value: 'Bearer secret-token' },
            { name: 'X-Scope', value: 'session' },
          ],
        },
        {
          name: 'localTool',
          command: '/usr/local/bin/tool',
          args: ['--serve'],
          env: [{ name: 'MODE', value: 'acp' }],
        },
      ]);
    });

    it('strictly rejects sse transport and malformed URLs/headers/ambiguous descriptors', () => {
      expect(() => normalizeAtomcodeAcpMcpServers([
        { name: 'legacy-sse', type: 'sse', url: 'http://127.0.0.1:8080/sse' },
      ])).toThrow(/atomcode_acp_mcp_sse_unsupported/);

      expect(() => normalizeAtomcodeAcpMcpServers([
        { name: 'bad-proto', type: 'http', url: 'file:///etc/passwd' },
      ])).toThrow(/atomcode_acp_mcp_invalid_url/);

      expect(() => normalizeAtomcodeAcpMcpServers([
        { name: 'bad-hdr', type: 'http', url: 'http://127.0.0.1:9000/mcp', headers: { 'X-Bad': 'a\r\nb' } },
      ])).toThrow(/atomcode_acp_mcp_invalid_headers/);

      expect(() => normalizeAtomcodeAcpMcpServers([
        { name: 'both', command: '/bin/true', url: 'http://127.0.0.1:9000/mcp' },
      ])).toThrow(/atomcode_acp_mcp_ambiguous_server/);

      expect(() => normalizeAtomcodeAcpMcpServers([
        { name: 'dup', type: 'http', url: 'http://127.0.0.1:9000/a' },
        { name: 'dup', type: 'http', url: 'http://127.0.0.1:9000/b' },
      ])).toThrow(/atomcode_acp_mcp_duplicate_name/);
    });

    it('synthesizes BotMux HTTP MCP gateway server env while merging existing dynamic servers', () => {
      const envPatch = buildAtomcodeDynamicMcpServersEnv({
        env: {
          [ATOMCODE_MCP_SERVERS_ENV]: JSON.stringify([
            { name: 'docs', type: 'http', url: 'https://docs.example.invalid/mcp' },
          ]),
          BOTMUX_MCP_GATEWAY_HTTP_URL: 'http://127.0.0.1:41234/mcp',
          BOTMUX_MCP_GATEWAY_HTTP_TOKEN: 'gw-tok-123',
        },
      });
      expect(envPatch).toBeDefined();
      const parsed = JSON.parse(envPatch![ATOMCODE_MCP_SERVERS_ENV]!);
      expect(parsed).toEqual([
        { name: 'docs', type: 'http', url: 'https://docs.example.invalid/mcp', headers: [] },
        {
          name: 'botmux',
          type: 'http',
          url: 'http://127.0.0.1:41234/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer gw-tok-123' }],
        },
      ]);

      expect(buildAtomcodeDynamicMcpServersEnv({ env: {} })).toBeUndefined();
      expect(() => resolveAtomcodeDynamicMcpServers({
        env: {
          [ATOMCODE_MCP_SERVERS_ENV]: JSON.stringify([
            { name: 'bad', type: 'sse', url: 'http://127.0.0.1:9999/sse' },
          ]),
        },
      })).toThrow(/atomcode_acp_mcp_sse_unsupported/);
    });

    it('forwards the dynamic MCP JSON through tmux/zellij pane env assignments (default backend is tmux)', () => {
      // The worker synthesizes BOTMUX_ATOMCODE_MCP_SERVERS_JSON into childEnv;
      // tmux-family panes only receive BOTMUX_INJECTED_ENV_KEYS plus the
      // explicit transport lists. Without this entry the runner never sees the
      // dynamic servers on the production default backend (the worker wiring
      // test above uses backendType pty and cannot catch that).
      expect(BOTMUX_INJECTED_ENV_KEYS).toContain(ATOMCODE_MCP_SERVERS_ENV);
      const json = JSON.stringify([
        {
          name: 'botmux',
          type: 'http' as const,
          url: 'http://127.0.0.1:44123/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer pane-secret' }],
        },
      ]);
      const tokens = buildBotmuxEnvAssignments({ [ATOMCODE_MCP_SERVERS_ENV]: json });
      const assignment = tokens.find(token => token.startsWith(`${ATOMCODE_MCP_SERVERS_ENV}=`));
      expect(assignment).toBeDefined();
      expect(assignment?.slice(ATOMCODE_MCP_SERVERS_ENV.length + 1)).toBe(json);
      // The assignment is an argv token for /usr/bin/env, not shell-evaluated;
      // the Bearer value survives byte-for-byte.
      expect(assignment).toContain('Bearer pane-secret');
    });
  });

  describe('AtomcodeAcpSession wire payloads (session/new, session/resume, session/load)', () => {
    it('forwards additionalDirectories and mcpServers on session/new, session/resume, and session/load, and omits additionalDirectories when empty', async () => {
      const fakeBin = writeFakeAtomcodeBin(root);
      const extraA = join(root, 'acp-extra-a');
      const extraB = join(root, 'acp-extra-b');
      mkdirSync(extraA, { recursive: true });
      mkdirSync(extraB, { recursive: true });

      const mcpSpec = [
        {
          name: 'botmux',
          type: 'http' as const,
          url: 'http://127.0.0.1:45555/mcp',
          headers: { Authorization: 'Bearer acp-tok' },
        },
        {
          name: 'helper',
          command: '/bin/true',
          args: ['--ping'],
          env: { FOO: 'bar' },
        },
      ];
      const expectedWireMcp = [
        {
          name: 'botmux',
          type: 'http',
          url: 'http://127.0.0.1:45555/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer acp-tok' }],
        },
        {
          name: 'helper',
          command: '/bin/true',
          args: ['--ping'],
          env: [{ name: 'FOO', value: 'bar' }],
        },
      ];

      const runCase = async (opts: {
        nativeSessionId?: string;
        additionalDirectories?: string[];
        mcpServers?: typeof mcpSpec;
        testMode?: 'resume' | 'load-only';
      }) => {
        const logFile = join(root, `wire-${Math.random().toString(16).slice(2)}.jsonl`);
        const session = new AtomcodeAcpSession({
          executable: fakeBin,
          cwd: workDir,
          env: {
            ...process.env,
            ATOMCODE_HOME: dataDir,
            ATOMCODE_TEST_LOG: logFile,
            ATOMCODE_TEST_MODE: opts.testMode ?? 'resume',
          },
          nativeSessionId: opts.nativeSessionId,
          additionalDirectories: opts.additionalDirectories,
          mcpServers: opts.mcpServers,
          permission: 'full',
          idleTimeoutMs: 0,
        });
        try {
          const res = await session.runTurn({
            content: 'hello',
            onUserInput: async () => ({ action: 'cancel' }),
          }, new AbortController().signal);
          expect(res.content).toBe('atomcode-ok');
        } finally {
          await session.close(true);
        }
        return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
      };

      // 1. session/new with additionalDirectories + mcpServers
      const newEvents = await runCase({
        additionalDirectories: [extraA, extraB],
        mcpServers: mcpSpec,
      });
      const newRpc = newEvents.find(e => e.type === 'rpc' && e.method === 'session/new');
      expect(newRpc?.params).toEqual({
        cwd: workDir,
        additionalDirectories: [extraA, extraB],
        mcpServers: expectedWireMcp,
      });

      // 2. session/new without additionalDirectories omits the field (older binary compat)
      const compatEvents = await runCase({});
      const compatRpc = compatEvents.find(e => e.type === 'rpc' && e.method === 'session/new');
      expect(compatRpc?.params).toEqual({ cwd: workDir, mcpServers: [] });
      expect(Object.hasOwn(compatRpc?.params ?? {}, 'additionalDirectories')).toBe(false);

      // 3. session/resume with additionalDirectories + mcpServers
      const resumeEvents = await runCase({
        nativeSessionId: 'acp-existing-1',
        additionalDirectories: [extraA],
        mcpServers: mcpSpec,
        testMode: 'resume',
      });
      const resumeRpc = resumeEvents.find(e => e.type === 'rpc' && e.method === 'session/resume');
      expect(resumeRpc?.params).toEqual({
        sessionId: 'acp-existing-1',
        cwd: workDir,
        additionalDirectories: [extraA],
        mcpServers: expectedWireMcp,
      });

      // 4. session/load fallback with additionalDirectories + mcpServers
      const loadEvents = await runCase({
        nativeSessionId: 'acp-existing-2',
        additionalDirectories: [extraB],
        mcpServers: mcpSpec,
        testMode: 'load-only',
      });
      const loadRpc = loadEvents.find(e => e.type === 'rpc' && e.method === 'session/load');
      expect(loadRpc?.params).toEqual({
        sessionId: 'acp-existing-2',
        cwd: workDir,
        additionalDirectories: [extraB],
        mcpServers: expectedWireMcp,
      });

      // 5. Constructor rejects sse transport eagerly
      expect(() => new AtomcodeAcpSession({
        executable: fakeBin,
        cwd: workDir,
        env: { ...process.env, ATOMCODE_HOME: dataDir },
        mcpServers: [{ name: 'bad-sse', type: 'sse', url: 'http://127.0.0.1:9999/sse' }],
        permission: 'full',
      })).toThrow(/atomcode_acp_mcp_sse_unsupported/);
    }, 30_000);

    it('omits additionalDirectories on session/new when initialize lacks the capability (older AtomCode)', async () => {
      const fakeBin = writeFakeAtomcodeBin(root, 'fake-atomcode-no-adddir.mjs');
      const extraA = join(root, 'acp-no-cap-extra');
      mkdirSync(extraA, { recursive: true });
      const logFile = join(root, `wire-nocap-${Math.random().toString(16).slice(2)}.jsonl`);
      const session = new AtomcodeAcpSession({
        executable: fakeBin,
        cwd: workDir,
        env: {
          ...process.env,
          ATOMCODE_HOME: dataDir,
          ATOMCODE_TEST_LOG: logFile,
          ATOMCODE_TEST_MODE: 'no-adddir',
        },
        additionalDirectories: [extraA],
        mcpServers: [{
          name: 'botmux',
          type: 'http' as const,
          url: 'http://127.0.0.1:45556/mcp',
          headers: { Authorization: 'Bearer acp-tok' },
        }],
        permission: 'full',
        idleTimeoutMs: 0,
      });
      try {
        const res = await session.runTurn({
          content: 'hello',
          onUserInput: async () => ({ action: 'cancel' }),
        }, new AbortController().signal);
        // Positive control: the no-capability fake still completes the handshake
        // and turn, so the omitted field is the gate's doing, not a broken probe.
        expect(res.content).toBe('atomcode-ok');
      } finally {
        await session.close(true);
      }
      const events = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
      const newRpc = events.find(e => e.type === 'rpc' && e.method === 'session/new');
      expect(newRpc).toBeDefined();
      expect(Object.hasOwn(newRpc.params, 'additionalDirectories')).toBe(false);
      expect(newRpc.params.cwd).toBe(workDir);
      expect(newRpc.params.mcpServers).toHaveLength(1);
    }, 30_000);
  });

  describe('atomcode-runner CLI --add-dir, --mcp-servers-json, and env secret scrubbing', () => {
    it('forwards repeated --add-dir (deduped) and --mcp-servers-json / env, scrubs secrets, and fails closed on invalid/sse input', async () => {
      const fakeBin = writeFakeAtomcodeBin(root, 'fake-atomcode-runner-acp.mjs');
      const runnerScript = resolve('src/atomcode-runner.ts');
      const extraA = join(root, 'runner-extra-a');
      const extraASym = join(root, 'runner-extra-a-link');
      const extraB = join(root, 'runner-extra-b');
      const plainFile = join(root, 'not-a-dir.txt');
      mkdirSync(extraA, { recursive: true });
      mkdirSync(extraB, { recursive: true });
      symlinkSync(extraA, extraASym);
      writeFileSync(plainFile, 'file');

      const runRunner = async (opts: {
        cliArgs?: string[];
        extraEnv?: Record<string, string>;
        nativeSessionId?: string;
      }) => {
        const logFile = join(root, `runner-${Math.random().toString(16).slice(2)}.jsonl`);
        const args = [
          '--atomcode-bin', fakeBin,
          '--data-dir', dataDir,
          '--cwd', workDir,
          '--permission', 'full',
          '--idle-timeout-ms', '0',
          ...(opts.nativeSessionId ? ['--native-session-id', opts.nativeSessionId] : []),
          ...(opts.cliArgs ?? []),
        ];
        const child = spawnTsScript(runnerScript, args, {
          cwd: resolve('.'),
          env: {
            ...process.env,
            ATOMCODE_TEST_LOG: logFile,
            ...(opts.extraEnv ?? {}),
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        children.push(child);

        let stdoutBuf = '';
        let stderrBuf = '';
        child.stdout.on('data', c => { stdoutBuf += c.toString('utf8'); });
        child.stderr.on('data', c => { stderrBuf += c.toString('utf8'); });

        const readyDeadline = Date.now() + 15_000;
        while (!stdoutBuf.includes('›') && Date.now() < readyDeadline) {
          if (child.exitCode !== null) break;
          await new Promise(r => setTimeout(r, 25));
        }
        if (child.exitCode !== null) {
          return { exitCode: child.exitCode, stdout: stdoutBuf, stderr: stderrBuf, events: [] as any[] };
        }

        child.stdin.write(frameAtomcodeMessage('ping', 'turn-1'));
        const doneDeadline = Date.now() + 15_000;
        while (!stdoutBuf.includes('atomcode-ok') && Date.now() < doneDeadline) {
          if (child.exitCode !== null) break;
          await new Promise(r => setTimeout(r, 25));
        }
        await killProcessTree(child);
        const events = existsSync(logFile)
          ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
          : [];
        return { exitCode: child.exitCode, stdout: stdoutBuf, stderr: stderrBuf, events };
      };

      const dynamicServers = {
        botmux: {
          type: 'http',
          url: 'http://127.0.0.1:43333/mcp',
          headers: { Authorization: 'Bearer runner-secret-xyz' },
        },
      };

      // 1. CLI --add-dir (deduped via symlink) + --mcp-servers-json on session/new
      const cliRun = await runRunner({
        cliArgs: [
          '--add-dir', extraA,
          '--add-dir', extraASym,
          '--add-dir', extraB,
          '--mcp-servers-json', JSON.stringify(dynamicServers),
        ],
      });
      const newRpc = cliRun.events.find(e => e.type === 'rpc' && e.method === 'session/new');
      expect(newRpc?.params?.additionalDirectories).toEqual([realpathSync(extraA), realpathSync(extraB)]);
      expect(newRpc?.params?.mcpServers).toEqual([
        {
          name: 'botmux',
          type: 'http',
          url: 'http://127.0.0.1:43333/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer runner-secret-xyz' }],
        },
      ]);

      // 2. Env BOTMUX_ATOMCODE_MCP_SERVERS_JSON on session/resume + secrets scrubbed from child env
      const envRun = await runRunner({
        nativeSessionId: 'acp-resume-env-1',
        cliArgs: ['--add-dir', extraA],
        extraEnv: {
          [ATOMCODE_MCP_SERVERS_ENV]: JSON.stringify(dynamicServers),
          BOTMUX_MCP_GATEWAY_HTTP_TOKEN: 'raw-tok-must-be-scrubbed',
        },
      });
      const spawnEvt = envRun.events.find(e => e.type === 'spawn');
      expect(spawnEvt?.hasMcpEnvVar).toBe(false);
      expect(spawnEvt?.hasHttpTokenEnv).toBe(false);
      const resumeRpc = envRun.events.find(e => e.type === 'rpc' && e.method === 'session/resume');
      expect(resumeRpc?.params?.additionalDirectories).toEqual([realpathSync(extraA)]);
      expect(resumeRpc?.params?.mcpServers?.[0]?.url).toBe('http://127.0.0.1:43333/mcp');

      // 3. Rejects sse transport fail-closed
      const sseRun = await runRunner({
        cliArgs: ['--mcp-servers-json', JSON.stringify([{ name: 'bad', type: 'sse', url: 'http://127.0.0.1:9000/sse' }])],
      });
      expect(sseRun.exitCode).toBe(2);
      expect(sseRun.stderr).toContain('atomcode_acp_mcp_sse_unsupported');

      // 4. Malformed JSON fails closed without echoing secret token
      const badJsonRun = await runRunner({
        cliArgs: ['--mcp-servers-json', '{"s":{"headers":{"Authorization":"Bearer TOP-SECRET-999"'],
      });
      expect(badJsonRun.exitCode).toBe(2);
      expect(badJsonRun.stderr).toContain('invalid --mcp-servers-json');
      expect(badJsonRun.stderr).not.toContain('TOP-SECRET-999');

      // 5. Invalid --add-dir (relative, nonexistent, file) fails closed
      const relRun = await runRunner({ cliArgs: ['--add-dir', 'relative/path'] });
      expect(relRun.exitCode).toBe(2);
      const missingRun = await runRunner({ cliArgs: ['--add-dir', join(root, 'missing-dir')] });
      expect(missingRun.exitCode).toBe(2);
      const fileRun = await runRunner({ cliArgs: ['--add-dir', plainFile] });
      expect(fileRun.exitCode).toBe(2);
    }, 45_000);
  });

  describe('worker AtomCode launch wiring (--add-dir & dynamic HTTP MCP gateway)', () => {
    it('forwards safe sandboxPaths as --add-dir, injects BOTMUX_ATOMCODE_MCP_SERVERS_JSON without raw token, and isolates scratch', async () => {
      const botmuxHome = join(root, '.botmux');
      const sessionDataDir = join(botmuxHome, 'data');
      const extraRw = join(root, 'worker-extra-rw');
      const extraRo = join(root, 'worker-extra-ro');
      const extraDeny = join(root, 'worker-extra-deny');
      for (const d of [sessionDataDir, extraRw, extraRo, extraDeny]) mkdirSync(d, { recursive: true });

      const launchWorkerAndCapture = async (opts: {
        sessionId: string;
        scratch: boolean;
        extraWorkerEnv?: Record<string, string>;
      }) => {
        const launchRecord = opts.scratch
          ? join(sessionDataDir, 'sandboxes', opts.sessionId, 'outbox', 'worker-launch.json')
          : join(root, `worker-launch-${opts.sessionId}.json`);
        // The probe must live inside the bound cwd (workDir): the scratch
        // sandbox mounts a fresh /tmp tmpfs and re-binds only cwd/outbox, so a
        // probe written as a sibling of workDir under a /tmp-backed test root is
        // invisible inside the sandbox and the runner exits code 1 (R2 P2).
        const probeRunner = join(workDir, `probe-runner-${opts.sessionId}.mjs`);
        writeFileSync(probeRunner, `
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const record = ${opts.scratch ? `join(process.env.BOTMUX_SEND_RELAY, 'worker-launch.json')` : JSON.stringify(launchRecord)};
const tmp = \`\${record}.\${process.pid}.tmp\`;
writeFileSync(tmp, JSON.stringify({
  argv: process.argv.slice(2),
  mcpServersEnv: process.env.BOTMUX_ATOMCODE_MCP_SERVERS_JSON ?? null,
  rawHttpTokenPresent: 'BOTMUX_MCP_GATEWAY_HTTP_TOKEN' in process.env,
  rawTokenPresent: 'BOTMUX_MCP_GATEWAY_TOKEN' in process.env,
}));
renameSync(tmp, record);
process.stdout.write('AtomCode runner ready\\n›\\n');
setInterval(() => {}, 1000);
`);

        let logs = '';
        const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
          cwd: resolve('.'),
          env: {
            ...process.env,
            NODE_ENV: 'test',
            HOME: home,
            ATOMCODE_HOME: dataDir,
            SESSION_DATA_DIR: sessionDataDir,
            BOTMUX_SESSION_ID: opts.sessionId,
            BOTMUX_TEST_ATOMCODE_RUNNER_PATH: probeRunner,
            ...(opts.extraWorkerEnv ?? {
              BOTMUX_MCP_GATEWAY_HTTP_URL: 'http://127.0.0.1:44123/mcp',
              BOTMUX_MCP_GATEWAY_HTTP_TOKEN: 'worker-gw-secret',
            }),
          },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        children.push(worker);
        worker.stdout?.on('data', c => { logs += c.toString(); });
        worker.stderr?.on('data', c => { logs += c.toString(); });

        const initMsg: DaemonToWorker = {
          type: 'init',
          sessionId: opts.sessionId,
          chatId: 'oc_test',
          rootMessageId: 'om_root',
          workingDir: workDir,
          cliId: 'atomcode',
          cliPathOverride: '/bin/true',
          backendType: 'tmux',
          larkAppId: 'cli_test_app',
          larkAppSecret: 'cli_test_secret',
          prompt: '',
          sandbox: opts.scratch ? 'scratch' : false,
          ...(opts.scratch ? { scratchStorage: 'disk' as const } : {}),
          sandboxPaths: {
            readWrite: [extraRw, extraDeny, dataDir, botmuxHome, workDir],
            readOnly: [extraRo],
            deny: [extraDeny],
          },
        };
        worker.send(initMsg);

        if (opts.scratch) {
          const deadline = Date.now() + 25_000;
          while (Date.now() < deadline && !existsSync(launchRecord) && worker.exitCode === null && worker.signalCode === null) {
            await new Promise(r => setTimeout(r, 25));
          }
          const captured = existsSync(launchRecord)
            ? JSON.parse(readFileSync(launchRecord, 'utf8')) as {
                argv: string[];
                mcpServersEnv: string | null;
                rawHttpTokenPresent: boolean;
                rawTokenPresent: boolean;
              }
            : null;
          await killProcessTree(worker);
          return { captured, logs };
        }

        const captured = await waitForJsonFile<{
          argv: string[];
          mcpServersEnv: string | null;
          rawHttpTokenPresent: boolean;
          rawTokenPresent: boolean;
        }>(launchRecord, {
          timeoutMs: 25_000,
          shouldStop: () => worker.exitCode !== null || worker.signalCode !== null,
        }).catch(err => {
          throw new Error(`${(err as Error).message}\n${logs}`);
        });
        await killProcessTree(worker);
        return { captured, logs };
      };

      const { captured: normal } = await launchWorkerAndCapture({ sessionId: 'atom-normal-1', scratch: false });
      expect(normal).not.toBeNull();
      const addDirs: string[] = [];
      for (let i = 0; i < normal!.argv.length; i++) {
        if (normal!.argv[i] === '--add-dir') addDirs.push(normal!.argv[i + 1]!);
      }
      expect(addDirs).toEqual([realpathSync(extraRw), realpathSync(extraRo)]);
      expect(normal!.rawHttpTokenPresent).toBe(false);
      expect(normal!.rawTokenPresent).toBe(false);
      expect(normal!.mcpServersEnv).not.toBeNull();
      expect(JSON.parse(normal!.mcpServersEnv!)).toEqual([
        {
          name: 'botmux',
          type: 'http',
          url: 'http://127.0.0.1:44123/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer worker-gw-secret' }],
        },
      ]);

      // Invalid sse dynamic MCP spec warns and drops BOTMUX_ATOMCODE_MCP_SERVERS_JSON (falling back to mcp.json)
      const { captured: sseFallback, logs: sseLogs } = await launchWorkerAndCapture({
        sessionId: 'atom-sse-fallback-1',
        scratch: false,
        extraWorkerEnv: {
          [ATOMCODE_MCP_SERVERS_ENV]: JSON.stringify([
            { name: 'bad-sse', type: 'sse', url: 'http://127.0.0.1:9999/sse' },
          ]),
        },
      });
      expect(sseFallback?.mcpServersEnv).toBeNull();
      expect(sseLogs).toContain('atomcode_acp_mcp_sse_unsupported');

      // Scratch mode never forwards --add-dir or dynamic MCP servers. The scratch
      // sandbox needs mount/bwrap privileges (root or a working fuse path); in
      // unprivileged CI / `nobody` environments the worker fails closed by design
      // (it never runs the CLI bare). Probe the real prepare path once with
      // guaranteed cleanup and branch the assertions: supported environments
      // must capture the probe and verify isolation; unsupported ones must show
      // the fail-closed scratch error instead of a silent null capture.
      const capProbe = prepareScratchSandboxDetailed({
        sessionId: 'atom-scratch-cap-probe',
        dataDir: join(root, 'scratch-cap-data'),
        storage: 'disk',
        chdir: workDir,
        home,
        cliBin: '/bin/true',
        cliArgs: [],
      });
      const scratchSupported = capProbe.ok;
      if (capProbe.ok) {
        try { capProbe.spawn.cleanup(); } catch { /* best-effort unmount */ }
      }
      removeTempTree(join(root, 'scratch-cap-data'));

      const { captured: scratch, logs: scratchLogs } = await launchWorkerAndCapture({
        sessionId: 'atom-scratch-1',
        scratch: true,
      });

      if (scratchSupported) {
        const spawnLogLine = scratchLogs.split('\n').find(l => l.includes('Spawning fresh CLI:'));
        expect(spawnLogLine, `missing spawn log; worker logs:\n${scratchLogs}`).toBeDefined();
        expect(spawnLogLine).not.toContain('--add-dir');
        expect(scratch, `scratch capture missing; worker logs:\n${scratchLogs}`).not.toBeNull();
        expect(scratch!.argv).not.toContain('--add-dir');
        expect(scratch!.mcpServersEnv).toBeNull();
        expect(scratch!.rawHttpTokenPresent).toBe(false);
      } else {
        expect(scratch).toBeNull();
        expect(scratchLogs).toMatch(
          /\[scratch-sandbox\]|scratch sandbox|could not be established|cwd-cow-probe|cwd-not-writable|setup failed|fail closed|deps-missing|bubblewrap|EPERM|EACCES/i,
        );
      }
    }, 60_000);
  });

  describe('cross-CLI env boundary (AtomCode MCP secret must not reach other CLIs)', () => {
    it('scrubs BOTMUX_ATOMCODE_MCP_SERVERS_JSON for a strict qodercli spawn', async () => {
      const crossSecret = 'CROSS-CLI-BEARER-SECRET';
      const atomMcpJson = JSON.stringify([
        {
          name: 'botmux',
          type: 'http' as const,
          url: 'http://127.0.0.1:44123/mcp',
          headers: [{ name: 'Authorization', value: `Bearer ${crossSecret}` }],
        },
      ]);
      const qoderProbe = join(workDir, 'probe-runner-qoder-cross.mjs');
      const recordPath = join(root, 'qoder-cross-launch.json');
      writeFileSync(qoderProbe, [
        "import { renameSync, writeFileSync } from 'node:fs';",
        `const record = ${JSON.stringify(recordPath)};`,
        "const tmp = record + '.' + process.pid + '.tmp';",
        'writeFileSync(tmp, JSON.stringify({',
        '  atomMcpEnv: process.env.BOTMUX_ATOMCODE_MCP_SERVERS_JSON ?? null,',
        "  rawHttpTokenPresent: 'BOTMUX_MCP_GATEWAY_HTTP_TOKEN' in process.env,",
        '}));',
        'renameSync(tmp, record);',
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n'));

      let logs = '';
      const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: envWithPrivateLegacyTmuxProbe(root, {
          ...process.env,
          NODE_ENV: 'test',
          HOME: home,
          SESSION_DATA_DIR: join(root, '.botmux', 'data'),
          BOTMUX_SESSION_ID: 'qoder-cross-1',
          BOTMUX_TEST_QODER_RUNNER_PATH: qoderProbe,
          [ATOMCODE_MCP_SERVERS_ENV]: atomMcpJson,
          BOTMUX_MCP_GATEWAY_HTTP_TOKEN: 'cross-cli-raw-token',
        }),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      children.push(worker);
      worker.stdout?.on('data', c => { logs += c.toString(); });
      worker.stderr?.on('data', c => { logs += c.toString(); });

      const initMsg: DaemonToWorker = {
        type: 'init',
        sessionId: 'qoder-cross-1',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: workDir,
        cliId: 'qodercli',
        cliPathOverride: '/bin/true',
        backendType: 'tmux',
        larkAppId: 'cli_test_app',
        larkAppSecret: 'cli_test_secret',
        prompt: '',
        envPolicy: { mode: 'strict' },
      };
      worker.send(initMsg);

      const captured = await waitForJsonFile<{ atomMcpEnv: string | null; rawHttpTokenPresent: boolean }>(recordPath, {
        timeoutMs: 25_000,
        shouldStop: () => worker.exitCode !== null || worker.signalCode !== null,
      }).catch(err => {
        throw new Error(`${(err as Error).message}\n${logs}`);
      });
      await killProcessTree(worker);

      // Positive control: the ambient marker is the AtomCode-only secret we
      // injected; without the cli-gated scrub it would be inherited by qoder.
      expect(atomMcpJson).toContain(crossSecret);
      expect(captured.atomMcpEnv).toBeNull();
      expect(captured.rawHttpTokenPresent).toBe(false);
    }, 60_000);
  });

  const realAtomcodeBin = resolveCommandEntry('atomcode');
  const hasRealAtomcode = isAbsolute(realAtomcodeBin) && existsSync(realAtomcodeBin);

  (hasRealAtomcode ? it : it.skip)(
    'real E2E: atomcode 5.2.9 acp accepts additionalDirectories + loopback HTTP mcpServers on session/new, session/resume, and session/load',
    async () => {
      const isolatedAtomHome = join(root, 'real-e2e-atom-home');
      const extraDir1 = join(root, 'real-e2e-extra-1');
      const extraDir2 = join(root, 'real-e2e-extra-2');
      mkdirSync(isolatedAtomHome, { recursive: true });
      mkdirSync(extraDir1, { recursive: true });
      mkdirSync(extraDir2, { recursive: true });

      const seenAuthHeaders: string[] = [];
      const seenMethods: string[] = [];
      const httpServer = createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c.toString('utf8'); });
        req.on('end', () => {
          if (typeof req.headers.authorization === 'string') {
            seenAuthHeaders.push(req.headers.authorization);
          }
          let parsed: any = {};
          try { parsed = JSON.parse(body || '{}'); } catch { /* ignore */ }
          if (typeof parsed.method === 'string') seenMethods.push(parsed.method);
          if (parsed.method === 'initialize') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                protocolVersion: '2025-11-25',
                capabilities: { tools: {} },
                serverInfo: { name: 'botmux-e2e-http-mcp', version: '1.0.0' },
              },
            }));
          } else if (parsed.method === 'tools/list') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { tools: [] } }));
          } else {
            res.writeHead(202);
            res.end();
          }
        });
      });
      servers.push(httpServer);
      await new Promise<void>(r => httpServer.listen(0, '127.0.0.1', r));
      const addr = httpServer.address();
      if (!addr || typeof addr === 'string') throw new Error('failed to bind loopback HTTP server');
      const mcpUrl = `http://127.0.0.1:${addr.port}/mcp`;
      const normalizedMcp = normalizeAtomcodeAcpMcpServers([{
        name: 'botmux',
        type: 'http',
        url: mcpUrl,
        headers: { Authorization: 'Bearer e2e-loopback-token' },
      }]);

      const runRealAcpRpc = async <T>(fn: (rpc: (method: string, params: Record<string, unknown>) => Promise<any>) => Promise<T>): Promise<T> => {
        const child = spawn(realAtomcodeBin, ['--no-telemetry', 'acp'], {
          cwd: workDir,
          env: {
            ...process.env,
            HOME: home,
            ATOMCODE_HOME: isolatedAtomHome,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        children.push(child);
        let buf = '';
        let nextId = 1;
        const pending = new Map<number, (msg: any) => void>();
        child.stdout.on('data', chunk => {
          buf += chunk.toString('utf8');
          let idx: number;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            try {
              const msg = JSON.parse(line);
              if (typeof msg.id === 'number' && pending.has(msg.id)) {
                pending.get(msg.id)!(msg);
                pending.delete(msg.id);
              }
            } catch { /* ignore non-JSON lines */ }
          }
        });
        const rpc = (method: string, params: Record<string, unknown>) => new Promise<any>((resolveRpc, rejectRpc) => {
          const id = nextId++;
          const timer = setTimeout(() => rejectRpc(new Error(`timeout waiting for ${method}`)), 15_000);
          pending.set(id, msg => {
            clearTimeout(timer);
            resolveRpc(msg);
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
        try {
          return await fn(rpc);
        } finally {
          try { child.stdin.end(); } catch { /* ignore */ }
          await killProcessTree(child).catch(() => {});
        }
      };

      const sessionId = await runRealAcpRpc(async rpc => {
        const init = await rpc('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 'botmux', version: '1' },
          clientCapabilities: { elicitation: { form: {} } },
        });
        expect(init.error).toBeUndefined();
        expect(init.result?.agentCapabilities?.sessionCapabilities?.additionalDirectories).toBeDefined();
        expect(init.result?.agentCapabilities?.mcpCapabilities).toEqual({ http: true, sse: false });

        const created = await rpc('session/new', {
          cwd: workDir,
          additionalDirectories: [extraDir1],
          mcpServers: normalizedMcp,
        });
        expect(created.error).toBeUndefined();
        expect(typeof created.result?.sessionId).toBe('string');
        expect(created.result.sessionId.length).toBeGreaterThan(0);

        await rpc('session/close', { sessionId: created.result.sessionId });
        return created.result.sessionId as string;
      });

      await runRealAcpRpc(async rpc => {
        await rpc('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 'botmux', version: '1' },
          clientCapabilities: {},
        });
        const resumed = await rpc('session/resume', {
          sessionId,
          cwd: workDir,
          additionalDirectories: [extraDir1, extraDir2],
          mcpServers: normalizedMcp,
        });
        expect(resumed.error).toBeUndefined();
        await rpc('session/close', { sessionId });
      });

      await runRealAcpRpc(async rpc => {
        await rpc('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 'botmux', version: '1' },
          clientCapabilities: {},
        });
        const loaded = await rpc('session/load', {
          sessionId,
          cwd: workDir,
          additionalDirectories: [extraDir1],
          mcpServers: normalizedMcp,
        });
        expect(loaded.error).toBeUndefined();
        await rpc('session/close', { sessionId });
      });

      expect(seenMethods).toContain('initialize');
      expect(seenMethods).toContain('tools/list');
      expect(seenAuthHeaders).toContain('Bearer e2e-loopback-token');
    },
    60_000,
  );
});
